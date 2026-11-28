// BalanceSheet: the Reports page's Balance Sheet tab (design §8.6; MASTER §4 B11, B12). Props: { book, to, query, change, drillTo, version }
//
// GET /general-accounting/reports/balance-sheet?book&to&format&compare&dim. As at a day: Tally's groups (Liabilities with the Profit & Loss
// A/c — its opening balance and the current period — and Assets, the closing stock among them), or a statutory format (the ICAI format
// for non-corporate entities, both books being proprietorships, or Schedule III), side by side (horizontal) or one under the other
// (vertical, Ctrl+H). The current year's profit is carried to reserves, so the two sides agree. A comparative column: the previous year,
// or the last year-end. Every figure drills: a ledger opens its statement for its financial year to the day, the current period opens
// the profit and loss account, a group or a line opens and folds.
import { useState } from 'react';
import { Field, Input, Select } from '../../ui.jsx';
import useReport from '../useReport.js';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import StatementTable from './StatementTable.jsx';
import DimensionFilter, { DimensionChip } from './DimensionFilter.jsx';
import { MappingBanner } from './ProfitLoss.jsx';
import { GA_COMPARE_CHOICES, GA_PL_FORMAT_CHOICES } from '../../../lib/general-accounting/reports-ext.js';
import { gaLedgerPath, gaPeriodStart } from '../../../lib/general-accounting/reports.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';

export function BsBody({ data, layout, state, onDrill }) {
  const columns = data.columns;
  const tables = data.sides.map(side => (
    <StatementTable key={side.key} columns={columns} rows={side.rows} detailed={state.detailed} hidden={state.hidden} folded={state.folded}
      onToggleFold={state.toggleFold} selected={state.selected} onToggleSelect={state.toggleSelect} onDrill={onDrill} onFocusRow={state.setFocused}
      footer={[{ label: `Total`, values: side.totals }]} caption={side.label} />
  ));
  return layout === 'vertical'
    ? <div className="space-y-3">{tables}</div>
    : <div className="grid gap-3 lg:grid-cols-2 print:grid-cols-2">{tables}</div>;
}

export default function BalanceSheet({ book, to, query, change, drillTo, version }) {
  const format = query.get('format') || 'tally';
  const compare = query.get('compare') || 'none';
  const layout = query.get('layout') === 'vertical' ? 'vertical' : 'horizontal';
  const dim = query.get('dim') || '';
  const state = useStatementState();
  const [filterOpen, setFilterOpen] = useState(false);
  const params = { to, format, compare, ...(dim ? { dim } : {}) };
  const url = gaIsValidDate(to) ? `/general-accounting/reports/balance-sheet?${new URLSearchParams({ book: String(book.id), ...params })}` : null;
  const { data, failed, reload } = useReport(url, version);

  const drill = (row, col) => {
    const c = data?.columns[col] ?? data?.columns[0];
    if (!c) return;
    const yearFrom = gaPeriodStart(c.to, book.books_begin);
    if (row.ledger_id) drillTo(gaLedgerPath(row.ledger_id, yearFrom, c.to), 'Balance Sheet');
    else if (row.drill === 'profit-loss') drillTo(`/general-accounting/reports/profit-loss?${new URLSearchParams({ from: yearFrom, to: c.to })}`, 'Balance Sheet');
    else state.toggleFold(row.key);
  };
  // Ctrl+H: the other layout of the same statement (side by side, or one under the other).
  const nextView = () => change({ layout: layout === 'horizontal' ? 'vertical' : null });

  return (
    <ReportFrame book={book} tab="balance-sheet" title="Balance Sheet" periodText={gaIsValidDate(to) ? `As at ${gaDateText(to)}` : ''} to={to} asAt
      onPeriod={p => change({ to: p.to })} exportParams={params} state={state} drillTo={drillTo}
      onApplyView={q => change({ to: q.to ?? null, format: q.format ?? null, compare: q.compare ?? null, dim: q.dim ?? null })}
      loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      banner={data?.mapping ? <MappingBanner mapping={data.mapping} onOpen={() => drillTo(`/general-accounting/reports/mapping?template=${format}`, 'Balance Sheet')} /> : null}
      keys={[{ key: 'Ctrl+H', label: 'Change view', run: nextView }, { key: 'Ctrl+F', label: 'Filter', run: () => setFilterOpen(true) }]}
      toolbar={<>
        <Field label="As at" className="w-44"><Input type="date" value={to} onChange={e => { if (gaIsValidDate(e.target.value)) change({ to: e.target.value }); }} /></Field>
        <Field label="Format" className="w-52">
          <Select value={format} onChange={e => change({ format: e.target.value === 'tally' ? null : e.target.value })}>
            <option value="tally">Tally's groups</option>
            {GA_PL_FORMAT_CHOICES.filter(c => c.key !== 'tally').map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
          </Select>
        </Field>
        <Field label="Layout" className="w-40">
          <Select value={layout} onChange={e => change({ layout: e.target.value === 'vertical' ? 'vertical' : null })}>
            <option value="horizontal">Side by side</option>
            <option value="vertical">One under the other</option>
          </Select>
        </Field>
        <Field label="Compare with" className="w-44">
          <Select value={compare} onChange={e => change({ compare: e.target.value === 'none' ? null : e.target.value })}>
            {GA_COMPARE_CHOICES.map(c => <option key={c.key} value={c.key}>{c.key === 'previous_period' ? 'Last year-end' : c.label}</option>)}
          </Select>
        </Field>
        <div className="pb-1"><DimensionChip book={book} value={dim} onClear={() => change({ dim: null })} /></div>
      </>}>
      {data && <BsBody data={data} layout={layout} state={state} onDrill={drill} />}
      <DimensionFilter open={filterOpen} book={book} value={dim} onApply={v => change({ dim: v || null })} onClose={() => setFilterOpen(false)} />
    </ReportFrame>
  );
}
