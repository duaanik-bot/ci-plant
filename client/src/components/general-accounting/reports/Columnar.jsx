// Columnar: the Reports page's Columnar tab (design §8.6; MASTER §4 B51): the profit and loss account, the balance sheet or the trial
// balance with a column a period, month on month or any periods side by side. Props: { book, from, to, query, change, drillTo, version }
//
// GET /general-accounting/reports/columnar?book&report&cols|mode=monthly&from&to&format. Alt+N repeats the period month by month (the default);
// Alt+C adds a column before the first (the period of the same length just before it; for a balance sheet, the month-end before); Alt+D
// takes off the last column added. Periods that run end to end get a Total column, read as one period. At most thirteen columns.
// Every figure drills to its ledger's statement for that column's period.
import { X } from 'lucide-react';
import useReport from '../useReport.js';
import { Field, Select } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import StatementTable from './StatementTable.jsx';
import { PlBody } from './ProfitLoss.jsx';
import { BsBody } from './BalanceSheet.jsx';
import { GA_COLUMNAR_MAX, gaColsParam, gaMonthColumns, gaNextColumn } from '../../../lib/general-accounting/reports-ext.js';
import { gaLedgerPath, gaPeriodStart, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';

const REPORTS = [['profit-loss', 'Profit & Loss'], ['balance-sheet', 'Balance Sheet'], ['trial-balance', 'Trial Balance']];

// The columns the URL names (cols=FROM:TO,… or a day each for a balance sheet), each a real period; none when it names none.
function colsOf(text, asAt) {
  if (!text) return null;
  const cols = text.split(',').map(part => {
    const [a, b] = part.split(':');
    return asAt ? (gaIsValidDate(a) ? { from: null, to: a } : null) : (gaIsValidDate(a) && gaIsValidDate(b) && a <= b ? { from: a, to: b } : null);
  });
  return cols.every(Boolean) && cols.length ? cols : null;
}

export default function Columnar({ book, from, to, query, change, drillTo, version }) {
  const report = REPORTS.some(([k]) => k === query.get('report')) ? query.get('report') : 'profit-loss';
  const asAt = report === 'balance-sheet';
  const format = query.get('format') || 'tally';
  const state = useStatementState();
  const problem = gaRangeProblem(from, to);
  const chosen = colsOf(query.get('cols'), asAt);
  const cols = chosen ?? (problem ? [] : gaMonthColumns(from, to, asAt));
  const params = chosen
    ? { report, cols: gaColsParam(cols, asAt), format }
    : { report, mode: 'monthly', from, to, format };
  const url = problem && !chosen ? null : `/general-accounting/reports/columnar?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);

  const setCols = next => change({ cols: next.length ? gaColsParam(next, asAt) : null });
  const addColumn = () => {
    if (cols.length >= GA_COLUMNAR_MAX - 1) return;
    const next = gaNextColumn(cols, asAt);
    if (next) setCols([next, ...cols]);
  };
  const dropColumn = () => { if (cols.length > 1) setCols(cols.slice(1)); };
  const drill = (row, i) => {
    const c = data?.columns[i];
    if (!c) return;
    const period = c.from ? { from: c.from, to: c.to } : { from: gaPeriodStart(c.to, book.books_begin), to: c.to };
    if (row.ledger_id) drillTo(gaLedgerPath(row.ledger_id, period.from, period.to), 'Columnar');
    else state.toggleFold(row.key);
  };

  return (
    <ReportFrame book={book} tab="columnar" title="Columnar" periodText={chosen ? `${cols.length} column${cols.length === 1 ? '' : 's'}` : (problem ? '' : `${gaPeriodText(from, to)}, month by month`)}
      from={from} to={to} onPeriod={p => change({ ...p, cols: null })} exportParams={params} state={state} drillTo={drillTo}
      onApplyView={q => change({ report: q.report ?? null, cols: q.cols ?? null, from: q.from ?? null, to: q.to ?? null, format: q.format ?? null })}
      loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      keys={[
        { key: 'Alt+C', label: 'Add column', run: addColumn, when: () => cols.length < GA_COLUMNAR_MAX - 1 },
        { key: 'Alt+D', label: 'Remove column', run: dropColumn, when: () => cols.length > 1 },
        { key: 'Alt+N', label: 'Month by month', run: () => change({ cols: null }), when: () => Boolean(chosen) },
      ]}
      toolbar={<>
        <Field label="Report" className="w-44">
          <Select value={report} onChange={e => change({ report: e.target.value === 'profit-loss' ? null : e.target.value, cols: null })}>
            {REPORTS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        {report !== 'trial-balance' && (
          <Field label="Format" className="w-52">
            <Select value={format} onChange={e => change({ format: e.target.value === 'tally' ? null : e.target.value })}>
              <option value="tally">Tally's groups</option>
              <option value="icai_noncorp">ICAI non-corporate</option>
              <option value="schedule3">Schedule III</option>
            </Select>
          </Field>
        )}
        {!chosen && <PeriodFields from={from} to={to} onChange={p => change(p)} />}
        {chosen && (
          <div className="flex flex-wrap items-center gap-1.5 pb-1">
            {cols.map((c, i) => (
              <span key={`${c.from}-${c.to}`} className="inline-flex items-center gap-1 rounded-full border border-[#1D1D1F]/[0.08] bg-white/70 px-2.5 py-1 text-xs font-semibold text-[#515154]">
                {c.from ? `${c.from} → ${c.to}` : `as at ${c.to}`}
                {cols.length > 1 && <button type="button" aria-label="Remove this column" onClick={() => setCols(cols.filter((_, j) => j !== i))} className="rounded-full p-0.5 hover:bg-[#1D1D1F]/[0.06]"><X size={11} /></button>}
              </span>
            ))}
          </div>
        )}
      </>}>
      {data && (report === 'profit-loss'
        ? <PlBody data={data} layout="vertical" state={state} onDrill={drill} />
        : report === 'balance-sheet'
          ? <BsBody data={data} layout="vertical" state={state} onDrill={drill} />
          : data.sections.map(s => (
            <StatementTable key={s.key} columns={data.columns} rows={s.rows} detailed={state.detailed} hidden={state.hidden} folded={state.folded}
              onToggleFold={state.toggleFold} selected={state.selected} onToggleSelect={state.toggleSelect} onDrill={drill} onFocusRow={state.setFocused}
              drcr caption={s.label} footer={[{ label: 'Closing Dr', values: data.totals.closing_dr }, { label: 'Closing Cr', values: data.totals.closing_cr.map(v => -v) }]} />
          )))}
    </ReportFrame>
  );
}
