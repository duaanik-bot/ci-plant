// The Gateway's arrows (design 2026-11-21 §A), PURE so the server's tests import it by relative path. The Gateway draws its first
// sections (Masters · Transactions · Utilities · Reports) as columns side by side and the rest (General Accounting) as a row of tiles
// under them; its items are one list in that order, as Tally's Gateway is.
//
//   gaColumnNeighbour([3, 2, 4, 7, 7], 2, 'right', { rowFrom: 4 })   → 4
//
//   groupSizes  how many items each section draws, in order (only the items this login sees)
//   index       the item lit, in that single list
//   dir         'up' | 'down': the item before or after in the single list, clamped at its ends — so the foot of one column goes on
//               to the head of the next, as Tally's list does;
//               'left' | 'right': in a column, the same row of the column beside, clamped to that column's last item (a column with
//               nothing in it is stepped over), and nothing beyond the first or the last column; in a row of tiles (a section at
//               `rowFrom` or after), the tile before or after, clamped at the row's ends.
//   rowFrom     the first section drawn as a row of tiles; left out, every section is a column.
// Answers the index to light: `index` itself (clamped into the list) when there is nowhere to go, and 0 for a Gateway with nothing.
// No React, no DOM. Client code rules: no Object.hasOwn, no .at().
export function gaColumnNeighbour(groupSizes, index, dir, { rowFrom } = {}) {
  const sizes = (Array.isArray(groupSizes) ? groupSizes : []).map(n => Math.max(0, Math.floor(Number(n) || 0)));
  const total = sizes.reduce((sum, n) => sum + n, 0);
  if (total === 0) return 0;
  const at = Math.min(total - 1, Math.max(0, Math.floor(Number(index) || 0)));
  if (dir === 'up') return Math.max(0, at - 1);
  if (dir === 'down') return Math.min(total - 1, at + 1);
  if (dir !== 'left' && dir !== 'right') return at;

  const starts = [];
  sizes.reduce((start, n) => { starts.push(start); return start + n; }, 0);
  let group = 0;
  while (at >= starts[group] + sizes[group]) group += 1;
  const step = dir === 'right' ? 1 : -1;
  const columns = rowFrom == null ? sizes.length : Math.min(sizes.length, Math.max(0, Math.floor(Number(rowFrom) || 0)));

  if (group >= columns) {
    const next = at + step;
    return next >= starts[group] && next < starts[group] + sizes[group] ? next : at;
  }
  const row = at - starts[group];
  for (let g = group + step; g >= 0 && g < columns; g += step) {
    if (sizes[g] > 0) return starts[g] + Math.min(row, sizes[g] - 1);
  }
  return at;
}
