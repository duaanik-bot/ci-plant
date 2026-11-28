// Planning › Recurring (design 2026-11-20 §8.1; master design row B31): entries that recur — rent, EMI, salary — and their runs.
// Props: { me, book, can }.
//
// GET /general-accounting/books/:id/recurring: each entry with its schedule, its next run, whether it is due and its last run. "Run due
// now" (POST …/run-due, as of the current date: Tally's F2 date, or another chosen) makes every due run's voucher, once (a second press finds
// them made), and then reverses the auto-reversing journals that are due (the Memo & reversing tab lists those); what it did opens in a
// drawer, each voucher a link. A run that the books refuse (a locked month, a ledger switched off) is kept as failed with the reason, and
// the entry waits on that day until it is put right or skipped. Opening an entry shows its runs; from there it is run on its own (POST
// /general-accounting/recurring/:id/run), its next run skipped with a reason, altered, or switched off.
//
// Making, altering and running are the `enter` capability's (whoever enters vouchers); approval rules apply to what a run submits. Keys:
// Alt+C creates a recurring entry; Ctrl+R… is the voucher form's; here Alt+N runs what is due now.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, Plus, Play } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, KpiCard, KpiRow, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { Chip } from '../SetupParts.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useNoAnswer from '../useNoAnswer.js';
import usePlanningRead from './usePlanningRead.js';
import Drawer from '../shell/Drawer.jsx';
import RecurringForm from './RecurringForm.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaExportProps } from '../../../lib/general-accounting/reports.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaFrequencyLabel } from '../../../lib/general-accounting/planning.js';

const RUN_TONE = { created: 'good', existing: 'neutral', failed: 'bad', skipped: 'muted' };
const RUN_WORD = { created: 'Made', existing: 'Already made', failed: 'Failed', skipped: 'Skipped' };
const ordinal = n => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;
export const gaScheduleText = r => `${gaFrequencyLabel(r.frequency)} on the ${r.day_of_month >= 31 ? 'last day' : ordinal(r.day_of_month)}, from ${gaDateText(r.start_on)}${r.end_on ? ` to ${gaDateText(r.end_on)}` : ''}`;

export const VoucherLink = ({ v }) => (v?.id ? (
  <Link to={`/general-accounting/vouchers?voucher=${v.id}`} className="font-semibold text-brand-600 hover:underline">{v.number ?? `draft #${v.id}`}</Link>
) : null);

// What a run-due press did, in a drawer.
export function RunResult({ result, onClose }) {
  const all = [...(result?.recurring ?? []).map(r => ({ ...r, what: r.name })), ...(result?.reversals ?? []).map(r => ({ ...r, what: `Reversal of ${r.number}`, run_on: r.due_on, voucher: r.reversal }))];
  return (
    <Drawer open={Boolean(result)} onClose={onClose} title="What the run did" subtitle={result ? `As of ${gaDateText(result.as_of)}` : ''}>
      {!all.length && <p className="py-6 text-center text-sm text-slate-500">Nothing was due.</p>}
      <ul className="divide-y divide-[#1D1D1F]/[0.06] text-sm">
        {all.map((r, i) => (
          <li key={i} className="flex items-start justify-between gap-3 py-2">
            <span className="min-w-0">
              <span className="block font-semibold text-[#1D1D1F]">{r.what}</span>
              <span className="text-xs text-slate-500">{gaDateText(r.run_on)}{r.message ? ` — ${r.message}` : ''}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <VoucherLink v={r.voucher} />
              <Chip tone={r.status === 'done' ? 'good' : r.status === 'waiting' ? 'info' : RUN_TONE[r.status] ?? 'neutral'}>
                {r.status === 'done' ? 'Reversed' : r.status === 'waiting' ? 'Waits for approval' : RUN_WORD[r.status] ?? r.status}
              </Chip>
            </span>
          </li>
        ))}
      </ul>
      {result?.more && <p className="mt-3 text-xs text-amber-700">More runs are due than one press makes: press Run due now again.</p>}
    </Drawer>
  );
}

export default function RecurringTab({ book, can }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const read = usePlanningRead(`/general-accounting/books/${book.id}/recurring`);
  const list = read.data?.recurring ?? null;
  const mayEnter = can('enter');
  const [asOf, setAsOf] = useState(period.date);
  const [form, setForm] = useState(null);            // {} to make, { recurring } to alter
  const [openId, setOpenId] = useState(null);
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState(false);
  const due = (list ?? []).filter(r => r.active && r.next_run_on && r.next_run_on <= asOf);

  const runDue = async () => {
    setRunning(true);
    try {
      const answer = await api.post(`/general-accounting/books/${book.id}/run-due`, { as_of: asOf });
      setResult(answer);
      const made = answer.recurring.filter(r => r.status === 'created').length + answer.reversals.filter(r => r.status === 'done' || r.status === 'waiting').length;
      const failed = answer.recurring.filter(r => r.status === 'failed').length + answer.reversals.filter(r => r.status === 'failed').length;
      if (failed) toast.error(`${failed} ${failed === 1 ? 'run was' : 'runs were'} refused: see why`);
      else toast.success(made ? `${made} ${made === 1 ? 'entry' : 'entries'} made` : 'Nothing was due');
      await read.reload();
    } catch (e) { noAnswer(e); } finally { setRunning(false); }
  };

  const keys = [
    mayEnter && { key: 'Alt+C', label: 'Create a recurring entry', rail: true, when: () => !form, run: () => setForm({}) },
    mayEnter && { key: 'Alt+N', label: 'Run due now', rail: true, when: () => !running && !form, run: () => { runDue(); } },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Recurring' });

  const columns = [
    { key: 'name', label: 'Entry', card: 'title',
      render: r => <button type="button" className="text-left font-semibold text-brand-600 hover:underline" onClick={() => setOpenId(r.id)}>{r.name}</button> },
    { key: 'voucher_type', label: 'Voucher', card: 'detail', render: r => gaTypeLabel(r.voucher_type) },
    { key: 'schedule', label: 'Schedule', card: 'subtitle', export: gaScheduleText, render: r => <span className="text-xs">{gaScheduleText(r)}</span> },
    { key: 'next_run_on', label: 'Next run', card: 'detail',
      render: r => (r.next_run_on ? <span className="flex items-center gap-1.5 whitespace-nowrap tabular-nums">{gaDateText(r.next_run_on)}{r.active && r.next_run_on <= asOf && <Chip tone="amber">Due</Chip>}</span> : 'Finished') },
    { key: 'run_mode', label: 'Each run', card: 'detail', render: r => (r.run_mode === 'submit' ? 'Submits' : 'Drafts') },
    { key: 'total_paise', label: 'Amount', align: 'right', card: 'metric', export: r => r.total_paise / 100, render: r => <span className="tabular-nums">{gaFormatINR(r.total_paise)}</span> },
    { key: 'last_run', label: 'Last run', card: 'detail', export: r => (r.last_run ? `${r.last_run.run_on} ${r.last_run.status}` : ''),
      render: r => (r.last_run ? (
        <span className="flex items-center gap-1.5 whitespace-nowrap"><Chip tone={RUN_TONE[r.last_run.status]}>{RUN_WORD[r.last_run.status]}</Chip>
          <VoucherLink v={r.last_run.voucher_id ? { id: r.last_run.voucher_id, number: r.last_run.number } : null} /></span>
      ) : <span className="text-xs text-slate-400">Not run yet</span>) },
    { key: 'active', label: '', card: 'detail', render: r => (r.active ? null : <Chip tone="muted">Switched off</Chip>) },
  ];

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_12.5rem]">
      <div className="min-w-0">
        <KpiRow cols={2}>
          <KpiCard compact icon={CalendarClock} label="Due now" value={list ? String(due.length) : '—'} sub={`as of ${gaDateText(asOf)}`} tone={due.length ? 'warn' : 'neutral'} />
          <KpiCard compact label="Recurring entries" value={list ? String(list.filter(r => r.active).length) : '—'} sub="switched on" />
        </KpiRow>
        <div className="mb-3 flex flex-wrap items-end justify-end gap-3">
          {mayEnter && (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="As of" className="w-40"><Input type="date" value={asOf} onChange={e => { if (e.target.value) setAsOf(e.target.value); }} /></Field>
              <Button variant="secondary" onClick={runDue} disabled={running}><Play size={14} /> Run due now</Button>
              <Button onClick={() => setForm({})}><Plus size={14} /> New</Button>
            </div>
          )}
        </div>
        <LoadNotice failed={read.failed} shown={Boolean(list)} what="the recurring entries" onRetry={read.reload} />
        <DataTable rows={list ?? []} columns={columns} serialNumber={false} getRowId={r => r.id} onRowClick={r => setOpenId(r.id)}
          rowClass={r => (r.active ? '' : 'opacity-60')}
          empty={list ? 'No recurring entries yet: rent, an EMI or salary each make one.' : read.failed ? 'The list couldn’t load' : 'Loading…'}
          {...gaExportProps(book, { name: 'Recurring entries', subtitle: book.name })} />
      </div>
      <ActionRail bindings={keys} title="Recurring" />

      {form && (
        <RecurringForm book={book} recurring={form.recurring ?? null} onClose={() => setForm(null)}
          onSaved={async () => { setForm(null); await read.reload(); }} />
      )}
      <RecurringDetail book={book} id={openId} asOf={asOf} mayEnter={mayEnter} onClose={() => setOpenId(null)}
        onEdit={recurring => { setOpenId(null); setForm({ recurring }); }} onRan={async answer => { setResult(answer); await read.reload(); }} />
      <RunResult result={result} onClose={() => setResult(null)} />
    </div>
  );
}

// One recurring entry in a drawer: its schedule, its lines, its runs, and what can be done with it.
function RecurringDetail({ book, id, asOf, mayEnter, onClose, onEdit, onRan }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const read = usePlanningRead(id ? `/general-accounting/recurring/${id}` : null);
  const r = read.data?.recurring ?? null;
  const [skipping, setSkipping] = useState(false);
  const [busy, setBusy] = useState(false);
  const post = async (path, body, done) => {
    setBusy(true);
    try { const answer = await api.post(`/general-accounting/recurring/${id}/${path}`, body); await done?.(answer); await read.reload(); return answer; }
    catch (e) { noAnswer(e); return null; } finally { setBusy(false); }
  };
  const toggle = async () => {
    setBusy(true);
    try { await api.put(`/general-accounting/recurring/${id}`, { active: !r.active }); toast.success(r.active ? 'Switched off' : 'Switched on'); await read.reload(); }
    catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  return (
    <Drawer open={Boolean(id)} onClose={onClose} width="lg" title={r?.name ?? '…'} subtitle={r ? `${gaTypeLabel(r.voucher_type)} · ${gaScheduleText(r)}` : ''}
      footer={r && mayEnter ? <>
        <Button variant="secondary" onClick={toggle} disabled={busy}>{r.active ? 'Switch off' : 'Switch on'}</Button>
        <Button variant="secondary" onClick={() => onEdit(r)}>Alter</Button>
        {r.active && r.next_run_on && <Button variant="secondary" onClick={() => setSkipping(true)} disabled={busy}>Skip next run</Button>}
        {r.active && <Button onClick={() => post('run', { as_of: asOf }, answer => { onRan(answer); })} disabled={busy}><Play size={14} /> Run up to {gaDateText(asOf)}</Button>}
      </> : null}>
      <LoadNotice failed={read.failed} shown={Boolean(r)} what="this recurring entry" onRetry={read.reload} />
      {r && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div><div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Next run</div>{r.next_run_on ? gaDateText(r.next_run_on) : 'Finished'}</div>
            <div><div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Each run</div>{r.run_mode === 'submit' ? 'Submits its voucher' : 'Makes a draft'}</div>
            <div><div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Amount</div><span className="tabular-nums">{gaFormatINR(r.total_paise)}</span></div>
            <div><div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Then</div>{(r.upcoming ?? []).slice(1).map(gaDateText).join(', ') || '—'}</div>
          </div>
          {r.template?.narration && <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-2 text-xs text-slate-600">{r.template.narration}</p>}
          <div>
            <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Runs</div>
            {!read.data.runs.length && <p className="text-xs text-slate-500">Not run yet.</p>}
            <ul className="divide-y divide-[#1D1D1F]/[0.06] text-sm">
              {read.data.runs.map(run => (
                <li key={run.id} className="flex items-start justify-between gap-3 py-1.5">
                  <span className="min-w-0"><span className="tabular-nums">{gaDateText(run.run_on)}</span>
                    {run.message && <span className="block text-xs text-slate-500">{run.message}</span>}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <VoucherLink v={run.voucher_id ? { id: run.voucher_id, number: run.number } : null} />
                    <Chip tone={RUN_TONE[run.status]}>{RUN_WORD[run.status]}</Chip>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {skipping && r && (
        <SkipRun day={r.next_run_on} onClose={() => setSkipping(false)}
          onSkip={reason => post('skip', { run_on: r.next_run_on, reason }, () => { setSkipping(false); toast.success(`The run of ${gaDateText(r.next_run_on)} is skipped`); })} />
      )}
    </Drawer>
  );
}

function SkipRun({ day, onClose, onSkip }) {
  const [reason, setReason] = useState('');
  return (
    <Modal open layer="nested" onClose={onClose} title={`Skip the run of ${gaDateText(day)}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => onSkip(reason)} disabled={!reason.trim()}>Skip it</Button></>}>
      <Field label="Why" required hint="Kept beside the run, in its history">
        <Textarea autoFocus value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}
