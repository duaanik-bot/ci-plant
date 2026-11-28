// LedgerList: Tally's List of Ledgers (design 2026-11-21 §C) — every ledger of the book under its group (the groups in the chart's
// order, the ledgers A–Z inside, the switched-off ones dimmed and marked at the end of their group), each with its closing balance as
// on the current date (F2), Dr or Cr, and the count in the head. The cursor starts in the search box: typing narrows the list by name,
// code, group or the linked party's name, and a group left with nothing goes. Up/Down move the lit ledger (kept in view), PgUp/PgDn a
// page, Ctrl+Home/Ctrl+End the first and the last, Enter opens the lit one (onOpen), Alt+C creates a ledger (with the `ledger` right:
// planning/CreateLedgerModal, its name started from what was typed) and lights the new one, Esc closes the dialog or, on the page,
// clears the search. Every printable key goes to the search box (the list has no letters of its own), even when a click had taken the
// keyboard out of it. A click opens a ledger too; each row is a link to its statement for `from` to `to`, so Ctrl+click opens that
// in another tab.
//
//   <LedgerList mode="dialog" book={book} can={can} on={date} from={from} to={to} onOpen={ledger => …} onClose={…} />   the shell (L)
//   <LedgerList mode="page" book={book} can={can} on={date} from={from} to={to} onOpen={ledger => …} />               Reports › Ledger
//
// The names come from GET /general-accounting/books/:id/ledgers (useBookLedgers, the switched-off ones included); the balances and
// the chart's order of the groups from ONE read of the trial balance as at `on` (GET /general-accounting/reports/trial-balance?book&
// to&all=1, through useReport, so another login's posting draws them again). The list is drawn once both are in, so it never reorders
// under the cursor; if the balances cannot be read the names are drawn without them, their groups A–Z, and the list says so. A login
// limited to some departments reads nothing here: the ledgers, their balances and the statements are the whole book's, which the server
// refuses it, so the list says so in its place (LedgerListClosed: "The ledger list isn't open to a department-limited login…",
// ledgerList.js gaLedgerAccess) and asks for none of them (final review, 2026-11-21). The rows and the moves are lib/general-accounting/
// ledgerList.js'; this file reads, draws and binds the keys. Rows are drawn once each (memo), so a key that moves the light redraws two.
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Search } from 'lucide-react';
import { useBookLedgers } from './LedgerPicker.jsx';
import { LoadNotice } from './ReportParts.jsx';
import CreateLedgerModal from './planning/CreateLedgerModal.jsx';
import Modal from './shell/GaDialog.jsx';
import { Kbd } from './shell/GaMenu.jsx';
import { gaShortDate } from './shell/model.js';
import useReport from './useReport.js';
import { gaOverlayOpen, useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../lib/general-accounting/keymatch.js';
import { gaLedgerAccess, gaLedgerListMove, gaLedgerListRows, gaLedgerMatches } from '../../lib/general-accounting/ledgerList.js';
import { gaFormatINR } from '../../lib/general-accounting/money.js';
import { gaLedgerPath } from '../../lib/general-accounting/reports.js';

const later = fn => setTimeout(fn, 0);
const squash = text => String(text ?? '').toLowerCase().replace(/\s+/g, '');

export default function LedgerList(props) {
  const access = gaLedgerAccess(props.book);
  return access.open ? <LedgerListOpen {...props} /> : <LedgerListClosed mode={props.mode} onClose={props.onClose} note={access.note} />;
}

// What stands in the list's place for a login limited to some departments: the note, on the page or in the dialog; nothing is read.
export function LedgerListClosed({ mode = 'page', onClose, note }) {
  const said = <p className="rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 px-4 py-6 text-center text-sm text-[#6E6E73]">{note}</p>;
  if (mode !== 'dialog') return said;
  return (
    <Modal open onClose={onClose} title="List of ledgers" icon={BookOpen} size="lg" keys={[{ key: gaKeyLabel('Esc'), label: 'Close' }]}>
      {said}
    </Modal>
  );
}

function LedgerListOpen({ book, can, on, from, to, mode = 'page', onOpen, onClose }) {
  const dialog = mode === 'dialog';
  const { ledgers, failed, reload, add } = useBookLedgers(book.id);
  const showBalances = !book.scoped;
  const tbUrl = showBalances && on ? `/general-accounting/reports/trial-balance?${new URLSearchParams({ book: String(book.id), to: on, all: '1' })}` : null;
  const { data: tb, failed: tbFailed, reload: reloadTb } = useReport(tbUrl);

  const [search, setSearch] = useState('');
  const query = useDeferredValue(search);
  const [litId, setLitId] = useState(null);         // the ledger lit; null: the first one listed
  const [creating, setCreating] = useState(null);   // the name the create form starts from, while it is open
  const rootRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const reveal = useRef(null);                       // the ledger to bring into view once it is lit (a key moved the light, or it was made)

  // The cursor starts in the search box, in the same commit as the box (as autoFocus would), so type-ahead lands in it; but without
  // scrolling the window, which autoFocus does: a list prepared during a switch is laid over the page on show, at the top, and that
  // page would scroll up to the box while the hold lasted (final review F8; the swap itself takes the window to the top).
  useLayoutEffect(() => { inputRef.current?.focus({ preventScroll: true }); }, []);

  const balances = useMemo(() => (tb ? new Map(tb.ledgers.map(l => [l.id, l.closing_paise])) : null), [tb]);
  const ready = ledgers != null && (!showBalances || tb != null || tbFailed);
  const rows = useMemo(() => (ready ? gaLedgerListRows(ledgers, { groupsInOrder: tb?.groups ?? [], balances, search: query, showBalances }) : []),
    [ready, ledgers, tb, balances, query, showBalances]);
  // The rows as drawn: each group with its ledgers, every ledger keeping its place in `rows` (what the light and the moves count in).
  const { sections, found } = useMemo(() => {
    const out = [];
    let n = 0;
    rows.forEach((row, index) => {
      if (row.kind === 'group') out.push({ head: row, items: [] });
      else if (out.length) { out[out.length - 1].items.push({ row, index }); n += 1; }
    });
    return { sections: out, found: n };
  }, [rows]);
  const at = useMemo(() => {
    if (litId != null) {
      const i = rows.findIndex(r => r.kind === 'ledger' && r.ledger.id === litId);
      if (i >= 0) return i;
    }
    return gaLedgerListMove(rows, -1, 'first');
  }, [rows, litId]);
  const lit = at >= 0 ? rows[at].ledger : null;

  // A new search starts at the top, its first ledger lit; then a ledger a key lit, or one just made, is brought into view.
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [query]);
  useEffect(() => {
    if (!lit || reveal.current !== lit.id) return;
    reveal.current = null;
    listRef.current?.querySelector(`[data-ga-row="${at}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [at, lit]);

  // A page is as many rows as the list shows, less one so the last stays in sight.
  const pageSize = () => {
    const list = listRef.current;
    const row = list?.querySelector('[data-ga-row]');
    return list && row && row.offsetHeight ? Math.max(1, Math.floor(list.clientHeight / row.offsetHeight) - 1) : 10;
  };
  const move = how => {
    const next = gaLedgerListMove(rows, at, how, pageSize());
    if (next < 0 || next === at) return;
    reveal.current = rows[next].ledger.id;
    setLitId(rows[next].ledger.id);
  };
  const typed = text => { setSearch(text); setLitId(null); };
  const clear = () => { typed(''); inputRef.current?.focus(); };

  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const open = useCallback(ledger => { if (ledger) openRef.current?.(ledger); }, []);

  // Alt+C: the create form, its name started from what was typed (unless that already names a ledger); the new one is lit, and the
  // search is cleared if it would hide it.
  const mayCreate = typeof can === 'function' && can('ledger');
  const startCreate = () => {
    const name = search.trim();
    const taken = (ledgers ?? []).some(l => String(l.name).trim().toLowerCase() === name.toLowerCase());
    setCreating(taken ? '' : name);
  };
  const made = ledger => {
    setCreating(null);
    add(ledger);
    if (!gaLedgerMatches(ledger, search)) setSearch('');
    reveal.current = ledger.id;
    setLitId(ledger.id);
    later(() => inputRef.current?.focus());
  };
  const dropped = () => { setCreating(null); later(() => inputRef.current?.focus()); };

  // The keys are live while the create form is shut and, on the page, while the keyboard is in the list (or nowhere) and no dialog is
  // over it: a date field of the page keeps its own arrows. Enter is the search box's (a Retry button keeps its own).
  const live = () => {
    if (creating != null) return false;
    if (dialog) return true;
    if (gaOverlayOpen()) return false;
    const el = document.activeElement;
    return !el || el === document.body || Boolean(rootRef.current?.contains(el));
  };
  const inSearch = () => { const el = document.activeElement; return !el || el === document.body || el === inputRef.current; };
  // Every printable key is the search box's: one typed while the keyboard is elsewhere in the list (a click on a group's name leaves
  // it nowhere) puts the cursor back in the box first, and lands there. A key some binding took (the shell's ?) is left alone.
  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => {
    const toSearch = e => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      if (typeof e.key !== 'string' || e.key.length !== 1 || !liveRef.current()) return;
      const el = document.activeElement;
      const input = inputRef.current;
      if (!input || el === input || (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '')))) return;
      input.focus();
    };
    window.addEventListener('keydown', toSearch, true);
    return () => window.removeEventListener('keydown', toSearch, true);
  }, []);
  useGaHotkeys([
    { key: 'Down', label: 'Next ledger', run: () => move('down'), when: live, inInputs: true },
    { key: 'Up', label: 'Previous ledger', run: () => move('up'), when: live, inInputs: true },
    { key: 'PageDown', label: 'A page down', run: () => move('pageDown'), when: live, inInputs: true },
    { key: 'PageUp', label: 'A page up', run: () => move('pageUp'), when: live, inInputs: true },
    { key: 'Ctrl+Home', label: 'First ledger', run: () => move('first'), when: live, inInputs: true },
    { key: 'Ctrl+End', label: 'Last ledger', run: () => move('last'), when: live, inInputs: true },
    { key: 'Enter', label: 'Open the ledger lit', run: () => open(lit), when: () => live() && inSearch() && lit != null, inInputs: true },
    { key: 'Alt+C', label: 'Create a ledger', run: startCreate, when: () => live() && mayCreate && ledgers != null, inInputs: true },
    ...(dialog ? [] : [{ key: 'Esc', label: 'Clear the search', run: clear, when: () => live() && search !== '', inInputs: true }]),
  ], { scope: 'List of ledgers' });

  const total = failed ? null : ledgers?.length ?? null;
  const subtitle = failed ? "The ledgers couldn't be loaded"
    : total == null ? 'Loading the ledgers…'
      : `${total} ${total === 1 ? 'ledger' : 'ledgers'}${showBalances ? ` · balances as on ${gaShortDate(on)}` : ''}`;
  const hints = [
    { key: '↑↓', label: 'Move' }, { key: gaKeyLabel('Enter'), label: 'Open' },
    ...(mayCreate ? [{ key: gaKeyLabel('Alt+C'), label: 'Create' }] : []),
    { key: gaKeyLabel('Esc'), label: dialog ? 'Close' : 'Clear the search' },
  ];
  const nothing = !ready ? (failed ? '' : 'Loading the ledgers…')
    : !ledgers.length ? (failed ? '' : `No ledgers in ${book.name} yet.${mayCreate ? ' Alt+C creates one.' : ''}`)
      : !rows.length ? `Nothing matches “${search.trim()}”.${mayCreate ? ' Alt+C creates it.' : ''}` : '';
  const listId = `ga-ledger-list-${mode}`;

  const body = (
    <div ref={rootRef} className="flex min-h-0 flex-col">
      {!dialog && (
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="flex items-center gap-2 text-sm font-bold text-[#1D1D1F]">
            <BookOpen size={16} aria-hidden className="text-[#0064D2]" />List of ledgers
          </h2>
          <span className="text-xs text-[#6E6E73]">{subtitle}</span>
        </div>
      )}
      <label className="flex h-11 items-center gap-2.5 rounded-2xl border border-[#1D1D1F]/[0.10] bg-white/85 px-3.5 transition-shadow focus-within:border-[#0064D2]/50 focus-within:ring-4 focus-within:ring-[#0064D2]/10">
        <Search size={16} aria-hidden className="shrink-0 text-[#86868B]" />
        <input ref={inputRef} value={search} maxLength={80} onChange={e => typed(e.target.value)}
          placeholder="Type a name, code, group or party" aria-label="Find a ledger" autoComplete="off" spellCheck={false}
          role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={lit ? `${listId}-${lit.id}` : undefined}
          className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-[#1D1D1F] outline-none placeholder:text-[#A1A1A6]" />
        {search.trim() !== '' && ready && total != null && <span className="shrink-0 text-xs tabular-nums text-[#86868B]">{found} of {total}</span>}
      </label>
      <div className="mt-3 empty:hidden">
        <LoadNotice failed={failed} shown={false} what="the ledgers" onRetry={reload} />
        <LoadNotice failed={tbFailed} shown={Boolean(tb)} what={tb ? 'the balances' : 'the balances, so the ledgers are listed without them'} onRetry={reloadTb} />
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label="Ledgers"
        className={`mt-2 overflow-y-auto overscroll-contain ${dialog ? 'max-h-[58vh]' : 'max-h-[62vh]'}`}>
        {sections.map(({ head, items }) => (
          <div key={`g${head.id}`} role="group" aria-label={`${head.name || 'No group'}, ${head.count}`}>
            <div aria-hidden className="sticky top-0 z-[1] flex items-center gap-2 bg-white/90 px-3 pb-1 pt-2.5 backdrop-blur-sm">
              <span className="truncate text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{head.name || 'No group'}</span>
              <span className="rounded-full bg-[#0064D2]/[0.08] px-1.5 text-[10px] font-semibold tabular-nums leading-4 text-[#0064D2]">{head.count}</span>
            </div>
            {items.map(({ row, index }) => (
              <LedgerRow key={row.ledger.id} row={row} index={index} on={index === at} id={`${listId}-${row.ledger.id}`}
                from={from} to={to} showBalances={showBalances} onOpen={open} />
            ))}
          </div>
        ))}
        {nothing && <p className="px-3 py-8 text-center text-sm text-[#6E6E73]">{nothing}</p>}
      </div>
      {!dialog && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[#1D1D1F]/[0.06] pt-3 text-xs text-[#6E6E73]">
          {hints.map(k => <span key={k.key} className="flex items-center gap-1.5"><Kbd>{k.key}</Kbd>{k.label}</span>)}
        </div>
      )}
      {creating != null && <CreateLedgerModal bookId={book.id} name={creating} onClose={dropped} onCreated={made} />}
    </div>
  );

  if (!dialog) return body;
  return (
    <Modal open onClose={onClose} title="List of ledgers" icon={BookOpen} subtitle={subtitle} size="lg" keys={hints}>
      {body}
    </Modal>
  );
}

// One ledger: its name (dimmed when switched off), its code, the linked party's name when that is not its own, and its closing balance
// (Dr or Cr; nothing when there is no figure). A link to its statement, which a plain click opens here (onOpen) and Ctrl+click elsewhere.
const LedgerRow = memo(function LedgerRow({ row, index, on, id, from, to, showBalances, onOpen }) {
  const { ledger, closing_paise: paise, off } = row;
  const party = ledger.party_name && squash(ledger.party_name) !== squash(ledger.name) ? ledger.party_name : null;
  const click = e => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen(ledger);
  };
  return (
    <a id={id} role="option" aria-selected={on} href={gaLedgerPath(ledger.id, from, to)} tabIndex={-1} data-ga-row={index} onClick={click}
      className={`flex scroll-mb-2 scroll-mt-10 items-center gap-3 rounded-xl px-3 py-[7px] text-sm transition-colors duration-100 focus:outline-none
        ${on ? 'bg-[#E1EFFF] shadow-[inset_3px_0_0_#0064D2,inset_0_0_0_1px_rgba(0,100,210,0.14)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
      <span className={`min-w-0 flex-1 truncate ${off ? 'text-[#A1A1A6]' : 'text-[#1D1D1F]'}`}>
        <span className="font-semibold">{ledger.name}</span>
        {ledger.code && <span className="ml-2 font-mono text-[11px] text-[#86868B]">{ledger.code}</span>}
        {party && <span className="ml-2 text-xs text-[#86868B]">{party}</span>}
      </span>
      {off && <span className="shrink-0 rounded-full bg-[#1D1D1F]/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Switched off</span>}
      {showBalances && <Balance paise={paise} dim={off} />}
    </a>
  );
});

function Balance({ paise, dim }) {
  const cell = 'w-40 shrink-0 text-right tabular-nums';
  if (paise == null) return <span className={cell} />;
  if (paise === 0) return <span className={`${cell} text-xs text-[#A1A1A6]`}>{gaFormatINR(0)}</span>;
  const text = gaFormatINR(paise, { drcr: true });
  return (
    <span className={`${cell} font-semibold ${dim ? 'text-[#A1A1A6]' : 'text-[#1D1D1F]'}`}>
      {text.slice(0, -3)} <span className="text-[11px] font-medium text-[#86868B]">{text.slice(-2)}</span>
    </span>
  );
}
