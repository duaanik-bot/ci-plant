// Planning › Budget vs actual (design 2026-11-20 §8.1; master design rows A, B58). Props: { book, can }.
//
// One budget against the posted actuals (GET /general-accounting/books/:id/budget-vs-actual?budget=&value=&unbudgeted=), read over a
// month, its quarter, the year to date or the whole year (planning.js gaPeriodMonths / gaBvaFigures, worked in the browser from the twelve
// months each row carries, so switching the period asks the server nothing). A dimension value narrows it to one department or project;
// income and expense ledgers that have actuals and no row show as unbudgeted spending. Variance is actual less budget, coloured by what
// it means for the row: spending over budget and income under it are adverse.
//
// Interconnected (master design §8 item 8): a ledger's name opens its statement for the year; every actual opens a drawer with the posted
// lines behind it (GET …/budget-vs-actual/lines), each voucher number opening the voucher. A department head's grant sees only their
// departments' rows and actuals (the ledger statement, which is the whole ledger's, is not offered to it). Export (Excel, PDF, print) is the
// table's, for a book whose grant may export.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { DataTable, KpiCard, KpiRow, Select, SubTabs, Checkbox } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import usePlanningRead from './usePlanningRead.js';
import Drawer from '../shell/Drawer.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaExportProps, gaLedgerPath, gaUnsorted } from '../../../lib/general-accounting/reports.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import {
  GA_BVA_PERIODS, gaBudgetStatusOf, gaBvaFigures, gaBvaTotals, gaDimsText, gaMonthNoOf, gaNatureLabel, gaPctText, gaPeriodMonths,
} from '../../../lib/general-accounting/planning.js';

const TONE = { adverse: 'text-red-600', favourable: 'text-emerald-600', neutral: 'text-slate-500' };

export default function BvaTab({ book }) {
  const period = useGaPeriod();
  const list = usePlanningRead(`/general-accounting/books/${book.id}/budgets`);
  const dims = usePlanningRead(`/general-accounting/books/${book.id}/dimensions`);
  const budgets = (list.data?.budgets ?? []).filter(b => b.status !== 'archived');
  const [pick, setPick] = useState(null);
  // The budget on screen: the one picked, else the newest approved one, else the newest.
  const chosen = budgets.find(b => b.id === pick) ?? budgets.find(b => b.status === 'approved') ?? budgets[0] ?? null;
  const [kind, setKind] = useState('ytd');
  const [month, setMonth] = useState(null);
  const [value, setValue] = useState('');
  const [unbudgeted, setUnbudgeted] = useState(true);
  const [drill, setDrill] = useState(null);

  const url = chosen ? `/general-accounting/books/${book.id}/budget-vs-actual?${new URLSearchParams({
    budget: String(chosen.id), ...(value !== '' ? { value: String(value) } : {}), ...(unbudgeted ? {} : { unbudgeted: '0' }),
  })}` : null;
  const read = usePlanningRead(url);
  const bva = read.data;
  const monthNo = month ?? gaMonthNoOf(chosen?.year_label, period.date) ?? 12;
  const months = gaPeriodMonths(kind, monthNo);
  const label = bva?.months?.length ? (months.length === 12 ? bva.budget.year_label
    : months.length === 1 ? bva.months[months[0] - 1].label : `${bva.months[months[0] - 1].label} to ${bva.months[months[months.length - 1] - 1].label}`) : '';
  const dimensions = dims.data?.dimensions ?? [];
  const scoped = bva?.scoped === true;

  const rows = useMemo(() => (bva?.rows ?? []).map(r => ({ ...r, ...gaBvaFigures(r, months), dims_text: gaDimsText(r.dims, dimensions) })), [bva, months, dimensions]);
  const totals = useMemo(() => gaBvaTotals(bva?.rows ?? [], months), [bva, months]);
  const valueOptions = dimensions.flatMap(d => (d.values ?? []).map(v => ({ value: v.id, label: v.name, group: d.name, search: `${d.name} ${v.name} ${v.code}` })));
  const yearFrom = bva?.months?.[0]?.start_date;
  const yearTo = bva?.months?.[11]?.end_date;

  const money = p => <span className="tabular-nums">{gaFormatINR(p)}</span>;
  const columns = gaUnsorted([
    { key: 'name', label: 'Ledger or group', card: 'title', export: r => r.name,
      render: r => (
        <span className="block">
          {r.kind !== 'group' && !scoped && yearFrom
            ? <Link to={gaLedgerPath(r.ledger_id, yearFrom, yearTo)} className="font-semibold text-brand-600 hover:underline">{r.name}</Link>
            : <span className="font-semibold">{r.name}</span>}
          {r.kind === 'group' && <span className="ml-1 text-xs text-slate-400">(group)</span>}
          {r.kind === 'unbudgeted' && <span className="ml-1 text-xs font-medium text-amber-700">not budgeted</span>}
        </span>
      ) },
    { key: 'dims_text', label: 'Dimensions', card: 'subtitle', render: r => <span className="text-xs text-slate-500">{r.dims_text || 'All lines'}</span> },
    { key: 'nature', label: 'Nature', card: 'detail', render: r => gaNatureLabel(r.nature) },
    { key: 'budget_paise', label: 'Budget', align: 'right', card: 'metric', export: r => r.budget_paise / 100, render: r => money(r.budget_paise) },
    { key: 'actual_paise', label: 'Actual', align: 'right', card: 'metric', export: r => r.actual_paise / 100,
      render: r => (
        <button type="button" className="tabular-nums text-brand-600 hover:underline" title="The posted lines behind this figure"
          onClick={() => setDrill(r)}>{gaFormatINR(r.actual_paise)}</button>
      ) },
    { key: 'variance_paise', label: 'Variance', align: 'right', card: 'metric', export: r => r.variance_paise / 100,
      render: r => <span className={`tabular-nums font-semibold ${TONE[r.tone]}`}>{gaFormatINR(r.variance_paise)}</span> },
    { key: 'variance_pct', label: 'Var %', align: 'right', card: 'detail', export: r => (r.variance_pct == null ? '' : r.variance_pct),
      render: r => <span className={`tabular-nums ${TONE[r.tone]}`}>{gaPctText(r.variance_pct)}</span> },
  ]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="min-w-[16rem]">
          <span className="mb-1 block text-xs font-medium text-slate-600">Budget</span>
          <Select options={budgets.map(b => ({ value: b.id, label: `${b.name} · ${b.year_label} · v${b.version}`, hint: gaBudgetStatusOf(b.status).label }))}
            value={chosen?.id ?? ''} placeholder={list.data ? 'No budget yet' : 'Loading…'} onChange={e => { setPick(e.target.value === '' ? null : Number(e.target.value)); setMonth(null); }} />
        </div>
        <SubTabs views={GA_BVA_PERIODS} active={kind} onChange={setKind} />
        {kind !== 'year' && bva?.months?.length > 0 && (
          <div className="w-40">
            <span className="mb-1 block text-xs font-medium text-slate-600">{kind === 'ytd' ? 'Up to' : kind === 'quarter' ? 'Quarter of' : 'Month'}</span>
            <Select options={bva.months.map(m => ({ value: m.month_no, label: m.label }))} value={monthNo} onChange={e => setMonth(e.target.value === '' ? null : Number(e.target.value))} />
          </div>
        )}
        <div className="min-w-[14rem]">
          <span className="mb-1 block text-xs font-medium text-slate-600">Department, project…</span>
          <Select options={valueOptions} value={value} placeholder={scoped ? 'All of mine' : 'All of them'}
            renderOption={item => (
              <span className="flex min-w-0 items-baseline justify-between gap-3"><span className="truncate font-medium">{item.label}</span><span className="shrink-0 text-[11px] text-slate-400">{item.group}</span></span>
            )}
            onChange={e => setValue(e.target.value === '' ? '' : Number(e.target.value))} />
        </div>
        <div className="pb-2"><Checkbox label="Show what no row budgets" checked={unbudgeted} onChange={e => setUnbudgeted(e.target.checked)} /></div>
      </div>

      <LoadNotice failed={read.failed || list.failed} shown={Boolean(bva)} what="budget against actual" onRetry={() => Promise.all([list.reload(), read.reload()])} />
      {list.data && !budgets.length && <p className="py-10 text-center text-sm text-slate-500">No budget to compare yet: make one on the Budgets tab.</p>}

      {bva && (
        <>
          <p className="mb-2 text-xs text-slate-500">
            {bva.budget.name} · {label}{bva.value ? ` · ${bva.value.dimension_name}: ${bva.value.name}` : ''}{scoped ? ' · your departments only' : ''} · actuals are posted entries, the opening left out.
          </p>
          {totals.length > 0 && (
            <KpiRow cols={Math.min(totals.length * 2, 4)}>
              {totals.map(t => [
                <KpiCard key={`${t.nature}-b`} compact label={`${gaNatureLabel(t.nature)} budget`} value={gaFormatINR(t.budget_paise)} sub={`actual ${gaFormatINR(t.actual_paise)}`} />,
                <KpiCard key={`${t.nature}-v`} compact label={`${gaNatureLabel(t.nature)} variance`} value={gaFormatINR(t.variance_paise)}
                  sub={gaPctText(t.variance_pct)} tone={t.tone === 'adverse' ? 'bad' : t.tone === 'favourable' ? 'good' : 'neutral'} />,
              ])}
            </KpiRow>
          )}
          <DataTable rows={rows} columns={columns} serialNumber={false} getRowId={r => r.key}
            empty={value !== '' ? 'Nothing is budgeted or posted for this dimension value.' : 'This budget has no rows yet.'}
            {...gaExportProps(book, {
              name: `Budget vs actual — ${bva.budget.name}`, subtitle: `${book.name} · ${label}`,
              meta: ['Variance is actual less budget. Actuals are posted entries; the opening is left out.'],
            })} />
        </>
      )}

      <Drill book={book} budget={chosen} row={drill} months={months} label={label} value={value} onClose={() => setDrill(null)} />
    </div>
  );
}

// The posted lines behind one actual, in a drawer: the page keeps its place.
function Drill({ book, budget, row, months, label, value, onClose }) {
  const url = row && budget ? `/general-accounting/books/${book.id}/budget-vs-actual/lines?${new URLSearchParams({
    budget: String(budget.id), ...(row.group_id != null && row.kind === 'group' ? { group: String(row.group_id) } : { ledger: String(row.ledger_id) }),
    dims: JSON.stringify(row.dims ?? {}), months: months.join(','), ...(value !== '' ? { value: String(value) } : {}),
  })}` : null;
  const read = usePlanningRead(url);
  const lines = read.data?.lines ?? [];
  return (
    <Drawer open={Boolean(row)} onClose={onClose} width="lg" title={row ? `${row.name} · ${label}` : ''}
      subtitle={row ? `${row.dims_text || 'All lines'} · actual ${gaFormatINR(row.actual_paise)}` : ''}>
      <LoadNotice failed={read.failed} shown={Boolean(read.data)} what="the lines" onRetry={read.reload} />
      {read.data && !lines.length && <p className="py-6 text-center text-sm text-slate-500">Nothing was posted here in this period.</p>}
      {lines.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">
            <tr><th className="py-1 text-left">Date</th><th className="py-1 text-left">Voucher</th><th className="py-1 text-left">Narration</th><th className="py-1 text-right">Debit</th><th className="py-1 text-right">Credit</th></tr>
          </thead>
          <tbody className="divide-y divide-[#1D1D1F]/[0.05]">
            {lines.map(l => (
              <tr key={`${l.voucher_id}-${l.line_no}`} className="align-top">
                <td className="whitespace-nowrap py-1.5 pr-2">{gaDateText(l.voucher_date)}</td>
                <td className="whitespace-nowrap py-1.5 pr-2">
                  <Link to={`/general-accounting/vouchers?voucher=${l.voucher_id}`} className="font-semibold text-brand-600 hover:underline">{l.number}</Link>
                </td>
                <td className="py-1.5 pr-2 text-slate-600">{l.line_narration || l.narration || ''}{row?.kind === 'group' ? <span className="block text-[11px] text-slate-400">{l.ledger_name}</span> : null}</td>
                <td className="py-1.5 text-right tabular-nums">{l.debit_paise ? gaFormatINR(l.debit_paise) : ''}</td>
                <td className="py-1.5 text-right tabular-nums">{l.credit_paise ? gaFormatINR(l.credit_paise) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {read.data?.truncated && <p className="mt-2 text-xs text-slate-500">The first 500 lines are shown: narrow the period to see the rest.</p>}
    </Drawer>
  );
}
