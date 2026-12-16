// Global search — the box in the top bar on every page.
//
// Click it (or press / or ⌘K / Ctrl+K anywhere) and it opens on the pages this
// login uses most, then the ones opened lately. Type and it answers twice over:
// the PAGES whose name or floor-word matches, straight away from the menu the
// login already has, and the RECORDS — sales orders, job cards, invoices,
// challans, POs, products, customers… — from GET /api/search, a moment later.
//
// On a phone the bar has no room for a field, so it shows a magnifier that opens
// the same search as a sheet across the top of the screen.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Search, X, Loader2, CornerDownLeft, Clock, Star, FileText, ShoppingCart, ClipboardList,
  ReceiptText, Truck, ShoppingBag, PackageCheck, Package, Users, Building2, Layers3, Cog, UserRound,
  PackagePlus, Palette, Calculator, Wrench, Droplets, ArrowRight,
} from 'lucide-react';
import { api } from '../api.js';
import { storage } from '../lib/safeStorage.js';
import { matchPages, pageOf, recordVisit, suggestionsFor } from '../lib/globalSearch.js';
import { SEARCH_FX } from './ui.jsx';

const VISITS_KEY = 'ci_search_visits';
const RECENT_KEY = 'ci_search_recent_records';

const RECORD_ICON = {
  order: ShoppingCart, job_card: ClipboardList, invoice: ReceiptText, dispatch: Truck,
  enquiry: Calculator, artwork: Palette, purchase_order: ShoppingBag, requisition: FileText,
  grn: PackageCheck, extra_sheet: PackagePlus, fg_lot: Package, shade_card: Droplets,
  tool: Wrench, product: Package, customer: Building2, vendor: Users, material: Layers3,
  machine: Cog, employee: UserRound,
};

const readJson = (key, fallback) => {
  try { const v = JSON.parse(storage.getItem(key) || 'null'); return v ?? fallback; } catch { return fallback; }
};
const writeJson = (key, v) => { try { storage.setItem(key, JSON.stringify(v)); } catch { /* full or private */ } };

// Anything that swallows a keystroke — `/` typed into a note is a slash.
function editable(el) {
  if (!el || el === document.body) return false;
  if (el.isContentEditable) return true;
  if (/^(INPUT|TEXTAREA|SELECT|OPTION)$/.test(el.tagName || '')) return true;
  return typeof el.closest === 'function'
    && el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]') != null;
}

export default function GlobalSearch({ pages = [], compact = false }) {
  const nav = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [records, setRecords] = useState([]);   // [{ key, label, items }]
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [visits, setVisits] = useState(() => readJson(VISITS_KEY, {}));
  const [recentRecords, setRecentRecords] = useState(() => readJson(RECENT_KEY, []));
  const [rect, setRect] = useState(null);
  const inputRef = useRef(null);       // the header field (desktop / tablet)
  const sheetInputRef = useRef(null);  // the field inside the phone sheet
  const boxRef = useRef(null);
  const panelRef = useRef(null);
  const listRef = useRef(null);
  const seq = useRef(0);

  // Count every page opened, however it was reached — menu, link, back button.
  useEffect(() => {
    const page = pageOf(pages, location.pathname, location.search);
    if (!page) return;
    setVisits(v => { const next = recordVisit(v, page.to); writeJson(VISITS_KEY, next); return next; });
  }, [location.pathname, location.search, pages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving a page closes the search behind it.
  useEffect(() => { setOpen(false); }, [location.pathname]);

  const query = text.trim();

  // Records — debounced, and a slow answer to an old query never overwrites a
  // newer one.
  useEffect(() => {
    if (query.replace(/\s+/g, '').length < 2) { setRecords([]); setLoading(false); return undefined; }
    const mine = ++seq.current;
    setLoading(true);
    const t = setTimeout(() => {
      api.get(`/search?q=${encodeURIComponent(query)}`)
        .then(r => { if (seq.current === mine) setRecords(Array.isArray(r?.groups) ? r.groups : []); })
        .catch(() => { if (seq.current === mine) setRecords([]); })
        .finally(() => { if (seq.current === mine) setLoading(false); });
    }, 200);
    return () => clearTimeout(t);
  }, [query]);

  const matchedPages = useMemo(() => matchPages(pages, query, 8), [pages, query]);
  const { mostUsed, recently } = useMemo(() => suggestionsFor(pages, visits), [pages, visits]);

  // One flat list of everything shown, in screen order, for the arrow keys.
  const sections = useMemo(() => {
    if (!query) {
      const s = [];
      if (mostUsed.length) s.push({ key: 'most', label: 'Most used', icon: Star, items: mostUsed.map(p => ({ kind: 'page', page: p })) });
      if (recently.length) s.push({ key: 'recent', label: 'Recently opened', icon: Clock, items: recently.map(p => ({ kind: 'page', page: p })) });
      const recs = recentRecords.filter(r => r?.link).slice(0, 5);
      if (recs.length) s.push({ key: 'recent-rec', label: 'Recently found', icon: Clock, items: recs.map(r => ({ kind: 'record', rec: r, group: r.groupKey })) });
      return s;
    }
    const s = [];
    if (matchedPages.length) s.push({ key: 'pages', label: 'Pages', items: matchedPages.map(p => ({ kind: 'page', page: p })) });
    for (const g of records) {
      s.push({ key: `rec-${g.key}`, label: g.label, items: g.items.map(r => ({ kind: 'record', rec: { ...r, groupKey: g.key, groupLabel: g.label }, group: g.key })) });
    }
    return s;
  }, [query, mostUsed, recently, recentRecords, matchedPages, records]);
  const flat = useMemo(() => sections.flatMap(s => s.items), [sections]);

  useEffect(() => { setActive(0); }, [query, records]);

  // Keep the highlighted row in view.
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const measure = () => {
    const el = boxRef.current;
    if (el) setRect(el.getBoundingClientRect());
  };

  const show = () => {
    measure();
    setOpen(true);
    requestAnimationFrame(() => {
      const el = compact ? sheetInputRef.current : inputRef.current;
      el?.focus();
      el?.select();
    });
  };
  const hide = () => { setOpen(false); inputRef.current?.blur(); };

  // `/` (when not typing somewhere) and ⌘K / Ctrl+K (always) open the search.
  // Anything else may open it too: window.dispatchEvent(new Event(`ci-search-open`)).
  useEffect(() => {
    const onKey = e => {
      const k = String(e.key).toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.altKey && k === 'k') { e.preventDefault(); show(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '/' && !editable(e.target) && !editable(document.activeElement)) { e.preventDefault(); show(); }
    };
    const onOpen = () => show();
    window.addEventListener('keydown', onKey);
    window.addEventListener('ci-search-open', onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('ci-search-open', onOpen); };
  }); // re-bound each render so `show` sees the current `compact`

  // Outside click closes; the panel lives in a portal, so test both.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = e => {
      if (boxRef.current?.contains(e.target) || panelRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onResize = () => measure();
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('resize', onResize); };
  }, [open]);

  const go = item => {
    if (!item) return;
    const link = item.kind === 'page' ? item.page.to : item.rec.link;
    if (item.kind === 'record') {
      const { id, title, sub, link: l, groupKey, groupLabel } = item.rec;
      const next = [{ id, title, sub, link: l, groupKey, groupLabel }, ...recentRecords.filter(r => r.link !== l)].slice(0, 8);
      setRecentRecords(next);
      writeJson(RECENT_KEY, next);
    }
    setOpen(false);
    setText('');
    inputRef.current?.blur();
    const target = new URL(link, window.location.origin);
    const here = `${location.pathname}${location.search}`;
    if (`${target.pathname}${target.search}` === here) return;
    // Pages read their ?open= / ?q= / ?tab= once, when they mount. Already on
    // that page, a client-side hop would change the address and nothing else —
    // so load it fresh and let the page open the record.
    if (target.pathname === location.pathname) window.location.assign(link);
    else nav(link);
  };

  const onKeyDown = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) show(); setActive(a => Math.min(flat.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(0, a - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); go(flat[active]); }
    else if (e.key === 'Escape') {
      e.stopPropagation();
      if (text) setText(''); else hide();
    }
  };

  const field = (ref, autoFocus = false) => (
    <div className="relative w-full">
      <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#0A84FF]/80" />
      <input
        ref={ref}
        autoFocus={autoFocus}
        value={text}
        onChange={e => { setText(e.target.value); if (!open) show(); }}
        onFocus={() => { if (!open) { measure(); setOpen(true); } }}
        onKeyDown={onKeyDown}
        placeholder="Search modules, orders, job cards, invoices, customers…"
        aria-label="Search everything"
        role="combobox"
        aria-expanded={open}
        aria-controls="ci-global-search-list"
        autoComplete="off"
        spellCheck={false}
        className={`h-9 w-full rounded-full border pl-9 pr-16 text-sm font-medium text-[#1D1D1F] placeholder-[#86868B] outline-none transition duration-200 ease-apple ${SEARCH_FX}`}
      />
      {text ? (
        <button type="button" onClick={() => { setText(''); (compact ? sheetInputRef : inputRef).current?.focus(); }}
          aria-label="Clear search"
          className="absolute right-2.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-[#86868B] hover:bg-black/5 hover:text-[#1D1D1F]">
          <X size={14} />
        </button>
      ) : (
        <kbd className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 rounded-md border border-[#1D1D1F]/[0.12] bg-white/80 px-1.5 py-0.5 font-sans text-[10px] font-bold leading-none text-[#86868B] xl:flex">
          {/Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘' : 'Ctrl'} K
        </kbd>
      )}
    </div>
  );

  let idx = -1;
  const results = (
    <div ref={listRef} id="ci-global-search-list" role="listbox" className="max-h-[min(70vh,560px)] overflow-y-auto overscroll-contain py-1.5">
      {sections.map(s => (
        <div key={s.key} className="pb-1">
          <div className="flex items-center gap-1.5 px-4 pb-1 pt-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#86868B]">
            {s.icon && <s.icon size={11} />} {s.label}
          </div>
          {s.items.map(item => {
            idx += 1;
            const i = idx;
            const on = i === active;
            const Icon = item.kind === 'page' ? (item.page.icon || ArrowRight) : (RECORD_ICON[item.group] || FileText);
            const title = item.kind === 'page' ? item.page.label : item.rec.title;
            const sub = item.kind === 'page'
              ? item.page.group
              : [item.rec.sub, !query && item.rec.groupLabel].filter(Boolean).join(' · ');
            const meta = item.kind === 'record' ? String(item.rec.meta || '').replace(/_/g, ' ') : '';
            return (
              <button
                key={`${s.key}-${i}`}
                type="button"
                data-idx={i}
                role="option"
                aria-selected={on}
                onMouseMove={() => { if (active !== i) setActive(i); }}
                onClick={() => go(item)}
                className={`mx-1.5 flex w-[calc(100%-12px)] items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors duration-100 ${on ? 'bg-[#007AFF] text-white' : 'text-[#1D1D1F] hover:bg-black/[0.04]'}`}
              >
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${on ? 'bg-white/20 text-white' : 'bg-[#007AFF]/10 text-[#007AFF]'}`}>
                  <Icon size={15} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-semibold">{title}</span>
                  {sub && <span className={`block truncate text-[11px] ${on ? 'text-white/80' : 'text-[#86868B]'}`}>{sub}</span>}
                </span>
                {meta && (
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${on ? 'bg-white/20 text-white' : 'bg-black/[0.05] text-[#515154]'}`}>{meta}</span>
                )}
                {on && <CornerDownLeft size={13} className="shrink-0 text-white/80" />}
              </button>
            );
          })}
        </div>
      ))}
      {query && !flat.length && !loading && (
        <div className="px-4 py-8 text-center text-sm text-[#86868B]">Nothing found for “{query}”.</div>
      )}
      {query && loading && (
        <div className="flex items-center gap-2 px-4 py-2.5 text-xs font-medium text-[#86868B]">
          <Loader2 size={13} className="animate-spin" /> Searching records…
        </div>
      )}
    </div>
  );

  const footer = (
    <div className="hidden items-center gap-3 border-t border-[#1D1D1F]/[0.06] px-4 py-2 text-[11px] text-[#86868B] md:flex">
      <span><b>↑ ↓</b> move</span><span><b>Enter</b> open</span><span><b>Esc</b> close</span>
      <span className="ml-auto">Searches pages and records you have access to</span>
    </div>
  );

  // Phone: a magnifier in the bar, the search as a sheet across the top.
  if (compact) {
    return (
      <>
        <button ref={boxRef} type="button" onClick={show} aria-label="Search everything" title="Search"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#0A84FF] transition-all duration-200 ease-apple hover:bg-white/80 active:scale-95">
          <Search size={18} />
        </button>
        {open && createPortal(
          <div data-ci-overlay className="no-print fixed inset-0 z-[70]">
            <div className="absolute inset-0 bg-[#1D1D1F]/30 backdrop-blur-sm" onClick={() => setOpen(false)} />
            <div ref={panelRef} className="glass absolute inset-x-2 animate-liquidPop overflow-hidden rounded-[22px] shadow-modal"
              style={{ top: 'calc(var(--sat, 0px) + 8px)' }}>
              <div className="flex items-center gap-2 p-2.5">
                {field(sheetInputRef, true)}
                <button type="button" onClick={() => setOpen(false)} className="shrink-0 px-2 text-sm font-semibold text-[#007AFF]">Cancel</button>
              </div>
              <div className="border-t border-[#1D1D1F]/[0.06]">{results}</div>
            </div>
          </div>, document.body)}
      </>
    );
  }

  // Desktop / tablet: the field in the bar, the results hung under it.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const width = rect ? Math.min(Math.max(rect.width, 560), vw - 24) : 560;
  const left = rect ? Math.max(12, Math.min(rect.left, vw - width - 12)) : 12;
  const top = rect ? rect.bottom + 8 : 74;
  return (
    <div ref={boxRef} className="relative w-full max-w-[560px]">
      {field(inputRef)}
      {open && rect && createPortal(
        <div data-ci-overlay ref={panelRef}
          className="no-print glass fixed z-[60] origin-top animate-liquidPop overflow-hidden rounded-2xl shadow-modal"
          style={{ top, left, width }}>
          {results}
          {footer}
        </div>, document.body)}
    </div>
  );
}
