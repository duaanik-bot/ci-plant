// Exceptions: the Reports page's tax-audit exception reports (design §8.6; MASTER §4 B38). Props: { book, from, to, change, onVoucher, drillTo, version }
//
// GET /general-accounting/reports/exceptions?book&from&to. One block a check (cash payments above the limit to a person in a day, cash
// received at or above the limit, loans taken or repaid in cash, payables to micro and small enterprises unpaid too long), each run only
// on an active rule of the book: "Rule not active" when there is none, with the way to it (Compliance › Rules). A check that ran says the
// rule it used (version, section, source, confidence) and what it found; a finding opens its voucher.
import useReport from '../useReport.js';
import { PeriodFields } from '../ReportParts.jsx';
import ReportFrame from './ReportFrame.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaCheckStatus } from '../../../lib/general-accounting/reports-ext.js';
import { gaLedgerPath, gaPeriodText, gaRangeProblem } from '../../../lib/general-accounting/reports.js';

const TONE = { clear: 'bg-emerald-50 text-emerald-800 border-emerald-200', exceptions: 'bg-red-50 text-red-800 border-red-200',
  rule_not_active: 'bg-slate-50 text-slate-600 border-slate-200', needs_data: 'bg-amber-50 text-amber-900 border-amber-200' };

export default function Exceptions({ book, from, to, change, onVoucher, drillTo, version }) {
  const problem = gaRangeProblem(from, to);
  const url = problem ? null : `/general-accounting/reports/exceptions?${new URLSearchParams({ book: String(book.id), from, to })}`;
  const { data, failed, reload } = useReport(url, version);
  return (
    <ReportFrame book={book} tab="exceptions" title="Tax-audit exceptions" periodText={problem ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={p => change(p)} exportParams={{ from, to }} drillTo={drillTo} loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}
      toolbar={<PeriodFields from={from} to={to} onChange={p => change(p)} />}>
      {data && (
        <div className="space-y-3">
          {data.checks.map(c => (
            <section key={c.rule_key} className="ci-data-panel p-0">
              <header className="flex flex-wrap items-center gap-2 border-b border-[#1D1D1F]/[0.06] px-4 py-3">
                <h3 className="text-sm font-bold text-[#1D1D1F]">{c.title}</h3>
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${TONE[c.status] ?? ''}`}>{gaCheckStatus(c.status)}{c.count ? ` · ${c.count}` : ''}</span>
                {c.rule && (
                  <span className="ml-auto text-[11px] text-[#6E6E73]">
                    {c.rule.rule_key} v{c.rule.version}{c.rule.section ? ` · s.${c.rule.section}` : ''} · {c.rule.confidence === 'verified' ? 'Verified — official source' : 'Needs professional confirmation'}
                    {c.rule.source_url && <> · <a href={c.rule.source_url} target="_blank" rel="noreferrer" className="text-brand-600 hover:underline">source</a></>}
                  </span>
                )}
              </header>
              {c.message && (
                <p className="px-4 py-3 text-sm text-[#515154]">
                  {c.message}{' '}
                  {c.status === 'rule_not_active' && <button type="button" onClick={() => drillTo('/general-accounting/compliance', 'Exceptions')} className="font-semibold text-brand-600 hover:underline">Open Compliance</button>}
                </p>
              )}
              {c.items.length > 0 && (
                <table className="w-full border-collapse text-sm tabular-nums">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                      <th className="px-4 py-1.5">Date</th><th className="px-4 py-1.5">Party</th><th className="px-4 py-1.5">Vouchers</th>
                      <th className="px-4 py-1.5 text-right">Amount</th><th className="px-4 py-1.5 text-right">Limit</th><th className="px-4 py-1.5">Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.items.map((i, n) => (
                      <tr key={n} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter' && i.voucher_id) { e.preventDefault(); onVoucher(i.voucher_id); } }}
                        className="border-t border-[#1D1D1F]/[0.04] outline-none focus:bg-[#0A84FF]/[0.06]">
                        <td className="whitespace-nowrap px-4 py-1.5">{gaDateText(i.date)}</td>
                        <td className="px-4 py-1.5"><button type="button" className="hover:text-brand-600 hover:underline" onClick={() => drillTo(gaLedgerPath(i.ledger_id, from, to), 'Exceptions')}>{i.party}</button></td>
                        <td className="px-4 py-1.5">{i.voucher_id ? <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => onVoucher(i.voucher_id)}>{i.number}</button> : (i.reference ?? '')}</td>
                        <td className="whitespace-nowrap px-4 py-1.5 text-right font-semibold">{gaFormatINR(i.amount_paise)}</td>
                        <td className="whitespace-nowrap px-4 py-1.5 text-right text-[#6E6E73]">{i.limit_paise != null ? gaFormatINR(i.limit_paise) : ''}</td>
                        <td className="px-4 py-1.5 text-xs text-[#6E6E73]">{i.detail ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          ))}
          {data.unchecked_rules.length > 0 && (
            <p className="text-xs text-[#6E6E73]">Active tax-audit rules with no automatic check yet: {data.unchecked_rules.map(r => r.rule_key).join(', ')}.</p>
          )}
        </div>
      )}
    </ReportFrame>
  );
}
