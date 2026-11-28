// WaitingItems: the Reports page's Waiting for ERP tab (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.15; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 18). Props: { book, tab, from, to, change, onVoucher, version }.
//
// GET /general-accounting/reports/waiting-items?book&from&to: every line keyed on a ledger and flagged "an item the ERP doesn't have yet",
// drafts included, so the item can be made in the ERP and the line keyed to it. Enter on a line opens its entry.
import { useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { SearchInput, rowMatches } from '../../ui.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame, { useStatementState } from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

const STATUS = Object.freeze({ draft: 'Draft', submitted: 'Waiting for approval', posted: 'Posted' });
const KIND = Object.freeze({ sales_invoice: 'Sales invoice', purchase_bill: 'Purchase bill', credit_note: 'Credit note', debit_note: 'Debit note', vendor_debit_note: 'Debit note' });

export default function WaitingItems({ book, tab, from, to, change, onVoucher, version }) {
  const state = useStatementState();
  const [search, setSearch] = useState('');
  const problem = gaRangeProblem(from, to);
  const params = { from, to };
  const url = problem ? null : `/general-accounting/reports/waiting-items?${new URLSearchParams({ book: String(book.id), ...params })}`;
  const { data, failed, reload } = useReport(url, version);
  const rows = useMemo(() => (data?.rows ?? []).filter(r => !search.trim() || rowMatches(r, search)), [data, search]);
  const open = (e, r) => { if (e.key === 'Enter') { e.preventDefault(); onVoucher(r.voucher_id); } };

  return (
    <ReportFrame book={book} tab={tab} title="Waiting for ERP" periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportReport="waiting_items" exportParams={params} state={state}
      onApplyView={q => change({ from: q.from ?? null, to: q.to ?? null })}
      loading={!data && !problem} failed={failed} onRetry={reload}
      notes={['Lines keyed on a ledger because the ERP has no item for them yet. Make the item in the ERP, then key the line to it.']}
      toolbar={<>
        <PeriodFields from={from} to={to} onChange={p => change(p)} />
        <SearchInput value={search} onChange={setSearch} placeholder="Find an entry, party, description…" className="w-64" />
      </>}>
      {data && (
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                <th className="px-3 py-2">Date</th><th className="px-3 py-2">Entry</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Party</th>
                <th className="px-3 py-2">Description</th><th className="px-3 py-2">Ledger</th><th className="px-3 py-2">HSN/SAC</th>
                <th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">Taxable</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={10} className="px-3 py-10 text-center text-[#86868B]">Nothing is waiting for the ERP in this period.</td></tr>}
              {rows.map(r => (
                <tr key={`${r.voucher_id}:${r.line_no}`} tabIndex={0} onKeyDown={e => open(e, r)} onFocus={() => state.setFocused({ key: `l${r.voucher_id}:${r.line_no}` })}
                  onClick={() => onVoucher(r.voucher_id)}
                  className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                  <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(r.date)}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-brand-600">{r.number ?? `${KIND[r.kind] ?? 'Entry'} (draft)`}</td>
                  <td className="px-3 py-1.5">{STATUS[r.status] ?? r.status}</td>
                  <td className="px-3 py-1.5">{r.party_name}</td>
                  <td className="px-3 py-1.5">{r.description}</td>
                  <td className="px-3 py-1.5 text-[#6E6E73]">{r.ledger_name}</td>
                  <td className="px-3 py-1.5">{r.hsn_sac ?? ''}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right">{r.qty ?? ''} <span className="text-[11px] text-[#86868B]">{r.unit ?? ''}</span></td>
                  <td className="px-3 py-1.5 text-right">{r.rate ?? ''}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right">{gaFormatINR(r.taxable_paise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </ReportFrame>
  );
}
