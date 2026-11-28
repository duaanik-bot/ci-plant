// The rest of the Receivables and Payables reports (master design rows B10, B61, C6, B7): interest on overdue bills (and the debit
// note or journal that charges it), payment performance, MSME payables ("Confirm with CA"), and lower-deduction certificates.
import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, KpiCard, KpiRow, Select, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaFormatINR, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaAmountText, gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaExportProps } from '../../../lib/general-accounting/reports.js';
import { GA_ARAP_SIDES } from '../../../lib/general-accounting/arap.js';
import { DayText, EntryLink, Money, PartyLink, ToneChip, useArapLinks, useArapReport } from './ArapParts.jsx';

const q = params => new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))).toString();
const sideWord = side => (side === 'receivable' ? 'Customer' : 'Vendor');

// ── Interest on overdue bills ─────────────────────────────────────────────────────────────

export function Interest({ book, can, side, asOn, onAsOn, version }) {
  const [rate, setRate] = useState('');
  const [basis, setBasis] = useState('');
  const [compounding, setCompounding] = useState('');
  const [grace, setGrace] = useState('');
  const [drafting, setDrafting] = useState(null);
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/interest?${q({ book: book.id, side, as_on: asOn, rate, basis, compounding, grace })}`, version);
  const columns = [
    { key: 'name', label: sideWord(side), render: p => <PartyLink id={p.ledger_id} name={p.name} /> },
    { key: 'bills', label: 'Overdue bills', align: 'right', sortValue: p => p.bills.length, render: p => p.bills.length },
    { key: 'overdue_paise', label: 'Overdue', align: 'right', render: p => <Money paise={p.overdue_paise} /> },
    { key: 'terms', label: 'Rate', sortable: false, render: p => (p.terms.rate == null ? <span className="text-slate-400">no rate set</span>
      : <span>{p.terms.rate}% {p.terms.basis === 'compound' ? `compounded ${p.terms.compounding}` : 'simple'}<span className="text-slate-400"> · {p.terms.source === 'party' ? 'its own' : p.terms.source === 'book' ? "the book's" : 'as asked'}</span></span>) },
    { key: 'interest_paise', label: 'Interest', align: 'right', render: p => (p.interest_paise == null ? '—' : <Money paise={p.interest_paise} className="font-semibold" />) },
    { key: 'go', label: '', sortable: false, render: p => (can('enter') && p.interest_paise > 0
      ? <Button size="sm" variant="secondary" onClick={e => { e.stopPropagation(); setDrafting(p); }}>{side === 'receivable' ? 'Draft debit note' : 'Draft journal'}</Button> : null) },
  ];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="As on" className="w-40"><Input type="date" value={asOn} onChange={e => e.target.value && onAsOn(e.target.value)} /></Field>
        <Field label="Rate % a year (blank: the party's or the book's)" className="w-64"><Input value={rate} onChange={e => setRate(e.target.value)} inputMode="decimal" /></Field>
        <Field label="Basis" className="w-36"><Select value={basis} onChange={e => setBasis(e.target.value)} options={[{ value: '', label: 'As set' }, { value: 'simple', label: 'Simple' }, { value: 'compound', label: 'Compound' }]} /></Field>
        {basis === 'compound' && <Field label="Compounded" className="w-36"><Select value={compounding} onChange={e => setCompounding(e.target.value)} options={[{ value: '', label: 'As set' }, { value: 'monthly', label: 'Monthly' }, { value: 'quarterly', label: 'Quarterly' }, { value: 'yearly', label: 'Yearly' }]} /></Field>}
        <Field label="Grace days" className="w-28"><Input value={grace} onChange={e => setGrace(e.target.value.replace(/\D/g, ''))} inputMode="numeric" /></Field>
      </div>
      <p className="mb-3 text-xs text-slate-500">
        Interest on what each overdue bill still owes, from its due date to {gaDateText(asOn)}, on a 365-day year.
        {side === 'receivable' ? ' Interest charged for late payment is part of the value of the supply under GST: confirm with your CA before posting.' : ' Interest owed to a micro or small enterprise under the MSMED Act is not deductible: confirm with your CA.'}
      </p>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the interest" onRetry={reload} />
      <DataTable rows={data?.parties ?? []} columns={columns} getRowId={p => p.ledger_id} defaultSort={{ key: 'interest_paise', dir: 'desc' }}
        empty={data ? 'Nothing is overdue.' : 'Loading…'}
        {...gaExportProps(book, { name: `Interest on overdue bills — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · as on ${gaDateText(asOn)}`,
          summary: data ? [{ label: 'Interest', value: gaFormatINR(data.total_paise) }] : undefined })} />
      {drafting && <InterestDraft book={book} side={side} asOn={asOn} party={drafting} ask={{ rate, basis, compounding, grace }} onClose={() => setDrafting(null)} onDone={() => { setDrafting(null); reload(); }} />}
    </div>
  );
}

function InterestDraft({ book, side, asOn, party, ask, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const { openEntry } = useArapLinks();
  const { ledgers } = useBookLedgers(book.id);
  const [ledgerId, setLedgerId] = useState(null);
  const [picked, setPicked] = useState(() => new Set(party.bills.map(b => b.id)));
  const [key] = useState(() => gaNewSaveKey());
  const choices = useMemo(() => (ledgers == null ? null : ledgers.filter(l => !l.is_party && !l.is_bank_cash)), [ledgers]);
  const total = party.bills.filter(b => picked.has(b.id)).reduce((s, b) => s + (b.interest_paise ?? 0), 0);
  const go = async () => {
    try {
      const out = await api.post('/general-accounting/arap/interest/draft', { book_id: book.id, party_ledger_id: party.ledger_id, side, as_on: asOn, ledger_id: ledgerId,
        bill_ids: [...picked], rate: ask.rate || null, basis: ask.basis || null, compounding: ask.compounding || null, grace_days: ask.grace ? Number(ask.grace) : null, client_key: key });
      toast.success(`Drafted ${gaFormatINR(out.interest.total_paise)} of interest: submit it from its drawer`);
      for (const w of out.warnings) toast.info(w.message);
      onDone();
      openEntry(out.voucher.id);
    } catch (e) { noAnswer(e); }
  };
  return (
    <Modal open onClose={onClose} title={`Interest — ${party.name}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={!ledgerId || total <= 0}>Draft {gaFormatINR(total)}</Button></>}>
      <Field label={side === 'receivable' ? 'Interest income ledger' : 'Interest expense ledger'}>
        <LedgerPicker bookId={book.id} ledgers={choices} value={ledgerId} onChange={id => setLedgerId(id)} />
      </Field>
      <div className="mt-3 rounded-2xl border border-slate-200/80">
        {party.bills.map(b => (
          <label key={b.id} className="flex items-center gap-3 border-b border-slate-100 px-3 py-1.5 text-sm last:border-0">
            <input type="checkbox" checked={picked.has(b.id)} onChange={e => setPicked(s => { const n = new Set(s); if (e.target.checked) n.add(b.id); else n.delete(b.id); return n; })} />
            <span className="w-36 truncate font-semibold">{b.bill_ref}</span>
            <span className="flex-1 text-xs text-slate-500">{gaFormatINR(b.outstanding_paise)} × {b.interest_days} days</span>
            <Money paise={b.interest_paise ?? 0} className="font-semibold" />
          </label>
        ))}
      </div>
      <p className="mt-2 text-xs text-slate-500">{side === 'receivable' ? 'A debit note to the customer (it raises a bill for the interest when it posts).' : 'A journal crediting the vendor.'} It is a draft: it posts through the normal submit and approval.</p>
    </Modal>
  );
}

// ── Payment performance ───────────────────────────────────────────────────────────────────

export function Performance({ book, side, from, to, onPeriod, version }) {
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/performance?${q({ book: book.id, side, from, to })}`, version);
  const columns = [
    { key: 'name', label: sideWord(side), render: p => <PartyLink id={p.ledger_id} name={p.name} /> },
    { key: 'bills_paid', label: 'Bills settled', align: 'right' },
    { key: 'paid_paise', label: side === 'receivable' ? 'Received' : 'Paid', align: 'right', render: p => <Money paise={p.paid_paise} /> },
    { key: 'avg_days_to_pay', label: 'Days to pay', align: 'right', render: p => (p.avg_days_to_pay == null ? '—' : p.avg_days_to_pay) },
    { key: 'avg_days_late', label: 'Days late', align: 'right', render: p => (p.avg_days_late ? <span className="font-semibold text-red-600">{p.avg_days_late}</span> : '0') },
    { key: 'on_time_pct', label: 'On time', align: 'right', render: p => (p.on_time_pct == null ? '—' : `${p.on_time_pct}%`) },
    { key: 'overdue_now_paise', label: 'Overdue now', align: 'right', render: p => (p.overdue_now_paise ? <Money paise={p.overdue_now_paise} className="text-red-600" /> : '') },
  ];
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="From" className="w-40"><Input type="date" value={from ?? ''} onChange={e => onPeriod({ from: e.target.value, to })} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={to} onChange={e => e.target.value && onPeriod({ from, to: e.target.value })} /></Field>
      </div>
      <p className="mb-3 text-xs text-slate-500">The bills {side === 'receivable' ? 'receipts' : 'payments'} settled in the period: days from the bill to the money, and past the due date, weighted by the amount.</p>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the payment performance" onRetry={reload} />
      <DataTable rows={data?.parties ?? []} columns={columns} getRowId={p => p.ledger_id} defaultSort={{ key: 'avg_days_late', dir: 'desc' }}
        empty={data ? 'Nothing was settled in the period.' : 'Loading…'}
        {...gaExportProps(book, { name: `Payment performance — ${GA_ARAP_SIDES[side].title}`, subtitle: `${book.name} · ${data ? `${gaDateText(data.from)} to ${gaDateText(data.to)}` : ''}` })} />
    </div>
  );
}

// ── MSME payables ─────────────────────────────────────────────────────────────────────────

export function MsmePayables({ book, asOn, onAsOn, version }) {
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/msme?${q({ book: book.id, as_on: asOn })}`, version);
  const columns = [
    { key: 'party_name', label: 'Vendor', render: b => <PartyLink id={b.party_ledger_id} name={b.party_name} /> },
    { key: 'category', label: 'Category', render: b => b.category ?? <span className="text-amber-700">not recorded</span> },
    { key: 'bill_ref', label: 'Bill', render: b => <EntryLink id={b.voucher_id}>{b.bill_ref}</EntryLink> },
    { key: 'bill_date', label: 'Bill date', render: b => <DayText day={b.bill_date} /> },
    { key: 'msme_due', label: 'Pay by (s.15)', render: b => <span><DayText day={b.msme_due} /> <span className="text-[11px] text-slate-400">{b.agreed_days} days{b.agreed_source === 'capped_at_45' ? ' (agreed more, capped)' : b.agreed_source === 'none_agreed' ? ' (none agreed)' : ''}</span></span> },
    { key: 'days_left', label: 'Left', align: 'right', render: b => (b.days_left >= 0 ? `${b.days_left} days` : <ToneChip tone="danger">{-b.days_left} days over</ToneChip>) },
    { key: 'outstanding_paise', label: 'Owed', align: 'right', render: b => <Money paise={b.outstanding_paise} className="font-semibold" /> },
    { key: 'at_risk', label: 's.43B(h)', render: b => (b.at_risk ? <ToneChip tone="warn">at risk</ToneChip> : b.covered ? '' : <span className="text-slate-400">medium: not covered</span>) },
  ];
  const t = data?.totals;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="As on" className="w-40"><Input type="date" value={asOn} onChange={e => e.target.value && onAsOn(e.target.value)} /></Field>
      </div>
      {t && (
        <KpiRow cols={3}>
          <KpiCard compact label="Due within the limit" value={gaFormatINR(t.due_soon_paise)} sub="to pay by the s.15 date" />
          <KpiCard compact label="Past the limit" value={gaFormatINR(t.overdue_paise)} tone={t.overdue_paise ? 'warn' : 'neutral'} sub="interest under s.16 runs" />
          <KpiCard compact label="Deduction at risk" value={gaFormatINR(t.at_risk_paise)} tone={t.at_risk_paise ? 'warn' : 'neutral'} sub={`if unpaid at ${gaDateText(data.fy_end)}`} />
        </KpiRow>
      )}
      <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">{data?.confirm ?? 'Confirm with CA.'} A vendor counts as an MSME when its ledger is tagged MSME or records its category or Udyam number.</p>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the MSME payables" onRetry={reload} />
      <DataTable rows={data?.bills ?? []} columns={columns} getRowId={b => b.id} defaultSort={{ key: 'msme_due', dir: 'asc' }}
        empty={data ? (data.vendors.length ? 'No open bills from MSME vendors.' : 'No vendor is marked as an MSME.') : 'Loading…'}
        {...gaExportProps(book, { name: 'MSME payables', subtitle: `${book.name} · as on ${gaDateText(asOn)} · Confirm with CA` })} />
    </div>
  );
}

// ── Lower-deduction certificates ──────────────────────────────────────────────────────────

export function TdsCertificates({ book, can, asOn, version, parties, tdsRules }) {
  const { data, failed, reload } = useArapReport(`/general-accounting/arap/tds-certificates?${q({ book: book.id, as_on: asOn })}`, version);
  const [editing, setEditing] = useState(null);
  const columns = [
    { key: 'ledger_name', label: 'Vendor', render: c => <PartyLink id={c.ledger_id} name={c.ledger_name} /> },
    { key: 'certificate_no', label: 'Certificate' },
    { key: 'rule_key', label: 'Section (rule)' },
    { key: 'rate', label: 'Rate', align: 'right', render: c => `${c.rate}%` },
    { key: 'valid_from', label: 'Valid', render: c => <span><DayText day={c.valid_from} /> – <DayText day={c.valid_to} /></span> },
    { key: 'amount_limit_paise', label: 'Limit', align: 'right', render: c => <Money paise={c.amount_limit_paise} /> },
    { key: 'consumed_paise', label: 'Used', align: 'right', render: c => <Money paise={c.consumed_paise} /> },
    { key: 'left_paise', label: 'Left', align: 'right', render: c => (c.over_paise ? <ToneChip tone="danger">over by {gaFormatINR(c.over_paise)}</ToneChip> : <Money paise={c.left_paise} className="font-semibold" />) },
    { key: 'in_force', label: '', render: c => (c.in_force ? <ToneChip tone="good">in force</ToneChip> : <ToneChip>{c.active ? 'out of its window' : 'switched off'}</ToneChip>) },
  ];
  return (
    <div>
      <div className="mb-3 flex justify-between gap-2">
        <p className="text-xs text-slate-500">A vendor's certificate for a lower rate (or none): a purchase bill uses it while it is in force and has limit left; what is used is counted as each bill posts, and given back if it is reversed.</p>
        {can('compliance') && <Button size="sm" onClick={() => setEditing({})}><Plus size={13} /> New certificate</Button>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the certificates" onRetry={reload} />
      <DataTable rows={data?.certificates ?? []} columns={columns} getRowId={c => c.id} onRowClick={c => (can('compliance') ? setEditing(c) : null)}
        empty={data ? 'No certificates recorded.' : 'Loading…'} {...gaExportProps(book, { name: 'Lower-deduction certificates', subtitle: book.name })} />
      {editing && <CertificateForm book={book} cert={editing} parties={parties} tdsRules={tdsRules} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
    </div>
  );
}

function CertificateForm({ book, cert, parties, tdsRules, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const editing = cert.id != null;
  const [f, setF] = useState({
    ledger_id: cert.ledger_id ?? null, rule_key: cert.rule_key ?? '', certificate_no: cert.certificate_no ?? '', rate: cert.rate != null ? String(cert.rate) : '',
    valid_from: cert.valid_from ?? '', valid_to: cert.valid_to ?? '', limit: cert.amount_limit_paise != null ? gaAmountText(cert.amount_limit_paise) : '', active: cert.active !== false, notes: cert.notes ?? '',
  });
  const set = patch => setF(s => ({ ...s, ...patch }));
  const { ledgers } = useBookLedgers(book.id);
  const vendorIds = new Set((parties ?? []).filter(p => p.side === 'payable').map(p => p.id));
  const vendors = ledgers == null ? null : ledgers.filter(l => vendorIds.has(l.id) || l.id === f.ledger_id);
  const keys = [...new Set((tdsRules ?? []).map(r => r.rule_key))];
  const go = async () => {
    let limit;
    try { limit = gaToPaiseTyped(f.limit); } catch { toast.error("The limit isn't an amount."); return; }
    const body = { book_id: book.id, ledger_id: f.ledger_id, rule_key: f.rule_key, certificate_no: f.certificate_no, rate: f.rate, valid_from: f.valid_from,
      valid_to: f.valid_to, amount_limit_paise: limit, active: f.active, notes: f.notes || null };
    try {
      if (editing) await api.put(`/general-accounting/arap/tds-certificates/${cert.id}`, body);
      else await api.post('/general-accounting/arap/tds-certificates', body);
      toast.success(editing ? 'Certificate saved' : 'Certificate added');
      onDone();
    } catch (e) { noAnswer(e); }
  };
  return (
    <Modal open onClose={onClose} title={editing ? `Certificate ${cert.certificate_no}` : 'New lower-deduction certificate'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={go}>{editing ? 'Save' : 'Add'}</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Vendor" className="sm:col-span-2"><LedgerPicker bookId={book.id} ledgers={vendors} value={f.ledger_id} onChange={id => set({ ledger_id: id })} /></Field>
        <Field label="Section (TDS rule)">
          {keys.length ? <Select value={f.rule_key} onChange={e => set({ rule_key: e.target.value })} options={[{ value: '', label: 'Choose…' }, ...keys.map(k => ({ value: k, label: k }))]} />
            : <Input value={f.rule_key} onChange={e => set({ rule_key: e.target.value })} placeholder="IN.TDS.393.CONTRACT" />}
        </Field>
        <Field label="Certificate no."><Input value={f.certificate_no} onChange={e => set({ certificate_no: e.target.value })} /></Field>
        <Field label="Rate %"><Input value={f.rate} inputMode="decimal" onChange={e => set({ rate: e.target.value })} /></Field>
        <Field label="Amount limit"><Input value={f.limit} inputMode="decimal" onChange={e => set({ limit: e.target.value })} /></Field>
        <Field label="Valid from"><Input type="date" value={f.valid_from} onChange={e => set({ valid_from: e.target.value })} /></Field>
        <Field label="Valid to"><Input type="date" value={f.valid_to} onChange={e => set({ valid_to: e.target.value })} /></Field>
        <Field label="Notes" className="sm:col-span-2"><Input value={f.notes} onChange={e => set({ notes: e.target.value })} /></Field>
        <div className="sm:col-span-2"><Checkbox label="In use" checked={f.active} onChange={e => set({ active: e.target.checked })} /></div>
      </div>
    </Modal>
  );
}
