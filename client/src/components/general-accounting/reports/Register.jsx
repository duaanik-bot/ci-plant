// Register: the Reports page's Day Book, Sales and Purchase tabs (design §8.6; MASTER §4 B13). Props:
//   { book, tab, kind, from, to, query, change, onVoucher, drillTo, version }
//
// GET /general-accounting/reports/register?book&kind&from&to(&type for the day book). Each posted voucher of the period with its party, its
// taxable value, CGST, SGST, IGST and cess (from its GST rows) and its total; a voucher reversed since is listed, marked, and kept out of
// the totals (its tax rows are void). A line per month above, which narrows the list to that month. A voucher number (or Enter on the row)
// opens the voucher; a party opens its ledger's statement.
import { useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { Field, SearchInput, Select, rowMatches } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_TYPE_LABELS, gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaLedgerPath, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

const TITLES = { 'day-book': 'Day Book', sales: 'Sales Register', purchase: 'Purchase Register' };

export default function Register({ book, tab, kind, from, to, query, change, onVoucher, drillTo, version }) {
  const state = useStatementState();
  const [search, setSearch] = useState('');
  const [month, setMonth] = useState(null);
  const type = kind === 'day-book' ? (query.get('type') || '') : '';
  const problem = gaRangeProblem(from, to);
  const params = { kind, from, to, ...(type ? { type } : {}) };
  const url = problem ? null : `/general-accounting/reports/register?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);
  const title = TITLES[kind] ?? 'Register';
  const rows = useMemo(() => {
    const all = (data?.vouchers ?? []).filter(v => !month || v.voucher_date.startsWith(month)).filter(v => !state.hidden.includes(`v${v.id}`));
    return search.trim() ? all.filter(v => rowMatches(v, search)) : all;
  }, [data, month, search, state.hidden]);
  const money = p => (p ? gaFormatINR(p) : '');
  const taxed = kind !== 'day-book';
  const open = (e, id) => { if (e.key === 'Enter') { e.preventDefault(); onVoucher(id); } };

  return (
    <ReportFrame book={book} tab={tab} title={title} periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportReport="register" exportParams={params} state={state} drillTo={drillTo}
      onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null, type: q.type ?? null })}
      loading={!data} failed={failed} onRetry={reload}
      notes={data?.truncated ? ['The register stops at 5,000 vouchers: narrow the period.'] : []}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => { setMonth(null); change(p); }} />
        {kind === 'day-book' && (
          <Field label="Type" className="w-44">
            <Select value={type} onChange={e => change({ type: e.target.value || null })}>
              <option value="">Every type</option>
              {Object.entries(GA_TYPE_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </Select>
          </Field>
        )}
        <SearchInput value={search} onChange={setSearch} placeholder="Find a voucher, party, narration…" className="w-72" />
      </>}>
      {data && (
        <>
          {data.months.length > 1 && (
            <div className="no-print mb-3 flex flex-wrap gap-1.5">
              <button type="button" onClick={() => setMonth(null)}
                className={`rounded-full border px-3 py-1 text-xs font-semibold ${!month ? 'border-[#0A84FF]/40 bg-[#E1EFFF] text-[#0064D2]' : 'border-[#1D1D1F]/[0.08] text-[#515154]'}`}>
                All · {data.totals.count}
              </button>
              {data.months.map(m => (
                <button key={m.month} type="button" onClick={() => setMonth(m.month)}
                  className={`rounded-full border px-3 py-1 text-xs font-semibold tabular-nums ${month === m.month ? 'border-[#0A84FF]/40 bg-[#E1EFFF] text-[#0064D2]' : 'border-[#1D1D1F]/[0.08] text-[#515154]'}`}>
                  {m.label} · {m.count} · {gaFormatINR(m.total_paise)}
                </button>
              ))}
            </div>
          )}
          <div className="ci-data-panel overflow-x-auto">
            <table className="w-full border-collapse text-sm tabular-nums">
              <thead>
                <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                  <th className="px-3 py-2">Date</th><th className="px-3 py-2">Voucher</th>{kind === 'day-book' && <th className="px-3 py-2">Type</th>}
                  <th className="px-3 py-2">Party</th>
                  {taxed && <><th className="px-3 py-2 text-right">Taxable</th><th className="px-3 py-2 text-right">CGST</th><th className="px-3 py-2 text-right">SGST</th><th className="px-3 py-2 text-right">IGST</th></>}
                  <th className="px-3 py-2 text-right">Total</th><th className="px-3 py-2">Narration</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={10} className="px-3 py-10 text-center text-[#86868B]">{search ? 'No vouchers match this search.' : 'No vouchers in this period.'}</td></tr>}
                {rows.map(v => (
                  <tr key={v.id} tabIndex={0} onKeyDown={e => open(e, v.id)} onFocus={() => state.setFocused({ key: `v${v.id}` })} onClick={() => onVoucher(v.id)}
                    className={`cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06] ${v.reversed ? 'text-[#86868B] line-through decoration-[#86868B]/50' : ''}`}>
                    <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(v.voucher_date)}</td>
                    <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-brand-600">{v.number}{v.reversed && <span className="ml-1 text-[11px] font-normal no-underline">reversed by {v.reversed_by_number}</span>}</td>
                    {kind === 'day-book' && <td className="px-3 py-1.5">{gaTypeLabel(v.voucher_type)}</td>}
                    <td className="px-3 py-1.5">
                      {v.party_ledger_id ? (
                        <button type="button" className="text-left hover:text-brand-600 hover:underline" onClick={e => { e.stopPropagation(); drillTo(gaLedgerPath(v.party_ledger_id, from, to), title); }}>{v.party_name}</button>
                      ) : <span className="text-[#B8B8BD]">—</span>}
                      {v.party_gstin && <span className="ml-1 text-[11px] text-[#86868B]">{v.party_gstin}</span>}
                    </td>
                    {taxed && <><td className="px-3 py-1.5 text-right">{money(v.taxable_paise)}</td><td className="px-3 py-1.5 text-right">{money(v.cgst_paise)}</td>
                      <td className="px-3 py-1.5 text-right">{money(v.sgst_paise)}</td><td className="px-3 py-1.5 text-right">{money(v.igst_paise)}</td></>}
                    <td className="whitespace-nowrap px-3 py-1.5 text-right font-semibold">{gaFormatINR(v.total_paise)}</td>
                    <td className="max-w-[16rem] truncate px-3 py-1.5" title={v.narration ?? ''}>{v.narration}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-[#1D1D1F]/[0.12] font-bold">
                  <td className="px-3 py-2" colSpan={kind === 'day-book' ? 4 : 3}>Total · {data.totals.count} voucher{data.totals.count === 1 ? '' : 's'}{data.totals.reversed ? ` (${data.totals.reversed} reversed, left out)` : ''}</td>
                  {taxed && <><td className="px-3 py-2 text-right">{gaFormatINR(data.totals.taxable_paise)}</td><td className="px-3 py-2 text-right">{gaFormatINR(data.totals.cgst_paise)}</td>
                    <td className="px-3 py-2 text-right">{gaFormatINR(data.totals.sgst_paise)}</td><td className="px-3 py-2 text-right">{gaFormatINR(data.totals.igst_paise)}</td></>}
                  <td className="px-3 py-2 text-right">{gaFormatINR(data.totals.total_paise)}</td><td />
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </ReportFrame>
  );
}
