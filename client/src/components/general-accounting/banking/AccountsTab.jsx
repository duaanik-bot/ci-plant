// Banking › Accounts (design 2026-11-20 §8.5; master design §4 rows B2, B43, C5): the book's bank and cash accounts — a supervisor's or a
// salesman's float among them — each with its balance in the books, what is open against its statements, its last reconciliation and its
// last count; then the bank and cash ledgers not registered yet. An account opens in a drawer (its details and what to do next); a new one,
// or a change, is a dialog. A cash float is counted by the note against the books. Bank feeds and connected banking are not connected in
// this build, and the page says what each would need.
//
// Keys (scope 'Bank accounts'): Alt+C a new account, Alt+B the details of the account on screen (Tally's "alter the bank ledger"),
// Ctrl+O what is related to it.
import { useMemo, useRef, useState } from 'react';
import { Building2, Landmark, Plus, Wallet } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, KpiCard, KpiRow, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import Drawer from '../shell/Drawer.jsx';
import RelatedDrawer, { useGaRelated } from '../shell/RelatedDrawer.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_BANK_KINDS, GA_DENOMINATIONS, gaAccountLabel, gaCountTotal, gaIfscProblem, gaIsHolderCash, gaKindLabel, gaLast4 } from '../../../lib/general-accounting/banking.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import {
  AmountField, Chip, Day, DrillLink, Money, NotConnected, ReadNotice, Skeleton, Warnings, gaEnterWalks, gaFormBindings, useBankRead,
} from './parts.jsx';

export default function AccountsTab({ book, can, accounts, accountList, accountsFailed, reloadAccounts, account, setAccount, openTab, today }) {
  const [form, setForm] = useState(null);          // { mode: 'new' | 'edit', account?, ledger? }
  const [drawer, setDrawer] = useState(null);      // account id
  const [counting, setCounting] = useState(null);  // account
  const related = useGaRelated();
  const open = accounts?.find(a => a.id === (drawer ?? account)) ?? null;
  const mayLedger = can('ledger');

  const keys = [
    { key: 'Alt+C', label: 'New account', run: () => setForm({ mode: 'new' }), rail: true, when: () => mayLedger },
    { key: 'Alt+B', label: 'Alter the account', hint: 'IFSC, holder, float limit', run: () => open && setForm({ mode: 'edit', account: open }), rail: true, when: () => mayLedger && Boolean(open) },
    { key: 'Alt+N', label: 'Count the cash', hint: 'a float, by the note', run: () => open && setCounting(open), rail: true, when: () => can('reconcile') && open?.kind === 'cash' },
    { ...related.binding, when: () => Boolean(open) },
  ];
  useGaHotkeys(keys, { scope: 'Bank accounts', enabled: !form && !counting });

  const totals = useMemo(() => {
    const list = accounts ?? [];
    const sum = (kind, pick) => list.filter(a => a.active && a.kind === kind).reduce((s, a) => s + (pick(a) ?? 0), 0);
    return {
      bank: sum('bank', a => a.balance_paise), cash: sum('cash', a => a.balance_paise),
      unmatched: list.reduce((s, a) => s + (a.kind === 'cash' ? 0 : a.unmatched_lines), 0),
      uncleared: list.reduce((s, a) => s + (a.kind === 'cash' ? 0 : a.uncleared_entries), 0),
    };
  }, [accounts]);

  const columns = [
    { key: 'ledger_name', label: 'Account', render: a => (
      <button type="button" className="text-left font-semibold text-[#0064D2] hover:underline" onClick={e => { e.stopPropagation(); setDrawer(a.id); setAccount(a.id); }}>
        {gaAccountLabel(a)}{!a.active && <span className="ml-1 text-xs font-normal text-slate-400">(switched off)</span>}
      </button>), export: a => gaAccountLabel(a) },
    { key: 'kind', label: 'Kind', render: a => (gaIsHolderCash(a) ? <span>Float · {a.holder}</span> : gaKindLabel(a.kind)), export: a => (gaIsHolderCash(a) ? `Float, ${a.holder}` : gaKindLabel(a.kind)) },
    { key: 'bank_name', label: 'Bank', render: a => [a.bank_name, a.branch].filter(Boolean).join(', ') || '—', export: a => [a.bank_name, a.branch].filter(Boolean).join(', ') },
    { key: 'ifsc', label: 'IFSC', render: a => a.ifsc || '—' },
    { key: 'balance_paise', label: 'Balance', align: 'right', render: a => (
      <DrillLink title="Open its book" onClick={() => openTab('book', { account: a.id })}>{gaFormatINR(a.balance_paise, { drcr: true })}</DrillLink>),
    export: a => gaFormatINR(a.balance_paise, { drcr: true }) },
    { key: 'unmatched_lines', label: 'Open on statements', align: 'right', render: a => (a.kind === 'cash' ? '—' : (
      <DrillLink title="Match them" onClick={() => openTab('statements', { account: a.id })}>{`${a.unmatched_lines} lines · ${a.uncleared_entries} entries`}</DrillLink>)),
    export: a => (a.kind === 'cash' ? '' : `${a.unmatched_lines} lines, ${a.uncleared_entries} entries`) },
    { key: 'last_recon', label: 'Reconciled', render: a => (a.kind === 'cash'
      ? (a.last_count ? <span>Counted <Day day={a.last_count.counted_on} />{a.last_count.difference_paise ? <Chip tone="red">{gaFormatINR(a.last_count.difference_paise)}</Chip> : null}</span> : '—')
      : a.last_recon ? <DrillLink onClick={() => openTab('reconciliation', { account: a.id })}>{`As on ${a.last_recon.as_on}`}</DrillLink> : <span className="text-slate-400">Never</span>),
    export: a => (a.kind === 'cash' ? (a.last_count?.counted_on ?? '') : (a.last_recon?.as_on ?? '')) },
    { key: 'flags', label: '', sortable: false, render: a => (
      <span className="flex gap-1">{a.over_limit && <Chip tone="amber">Past its limit</Chip>}{a.below_zero && <Chip tone="red">Below zero</Chip>}</span>), exportable: false },
  ];

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_14rem]">
      <div className="min-w-0">
        <KpiRow cols={4}>
          <KpiCard compact icon={Landmark} label="In the banks" value={accounts ? gaFormatINR(totals.bank, { drcr: true }) : '—'} sub={`posted, as on ${gaDateText(today)}`} />
          <KpiCard compact icon={Wallet} label="Cash and floats" value={accounts ? gaFormatINR(totals.cash, { drcr: true }) : '—'} sub={`posted, as on ${gaDateText(today)}`} />
          <KpiCard compact icon={Building2} label="Statement lines open" value={accounts ? String(totals.unmatched) : '—'} sub="not matched to the books"
            onClick={() => openTab('statements')} />
          <KpiCard compact icon={Building2} label="Entries uncleared" value={accounts ? String(totals.uncleared) : '—'} sub="the bank has not passed them"
            onClick={() => openTab('reconciliation')} />
        </KpiRow>
        <ReadNotice failed={accountsFailed} shown={Boolean(accounts)} what="the accounts" onRetry={reloadAccounts} />
        {accounts == null ? <Skeleton /> : (
          <DataTable rows={accounts} columns={columns} searchable searchPlaceholder="Type to find an account…" onRowClick={a => { setDrawer(a.id); setAccount(a.id); }}
            empty={mayLedger ? 'No accounts yet. Alt+C registers a bank or cash ledger as one.' : 'No accounts yet.'}
            {...(book.can_export ? { exportName: 'Bank and cash accounts', exportSubtitle: `${book.name} · as on ${today}` } : {})} />
        )}
        {accountList?.unregistered?.length > 0 && (
          <div className="ci-form-panel mt-4">
            <div className="ci-form-panel-title"><span>Bank and cash ledgers not registered yet</span></div>
            <ul className="divide-y divide-slate-100 text-sm">
              {accountList.unregistered.map(u => (
                <li key={u.ledger_id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0"><span className="font-semibold">{u.name}</span> <span className="text-xs text-slate-400">{u.group_name}</span></span>
                  {mayLedger && <Button size="sm" variant="secondary" onClick={() => setForm({ mode: 'new', ledger: u })}>Register</Button>}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <NotConnected title="Bank feeds" needs="Statements straight from the bank need the bank's own interface, or an RBI-licensed account aggregator, with an agreement, credentials kept in the server's environment, and a sandbox to try first."
            local="Today: download the statement from the bank's site and import it (Statements & matching › Import, I)." />
          <NotConnected title="Connected banking and online payments" needs="Paying from General Accounting needs the bank's corporate payments interface and an agreement with the bank (W3)."
            local="Today: make the bank's bulk-payment file (Bulk payments, X) and upload it on the bank's portal." />
        </div>
      </div>
      <ActionRail bindings={keys} title="Accounts" />

      {open && drawer != null && (
        <AccountDrawer book={book} can={can} account={open} onClose={() => setDrawer(null)} openTab={openTab}
          onEdit={() => setForm({ mode: 'edit', account: open })} onCount={() => setCounting(open)} />
      )}
      {open && (
        <RelatedDrawer open={related.open} onClose={related.hide} title={`Related to ${gaAccountLabel(open)}`} groups={[
          { label: 'Banking', items: [
            { label: open.kind === 'cash' ? 'Cash book' : 'Bank book', hint: 'every entry, its running balance', onOpen: () => openTab('book', { account: open.id }) },
            ...(open.kind === 'cash' ? [] : [
              { label: 'Statements & matching', count: `${open.unmatched_lines} open`, onOpen: () => openTab('statements', { account: open.id }) },
              { label: 'Reconciliation', hint: open.last_recon ? `last as on ${open.last_recon.as_on}` : 'never yet', onOpen: () => openTab('reconciliation', { account: open.id }) },
              { label: 'Cheques', onOpen: () => openTab('cheques', { account: open.id }) },
            ]),
            { label: 'Transfers', onOpen: () => openTab('transfers', { account: open.id }) },
          ] },
          { label: 'Reports', items: [{ label: `Ledger: ${open.ledger_name}`, to: `reports/ledger?ledger=${open.ledger_id}`, hint: 'the ledger statement' }] },
        ]} />
      )}
      {form && <AccountForm book={book} form={form} onClose={() => setForm(null)} onSaved={async saved => { setForm(null); await reloadAccounts(); if (saved?.id) setAccount(saved.id); }} />}
      {counting && <CashCountForm book={book} account={counting} today={today} onClose={() => setCounting(null)} onSaved={async () => { await reloadAccounts(); }} />}
    </div>
  );
}

// One account, opened: its details, its figures, and the next things to do with it.
function AccountDrawer({ book, can, account: a, onClose, onEdit, onCount, openTab }) {
  const counts = useBankRead(a.kind === 'cash' ? `/general-accounting/banking/cash-counts?account=${a.id}` : null);
  const row = (label, value) => (
    <div className="flex justify-between gap-4 border-b border-slate-100 py-1.5 text-sm"><span className="text-[#6E6E73]">{label}</span><span className="text-right font-medium">{value || '—'}</span></div>
  );
  return (
    <Drawer open onClose={onClose} title={gaAccountLabel(a)} subtitle={`${gaKindLabel(a.kind)} · ${a.group_name}`} width="lg"
      footer={<>
        {can('ledger') && <Button variant="secondary" onClick={onEdit}>Alter (Alt+B)</Button>}
        {a.kind === 'cash' && can('reconcile') && <Button variant="secondary" onClick={onCount}>Count the cash</Button>}
        <Button onClick={() => openTab('book', { account: a.id })}>{a.kind === 'cash' ? 'Cash book' : 'Bank book'}</Button>
      </>}>
      <div className="mb-4 text-2xl font-extrabold tabular-nums tracking-[-0.02em]">
        <DrillLink onClick={() => openTab('book', { account: a.id })}>{gaFormatINR(a.balance_paise, { drcr: true })}</DrillLink>
        <div className="text-xs font-medium text-[#6E6E73]">in the books, as on the current date (F2 changes it)</div>
      </div>
      {row('Ledger', a.ledger_name)}
      {a.kind !== 'cash' && row('Bank and branch', [a.bank_name, a.branch].filter(Boolean).join(', '))}
      {a.kind !== 'cash' && row('Account number', a.account_last4 ? `••${a.account_last4} (General Accounting keeps the last four digits only)` : null)}
      {a.kind !== 'cash' && row('IFSC', a.ifsc)}
      {a.kind === 'cash' && row('Held by', a.holder)}
      {a.kind === 'cash' && row('Float limit', a.float_limit_paise == null ? null : gaFormatINR(a.float_limit_paise))}
      {row('Notes', a.notes)}
      {a.kind !== 'cash' && (
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Button variant="secondary" onClick={() => openTab('statements', { account: a.id })}>{`Match · ${a.unmatched_lines} open`}</Button>
          <Button variant="secondary" onClick={() => openTab('reconciliation', { account: a.id })}>Reconcile</Button>
          <Button variant="secondary" onClick={() => openTab('cheques', { account: a.id })}>Cheques</Button>
          <Button variant="secondary" onClick={() => openTab('transfers', { account: a.id })}>Transfer</Button>
        </div>
      )}
      {a.kind === 'cash' && (
        <div className="mt-4">
          <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">Counts</div>
          {counts.data == null ? <Skeleton rows={2} /> : counts.data.counts.length === 0 ? <p className="text-sm text-[#6E6E73]">Not counted yet.</p> : (
            <ul className="divide-y divide-slate-100 text-sm">
              {counts.data.counts.slice(0, 8).map(c => (
                <li key={c.id} className="flex justify-between py-1.5">
                  <span><Day day={c.counted_on} /> · {c.counted_by}</span>
                  <span className="tabular-nums"><Money paise={c.counted_paise} />{c.difference_paise !== 0 && <Chip tone="red">{c.difference_paise < 0 ? 'short ' : 'over '}{gaFormatINR(Math.abs(c.difference_paise))}</Chip>}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Drawer>
  );
}

// Make or alter an account (a dialog): the ledger (one not registered yet, or a new one under a bank or cash group), what kind of account
// it is, the bank, branch, IFSC and the LAST FOUR digits (a whole number typed by habit keeps only its last four), or a float's holder
// and limit.
function AccountForm({ book, form, onClose, onSaved }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const editing = form.mode === 'edit';
  const a = form.account ?? {};
  const box = useRef(null);
  const groups = useBankRead(editing ? null : `/general-accounting/books/${book.id}/groups`);
  const bankGroups = (groups.data?.groups ?? []).filter(g => g.is_bank_cash);
  const [state, setState] = useState(() => ({
    ledgerMode: form.ledger ? 'existing' : 'new', ledger_id: form.ledger?.ledger_id ?? null, name: '', group_id: null,
    kind: a.kind ?? form.ledger?.kind ?? 'bank', bank_name: a.bank_name ?? '', branch: a.branch ?? '', last4: a.account_last4 ?? '', ifsc: a.ifsc ?? '',
    holder: a.holder ?? '', float_limit_paise: a.float_limit_paise ?? null, notes: a.notes ?? '', active: a.active ?? true,
  }));
  const set = patch => setState(s => ({ ...s, ...patch }));
  const [problem, setProblem] = useState('');
  const ifscProblem = gaIfscProblem(state.ifsc);
  const cash = state.kind === 'cash';
  const save = async () => {
    setProblem('');
    const details = {
      kind: state.kind, bank_name: cash ? null : state.bank_name || null, branch: cash ? null : state.branch || null,
      account_last4: cash ? null : (gaLast4(state.last4) ?? null), ifsc: cash ? null : (state.ifsc.trim().toUpperCase() || null),
      holder: cash ? state.holder || null : null, float_limit_paise: cash ? state.float_limit_paise : null, notes: state.notes || null,
    };
    try {
      let out;
      if (editing) out = await api.put(`/general-accounting/banking/accounts/${a.id}`, { ...details, active: state.active });
      else {
        const ledger = state.ledgerMode === 'existing' ? { ledger_id: state.ledger_id } : { new_ledger: { name: state.name, group_id: state.group_id } };
        out = await api.post('/general-accounting/banking/accounts', { book_id: book.id, ...ledger, ...details });
      }
      toast.success(editing ? 'Account saved' : 'Account registered');
      await onSaved(out.account);
    } catch (e) { noAnswer(e); if (Number.isInteger(e?.status)) setProblem(e.message); }
  };
  const ready = !ifscProblem && (editing || (state.ledgerMode === 'existing' ? state.ledger_id != null : state.name.trim() && state.group_id != null));
  const keys = gaFormBindings({ accept: save, quit: onClose, canAccept: () => ready });
  useGaHotkeys(keys, { scope: 'Account form' });
  return (
    <Modal open onClose={onClose} title={editing ? `Alter ${gaAccountLabel(a)}` : 'New bank or cash account'}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button data-accept onClick={save} disabled={!ready}>Save</Button></span></div>}>
      <div ref={box} onKeyDown={gaEnterWalks} className="grid gap-3 sm:grid-cols-2">
        {!editing && (
          <>
            <Field label="Ledger" className="sm:col-span-2">
              <Select value={state.ledgerMode} onChange={e => set({ ledgerMode: e.target.value })}
                options={[{ value: 'new', label: 'Make a new ledger for it' }, ...(form.ledger ? [{ value: 'existing', label: `Register ${form.ledger.name}` }] : [])]} />
            </Field>
            {state.ledgerMode === 'new' && (
              <>
                <Field label="Ledger name" required><Input autoFocus value={state.name} onChange={e => set({ name: e.target.value })} placeholder="Demo Bank — Current A/c ••1234" /></Field>
                <Field label="Under" required>
                  <Select value={state.group_id ?? ''} onChange={e => { const g = bankGroups.find(x => x.id === Number(e.target.value)); set({ group_id: g?.id ?? null, kind: /cash/i.test(g?.name ?? '') ? 'cash' : state.kind }); }}
                    options={bankGroups.map(g => ({ value: g.id, label: g.name }))} placeholder={groups.data ? 'Bank Accounts, Bank OD A/c or Cash-in-Hand' : 'Loading…'} />
                </Field>
              </>
            )}
          </>
        )}
        <Field label="Kind"><Select value={state.kind} onChange={e => set({ kind: e.target.value })} options={GA_BANK_KINDS.map(k => ({ value: k.key, label: k.label }))} /></Field>
        {cash ? (
          <>
            <Field label="Held by (a float)" hint="Blank for the main cash"><Input value={state.holder} onChange={e => set({ holder: e.target.value })} placeholder="Shift supervisor" /></Field>
            <AmountField label="Float limit" hint="Warned past it, never refused" value={state.float_limit_paise} onChange={v => set({ float_limit_paise: v })} />
          </>
        ) : (
          <>
            <Field label="Bank"><Input value={state.bank_name} onChange={e => set({ bank_name: e.target.value })} /></Field>
            <Field label="Branch"><Input value={state.branch} onChange={e => set({ branch: e.target.value })} /></Field>
            <Field label="Account number" hint={gaLast4(state.last4) ? `Kept: ••${gaLast4(state.last4)} — never the whole number` : 'Only the last four digits are kept'}>
              <Input inputMode="numeric" value={state.last4} onChange={e => set({ last4: e.target.value })} placeholder="the last four digits" />
            </Field>
            <Field label="IFSC" hint={ifscProblem || ' '}><Input value={state.ifsc} onChange={e => set({ ifsc: e.target.value.toUpperCase() })} placeholder="DEMO0001234" /></Field>
          </>
        )}
        <Field label="Notes" className="sm:col-span-2"><Textarea value={state.notes} onChange={e => set({ notes: e.target.value })} /></Field>
        {editing && <div className="sm:col-span-2"><Checkbox label="Switched on" checked={state.active} onChange={e => set({ active: e.target.checked })} /></div>}
        {problem && <p className="text-sm font-medium text-red-600 sm:col-span-2">{problem}</p>}
      </div>
    </Modal>
  );
}

// Count a cash float by the note: the total as it is counted, beside the books' balance; a difference is warned about, never refused.
function CashCountForm({ book, account, today, onClose, onSaved }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const box = useRef(null);
  const [counts, setCounts] = useState({});
  const [other, setOther] = useState(null);
  const [day, setDay] = useState(today);
  const [notes, setNotes] = useState('');
  const [result, setResult] = useState(null);
  const [key] = useState(() => gaNewSaveKey());
  const denominations = { ...Object.fromEntries(Object.entries(counts).filter(([, v]) => Number.isSafeInteger(v) && v > 0)), ...(other ? { other_paise: other } : {}) };
  let total = 0;
  let problem = '';
  try { total = gaCountTotal(denominations); } catch (e) { problem = e.message; }
  const save = async () => {
    try {
      const out = await api.post('/general-accounting/banking/cash-counts', { bank_account_id: account.id, counted_on: day, denominations, notes: notes || null, client_key: key });
      setResult(out);
      toast.success('Count recorded');
      await onSaved();
    } catch (e) { noAnswer(e); }
  };
  const keys = gaFormBindings({ accept: result ? onClose : save, quit: onClose, boxRef: box, acceptLabel: result ? 'Done' : 'Record', canAccept: () => !problem });
  useGaHotkeys(keys, { scope: 'Cash count' });
  return (
    <Modal open onClose={onClose} title={`Count ${gaAccountLabel(account)}`}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>{result ? 'Close' : 'Cancel'}</Button>{!result && <Button data-accept onClick={save} disabled={Boolean(problem)}>Record the count</Button>}</span></div>}>
      {result ? (
        <div className="space-y-3 text-sm">
          <div className="grid grid-cols-3 gap-2">
            <KpiCard compact label="Counted" value={gaFormatINR(result.count.counted_paise)} />
            <KpiCard compact label="In the books" value={gaFormatINR(result.count.book_balance_paise)} sub={`as on ${result.count.counted_on}`} />
            <KpiCard compact label="Difference" value={gaFormatINR(result.count.difference_paise)} tone={result.count.difference_paise ? 'danger' : undefined} />
          </div>
          <Warnings list={result.warnings} />
          {result.count.difference_paise !== 0 && <p className="text-xs text-[#6E6E73]">A shortage or an excess is entered by the normal path (a payment or a receipt against the float), once someone has looked into it.</p>}
        </div>
      ) : (
        <div ref={box} onKeyDown={gaEnterWalks}>
          <div className="mb-3 grid grid-cols-2 gap-3">
            <Field label="Counted on"><Input data-ga-date type="date" value={day} onChange={e => setDay(e.target.value)} /></Field>
            <div className="text-right"><div className="text-xs text-[#6E6E73]">Counted so far</div><div className="text-xl font-extrabold tabular-nums">{gaFormatINR(total)}</div>
              <div className="text-xs text-[#6E6E73]">books today {gaFormatINR(account.balance_paise)}</div></div>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            {GA_DENOMINATIONS.map(note => (
              <Field key={note} label={`₹${note} ×`}>
                <Input inputMode="numeric" className="text-right tabular-nums" value={counts[note] ?? ''}
                  onChange={e => { const v = e.target.value.trim(); setCounts(c => ({ ...c, [note]: v === '' ? undefined : (/^\d+$/.test(v) ? Number(v) : NaN) })); }} />
              </Field>
            ))}
            <AmountField label="Loose coins" value={other} onChange={setOther} />
          </div>
          <Field label="Notes" className="mt-3"><Textarea value={notes} onChange={e => setNotes(e.target.value)} /></Field>
          {problem && <p className="mt-2 text-sm font-medium text-red-600">{problem}</p>}
        </div>
      )}
    </Modal>
  );
}
