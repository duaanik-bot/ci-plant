// The History tab of a record's drawer (RecordDrawer.jsx): the record's own audit rows, oldest first — who did what, when, from where
// and why, the approvals among them — each opened as a field-by-field comparison: the record before the change and after it, or
// beside any other version of it (the edit log with version comparison, master design row C4). The rows come without the records
// (a voucher's carries every line); a comparison is asked when it is opened, and the ledgers and departments it names come named.
import { useCallback, useEffect, useState } from 'react';
import { GitCompare } from 'lucide-react';
import { api } from '../../../api.js';
import { Button } from '../../ui.jsx';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { gaActionLabel, gaWhenText } from '../../../lib/general-accounting/setup.js';
import {
  GA_SOURCE_LABELS, gaChangeLabel, gaDiffValueText, gaHistoryAction,
} from '../../../lib/general-accounting/collab.js';

const CORE_ENTITIES = ['voucher', 'ledger', 'group', 'period', 'rule', 'access', 'import', 'year', 'book'];
const actionText = (entity, action) => (CORE_ENTITIES.includes(entity) ? gaActionLabel(entity, action) : gaHistoryAction(entity, action));
const TONE = {
  added: 'bg-emerald-50/70', removed: 'bg-red-50/70', changed: 'bg-amber-50/60',
};

function Comparison({ record, row, rows }) {
  const [against, setAgainst] = useState('');
  const [answer, setAnswer] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setAnswer(null);
    setFailed(false);
    api.get(`/general-accounting/records/${record.entity}/${record.id}/history/${row.id}${against ? `?against=${against}` : ''}`)
      .then(out => { if (live) setAnswer(out); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [record.entity, record.id, row.id, against]);
  const versions = rows.filter(r => r.id !== row.id && r.has_after);
  return (
    <div className="mt-2 rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/80 p-2.5">
      <label className="flex flex-wrap items-center gap-2 px-1 text-xs text-[#6E6E73]">
        Compare with
        <select value={against} onChange={e => setAgainst(e.target.value)}
          className="h-8 rounded-lg border border-[#1D1D1F]/[0.10] bg-white px-2 text-xs font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF]">
          <option value="">the record before this change</option>
          {versions.map(v => <option key={v.id} value={v.id}>the version after "{actionText(record.entity, v.action)}", {gaWhenText(v.at)}</option>)}
        </select>
      </label>
      {failed && <p className="px-1 py-3 text-sm text-red-600">Couldn't load this comparison.</p>}
      {!failed && !answer && <p className="px-1 py-3 text-sm text-[#86868B]">Comparing…</p>}
      {answer && answer.changes.length === 0 && (
        <p className="px-1 py-3 text-sm text-[#6E6E73]">{row.has_before || row.has_after || against ? 'Nothing in the record differs.' : 'This step kept no copy of the record: it is a decision, recorded with who and when.'}</p>
      )}
      {answer && answer.changes.length > 0 && (
        <>
          {answer.against && (
            <p className="px-1 pt-2 text-[11px] text-[#86868B]">
              Left: after "{actionText(record.entity, answer.against.action)}" ({gaWhenText(answer.against.at)}) · Right: after "{actionText(record.entity, answer.row.action)}" ({gaWhenText(answer.row.at)})
            </p>
          )}
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#1D1D1F]/[0.08] text-[10px] uppercase tracking-wide text-[#86868B]">
                  <th className="px-2 py-1.5 font-bold">Field</th><th className="px-2 py-1.5 font-bold">{answer.against ? 'Then' : 'Before'}</th>
                  <th className="px-2 py-1.5 font-bold">{answer.against ? 'Later' : 'After'}</th>
                </tr>
              </thead>
              <tbody>
                {answer.changes.map(c => (
                  <tr key={c.path} className={`border-b border-[#1D1D1F]/[0.04] align-top ${TONE[c.kind] ?? ''}`}>
                    <td className="px-2 py-1.5 font-semibold text-[#1D1D1F]">{gaChangeLabel(c, answer.names)}</td>
                    <td className={`px-2 py-1.5 tabular-nums ${c.kind === 'removed' || c.kind === 'changed' ? 'text-[#6E6E73]' : 'text-[#C7C7CC]'} ${c.kind === 'removed' ? 'line-through' : ''}`}>
                      {gaDiffValueText(c.before, c.value_type, answer.names)}
                    </td>
                    <td className="px-2 py-1.5 tabular-nums text-[#1D1D1F]">{gaDiffValueText(c.after, c.value_type, answer.names)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {answer.truncated && <p className="px-1 pt-2 text-[11px] text-[#86868B]">Showing the first {answer.changes.length} of {answer.total} changes.</p>}
        </>
      )}
    </div>
  );
}

export default function HistoryTab({ record, active }) {
  const [rows, setRows] = useState(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(null);
  const load = useCallback(() => api.get(`/general-accounting/records/${record.entity}/${record.id}/history`)
    .then(out => { setRows(out.rows); setFailed(false); }, () => setFailed(true)), [record.entity, record.id]);
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, ['ga_audit_log'], { enabled: active });

  if (failed && !rows) {
    return (
      <div className="flex flex-col items-center gap-3 py-8 text-sm">
        <p className="text-red-600">Couldn't load the history.</p>
        <Button size="sm" variant="secondary" onClick={load}>Retry</Button>
      </div>
    );
  }
  if (!rows) return <p className="py-8 text-center text-sm text-[#86868B]">Loading the history…</p>;
  if (!rows.length) return <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-3 text-sm text-[#6E6E73]">Nothing has been recorded about this record yet.</p>;
  return (
    <ol className="space-y-2 border-l-2 border-[#1D1D1F]/10 pl-4">
      {rows.map(r => (
        <li key={r.id} className="relative">
          <span aria-hidden className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-[#0064D2]/60" />
          <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="font-semibold text-[#1D1D1F]">{actionText(record.entity, r.action)}</span>
            <span className="text-xs text-[#6E6E73]">{r.user_name} · {gaWhenText(r.at)}</span>
            {r.source && r.source !== 'ui' && (
              <span className="rounded-full bg-[#1D1D1F]/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#6E6E73]">{GA_SOURCE_LABELS[r.source] ?? r.source}</span>
            )}
            {(r.has_before || r.has_after) && (
              <button type="button" onClick={() => setOpen(o => (o === r.id ? null : r.id))}
                className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-[#0064D2] hover:underline">
                <GitCompare size={12} aria-hidden /> {open === r.id ? 'Close' : 'Compare'}
              </button>
            )}
          </div>
          {r.reason && <p className="whitespace-pre-wrap text-xs text-[#6E6E73]">{r.reason}</p>}
          {open === r.id && <Comparison record={record} row={r} rows={rows} />}
        </li>
      ))}
    </ol>
  );
}
