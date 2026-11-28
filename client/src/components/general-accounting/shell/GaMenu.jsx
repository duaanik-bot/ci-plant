// GaMenu: a keyboard menu in Tally's manner (S9) — the Gateway's own, its sub-menus, and the top menus of the keyboard layer (Alt+K,
// Alt+Y, Alt+Z, Alt+O, Alt+E, Alt+M, Alt+P, inside MenuDialog). Each item shows its highlighted letter, and typing the letter opens
// it; Up and Down walk the items, Left and Right jump a group, Home/PgUp and End/PgDn go to the first and last item (Ctrl+Up and
// Ctrl+Down too), Enter opens the one lit. The mouse works as well. Items a login cannot open are not drawn (their cap, an export on a
// grant that may not export, or an item of the whole book for a login limited to some departments: `scoped`), as Setup hides its tabs
// (model.js gaMenuOpenGroups).
//
//   <GaMenu menu={GA_MENUS.gateway} can={can} canExport={book.can_export} scoped={Boolean(book.scoped)} onPick={item => …} scope="Gateway"
//           guard={() => !gaOverlayOpen()} countOf={item => '12 today'} columns={2} />
//
// `layout="gateway"` (the Gateway's, design 2026-11-21 §A) draws the first GA_GATEWAY_COLUMNS sections (Masters · Transactions ·
// Utilities · Reports) as column cards side by side, each under a head in its own tint (GA_SECTION_LOOK), and the rest (General
// Accounting) as a row of tiles under them. Each item is a row: an icon (GA_CARD_ICONS, named by the item's `icon`), the label with
// its letter lit, its live count (in blue) or its `blurb`, and its key. The items are one list, as Tally's Gateway is: Up and Down
// walk it, the foot of a column going on to the head of the next; Left and Right jump to the column beside at the same row, or walk
// the row of tiles (gaColumnNeighbour). Letters, Enter, Home/End and PgUp/PgDn are the list's. The list (the default) stays for the
// menus inside dialogs.
//
// `searchable` (list layout; MenuDialog passes it for a menu of more than six items) puts a search field above the groups: `/`
// focuses it, typing narrows the items (gaMenuFilter: label, keywords and hint, every word, any order), Up/Down/Enter work on the
// narrowed items from inside the field, Esc in a non-empty field clears it (in an empty one it is left to the dialog). Letters open
// items only while the field is empty and not focused.
//
// `guard` decides whether the menu's keys are live (the Gateway's stand back while a dialog is open; a menu inside a dialog passes
// none). A letter typed straight after a plain G is left to the ERP's top bar, whose "g m" and "g n" chords open messages and
// notifications (TopBar.jsx): the menus carry no G of their own.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight, BookOpen, BookText, Briefcase, CalendarCheck, ChartColumn, Factory, FileBarChart, FileInput, FileOutput, Inbox, Landmark,
  Layers, LayoutDashboard, ListChecks, ListTree, Package, Pencil, Percent, Plug, Plus, Receipt, Scale, Search, ShieldCheck, Target,
  TrendingUp, UserCheck, Wrench,
} from 'lucide-react';
import { gaColumnNeighbour } from '../../../lib/general-accounting/gateway.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaLetterAt, gaMenuFilter, gaMenuOpenGroups } from './model.js';

// The icons a Gateway item draws, by the name its item carries (model.js `icon`).
const GA_CARD_ICONS = Object.freeze({
  plus: Plus, pencil: Pencil, tree: ListTree, receipt: Receipt, book: BookOpen, bank: Landmark, fileIn: FileInput, fileOut: FileOutput,
  calendar: CalendarCheck, scale: Scale, trend: TrendingUp, ledger: BookText, package: Package, percent: Percent, reports: FileBarChart,
  dashboard: LayoutDashboard, checks: ListChecks, user: UserCheck, inbox: Inbox, shield: ShieldCheck, plug: Plug, target: Target,
  factory: Factory,
});

// The Gateway: how many of its sections are columns (the rest are a row of tiles), and each section's look — the icon of its head,
// its tint there, and the softer tint of its items' icons. A section the map does not name is drawn plain.
const GA_GATEWAY_COLUMNS = 4;
const sectionLook = (icon, tint, soft) => Object.freeze({ icon, tint, soft });
const GA_SECTION_LOOK = Object.freeze({
  Masters: sectionLook(Layers, 'bg-[#0064D2]/[0.11] text-[#0064D2]', 'bg-[#0064D2]/[0.07] text-[#0064D2]'),
  Transactions: sectionLook(ArrowLeftRight, 'bg-violet-500/[0.13] text-violet-700', 'bg-violet-500/[0.08] text-violet-600'),
  Utilities: sectionLook(Wrench, 'bg-teal-500/[0.15] text-teal-700', 'bg-teal-500/[0.10] text-teal-700'),
  Reports: sectionLook(ChartColumn, 'bg-emerald-500/[0.15] text-emerald-700', 'bg-emerald-500/[0.09] text-emerald-700'),
  'General Accounting': sectionLook(Briefcase, 'bg-[#1D1D1F]/[0.07] text-[#1D1D1F]', 'bg-[#1D1D1F]/[0.05] text-[#3A3A3C]'),
});
const PLAIN_LOOK = sectionLook(null, 'bg-[#1D1D1F]/[0.07] text-[#1D1D1F]', 'bg-[#1D1D1F]/[0.05] text-[#3A3A3C]');

// When a plain G was last pressed outside a text field (the ERP's chord window is 1.2 s: TopBar.jsx CHORD_MS).
const CHORD_MS = 1200;
let lastG = 0;
let watching = false;
function watchG() {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const el = e.target;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''))) return;
    if (String(e.key).toLowerCase() === 'g') lastG = Date.now();
  }, true);
}
const inChord = () => Date.now() - lastG < CHORD_MS;

export function Kbd({ children }) {
  return (
    <kbd className="whitespace-nowrap rounded-md border border-[#1D1D1F]/[0.10] bg-white/70 px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#6E6E73] shadow-[inset_0_-1px_0_rgba(29,29,31,0.06)]">
      {children}
    </kbd>
  );
}

// The label with its letter lit, as Tally lights it.
export function Lettered({ label, letter }) {
  const at = gaLetterAt(label, letter);
  if (at < 0) return <span>{label}</span>;
  return (
    <span>
      {label.slice(0, at)}
      <span className="font-bold text-[#0064D2] underline decoration-[#0064D2]/40 underline-offset-[3px]">{label[at]}</span>
      {label.slice(at + 1)}
    </span>
  );
}

// A Gateway section's head: its icon in the section's tint, and its name.
function SectionHead({ label }) {
  if (!label) return null;
  const { icon: Icon, tint } = GA_SECTION_LOOK[label] ?? PLAIN_LOOK;
  return (
    <h2 className="flex items-center gap-2 px-1.5 pb-1.5 pt-1">
      <span aria-hidden className={`grid h-6 w-6 shrink-0 place-items-center rounded-lg ${tint}`}>{Icon && <Icon size={14} strokeWidth={2.25} />}</span>
      <span className="truncate text-[11px] font-bold uppercase tracking-[0.12em] text-[#6E6E73]">{label}</span>
    </h2>
  );
}

// One item of the Gateway: a row of a column, or a tile of the row under them (`tile`). Its icon in its section's softer tint; the
// label with its letter lit; under it the live count (a blue pill) or the item's short line, then ERP (an ERP screen), its key and
// › (a menu). The lit one is blue, whatever its section.
function GatewayItem({ it, index, section, tile = false, at, countOf, hover, setLit, pick }) {
  const on = index === at;
  const count = countOf ? countOf(it) : null;
  const erp = typeof it.to === 'string' && it.to.startsWith('/');
  const Icon = GA_CARD_ICONS[it.icon] ?? null;
  const { soft } = GA_SECTION_LOOK[section] ?? PLAIN_LOOK;
  const frame = tile
    ? (on ? 'border-[#0064D2]/35 bg-[#E1EFFF] shadow-[0_0_0_3px_rgba(0,100,210,0.12)]'
      : 'border-white/80 bg-white/60 shadow-[inset_0_1px_0_rgba(255,255,255,.9),0_1px_2px_rgba(29,29,31,.05)] hover:bg-white')
    : (on ? 'border-transparent bg-[#E1EFFF] shadow-[inset_3px_0_0_#0064D2,inset_0_0_0_1px_rgba(0,100,210,0.16)]'
      : 'border-transparent hover:bg-white/80');
  return (
    <button type="button" role="menuitem" data-ga-item={index} aria-current={on || undefined}
      aria-label={[it.label, count || it.blurb, it.key ? gaKeyLabel(it.key) : null, `letter ${it.letter}`].filter(Boolean).join(', ')}
      onMouseEnter={() => hover(index)} onFocus={() => setLit(index)} onClick={() => pick(index)}
      className={`flex w-full min-w-0 scroll-mb-28 scroll-mt-24 items-center gap-2.5 rounded-xl border px-2 py-1 text-left transition-colors duration-150
        focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0064D2]/40 ${frame}`}>
      {Icon && (
        <span aria-hidden className={`grid h-8 w-8 shrink-0 place-items-center rounded-[10px] transition-colors duration-150 ${on ? 'bg-white text-[#0064D2] shadow-[0_1px_3px_rgba(0,100,210,0.20)]' : soft}`}>
          <Icon size={16} strokeWidth={2} />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold leading-5 text-[#1D1D1F]"><Lettered label={it.label} letter={it.letter} /></span>
        <span className="flex h-[18px] items-center justify-between gap-2 text-[11px]">
          {count
            ? <span className="min-w-0 truncate rounded-full bg-[#0064D2]/[0.09] px-1.5 font-semibold leading-4 tabular-nums text-[#0064D2]">{count}</span>
            : <span className="min-w-0 truncate text-[#86868B]">{it.blurb}</span>}
          <span className="flex shrink-0 items-center gap-1 leading-none">
            {erp && <span className="rounded-full bg-[#1D1D1F]/[0.06] px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-[#6E6E73]">ERP</span>}
            {it.key && <Kbd>{gaKeyLabel(it.key)}</Kbd>}
            {it.menu && <span aria-hidden className="text-[13px] text-[#86868B]">›</span>}
          </span>
        </span>
      </span>
    </button>
  );
}

export default function GaMenu({ menu, can, canExport = true, scoped = false, onPick, scope = 'Menu', guard = null, countOf = null, columns = 1, autoFocus = false, layout = 'list', searchable = false }) {
  const allowed = useMemo(() => gaMenuOpenGroups(menu.groups, { can, canExport, scoped }), [menu, can, canExport, scoped]);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false); // the field has the keyboard
  const searchRef = useRef(null);
  const rootRef = useRef(null);
  const find = searchable && layout === 'list';
  const groups = useMemo(() => (find ? gaMenuFilter(allowed, query) : allowed), [find, allowed, query]);
  const flat = useMemo(() => groups.flatMap(g => g.items), [groups]);
  const [lit, setLit] = useState(0);
  const listRef = useRef(null);
  useEffect(() => { setLit(0); }, [menu.id, query]);
  useEffect(() => { watchG(); }, []);
  useEffect(() => { if (autoFocus) listRef.current?.focus({ preventScroll: true }); }, [autoFocus, menu.id]);
  // The lit item kept in view when a key moves it (walk), and only then: a page opens at its top, and the mouse lighting an item
  // scrolls nothing (hover) — else a pointer resting near the foot of the window would scroll the page item by item under it
  // (review, 2026-11-21).
  const byKeys = useRef(false);
  const walk = next => { byKeys.current = true; setLit(next); };
  const hover = index => { byKeys.current = false; setLit(index); };
  const shown = useRef(lit);
  useEffect(() => {
    if (shown.current === lit) return;
    shown.current = lit;
    if (!byKeys.current) return;
    byKeys.current = false;
    const el = listRef.current?.querySelector(`[data-ga-item="${lit}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [lit]);

  const live = () => (typeof guard === 'function' ? guard() : true);
  const at = Math.min(lit, Math.max(0, flat.length - 1));
  const firstOfGroup = gi => groups.slice(0, gi).reduce((n, g) => n + g.items.length, 0);
  const groupOf = index => {
    let n = 0;
    for (let gi = 0; gi < groups.length; gi += 1) { n += groups[gi].items.length; if (index < n) return gi; }
    return groups.length - 1;
  };
  const pick = index => { const it = flat[index]; if (it) onPick?.(it); };

  const gateway = layout === 'gateway';
  // The Gateway's arrows over the sections as drawn (an item a login cannot open is not drawn, so the sizes are the drawn ones').
  const sizes = groups.map(g => g.items.length);
  const toward = dir => i => gaColumnNeighbour(sizes, i, dir, { rowFrom: GA_GATEWAY_COLUMNS });
  const arrows = gateway ? [
    { key: 'Down', label: 'Next item', run: () => walk(toward('down')), when: live },
    { key: 'Up', label: 'Previous item', run: () => walk(toward('up')), when: live },
    { key: 'Right', label: 'Column to the right', run: () => walk(toward('right')), when: live },
    { key: 'Left', label: 'Column to the left', run: () => walk(toward('left')), when: live },
  ] : [
    { key: 'Down', label: 'Next item', run: () => walk(i => Math.min(flat.length - 1, i + 1)), when: live },
    { key: 'Up', label: 'Previous item', run: () => walk(i => Math.max(0, i - 1)), when: live },
    { key: 'Right', label: 'Next group', run: () => walk(i => firstOfGroup(Math.min(groups.length - 1, groupOf(i) + 1))), when: live },
    { key: 'Left', label: 'Previous group', run: () => walk(i => firstOfGroup(Math.max(0, groupOf(i) - 1))), when: live },
  ];
  const lettersLive = () => live() && !inChord() && !(find && (query !== '' || searching));
  const inField = find ? { inInputs: true } : {};
  const bindings = [
    ...(find ? [
      { key: '/', label: 'Search this menu', run: () => searchRef.current?.focus(), when: () => live() && !searching },
      { key: 'Esc', label: 'Clear the search', run: () => { setQuery(''); searchRef.current?.focus(); }, when: () => live() && query !== '', inInputs: true },
    ] : []),
    ...arrows.map(a => (a.key === 'Up' || a.key === 'Down' ? { ...a, ...inField } : a)),
    { key: 'Home', label: 'First item', run: () => walk(0), when: live },
    { key: 'End', label: 'Last item', run: () => walk(flat.length - 1), when: live },
    { key: 'PageUp', label: 'First item', run: () => walk(0), when: live },
    { key: 'PageDown', label: 'Last item', run: () => walk(flat.length - 1), when: live },
    { key: 'Ctrl+Up', label: 'First item', run: () => walk(0), when: live },
    { key: 'Ctrl+Down', label: 'Last item', run: () => walk(flat.length - 1), when: live },
    { key: 'Enter', label: 'Open the item lit', run: () => pick(at), when: () => live() && !otherControlFocused(find ? rootRef.current : listRef.current), ...inField },
    ...flat.map((it, index) => ({
      key: it.letter, label: it.label, run: () => { setLit(index); pick(index); }, when: lettersLive,
    })),
  ];
  useGaHotkeys(bindings, { scope });

  if (gateway) {
    const item = { at, countOf, hover, setLit, pick };
    const columnGroups = groups.slice(0, GA_GATEWAY_COLUMNS);
    const tileGroups = groups.slice(GA_GATEWAY_COLUMNS);
    return (
      <div ref={listRef} tabIndex={-1} role="menu" aria-label={menu.title} className="outline-none">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {columnGroups.map((g, gi) => (
            <section key={g.label || `g${gi}`} aria-label={g.label || undefined}
              className="flex min-w-0 flex-col rounded-2xl border border-white/80 bg-white/55 p-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,.9),0_1px_2px_rgba(29,29,31,.05)]">
              <SectionHead label={g.label} />
              <div className="flex flex-col gap-0.5">
                {g.items.map((it, k) => <GatewayItem key={`${it.letter}-${it.label}`} it={it} index={firstOfGroup(gi) + k} section={g.label} {...item} />)}
              </div>
            </section>
          ))}
        </div>
        {tileGroups.map((g, ti) => {
          const gi = columnGroups.length + ti;
          return (
            <section key={g.label || `g${gi}`} aria-label={g.label || undefined} className="mt-4">
              <SectionHead label={g.label} />
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {g.items.map((it, k) => <GatewayItem key={`${it.letter}-${it.label}`} tile it={it} index={firstOfGroup(gi) + k} section={g.label} {...item} />)}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  // Laid out in `columns` columns of whole groups, filled in order; the keys walk the items in that same order.
  const across = Math.max(1, Math.min(columns, groups.length));
  const perColumn = Math.ceil(groups.length / across);
  const cols = [];
  for (let c = 0; c < across; c += 1) cols.push(groups.slice(c * perColumn, (c + 1) * perColumn));
  const gridCols = across >= 3 ? 'md:grid-cols-3' : across === 2 ? 'md:grid-cols-2' : '';

  return (
    <div ref={rootRef}>
      {find && (
        <label className="mb-3 flex items-center gap-2 rounded-xl border border-[#1D1D1F]/[0.10] bg-white/70 px-3 py-2 focus-within:border-[#0064D2]/40 focus-within:ring-2 focus-within:ring-[#0064D2]/20">
          <Search size={15} aria-hidden className="shrink-0 text-[#86868B]" />
          <input ref={searchRef} type="text" value={query} onChange={e => setQuery(e.target.value)} placeholder="Press / to search"
            aria-label={`Search ${menu.title}`} autoComplete="off" spellCheck={false}
            onFocus={() => setSearching(true)} onBlur={() => setSearching(false)}
            className="min-w-0 flex-1 bg-transparent text-sm text-[#1D1D1F] outline-none placeholder:text-[#86868B]" />
        </label>
      )}
      {find && groups.length === 0 && <p className="px-3 py-6 text-center text-sm text-[#86868B]">Nothing matches &ldquo;{query}&rdquo;</p>}
    <div ref={listRef} tabIndex={-1} role="menu" aria-label={menu.title}
      className={`grid gap-x-6 gap-y-3 outline-none ${gridCols}`}>
      {cols.map((colGroups, c) => (
        <div key={c} className="flex flex-col gap-3">
          {colGroups.map(g => {
            const gi = groups.indexOf(g);
            const start = firstOfGroup(gi);
            return (
              <div key={g.label || `g${gi}`}>
                {g.label && <div className="mb-1 px-3 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{g.label}</div>}
                <div className="flex flex-col gap-0.5">
                  {g.items.map((it, k) => {
                    const index = start + k;
                    const on = index === at;
                    const count = countOf ? countOf(it) : null;
                    const erp = typeof it.to === 'string' && it.to.startsWith('/');
                    return (
                      <Fragment key={`${it.letter}-${it.label}`}>
                        <button type="button" role="menuitem" data-ga-item={index} aria-current={on || undefined}
                          aria-label={[it.label, count, it.key ? gaKeyLabel(it.key) : null, `letter ${it.letter}`].filter(Boolean).join(', ')}
                          onMouseEnter={() => hover(index)} onFocus={() => setLit(index)} onClick={() => pick(index)}
                          className={`group flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors duration-150
                            ${on ? 'bg-[#E1EFFF] text-[#1D1D1F] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.18)]' : 'text-[#1D1D1F] hover:bg-[#1D1D1F]/[0.04]'}`}>
                          <span className="min-w-0 flex-1">
                            <span className="font-semibold"><Lettered label={it.label} letter={it.letter} /></span>
                            {it.hint && <span className="ml-2 text-xs text-[#86868B]">{it.hint}</span>}
                          </span>
                          {erp && <span className="rounded-full bg-[#1D1D1F]/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#6E6E73]">ERP</span>}
                          {it.menu && <span aria-hidden className="text-[#86868B]">›</span>}
                          {count && <span className="rounded-full bg-[#0064D2]/[0.08] px-2 py-0.5 text-xs font-semibold tabular-nums text-[#0064D2]">{count}</span>}
                          {it.key && <Kbd>{gaKeyLabel(it.key)}</Kbd>}
                        </button>
                      </Fragment>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
    </div>
  );
}

// Whether the keyboard is on a control outside the menu (a button of the Attention strip, say), whose own Enter must stand.
function otherControlFocused(list) {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!el || el === document.body || el === list) return false;
  if (list && list.contains(el)) return false;
  return /^(BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '') || el.isContentEditable;
}
