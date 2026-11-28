// GeneralAccountingAccess: Setup's fifth tab (spec §8.1, §10; design 2026-11-20 §6.1, §8.7). Props: { me, book, reloadMe }.
//
// Who may do what in the books: one grant per login per book, carrying the roles it holds there (the nine of design §7: Viewer,
// Accountant, Approver, Admin, Owner, Finance staff, Department head, Auditor, Advisor; they combine), whether it may export, and its
// terms: the departments it is limited to (scope: dimension values of the book), its last day (an expired grant is no grant), and a
// title shown beside the name ("External CA"). Quick choices fill in the stakeholders the design names: the outside CA who only reads
// and comments (Auditor), the CA who also keeps the compliance work (Advisor), a department head limited to their departments. It is
// the admin's screen (capability `admin`), and it lists the grants on every book this login administers, not only the one the shell is on.
//   GET    /general-accounting/access                 { grants, users }: the grants (each with its terms where it has them), and the logins
//   GET    /general-accounting/access/scope-choices   { books: [{ book_id, dimensions: [{ …, values }] }] }: what a scope can name
//   POST   /general-accounting/access                 { user_id, book_id, roles, can_export, scope, expires_on, title }: gives or changes one
//   DELETE /general-accounting/access/:id             takes a grant away
//
// The terms are ALWAYS sent, all three, as the form shows them (collab.js gaTermsBody: the rule R31 keeps for can_export). The server
// keeps a book's last admin — one for the whole book with no last day (GA_LAST_ADMIN) — and refuses a last day in the past.
//
// Ruling R31: can_export is ALWAYS sent, as the boolean the box shows (gaGrantBody). An omitted flag keeps the stored value on an update,
// so a form that left it out would say one thing and do another. The box is ticked for a NEW grant, and for a grant that exists it
// starts from what is stored (gaGrantFormOf), so widening someone's roles can never switch an export back on by accident. Choosing a
// login and a book that already have a grant loads that grant into the form and says it is changing one.
//
// Ruling R60: a grant or a revoke for the logged-in user's OWN id changes the books and roles the shell hands every page, so the shell is
// asked again (reloadMe) once the write has gone through: the tabs, the buttons and the book switch follow at once, without a reload. If
// that grant takes away this very screen, the page falls back to a tab the login still has. The shell is asked BEFORE the list is
// reloaded, and the list is not reloaded at all for a login that no longer administers the book: GET /general-accounting/access answers 403 to a
// login that administers nothing, and api.js would toast that refusal on top of the success.
//
// The server will not take the last Admin from a book (GA_LAST_ADMIN): that refusal is toasted and the dialog stays for the person.
// Revoking a grant that is already gone is a 403 or a 404 (it depends on which lost the race); the list is reloaded and shows it gone, so
// the dialog closes. A write that gets no answer is said (useNoAnswer), and the save buttons are the shared Button, so a press is one press.
// A refusal that names the login or the book (a login switched off since its grant was made) is drawn on the form whether the grant is
// new or being changed.
//
// The search is the screen's own (controlled), so a search that finds nothing says "No grants match this search." and never "No one has
// access to these books yet." (gaSearchEmpty, as the Task 16 lists do).
import { useDeferredValue, useMemo, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { api } from '../../api.js';
import { Button, Checkbox, ConfirmDialog, DataTable, Field, Input, rowMatches, Select, useToast } from '../ui.jsx';
import Modal from './shell/GaDialog.jsx';
import { LoadNotice } from './ReportParts.jsx';
import { Chip, FieldError } from './SetupParts.jsx';
import useFormWrite from './useFormWrite.js';
import useNoAnswer from './useNoAnswer.js';
import useReport from './useReport.js';
import { gaSearchEmpty } from '../../lib/general-accounting/page.js';
import {
  GA_ROLE_CHOICES, gaAdminBooks, gaAdministers, gaGrantBody, gaGrantFormOf, gaGrantProblem, gaIsOwnGrant, gaRoleLabel, gaSetupEmpty,
} from '../../lib/general-accounting/setup.js';
import { dayOf } from '../../lib/dayOf.js';
import {
  GA_GRANT_PRESETS, GA_TITLE_MAX, gaGrantChips, gaScopeNote, gaTermsBody, gaTermsFormOf, gaTermsPastProblem,
} from '../../lib/general-accounting/collab.js';

// The name of a book the login holds, for a grant's row (a grant is only ever listed on a book this login administers).
const bookNameOf = (books, id) => books.find(b => b.id === id)?.name ?? `Book #${id}`;

// The departments a scope can name on each book, from GET /general-accounting/access/scope-choices: book id -> dimensions, and every
// value's name by its id (for the chips on the list).
const scopeBooksOf = choices => new Map((choices?.books ?? []).map(b => [b.book_id, b.dimensions]));
const valueNamesOf = choices => Object.fromEntries((choices?.books ?? []).flatMap(b => b.dimensions.flatMap(d => d.values.map(v => [String(v.id), v.name]))));

// The departments a grant can be limited to: the book's dimensions, each with its values to tick. A value switched off is shown only
// while the grant already names it.
function ScopePicker({ dimensions, ids, onChange }) {
  if (!dimensions) return <p className="text-xs text-slate-500">Loading the book's departments…</p>;
  if (!dimensions.length) return <p className="text-xs text-slate-500">This book has no departments or other dimensions yet: Planning › Dimensions adds them.</p>;
  const flip = id => onChange(ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]);
  return (
    <div className="space-y-2">
      {dimensions.map(d => {
        const values = d.values.filter(v => v.active || ids.includes(v.id));
        if (!values.length) return null;
        return (
          <div key={d.id}>
            <div className="text-[11px] font-semibold text-slate-600">{d.name}</div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {values.map(v => <Checkbox key={v.id} label={`${v.name}${v.active ? '' : ' (switched off)'}`} checked={ids.includes(v.id)} onChange={() => flip(v.id)} />)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Give a grant, or change one. `grant` is the row being changed (the login and the book are then fixed), or null for a new one.
function GrantForm({ me, book, grant, grants, users, adminBooks, scopeBooks, onClose, onSaved, onFailed }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const start = grant
    ? { userId: grant.user_id, bookId: grant.book_id }
    : { userId: null, bookId: adminBooks.some(b => b.id === book.id) ? book.id : adminBooks[0]?.id ?? null };
  const [userId, setUserId] = useState(start.userId);
  const [bookId, setBookId] = useState(start.bookId);
  // roles, canExport and `existing` (the grant already stored for this login and book, or null), always for the pair chosen
  const [state, setState] = useState(() => gaGrantFormOf(grants, start.userId, start.bookId));
  // the terms (departments, last day, title), always for the pair chosen, as the stored grant has them
  const [terms, setTerms] = useState(() => gaTermsFormOf(grants, start.userId, start.bookId));
  const choose = (nextUser, nextBook) => {
    setUserId(nextUser); setBookId(nextBook);
    setState(gaGrantFormOf(grants, nextUser, nextBook));
    setTerms(gaTermsFormOf(grants, nextUser, nextBook));
  };
  const setTerm = (key, value) => setTerms(t => ({ ...t, [key]: value }));
  const today = dayOf(new Date());
  const late = gaTermsPastProblem({ expires_on: terms.expiresOn || null }, state.existing, today);
  const scopeNote = gaScopeNote(state.roles, terms.scopeIds);
  // A quick choice sets the roles (and the title, where it names one); nothing is saved until Save.
  const preset = p => {
    setState(s => ({ ...s, roles: [...p.roles] }));
    if (p.title) setTerm('title', p.title);
  };

  const toggle = role => setState(s => ({ ...s, roles: s.roles.includes(role) ? s.roles.filter(r => r !== role) : [...s.roles, role] }));
  const problem = gaGrantProblem({ userId, bookId, roles: state.roles });
  const person = users.find(u => u.id === userId);
  const bookOf = adminBooks.find(b => b.id === bookId);
  const own = gaIsOwnGrant({ user_id: userId }, me);

  const save = async () => {
    const body = gaGrantBody({ userId, bookId, roles: state.roles, canExport: state.canExport });
    Object.assign(body, gaTermsBody(terms));                       // the terms, all three, as the form shows them
    const done = await attempt(() => api.post('/general-accounting/access', body), { onFail: onFailed });
    if (!done) return;
    toast.success(state.existing ? 'Access changed' : 'Access given');
    await onSaved(body);
  };

  const userOptions = users.map(u => ({ value: u.id, label: u.name, hint: u.email, search: `${u.name} ${u.email}` }));
  const bookOptions = adminBooks.map(b => ({ value: b.id, label: b.name, search: `${b.name} ${b.code}` }));

  return (
    <Modal open onClose={onClose} title={grant ? 'Change access' : 'Give access'}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={problem !== ''}>{state.existing ? 'Save access' : 'Give access'}</Button>
      </>}>
      <div className="space-y-3">
        {grant ? (
          <div>
            <p className="text-sm text-[#1D1D1F]">
              <span className="font-semibold">{grant.user_name ?? 'A deleted login'}</span>
              <span className="text-slate-500"> · {bookOf?.name ?? `Book #${grant.book_id}`}</span>
            </p>
            {/* A login switched off since the grant was made is refused here (user_id): the sentence is drawn, not only toasted. */}
            <FieldError>{problems.user_id}</FieldError>
            <FieldError>{problems.book_id}</FieldError>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Login" required>
              <Select options={userOptions} value={userId ?? ''} placeholder="Choose a login…"
                renderOption={item => (
                  <span className="flex min-w-0 items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate font-medium">{item.label}</span>
                    <span className="shrink-0 truncate text-[11px] font-normal text-slate-400">{item.hint}</span>
                  </span>
                )}
                onChange={e => choose(e.target.value === '' ? null : Number(e.target.value), bookId)} />
              <FieldError>{problems.user_id}</FieldError>
            </Field>
            <Field label="Book" required>
              <Select options={bookOptions} value={bookId ?? ''} placeholder="Choose a book…"
                onChange={e => choose(userId, e.target.value === '' ? null : Number(e.target.value))} />
              <FieldError>{problems.book_id}</FieldError>
            </Field>
          </div>
        )}

        {state.existing && !grant && (
          <p className="rounded-xl bg-[#1D1D1F]/[0.04] px-3 py-2 text-sm text-slate-600">
            {person?.name ?? 'This login'} already has access to {bookOf?.name ?? 'this book'} ({state.existing.roles.map(gaRoleLabel).join(', ')}).
            What you save here replaces it.
          </p>
        )}

        <div>
          <div className="mb-1.5 text-xs font-medium text-slate-600">Quick choice <span className="font-normal text-gray-400">(fills in the roles below)</span></div>
          <div className="flex flex-wrap gap-1.5">
            {GA_GRANT_PRESETS.map(p => (
              <button key={p.key} type="button" title={p.hint} onClick={() => preset(p)}
                className="rounded-full border border-[#1D1D1F]/[0.10] bg-white/70 px-3 py-1 text-xs font-semibold text-[#1D1D1F] transition-colors hover:border-[#0064D2]/30 hover:text-[#0064D2]">
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-slate-600">Roles <span className="text-brand-500">*</span> <span className="font-normal text-gray-400">(they combine)</span></legend>
          <div className="space-y-2">
            {GA_ROLE_CHOICES.map(role => (
              <div key={role.key}>
                <Checkbox label={role.label} checked={state.roles.includes(role.key)} onChange={() => toggle(role.key)} />
                <span className="ml-6 block text-xs text-slate-500">{role.hint}</span>
              </div>
            ))}
          </div>
          <FieldError>{problems.roles}</FieldError>
        </fieldset>

        <div>
          <Checkbox label="May export reports to Excel and PDF" checked={state.canExport} onChange={e => setState(s => ({ ...s, canExport: e.target.checked }))} />
          <FieldError>{problems.can_export}</FieldError>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title" hint="Shown beside the name, like External CA">
            <Input value={terms.title} maxLength={GA_TITLE_MAX} onChange={e => setTerm('title', e.target.value)} placeholder="External CA" />
            <FieldError>{problems.title}</FieldError>
          </Field>
          <Field label="Access until" hint="The last day; after it the access ends by itself. Empty: no end.">
            <Input type="date" value={terms.expiresOn} min={today} onChange={e => setTerm('expiresOn', e.target.value)} />
            <FieldError>{problems.expires_on || late}</FieldError>
          </Field>
        </div>

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-slate-600">Limited to <span className="font-normal text-gray-400">(none ticked: the whole book)</span></legend>
          <ScopePicker dimensions={bookId == null ? [] : scopeBooks?.get(bookId)} ids={terms.scopeIds} onChange={ids => setTerm('scopeIds', ids)} />
          {scopeNote && <p className="mt-1.5 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">{scopeNote}</p>}
          <FieldError>{problems.scope}</FieldError>
        </fieldset>

        {own && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
            This is your own access. If you take Admin away you will no longer see this screen.
          </p>
        )}
        <FieldError>{problems.form}</FieldError>
      </div>
    </Modal>
  );
}

export default function GeneralAccountingAccess({ me, book, reloadMe }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const { data, failed, reload } = useReport('/general-accounting/access');
  const choices = useReport('/general-accounting/access/scope-choices');
  const scopeBooks = useMemo(() => (choices.data ? scopeBooksOf(choices.data) : null), [choices.data]);
  const valueNames = useMemo(() => valueNamesOf(choices.data), [choices.data]);
  const today = dayOf(new Date());
  const [form, setForm] = useState(null);           // {} to give a grant, { grant } to change one
  const [revoking, setRevoking] = useState(null);   // a grant
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search);

  const grants = data?.grants ?? null;
  const users = data?.users ?? [];
  const adminBooks = useMemo(() => gaAdminBooks(me.books), [me.books]);
  const rows = useMemo(() => (grants ?? []).map(g => ({ ...g, book_name: bookNameOf(me.books, g.book_id) })), [grants, me.books]);
  // The search is held here and not by the table, so the empty line below can tell a search that hid every row from a book with none.
  const shown = useMemo(() => (query.trim() ? rows.filter(r => rowMatches(r, query)) : rows), [rows, query]);

  // Ruling R60: a grant for this login's own id changes what the shell hands every page. Asked after the write has gone through, and the
  // shell's new answer comes back; null when the grant is somebody else's, or when the shell could not be asked, in which case the person
  // is told, because the screen would otherwise go on offering what the login may no longer do.
  const followShell = async grant => {
    if (!gaIsOwnGrant(grant, me)) return null;
    try { return await reloadMe(); } catch {
      toast.error('Your own access changed, but it could not be refreshed here. Reload the page to see what you may do now.');
      return null;
    }
  };

  // What follows a write that went through. For the login's own grant the shell is asked FIRST: the list is the admin's (GET
  // /general-accounting/access answers 403 to a login that administers nothing), so a login that has just taken its own Admin away must not be sent
  // to read it, and the screen is going: its tab goes with the right. Otherwise the list is reloaded, to show what was written.
  const afterWrite = async grant => {
    const answer = await followShell(grant);
    if (answer && !gaAdministers(answer.books, book.id)) return;
    await reload();
  };

  const saved = async body => {
    setForm(null);
    await afterWrite({ user_id: body.user_id });
  };

  const revoke = async () => {
    const grant = revoking;
    try {
      await api.del(`/general-accounting/access/${grant.id}`);
    } catch (e) {
      noAnswer(e);
      await reload();
      // Already revoked by someone else: a 403 when it was seen first, a 404 when the two raced. The reload shows it gone.
      if (e?.status === 403 || e?.status === 404) return;
      throw e;
    }
    toast.success('Access taken away');
    await afterWrite(grant);
  };

  const columns = [
    { key: 'user_name', label: 'Login', card: 'title', sortValue: r => (r.user_name ?? '').toLowerCase(), render: r => (
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 font-semibold">
          {r.user_name ?? <span className="text-gray-400">A deleted login</span>}
          {gaIsOwnGrant(r, me) && <Chip tone="info">You</Chip>}
        </div>
        {r.email && <div className="truncate text-xs text-slate-500">{r.email}</div>}
      </div>) },
    { key: 'terms', label: 'Terms', sortable: false, card: 'metric', export: r => gaGrantChips(r, today, valueNames).map(c => c.text).join(', '), render: r => {
      const chips = gaGrantChips(r, today, valueNames);
      return chips.length
        ? <div className="flex flex-wrap gap-1">{chips.map(c => <Chip key={c.text} tone={c.tone} title={c.title}>{c.text}</Chip>)}</div>
        : <span className="text-xs text-slate-400">Whole book</span>;
    } },
    { key: 'book_name', label: 'Book', card: 'subtitle', render: r => r.book_name },
    { key: 'roles', label: 'Roles', sortable: false, card: 'metric', export: r => r.roles.map(gaRoleLabel).join(', '), render: r => (
      <div className="flex flex-wrap gap-1">{r.roles.map(role => <Chip key={role} tone={role === 'admin' ? 'info' : 'neutral'}>{gaRoleLabel(role)}</Chip>)}</div>) },
    { key: 'can_export', label: 'Export', card: 'metric', sortValue: r => (r.can_export ? 1 : 0), render: r => (r.can_export ? <Chip tone="good">Can export</Chip> : <Chip tone="muted">No export</Chip>) },
    { key: '_actions', label: '', card: 'actions', render: r => (
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => setForm({ grant: r })}>Change</Button>
        <Button size="sm" variant="ghost" onClick={() => setRevoking(r)}>Revoke</Button>
      </div>) },
  ];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-xs text-slate-500">
          Who can do what, on each book you administer. A login can hold several roles on a book, and none on another, and a grant can be limited
          to some departments, end on a day, and carry a title. Changes take effect at once.
        </p>
        <Button onClick={() => setForm({})} disabled={!data || adminBooks.length === 0}><UserPlus size={14} /> Give access</Button>
      </div>

      <LoadNotice failed={failed} shown={Boolean(grants)} what="the access list" onRetry={reload} />

      <DataTable rows={shown} columns={columns} getRowId={r => r.id} serialNumber={false} defaultSort={{ key: 'book_name', dir: 'asc' }}
        searchValue={search} onSearchChange={setSearch} searchPlaceholder="Search a login or a book…"
        empty={gaSetupEmpty({
          known: Boolean(grants), failed,
          none: gaSearchEmpty({ searching: query.trim() !== '', total: rows.length, none: 'No one has access to these books yet.', noun: 'grants' }),
        })} />

      {form && (
        <GrantForm me={me} book={book} grant={form.grant ?? null} grants={grants ?? []} users={users} adminBooks={adminBooks} scopeBooks={scopeBooks}
          onClose={() => setForm(null)} onFailed={reload} onSaved={saved} />
      )}
      <ConfirmDialog open={revoking != null} onClose={() => setRevoking(null)} onConfirm={revoke} danger confirmLabel="Take away access"
        title={revoking ? `Take away ${revoking.user_name ?? 'this login'}'s access?` : ''}
        message={revoking
          ? `${revoking.user_name ?? 'This login'} will no longer see ${bookNameOf(me.books, revoking.book_id)}.${gaIsOwnGrant(revoking, me) ? ' This is your own access: you will lose it at once.' : ''}`
          : ''} />
    </div>
  );
}
