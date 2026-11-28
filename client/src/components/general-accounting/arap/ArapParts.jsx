// The small pieces every Receivables and payables screen shares (design 2026-11-20 §8.2; master design §8, Anik's direction):
//
//   ArapLinks / useArapLinks   who opens what: a party's drawer, an entry's drawer, a form. Every party name, entry number and
//                              bill on these screens is a link, through this one context.
//   PartyLink, EntryLink       the links themselves (a button that reads as a link, keyboard-reachable)
//   (the drawers, the key bar and the action rail are the shell's shared ones: components/general-accounting/shell/Drawer.jsx,
//    KeyBar.jsx and ActionRail.jsx; a dialog of ui.jsx closes on its own Esc, since the shell's keys stand back while it is open)
//   Money, DayText, ToneChip   an amount (tabular, Dr/Cr), a day (with its weekday), a status chip in the app's tones
//   useArapContext             the facts a form is built from (GET /general-accounting/arap/context)
//   useArapAsOn                the "as on" day a report opens on
//   useArapReport              one report read, as useReport does, refreshed when the bills, allocations or forms change too
//
// No Object.hasOwn and no .at() (ga-wiring.test.js holds all General Accounting client code to both).
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { GA_EXT_TABLES, GA_TABLES } from '../../../lib/general-accounting/tables.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaArapTaxLists, gaArapWeekday } from '../../../lib/general-accounting/arap.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';

// ── Links ───────────────────────────────────────────────────────────────────────────────────

const LinksCtx = createContext({ openParty: () => {}, openEntry: () => {}, openForm: () => {} });
export const ArapLinks = LinksCtx.Provider;
export const useArapLinks = () => useContext(LinksCtx);

const linkCls = 'max-w-full truncate rounded text-left font-semibold text-[#0064D2] underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0A84FF]/40';

export function PartyLink({ id, name, className = '' }) {
  const { openParty } = useArapLinks();
  if (id == null) return <span className={className}>{name || '—'}</span>;
  return (
    <button type="button" className={`${linkCls} ${className}`} title={`Open ${name}`}
      onClick={e => { e.stopPropagation(); openParty(id); }}>{name || '—'}</button>
  );
}

export function EntryLink({ id, number, children, className = '' }) {
  const { openEntry } = useArapLinks();
  if (id == null) return <span className={className}>{children ?? number ?? '—'}</span>;
  return (
    <button type="button" className={`${linkCls} whitespace-nowrap ${className}`} title="Open the entry"
      onClick={e => { e.stopPropagation(); openEntry(id); }}>{children ?? number ?? 'Draft'}</button>
  );
}

// ── Figures ─────────────────────────────────────────────────────────────────────────────────

export function Money({ paise, drcr = false, className = '', blankZero = false }) {
  if (blankZero && !paise) return <span className={className} />;
  return <span className={`whitespace-nowrap tabular-nums ${className}`}>{gaFormatINR(paise, { drcr })}</span>;
}

export function DayText({ day, weekday = false, className = '' }) {
  if (!day) return <span className={className}>—</span>;
  return (
    <span className={`whitespace-nowrap ${className}`}>
      {gaDateText(day)}{weekday && <span className="ml-1 text-slate-400">{gaArapWeekday(day).slice(0, 3)}</span>}
    </span>
  );
}

const TONES = {
  good: 'bg-emerald-50 text-emerald-700', info: 'bg-blue-50 text-blue-700', warn: 'bg-amber-50 text-amber-700',
  danger: 'bg-red-50 text-red-700', draft: 'bg-orange-50 text-orange-700', neutral: 'bg-slate-100 text-slate-600',
};
export function ToneChip({ tone = 'neutral', children }) {
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONES[tone] ?? TONES.neutral}`}>{children}</span>;
}

// A key as a button of the page shows it (the new-entry buttons of the page header).
export const Kbd = ({ children }) => (
  <kbd className="rounded-md border border-slate-200 bg-white px-1.5 py-px font-mono text-[10.5px] font-semibold text-slate-600 shadow-[0_1px_0_rgba(29,29,31,0.06)]">{children}</kbd>
);

// A section inside a drawer or a form: a small heading over its content.
export function ArapSection({ title, aside, children, className = '' }) {
  return (
    <section className={`mb-4 ${className}`}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{title}</h4>
        {aside}
      </div>
      {children}
    </section>
  );
}

// Warnings (amber, never a block) and problems (red, what stops the save), as the server said them.
export function ArapNotes({ warnings = [], problems = [] }) {
  if (!warnings.length && !problems.length) return null;
  return (
    <div className="space-y-1.5">
      {problems.map((p, i) => <p key={`p${i}`} className="rounded-xl bg-red-50 px-3 py-2 text-xs font-medium text-red-700">{p.message}</p>)}
      {warnings.map((w, i) => <p key={`w${i}`} className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">{w.message}</p>)}
    </div>
  );
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────

// The facts a form is built from, for a book on a day (and a party, and the entry a note is against). { ctx, failed, reload }.
// A change of party or day asks again; an answer for an older ask never lands over a newer one.
export function useArapContext(bookId, { date, party, against } = {}) {
  const [state, setState] = useState({ key: null, ctx: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  const key = `${bookId}|${date || ''}|${party || ''}|${against || ''}|${attempt}`;
  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({ book: String(bookId) });
    if (date) params.set('date', date);
    if (party) params.set('party', String(party));
    if (against) params.set('against', String(against));
    const timer = setTimeout(() => {
      api.get(`/general-accounting/arap/context?${params}`)
        .then(ctx => { if (live) setState({ key, ctx, failed: false }); })
        .catch(() => { if (live) setState(s => ({ ...s, key, failed: true })); });
    }, 120);
    return () => { live = false; clearTimeout(timer); };
  }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const reload = useCallback(() => setAttempt(n => n + 1), []);
  return { ctx: state.ctx, failed: state.failed, reload };
}

// What the forms' pickers offer from the Compliance slice's masters — the HSN/SAC codes with today's rate, the GST codes, the TDS
// codes (gaArapTaxLists) — read once when a form opens. A list that can't be read is empty: its field stays a plain input.
const NO_TAX_LISTS = Object.freeze({ hsn: [], gst: [], tds: [] });
export function useArapTaxLists(bookId) {
  const [lists, setLists] = useState(NO_TAX_LISTS);
  useEffect(() => {
    let live = true;
    const book = encodeURIComponent(String(bookId));
    Promise.allSettled([api.get(`/general-accounting/tax-codes?book=${book}`), api.get(`/general-accounting/hsn-codes?book=${book}`)])
      .then(([codes, hsn]) => {
        if (live) setLists(gaArapTaxLists(codes.status === 'fulfilled' ? codes.value : null, hsn.status === 'fulfilled' ? hsn.value : null));
      });
    return () => { live = false; };
  }, [bookId]);
  return lists;
}

// The day a report opens "as on": the General Accounting date (F2), or, when that comes before the book begins (nothing is there
// yet), the end of its financial year.
export function useArapAsOn(book) {
  const { date, to } = useGaPeriod();
  return book?.books_begin && date < book.books_begin ? to : date;
}

// The tables a receivables or payables screen listens to: the books' own, the bill-wise sub-ledger, the tax rows, and this slice's.
// (Integration adds the slice's own tables to GA_EXT_TABLES; until then they are named here.)
export const GA_ARAP_TABLES = Object.freeze([...new Set([...GA_TABLES, ...GA_EXT_TABLES.filter(t => ['ga_bills', 'ga_allocations', 'ga_voucher_taxes', 'ga_tax_rules'].includes(t)),
  'ga_arap_forms', 'ga_tds_certificates', 'ga_arap_settings', 'ga_arap_party_terms'])]);

// One report read: { data, failed, reload }. `data` is the answer for THIS url or null; a failure keeps the last answer and says so;
// an older answer never lands over a newer one; another login's change asks again.
export function useArapReport(url, version = 0) {
  const [answer, setAnswer] = useState({ url: null, data: null });
  const [failedUrl, setFailedUrl] = useState(null);
  const gate = useRef(null);
  const latest = useRef(0);
  if (!gate.current) gate.current = newestAnswerGate();
  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    latest.current = seq;
    let data;
    try { data = await api.get(url); } catch { if (seq === latest.current) setFailedUrl(url); return; }
    if (!gate.current.accept(seq)) return;
    setAnswer({ url, data });
    setFailedUrl(f => (f === url ? null : f));
  }, [url]);
  useEffect(() => { load(); }, [load, version]);
  useRealtimeRefresh(load, GA_ARAP_TABLES, { enabled: Boolean(url) });
  return { data: answer.url === url ? answer.data : null, stale: answer.url !== url ? answer.data : null, failed: failedUrl === url, reload: load };
}
