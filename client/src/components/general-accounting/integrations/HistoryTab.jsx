// Integrations › History (design 2026-11-20 §8.4): every run and preview, newest first — who, when, which source and rule version, the
// mode, the period and what it did — and a run opened in a drawer, document by document, each with the entry it made.
import { useState } from 'react';
import { DataTable } from '../../ui.jsx';
import Drawer from '../shell/Drawer.jsx';
import { GA_INT_OUTCOME, GA_INT_STATE, gaIntCountsText, gaIntModeOf } from '../../../lib/general-accounting/integrations.js';
import { Chip, DocLink, LoadFailed, Money, useInt, useIntData, VoucherLink } from './parts.jsx';

const when = at => (at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

export default function HistoryTab() {
  const { book, version, source } = useInt();
  const { data, failed, reload } = useIntData(`/general-accounting/integrations/runs?book=${book.id}${source ? `&source_type=${source}` : ''}`, version);
  const { data: catalogue } = useIntData(`/general-accounting/integrations/sources?book=${book.id}`, version);
  const [open, setOpen] = useState(null);
  const label = type => catalogue?.sources?.find(s => s.type === type)?.label ?? type;
  const columns = [
    { key: 'started_at', label: 'When', sortValue: r => Date.parse(r.started_at), render: r => <span className="tabular-nums">{when(r.started_at)}</span> },
    { key: 'kind', label: 'Kind', render: r => (r.kind === 'preview' ? 'Preview' : 'Run') },
    { key: 'source_type', label: 'Source', render: r => label(r.source_type), searchValue: r => label(r.source_type) },
    { key: 'started_by', label: 'By' },
    { key: 'period', label: 'Period', sortable: false, render: r => (r.date_from ? <span className="tabular-nums text-xs">{r.date_from} to {r.date_to}</span> : <span className="text-xs">Picked documents</span>) },
    { key: 'mode', label: 'Rule', sortable: false, render: r => (r.rule_version ? `v${r.rule_version} · ${gaIntModeOf(r.mode).label}` : 'Not saved') },
    { key: 'counts', label: 'What it did', sortable: false, render: r => (
      <span className="text-xs">{r.kind === 'preview' ? `Looked only: ${gaIntCountsText(r.counts, GA_INT_STATE)}` : gaIntCountsText(r.counts, GA_INT_OUTCOME)}</span>
    ) },
    { key: 'status', label: 'Status', render: r => (r.status === 'done' ? 'Done' : r.status === 'running' ? 'Running or stopped' : <span className="text-red-700">Failed{r.message ? `: ${r.message}` : ''}</span>) },
  ];
  return (
    <div>
      {failed && !data && <LoadFailed what="the runs" onRetry={reload} />}
      <DataTable columns={columns} rows={data?.runs ?? []} getRowId={r => r.id} serialNumber={false} defaultSort={{ key: 'started_at', dir: 'desc' }} searchable
        onRowClick={r => setOpen(r.kind === 'run' ? r.id : null)} empty={data ? 'Nothing has run yet.' : 'Loading…'}
        exportName={`Integrations runs ${book.code}`} exportSubtitle={`${book.name} · runs and previews`} />
      <RunDrawer id={open} onClose={() => setOpen(null)} label={label} />
    </div>
  );
}

function RunDrawer({ id, onClose, label }) {
  const { version } = useInt();
  const { data } = useIntData(id ? `/general-accounting/integrations/runs/${id}` : null, version);
  const run = data?.run;
  return (
    <Drawer open={id != null} onClose={onClose} width="xl" title={run ? `Run #${run.id} · ${label(run.source_type)}` : 'Run'}
      subtitle={run ? `${run.started_by} · ${when(run.started_at)} · ${gaIntCountsText(run.counts, GA_INT_OUTCOME)}` : null}>
      {!data ? <p className="text-sm text-slate-500">Loading…</p> : data.items.length === 0 ? (
        <p className="text-sm text-slate-500">Every document it looked at was already as the books have it: nothing was written.</p>
      ) : (
        <table className="w-full text-sm">
          <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Document</th><th>Done</th><th className="pr-4 text-right">Amount</th><th>Entry</th></tr></thead>
          <tbody>
            {data.items.map(i => (
              <tr key={i.id} className="border-t border-[#1D1D1F]/[0.06] align-top">
                <td className="py-1.5"><DocLink url={i.doc_url}>{i.doc_ref ?? i.source_id}</DocLink>{i.message && <div className="text-[11px] text-[#6E6E73]">{i.message}</div>}</td>
                <td><Chip map={GA_INT_OUTCOME} k={i.outcome} /></td>
                <td className="pr-4 text-right"><Money paise={i.amount_paise} /></td>
                <td><VoucherLink voucher={i.voucher} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Drawer>
  );
}
