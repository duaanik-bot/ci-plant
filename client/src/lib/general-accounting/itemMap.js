// Migration › Items, its rows and its moves (design 2026-11-27 §8.5; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md
// Task 8). PURE: the screen (components/general-accounting/intake/MigrationItems.jsx) reads GET /general-accounting/migration/items and
// draws what this lays out.
//
// The list is flat: each Tally item's row, then its candidates (the proposal's, or what the search found for it), so ↑/↓ walk a row's
// candidates and then the next row, Enter takes the lit one and lights the next row, and PageUp/PageDown move ten rows (not entries).
//
// Pure ESM, no React, no DOM: the server tests import it by relative path. Own-property checks are hasOwnProperty.call, never
// Object.hasOwn (the ERP's browser baseline).

// The entries: [{ kind: 'row', key, row } | { kind: 'candidate', key, candidate }], `key` the row's source_key. `found` ({ key,
// candidates }) stands in for that row's candidates: what the search box found for it.
export function gaItemFlat(view, { found = null } = {}) {
  const out = [];
  for (const row of view?.rows ?? []) {
    out.push({ kind: 'row', key: row.source_key, row });
    const list = found && found.key === row.source_key ? (found.candidates ?? []) : (row.proposal?.candidates ?? []);
    for (const candidate of list) out.push({ kind: 'candidate', key: row.source_key, candidate });
  }
  return out;
}

// The row an entry belongs to, as an index into the rows alone.
const rowIndexes = flat => flat.reduce((acc, e, i) => (e.kind === 'row' ? [...acc, i] : acc), []);
function rowNumberOf(flat, at) {
  let n = -1;
  for (let i = 0; i <= at && i < flat.length; i += 1) if (flat[i].kind === 'row') n += 1;
  return Math.max(n, 0);
}

// Where a key moves the light: 'Down' and 'Up' one entry; 'PageDown' and 'PageUp' ten rows (to the row itself); 'Home' the first entry,
// 'End' the last row. -1 when there is nothing to light.
export function gaItemMove(flat, at, key) {
  if (!flat?.length) return -1;
  const here = Math.max(0, Math.min(Number.isInteger(at) ? at : 0, flat.length - 1));
  const rows = rowIndexes(flat);
  switch (key) {
    case 'Down': return Math.min(here + 1, flat.length - 1);
    case 'Up': return Math.max(here - 1, 0);
    case 'Home': return 0;
    case 'End': return rows[rows.length - 1] ?? flat.length - 1;
    case 'PageDown': return rows[Math.min(rowNumberOf(flat, here) + 10, rows.length - 1)];
    case 'PageUp': return rows[Math.max(rowNumberOf(flat, here) - 10, 0)];
    default: return here;
  }
}

// What Enter takes at an entry: a candidate as the item's match; on a row, its proposal's best when it proposes a match. Answers the body
// of PUT /general-accounting/migration/items/choice (less book_id), or null.
export function gaItemTake(flat, at) {
  const e = flat?.[at];
  if (!e) return null;
  const c = e.kind === 'candidate' ? e.candidate : (e.row?.proposal?.decision === 'match' ? e.row.proposal.best : null);
  if (!c || !c.source || !Number.isInteger(c.id)) return null;
  return { source_key: e.key, decision: 'match', item_source: c.source, item_id: c.id };
}

// The next row after the row an entry belongs to (the last row stays where it is).
export function gaItemNextRow(flat, at) {
  const rows = rowIndexes(flat ?? []);
  if (!rows.length) return -1;
  const n = rowNumberOf(flat, at);
  return rows[Math.min(n + 1, rows.length - 1)];
}

// The row an entry belongs to (its object), or null.
export function gaItemRowAt(flat, at) {
  const e = flat?.[at];
  if (!e) return null;
  if (e.kind === 'row') return e.row;
  for (let i = at; i >= 0; i -= 1) if (flat[i].kind === 'row') return flat[i].row;
  return null;
}

// A saved choice put on its row without reading the view again (final review M8: a real book's view runs to thousands of rows): the same view
// with that row's choice replaced, and the counts worked out again by the server's rule (ga-mig-items.js gaMigItemCounts). The rows keep
// their order until the view is read again. The view as it was when no row has that key.
export function gaItemPatchChoice(view, key, choice) {
  const at = (view?.rows ?? []).findIndex(r => r.source_key === key);
  if (at < 0) return view;
  const rows = view.rows.slice();
  rows[at] = { ...rows[at], choice };
  const counts = { doubtful: 0, none: 0, confident: 0, unchecked: 0, checked: 0, total: rows.length };
  for (const r of rows) {
    if (r.choice?.checked) counts.checked += 1;
    else {
      if (r.choice) counts.unchecked += 1;
      counts[r.proposal.grade] += 1;
    }
  }
  return { ...view, rows, counts };
}

// How many choices Ctrl+Enter would check (the server's own rule, gaMigConfirmConfident): rows whose proposal is a confident match and
// that nobody has checked, with no choice or an unchecked match of the same item.
export function gaItemConfirmable(view) {
  let n = 0;
  for (const r of view?.rows ?? []) {
    const p = r.proposal;
    if (!(p?.grade === 'confident' && p.decision === 'match' && p.best)) continue;
    const c = r.choice;
    if (!c || (!c.checked && c.decision === 'match' && c.target?.source === p.best.source && c.target?.id === p.best.id)) n += 1;
  }
  return n;
}
