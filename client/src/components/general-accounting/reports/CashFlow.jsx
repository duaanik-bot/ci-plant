// CashFlow: the Reports page's Cash Flow tab (design §8.6; MASTER §4 B49). Props: { book, from, to, query, change, drillTo, version }
//
// GET /general-accounting/reports/cash-flow?book&from&to&method&suggest. The direct method (each cash movement by the cash-flow class of the
// ledger on its other side) or the indirect (Ctrl+H: the net profit, the non-cash items added back, working capital, then investing and
// financing), from the cash and bank before the period to the balance at its end. A ledger with no class is shown under Unclassified,
// with what its group suggests; "Use the groups' suggestions" classes them that way, labelled as suggestions. Every line drills to its
// ledger's statement for the period.
import useReport from '../useReport.js';
import { Checkbox, Field, Select } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import StatementTable from './StatementTable.jsx';
import { gaClassLabel } from '../../../lib/general-accounting/reports-ext.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaLedgerPath, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

// The answer as statement rows: the opening, (the net profit and its adjustments), each section with its ledgers and total, the change,
// the closing.
function cashRows(cf) {
  const one = v => [v];
  const rows = [{ key: 'opening', label: 'Cash and bank at the start', kind: 'figure', depth: 0, values: one(cf.opening_paise) }];
  for (const s of cf.sections) {
    if (s.key === 'unclassified' && !s.rows.length) continue;
    rows.push({ key: `sec-${s.key}`, label: s.label, kind: 'line', depth: 0, values: one(s.total_paise) });
    // The indirect method's operating activities start from the net profit, with the non-cash items added back, then working capital.
    if (cf.method === 'indirect' && s.key === 'operating') {
      rows.push({ key: 'net', label: 'Net profit for the period', kind: 'figure', depth: 1, values: one(cf.net_profit_paise), drill: 'profit-loss' });
      for (const a of cf.adjustments) rows.push({ key: `adj-${a.ledger_id}-${a.note}`, label: `${a.label} — ${a.note}`, kind: 'ledger', depth: 1, values: one(a.amount_paise), ledger_id: a.ledger_id, hint: a.hint });
    }
    for (const r of s.rows) {
      const hint = [r.hint, r.class_source === 'suggested' ? `suggested by ${r.suggested_by}` : null, r.suggestion ? `its group suggests ${gaClassLabel(r.suggestion).toLowerCase()}` : null, r.note].filter(Boolean).join(' · ');
      rows.push({ key: `${s.key}-${r.ledger_id}-${r.note ?? ''}`, label: r.label, kind: 'ledger', depth: 1, values: one(r.amount_paise), ledger_id: r.ledger_id, hint });
    }
  }
  rows.push({ key: 'change', label: 'Net change in cash and bank', kind: 'balance', depth: 0, values: one(cf.net_change_paise) });
  return rows;
}

export default function CashFlow({ book, from, to, query, change, drillTo, version }) {
  const method = query.get('method') === 'indirect' ? 'indirect' : 'direct';
  const suggest = query.get('suggest') === '1';
  const state = useStatementState();
  const problem = gaRangeProblem(from, to);
  const params = { from, to, method, ...(suggest ? { suggest: '1' } : {}) };
  const url = problem ? null : `/general-accounting/reports/cash-flow?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);
  const columns = [{ key: 'amount', label: 'Amount' }];
  const drill = row => {
    if (row.ledger_id) drillTo(gaLedgerPath(row.ledger_id, from, to), 'Cash Flow');
    else if (row.drill === 'profit-loss') drillTo(`/general-accounting/reports/profit-loss?${new URLSearchParams({ from, to })}`, 'Cash Flow');
    else state.toggleFold(row.key);
  };
  return (
    <ReportFrame book={book} tab="cash-flow" title="Cash Flow" periodText={problem ? '' : `${gaPeriodText(from, to)} · ${method} method`} from={from} to={to}
      onPeriod={p => change(p)} exportParams={params} state={state} drillTo={drillTo}
      onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null, method: q.method ?? null, suggest: q.suggest ?? null })}
      loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      keys={[{ key: 'Ctrl+H', label: method === 'direct' ? 'Indirect method' : 'Direct method', run: () => change({ method: method === 'direct' ? 'indirect' : null }) }]}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => change(p)} />
        <Field label="Method" className="w-40">
          <Select value={method} onChange={e => change({ method: e.target.value === 'indirect' ? 'indirect' : null })}>
            <option value="direct">Direct</option>
            <option value="indirect">Indirect</option>
          </Select>
        </Field>
        <div className="pb-2"><Checkbox label="Use the groups' suggestions for unclassified ledgers" checked={suggest} onChange={e => change({ suggest: e.target.checked ? '1' : null })} /></div>
      </>}>
      {data && (
        <>
          <div className="mb-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            {[['At the start', data.opening_paise], ['Received', data.receipts_paise], ['Paid', data.payments_paise], ['At the end', data.closing_paise]].map(([label, v]) => (
              <div key={label} className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60 px-3 py-2">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#86868B]">{label}</div>
                <div className="text-lg font-extrabold tabular-nums tracking-[-0.02em] text-[#1D1D1F]">{gaFormatINR(v)}</div>
              </div>
            ))}
          </div>
          <StatementTable columns={columns} rows={cashRows(data)} detailed={state.detailed} hidden={state.hidden} folded={state.folded}
            onToggleFold={state.toggleFold} selected={state.selected} onToggleSelect={state.toggleSelect} onDrill={drill} onFocusRow={state.setFocused}
            footer={[{ label: 'Cash and bank at the end', values: [data.closing_paise] }]} />
        </>
      )}
    </ReportFrame>
  );
}
