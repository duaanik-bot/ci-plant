// ItemRegister: the Reports page's Item-wise Sales and Item-wise Purchases tabs (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-
// design.md §8.15; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 18). Props: { book, tab, side, from, to, query, change,
// onVoucher, version }, `side` 'sales' or 'purchase'.
//
// GET /general-accounting/reports/item-register?book&side&from&to&by: the posted invoices' (or bills') lines with their quantity, rate,
// taxable value and tax heads — line by line, or by item, party or month (?by). Enter on a line opens its voucher; on a group, it shows
// that group's lines.
import { useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { Field, SearchInput, Select, rowMatches } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

const BY = Object.freeze([['line', 'Line by line'], ['item', 'By item'], ['party', 'By party'], ['month', 'By month']]);
const GROUP_LABEL = Object.freeze({ item: 'Item', party: 'Party', month: 'Month' });
const qtyOf = v => (v == null ? '' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 3 }));

export default function ItemRegister({ book, tab, side, from, to, query, change, onVoucher, version }) {
  const state = useStatementState();
  const [search, setSearch] = useState('');
  const by = BY.some(([k]) => k === query.get('by')) ? query.get('by') : 'line';
  const problem = gaRangeProblem(from, to);
  const params = { side, from, to, by };
  const url = problem ? null : `/general-accounting/reports/item-register?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);
  const title = side === 'sales' ? 'Item-wise Sales' : 'Item-wise Purchases';
  const rows = useMemo(() => (data?.rows ?? []).filter(r => !search.trim() || rowMatches(r, search)), [data, search]);
  const money = p => (p ? gaFormatINR(p) : '');
  const lines = by === 'line';
  // Enter on a line opens its voucher; on a group, the lines of that group, line by line.
  const open = (e, r) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (lines) onVoucher(r.voucher_id);
      else { setSearch(r.label ?? ''); change({ by: null }); }
    }
  };

  return (
    <ReportFrame book={book} tab={tab} title={title} periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportReport="item_register" exportParams={params} state={state}
      onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null, by: q.by ?? null })}
      loading={!data && !problem} failed={failed} onRetry={reload}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => change(p)} />
        <Field label="Show" className="w-40">
          <Select value={by} onChange={e => change({ by: e.target.value === 'line' ? null : e.target.value })}>
            {BY.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <SearchInput value={search} onChange={setSearch} placeholder={side === 'sales' ? 'Find an invoice, party, item…' : 'Find a bill, supplier, item…'} className="w-64" />
      </>}>
      {data && (
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                {lines
                  ? <><th className="px-3 py-2">Date</th><th className="px-3 py-2">{side === 'sales' ? 'Invoice' : 'Bill'}</th><th className="px-3 py-2">Party</th>
                    <th className="px-3 py-2">Item or ledger</th><th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2 text-right">Rate</th></>
                  : <><th className="px-3 py-2">{GROUP_LABEL[by]}</th><th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2 text-right">Lines</th></>}
                <th className="px-3 py-2 text-right">Taxable</th><th className="px-3 py-2 text-right">CGST</th><th className="px-3 py-2 text-right">SGST</th>
                <th className="px-3 py-2 text-right">IGST</th><th className="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={11} className="px-3 py-10 text-center text-[#86868B]">{search ? 'No lines match this search.' : 'No lines in this period.'}</td></tr>}
              {rows.map((r, i) => (
                <tr key={lines ? `${r.voucher_id}:${r.line_no}` : r.key ?? i} tabIndex={0} onKeyDown={e => open(e, r)}
                  onFocus={() => state.setFocused({ key: lines ? `l${r.voucher_id}:${r.line_no}` : `g${r.key}` })}
                  onClick={() => (lines ? onVoucher(r.voucher_id) : open({ key: 'Enter', preventDefault() {} }, r))}
                  className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                  {lines ? (
                    <>
                      <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(r.date)}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-brand-600">{r.number}</td>
                      <td className="px-3 py-1.5">{r.party_name}</td>
                      <td className="px-3 py-1.5">{r.name}{r.kind === 'ledger' && r.ledger_name && <span className="ml-1 text-[11px] text-[#86868B]">{r.ledger_name}</span>}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right">{qtyOf(r.qty)} <span className="text-[11px] text-[#86868B]">{r.unit ?? ''}</span></td>
                      <td className="px-3 py-1.5 text-right">{r.rate ?? ''}</td>
                    </>
                  ) : (
                    <>
                      <td className="px-3 py-1.5 font-semibold">{r.label}</td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right">{r.qty_e3 == null ? '' : qtyOf(r.qty_e3 / 1000)} <span className="text-[11px] text-[#86868B]">{r.unit ?? ''}</span></td>
                      <td className="px-3 py-1.5 text-right">{r.lines}</td>
                    </>
                  )}
                  <td className="px-3 py-1.5 text-right">{money(r.taxable_paise)}</td><td className="px-3 py-1.5 text-right">{money(r.cgst_paise)}</td>
                  <td className="px-3 py-1.5 text-right">{money(r.sgst_paise)}</td><td className="px-3 py-1.5 text-right">{money(r.igst_paise)}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right font-semibold">{gaFormatINR(r.total_paise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-[#1D1D1F]/[0.12] font-bold">
                <td className="px-3 py-2" colSpan={lines ? 6 : 3}>Total · {data.totals.lines} line{data.totals.lines === 1 ? '' : 's'}</td>
                <td className="px-3 py-2 text-right">{gaFormatINR(data.totals.taxable_paise)}</td><td className="px-3 py-2 text-right">{gaFormatINR(data.totals.cgst_paise)}</td>
                <td className="px-3 py-2 text-right">{gaFormatINR(data.totals.sgst_paise)}</td><td className="px-3 py-2 text-right">{gaFormatINR(data.totals.igst_paise)}</td>
                <td className="px-3 py-2 text-right">{gaFormatINR(data.totals.total_paise)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </ReportFrame>
  );
}
