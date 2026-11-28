// PendingOrders: the Reports page's Pending Orders tab (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.15; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 18). Props: { book, tab, query, change, today, version }.
//
// GET /general-accounting/reports/pending-orders?book&as_on: every open sales order's line with something still to bill — ordered, billed,
// on drafts, closed short and pending, its value at the order's rate, when it is due and how late — by when they fall due. The party, item
// and overdue filters narrow what is shown (and what is exported). Enter on a line opens its order; Bill opens a sales invoice with that
// line ticked from the order (the bill form's From orders, preset.from_order_lines).
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import useReport from '../useReport.js';
import { Button, Checkbox, Field, SearchInput, Select, rowMatches } from '../../ui.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaPath } from '../../../lib/general-accounting/nav.js';

const qtyText = e3 => (e3 ? (e3 / 1000).toLocaleString('en-IN', { maximumFractionDigits: 3 }) : '');

export default function PendingOrders({ book, can, tab, query, change, today, version }) {
  const navigate = useNavigate();
  const state = useStatementState();
  const [search, setSearch] = useState('');
  const asOn = /^\d{4}-\d{2}-\d{2}$/.test(query.get('as_on') ?? '') ? query.get('as_on') : today;
  const party = query.get('party') ?? '';
  const item = query.get('item') ?? '';
  const overdue = query.get('overdue') === '1';
  const url = `/general-accounting/reports/pending-orders?${new URLSearchParams({ book: String(book.id), as_on: asOn })}`;
  const { data, failed, reload } = useReport(url, version);
  const parties = useMemo(() => [...new Map((data?.rows ?? []).map(r => [String(r.party_ledger_id), r.party_name])).entries()], [data]);
  const items = useMemo(() => [...new Map((data?.rows ?? []).filter(r => r.item_source).map(r => [`${r.item_source}:${r.item_id}`, r.item_name])).entries()], [data]);
  const rows = useMemo(() => (data?.rows ?? [])
    .filter(r => !party || String(r.party_ledger_id) === party)
    .filter(r => !item || `${r.item_source}:${r.item_id}` === item)
    .filter(r => !overdue || r.days_overdue > 0)
    .filter(r => !search.trim() || rowMatches(r, search)), [data, party, item, overdue, search]);
  const total = rows.reduce((s, r) => s + r.pending_value_paise, 0);
  const exportParams = { as_on: asOn, ...(party ? { party } : {}), ...(item ? { item } : {}), ...(overdue ? { overdue: '1' } : {}) };
  const open = (e, r) => { if (e.key === 'Enter') { e.preventDefault(); navigate(gaPath(`sales-orders/${r.order_id}`)); } };
  const bill = r => navigate(gaPath(`vouchers/new/sales?${new URLSearchParams({ party: String(r.party_ledger_id), order_lines: String(r.line_id) })}`));

  return (
    <ReportFrame book={book} tab={tab} title="Pending Orders" periodText={`as on ${gaDateText(asOn)}`} from={null} to={asOn} asAt
      onPeriod={p => change({ as_on: p.to })} exportReport="pending_orders" exportParams={exportParams} state={state}
      onApplyView={q => change({ as_on: q.as_on ?? null, party: q.party ?? null, item: q.item ?? null, overdue: q.overdue ?? null })}
      loading={!data} failed={failed} onRetry={reload}
      toolbar={<>
        <Field label="Party" className="w-56">
          <Select value={party} onChange={e => change({ party: e.target.value || null })}>
            <option value="">Every party</option>
            {parties.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>
        <Field label="Item" className="w-56">
          <Select value={item} onChange={e => change({ item: e.target.value || null })}>
            <option value="">Every item</option>
            {items.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </Select>
        </Field>
        <Checkbox label="Overdue only" checked={overdue} onChange={e => change({ overdue: e.target.checked ? '1' : null })} />
        <SearchInput value={search} onChange={setSearch} placeholder="Find an order, party, item…" className="w-64" />
      </>}>
      {data && (
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                <th className="px-3 py-2">Due</th><th className="px-3 py-2">Order</th><th className="px-3 py-2">Party</th><th className="px-3 py-2">Item</th>
                <th className="px-3 py-2 text-right">Ordered</th><th className="px-3 py-2 text-right">Billed</th><th className="px-3 py-2 text-right">On drafts</th>
                <th className="px-3 py-2 text-right">Pending</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">Value</th>
                <th className="px-3 py-2 text-right">Late</th><th className="no-print px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={12} className="px-3 py-10 text-center text-[#86868B]">Nothing is waiting to be billed{overdue ? ' past its due date' : ''}.</td></tr>}
              {rows.map(r => (
                <tr key={r.line_id} tabIndex={0} onKeyDown={e => open(e, r)} onFocus={() => state.setFocused({ key: `l${r.line_id}` })}
                  onClick={() => navigate(gaPath(`sales-orders/${r.order_id}`))}
                  className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                  <td className={`whitespace-nowrap px-3 py-1.5 ${r.days_overdue > 0 ? 'font-semibold text-[#C9341F]' : ''}`}>{gaDateText(r.due_date)}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-brand-600">{r.order_no}<span className="ml-1 text-[11px] font-normal text-[#86868B]">{gaDateText(r.order_date)}</span></td>
                  <td className="px-3 py-1.5">{r.party_name}</td>
                  <td className="px-3 py-1.5">{r.item_name}{r.item_code && <span className="ml-1 text-[11px] text-[#86868B]">{r.item_code}</span>}</td>
                  <td className="px-3 py-1.5 text-right">{qtyText(r.ordered_e3)}</td>
                  <td className="px-3 py-1.5 text-right">{qtyText(r.billed_e3)}</td>
                  <td className="px-3 py-1.5 text-right text-[#86868B]">{qtyText(r.drafts_e3)}</td>
                  <td className="px-3 py-1.5 text-right font-semibold">{qtyText(r.pending_e3)} <span className="text-[11px] font-normal text-[#86868B]">{r.unit ?? ''}</span></td>
                  <td className="px-3 py-1.5 text-right">{r.rate ?? ''}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right">{gaFormatINR(r.pending_value_paise)}</td>
                  <td className="px-3 py-1.5 text-right">{r.days_overdue > 0 ? `${r.days_overdue} d` : ''}</td>
                  <td className="no-print px-3 py-1.5 text-right">
                    {can('enter') && (
                      <Button size="sm" variant="secondary" onClick={e => { e.stopPropagation(); bill(r); }} title="A sales invoice with this line from the order">Bill</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-[#1D1D1F]/[0.12] font-bold">
                <td className="px-3 py-2" colSpan={9}>Total · {rows.length} line{rows.length === 1 ? '' : 's'} pending</td>
                <td className="px-3 py-2 text-right">{gaFormatINR(total)}</td><td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </ReportFrame>
  );
}
