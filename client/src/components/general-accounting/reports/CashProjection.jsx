// CashProjection: the Reports page's cash-flow projection (MASTER §4 C6). Props: { book, query, change, drillTo, version }
//
// GET /general-accounting/reports/cash-projection?book&from&bucket&periods. From the cash and bank before its first day: each week (or month)
// the open bills that fall due in it (receivable in, payable out; an overdue one in the first) and the recurring entries that run in it,
// and the balance they leave. A period opens its items in a drawer; an item opens its ledger. Nothing else is assumed, and it says so.
import { useState } from 'react';
import useReport from '../useReport.js';
import { Field, Input, Select } from '../../ui.jsx';
import ReportFrame from './ReportFrame.jsx';
import Drawer from '../shell/Drawer.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import { gaLedgerPath, gaPeriodText } from '../../../lib/general-accounting/reports.js';

export default function CashProjection({ book, query, change, drillTo, version, today }) {
  const from = gaIsValidDate(query.get('start')) ? query.get('start') : today;
  const bucket = query.get('bucket') === 'month' ? 'month' : 'week';
  const periods = /^[0-9]{1,2}$/.test(query.get('periods') ?? '') ? query.get('periods') : (bucket === 'week' ? '13' : '6');
  const [open, setOpen] = useState(null);
  const params = { from, bucket, periods };
  const { data, failed, reload } = useReport(`/general-accounting/reports/cash-projection?${new URLSearchParams({ book: String(book.id), ...params })}`, version);
  const money = p => (p ? gaFormatINR(p) : '');
  return (
    <ReportFrame book={book} tab="cash-projection" title="Cash-flow projection" periodText={data ? gaPeriodText(data.from, data.to) : ''} drillTo={drillTo}
      exportParams={params} loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      toolbar={<>
        <Field label="From" className="w-44"><Input type="date" value={from} onChange={e => { if (gaIsValidDate(e.target.value)) change({ start: e.target.value }); }} /></Field>
        <Field label="By" className="w-32">
          <Select value={bucket} onChange={e => change({ bucket: e.target.value === 'month' ? 'month' : null, periods: null })}>
            <option value="week">Week</option><option value="month">Month</option>
          </Select>
        </Field>
        <Field label="Periods" className="w-24"><Input type="number" min={1} max={52} value={periods} onChange={e => change({ periods: e.target.value || null })} /></Field>
      </>}>
      {data && (
        <>
          <div className="mb-3 flex flex-wrap gap-2 text-sm">
            <div className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60 px-3 py-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#86868B]">Cash and bank at the start</div>
              <div className="text-lg font-extrabold tabular-nums">{gaFormatINR(data.opening_paise)}</div>
            </div>
            {data.lowest && (
              <div className={`rounded-2xl border px-3 py-2 ${data.lowest.closing_paise < 0 ? 'border-red-200 bg-red-50' : 'border-[#1D1D1F]/[0.06] bg-white/60'}`}>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#86868B]">Lowest balance</div>
                <div className="text-lg font-extrabold tabular-nums">{gaFormatINR(data.lowest.closing_paise)} <span className="text-xs font-medium text-[#6E6E73]">{data.lowest.label}</span></div>
              </div>
            )}
          </div>
          <div className="ci-data-panel overflow-x-auto">
            <table className="w-full border-collapse text-sm tabular-nums">
              <thead>
                <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                  <th className="px-3 py-2">Period</th><th className="px-3 py-2 text-right">Bills to receive</th><th className="px-3 py-2 text-right">Bills to pay</th>
                  <th className="px-3 py-2 text-right">Recurring in</th><th className="px-3 py-2 text-right">Recurring out</th><th className="px-3 py-2 text-right">Net</th>
                  <th className="px-3 py-2 text-right">Balance after</th>
                </tr>
              </thead>
              <tbody>
                {data.buckets.map(b => (
                  <tr key={b.from} tabIndex={0} onClick={() => setOpen(b)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); setOpen(b); } }}
                    className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                    <td className="whitespace-nowrap px-3 py-1.5 font-semibold">{b.label}<span className="ml-1 text-[11px] font-normal text-[#86868B]">{b.item_count ? `${b.item_count} item${b.item_count === 1 ? '' : 's'}` : ''}</span></td>
                    <td className="px-3 py-1.5 text-right">{money(b.receipts_paise)}</td><td className="px-3 py-1.5 text-right">{money(b.payments_paise)}</td>
                    <td className="px-3 py-1.5 text-right">{money(b.recurring_in_paise)}</td><td className="px-3 py-1.5 text-right">{money(b.recurring_out_paise)}</td>
                    <td className={`px-3 py-1.5 text-right ${b.net_paise < 0 ? 'text-red-700' : ''}`}>{gaFormatINR(b.net_paise)}</td>
                    <td className={`px-3 py-1.5 text-right font-semibold ${b.closing_paise < 0 ? 'text-red-700' : ''}`}>{gaFormatINR(b.closing_paise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Drawer open={Boolean(open)} title={open?.label ?? ''} subtitle={open ? `${gaDateText(open.from)} to ${gaDateText(open.to)}` : ''} onClose={() => setOpen(null)}>
            {open && (open.items.length === 0 ? <p className="text-sm text-[#6E6E73]">Nothing is expected in this period.</p> : (
              <ul className="divide-y divide-[#1D1D1F]/[0.06] text-sm">
                {open.items.map((i, n) => (
                  <li key={n} className="flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0">
                      {i.ledger_id
                        ? <button type="button" className="text-left font-medium hover:text-brand-600 hover:underline" onClick={() => { setOpen(null); drillTo(gaLedgerPath(i.ledger_id, open.from, open.to), 'Projection'); }}>{i.label}</button>
                        : <span className="font-medium">{i.label}</span>}
                      <span className="block text-[11px] text-[#86868B]">{i.kind}{i.due_date ? ` · due ${gaDateText(i.due_date)}` : ''}{i.overdue ? ' · overdue' : ''}</span>
                    </span>
                    <span className={`whitespace-nowrap tabular-nums ${i.amount_paise < 0 ? 'text-red-700' : 'text-emerald-700'}`}>{gaFormatINR(i.amount_paise)}</span>
                  </li>
                ))}
                {open.item_count > open.items.length && <li className="py-2 text-xs text-[#86868B]">and {open.item_count - open.items.length} smaller items</li>}
              </ul>
            ))}
          </Drawer>
        </>
      )}
    </ReportFrame>
  );
}
