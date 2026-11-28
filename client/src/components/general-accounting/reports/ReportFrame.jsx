// ReportFrame: the one frame every report of the Reports, overview and exports slice (S6) sits in (MASTER §3, §8). Above the report:
// its title and period, its options (the report's own toolbar), its saved views, and its export. Below it: the keys it takes, shown and
// clickable. On paper: the book's letterhead on top and nothing of the screen's controls.
//
// The keys it binds for every report (scope 'Reports', the shell's binding table, keys.js): F2 the period, Alt+F1 (and Alt+F5) detailed
// or condensed, Ctrl+R hide the line that has the focus, Ctrl+U bring back the last hidden, Alt+U all of them, Ctrl+E the Excel export,
// Ctrl+P print, Ctrl+O the related reports. A report adds its own (`keys`): Ctrl+F filter, Ctrl+H another layout, Alt+C / Alt+D / Alt+N
// its columns. None acts while a dialog or drawer is open over the report.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BookmarkPlus, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import Letterhead from './Letterhead.jsx';
import { ExportActions, PeriodDialog, RelatedDrawer, Skeleton, gaScreenFree, gaShownKeys, useReportExport } from './reportKit.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaHide, gaRelatedOf, gaRestoreLast } from '../../../lib/general-accounting/reports-ext.js';

// What a statement remembers while it is open: detailed or condensed, the lines hidden, the rows folded, the rows selected, the row
// with the focus. `apply` takes a saved view's settings back.
export function useStatementState() {
  const [detailed, setDetailed] = useState(true);
  const [hidden, setHidden] = useState([]);
  const [folded, setFolded] = useState(() => new Set());
  const [selected, setSelected] = useState(() => new Set());
  const [focused, setFocused] = useState(null);
  const flip = setter => key => setter(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return {
    detailed, toggleDetailed: () => setDetailed(d => !d),
    hidden, hide: key => setHidden(h => gaHide(h, key)), restoreLast: () => setHidden(gaRestoreLast), restoreAll: () => setHidden([]),
    folded, toggleFold: flip(setFolded),
    selected, toggleSelect: flip(setSelected),
    focused, setFocused,
    snapshot: () => ({ detailed, hidden }),
    apply: params => {
      if (typeof params?.detailed === 'boolean') setDetailed(params.detailed);
      if (Array.isArray(params?.hidden)) setHidden(params.hidden.filter(k => typeof k === 'string'));
    },
  };
}

// A login's saved views of this report: pick one to apply it, save the report as it stands under a name, delete one.
function SavedViews({ book, report, current, onApply }) {
  const [views, setViews] = useState([]);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api.get(`/general-accounting/saved-views?book=${book.id}&report=${report}`).then(a => setViews(a.views)).catch(() => {});
  useEffect(() => { load(); }, [book.id, report]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await api.post('/general-accounting/saved-views', { book_id: book.id, report, name: name.trim(), params: current() });
      setNaming(false);
      setName('');
      await load();
    } catch { /* api.js has said why */ } finally { setBusy(false); }
  };
  const remove = async id => { try { await api.del(`/general-accounting/saved-views/${id}`); await load(); } catch { /* said */ } };
  return (
    <div className="no-print flex items-center gap-1.5">
      {views.length > 0 && (
        <Select aria-label="Saved views" value="" onChange={e => { const v = views.find(x => String(x.id) === e.target.value); if (v) onApply(v.params); }} className="h-9 w-40 text-xs">
          <option value="">Saved views…</option>
          {views.map(v => <option key={v.id} value={v.id}>{v.name}{v.is_default ? ' (default)' : ''}</option>)}
        </Select>
      )}
      <Button size="sm" variant="secondary" onClick={() => setNaming(true)} title="Save this report as a view"><BookmarkPlus size={14} /> Save view</Button>
      <Modal open={naming} onClose={() => setNaming(false)} title="Save this view"
        footer={<><Button variant="secondary" onClick={() => setNaming(false)}>Cancel</Button><Button onClick={save} disabled={!name.trim() || busy}>Save</Button></>}>
        <form onSubmit={e => { e.preventDefault(); save(); }} className="space-y-3">
          <Field label="Name"><Input autoFocus value={name} maxLength={80} onChange={e => setName(e.target.value)} placeholder="Quarter, condensed" /></Field>
          <p className="text-xs text-[#6E6E73]">Keeps the period, the options, the lines hidden and detailed or condensed. Only you see your views.</p>
          {views.length > 0 && (
            <ul className="divide-y divide-[#1D1D1F]/[0.06] rounded-xl border border-[#1D1D1F]/[0.06]">
              {views.map(v => (
                <li key={v.id} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span>{v.name}</span>
                  <button type="button" onClick={() => remove(v.id)} className="rounded p-1 text-[#86868B] hover:text-red-600" aria-label={`Delete ${v.name}`}><Trash2 size={14} /></button>
                </li>
              ))}
            </ul>
          )}
        </form>
      </Modal>
    </div>
  );
}

export default function ReportFrame({
  book, tab, title, periodText, from, to, asAt = false, onPeriod, exportReport = tab, exportParams = {}, state, keys = [], toolbar,
  notes = [], banner, loading, failed, onRetry, children, onApplyView, drillTo,
}) {
  const navigate = useNavigate();
  const [periodOpen, setPeriodOpen] = useState(false);
  const [relatedOpen, setRelatedOpen] = useState(false);
  const exporter = useReportExport({ book, report: exportReport, params: exportParams, title });
  const related = useMemo(() => gaRelatedOf(tab), [tab]);

  const openRelated = item => {
    setRelatedOpen(false);
    const carry = new URLSearchParams();
    if (from) carry.set('from', from);
    if (to) carry.set('to', to);
    const path = item.tab ? `/general-accounting/reports/${item.tab}?${carry}` : `/general-accounting/${item.to}`;
    if (drillTo) drillTo(path, title); else navigate(path);
  };

  const all = [
    { key: 'F2', label: asAt ? 'As at' : 'Period', run: () => setPeriodOpen(true), when: () => Boolean(onPeriod) },
    ...(state ? [{ key: 'Alt+F1', label: state.detailed ? 'Condensed' : 'Detailed', run: state.toggleDetailed }] : []),
    ...keys,
    ...(state ? [
      { key: 'Ctrl+R', label: 'Hide line', run: () => state.focused && state.hide(state.focused.key), when: () => Boolean(state.focused) },
      { key: 'Ctrl+U', label: 'Restore line', run: state.restoreLast, when: () => state.hidden.length > 0 },
      { key: 'Alt+U', label: 'Restore all', run: state.restoreAll, when: () => state.hidden.length > 1 },
    ] : []),
    { key: 'Ctrl+E', label: 'Excel', run: () => exporter.run('xlsx'), when: () => exporter.may },
    { key: 'Ctrl+P', label: 'Print', run: () => exporter.run('print'), when: () => exporter.may },
    { key: 'Ctrl+O', label: 'Related', run: () => setRelatedOpen(true), when: () => related.length > 0 },
  ];
  const bound = [
    ...all,
    // Alt+F5 is TallyPrime's second key for detailed and condensed: bound, not shown twice.
    ...(state ? [{ key: 'Alt+F5', label: 'Detailed or condensed', run: state.toggleDetailed }] : []),
  ];
  useGaHotkeys(bound.map(k => ({ ...k, when: () => gaScreenFree() && (typeof k.when !== 'function' || k.when()) })), { scope: 'Reports' });

  return (
    <div>
      <Letterhead book={book} title={title} subtitle={periodText} />
      <div className="no-print mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-extrabold tracking-[-0.02em] text-[#1D1D1F]">{title}</h2>
          {periodText && <p className="text-sm text-[#6E6E73]">{periodText}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {state && onApplyView && <SavedViews book={book} report={tab} current={() => ({ query: exportParams, ...state.snapshot() })} onApply={params => { onApplyView(params?.query ?? {}); state.apply(params); }} />}
          <ExportActions exporter={exporter} />
        </div>
      </div>
      {toolbar && <div className="no-print mb-3 flex flex-wrap items-end gap-2">{toolbar}</div>}
      {banner}
      {state && state.hidden.length > 0 && (
        <p className="no-print mb-2 text-xs text-[#6E6E73]">
          {state.hidden.length} line{state.hidden.length === 1 ? '' : 's'} hidden ·{' '}
          <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={state.restoreAll}>show all (Alt+U)</button>
        </p>
      )}
      <LoadNotice failed={failed} shown={!loading} what={title.toLowerCase()} onRetry={onRetry} />
      {loading && !failed ? <Skeleton /> : children}
      {notes.length > 0 && (
        <ul className="mt-3 space-y-0.5 text-xs text-[#6E6E73]">
          {notes.map(n => <li key={n}>{n}</li>)}
        </ul>
      )}
      <KeyBar bindings={gaShownKeys(all)} />
      <PeriodDialog open={periodOpen} from={from} to={to} asAt={asAt} onAccept={p => onPeriod?.(p)} onClose={() => setPeriodOpen(false)} />
      <RelatedDrawer open={relatedOpen} title={title} items={related} onClose={() => setRelatedOpen(false)} onPick={openRelated} />
    </div>
  );
}
