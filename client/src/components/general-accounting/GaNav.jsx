// GaNav: General Accounting's in-module bar (design 2026-11-24 §8.1, §8.2), drawn by the shell under the module header on EVERY screen,
// the Gateway too, so the bar never comes and goes as one moves about. One slim row: the seven pages of GA_NAV_MAIN, then More, which
// holds the rest (GA_NAV_MORE, and whichever of the seven the rail has no room for, listed first). The row is the trough of the ERP's
// GroupedTabs on one line, with its sliding highlight (useSlidingPill / SlidingPill of ui.jsx); the highlight rides More when the page
// on show lives there, and More then reads that page's name. It moves with react-router: the page a path is on is lit (gaNavKey), and a
// press goes to its page, or nowhere when it is the page on show already (a press there would only add a history entry). `path` is the
// pathname to light; it defaults to the router's own. Hidden on paper (no-print).
//
// Which tabs fit is measured, not guessed: a hidden copy of every tab and of every label More can wear is laid out in the tabs' own
// classes, and lib/general-accounting/nav.js (gaNavSplit) decides from those widths and the rail's. It runs again when the rail
// resizes and when the fonts arrive.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Check, ChevronDown } from 'lucide-react';
import { GT_IDLE, SlidingPill, useSlidingPill } from '../ui.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { GA_NAV, GA_NAV_MAIN, GA_NAV_MORE, gaNavKey, gaNavMoreLabel, gaNavPath, gaNavSplit } from '../../lib/general-accounting/nav.js';

const KEYS = GA_NAV_MAIN.map(i => i.key);
const TAB = 'relative z-[1] whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] font-semibold transition-colors duration-200';
const MORE_LABELS = ['More', ...GA_NAV.map(i => i.label)];
const ALL = { shown: KEYS, overflow: [] };

export default function GaNav({ path }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const current = (path ?? pathname).replace(/\/+$/, '');
  const active = gaNavKey(path ?? pathname);
  const railRef = useRef(null);
  const rulerRef = useRef(null);
  const moreRef = useRef(null);
  const menuRef = useRef(null);
  const itemRefs = useRef([]);
  const [split, setSplit] = useState(ALL);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState(null);
  const [at, setAt] = useState(0);
  const { shown, overflow } = split;

  // The split: widths from the hidden copy, the rail's usable width (its box less its padding), and gaNavSplit's decision.
  const measure = () => {
    const rail = railRef.current, ruler = rulerRef.current;
    if (!rail || !ruler) return;
    const widths = {};
    ruler.querySelectorAll('[data-k]').forEach(el => { widths[el.dataset.k] = el.offsetWidth; });
    let moreWidth = 0;
    ruler.querySelectorAll('[data-more]').forEach(el => { moreWidth = Math.max(moreWidth, el.offsetWidth); });
    const cs = window.getComputedStyle(rail);
    const railWidth = rail.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const next = gaNavSplit({ keys: KEYS, widths, railWidth, moreWidth, gap: 4 });
    setSplit(s => (s.shown.length === next.shown.length && s.overflow.length === next.overflow.length ? s : next));
  };
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useLayoutEffect(() => { measure(); });
  useEffect(() => {
    const bump = () => measureRef.current();
    let ro = null;
    if (railRef.current && typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(bump); ro.observe(railRef.current); }
    if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) document.fonts.ready.then(bump);
    return () => { if (ro) ro.disconnect(); };
  }, []);

  // More carries the highlight when the page on show lives under it, on the row's overflow or in More's own list.
  const moreCarries = active != null && (overflow.includes(active) || GA_NAV_MORE.some(i => i.key === active));
  const pillKey = moreCarries ? 'more' : active;
  const pill = useSlidingPill(railRef, pillKey, shown.join(','));

  const go = key => {
    const to = gaNavPath(key);
    if (to && to !== current) navigate(to);
  };

  // More's list: the row's overflow first, then More's own.
  const items = [...overflow.map(k => GA_NAV_MAIN.find(i => i.key === k)), ...GA_NAV_MORE];
  const openMenu = () => {
    if (!moreRef.current) return;
    setRect(moreRef.current.getBoundingClientRect());
    const i = items.findIndex(it => it.key === active);
    setAt(i >= 0 ? i : 0);
    setOpen(true);
  };
  const closeMenu = (refocus = false) => {
    setOpen(false);
    if (refocus && moreRef.current) moreRef.current.focus();
  };
  const pick = key => { closeMenu(true); go(key); };

  useEffect(() => {
    if (open && itemRefs.current[at]) itemRefs.current[at].focus();
  }, [open, at]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = e => {
      if ((moreRef.current && moreRef.current.contains(e.target)) || (menuRef.current && menuRef.current.contains(e.target))) return;
      setOpen(false);
    };
    const onScroll = e => { if (!(menuRef.current && menuRef.current.contains(e.target))) setOpen(false); };
    const onResize = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const last = items.length - 1;
  useGaHotkeys([
    { key: 'Down', label: 'Next page', run: () => setAt(i => (i >= last ? 0 : i + 1)) },
    { key: 'Up', label: 'Previous page', run: () => setAt(i => (i <= 0 ? last : i - 1)) },
    { key: 'Home', label: 'First page', run: () => setAt(0) },
    { key: 'End', label: 'Last page', run: () => setAt(last) },
    { key: 'Enter', label: 'Open the page', run: () => { if (items[at]) pick(items[at].key); } },
    { key: 'Esc', label: 'Close More', run: () => closeMenu(true) },
    { key: 'Tab', label: 'Close More', run: () => closeMenu(true) },
    { key: 'Shift+Tab', label: 'Close More', run: () => closeMenu(true) },
  ], { scope: 'More menu', enabled: open });

  const tabs = shown.map(k => GA_NAV_MAIN.find(i => i.key === k));
  const moreLit = pillKey === 'more';
  const moreLabel = gaNavMoreLabel(active, overflow);

  return (
    <nav aria-label="General Accounting" className="no-print relative mb-4">
      <div ref={railRef}
        className="relative flex w-full items-center gap-1 rounded-[20px] border border-white/60 bg-[#1D1D1F]/[0.05] p-1 shadow-[inset_0_1px_2px_rgba(29,29,31,0.05)] backdrop-blur-xl">
        <SlidingPill style={pill.style} />
        {tabs.map(t => (
          <button key={t.key} type="button" onClick={() => go(t.key)}
            ref={pillKey === t.key ? pill.activeRef : undefined}
            aria-current={active === t.key ? 'page' : undefined}
            className={`${TAB} ${active === t.key ? 'text-white' : GT_IDLE}`}>
            {t.label}
          </button>
        ))}
        <button ref={el => { moreRef.current = el; if (moreLit) pill.activeRef.current = el; }} type="button"
          aria-haspopup="menu" aria-expanded={open}
          onClick={() => (open ? closeMenu() : openMenu())}
          onKeyDown={e => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); openMenu(); } }}
          aria-current={moreLit ? 'page' : undefined}
          className={`${TAB} inline-flex items-center gap-1 ${moreLit ? 'text-white' : GT_IDLE}`}>
          {moreLabel}
          <ChevronDown size={14} aria-hidden="true" className={`transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>

      <div ref={rulerRef} aria-hidden="true" className="invisible pointer-events-none absolute left-0 top-0 h-0 w-full overflow-hidden">
        <div className="flex gap-1">
          {GA_NAV_MAIN.map(t => <span key={t.key} data-k={t.key} className={`${TAB} shrink-0`}>{t.label}</span>)}
        </div>
        <div className="flex gap-1">
          {MORE_LABELS.map(l => (
            <span key={l} data-more className={`${TAB} inline-flex shrink-0 items-center gap-1`}>{l}<ChevronDown size={14} /></span>
          ))}
        </div>
      </div>

      {open && rect && createPortal(
        <div data-ci-overlay ref={menuRef} role="menu" aria-label="More pages"
          className="fixed z-50 min-w-[190px] rounded-2xl border border-white/75 bg-white/75 p-1.5 shadow-lift backdrop-blur-2xl"
          style={{ top: rect.bottom + 6, right: Math.max(8, window.innerWidth - rect.right) }}>
          {items.map((it, i) => (
            <button key={it.key} type="button" role="menuitem" tabIndex={-1}
              ref={el => { itemRefs.current[i] = el; }}
              aria-current={it.key === active ? 'page' : undefined}
              onClick={() => pick(it.key)}
              onMouseEnter={() => setAt(i)}
              className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold outline-none transition duration-150
                ${i === at ? 'bg-slate-100/80 text-slate-900' : 'text-slate-600'}`}>
              <span className="flex-1">{it.label}</span>
              {it.key === active && <Check size={13} className="text-[#0071F0]" aria-hidden="true" />}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </nav>
  );
}
