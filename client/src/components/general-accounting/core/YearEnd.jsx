// Setup › Year-end (master design row B23): closing a financial year, as five plain steps on one screen. Props: { book, can }.
//
//   1  The checklist: what is left in the year — drafts (memorandum and optional vouchers among them: they never post), entries waiting
//      for an Approver, bank lines not matched, compliance not recorded as filed, months not locked, the next year not set up, a later
//      month already closing or locked, switched-off ledgers that still hold income or expense. Warnings, each with the screen that fixes it.
//   2  The closing journals: every income and expense ledger to the Profit & Loss A/c as at 31 March, and, if a capital ledger is picked,
//      the year's result on to it. They are DRAFTS, tagged 'yearend': the maker submits each, an Approver approves it, as any entry.
//   3  Lock the year: every open or closing month to locked (the months' own moves, each audited). Unlocking is Setup › Months & Years.
//   4  The next year: set up if it is not, and the year's series that restart every 1 April carried into it; the defaults restart by
//      themselves.
//   5  The proof: the balances the next year opens with (the ledger is continuous), with the income and expense ledgers at zero and the
//      two sides equal.
//
//   GET  /general-accounting/books/:id/year-end?year             everything above (view)
//   POST /general-accounting/books/:id/year-end/closing          draft the closing journals (enter)
//   POST /general-accounting/vouchers/:id/submit · /approve      the closing journals' normal path (the Vouchers routes)
//   POST /general-accounting/books/:id/year-end/lock             lock the year (approve)
//   POST /general-accounting/books/:id/year-end/next-year        set up the next year, carry its numbering (admin)
//
// Keys (rail and bar): Alt+J drafts the closing journals, Alt+L locks the year, Alt+N sets up the next year. Nothing here is a hard block:
// every step can be taken with warnings standing, and says what they are first.
import { useState } from 'react';
import { CheckCircle2, CircleAlert, ExternalLink } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, Select, useToast } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { Chip } from '../SetupParts.jsx';
import useNoAnswer from '../useNoAnswer.js';
import ActionRail from '../shell/ActionRail.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaShell } from '../shell/context.js';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { Amount, Skeletons, Step, useCoreRead } from './CoreParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaPeriodLabel } from '../../../lib/general-accounting/periods.js';
import { gaUnsorted } from '../../../lib/general-accounting/reports.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaCheckTone } from '../../../lib/general-accounting/core.js';

const STATUS_TONE = { draft: 'neutral', submitted: 'amber', posted: 'good', discarded: 'muted' };
const MONTH_TONE = { open: 'good', closing: 'amber', locked: 'slate', before_books: 'muted' };
const resultText = net => (net === 0 ? 'nil' : net < 0 ? `a profit of ${gaFormatINR(-net)}` : `a loss of ${gaFormatINR(net)}`);

export default function YearEnd({ book, can }) {
  useGaCrumb('Year-end');
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const shell = useGaShell();
  const [yearId, setYearId] = useState(null);
  const url = `/general-accounting/books/${book.id}/year-end${yearId ? `?year=${yearId}` : ''}`;
  const { data, failed, reload } = useCoreRead(url);
  const [capital, setCapital] = useState('');
  const [busy, setBusy] = useState(null);
  const [confirmLock, setConfirmLock] = useState(false);
  const [showLines, setShowLines] = useState(false);
  const year = data?.year ?? null;

  const act = async (what, fn) => {
    if (busy) return;
    setBusy(what);
    try { await fn(); } catch (e) { noAnswer(e); } finally { setBusy(null); await reload(); }
  };
  const draft = () => act('draft', async () => {
    const done = await api.post(`/general-accounting/books/${book.id}/year-end/closing`, { year_id: year.id, capital_ledger_id: capital ? Number(capital) : null });
    if (done.drafted.length) toast.success(`${done.drafted.length === 1 ? 'One closing journal' : `${done.drafted.length} closing journals`} drafted. Submit ${done.drafted.length === 1 ? 'it' : 'each'} for approval below.`);
    for (const note of done.notes) toast.info(note);
  });
  const submit = v => act(`v${v.id}`, async () => {
    const done = await api.post(`/general-accounting/vouchers/${v.id}/submit`, {});
    toast.success(done.voucher.status === 'posted' ? `Posted as ${done.voucher.number}` : 'Sent to an Approver');
  });
  const approve = v => act(`v${v.id}`, async () => {
    const done = await api.post(`/general-accounting/vouchers/${v.id}/approve`, {});
    toast.success(`Approved and posted as ${done.voucher.number}`);
  });
  const lock = () => act('lock', async () => {
    const done = await api.post(`/general-accounting/books/${book.id}/year-end/lock`, { year_id: year.id });
    toast.success(done.locked.length ? `${year.label} is locked: ${done.locked.join(', ')}` : `Every month of ${year.label} was locked already`);
    setConfirmLock(false);
  });
  const nextYear = () => act('next', async () => {
    const done = await api.post(`/general-accounting/books/${book.id}/year-end/next-year`, { year_id: year.id });
    const carried = done.numbering.carried.map(c => `${c.from} → ${c.to}`);
    toast.success([done.created ? `${done.next_year.label} is set up` : `${done.next_year.label} was set up already`,
      carried.length ? `numbering carried: ${carried.join(', ')}` : null].filter(Boolean).join(' · '));
    for (const s of done.numbering.skipped) toast.info(s.reason);
  });

  const closing = data?.closing ?? null;
  const pendingAny = closing ? closing.pending_pl + closing.pending_capital > 0 : false;
  const warnings = (data?.checks ?? []).filter(c => c.count > 0 && c.key !== 'months_open');
  const keys = [
    can('enter') && { key: 'Alt+J', label: 'Draft closing journals', rail: true, bar: true, when: () => Boolean(year) && !busy, run: draft },
    can('approve') && { key: 'Alt+L', label: year ? `Lock ${year.label}` : 'Lock the year', rail: true, bar: true, when: () => Boolean(year) && !busy, run: () => setConfirmLock(true) },
    can('admin') && { key: 'Alt+N', label: data?.next_year ? `Numbering into ${data.next_label}` : `Set up ${data?.next_label ?? 'the next year'}`, rail: true, bar: true,
      when: () => Boolean(year) && !busy, run: nextYear },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Year-end' });

  const open = to => to && shell.open(to);
  const openVoucher = id => shell.open(`vouchers?voucher=${id}`);
  const openLedger = (id, from, to) => shell.open(`reports/ledger?ledger=${id}&from=${from}&to=${to}`);

  const journalColumns = gaUnsorted([
    { key: 'kind', label: 'Journal', card: 'title', render: r => (r.key.kind === 'pl' ? `Income and expense to P&L A/c · part ${r.key.n}` : `Result to capital · ${r.key.n}`) },
    { key: 'number', label: 'Number', card: 'subtitle', render: r => (
      <button type="button" className="font-mono text-sm font-semibold text-brand-600 hover:underline" onClick={() => openVoucher(r.id)}>{r.number ?? 'Draft'}</button>
    ) },
    { key: 'status', label: 'Status', card: 'detail', render: r => (
      <span className="flex flex-wrap items-center gap-1">
        <Chip tone={r.reversed_by_id ? 'muted' : STATUS_TONE[r.status] ?? 'neutral'}>{r.reversed_by_id ? `Reversed by ${r.reversed_by_number}` : r.status}</Chip>
        {r.last_reject_reason && r.status === 'draft' && <Chip tone="bad" title={r.last_reject_reason}>Sent back</Chip>}
      </span>
    ) },
    { key: 'total_paise', label: 'Amount', align: 'right', card: 'metric', render: r => <Amount paise={r.total_paise} /> },
    { key: '_do', label: '', card: 'actions', render: r => (
      <div className="flex justify-end gap-1.5">
        {r.status === 'draft' && can('enter') && <Button size="sm" disabled={Boolean(busy)} onClick={() => submit(r)}>Submit</Button>}
        {r.status === 'submitted' && can('approve') && <Button size="sm" disabled={Boolean(busy)} onClick={() => approve(r)}>Approve</Button>}
      </div>
    ) },
  ]);
  const lineColumns = gaUnsorted([
    { key: 'name', label: 'Ledger', card: 'title', render: r => (
      <button type="button" className="text-left font-medium text-brand-600 hover:underline" onClick={() => openLedger(r.ledger_id, year.start_date, year.end_date)}>{r.name}</button>
    ) },
    { key: 'group_name', label: 'Group', card: 'subtitle' },
    { key: 'dims', label: 'Tagged', card: 'detail', render: r => (Object.keys(r.dims).length ? `${Object.keys(r.dims).length} dimension${Object.keys(r.dims).length === 1 ? '' : 's'}` : '') },
    { key: 'bal_paise', label: 'Balance', align: 'right', card: 'metric', render: r => <Amount paise={r.bal_paise} drcr /> },
  ]);
  const proofColumns = gaUnsorted([
    { key: 'name', label: 'Ledger', card: 'title', render: r => (
      <button type="button" className="text-left font-medium text-brand-600 hover:underline"
        onClick={() => openLedger(r.ledger_id, data.proof.opens, data.next_year?.end_date ?? data.proof.opens)}>{r.name}</button>
    ) },
    { key: 'primary_group', label: 'Group', card: 'subtitle', render: r => (r.group_name === r.primary_group ? r.primary_group : `${r.primary_group} › ${r.group_name}`) },
    { key: 'balance_paise', label: `Opens ${data?.proof ? gaDateText(data.proof.opens) : ''}`, align: 'right', card: 'metric', render: r => <Amount paise={r.balance_paise} drcr /> },
  ]);

  return (
    <div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Field label="Financial year to close" className="w-52">
              <Select value={year ? String(year.id) : ''} onChange={e => setYearId(e.target.value ? Number(e.target.value) : null)}
                options={(data?.years ?? []).map(y => ({ value: String(y.id), label: y.label }))} />
            </Field>
            {year && <p className="text-xs text-[#6E6E73]">{gaDateText(year.start_date)} to {gaDateText(year.end_date)} · the ledger is continuous: balances run on into {data.next_label} by themselves.</p>}
          </div>
          <LoadNotice failed={failed} shown={Boolean(data)} what="the year-end" onRetry={reload} />
          {!data && !failed && <Skeletons rows={10} />}
          {data && !year && <p className="py-10 text-center text-sm text-[#6E6E73]">This book has no financial year yet.</p>}

          {data && year && (
            <>
              <Step n={1} title="What is left in the year" hint="Warnings, never blocks: each opens the screen that clears it.">
                <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                  {data.checks.map(c => (
                    <li key={c.key} className="flex min-w-0 flex-col gap-1 rounded-2xl border border-white/70 bg-white/55 px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-sm font-semibold text-[#1D1D1F]">
                          {c.count > 0 ? <CircleAlert size={14} className="text-amber-600" /> : <CheckCircle2 size={14} className="text-emerald-600" />}
                          {c.label}
                        </span>
                        <Chip tone={gaCheckTone(c.count)}>{c.count > 0 ? c.count : 'Clear'}</Chip>
                      </div>
                      {c.count > 0 && <p className="text-xs text-[#6E6E73]">{c.detail}</p>}
                      {c.count > 0 && c.to && (
                        <button type="button" className="mt-auto self-start text-xs font-semibold text-brand-600 hover:underline" onClick={() => open(c.to)}>Open</button>
                      )}
                    </li>
                  ))}
                </ul>
              </Step>

              <Step n={2} title="The closing journals"
                hint={`Every income and expense ledger to the Profit & Loss A/c, dated ${gaDateText(year.end_date)}; and, if you pick one, the year's result on to the proprietor's capital ledger. Drafts: each is submitted and approved like any entry.`}
                actions={can('enter') && (
                  <>
                    <Field label="Result to (optional)" className="w-60">
                      <Select value={capital} onChange={e => setCapital(e.target.value)} placeholder="Keep it in P&L A/c"
                        options={[{ value: '', label: 'Keep it in the P&L A/c' }, ...data.capital_choices.map(l => ({ value: String(l.id), label: l.name }))]} />
                    </Field>
                    <Button onClick={draft} disabled={Boolean(busy)}>{busy === 'draft' ? 'Drafting…' : 'Draft closing journals'}</Button>
                  </>
                )}>
                <p className="text-sm text-[#1D1D1F]">
                  {closing.open.count
                    ? <>{closing.open.count} income and expense {closing.open.count === 1 ? 'balance is' : 'balances are'} left to close as at {gaDateText(year.end_date)}: {resultText(closing.open.net_paise)}.{' '}
                      <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => setShowLines(true)}>See them</button></>
                    : <>Every income and expense ledger is at zero as at {gaDateText(year.end_date)}.</>}
                  {pendingAny && closing.after_pending.count === 0 && closing.open.count > 0 && ' Once the closing journals on their way post, nothing is left.'}
                </p>
                {closing.inactive.length > 0 && (
                  <p className="mt-1 text-xs text-amber-700">
                    Switched off, so not closed: {closing.inactive.map(l => `${l.name} (${gaFormatINR(l.bal_paise, { drcr: true })})`).join(', ')}. Switch {closing.inactive.length === 1 ? 'it' : 'them'} on in the chart of accounts and draft again.
                  </p>
                )}
                <p className="mt-1 text-xs text-[#6E6E73]">
                  The year's closing journals, drafted or posted, move {resultText(-closing.result_paise)} into the P&amp;L A/c and {gaFormatINR(closing.transferred_paise)} on to capital
                  {data.pl_ledger ? ` · the P&L A/c stands at ${gaFormatINR(data.pl_ledger.balance_paise, { drcr: true })}` : ''}.
                </p>
                {closing.journals.length > 0 && (
                  <div className="mt-3">
                    <DataTable rows={closing.journals} columns={journalColumns} serialNumber={false} getRowId={r => r.id} empty="No closing journal yet." />
                  </div>
                )}
              </Step>

              <Step n={3} title={`Lock ${year.label}`} hint="Every open or closing month moves to locked, so nothing more posts into the year. An Approver unlocks a month in Setup › Months & Years, with a reason."
                actions={can('approve') && <Button variant="secondary" onClick={() => setConfirmLock(true)} disabled={Boolean(busy)}>{busy === 'lock' ? 'Locking…' : `Lock ${year.label}`}</Button>}>
                <ul className="flex flex-wrap gap-1.5">
                  {data.months.map(m => (
                    <li key={m.id} className="flex items-center gap-1.5 rounded-full border border-white/70 bg-white/60 px-2.5 py-1 text-xs">
                      <span className="font-semibold text-[#1D1D1F]">{m.label}</span><Chip tone={MONTH_TONE[m.status] ?? 'neutral'}>{gaPeriodLabel(m.status)}</Chip>
                    </li>
                  ))}
                </ul>
              </Step>

              <Step n={4} title={data.next_year ? `${data.next_label} is set up` : `Set up ${data.next_label}`}
                hint="Default series restart by themselves (a new year, a new number). A series of this year that restarts every 1 April is carried over with the year in its text moved on."
                actions={can('admin') && <Button variant="secondary" onClick={nextYear} disabled={Boolean(busy)}>{data.next_year ? `Carry numbering into ${data.next_label}` : `Set up ${data.next_label}`}</Button>}>
                {data.numbering.length === 0
                  ? <p className="text-sm text-[#6E6E73]">No series is set for {year.label}: {data.next_label} numbers every type the default way ({book.code}-SV-{data.next_year?.short ?? ''}…).</p>
                  : (
                    <ul className="space-y-1 text-sm">
                      {data.numbering.map(n => (
                        <li key={n.voucher_type} className="flex flex-wrap items-center gap-2">
                          <span className="w-28 font-semibold text-[#1D1D1F]">{n.label}</span>
                          <span className="font-mono text-xs">{n.from}</span>
                          {n.to ? <><span className="text-[#86868B]">→</span><span className="font-mono text-xs font-semibold">{n.to}</span></> : <span className="text-xs text-[#6E6E73]">{n.note}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
              </Step>

              <Step n={5} title={`What ${data.next_label} opens with`}
                hint={`Every ledger's balance as at ${gaDateText(year.end_date)}: the ledger is continuous, so this is the next year's opening trial balance.`}
                actions={data.next_year && (
                  <Button size="sm" variant="secondary" onClick={() => shell.open(`reports/trial-balance?from=${data.proof.opens}&to=${data.proof.opens}`)}>
                    Trial balance of {data.next_label} <ExternalLink size={12} />
                  </Button>
                )}>
                <div className="mb-2 flex flex-wrap gap-2">
                  <Chip tone={data.proof.income_expense_open.count === 0 ? 'good' : 'amber'}>
                    {data.proof.income_expense_open.count === 0 ? 'Income and expense open at zero'
                      : `${data.proof.income_expense_open.count} income and expense balances still open (${gaFormatINR(data.proof.income_expense_open.net_paise, { drcr: true })})`}
                  </Chip>
                  <Chip tone={data.proof.totals.balanced ? 'good' : 'bad'}>
                    Dr {gaFormatINR(data.proof.totals.dr_paise)} {data.proof.totals.balanced ? '=' : '≠'} Cr {gaFormatINR(data.proof.totals.cr_paise)}
                  </Chip>
                </div>
                <DataTable rows={data.proof.ledgers} columns={proofColumns} serialNumber={false} getRowId={r => r.ledger_id}
                  empty="Nothing has been posted in this book up to the year end." exportName={book.can_export ? `Opening balances ${data.next_label}` : undefined}
                  exportSubtitle={`${book.name} · as at ${gaDateText(year.end_date)}`} />
              </Step>
            </>
          )}
        </div>
        <ActionRail bindings={keys} title="Year-end" />
      </div>
      <KeyBar bindings={keys} />

      <ConfirmDialog open={confirmLock} onClose={() => setConfirmLock(false)} onConfirm={lock} confirmLabel={year ? `Lock ${year.label}` : 'Lock'}
        title={year ? `Lock ${year.label}?` : ''}
        message={warnings.length
          ? `Every open or closing month moves to locked. Still standing: ${warnings.map(w => `${w.label.toLowerCase()} (${w.count})`).join('; ')}. You can lock with these standing; unlocking is an Approver's, with a reason.`
          : 'Every open or closing month moves to locked, so nothing more posts into the year. Unlocking is an Approver\'s, with a reason.'} />
      {data && year && (
        <Drawer open={showLines} onClose={() => setShowLines(false)} width="lg" title={`Left to close, ${year.label}`}
          subtitle={`Balances as at ${gaDateText(year.end_date)}: ${resultText(closing.open.net_paise)}`}>
          <DataTable rows={closing.open.lines} columns={lineColumns} serialNumber={false} getRowId={r => `${r.ledger_id}:${JSON.stringify(r.dims)}`} empty="Nothing left to close." />
        </Drawer>
      )}
    </div>
  );
}
