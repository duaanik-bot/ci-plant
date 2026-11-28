// Banking › Cash & bank book (design 2026-11-20 §8.5; master design §4 row B13): one account's book over a period — the opening, every
// posted entry with the running balance after it, and for a bank whether the bank has passed it (cleared: matched to a statement line,
// or given its bank date by hand) — the totals and the closing; and below, what is on its way to the account and not in the books yet
// (drafts, and entries waiting for an Approver). Every voucher number opens the voucher, every party its drawer; the uncleared figure
// drills to the matching. A running balance only means something in its own order, so no column sorts.
//
// Keys (scope 'Cash & bank book'): F4 the next account, F2 the period's start, Ctrl+O what is related.
import { useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, BookOpen, Scale } from 'lucide-react';
import { DataTable, Field, Input, KpiCard, KpiRow } from '../../ui.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import RelatedDrawer, { useGaRelated } from '../shell/RelatedDrawer.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaAccountLabel } from '../../../lib/general-accounting/banking.js';
import { AccountSelect, Chip, Day, DrillLink, Money, PartyLink, ReadNotice, Skeleton, VoucherLink, useBankRead } from './parts.jsx';

export default function BookTab({ book, accounts, account, setAccount, openTab }) {
  const period = useGaPeriod();
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  const related = useGaRelated();
  const url = account != null && from <= to ? `/general-accounting/banking/book?${new URLSearchParams({ account: String(account), from, to })}` : null;
  const { data, failed, reload } = useBankRead(url);
  const a = data?.account ?? accounts?.find(x => x.id === account) ?? null;
  const bank = a && a.kind !== 'cash';
  const nextAccount = () => {
    const list = (accounts ?? []).filter(x => x.active);
    if (!list.length) return;
    const at = list.findIndex(x => x.id === account);
    setAccount(list[(at + 1) % list.length].id);
  };
  const keys = [
    { key: 'F4', label: 'Next account', run: nextAccount, rail: true },
    { key: 'F2', label: 'Period', run: () => document.querySelector('[data-ga-book-from]')?.focus(), rail: true },
    { ...related.binding, when: () => Boolean(a) },
  ];
  useGaHotkeys(keys, { scope: 'Cash & bank book' });

  const rows = useMemo(() => (data?.entries ?? []).map((e, i) => ({ ...e, _i: i })), [data]);
  const columns = [
    { key: 'voucher_date', label: 'Date', sortable: false, render: e => <Day day={e.voucher_date} />, export: e => gaDateText(e.voucher_date) },
    { key: 'number', label: 'Voucher', sortable: false, render: e => <VoucherLink id={e.voucher_id} number={e.number} />, export: e => e.number ?? '' },
    { key: 'voucher_type', label: 'Type', sortable: false, render: e => (e.is_opening ? 'Opening' : gaTypeLabel(e.voucher_type)), export: e => gaTypeLabel(e.voucher_type) },
    { key: 'against', label: 'Particulars', sortable: false, render: e => (e.party_ledger_id ? <PartyLink id={e.party_ledger_id} name={e.party_name} /> : (e.against || '—')),
      export: e => e.party_name ?? e.against ?? '' },
    { key: 'narration', label: 'Narration', sortable: false, render: e => <span className="block max-w-[18rem] truncate" title={e.narration ?? ''}>{e.narration ?? e.reference ?? ''}</span>,
      export: e => e.narration ?? '' },
    ...(bank ? [{ key: 'cheque_no', label: 'Cheque', sortable: false, render: e => e.cheque_no ?? '', export: e => e.cheque_no ?? '' }] : []),
    { key: 'debit_paise', label: bank ? 'Deposits' : 'Receipts', align: 'right', sortable: false, render: e => <Money paise={e.debit_paise} blankZero />, export: e => (e.debit_paise ? gaFormatINR(e.debit_paise) : '') },
    { key: 'credit_paise', label: bank ? 'Withdrawals' : 'Payments', align: 'right', sortable: false, render: e => <Money paise={e.credit_paise} blankZero />, export: e => (e.credit_paise ? gaFormatINR(e.credit_paise) : '') },
    { key: 'balance_paise', label: 'Balance', align: 'right', sortable: false, render: e => <Money paise={e.balance_paise} drcr className="font-semibold" />, export: e => gaFormatINR(e.balance_paise, { drcr: true }) },
    ...(bank ? [{ key: 'bank_on', label: 'Bank', sortable: false, render: e => (e.is_opening ? <span className="text-xs text-slate-400">brought forward</span>
      : e.cleared ? <Chip tone="green" title={e.clearance_id ? 'Cleared by hand' : 'Matched to the statement'}>{`Cleared ${gaDateText(e.bank_on)}`}</Chip>
        : e.cancelled_pair ? <Chip tone="grey">Cancelled by its reversal</Chip> : <Chip tone="amber">Uncleared</Chip>),
    export: e => (e.cleared ? `Cleared ${e.bank_on}` : e.is_opening ? 'Brought forward' : 'Uncleared') }] : []),
  ];

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <AccountSelect label="Account" className="w-full sm:w-96" accounts={accounts} value={account} onChange={setAccount} />
          <Field label="From" className="w-40"><Input data-ga-book-from type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} /></Field>
          <Field label="To" className="w-40"><Input type="date" value={to} min={from} onChange={e => e.target.value && setTo(e.target.value)} /></Field>
        </div>
        {account == null && <p className="py-10 text-center text-sm text-[#6E6E73]">Register an account first (Accounts, Alt+C).</p>}
        <ReadNotice failed={failed} shown={Boolean(data)} what="the book" onRetry={reload} />
        {account != null && !data && !failed && <Skeleton />}
        {data && (
          <>
            <KpiRow cols={bank ? 5 : 4}>
              <KpiCard compact icon={BookOpen} label="Opening" value={gaFormatINR(data.opening_paise, { drcr: true })} sub={data.from ? `before ${gaDateText(data.from)}` : 'from the start'} />
              <KpiCard compact icon={ArrowDownLeft} label={bank ? 'Deposits' : 'Receipts'} value={gaFormatINR(data.total_debit_paise)} sub="in the period" />
              <KpiCard compact icon={ArrowUpRight} label={bank ? 'Withdrawals' : 'Payments'} value={gaFormatINR(data.total_credit_paise)} sub="in the period" />
              <KpiCard compact icon={Scale} label="Closing" value={gaFormatINR(data.closing_paise, { drcr: true })} sub={`as at ${gaDateText(data.to)}`} />
              {bank && <KpiCard compact label="Uncleared" value={String(data.uncleared.count)} sub={`${gaFormatINR(data.uncleared.debit_paise)} in · ${gaFormatINR(data.uncleared.credit_paise)} out`}
                onClick={() => openTab('statements', { account })} />}
            </KpiRow>
            <DataTable rows={rows} columns={columns} getRowId={e => e._i} dense
              empty="No entries in this period."
              {...(book.can_export ? {
                exportName: `${bank ? 'Bank' : 'Cash'} book ${gaAccountLabel(data.account)}`, exportSubtitle: `${book.name} · ${gaDateText(data.from ?? data.to)} to ${gaDateText(data.to)}`,
                exportSummary: [{ label: 'Opening', value: gaFormatINR(data.opening_paise, { drcr: true }) }, { label: 'Closing', value: gaFormatINR(data.closing_paise, { drcr: true }) }],
              } : {})} />
            {data.truncated && <p className="mt-2 text-xs text-[#6E6E73]">The list stops at 6,000 entries; narrow the dates to see the rest. The closing is the books' own.</p>}
            {data.pending.length > 0 && (
              <div className="ci-form-panel mt-4">
                <div className="ci-form-panel-title"><span>On its way: not in the books yet</span></div>
                <ul className="divide-y divide-slate-100 text-sm">
                  {data.pending.map(p => (
                    <li key={p.voucher_id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <span><VoucherLink id={p.voucher_id} number={p.number} status={p.status} /> · <Day day={p.voucher_date} /> · {gaTypeLabel(p.voucher_type)} · {p.created_by}</span>
                      <span className="tabular-nums">{p.debit_paise ? <Money paise={p.debit_paise} /> : <Money paise={-p.credit_paise} />}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
      <ActionRail bindings={keys} title="Book" />
      {a && (
        <RelatedDrawer open={related.open} onClose={related.hide} title={`Related to ${gaAccountLabel(a)}`} groups={[
          { label: 'Banking', items: [
            ...(bank ? [{ label: 'Statements & matching', onOpen: () => openTab('statements', { account: a.id }) },
              { label: 'Reconciliation', onOpen: () => openTab('reconciliation', { account: a.id }) }] : []),
            { label: 'The account', onOpen: () => openTab('accounts', { account: a.id }) },
          ] },
          { label: 'Reports', items: [{ label: `Ledger: ${a.ledger_name}`, to: `reports/ledger?ledger=${a.ledger_id}&from=${from}&to=${to}` }] },
        ]} />
      )}
    </div>
  );
}

// Used by the Transfers and Cheques tabs: the balance of an account shown as a drill to its book.
export function BalanceLink({ account, onOpen }) {
  if (!account) return null;
  return <DrillLink title="Open its book" onClick={onOpen}>{gaFormatINR(account.balance_paise, { drcr: true })}</DrillLink>;
}
