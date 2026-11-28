// CommandPalette: Go To (Alt+G), Switch To (Ctrl+G) and Find (Alt+F) — S9, master design §3 and §5.
//
//   Go To      every screen, report, voucher type, master, Setup tab, menu and action (shell/model.js gaPaletteEntries), matched
//              loosely as you type ("tb" finds Trial Balance, "bal sh" the Balance Sheet), and below them the book's records that
//              match. What is opened is put on top of this screen: Esc comes back to it.
//   Switch To  the same list; what is opened takes this screen's place in the history, as Tally's Switch To closes the screen it
//              leaves.
//   Find       the book's records first: parties by name, GSTIN or PAN, ledgers, vouchers by number, reference, narration or amount,
//              bills by reference or amount, documents by name (GET /general-accounting/search: a login limited to some
//              departments finds only theirs).
//
// Up and Down walk the list, Enter opens, Esc closes. The records are asked for a moment after typing stops, and only the newest
// answer is shown; one that could not be fetched says so, and the screens and actions above it still work.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../../api.js';
import Modal from './GaDialog.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaOpenState } from '../../../lib/general-accounting/screens.js';
import { Kbd } from './GaMenu.jsx';
import { GA_SEARCH_GROUPS, gaPaletteEntries, gaPaletteMatches, gaSearchLink, gaShortDate } from './model.js';
import { useGaShell } from './context.js';

const TITLES = { goto: 'Go To', switch: 'Switch To', find: 'Find' };
const HINTS = {
  goto: 'A screen, report, voucher, master or action — or a ledger, party, voucher number, amount…',
  switch: 'Switch to a screen, report or record (this screen closes)',
  find: 'A party (name, GSTIN, PAN), ledger, voucher (number, reference, narration, amount), bill or document',
};
const WAIT_MS = 220;

// One line of a record, for the list.
function recordLine(kind, row) {
  if (kind === 'vouchers') {
    const what = `${row.number || (row.status === 'draft' ? 'Draft' : row.status === 'submitted' ? 'Awaiting approval' : '—')} · ${gaTypeLabel(row.voucher_type)}`;
    return { title: what, sub: [gaShortDate(row.voucher_date), gaFormatINR(row.total_paise), row.reference, row.narration].filter(Boolean).join(' · '),
      tag: row.reversed ? 'Reversed' : row.status === 'posted' ? null : row.status === 'draft' ? 'Draft' : 'Waiting' };
  }
  if (kind === 'parties') return { title: row.name, sub: [row.gstin, row.pan, row.group_name, row.party_name && row.party_name !== row.name ? row.party_name : null].filter(Boolean).join(' · '), tag: row.active ? null : 'Off' };
  if (kind === 'ledgers') return { title: row.name, sub: [row.code, row.group_name].filter(Boolean).join(' · '), tag: row.active ? null : 'Off' };
  if (kind === 'bills') return { title: row.bill_ref, sub: [row.ledger_name, row.side === 'receivable' ? 'receivable' : 'payable', `${gaFormatINR(row.owed_paise)} owed of ${gaFormatINR(row.amount_paise)}`, row.due_date ? `due ${gaShortDate(row.due_date)}` : null].filter(Boolean).join(' · '), tag: row.status === 'open' ? null : row.status };
  if (kind === 'documents') return { title: row.file_name, sub: [row.kind, row.status, row.uploaded_by].filter(Boolean).join(' · '), tag: null };
  return { title: String(row.id), sub: '', tag: null };
}

export default function CommandPalette({ mode = 'goto', book, can, onClose }) {
  const navigate = useNavigate();
  const shell = useGaShell();
  const [text, setText] = useState('');
  const [records, setRecords] = useState(null);     // the search answer, or null
  const [failed, setFailed] = useState(false);
  const [lit, setLit] = useState(0);
  const asked = useRef(0);
  const listRef = useRef(null);
  const entries = useMemo(() => gaPaletteEntries(), []);

  // The records, a moment after typing stops; the newest answer only.
  useEffect(() => {
    const q = text.trim();
    if (q.length < 2 && !/^[₹0-9]/.test(q)) { setRecords(null); setFailed(false); return undefined; }
    const ask = ++asked.current;
    const timer = setTimeout(() => {
      api.get(`/general-accounting/search?${new URLSearchParams({ book: String(book.id), q, limit: mode === 'find' ? '8' : '5' })}`)
        .then(answer => { if (ask === asked.current) { setRecords(answer); setFailed(false); } })
        .catch(() => { if (ask === asked.current) { setRecords(null); setFailed(true); } });
    }, WAIT_MS);
    return () => clearTimeout(timer);
  }, [text, book.id, mode]);

  // The list: in Go To and Switch To the screens and actions first, then the records; in Find the records alone (and, when nothing
  // is typed yet, nothing at all: Find is for records).
  const rows = useMemo(() => {
    const out = [];
    if (mode !== 'find' || text.trim()) {
      const matches = mode === 'find' ? [] : gaPaletteMatches(entries, text, { can, canExport: book.can_export, limit: text.trim() ? 12 : 40 });
      for (const entry of matches) out.push({ id: entry.id, group: entry.kind, entry, title: entry.label, sub: entry.hint ?? '', key: entry.key ?? '' });
    }
    if (records) {
      for (const g of GA_SEARCH_GROUPS) {
        for (const row of records[g.kind] ?? []) {
          const line = recordLine(g.kind, row);
          out.push({ id: `${g.kind}:${row.id}`, group: g.label, link: gaSearchLink(g.kind, row), ...line });
        }
      }
    }
    return out;
  }, [mode, text, entries, can, book.can_export, records]);

  useEffect(() => { setLit(0); }, [text, mode]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-ga-row="${lit}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [lit]);

  const open = row => {
    if (!row) return;
    onClose();
    // Switch To opens the pick in place of this screen (replace), and says so (gaOpenState), as the shell's open() does: a switch the
    // person started, which Esc cancels (review M1).
    const replace = mode === 'switch';
    if (row.entry) shell.openItem(row.entry, { replace });
    else if (row.link) navigate(row.link, { replace, state: replace ? gaOpenState() : undefined });
  };

  const onKeyDown = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setLit(i => Math.min(rows.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setLit(i => Math.max(0, i - 1)); }
    else if (e.key === 'PageDown' || (e.key === 'End' && e.ctrlKey)) { e.preventDefault(); setLit(rows.length - 1); }
    else if (e.key === 'PageUp' || (e.key === 'Home' && e.ctrlKey)) { e.preventDefault(); setLit(0); }
    else if (e.key === 'Enter') { e.preventDefault(); open(rows[Math.min(lit, rows.length - 1)]); }
  };

  const searching = text.trim().length >= 2 && !records && !failed;
  const more = records ? GA_SEARCH_GROUPS.filter(g => records.more?.[g.kind]).map(g => g.label.toLowerCase()) : [];
  let lastGroup = null;

  return (
    <Modal open wide onClose={onClose} title={`${TITLES[mode]} · ${book.name}`}>
      <input autoFocus value={text} maxLength={100} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown}
        placeholder={HINTS[mode]} aria-label={TITLES[mode]}
        className="h-11 w-full rounded-2xl border border-[#1D1D1F]/[0.10] bg-white/80 px-4 text-[15px] text-[#1D1D1F] outline-none placeholder:text-[#A1A1A6] focus:border-[#0064D2]/50 focus:ring-4 focus:ring-[#0064D2]/10" />
      <div ref={listRef} role="listbox" aria-label="Results" className="mt-3 max-h-[56vh] overflow-y-auto">
        {rows.map((row, index) => {
          const heading = row.group !== lastGroup ? row.group : null;
          lastGroup = row.group;
          const on = index === Math.min(lit, rows.length - 1);
          return (
            <div key={row.id}>
              {heading && <div className="mt-2 px-3 pb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{heading}</div>}
              <button type="button" role="option" aria-selected={on} data-ga-row={index} onMouseEnter={() => setLit(index)} onClick={() => open(row)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors duration-150
                  ${on ? 'bg-[#E1EFFF] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.18)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-[#1D1D1F]">{row.title}</span>
                  {row.sub && <span className="block truncate text-xs text-[#6E6E73] tabular-nums">{row.sub}</span>}
                </span>
                {row.tag && <span className="rounded-full bg-[#1D1D1F]/[0.06] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#6E6E73]">{row.tag}</span>}
                {row.key && <Kbd>{gaKeyLabel(row.key)}</Kbd>}
              </button>
            </div>
          );
        })}
        {!rows.length && (
          <p className="px-3 py-6 text-center text-sm text-[#6E6E73]">
            {mode === 'find' && !text.trim() ? 'Type a name, a GSTIN or PAN, a voucher number, a reference or an amount.'
              : searching ? 'Searching…' : failed ? "The search couldn't reach the server. Screens and actions still work." : 'Nothing matches.'}
          </p>
        )}
        {!!rows.length && failed && <p className="px-3 pt-2 text-xs text-[#B81F16]">The records couldn't be searched just now; the screens above still open.</p>}
        {!!rows.length && searching && <p className="px-3 pt-2 text-xs text-[#86868B]">Searching the book…</p>}
        {records?.scoped && <p className="px-3 pt-2 text-xs text-[#86868B]">This login sees its own departments' vouchers, and the bills and documents tied to them.</p>}
        {more.length > 0 && <p className="px-3 pt-2 text-xs text-[#86868B]">More {more.join(', ')} match: type more to narrow it.</p>}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#1D1D1F]/[0.06] pt-3 text-xs text-[#6E6E73]">
        <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> move</span>
        <span><Kbd>Enter</Kbd> open</span>
        <span><Kbd>Esc</Kbd> close</span>
        <span className="ml-auto">{mode === 'switch' ? 'Switch To closes this screen' : mode === 'goto' ? 'Esc on the next screen comes back here' : ''}</span>
      </div>
    </Modal>
  );
}
