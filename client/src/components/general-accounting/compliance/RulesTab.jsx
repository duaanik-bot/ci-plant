// Compliance › Rules: every tax and legal rule of the book, versioned, sourced and reviewed by a second person (design §8.3, §10).
//
//   GET  /general-accounting/tax-rules?book          every version, by area and key
//   GET  /general-accounting/tax-rules/:id           one rule's versions and history (the drawer)
//   POST /general-accounting/tax-rules               propose a version (a reason is required)                       Alt+C
//   POST /general-accounting/tax-rules/:id/review    approve (never your own proposal) or reject (with a reason)
//   POST /general-accounting/tax-rules/:id/retire    retire an active version (with a reason)
//   POST /general-accounting/books/:id/tax-rules/seed   propose the sourced rules the book does not have yet
//
// Only an active rule drives anything. A rule marked "Needs professional confirmation" is approved only with a note of who confirmed it.
import { useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, SearchInput, Select, Textarea, rowMatches, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import RecordPanel from '../RecordPanel.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_RULE_AREAS, GA_RULE_STATUSES, gaAreaLabel } from '../../../lib/general-accounting/compliance.js';
import { ConfidenceBadge, Note, useCompliance } from './parts.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';

const STATUS_TONE = { active: 'bg-emerald-50 text-emerald-700', proposed: 'bg-sky-50 text-sky-700', rejected: 'bg-gray-100 text-gray-500', retired: 'bg-gray-100 text-gray-500' };
const RuleStatus = ({ rule }) => (
  <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_TONE[rule.status] || ''}`}>
    {GA_RULE_STATUSES[rule.status]}{rule.in_force ? ' · in force' : ''}
  </span>
);
const windowText = r => `${r.effective_from} → ${r.effective_to || 'open'}`;
const Source = ({ rule }) => (rule.source_url
  ? <a href={rule.source_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-brand-600 hover:underline">{rule.source_title || 'Source'} <ExternalLink size={11} /></a>
  : <span className="text-slate-500">{rule.source_title || 'No source yet'}</span>);

export function ProposeModal({ start, onClose, onDone }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [f, setF] = useState(() => ({
    rule_key: start?.rule_key ?? '', area: start?.area ?? 'gst_rate', title: start?.title ?? '', applicability: start?.applicability ?? '',
    params: JSON.stringify(start?.params ?? {}, null, 2), effective_from: '', effective_to: '', source_title: start?.source_title ?? '',
    source_url: start?.source_url ?? '', source_kind: start?.source_kind ?? 'official', last_verified_on: '', verified_by: '',
    confidence: 'needs_professional_confirmation', change_reason: '',
  }));
  const [jsonProblem, setJsonProblem] = useState(null);
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  const save = async () => {
    let params;
    try { params = JSON.parse(f.params || '{}'); setJsonProblem(null); } catch { setJsonProblem('The params are not valid JSON.'); return; }
    const body = { ...f, book_id: book.id, params, effective_to: f.effective_to || null, last_verified_on: f.last_verified_on || null };
    if (await attempt(() => api.post('/general-accounting/tax-rules', body))) {
      toast?.success('Proposed — another person reviews it before it drives anything');
      onDone?.();
      onClose();
    }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Propose', run: save, inInputs: true }], { scope: 'Propose a rule' });
  return (
    <Modal open wide onClose={onClose} title={start ? `Propose a new version of ${start.rule_key}` : 'Propose a rule'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel (Esc)</Button><Button onClick={save}>Propose (Ctrl+A)</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Rule key" required hint={problems.rule_key || 'Like IN.GST.RATE.4819'}><Input autoFocus={!start} value={f.rule_key} onChange={set('rule_key')} disabled={Boolean(start)} /></Field>
        <Field label="Area" hint={problems.area}>
          <Select value={f.area} onChange={set('area')} disabled={Boolean(start)} options={Object.entries(GA_RULE_AREAS).map(([value, label]) => ({ value, label }))} />
        </Field>
        <Field label="Title" required className="sm:col-span-2" hint={problems.title}><Input autoFocus={Boolean(start)} value={f.title} onChange={set('title')} /></Field>
        <Field label="When it applies" required className="sm:col-span-2" hint={problems.applicability}><Textarea value={f.applicability} onChange={set('applicability')} /></Field>
        <Field label="Effective from" required hint={problems.effective_from}><Input type="date" value={f.effective_from} onChange={set('effective_from')} /></Field>
        <Field label="Effective to (blank: open)" hint={problems.effective_to}><Input type="date" value={f.effective_to} onChange={set('effective_to')} /></Field>
        <Field label="Params (what the calculations read)" className="sm:col-span-2" hint={jsonProblem || problems.params}>
          <Textarea className="font-mono text-xs" rows={6} value={f.params} onChange={set('params')} />
        </Field>
        <Field label="Source title" hint={problems.source_title}><Input value={f.source_title} onChange={set('source_title')} /></Field>
        <Field label="Source address (official pages are on gov.in)" hint={problems.source_url}><Input value={f.source_url} onChange={set('source_url')} placeholder="https://" /></Field>
        <Field label="Kind of source"><Select value={f.source_kind} onChange={set('source_kind')} options={[{ value: 'official', label: 'Official' }, { value: 'secondary', label: 'Secondary' }]} /></Field>
        <Field label="Confidence" hint={problems.confidence}>
          <Select value={f.confidence} onChange={set('confidence')} options={[{ value: 'verified', label: 'Verified — official source' }, { value: 'needs_professional_confirmation', label: 'Needs professional confirmation' }]} />
        </Field>
        <Field label="Source last checked on" hint={problems.last_verified_on}><Input type="date" value={f.last_verified_on} onChange={set('last_verified_on')} /></Field>
        <Field label="Checked by"><Input value={f.verified_by} onChange={set('verified_by')} /></Field>
        <Field label="Why this version (required)" required className="sm:col-span-2" hint={problems.change_reason}><Textarea value={f.change_reason} onChange={set('change_reason')} /></Field>
      </div>
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function DecisionModal({ rule, kind, onClose, onDone }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [note, setNote] = useState('');
  const confirmNeeded = kind === 'approve' && rule.confidence === 'needs_professional_confirmation';
  const save = async () => {
    const write = kind === 'retire'
      ? () => api.post(`/general-accounting/tax-rules/${rule.id}/retire`, { reason: note })
      : () => api.post(`/general-accounting/tax-rules/${rule.id}/review`, { decision: kind, note: note || null });
    if (await attempt(write)) { toast?.success(kind === 'approve' ? 'Approved — now active' : kind === 'reject' ? 'Rejected' : 'Retired'); onDone?.(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Review a rule' });
  const label = kind === 'approve' ? (confirmNeeded ? 'Who confirmed it, and when (required)' : 'Note (optional)') : kind === 'reject' ? 'Why is it rejected? (required)' : 'Why is it retired? (required)';
  return (
    <Modal open onClose={onClose} title={`${kind === 'approve' ? 'Approve' : kind === 'reject' ? 'Reject' : 'Retire'} ${rule.rule_key} v${rule.version}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel (Esc)</Button><Button variant={kind === 'approve' ? 'primary' : 'danger'} onClick={save}>Accept (Ctrl+A)</Button></>}>
      {kind === 'approve' && <Note className="mb-3">Approving makes this version drive the calculations from {rule.effective_from}. A version it supersedes ends the day before this one starts; one that starts the same day is retired.</Note>}
      <Field label={label} hint={problems.note || problems.reason}><Textarea autoFocus value={note} onChange={e => setNote(e.target.value)} /></Field>
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function RuleDrawer({ id, onClose, onChanged }) {
  const { me, book, can, version } = useCompliance();
  const { data } = useReport(`/general-accounting/tax-rules/${id}`, version);
  const [decide, setDecide] = useState(null);
  const [propose, setPropose] = useState(false);
  const rule = data?.rule;
  return (
    <Drawer open onClose={onClose} width="xl" title={rule ? rule.title : 'Rule'} subtitle={rule ? `${rule.rule_key} · ${gaAreaLabel(rule.area)}` : null}
      footer={rule && can('rule_propose') ? <Button size="sm" variant="secondary" onClick={() => setPropose(true)}>Propose a new version</Button> : null}>
      {!data && <p className="text-sm text-slate-400">Loading…</p>}
      {data && (
        <div className="space-y-4">
          {data.versions.map(v => (
            <div key={v.id} className={`rounded-2xl border p-4 ${v.in_force ? 'border-emerald-200 bg-emerald-50/30' : 'border-[#1D1D1F]/[0.07] bg-white/70'}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2"><b>v{v.version}</b><RuleStatus rule={v} /><ConfidenceBadge confidence={v.confidence} /></div>
                <span className="text-xs tabular-nums text-slate-500">{windowText(v)}</span>
              </div>
              <p className="mt-2 text-sm">{v.title}</p>
              <p className="mt-1 text-xs text-slate-600">{v.applicability}</p>
              <pre className="mt-2 max-h-48 overflow-auto rounded-xl bg-[#1D1D1F]/[0.04] p-2 text-[11px] leading-snug">{JSON.stringify(v.params, null, 2)}</pre>
              <div className="mt-2 space-y-0.5 text-xs text-slate-500">
                <div>Source: <Source rule={v} />{v.last_verified_on ? ` · checked ${v.last_verified_on}` : ''}{v.verified_by ? ` by ${v.verified_by}` : ''}</div>
                <div>Proposed by {v.proposed_by || 'the system'}: {v.change_reason || '—'}</div>
                {v.reviewed_by && <div>{v.status === 'rejected' ? 'Rejected' : 'Reviewed'} by {v.reviewed_by}{v.review_note ? `: ${v.review_note}` : ''}</div>}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {v.status === 'proposed' && can('rule_review') && v.proposed_by_id !== me?.user?.id && <Button size="sm" onClick={() => setDecide({ rule: v, kind: 'approve' })}>Approve</Button>}
                {v.status === 'proposed' && (can('rule_review') || v.proposed_by_id === me?.user?.id) && (
                  <Button size="sm" variant="secondary" onClick={() => setDecide({ rule: v, kind: 'reject' })}>{v.proposed_by_id === me?.user?.id ? 'Withdraw' : 'Reject'}</Button>
                )}
                {v.status === 'proposed' && v.proposed_by_id === me?.user?.id && <span className="self-center text-xs text-slate-400">Another person reviews what you propose.</span>}
                {v.status === 'active' && can('rule_review') && <Button size="sm" variant="secondary" onClick={() => setDecide({ rule: v, kind: 'retire' })}>Retire</Button>}
              </div>
            </div>
          ))}
          <div>
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">History</h4>
            <ul className="space-y-1 text-xs text-slate-600">
              {data.history.map(a => <li key={a.id}><span className="tabular-nums text-slate-400">{String(a.at).slice(0, 16).replace('T', ' ')}</span> · {a.user_name} · {a.action}{a.reason ? ` — ${a.reason}` : ''}</li>)}
            </ul>
          </div>
          {/* the rule's comments, tasks and documents (the collaboration slice): a CA's question about a rate, the notification read */}
          {rule && <RecordPanel book={book} entity="tax_rule" entityId={rule.id} />}
        </div>
      )}
      {decide && <DecisionModal rule={decide.rule} kind={decide.kind} onClose={() => setDecide(null)} onDone={onChanged} />}
      {propose && rule && <ProposeModal start={data.versions[0]} onClose={() => setPropose(false)} onDone={onChanged} />}
    </Drawer>
  );
}

export default function RulesTab() {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const [area, setArea] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(null);
  const [propose, setPropose] = useState(false);
  const { data, failed, reload } = useReport(`/general-accounting/tax-rules?book=${book.id}`, version);
  // One row a key: the version in force, else the newest.
  const keys = useMemo(() => {
    const by = new Map();
    for (const r of data?.rules ?? []) {
      const have = by.get(r.rule_key);
      const better = !have || (r.in_force && !have.in_force) || (!have.in_force && r.version > have.version);
      by.set(r.rule_key, { ...(better ? r : have), versions: (have?.versions ?? 0) + 1, waiting: (have?.waiting ?? 0) + (r.status === 'proposed' ? 1 : 0) });
    }
    return [...by.values()];
  }, [data]);
  const shown = keys.filter(r => (!area || r.area === area) && (!status || r.status === status || (status === 'proposed' && r.waiting))
    && (!search.trim() || rowMatches(r, search)));
  const seed = async () => {
    try {
      const r = await api.post(`/general-accounting/books/${book.id}/tax-rules/seed`, {});
      toast?.success(r.created.length ? `${r.created.length} sourced rules proposed — each waits for a review` : 'The book already has every sourced rule');
      bump();
    } catch { /* api.js said why */ }
  };
  const hot = [
    { key: 'Alt+C', label: 'Propose a rule', run: () => setPropose(true), when: () => can('rule_propose'), bar: true },
  ];
  useGaHotkeys(hot, { scope: 'Rules' });
  const columns = [
    { key: 'area', label: 'Area', card: 'metric', render: r => gaAreaLabel(r.area) },
    { key: 'rule_key', label: 'Rule', card: 'title', render: r => <span className="font-mono text-xs font-semibold">{r.rule_key}</span> },
    { key: 'title', label: 'What it says', card: 'subtitle', render: r => <span className="block max-w-[28rem] truncate" title={r.title}>{r.title}</span> },
    { key: 'status', label: 'Status', render: r => <span className="flex flex-wrap items-center gap-1"><RuleStatus rule={r} />{r.waiting > 0 && r.status !== 'proposed' && <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs text-sky-700">{r.waiting} waiting</span>}</span> },
    { key: 'window', label: 'In force', card: 'detail', sortValue: r => r.effective_from, export: r => windowText(r), render: r => <span className="whitespace-nowrap text-xs tabular-nums">v{r.version} · {windowText(r)}</span> },
    { key: 'confidence', label: 'Confidence', card: 'detail', render: r => <ConfidenceBadge confidence={r.confidence} /> },
    { key: 'last_verified_on', label: 'Last checked', card: 'detail', render: r => r.last_verified_on || '—' },
  ];
  return (
    <div className="space-y-4">
      <Note tone="quiet">Every rate, threshold and due date lives here with its source. A rule drives a calculation only once a second person
        has reviewed it; rules marked “Needs professional confirmation” wait for the CA.</Note>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Area" className="w-48">
          <Select value={area} onChange={e => setArea(e.target.value)} options={[{ value: '', label: 'Every area' }, ...Object.entries(GA_RULE_AREAS).map(([value, label]) => ({ value, label }))]} />
        </Field>
        <Field label="Status" className="w-44">
          <Select value={status} onChange={e => setStatus(e.target.value)} options={[{ value: '', label: 'Any' }, ...Object.entries(GA_RULE_STATUSES).map(([value, label]) => ({ value, label }))]} />
        </Field>
        <SearchInput value={search} onChange={setSearch} placeholder="Search rules" />
        <div className="ml-auto flex gap-2">
          {can('rule_propose') && data?.seed_missing > 0 && <Button size="sm" variant="secondary" onClick={seed}>Propose the sourced rules ({data.seed_missing})</Button>}
          {can('rule_propose') && <Button size="sm" onClick={() => setPropose(true)}>Propose a rule (Alt+C)</Button>}
        </div>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the rules" onRetry={reload} />
      <DataTable columns={columns} rows={shown} getRowId={r => r.rule_key} onRowClick={r => setOpen(r.id)}
        empty={data ? (keys.length ? 'No rule matches.' : 'No rules yet: propose the sourced rules to start.') : 'Loading…'}
        exportName={book.can_export ? `Tax rules — ${book.name}` : undefined} />
      <KeyBar bindings={hot} sticky={false} />
      {open && <RuleDrawer id={open} onClose={() => setOpen(null)} onChanged={bump} />}
      {propose && <ProposeModal onClose={() => setPropose(false)} onDone={bump} />}
    </div>
  );
}
