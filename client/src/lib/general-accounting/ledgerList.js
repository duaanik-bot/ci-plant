// The list of ledgers (design 2026-11-21 §C), the pure half: what components/general-accounting/LedgerList.jsx draws and how its lit
// row moves. PURE so the server's tests import it by relative path; no React, no DOM. Client code rules: no Object.hasOwn, no .at().
//
//   gaLedgerMatches(ledger, words)   whether every word (a list, or a typed text read as its words) is in the ledger's name, code, group
//                                    or linked party's name, in any case and any order.
//   gaLedgerListRows(ledgers, { groupsInOrder, balances, search, showBalances })
//                                    the rows: [{ kind: 'group', id, name, count } | { kind: 'ledger', ledger, closing_paise, off }].
//                                    Groups in the chart's order (`groupsInOrder`, the trial balance's groups, which come in that order;
//                                    a group it does not list goes after the listed ones, by name), each with the count of its rows;
//                                    ledgers A–Z inside their group, the switched-off ones (`off`) after the active ones. A search keeps
//                                    the ledgers it matches and drops a group left with none. `closing_paise` is the ledger's figure in
//                                    `balances` (a Map of ledger id to closing paise, debit positive), or null: when `showBalances` is
//                                    false (a login limited to some departments sees names only) or there is no figure for it.
//   gaLedgerListMove(rows, at, how, page = 10)
//                                    the row to light after a key: 'down' | 'up' | 'pageDown' | 'pageUp' (`page` ledgers at a time) |
//                                    'first' | 'last'. Only ledger rows are lit, the group rows are stepped over; it clamps at the ends;
//                                    -1 (nothing lit) starts at the first ledger. -1 when there is no ledger to light.
//   gaLedgerAccess(book)             { open, note }: whether the login reads the book's ledgers here, and what is said in their place.

const lower = text => String(text ?? '').toLowerCase();

// The list of ledgers (GET /general-accounting/books/:id/ledgers), their balances and a ledger's statement are the whole book's, and the
// server refuses them to a login limited to some departments (gaRequire's default) — so a book the login sees only some departments of
// (`book.scoped`) gets this note in their place and asks the server nothing: no refusal toast, no "couldn't be loaded" (final review,
// 2026-11-21).
export const GA_LEDGERS_SCOPED_NOTE = "The ledger list isn't open to a department-limited login: it covers the whole book.";
export function gaLedgerAccess(book) {
  const scoped = Boolean(book && book.scoped);
  return { open: !scoped, note: scoped ? GA_LEDGERS_SCOPED_NOTE : null };
}
const wordsOf = text => lower(text).split(/\s+/).filter(Boolean);
const byName = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

export function gaLedgerMatches(ledger, words) {
  const list = typeof words === 'string' ? wordsOf(words) : (words || []).map(lower).filter(Boolean);
  if (!list.length) return true;
  if (!ledger) return false;
  const hay = [ledger.name, ledger.code, ledger.group_name, ledger.party_name].map(lower).join('\n');
  return list.every(w => hay.includes(w));
}

export function gaLedgerListRows(ledgers, { groupsInOrder = [], balances = null, search = '', showBalances = true } = {}) {
  const words = wordsOf(search);
  const chart = new Map();                         // group id -> { at: its place in the chart, name }
  (groupsInOrder || []).forEach((g, i) => { if (g && !chart.has(g.id)) chart.set(g.id, { at: i, name: g.name }); });
  const groups = new Map();
  for (const ledger of ledgers || []) {
    if (!ledger || !gaLedgerMatches(ledger, words)) continue;
    const id = ledger.group_id ?? null;
    if (!groups.has(id)) groups.set(id, { id, name: ledger.group_name || chart.get(id)?.name || '', ledgers: [] });
    groups.get(id).ledgers.push(ledger);
  }
  const listed = id => chart.has(id);
  const inChart = [...groups.values()].sort((a, b) => {
    if (listed(a.id) !== listed(b.id)) return listed(a.id) ? -1 : 1;
    if (listed(a.id)) return chart.get(a.id).at - chart.get(b.id).at;
    return byName.compare(a.name, b.name) || String(a.id).localeCompare(String(b.id));
  });
  const figure = id => {
    if (!showBalances || !balances) return null;
    const v = balances.get(id);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  const rows = [];
  for (const group of inChart) {
    const off = l => l.active === false;
    group.ledgers.sort((a, b) => (off(a) - off(b)) || byName.compare(String(a.name ?? ''), String(b.name ?? '')) || (a.id - b.id));
    rows.push({ kind: 'group', id: group.id, name: group.name, count: group.ledgers.length });
    for (const ledger of group.ledgers) rows.push({ kind: 'ledger', ledger, closing_paise: figure(ledger.id), off: off(ledger) });
  }
  return rows;
}

export function gaLedgerListMove(rows, at, how, page = 10) {
  const lit = [];
  (rows || []).forEach((r, i) => { if (r && r.kind === 'ledger') lit.push(i); });
  if (!lit.length) return -1;
  const last = lit.length - 1;
  if (how === 'first') return lit[0];
  if (how === 'last') return lit[last];
  if (typeof at !== 'number' || at < 0) return lit[0];
  const here = Math.min(at, rows.length - 1);
  // where `here` sits among the ledger rows: on one (its place), or on a group row (between the one above and the one below)
  const above = lit.filter(i => i < here).length;
  const onLedger = rows[here] && rows[here].kind === 'ledger';
  const step = Math.max(1, Math.floor(Number(page) || 10));
  const clamp = n => lit[Math.min(last, Math.max(0, n))];
  if (how === 'down') return clamp(onLedger ? above + 1 : above);
  if (how === 'up') return clamp(above - 1);
  if (how === 'pageDown') return clamp((onLedger ? above : above - 1) + step);
  if (how === 'pageUp') return clamp(above - step);
  return onLedger ? here : clamp(above);
}
