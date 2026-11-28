// Banking › Reconciliation (design 2026-11-20 §8.5; master design §4 row B14): the bank reconciliation statement of an account as on a day —
// the balance as per the books; what the books hold that the bank has not passed (deposits not yet credited, cheques not yet presented);
// what the bank shows that the books do not (credits and debits not yet entered); the balance the bank should show; the statement's own
// balance (its last line by the day, carried through any later lines without one; or typed); and the difference, which is what is left to
// find. Completed, it is kept exactly as it stood (the database refuses to change it), with its history; one completed with a difference
// says so. Every total drills to its items, every item to its voucher; printed on the book's letterhead, exported to Excel or PDF.
//
// Keys (scope 'Reconciliation summary'): F4 another account · F2 the day · Ctrl+A complete · Ctrl+P print · F5 the matching, reconciled shown
// · I import a statement.
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Scale } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, ExportMenu, Field, Input, KpiCard, KpiRow, Textarea, useToast } from '../../ui.jsx';
import RecordPanel from '../RecordPanel.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import Drawer from '../shell/Drawer.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaAccountLabel } from '../../../lib/general-accounting/banking.js';
import { AccountSelect, AmountField, Chip, Day, DrillLink, Money, ReadNotice, Skeleton, VoucherLink, useBankRead } from './parts.jsx';

export default function ReconciliationTab({ book, can, accounts, account, setAccount, openTab, today }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account) ?? null;
  const usable = a && a.kind !== 'cash';
  const [asOn, setAsOn] = useState(today);
  const [typed, setTyped] = useState(null);
  const [notes, setNotes] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [openRecon, setOpenRecon] = useState(null);
  const [key, setKey] = useState(() => gaNewSaveKey());
  const shown = useRef(null);
  // The day it opens on: the account's last statement day, when it has one; else today.
  useEffect(() => {
    if (a && shown.current !== a.id) { shown.current = a.id; setAsOn(a.last_statement_on ?? today); setTyped(null); }
  }, [a, today]);
  const url = usable ? `/general-accounting/banking/reconciliation?${new URLSearchParams({ account: String(account), as_on: asOn,
    ...(typed != null ? { statement_balance_paise: String(typed) } : {}) })}` : null;
  const { data, failed, reload } = useBankRead(url);
  const history = useBankRead(usable ? `/general-accounting/banking/reconciliations?account=${account}` : null);
  const f = data?.figures;
  const mayReconcile = can('reconcile');
  const printUrl = () => openTab('reconciliation', { print: 'brs', as_on: asOn, ...(typed != null ? { statement_balance_paise: typed } : {}) });

  const complete = async () => {
    try {
      const out = await api.post('/general-accounting/banking/reconciliations', { bank_account_id: account, as_on: asOn, statement_balance_paise: typed,
        notes: notes.trim() || null, accept_difference: f.difference_paise !== 0, client_key: key });
      toast.success(`Reconciled as on ${gaDateText(out.recon.as_on)}${out.recon.difference_paise ? `, with a difference of ${gaFormatINR(out.recon.difference_paise)} noted` : ''}`);
      setNotes(''); setKey(gaNewSaveKey());
      await Promise.all([reload(), history.reload()]);
      return out;
    } catch (e) { noAnswer(e); throw e; }
  };
  const nextAccount = () => {
    const list = (accounts ?? []).filter(x => x.active && x.kind !== 'cash');
    if (!list.length) return;
    const at = list.findIndex(x => x.id === account);
    setAccount(list[(at + 1) % list.length].id);
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Complete', hint: 'kept as it stands', run: () => (f.difference_paise === 0 ? complete() : setConfirming(true)), rail: true, inInputs: true,
      when: () => mayReconcile && Boolean(f) && f.statement_balance_paise != null },
    { key: 'Ctrl+P', label: 'Print the BRS', run: printUrl, rail: true, when: () => Boolean(f) },
    { key: 'F2', label: 'The day', run: () => document.querySelector('[data-ga-recon-day]')?.focus(), rail: true },
    { key: 'F4', label: 'Another account', run: nextAccount, rail: true },
    { key: 'F5', label: 'View the reconciled', hint: 'on the matching', run: () => openTab('statements', { account }), rail: true },
    { key: 'I', label: 'Import a statement', run: () => openTab('statements', { account }), rail: true, when: () => can('import') },
  ];
  useGaHotkeys(keys, { scope: 'Reconciliation summary', enabled: !confirming && !openRecon });

  const jump = id => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const exportSpec = () => gaBrsExportSpec(book, a, data);

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <AccountSelect label="Account" className="w-full sm:w-96" accounts={accounts} kinds={['bank', 'card', 'wallet']} value={usable ? account : null} onChange={setAccount} />
          <Field label="As on" className="w-40"><Input data-ga-recon-day type="date" value={asOn} onChange={e => e.target.value && setAsOn(e.target.value)} /></Field>
          <AmountField label="Statement balance" className="w-48" hint={typed == null ? (data?.statement?.source === 'statement' ? `from the statement, ${gaDateText(data.statement.on)}` : 'type it from the statement') : 'typed'}
            value={typed ?? data?.statement?.balance_paise ?? null} onChange={v => setTyped(v)} />
          {typed != null && <Button size="sm" variant="ghost" onClick={() => setTyped(null)}>Use the statement's</Button>}
          {f && book.can_export && <ExportMenu build={exportSpec} className="ml-auto" />}
        </div>
        {!usable && <p className="py-10 text-center text-sm text-[#6E6E73]">Choose a bank account to reconcile.</p>}
        <ReadNotice failed={failed} shown={Boolean(data)} what="the reconciliation" onRetry={reload} />
        {usable && !data && !failed && <Skeleton rows={5} />}
        {f && (
          <>
            <KpiRow cols={4}>
              <KpiCard compact icon={Scale} label="As per the books" value={gaFormatINR(f.book_balance_paise, { drcr: true })} sub={`as on ${gaDateText(data.as_on)}`}
                onClick={() => openTab('book', { account })} />
              <KpiCard compact label="Bank should show" value={gaFormatINR(f.computed_bank_paise)} sub="the books, adjusted" />
              <KpiCard compact label="Statement shows" value={f.statement_balance_paise == null ? '—' : gaFormatINR(f.statement_balance_paise)} sub={data.statement.source ?? 'no balance yet'} />
              <KpiCard compact icon={CheckCircle2} label="Difference" value={f.difference_paise == null ? '—' : gaFormatINR(f.difference_paise)}
                sub={f.difference_paise === 0 ? 'nothing left to find' : 'left to find'} tone={f.difference_paise ? 'danger' : undefined} />
            </KpiRow>
            <div className="ci-form-panel">
              <div className="ci-form-panel-title"><span>Bank reconciliation statement as on {gaDateText(data.as_on)}</span></div>
              <BrsLines f={f} onJump={jump} />
            </div>
            <ItemTable id="brs-uncleared" title="In the books, not yet passed by the bank" rows={data.uncleared} kind="entries" />
            <ItemTable id="brs-bank-only" title="On the statement, not yet in the books" rows={data.bank_only} kind="lines" />
            {data.ignored.length > 0 && <ItemTable id="brs-ignored" title="Set aside (listed, never counted: their effect stays in the difference)" rows={data.ignored} kind="lines" />}
            {mayReconcile && (
              <div className="ci-form-panel mt-4">
                <Field label="Notes for the record"><Textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder="What was looked into, what is still open" /></Field>
                <div className="mt-2 flex items-center justify-end gap-2">
                  <Button variant="secondary" onClick={printUrl}>Print (Ctrl+P)</Button>
                  <Button disabled={f.statement_balance_paise == null} onClick={() => (f.difference_paise === 0 ? complete() : setConfirming(true))}>Complete (Ctrl+A)</Button>
                </div>
              </div>
            )}
          </>
        )}
        {history.data && (
          <div className="mt-6">
            <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">Completed reconciliations</div>
            <DataTable rows={history.data.recons} dense onRowClick={r => setOpenRecon(r.id)} empty="None completed yet." columns={[
              { key: 'as_on', label: 'As on', render: r => <Day day={r.as_on} /> },
              { key: 'book_balance_paise', label: 'Books', align: 'right', render: r => <Money paise={r.book_balance_paise} drcr /> },
              { key: 'statement_balance_paise', label: 'Statement', align: 'right', render: r => <Money paise={r.statement_balance_paise} /> },
              { key: 'difference_paise', label: 'Difference', align: 'right', render: r => (r.difference_paise ? <Chip tone="red">{gaFormatINR(r.difference_paise)}</Chip> : <Chip tone="green">Nil</Chip>) },
              { key: 'completed_by', label: 'Completed by', render: r => `${r.completed_by} · ${String(r.completed_at).slice(0, 10)}` },
              { key: 'notes', label: 'Notes', render: r => <span className="block max-w-[16rem] truncate">{r.notes ?? ''}</span> },
            ]} />
          </div>
        )}
      </div>
      <ActionRail bindings={keys} title="Reconciliation" />
      <ConfirmDialog open={confirming} onClose={() => setConfirming(false)} onConfirm={complete} confirmLabel="Complete with the difference"
        title="Complete with a difference?" message={f ? `The statement and the books differ by ${gaFormatINR(f.difference_paise)} as on ${gaDateText(asOn)}. It is completed with the difference noted, kept as it stands, and shown as such in the history.` : ''} />
      {openRecon && <ReconDrawer book={book} account={a} id={openRecon} onClose={() => setOpenRecon(null)} openTab={openTab} />}
    </div>
  );
}

// The BRS's lines, Tally's way, each total a link to its items.
export function BrsLines({ f, onJump = null }) {
  const line = (label, paise, sign, target) => (
    <div className="flex items-baseline justify-between gap-4 border-b border-slate-100 py-1.5 text-sm">
      <span className="text-[#515154]">{label}</span>
      <span className="tabular-nums">{sign}{onJump && target && paise ? <DrillLink onClick={() => onJump(target)}>{gaFormatINR(paise)}</DrillLink> : gaFormatINR(paise)}</span>
    </div>
  );
  return (
    <div>
      <div className="flex justify-between py-1.5 text-sm font-semibold"><span>Balance as per the books</span><span className="tabular-nums">{gaFormatINR(f.book_balance_paise, { drcr: true })}</span></div>
      {line('Less: deposits in the books, not yet credited by the bank', f.uncleared_deposits_paise, '− ', 'brs-uncleared')}
      {line('Add: cheques and payments in the books, not yet presented', f.uncleared_withdrawals_paise, '+ ', 'brs-uncleared')}
      {line('Add: credits on the statement, not yet in the books', f.bank_only_deposits_paise, '+ ', 'brs-bank-only')}
      {line('Less: debits on the statement, not yet in the books', f.bank_only_withdrawals_paise, '− ', 'brs-bank-only')}
      <div className="flex justify-between border-b border-slate-200 py-1.5 text-sm font-semibold"><span>Balance the bank should show</span><span className="tabular-nums">{gaFormatINR(f.computed_bank_paise)}</span></div>
      <div className="flex justify-between py-1.5 text-sm"><span>Balance as per the statement</span><span className="tabular-nums">{f.statement_balance_paise == null ? '—' : gaFormatINR(f.statement_balance_paise)}</span></div>
      <div className={`flex justify-between rounded-lg px-2 py-2 text-sm font-bold ${f.difference_paise ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'}`}>
        <span>Difference</span><span className="tabular-nums">{f.difference_paise == null ? '—' : gaFormatINR(f.difference_paise)}</span></div>
    </div>
  );
}

function ItemTable({ id, title, rows, kind }) {
  const columns = kind === 'entries' ? [
    { key: 'voucher_date', label: 'Date', render: e => <Day day={e.voucher_date} /> },
    { key: 'number', label: 'Voucher', render: e => <VoucherLink id={e.voucher_id} number={e.number} /> },
    { key: 'against', label: 'Particulars', render: e => <span className="block max-w-[16rem] truncate">{e.party_name ?? e.against ?? ''}</span> },
    { key: 'cheque_no', label: 'Cheque' },
    { key: 'debit_paise', label: 'Deposit', align: 'right', render: e => <Money paise={e.debit_paise} blankZero /> },
    { key: 'credit_paise', label: 'Withdrawal', align: 'right', render: e => <Money paise={e.credit_paise} blankZero /> },
  ] : [
    { key: 'txn_date', label: 'Date', render: l => <Day day={l.txn_date} /> },
    { key: 'description', label: 'On the statement', render: l => <span className="block max-w-[20rem] truncate">{l.description ?? ''}{l.ignore_reason ? ` — ${l.ignore_reason}` : ''}</span> },
    { key: 'reference', label: 'Reference' },
    { key: 'deposit_paise', label: 'Credit', align: 'right', render: l => <Money paise={l.deposit_paise} blankZero /> },
    { key: 'withdrawal_paise', label: 'Debit', align: 'right', render: l => <Money paise={l.withdrawal_paise} blankZero /> },
  ];
  return (
    <div id={id} className="mt-4 scroll-mt-24">
      <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{title}</div>
      <DataTable rows={rows} columns={columns} dense getRowId={r => (kind === 'entries' ? `${r.voucher_id}:${r.line_no}` : r.id)} empty="None." />
    </div>
  );
}

// A completed reconciliation, opened: as it stood when it was completed, and whether it still holds.
function ReconDrawer({ book, account, id, onClose, openTab }) {
  const { data } = useBankRead(`/general-accounting/banking/reconciliations/${id}`);
  const r = data?.recon;
  return (
    <Drawer open onClose={onClose} width="xl" title={r ? `Reconciliation as on ${gaDateText(r.as_on)}` : 'Reconciliation'}
      subtitle={account ? gaAccountLabel(account) : undefined}
      footer={r && <>
        {book.can_export && <ExportMenu build={() => gaBrsExportSpec(book, account, { as_on: r.as_on, figures: data.snapshot.figures, uncleared: data.snapshot.uncleared,
          bank_only: data.snapshot.bank_only, ignored: data.snapshot.ignored, statement: data.snapshot.statement })} />}
        <Button onClick={() => openTab('reconciliation', { print: 'brs', recon: r.id })}>Print</Button>
      </>}>
      {!data ? <Skeleton /> : (
        <div className="space-y-3">
          <p className="text-sm">Completed by {r.completed_by} on {String(r.completed_at).slice(0, 10)}.{r.notes ? ` ${r.notes}` : ''}</p>
          {data.still_holds ? <Chip tone="green">Still holds</Chip>
            : <Chip tone="amber" title="A match was undone, or an entry dated into its period, since">No longer holds — the account has changed since; complete it again</Chip>}
          <BrsLines f={data.snapshot.figures} />
          <ItemTable id={`snap-u-${id}`} title="In the books, not yet passed by the bank (then)" rows={data.snapshot.uncleared} kind="entries" />
          <ItemTable id={`snap-b-${id}`} title="On the statement, not yet in the books (then)" rows={data.snapshot.bank_only} kind="lines" />
          {/* the reconciliation's comments, tasks, documents (the bank's own statement, say) and history (the collaboration slice) */}
          <RecordPanel book={book} entity="bank_recon" entityId={id} />
        </div>
      )}
    </Drawer>
  );
}

// The BRS as an export spec (lib/exporter.js): the figures as its summary, then a section for each list of items.
export function gaBrsExportSpec(book, account, data) {
  const f = data.figures;
  const money = p => gaFormatINR(p);
  return {
    name: `BRS ${account ? gaAccountLabel(account) : ''} ${data.as_on}`,
    title: 'Bank reconciliation statement',
    subtitle: `${book.name} · ${account ? gaAccountLabel(account) : ''} · as on ${gaDateText(data.as_on)}`,
    summary: [
      { label: 'As per the books', value: gaFormatINR(f.book_balance_paise, { drcr: true }) },
      { label: 'Deposits not credited', value: money(f.uncleared_deposits_paise) },
      { label: 'Cheques not presented', value: money(f.uncleared_withdrawals_paise) },
      { label: 'Credits not in books', value: money(f.bank_only_deposits_paise) },
      { label: 'Debits not in books', value: money(f.bank_only_withdrawals_paise) },
      { label: 'Bank should show', value: money(f.computed_bank_paise) },
      { label: 'Statement shows', value: f.statement_balance_paise == null ? '—' : money(f.statement_balance_paise) },
      { label: 'Difference', value: f.difference_paise == null ? '—' : money(f.difference_paise) },
    ],
    sections: [
      { heading: 'In the books, not yet passed by the bank', columns: [
        { key: 'voucher_date', label: 'Date' }, { key: 'number', label: 'Voucher' }, { key: 'party', label: 'Particulars' }, { key: 'cheque_no', label: 'Cheque' },
        { key: 'deposit', label: 'Deposit', align: 'right' }, { key: 'withdrawal', label: 'Withdrawal', align: 'right' }],
      rows: (data.uncleared ?? []).map(e => ({ voucher_date: e.voucher_date, number: e.number, party: e.party_name ?? e.against ?? '', cheque_no: e.cheque_no ?? '',
        deposit: e.debit_paise ? money(e.debit_paise) : '', withdrawal: e.credit_paise ? money(e.credit_paise) : '' })) },
      { heading: 'On the statement, not yet in the books', columns: [
        { key: 'txn_date', label: 'Date' }, { key: 'description', label: 'Description' }, { key: 'reference', label: 'Reference' },
        { key: 'credit', label: 'Credit', align: 'right' }, { key: 'debit', label: 'Debit', align: 'right' }],
      rows: (data.bank_only ?? []).map(l => ({ txn_date: l.txn_date, description: l.description ?? '', reference: l.reference ?? '',
        credit: l.deposit_paise ? money(l.deposit_paise) : '', debit: l.withdrawal_paise ? money(l.withdrawal_paise) : '' })) },
      ...((data.ignored ?? []).length ? [{ heading: 'Set aside (not counted)', columns: [
        { key: 'txn_date', label: 'Date' }, { key: 'description', label: 'Description' }, { key: 'reason', label: 'Why' }, { key: 'amount', label: 'Amount', align: 'right' }],
      rows: data.ignored.map(l => ({ txn_date: l.txn_date, description: l.description ?? '', reason: l.ignore_reason ?? '', amount: money(l.deposit_paise || -l.withdrawal_paise) })) }] : []),
    ],
  };
}
