// Planning › Memo & reversing (master design rows B26–28, B59). Props: { me, book, can }.
//
//   Memorandum & optional   the book's memorandum vouchers (a note in voucher form) and optional vouchers (kept out of the books until made
//                           regular), all of them drafts: they never post as they are (the database refuses it). Their maker converts one
//                           to a regular draft — or converts and submits it at once, when it posts or waits for an Approver as any voucher
//                           does (POST /general-accounting/vouchers/:id/convert).
//   Auto-reversing          the journals that reverse themselves on a day (an accrual reversed on the 1st, say): where each stands —
//                           scheduled, due, reversed (by which voucher), waiting for an Approver, failed (and why), stopped. The run-due job
//                           reverses the due ones through the normal reversal, its approval rule included ("Run due now", as on the
//                           Recurring tab: one job does both); a posted one can be stopped, with a reason, and let run again.
//
// Every voucher number is a link to the voucher. The memorandum and optional vouchers are made on the voucher form (Ctrl+F10, Ctrl+L), and a
// journal's reversal day is set there too.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { Chip } from '../SetupParts.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useNoAnswer from '../useNoAnswer.js';
import usePlanningRead from './usePlanningRead.js';
import { RunResult, VoucherLink } from './RecurringTab.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaExportProps } from '../../../lib/general-accounting/reports.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaEntryClassLabel } from '../../../lib/general-accounting/planning.js';

const STATE = {
  draft: ['Not posted yet', 'neutral'], submitted: ['Waits for approval', 'info'], scheduled: ['Scheduled', 'neutral'], due: ['Due', 'amber'],
  waiting: ['Reversal waits for approval', 'info'], failed: ['Failed', 'bad'], reversed: ['Reversed', 'good'], cancelled: ['Stopped', 'muted'],
};

export default function MemoTab({ me, book, can }) {
  const [view, setView] = useState('memo');
  const memo = usePlanningRead(`/general-accounting/books/${book.id}/memo-vouchers`);
  const auto = usePlanningRead(`/general-accounting/books/${book.id}/auto-reversals`);
  return (
    <div>
      <SubTabs className="mb-3" active={view} onChange={setView} views={[
        { key: 'memo', label: 'Memorandum & optional', count: memo.data?.vouchers?.length },
        { key: 'auto', label: 'Auto-reversing', count: auto.data?.journals?.filter(j => j.state === 'due' || j.state === 'failed').length || undefined },
      ]} />
      {view === 'memo' ? <MemoList me={me} book={book} can={can} read={memo} /> : <AutoList book={book} can={can} read={auto} />}
    </div>
  );
}

function MemoList({ me, book, can, read }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const rows = read.data?.vouchers ?? null;
  const [busy, setBusy] = useState(null);
  const convert = async (row, submit) => {
    setBusy(row.id);
    try {
      const answer = await api.post(`/general-accounting/vouchers/${row.id}/convert`, { submit });
      toast.success(!submit ? 'Made regular: it waits in your drafts' : answer.voucher.status === 'posted' ? `Posted ${answer.voucher.number}` : 'Made regular and sent for approval');
      await read.reload();
    } catch (e) { noAnswer(e); await read.reload(); } finally { setBusy(null); }
  };
  const mine = row => row.created_by_id === me?.user?.id && can('enter');
  const columns = [
    { key: 'voucher_date', label: 'Date', card: 'subtitle', render: r => <span className="whitespace-nowrap tabular-nums">{gaDateText(r.voucher_date)}</span> },
    { key: 'entry_class', label: 'Kept as', card: 'detail', export: r => gaEntryClassLabel(r.entry_class),
      render: r => <Chip tone={r.entry_class === 'memo' ? 'slate' : 'info'}>{gaEntryClassLabel(r.entry_class)}</Chip> },
    { key: 'voucher_type', label: 'Voucher', card: 'detail', render: r => gaTypeLabel(r.voucher_type) },
    { key: 'narration', label: 'Narration', card: 'title',
      render: r => <Link to={`/general-accounting/vouchers?voucher=${r.id}`} className="text-brand-600 hover:underline">{r.narration || `Draft #${r.id}`}</Link> },
    { key: 'total_paise', label: 'Amount', align: 'right', card: 'metric', export: r => r.total_paise / 100, render: r => <span className="tabular-nums">{gaFormatINR(r.total_paise)}</span> },
    { key: 'created_by', label: 'Made by', card: 'detail' },
    { key: '_actions', label: '', card: 'actions', render: r => (mine(r) ? (
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="secondary" disabled={busy === r.id} onClick={() => convert(r, false)}>Make regular</Button>
        <Button size="sm" disabled={busy === r.id} onClick={() => convert(r, true)}>Make regular and submit</Button>
      </div>
    ) : null) },
  ];
  return (
    <>
      <p className="mb-2 text-xs text-slate-500">They never go into the books as they are. Make one regular to post it; Ctrl+F10 and Ctrl+L on the voucher form make them.</p>
      <LoadNotice failed={read.failed} shown={Boolean(rows)} what="the memorandum and optional vouchers" onRetry={read.reload} />
      <DataTable rows={rows ?? []} columns={columns} serialNumber={false} getRowId={r => r.id}
        empty={rows ? 'No memorandum or optional vouchers.' : read.failed ? 'The list couldn’t load' : 'Loading…'}
        {...gaExportProps(book, { name: 'Memorandum and optional vouchers', subtitle: book.name })} />
    </>
  );
}

function AutoList({ book, can, read }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const rows = read.data?.journals ?? null;
  const [asOf, setAsOf] = useState(period.date);
  const [result, setResult] = useState(null);
  const [stopping, setStopping] = useState(null);
  const [busy, setBusy] = useState(false);
  const runDue = async () => {
    setBusy(true);
    try { setResult(await api.post(`/general-accounting/books/${book.id}/run-due`, { as_of: asOf })); await read.reload(); }
    catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const hold = async (row, on, reason) => {
    setBusy(true);
    try {
      await api.post(`/general-accounting/vouchers/${row.id}/auto-reversal`, { hold: on, reason });
      toast.success(on ? 'Stopped: it will not be reversed' : 'It will be reversed on its day');
      setStopping(null);
      await read.reload();
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const columns = [
    { key: 'number', label: 'Journal', card: 'title', render: r => <VoucherLink v={{ id: r.id, number: r.number ?? `Draft #${r.id}` }} /> },
    { key: 'voucher_date', label: 'Dated', card: 'subtitle', render: r => <span className="whitespace-nowrap tabular-nums">{gaDateText(r.voucher_date)}</span> },
    { key: 'auto_reverse_on', label: 'Reverses on', card: 'detail', render: r => <span className="whitespace-nowrap tabular-nums">{gaDateText(r.auto_reverse_on)}</span> },
    { key: 'total_paise', label: 'Amount', align: 'right', card: 'metric', export: r => r.total_paise / 100, render: r => <span className="tabular-nums">{gaFormatINR(r.total_paise)}</span> },
    { key: 'state', label: 'Where it stands', card: 'detail', export: r => STATE[r.state]?.[0] ?? r.state,
      render: r => (
        <span className="flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5"><Chip tone={STATE[r.state]?.[1] ?? 'neutral'}>{STATE[r.state]?.[0] ?? r.state}</Chip>
            {r.reversal_number && <span className="text-xs">by {r.reversal_number}</span>}</span>
          {r.message && (r.state === 'failed' || r.state === 'cancelled') && <span className="text-[11px] text-slate-500">{r.message}</span>}
        </span>
      ) },
    { key: '_actions', label: '', card: 'actions', render: r => (can('enter') ? (
      r.state === 'scheduled' || r.state === 'due' || r.state === 'failed'
        ? <div className="flex justify-end"><Button size="sm" variant="secondary" onClick={() => setStopping(r)}>Stop</Button></div>
        : r.state === 'cancelled' ? <div className="flex justify-end"><Button size="sm" variant="secondary" disabled={busy} onClick={() => hold(r, false)}>Let it run</Button></div> : null
    ) : null) },
  ];
  return (
    <>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <p className="text-xs text-slate-500">A journal's reversal day is set on the voucher form. The job reverses it that day, through the normal approval.</p>
        {can('enter') && (
          <div className="flex items-end gap-2">
            <Field label="As of" className="w-40"><Input type="date" value={asOf} onChange={e => { if (e.target.value) setAsOf(e.target.value); }} /></Field>
            <Button variant="secondary" onClick={runDue} disabled={busy}><Play size={14} /> Run due now</Button>
          </div>
        )}
      </div>
      <LoadNotice failed={read.failed} shown={Boolean(rows)} what="the auto-reversing journals" onRetry={read.reload} />
      <DataTable rows={rows ?? []} columns={columns} serialNumber={false} getRowId={r => r.id}
        empty={rows ? 'No journal reverses itself yet.' : read.failed ? 'The list couldn’t load' : 'Loading…'}
        {...gaExportProps(book, { name: 'Auto-reversing journals', subtitle: book.name })} />
      {stopping && <StopReversal row={stopping} onClose={() => setStopping(null)} onStop={reason => hold(stopping, true, reason)} />}
      <RunResult result={result} onClose={() => setResult(null)} />
    </>
  );
}

function StopReversal({ row, onClose, onStop }) {
  const [reason, setReason] = useState('');
  return (
    <Modal open onClose={onClose} title={`Stop the reversal of ${row.number ?? 'this journal'}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => onStop(reason)} disabled={!reason.trim()}>Stop it</Button></>}>
      <Field label="Why" required hint="Kept with the journal's history">
        <Textarea autoFocus value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}
