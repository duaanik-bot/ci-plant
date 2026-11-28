// The kit every report of the Reports, overview and exports slice (S6) is drawn with (MASTER §3, §8): which keys a report's bar shows,
// the related reports' drawer, the drill path and its way back, the skeleton a report shows while it loads, the period dialog (F2), and
// the export of a report (CSV, Excel, print) — every export recorded by the server (action 'export'). The key bar and the drawer
// themselves are the shell's shared ones (components/general-accounting/shell/KeyBar.jsx and Drawer.jsx).
//
// Client code: no Object.hasOwn, no .at(), storage only through lib/safeStorage.js (none is used here).
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronRight, Download, FileSpreadsheet, FileText, Printer } from 'lucide-react';
import { api, auth } from '../../../api.js';
import { Button, Field, Input, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import { gaPeriodChoices } from '../../../lib/general-accounting/reports-ext.js';
import Drawer from '../shell/Drawer.jsx';

// ── The keys on screen ───────────────────────────────────────────────────────────────────────────────────────────
// A report's bar (the shell's KeyBar) shows each key with what it does, and a click does it too (MASTER §8.5). `keys` is the list the
// report binds, [{ key, label, run, when }]; one whose `when` says no is left off the bar rather than greyed, so a report's bar never
// offers what it cannot do now (no Period on a report that has none).
export const gaShownKeys = keys => (keys || []).filter(Boolean)
  .map(k => ({ ...k, show: k.show !== false && (typeof k.when !== 'function' || Boolean(k.when())) }));

// ── The drill path ───────────────────────────────────────────────────────────────────────────────────────────────
// A drill-down is a new place to go Back from (the browser's history), and the path it took rides in the history entry's state, so the
// breadcrumb can name it and Esc can walk back up it (MASTER §8.8). A link pasted from elsewhere has no path: the breadcrumb then shows
// only where it is.
export function useDrillTrail(currentLabel) {
  const location = useLocation();
  const navigate = useNavigate();
  const trail = useMemo(() => (Array.isArray(location.state?.trail) ? location.state.trail : []), [location.state]);
  const here = `${location.pathname}${location.search}`;
  // Go to a path a step down, carrying the path so far and this place in it.
  const drillTo = (path, label = currentLabel) => navigate(path, { state: { trail: [...trail, { label, path: here }] } });
  // One step back up: the browser's Back, which returns to the place the trail names, with its own trail.
  const back = () => { if (trail.length) navigate(-1); };
  return { trail, drillTo, back };
}

export function Breadcrumb({ trail, current, onBack }) {
  if (!trail.length) return null;
  return (
    <nav aria-label="Drill path" className="no-print mb-2 flex flex-wrap items-center gap-1 text-xs text-[#6E6E73]">
      {trail.map((step, i) => (
        <span key={`${step.path}-${i}`} className="flex items-center gap-1">
          <button type="button" onClick={() => window.history.go(i - trail.length)} className="rounded px-1 font-medium text-brand-600 hover:underline">{step.label}</button>
          <ChevronRight size={12} className="text-[#B8B8BD]" />
        </span>
      ))}
      <span className="px-1 font-semibold text-[#1D1D1F]">{current}</span>
      <button type="button" onClick={onBack} className="ml-2 rounded-md border border-[#1D1D1F]/[0.08] px-1.5 py-0.5 text-[10.5px] text-[#6E6E73] hover:bg-white">Esc · back</button>
    </nav>
  );
}

// ── Loading ──────────────────────────────────────────────────────────────────────────────────────────────────────
// What a report draws before its first answer: the shape of a table, quietly, never figures (MASTER §8.9: skeletons, not spinners).
export function Skeleton({ rows = 8 }) {
  return (
    <div className="ci-data-panel animate-pulse p-4" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 border-b border-[#1D1D1F]/[0.04] py-2.5 last:border-0">
          <div className="h-3 rounded bg-[#1D1D1F]/[0.07]" style={{ width: `${30 + ((i * 17) % 35)}%`, marginLeft: `${(i % 3) * 1.25}rem` }} />
          <div className="ml-auto h-3 w-24 rounded bg-[#1D1D1F]/[0.06]" />
        </div>
      ))}
    </div>
  );
}

// ── The period (F2) ──────────────────────────────────────────────────────────────────────────────────────────────
// The report's own period, as Tally's F2 changes it: two days, or one of the quick periods around the end. Enter or Ctrl+A accepts; Esc
// closes and changes nothing. `asAt` asks one day only (a balance sheet).
export function PeriodDialog({ open, from, to, asAt = false, onAccept, onClose }) {
  const [a, setA] = useState(from);
  const [b, setB] = useState(to);
  useEffect(() => { if (open) { setA(from); setB(to); } }, [open, from, to]);
  const problem = asAt ? (gaIsValidDate(b) ? '' : 'Enter a real day.')
    : (!gaIsValidDate(a) || !gaIsValidDate(b) ? 'Enter two real days.' : a > b ? 'The start date comes after the end date.' : '');
  const accept = () => { if (!problem) { onAccept(asAt ? { to: b } : { from: a, to: b }); onClose(); } };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: accept, inInputs: true }], { scope: 'Report period', enabled: open });
  if (!open) return null;
  return (
    <Modal open onClose={onClose} title={asAt ? 'As at · F2' : 'Period · F2'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={accept} disabled={Boolean(problem)}>Accept</Button></>}>
      <form onSubmit={e => { e.preventDefault(); accept(); }} className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {!asAt && <Field label="From" className="w-44"><Input type="date" value={a} autoFocus onChange={e => setA(e.target.value)} /></Field>}
          <Field label={asAt ? 'As at' : 'To'} className="w-44"><Input type="date" value={b} autoFocus={asAt} onChange={e => setB(e.target.value)} /></Field>
        </div>
        {!asAt && (
          <div className="flex flex-wrap gap-1.5">
            {gaPeriodChoices(gaIsValidDate(b) ? b : to).map(c => (
              <button key={c.key} type="button" onClick={() => { setA(c.from); setB(c.to); }}
                className={`rounded-full border px-2.5 py-1 text-xs font-semibold transition ${a === c.from && b === c.to ? 'border-[#0A84FF]/40 bg-[#E1EFFF] text-[#0064D2]' : 'border-[#1D1D1F]/[0.08] text-[#515154] hover:bg-white'}`}>
                {c.label}
              </button>
            ))}
          </div>
        )}
        {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
        <button type="submit" className="hidden">Accept</button>
      </form>
    </Modal>
  );
}

// ── Export ───────────────────────────────────────────────────────────────────────────────────────────────────────

// A file the server builds and records (POST, the file in the answer), saved under the name the server gives it.
export async function gaDownload(path, body) {
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const answer = await res.json().catch(() => ({}));
    const err = new Error(answer.error || `The export could not be made (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] || 'export';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return name;
}

// A report's export: CSV or Excel from the server (the same figures the screen asked for, recorded as an export), or the browser's print
// of the screen's print view (the letterhead on top), recorded first. `params` is the report's query; a grant without export is offered
// nothing (the server refuses it regardless).
export function useReportExport({ book, report, params, title }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const may = book?.can_export === true && Boolean(report);
  const run = async format => {
    if (!may || busy) return;
    setBusy(format);
    try {
      if (format === 'print') {
        await api.post('/general-accounting/exports/audit', { book_id: book.id, report, format: 'print', params });
        const previous = document.title;
        document.title = `${book.code} ${title}`;
        window.print();
        document.title = previous;
      } else {
        const name = await gaDownload('/general-accounting/exports/report', { book_id: book.id, report, format, params });
        toast?.success(`${name} downloaded`);
      }
    } catch (e) {
      if (!e?.data) toast?.error(e?.message || 'The export could not be made.');
    } finally {
      setBusy(null);
    }
  };
  return { may, busy, run };
}

export function ExportActions({ exporter, className = '' }) {
  if (!exporter.may) return null;
  const item = (format, Icon, label, key) => (
    <Button key={format} size="sm" variant="secondary" disabled={Boolean(exporter.busy)} onClick={() => exporter.run(format)} title={key}>
      <Icon size={14} /> {exporter.busy === format ? 'Working…' : label}
    </Button>
  );
  return (
    <div className={`no-print flex flex-wrap items-center gap-1.5 ${className}`}>
      {item('xlsx', FileSpreadsheet, 'Excel', 'Ctrl+E')}
      {item('csv', Download, 'CSV')}
      {item('print', Printer, 'Print', 'Ctrl+P')}
    </div>
  );
}

// ── Related (Ctrl+O) ─────────────────────────────────────────────────────────────────────────────────────────────
export function RelatedDrawer({ open, title, items, onClose, onPick }) {
  return (
    <Drawer open={open} title="Related" subtitle={`From ${title}`} onClose={onClose}>
      <ul className="space-y-1">
        {items.map(item => (
          <li key={item.tab || item.to}>
            <button type="button" onClick={() => onPick(item)}
              className="flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-sm font-medium text-[#1D1D1F] transition hover:bg-[#0A84FF]/[0.07]">
              <span className="flex items-center gap-2"><FileText size={14} className="text-[#86868B]" /> {item.label}</span>
              <ChevronRight size={14} className="text-[#B8B8BD]" />
            </button>
          </li>
        ))}
      </ul>
    </Drawer>
  );
}

// Whether a report's screen-level key may act now: not while a dialog or drawer is open over it (its own keys come first).
export const gaScreenFree = () => !gaOverlayOpen();
