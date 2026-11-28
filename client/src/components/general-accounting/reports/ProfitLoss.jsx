// ProfitLoss: the Reports page's Profit & Loss tab (design §8.6; MASTER §4 B11, B12, B51). Props:
//   { book, from, to, query, change, drillTo, version }
//
// GET /general-accounting/reports/profit-loss?book&from&to&format&compare&dim. Tally's layout (the Trading account with opening and closing
// stock, then the Profit and Loss account), side by side (horizontal, a T) or one under the other (vertical), or a statutory format
// (ICAI non-corporate, Schedule III) with its mapping's status. A comparative column beside it on asking (previous period, previous
// year), a dimension filter (Ctrl+F). Every figure drills: a group or a line opens and folds, a ledger opens its statement for the
// column's period. The profit carried in with the opening balances, when the period covers the day the books began, is shown apart.
import { useState } from 'react';
import { Field, Select } from '../../ui.jsx';
import useReport from '../useReport.js';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import StatementTable from './StatementTable.jsx';
import DimensionFilter, { DimensionChip } from './DimensionFilter.jsx';
import { gaFigure, GA_COMPARE_CHOICES, GA_PL_FORMAT_CHOICES } from '../../../lib/general-accounting/reports-ext.js';
import { gaLedgerPath, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

// A mapping's status, as a statement in a statutory format says it above its figures.
export function MappingBanner({ mapping, onOpen }) {
  if (!mapping) return null;
  const ok = mapping.status === 'confirmed';
  return (
    <div className={`mb-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs ${ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
      <span className="font-semibold">{mapping.label}:</span>
      <span>{mapping.note}</span>
      {mapping.unmapped_ledgers > 0 && <span>· {mapping.unmapped_ledgers} ledger{mapping.unmapped_ledgers === 1 ? '' : 's'} fell to the fallback line.</span>}
      {onOpen && <button type="button" onClick={onOpen} className="ml-auto font-semibold underline">Review the mapping</button>}
    </div>
  );
}

// The body of a profit and loss answer (also the columnar report's): Tally's two accounts, horizontal or vertical, or a statutory format.
export function PlBody({ data, layout, state, onDrill }) {
  const columns = data.columns;
  const table = (rows, footer, caption) => (
    <StatementTable columns={columns} rows={rows} detailed={state.detailed} hidden={state.hidden} folded={state.folded} onToggleFold={state.toggleFold}
      selected={state.selected} onToggleSelect={state.toggleSelect} onDrill={onDrill} onFocusRow={state.setFocused} footer={footer} caption={caption} />
  );
  let body;
  if (data.format === 'tally') {
    body = data.sections.map(s => {
      if (layout === 'vertical') {
        const rows = [
          { key: `${s.key}-in`, label: 'Income', kind: 'heading', depth: 0, values: columns.map(() => null) },
          ...s.cr.rows.filter(r => r.kind !== 'balance'),
          { key: `${s.key}-out`, label: 'Expenses', kind: 'heading', depth: 0, values: columns.map(() => null) },
          ...s.dr.rows.filter(r => r.kind !== 'balance'),
        ];
        return <div key={s.key} className="mb-4">{table(rows, [{ label: s.result.label, values: s.result.values }], s.label)}</div>;
      }
      return (
        <div key={s.key} className="mb-4">
          <div className="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">{s.label}</div>
          <div className="grid gap-3 lg:grid-cols-2 print:grid-cols-2">
            {table(s.dr.rows, [{ label: 'Total', values: s.totals }], 'Dr')}
            {table(s.cr.rows, [{ label: 'Total', values: s.totals }], 'Cr')}
          </div>
        </div>
      );
    });
  } else {
    const rows = data.sections.flatMap(s => [
      { key: `sec-${s.key}`, label: s.label, kind: 'heading', depth: 0, values: columns.map(() => null) },
      ...s.rows,
      { key: `tot-${s.key}`, label: s.total_label, kind: 'balance', depth: 0, values: s.totals },
    ]);
    body = table(rows, data.results.map(r => ({ label: r.label, values: r.values })));
  }
  return (
    <>
      {body}
      {data.carried_in && (
        <div className="ci-data-panel mt-3 p-3 text-sm tabular-nums">
          <table className="w-full">
            <tbody>
              <tr><td className="py-1">Profit for the period</td>{data.net_profit.map((v, i) => <td key={i} className="py-1 text-right">{gaFigure(v)}</td>)}</tr>
              <tr><td className="py-1">Add: {data.carried_in.label.toLowerCase()}</td>{data.carried_in.values.map((v, i) => <td key={i} className="py-1 text-right">{gaFigure(v)}</td>)}</tr>
              <tr className="font-bold"><td className="border-t border-[#1D1D1F]/[0.1] py-1">{data.carried_in.with_period.label}</td>
                {data.carried_in.with_period.values.map((v, i) => <td key={i} className="border-t border-[#1D1D1F]/[0.1] py-1 text-right">{gaFigure(v)}</td>)}</tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default function ProfitLoss({ book, from, to, query, change, drillTo, version }) {
  const format = query.get('format') || 'tally';
  const compare = query.get('compare') || 'none';
  const layout = query.get('layout') === 'vertical' ? 'vertical' : 'horizontal';
  const dim = query.get('dim') || '';
  const state = useStatementState();
  const [filterOpen, setFilterOpen] = useState(false);
  const problem = gaRangeProblem(from, to);
  const params = { from, to, format, compare, ...(dim ? { dim } : {}) };
  const url = problem ? null : `/general-accounting/reports/profit-loss?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);

  const drill = (row, col) => {
    const c = data?.columns[col] ?? data?.columns[0];
    if (row.ledger_id && c) drillTo(gaLedgerPath(row.ledger_id, c.from, c.to), 'Profit & Loss');
    else state.toggleFold(row.key);
  };
  // Ctrl+H: Tally's two accounts side by side or one under the other; from a statutory format, back to Tally's.
  const nextLayout = () => (format === 'tally' ? change({ layout: layout === 'horizontal' ? 'vertical' : null }) : change({ format: null, layout: null }));

  return (
    <ReportFrame book={book} tab="profit-loss" title="Profit & Loss" periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportParams={params} state={state} drillTo={drillTo}
      onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null, format: q.format ?? null, compare: q.compare ?? null, dim: q.dim ?? null })}
      loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      banner={data?.mapping ? <MappingBanner mapping={data.mapping} onOpen={() => drillTo(`/general-accounting/reports/mapping?template=${format}`, 'Profit & Loss')} /> : null}
      keys={[
        { key: 'Ctrl+H', label: 'Change view', run: nextLayout },
        { key: 'Ctrl+F', label: 'Filter', run: () => setFilterOpen(true) },
      ]}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => change(p)} />
        <Field label="Layout" className="w-56">
          <Select value={format === 'tally' ? `tally:${layout}` : format} onChange={e => {
            const [f, l] = e.target.value.split(':');
            change({ format: f === 'tally' ? null : f, layout: l === 'vertical' ? 'vertical' : null });
          }}>
            <option value="tally:horizontal">Trading & P&L, side by side</option>
            <option value="tally:vertical">Trading & P&L, one under the other</option>
            {GA_PL_FORMAT_CHOICES.filter(c => c.key !== 'tally').map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
          </Select>
        </Field>
        <Field label="Compare with" className="w-44">
          <Select value={compare} onChange={e => change({ compare: e.target.value === 'none' ? null : e.target.value })}>
            {GA_COMPARE_CHOICES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
          </Select>
        </Field>
        <div className="pb-1"><DimensionChip book={book} value={dim} onClear={() => change({ dim: null })} /></div>
      </>}>
      {data && <PlBody data={data} layout={layout} state={state} onDrill={drill} />}
      <DimensionFilter open={filterOpen} book={book} value={dim} onApply={v => change({ dim: v || null })} onClose={() => setFilterOpen(false)} />
    </ReportFrame>
  );
}
