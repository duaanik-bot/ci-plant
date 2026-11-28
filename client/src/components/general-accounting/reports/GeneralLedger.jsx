// GeneralLedger: the Reports page's General Ledger tab (design §8.6). Props: { book, from, to, change, onVoucher, drillTo, version }
//
// GET /general-accounting/reports/general-ledger?book&from&to. Every ledger with a posted line: its opening, its entries in the period with
// the running balance and the ERP document each came from, and its closing. Condensed (Alt+F1) is one line a ledger; detailed opens every
// ledger's entries. A ledger's name opens its own statement; an entry opens its voucher (Enter on the row, or a click).
import { useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { SearchInput } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaLedgerPath, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

export default function GeneralLedger({ book, from, to, change, onVoucher, drillTo, version }) {
  const state = useStatementState();
  const [search, setSearch] = useState('');
  const problem = gaRangeProblem(from, to);
  const url = problem ? null : `/general-accounting/reports/general-ledger?${new URLSearchParams({ book: String(book.id), from, to })}`;
  const { data, failed, reload } = useReport(url, version);
  const ledgers = useMemo(() => {
    const all = data?.ledgers ?? [];
    const words = search.trim().toLowerCase();
    return (words ? all.filter(l => `${l.name} ${l.group_name}`.toLowerCase().includes(words)) : all).filter(l => !state.hidden.includes(`l${l.id}`));
  }, [data, search, state.hidden]);
  const money = (p, drcr) => (p ? gaFormatINR(p, { drcr }) : '');
  const rowKey = (e, run) => { if (e.key === 'Enter') { e.preventDefault(); run(); } };

  return (
    <ReportFrame book={book} tab="general-ledger" title="General Ledger" periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportParams={{ from, to }} state={state} drillTo={drillTo} onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null })}
      loading={!data} failed={failed} onRetry={reload}
      notes={data?.truncated ? [`Only the first entries are shown (${data.entry_count} in the period): narrow the period.`] : []}
      toolbar={<><PeriodFields from={from} to={to} onChange={p => change(p)} /><SearchInput value={search} onChange={setSearch} placeholder="Find a ledger…" className="w-64" /></>}>
      {data && (
        <div className="space-y-3">
          {ledgers.length === 0 && <div className="ci-data-panel px-3 py-10 text-center text-sm text-[#86868B]">No ledger has a posted line in this period.</div>}
          {ledgers.map(l => (
            <section key={l.id} className="ci-data-panel overflow-x-auto" tabIndex={-1}>
              <table className="w-full border-collapse text-sm tabular-nums">
                <caption className="px-3 pt-3 text-left">
                  <button type="button" onClick={() => drillTo(gaLedgerPath(l.id, from, to), 'General Ledger')} onFocus={() => state.setFocused({ key: `l${l.id}` })}
                    className="font-bold text-[#1D1D1F] hover:text-brand-600 hover:underline">{l.name}</button>
                  <span className="ml-2 text-xs text-[#86868B]">{l.group_name}</span>
                </caption>
                <thead>
                  <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                    <th className="px-3 py-1.5">Date</th><th className="px-3 py-1.5">Voucher</th><th className="px-3 py-1.5">Against</th>
                    <th className="px-3 py-1.5">Narration</th><th className="px-3 py-1.5 text-right">Debit</th><th className="px-3 py-1.5 text-right">Credit</th>
                    <th className="px-3 py-1.5 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="text-[#6E6E73]"><td className="px-3 py-1" colSpan={6}>Opening balance</td><td className="px-3 py-1 text-right">{gaFormatINR(l.opening_paise, { drcr: true })}</td></tr>
                  {state.detailed && l.entries.map((e, i) => (
                    <tr key={`${e.voucher_id}-${i}`} tabIndex={0} onKeyDown={ev => rowKey(ev, () => onVoucher(e.voucher_id))} onClick={() => onVoucher(e.voucher_id)}
                      className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                      <td className="whitespace-nowrap px-3 py-1">{gaDateText(e.voucher_date)}</td>
                      <td className="whitespace-nowrap px-3 py-1 font-semibold text-brand-600">{e.number}<span className="ml-1 text-[11px] font-normal text-[#86868B]">{gaTypeLabel(e.voucher_type)}</span></td>
                      <td className="px-3 py-1">{e.against}</td>
                      <td className="max-w-[18rem] truncate px-3 py-1" title={e.narration ?? ''}>
                        {e.narration}{e.source && <span className="ml-1 rounded bg-[#1D1D1F]/[0.05] px-1 text-[10px] text-[#6E6E73]">{e.source.type} {e.source.id ?? e.source.key}</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1 text-right">{money(e.debit_paise)}</td>
                      <td className="whitespace-nowrap px-3 py-1 text-right">{money(e.credit_paise)}</td>
                      <td className="whitespace-nowrap px-3 py-1 text-right">{gaFormatINR(e.balance_paise, { drcr: true })}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[#1D1D1F]/[0.12] font-bold">
                    <td className="px-3 py-1.5" colSpan={4}>Closing balance{state.detailed ? '' : ` · ${l.entries.length} entries`}</td>
                    <td className="px-3 py-1.5 text-right">{money(l.debit_paise)}</td><td className="px-3 py-1.5 text-right">{money(l.credit_paise)}</td>
                    <td className="px-3 py-1.5 text-right">{gaFormatINR(l.closing_paise, { drcr: true })}</td>
                  </tr>
                </tfoot>
              </table>
            </section>
          ))}
        </div>
      )}
    </ReportFrame>
  );
}
