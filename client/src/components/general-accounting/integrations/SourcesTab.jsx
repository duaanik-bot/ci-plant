// Integrations › Sources (design 2026-11-20 §8.4): every ERP source, the module it lives in, what it posts as, whose book it goes to,
// its rule, its last run, and what it has in the books. A row opens its rule; an exception count opens the Exceptions tab for it. Below,
// the ERP's documents that never post (master §1: they stay in their modules), each a link to its screen.
import { DataTable } from '../../ui.jsx';
import { DocLink, Chip, LoadFailed, Panel, useInt, useIntData } from './parts.jsx';
import { GA_INT_OUTCOME, gaIntCountsText, gaIntRuleSummary } from '../../../lib/general-accounting/integrations.js';

const TYPE_WORD = { sales: 'Sales', receipt: 'Receipt', purchase: 'Purchase', payment: 'Payment', journal: 'Journal' };
const when = at => (at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

export default function SourcesTab() {
  const { book, version, goTab } = useInt();
  const { data, failed, reload } = useIntData(`/general-accounting/integrations/sources?book=${book.id}`, version);
  if (failed && !data) return <LoadFailed what="the sources" onRetry={reload} />;
  const sources = (data?.sources ?? []).map((src, i) => ({ ...src, order: i }));   // the catalogue's own order
  const columns = [
    { key: 'module', label: 'Module', width: 'w-[120px]', sortValue: s => s.order, render: s => <span className="text-xs font-semibold text-[#6E6E73]">{s.module}</span> },
    { key: 'label', label: 'Source', render: s => (
      <div className="min-w-0">
        <div className="font-semibold text-[#1D1D1F]">{s.label}</div>
        <div className="line-clamp-2 text-xs text-[#86868B]">{s.about}</div>
      </div>
    ), searchValue: s => `${s.label} ${s.about}` },
    { key: 'voucher_type', label: 'Posts as', width: 'min-w-[7.5rem]', render: s => (
      <div className="text-xs">
        <div className="font-semibold text-[#1D1D1F]">{s.identity === 'key' ? `${TYPE_WORD[s.voucher_type]}, daily` : TYPE_WORD[s.voucher_type] ?? s.voucher_type}</div>
        <div className={s.elsewhere ? 'text-amber-700' : 'text-[#86868B]'}>{s.entity ? "in its entity's book" : s.elsewhere ? `posted by ${s.elsewhere}` : 'one book only'}</div>
      </div>
    ) },
    { key: 'rule', label: 'Rule', sortValue: s => (s.rule?.enabled ? 2 : s.rule ? 1 : 0), render: s => (
      <div className="flex flex-col gap-0.5">
        <span className={`whitespace-nowrap text-xs font-semibold ${s.rule?.enabled ? 'text-emerald-700' : 'text-[#6E6E73]'}`}>{gaIntRuleSummary(s.rule)}</span>
        {(s.rule?.needs_confirmation ?? s.needs_confirmation) && <span className="text-[11px] text-amber-700">Valuation: confirm with the CA</span>}
      </div>
    ) },
    { key: 'last_run', label: 'Last run', width: 'min-w-[9rem]', sortValue: s => (s.last_run ? Date.parse(s.last_run.started_at) : 0), render: s => (s.last_run ? (
      <div className="text-xs" title={s.last_run.kind === 'preview' ? 'A preview: nothing was written' : gaIntCountsText(s.last_run.counts, GA_INT_OUTCOME)}>
        <div className="whitespace-nowrap font-semibold">{when(s.last_run.started_at)}</div>
        <div className="line-clamp-1 text-[#86868B]">{s.last_run.kind === 'preview' ? 'preview' : gaIntCountsText(s.last_run.counts, GA_INT_OUTCOME)}</div>
      </div>
    ) : <span className="text-xs text-[#86868B]">Never</span>) },
    { key: 'posted', label: 'In the books', align: 'right', sortValue: s => s.counts.posted, render: s => <span className="tabular-nums">{s.counts.posted}</span> },
    { key: 'waiting', label: 'Waiting', align: 'right', sortValue: s => s.counts.waiting + s.counts.pending,
      render: s => <span className="tabular-nums">{s.counts.waiting + s.counts.pending || '—'}</span> },
    { key: 'exceptions', label: 'Exceptions', align: 'right', sortValue: s => s.counts.exceptions, render: s => (s.counts.exceptions ? (
      <button type="button" onClick={e => { e.stopPropagation(); goTab('exceptions', { source: s.type }); }}
        className="font-bold tabular-nums text-red-700 hover:underline">{s.counts.exceptions}</button>
    ) : <span className="text-[#86868B]">—</span>) },
  ];
  return (
    <div className="space-y-4">
      <DataTable columns={columns} rows={sources} getRowId={s => s.type} serialNumber={false} defaultSort={{ key: 'module', dir: 'asc' }}
        onRowClick={s => goTab('rules', { source: s.type })} empty={data ? 'No sources.' : 'Loading the sources…'}
        exportName={`Integrations sources ${book.code}`} exportSubtitle={`${book.name} · ERP sources and their rules`} />
      <Panel title="Kept in their ERP modules — never posted here">
        <p className="mb-2 text-sm text-slate-600">
          These move no money until an invoice, a bill, a GRN, a payment or a payroll run does, so General Accounting does not copy them. Open them where they live.
        </p>
        <ul className="grid gap-1.5 sm:grid-cols-2">
          {(data?.erp_only ?? []).map(d => (
            <li key={d.label} className="flex items-start gap-2 text-sm">
              <Chip map={{}} k={d.module} title={d.module} />
              <span className="min-w-0"><DocLink url={d.url}>{d.label}</DocLink><span className="block text-xs text-[#86868B]">{d.why}</span></span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
