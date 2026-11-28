// Ratios: the Reports page's Ratios tab (design §8.6; MASTER §4 B50). Props: { book, from, to, query, change, drillTo, version }
//
// GET /general-accounting/reports/ratios?book&from&to&template. Current, quick, debtor days, creditor days, stock turnover, gross profit %
// and net profit %, each with the two figures it divides and how; one that would divide by nil says so instead of a number. Each figure
// opens the statement it comes from (the balance sheet or the profit and loss account).
import useReport from '../useReport.js';
import { Field, Select } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

const FROM_BS = new Set(['current', 'quick']);

export default function Ratios({ book, from, to, query, change, drillTo, version }) {
  const template = query.get('template') || 'icai_noncorp';
  const problem = gaRangeProblem(from, to);
  const params = { from, to, template };
  const url = problem ? null : `/general-accounting/reports/ratios?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);
  const open = key => (FROM_BS.has(key)
    ? drillTo(`/general-accounting/reports/balance-sheet?${new URLSearchParams({ to, format: template })}`, 'Ratios')
    : drillTo(`/general-accounting/reports/profit-loss?${new URLSearchParams({ from, to })}`, 'Ratios'));
  return (
    <ReportFrame book={book} tab="ratios" title="Ratios" periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportParams={params} drillTo={drillTo} loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => change(p)} />
        <Field label="Balance-sheet lines of" className="w-56">
          <Select value={template} onChange={e => change({ template: e.target.value === 'icai_noncorp' ? null : e.target.value })}>
            <option value="icai_noncorp">ICAI non-corporate</option>
            <option value="schedule3">Schedule III</option>
          </Select>
        </Field>
      </>}>
      {data && (
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                <th className="px-3 py-2">Ratio</th><th className="px-3 py-2 text-right">Value</th><th className="px-3 py-2">How</th>
                <th className="px-3 py-2">Of</th><th className="px-3 py-2 text-right" /><th className="px-3 py-2">To</th><th className="px-3 py-2 text-right" />
              </tr>
            </thead>
            <tbody>
              {data.ratios.map(r => (
                <tr key={r.key} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); open(r.key); } }}
                  className="border-t border-[#1D1D1F]/[0.04] outline-none focus:bg-[#0A84FF]/[0.06]">
                  <td className="px-3 py-2 font-semibold">{r.label}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-base font-extrabold">{r.value == null ? <span className="text-sm font-normal text-[#86868B]" title={r.why}>—</span> : `${r.value}${r.unit}`}</td>
                  <td className="px-3 py-2 text-xs text-[#6E6E73]">{r.formula}</td>
                  {r.parts.map((p, i) => (
                    <FragmentCells key={i} label={p.label} paise={p.paise} onOpen={() => open(r.key)} />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </ReportFrame>
  );
}

function FragmentCells({ label, paise, onOpen }) {
  return (
    <>
      <td className="px-3 py-2 text-xs text-[#6E6E73]">{label}</td>
      <td className="whitespace-nowrap px-3 py-2 text-right">
        <button type="button" onClick={onOpen} className="rounded px-1 hover:bg-[#0A84FF]/[0.08] hover:text-brand-600">{gaFormatINR(paise)}</button>
      </td>
    </>
  );
}
