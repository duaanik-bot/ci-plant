// The Receivables and Payables lists (design 2026-11-20 §8.2): the documents (invoices and notes, receipts, bills, payments), open
// items by party and by bill, aging with buckets a person sets, and a party's statement of account. Every party name opens its
// drawer and every number its entry's (useArapLinks); a row opens its entry. Each list exports to Excel and PDF and prints (the
// shared DataTable, when the login may export).
import { useMemo, useState } from 'react';
import { Printer } from 'lucide-react';
import { Button, DataTable, Field, Input, KpiCard, KpiRow, Select, SubTabs } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaExportProps, gaUnsorted } from '../../../lib/general-accounting/reports.js';
import { GA_ARAP_SIDES, gaArapBucketsOf, gaArapRaisedStatus, gaArapSettledStatus } from '../../../lib/general-accounting/arap.js';
import { DayText, EntryLink, Money, PartyLink, ToneChip, useArapLinks, useArapReport } from './ArapParts.jsx';

const sideWord = side => (side === 'receivable' ? 'Customer' : 'Vendor');
const q = params => new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))).toString();

// ── Documents ─────────────────────────────────────────────────────────────────────────────

export function DocumentList({ book, side, list, from, to, onPeriod, today, version }) {
  const { openEntry } = useArapLinks();
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/documents?${q({ book: book.id, side, list, from, to })}`, version);
  const [search, setSearch] = useState('');
  const raising = list === GA_ARAP_SIDES[side].lists.raise;
  const rows = useMemo(() => (data?.documents ?? []).filter(d => !search || [d.number, d.party_name, d.reference, d.bill_refs, d.narration]
    .some(x => x && String(x).toLowerCase().includes(search.toLowerCase()))), [data, search]);
  const statusOf = d => (raising ? gaArapRaisedStatus({ ...d, cancelled: d.reversed }, today) : gaArapSettledStatus(d));
  const columns = [
    { key: 'voucher_date', label: 'Date', render: d => <DayText day={d.voucher_date} /> },
    { key: 'number', label: 'Number', render: d => <EntryLink id={d.id} number={d.number} /> },
    { key: 'voucher_type', label: 'Type', render: d => gaTypeLabel(d.voucher_type) },
    { key: 'party_name', label: sideWord(side), render: d => <PartyLink id={d.party_ledger_id} name={d.party_name} /> },
    { key: 'reference', label: raising ? 'Bill' : 'Reference', render: d => <span className="text-slate-500">{raising ? (d.bill_refs || d.reference || '—') : (d.reference || '—')}</span> },
    { key: 'party_paise', label: 'Amount', align: 'right', render: d => <Money paise={d.party_paise || d.total_paise} className="font-semibold" /> },
    raising
      ? { key: 'outstanding_paise', label: 'Owed', align: 'right', render: d => <Money paise={d.outstanding_paise} blankZero /> }
      : { key: 'on_account_paise', label: 'On account', align: 'right', headClass: 'whitespace-nowrap', render: d => <Money paise={d.on_account_paise} blankZero /> },
    raising ? { key: 'due_date', label: 'Due', render: d => (d.outstanding_paise > 0 ? <DayText day={d.due_date} /> : '') } : null,
    { key: 'status', label: 'Status', sortValue: d => statusOf(d).label, render: d => <ToneChip tone={statusOf(d).tone}>{statusOf(d).label}</ToneChip> },
    { key: 'created_by', label: 'Made by', headClass: 'whitespace-nowrap', render: d => <span className="text-slate-500">{d.created_by}</span> },
  ].filter(Boolean);
  const label = { invoices: 'Invoices and notes', receipts: 'Receipts', bills: 'Bills and notes', payments: 'Payments' }[list];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="From" className="w-40"><Input type="date" value={from ?? ''} onChange={e => onPeriod({ from: e.target.value, to })} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={to ?? ''} onChange={e => onPeriod({ from, to: e.target.value })} /></Field>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what={label.toLowerCase()} onRetry={reload} />
      {data?.truncated && <p className="mb-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">The list stops at 2,000 entries. Narrow the dates to see the rest.</p>}
      <DataTable rows={rows} columns={columns} getRowId={d => d.id} onRowClick={d => openEntry(d.id)} defaultSort={{ key: 'voucher_date', dir: 'desc' }}
        searchValue={search} onSearchChange={setSearch} searchPlaceholder="Search number, party, bill or narration…"
        empty={data ? 'Nothing in these dates.' : failed ? "The list couldn't load" : 'Loading…'}
        {...gaExportProps(book, { name: `${label} — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · ${from ? gaDateText(from) : 'start'} to ${to ? gaDateText(to) : 'today'}` })} />
    </div>
  );
}

// ── Open items ────────────────────────────────────────────────────────────────────────────

export function OpenItems({ book, side, asOn, onAsOn, version, onAllocate }) {
  const [view, setView] = useState('party');
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/open-items?${q({ book: book.id, side, as_on: asOn })}`, version);
  const parties = data?.parties ?? [];
  const bills = useMemo(() => parties.flatMap(p => p.bills.map(b => ({ ...b, party_ledger_id: p.ledger_id, party_name: p.name }))), [parties]);
  const credits = useMemo(() => parties.flatMap(p => p.credits.map(c => ({ ...c, party_ledger_id: p.ledger_id, party_name: p.name }))), [parties]);
  const t = data?.totals;
  const overdue = bills.filter(b => b.days_overdue > 0).reduce((s, b) => s + b.outstanding_paise, 0);
  const byParty = [
    { key: 'name', label: sideWord(side), render: p => <PartyLink id={p.ledger_id} name={p.name} /> },
    { key: 'bills', label: 'Bills', align: 'right', sortValue: p => p.bills.length, render: p => p.bills.length || '' },
    { key: 'open_paise', label: 'Open', align: 'right', render: p => <Money paise={p.open_paise} blankZero /> },
    { key: 'on_account_paise', label: 'On account', align: 'right', headClass: 'whitespace-nowrap', render: p => <Money paise={p.on_account_paise} blankZero /> },
    { key: 'net', label: 'Net', align: 'right', sortValue: p => p.open_paise - p.on_account_paise, render: p => <Money paise={p.open_paise - p.on_account_paise} className="font-semibold" /> },
    { key: 'oldest', label: 'Oldest due', sortValue: p => p.bills[0]?.due_date ?? '', render: p => (p.bills[0] ? <DayText day={p.bills[0].due_date} /> : '') },
    { key: 'over', label: 'Overdue', align: 'right', sortValue: p => p.bills.filter(b => b.days_overdue > 0).reduce((s, b) => s + b.outstanding_paise, 0),
      render: p => { const o = p.bills.filter(b => b.days_overdue > 0).reduce((s, b) => s + b.outstanding_paise, 0); return o ? <Money paise={o} className="text-red-600" /> : ''; } },
  ];
  const byBill = [
    { key: 'bill_ref', label: 'Bill', render: b => <EntryLink id={b.voucher_id}>{b.bill_ref}</EntryLink> },
    { key: 'party_name', label: sideWord(side), render: b => <PartyLink id={b.party_ledger_id} name={b.party_name} /> },
    { key: 'bill_date', label: 'Date', render: b => <DayText day={b.bill_date} /> },
    { key: 'due_date', label: 'Due', render: b => <DayText day={b.due_date} /> },
    { key: 'amount_paise', label: 'Amount', align: 'right', render: b => <Money paise={b.amount_paise} /> },
    { key: 'outstanding_paise', label: 'Owed', align: 'right', render: b => <Money paise={b.outstanding_paise} className="font-semibold" /> },
    { key: 'days_overdue', label: 'Overdue', align: 'right', render: b => (b.days_overdue ? <ToneChip tone="danger">{b.days_overdue} days</ToneChip> : '') },
  ];
  const onAccount = [
    { key: 'number', label: 'Entry', render: c => <EntryLink id={c.voucher_id} number={c.number} /> },
    { key: 'party_name', label: sideWord(side), render: c => <PartyLink id={c.party_ledger_id} name={c.party_name} /> },
    { key: 'voucher_date', label: 'Date', render: c => <DayText day={c.voucher_date} /> },
    { key: 'amount_paise', label: 'Amount', align: 'right', render: c => <Money paise={c.amount_paise} /> },
    { key: 'left_paise', label: 'On account', align: 'right', headClass: 'whitespace-nowrap', render: c => <Money paise={c.left_paise} className="font-semibold" /> },
    { key: 'go', label: '', sortable: false, render: c => (onAllocate ? <Button size="sm" variant="secondary" onClick={e => { e.stopPropagation(); onAllocate(c); }}>Allocate</Button> : null) },
  ];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <Field label="As on" className="w-40"><Input type="date" value={asOn} onChange={e => e.target.value && onAsOn(e.target.value)} /></Field>
        <SubTabs active={view} onChange={setView} views={[{ key: 'party', label: 'By party' }, { key: 'bill', label: 'By bill', count: bills.length }, { key: 'account', label: 'On account', count: credits.length }]} />
      </div>
      {t && (
        <KpiRow cols={4}>
          <KpiCard compact label="Open bills" value={gaFormatINR(t.open_paise)} sub={`${bills.length} bills`} />
          <KpiCard compact label="Overdue" value={gaFormatINR(overdue)} tone={overdue ? 'warn' : 'neutral'} sub={`as on ${gaDateText(asOn)}`} />
          <KpiCard compact label="On account" value={gaFormatINR(t.on_account_paise)} sub="advances and unallocated" />
          <KpiCard compact label="Net" value={gaFormatINR(t.open_paise - t.on_account_paise)} sub={t.difference_paise === 0 ? 'ties to the ledgers' : 'does not tie: see the check'} tone={t.difference_paise ? 'danger' : 'good'} />
        </KpiRow>
      )}
      <LoadNotice failed={failed} shown={Boolean(data)} what="the open items" onRetry={reload} />
      {view === 'party' && <DataTable rows={parties.filter(p => p.open_paise || p.on_account_paise)} columns={byParty} getRowId={p => p.ledger_id} defaultSort={{ key: 'net', dir: 'desc' }}
        empty={data ? 'Nothing open.' : 'Loading…'} {...gaExportProps(book, { name: `Open items by party — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · as on ${gaDateText(asOn)}` })} />}
      {view === 'bill' && <DataTable rows={bills} columns={byBill} getRowId={b => b.id} defaultSort={{ key: 'due_date', dir: 'asc' }}
        empty={data ? 'No open bills.' : 'Loading…'} {...gaExportProps(book, { name: `Open bills — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · as on ${gaDateText(asOn)}` })} />}
      {view === 'account' && <DataTable rows={credits} columns={onAccount} getRowId={c => `${c.voucher_id}:${c.party_ledger_id}`} defaultSort={{ key: 'voucher_date', dir: 'asc' }}
        empty={data ? 'No money on account.' : 'Loading…'} {...gaExportProps(book, { name: `Money on account — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · as on ${gaDateText(asOn)}` })} />}
    </div>
  );
}

// ── Aging ────────────────────────────────────────────────────────────────────────────────

export function Ageing({ book, side, asOn, onAsOn, defaultBuckets, version }) {
  const [buckets, setBuckets] = useState((defaultBuckets ?? [30, 60, 90]).join(', '));
  const [by, setBy] = useState('due');
  const parsed = gaArapBucketsOf(buckets);
  const url = parsed.problem ? null : `/general-accounting/arap/ageing?${q({ book: book.id, side, as_on: asOn, buckets: parsed.limits.join(','), by })}`;
  const { data, failed, reload } = useArapReport(url, version);
  const labels = data?.labels ?? [];
  const columns = [
    { key: 'name', label: sideWord(side), render: p => <PartyLink id={p.ledger_id} name={p.name} /> },
    ...(by === 'due' ? [{ key: 'not_due_paise', label: 'Not due', align: 'right', render: p => <Money paise={p.not_due_paise} blankZero /> }] : []),
    ...labels.map((label, i) => ({ key: `b${i}`, label: `${label} days`, align: 'right', sortValue: p => p.buckets[i],
      render: p => <Money paise={p.buckets[i]} blankZero className={i === labels.length - 1 && p.buckets[i] ? 'font-semibold text-red-600' : ''} /> })),
    { key: 'on_account_paise', label: 'On account', align: 'right', headClass: 'whitespace-nowrap', render: p => (p.on_account_paise ? <Money paise={-p.on_account_paise} /> : '') },
    { key: 'net_paise', label: 'Net', align: 'right', render: p => <Money paise={p.net_paise} className="font-bold" /> },
  ];
  const tot = data?.totals;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="As on" className="w-40"><Input type="date" value={asOn} onChange={e => e.target.value && onAsOn(e.target.value)} /></Field>
        <Field label="Buckets (days)" className="w-56" hint={parsed.problem ?? 'Like 30, 60, 90 or 0-15, 16-45, 46+'}>
          <Input value={buckets} onChange={e => setBuckets(e.target.value)} className={parsed.problem ? 'ring-2 ring-red-300' : ''} />
        </Field>
        <Field label="Age by" className="w-40">
          <Select value={by} onChange={e => setBy(e.target.value)} options={[{ value: 'due', label: 'Due date' }, { value: 'bill', label: 'Bill date' }]} />
        </Field>
      </div>
      {tot && (
        <div className="mb-3 flex overflow-hidden rounded-2xl border border-slate-200/80 bg-white/70 text-center text-xs">
          {by === 'due' && <Cell label="Not due" paise={tot.not_due_paise} />}
          {labels.map((label, i) => <Cell key={label} label={`${label} days`} paise={tot.buckets[i]} danger={i > 0} />)}
          <Cell label="On account" paise={-tot.on_account_paise} />
          <Cell label="Net" paise={tot.net_paise} strong />
        </div>
      )}
      <LoadNotice failed={failed} shown={Boolean(data)} what="the aging" onRetry={reload} />
      <DataTable rows={data?.parties ?? []} columns={columns} getRowId={p => p.ledger_id} defaultSort={{ key: 'net_paise', dir: 'desc' }}
        empty={!url ? 'Fix the buckets to see the aging.' : data ? 'Nothing open.' : 'Loading…'}
        {...gaExportProps(book, { name: `Aging — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · as on ${gaDateText(asOn)} · by ${by === 'due' ? 'due date' : 'bill date'}`,
          summary: tot ? [{ label: 'Open', value: gaFormatINR(tot.open_paise) }, { label: 'On account', value: gaFormatINR(tot.on_account_paise) }, { label: 'Net', value: gaFormatINR(tot.net_paise) }] : undefined })} />
    </div>
  );
}

function Cell({ label, paise, strong = false, danger = false }) {
  return (
    <div className={`flex-1 border-r border-slate-100 px-2 py-2 last:border-0 ${danger && paise > 0 ? 'bg-red-50/50' : ''}`}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div className={`tabular-nums ${strong ? 'text-sm font-extrabold' : 'font-semibold'}`}>{gaFormatINR(paise)}</div>
    </div>
  );
}

// ── A party's statement of account ────────────────────────────────────────────────────────

export function Statement({ book, side, partyId, onParty, from, to, onPeriod, version, onPrint, onLetter }) {
  const { ledgers } = useBookLedgers(book.id);
  const { data: ctx } = useArapReport(`/general-accounting/arap/open-items?${q({ book: book.id, side, as_on: to })}`, version);
  const sideIds = useMemo(() => new Set((ctx?.parties ?? []).map(p => p.ledger_id)), [ctx]);
  const pickable = useMemo(() => (ledgers == null ? null : ledgers.filter(l => sideIds.has(l.id) || l.id === partyId)), [ledgers, sideIds, partyId]);
  const url = partyId ? `/general-accounting/arap/statement?${q({ book: book.id, party: partyId, from, to })}` : null;
  const { data, failed, reload } = useArapReport(url, version);
  const rows = useMemo(() => (data?.entries ?? []).map((e, i) => ({ ...e, _i: i })), [data]);
  const columns = gaUnsorted([
    { key: 'voucher_date', label: 'Date', render: e => <DayText day={e.voucher_date} /> },
    { key: 'number', label: 'Number', render: e => <EntryLink id={e.voucher_id} number={e.number} /> },
    { key: 'voucher_type', label: 'Type', render: e => `${gaTypeLabel(e.voucher_type)}${e.is_reversal ? ' (reversal)' : ''}` },
    { key: 'bill', label: 'Bill', export: e => e.bill_ref || e.against.map(a => a.bill_ref).join(', '),
      render: e => <span className="text-slate-500">{e.bill_ref || (e.against.length ? `Agst ${e.against.map(a => a.bill_ref).join(', ')}` : '—')}</span> },
    { key: 'narration', label: 'Narration', render: e => <span className="block max-w-[18rem] truncate" title={e.narration || ''}>{e.narration || ''}</span> },
    { key: 'debit_paise', label: 'Debit', align: 'right', render: e => <Money paise={e.debit_paise} blankZero /> },
    { key: 'credit_paise', label: 'Credit', align: 'right', render: e => <Money paise={e.credit_paise} blankZero /> },
    { key: 'balance_paise', label: 'Balance', align: 'right', render: e => <Money paise={e.balance_paise} drcr className="font-semibold" /> },
  ]);
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label={sideWord(side)} className="w-full sm:w-80"><LedgerPicker bookId={book.id} ledgers={pickable} value={partyId} onChange={id => onParty(id)} /></Field>
        <Field label="From" className="w-40"><Input type="date" value={from ?? ''} onChange={e => onPeriod({ from: e.target.value, to })} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={to} onChange={e => e.target.value && onPeriod({ from, to: e.target.value })} /></Field>
        {data && (
          <div className="ml-auto flex flex-wrap gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => onPrint(data)}><Printer size={13} /> Print statement</Button>
            {data.open_bills.some(b => b.days_overdue > 0) && <Button size="sm" variant="secondary" onClick={() => onLetter('reminder', partyId)}>Reminder</Button>}
            <Button size="sm" variant="secondary" onClick={() => onLetter('confirmation', partyId)}>Balance confirmation</Button>
          </div>
        )}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the statement" onRetry={reload} />
      {data && (
        <KpiRow cols={4}>
          <KpiCard compact label="Opening" value={gaFormatINR(data.opening_paise, { drcr: true })} sub={from ? `before ${gaDateText(from)}` : 'from the start'} />
          <KpiCard compact label="Debits" value={gaFormatINR(data.total_debit_paise)} sub="in the period" />
          <KpiCard compact label="Credits" value={gaFormatINR(data.total_credit_paise)} sub="in the period" />
          <KpiCard compact label="Closing" value={gaFormatINR(data.closing_paise, { drcr: true })} sub={`as at ${gaDateText(to)} · ${data.open_bills.length} open bills`} />
        </KpiRow>
      )}
      <DataTable rows={rows} columns={columns} getRowId={e => e._i} empty={!partyId ? `Choose the ${sideWord(side).toLowerCase()} to see their statement.` : data ? 'No entries in this period.' : 'Loading…'}
        {...(data ? gaExportProps(book, { name: `Statement of account — ${data.ledger.name}`, subtitle: `${book.name} · ${from ? gaDateText(from) : 'start'} to ${gaDateText(to)}`,
          summary: [{ label: 'Opening', value: gaFormatINR(data.opening_paise, { drcr: true }) }, { label: 'Closing', value: gaFormatINR(data.closing_paise, { drcr: true }) }] }) : {})} />
    </div>
  );
}
