// Compliance › ITC: the input tax credit register (eligible, ineligible, blocked under s.17(5), reverse charge) with the rule 37
// reversals of bills left unpaid past 180 days, the rule 42 working, and the inverted-duty refund working of rule 89(5)
// (master rows B35, B57). The workings gather what the books hold; what to claim or reverse is the CA's to confirm.
//
//   GET /general-accounting/gst/itc?book&from&to&as_on · GET /general-accounting/gst/rule42?book&period · GET /general-accounting/gst/inverted?book&from&to
import { useMemo, useState } from 'react';
import { Checkbox, DataTable, Field, Input, KpiCard, KpiRow, SubTabs } from '../../ui.jsx';
import useReport from '../useReport.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { GA_ITC, gaInvertedRefund, gaPeriodOf, gaRule42 } from '../../../lib/general-accounting/compliance.js';
import {
  Drill, Money, Note, PeriodSelect, SectionTable, defaultPeriod, headColumns, useCompliance, usePeriodChoices, useShareDocuments,
} from './parts.jsx';

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const tax = r => r.igst_paise + r.cgst_paise + r.sgst_paise + r.cess_paise;

function Register() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices();
  const [period, setPeriod] = useState(() => defaultPeriod(date));
  const [asOn, setAsOn] = useState(today());
  const p = gaPeriodOf(period);
  const { data, failed, reload } = useReport(p ? `/general-accounting/gst/itc?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to, as_on: asOn })}` : null, version);
  useShareDocuments(() => data?.documents, [data]);
  const t = data?.totals;
  const columns = [
    { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
    { key: 'doc_date', label: 'Date', card: 'metric' },
    { key: 'party_name', label: 'Supplier', card: 'subtitle' },
    { key: 'party_gstin', label: 'GSTIN', render: r => <span className="font-mono text-xs">{r.party_gstin || '—'}</span> },
    { key: 'doc_no', label: 'Bill no.' },
    { key: 'hsn_sac', label: 'HSN/SAC' },
    { key: 'rate', label: 'Rate', align: 'right', render: r => (r.rate == null ? '—' : `${r.rate}%`) },
    ...headColumns(r => r.number, { ids: r => [r.voucher_id] }),
    { key: 'itc_eligibility', label: 'ITC', render: r => GA_ITC[r.itc_eligibility] ?? r.itc_eligibility },
    { key: 'reverse_charge', label: 'RCM', render: r => (r.reverse_charge ? 'Yes' : '') },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        <Field label="Rule 37 as on" className="w-44"><Input type="date" value={asOn} onChange={e => setAsOn(e.target.value || today())} /></Field>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the ITC register" onRetry={reload} />
      {t && (
        <KpiRow cols={5}>
          <KpiCard compact label="Eligible ITC" value={<Drill ids={t.eligible.voucher_ids} title="Eligible ITC"><Money paise={tax(t.eligible)} /></Drill>} />
          <KpiCard compact label="Blocked (s.17(5))" value={<Drill ids={t.blocked.voucher_ids} title="Blocked ITC"><Money paise={tax(t.blocked)} /></Drill>} />
          <KpiCard compact label="Ineligible" value={<Drill ids={t.ineligible.voucher_ids} title="Ineligible ITC"><Money paise={tax(t.ineligible)} /></Drill>} />
          <KpiCard compact label="Reverse charge" value={<Drill ids={t.reverse_charge.voucher_ids} title="Reverse charge"><Money paise={tax(t.reverse_charge)} /></Drill>} />
          <KpiCard compact label="Rule 37 to reverse" value={<Drill ids={data.r37_total.voucher_ids} title="Rule 37 reversals"><Money paise={tax(data.r37_total)} /></Drill>} tone={tax(data.r37_total) ? 'danger' : undefined} />
        </KpiRow>
      )}
      {t && (
        <SectionTable countLabel="Vouchers" rows={[
          { key: 'e', label: 'Eligible', ...t.eligible, ids: t.eligible.voucher_ids },
          { key: 'b', label: 'Blocked under s.17(5) (as the books mark it)', ...t.blocked, ids: t.blocked.voucher_ids },
          { key: 'i', label: 'Ineligible', ...t.ineligible, ids: t.ineligible.voucher_ids },
          { key: 'r', label: 'Of which on reverse charge', ...t.reverse_charge, ids: t.reverse_charge.voucher_ids, indent: true },
        ]} />
      )}
      {data && <DataTable columns={columns} rows={data.rows} getRowId={r => r.tax_id} empty="No inward GST in this period." dense
        exportName={book.can_export ? `ITC register — ${book.name}` : undefined} />}
      {data?.r37_rows?.length > 0 && (
        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Rule 37 — unpaid 180 days after the bill (as on {data.as_on})</h4>
          <DataTable dense rows={data.r37_rows} getRowId={r => r.voucher_id} columns={[
            { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
            { key: 'supplier', label: 'Supplier', card: 'subtitle' }, { key: 'bill_ref', label: 'Bill' }, { key: 'bill_date', label: 'Bill date' },
            { key: 'days', label: 'Days', align: 'right' }, { key: 'deadline', label: '180 days on' },
            { key: 'outstanding_paise', label: 'Unpaid', align: 'right', render: r => <Money paise={r.outstanding_paise} /> },
            { key: 'reverse_paise', label: 'ITC to reverse', align: 'right', render: r => <span className="font-semibold"><Money paise={r.reverse_paise} /></span> },
          ]} />
        </section>
      )}
      {(data?.notes || []).map(n => <Note key={n} tone="quiet">{n}</Note>)}
    </div>
  );
}

function Rule42() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices();
  const [period, setPeriod] = useState(() => defaultPeriod(date));
  const [typed, setTyped] = useState({ T1: '', T2: '', T4: '' });
  const [nonBusiness, setNonBusiness] = useState(false);
  const { data, failed, reload } = useReport(`/general-accounting/gst/rule42?${new URLSearchParams({ book: String(book.id), period })}`, version);
  useShareDocuments(() => data?.documents, [data]);
  const paise = text => { try { return text.trim() ? gaToPaiseTyped(text) : 0; } catch { return null; } };
  const given = { T1: paise(typed.T1), T2: paise(typed.T2), T4: paise(typed.T4) };
  const bad = Object.values(given).some(v => v === null);
  const w = data && !bad ? gaRule42({ T: data.T, T1: given.T1, T2: given.T2, T3: data.T3, T4: given.T4, E: data.E, F: data.F, nonBusiness, share: data.rule?.share ?? 5 }) : null;
  const ids = data?.voucher_ids ?? {};
  const lines = w ? [
    ['T', 'Total input tax of the period', data.T, ids.T], ['T1', 'Exclusively for non-business purposes (yours)', given.T1], ['T2', 'Exclusively for exempt supplies (yours)', given.T2],
    ['T3', 'Blocked under s.17(5) (from the books)', data.T3, ids.T3], ['C1', 'Credit ledger: T − (T1 + T2 + T3)', w.C1], ['T4', 'Exclusively for taxable supplies (yours)', given.T4],
    ['C2', 'Common credit: C1 − T4', w.C2], ['E', 'Exempt supplies of the period (nil, exempt, non-GST)', data.E, ids.E], ['F', 'Total turnover of the period', data.F, ids.F],
    ['D1', 'Attributable to exempt supplies: (E ÷ F) × C2', w.D1], ['D2', 'Non-business: 5% of C2', w.D2], ['C3', 'Eligible common credit: C2 − (D1 + D2)', w.C3],
    ['Reverse', 'To reverse: D1 + D2', w.reverse_paise],
  ] : [];
  return (
    <div className="space-y-4">
      <Note tone="warn">Rule 42 working — confirm with the CA. {data?.note}</Note>
      {data && !data.rule && <Note tone="quiet">The rule 42 rule (IN.GST.ITC.R42) is not active: the working is shown for the CA to check, and nothing is posted from it.</Note>}
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        {['T1', 'T2', 'T4'].map(k => (
          <Field key={k} label={`${k} (₹)`} className="w-40" hint={given[k] === null ? 'Not an amount' : null}>
            <Input inputMode="decimal" value={typed[k]} onChange={e => setTyped(prev => ({ ...prev, [k]: e.target.value }))} />
          </Field>
        ))}
        <Checkbox label="Common credit is also used for non-business purposes" checked={nonBusiness} onChange={e => setNonBusiness(e.target.checked)} />
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the rule 42 figures" onRetry={reload} />
      {w && (
        <div className="overflow-x-auto rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70">
          <table className="w-full text-sm">
            <tbody>
              {lines.map(([k, label, v, list]) => (
                <tr key={k} className={`border-b border-[#1D1D1F]/[0.04] last:border-0 ${['C1', 'C2', 'C3', 'Reverse'].includes(k) ? 'font-semibold' : ''}`}>
                  <td className="w-20 px-3 py-2 font-mono text-xs text-slate-500">{k}</td>
                  <td className="px-3 py-2">{label}</td>
                  <td className="px-3 py-2 text-right">{list ? <Drill ids={list} title={label}><Money paise={v} /></Drill> : <Money paise={v} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Inverted() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices();
  const [period, setPeriod] = useState(() => defaultPeriod(date, 'quarter'));
  const [picked, setPicked] = useState(null);
  const p = gaPeriodOf(period);
  const { data, failed, reload } = useReport(p ? `/general-accounting/gst/inverted?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to })}` : null, version);
  useShareDocuments(() => data?.documents, [data]);
  const rates = data?.outward_by_rate ?? [];
  const chosen = useMemo(() => picked ?? new Set(rates.filter(r => r.inverted).map(r => r.rate)), [picked, rates]);
  const inv = rates.filter(r => chosen.has(r.rate));
  const turnover = inv.reduce((t, r) => t + r.turnover_paise, 0);
  const taxPayable = inv.reduce((t, r) => t + r.tax_paise, 0);
  const refund = data?.rule ? gaInvertedRefund({ turnover_inverted: turnover, net_itc: data.net_itc_paise, adjusted_total_turnover: data.adjusted_total_turnover_paise,
    tax_payable_inverted: taxPayable, itc_inputs_and_services: data.itc_inputs_and_services_paise }) : null;
  const toggle = rate => setPicked(() => { const next = new Set(chosen); if (next.has(rate)) next.delete(rate); else next.add(rate); return next; });
  return (
    <div className="space-y-4">
      <Note tone="warn">{data?.note || 'Inverted-duty refund working — for the CA to confirm.'}</Note>
      <PeriodSelect value={period} onChange={p2 => { setPeriod(p2); setPicked(null); }} choices={choices} />
      <LoadNotice failed={failed} shown={Boolean(data)} what="the inverted-duty figures" onRetry={reload} />
      {data && (
        <>
          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Outward taxable supplies by rate — tick the inverted-rated ones</h4>
            <DataTable dense rows={rates} getRowId={r => r.rate} serialNumber={false} empty="No outward taxable supplies in this period." columns={[
              { key: 'pick', label: 'Inverted', sortable: false, render: r => <Checkbox checked={chosen.has(r.rate)} onChange={() => toggle(r.rate)} /> },
              { key: 'rate', label: 'Rate', render: r => `${r.rate}%` },
              { key: 'turnover_paise', label: 'Turnover', align: 'right', render: r => <Drill ids={r.voucher_ids} title={`Outward at ${r.rate}%`}><Money paise={r.turnover_paise} /></Drill> },
              { key: 'tax_paise', label: 'Tax payable', align: 'right', render: r => <Drill ids={r.voucher_ids} title={`Outward at ${r.rate}%`}><Money paise={r.tax_paise} /></Drill> },
            ]} />
          </section>
          <SectionTable countLabel={null} columns={[['v', 'Amount']]} rows={[
            { key: 't', label: 'Turnover of inverted rated supply', v: turnover, ids: inv.flatMap(r => r.voucher_ids) },
            { key: 'tp', label: 'Tax payable on that supply', v: taxPayable, ids: inv.flatMap(r => r.voucher_ids) },
            { key: 'n', label: 'Net ITC (inputs)', v: data.net_itc_paise, ids: data.inward_goods_by_rate.flatMap(r => r.voucher_ids) },
            { key: 'is', label: 'ITC on inputs and input services', v: data.itc_inputs_and_services_paise },
            { key: 'att', label: 'Adjusted total turnover', v: data.adjusted_total_turnover_paise },
            ...(refund ? [{ key: 'r', label: 'Maximum refund (r.89(5))', v: refund.max_refund_paise, total: true }] : []),
          ]} />
          {!data.rule && <Note tone="quiet">The rule IN.GST.REFUND.INVERTED is not active (it needs professional confirmation), so no refund figure is worked out: the figures above are for the CA.</Note>}
          {data.rule?.text && <Note tone="quiet">{data.rule.text}</Note>}
        </>
      )}
    </div>
  );
}

export default function ItcTab() {
  const [view, setView] = useState('register');
  return (
    <div className="space-y-4">
      <div className="no-print"><SubTabs views={[{ key: 'register', label: 'ITC register' }, { key: 'r42', label: 'Rule 42 working' }, { key: 'inverted', label: 'Inverted duty' }]} active={view} onChange={setView} /></div>
      {view === 'register' && <Register />}
      {view === 'r42' && <Rule42 />}
      {view === 'inverted' && <Inverted />}
    </div>
  );
}
