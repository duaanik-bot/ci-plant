// General Accounting — the financial statements (design 2026-11-20 §8.6; MASTER design §4 rows A, B11, B12, B13, B49, B50, B51):
// the profit and loss account and the balance sheet in Tally's group layout and in the Schedule III (companies) and ICAI
// non-corporate formats, their comparatives and their month-on-month columns, the cash flow (direct and indirect), the general
// ledger, the registers (day book, sales, purchase, journal, notes) and the ratios. The Reports, overview and exports slice (S6).
// Its other halves: ga-reports-ext-desk.js (the overview, the cash-flow projection, the tax-audit exceptions, the letterhead),
// ga-reports-ext-store.js (saved views, overview tiles, statement mappings, closing stock) and ga-reports-ext-export.js (CSV,
// Excel, the audit pack and the book export).
//
// Everything here only reads, through the pool (q / one): no transaction, no lock, nothing written. The route has asked
// gaRequire who may read, for the book, BEFORE it calls in here.
//
// What every statement keeps to (the rules of ga-reports.js, the trial balance's, and three of its own):
//   • Only a POSTED voucher counts. A reversed original and its reversal are both posted, so the pair nets to nothing.
//   • Money is whole paise (gaToPaise, once, on each figure the SQL hands over). Ledger sums are SQL's, on NUMERIC; what JS adds up
//     is integers, which are exact far beyond any book.
//   • A balance is signed debit less credit. A statement shows a figure on the side it belongs to: an income or a liability credit-
//     positive, an expense or an asset debit-positive.
//   • THE OPENING VOUCHER IS THE OPENING POSITION, NEVER MOVEMENT. Its lines (and a reversal of it) are kept apart from what happened
//     in a period: they are part of the balances a period starts from, and of the balance sheet, but never a period's income,
//     expense or cash flow. The Opening voucher of books that begin part-way through a financial year carries that year's
//     profit-and-loss balances up to then (from Tally); a period that starts on or before the day the books begin, in that year, shows
//     them apart, as "carried in with the opening balances", and the year to date with them.
//   • The current year's profit is carried to reserves: the balance sheet shows every income and expense ledger's balance not yet
//     closed into the Profit & Loss A/c, split into what this financial year earned and what earlier years left unclosed, so the two
//     sides agree to the paisa without a closing entry.
//   • A YEAR-END CLOSING JOURNAL IS NEVER A PERIOD'S PROFIT. The journals the Core slice (S8) posts to close a year (source_type
//     'yearend'), and any reversal of one, are left out of every profit-and-loss figure — the statement, its columns, the ratios, the
//     Overview's profit and the indirect cash flow — or the year they close would show nothing. The balance sheet and an as-at trial
//     balance keep them: they are what moved the year's profit into the Profit & Loss A/c or the capital.
//   • Closing stock is the balance of the Stock-in-Hand ledgers, which a closing-stock journal (ga-reports-ext-store.js) brings to
//     the value a person entered. Tally's layout shows it as Opening Stock and Closing Stock in the Trading account; the ledger that
//     takes the change (Changes in Inventories) is then left out of its group, and any other movement on the stock ledgers is shown
//     on its own line, so the net profit is always the ledgers' own.
//
// A statement of several columns (a comparative, month-on-month) reads each column in its own statement: each column is one
// snapshot of the books. The group tree comes with the figures, in the same statement, so a column's groups and ledgers agree.

import { q, one } from './db.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { GA_BANK_CASH_GROUPS, GA_PARTY_GROUPS } from './ga-groups.js';
import { GA_VOUCHER_TYPES } from './ga-rules.js';
import { gaFyOf, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';

export const GA_EXT_COLS_MAX = 13;            // columns a statement takes: a year of months and a total, or a comparative
const GA_GL_MAX_ENTRIES = 20000;              // lines the general ledger sends in one answer; past it, it says so
const GA_REGISTER_MAX = 5000;                 // vouchers a register sends in one answer
const GA_AGAINST_MAX = 3;                     // other ledgers an entry names before it says there are more

// The system groups the statements look for by name. System groups are never renamed (ruling R19), so the name is their identity.
export const GA_STOCK_GROUP = 'Stock-in-Hand';
export const GA_CASH_IN_HAND = 'Cash-in-Hand';
export const GA_LOANS_GROUP = 'Loans (Liability)';
export const GA_PL_SYSTEM_GROUP = 'Profit & Loss';
export const GA_CHANGE_LINE = 'changes_in_inventories';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const pad = n => String(n).padStart(2, '0');

// ── What was asked ───────────────────────────────────────────────────────────────────────────────────────────────

// An optional day: absent, null or '' is none, anything else a real day written YYYY-MM-DD.
export function gaExtDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !gaIsValidDate(value)) {
    throw gaError(400, 'GA_BAD_DATE', `${field} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  }
  return value;
}

// The days a report runs between, both included. `needFrom` / `needTo` make an end required.
export function gaExtRange(from, to, { needFrom = false, needTo = true } = {}) {
  const range = { from: gaExtDate(from, 'from'), to: gaExtDate(to, 'to') };
  if (needTo && range.to === null) throw gaBad('Say which date the report runs to.', 'to');
  if (needFrom && range.from === null) throw gaBad('Say which date the report runs from.', 'from');
  if (range.from !== null && range.to !== null && range.from > range.to) throw gaBad('The start date comes after the end date.', 'from');
  return range;
}

// One word of a few, or the fallback when nothing is said. Looked up in a list, so 'constructor' is no word.
export function gaExtChoice(value, allowed, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) throw gaBad(`${field} must be one of: ${allowed.join(', ')}.`, field);
  return value;
}

// The dimension filter: dim=<dimension id>:<value id>, the lines tagged with that value. None is null.
export function gaExtDimFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = typeof value === 'string' ? /^([0-9]{1,10}):([0-9]{1,10})$/.exec(value) : null;
  const dimension = m ? gaIdOf(m[1]) : null;
  const dimValue = m ? gaIdOf(m[2]) : null;
  if (dimension == null || dimValue == null) throw gaBad('dim is a dimension id and a value id, like dim=4:17.', 'dim');
  return { [String(dimension)]: dimValue };
}

// ── Days ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Dates are 'YYYY-MM-DD' text, worked on as UTC days so no clock or zone moves them. PURE.

const utcOf = day => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const dayOfUtc = t => { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
export const gaAddDays = (day, n) => dayOfUtc(utcOf(day) + n * 86400000);
export const gaDaysIn = (from, to) => Math.round((utcOf(to) - utcOf(from)) / 86400000) + 1;
export const gaMonthEnd = day => { const [y, m] = day.split('-').map(Number); return dayOfUtc(Date.UTC(y, m, 0)); };
const gaMonthStart = day => `${day.slice(0, 8)}01`;
export function gaAddMonths(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`;
}

// How many whole calendar months a period is (from the 1st of a month to the last day of a month), or null when it is not.
export function gaWholeMonths(from, to) {
  if (from.slice(8) !== '01' || gaMonthEnd(to) !== to) return null;
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  const n = (ty - fy) * 12 + (tm - fm) + 1;
  return n >= 1 ? n : null;
}

// The period a comparative sets beside [from, to]. The previous YEAR is the same days a year earlier (29 February becomes the
// 28th). The previous PERIOD is the same number of whole months just before when the period is whole months (February is set
// beside January, a quarter beside the quarter before, a financial year beside the year before), and otherwise the same number of
// days just before. PURE.
export function gaComparePeriod(from, to, compare) {
  if (compare === 'previous_year') return { from: gaAddMonths(from, -12), to: gaMonthEnd(to) === to ? gaMonthEnd(gaAddMonths(to, -12)) : gaAddMonths(to, -12) };
  if (compare === 'previous_period') {
    const months = gaWholeMonths(from, to);
    if (months) return { from: gaAddMonths(from, -months), to: gaAddDays(from, -1) };
    const n = gaDaysIn(from, to);
    const end = gaAddDays(from, -1);
    return { from: gaAddDays(end, -(n - 1)), to: end };
  }
  return null;
}

// The calendar months a period covers, each clipped to the period: month-on-month columns. PURE.
export function gaMonthsBetween(from, to) {
  const out = [];
  for (let start = from; start <= to; start = gaAddMonths(gaMonthStart(start), 1)) {
    const end = gaMonthEnd(start) < to ? gaMonthEnd(start) : to;
    out.push({ from: start, to: end });
    if (out.length > 240) break;
  }
  return out;
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const gaDayLabel = day => `${Number(day.slice(8))} ${MONTH_LABELS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;

// A column's heading: 'Jan 2027' for a whole month, 'FY 2026-27' for a whole financial year, else the two days. As at a day for a
// balance sheet. PURE.
export function gaColumnLabel({ from = null, to }) {
  if (from == null) return `As at ${gaDayLabel(to)}`;
  if (gaWholeMonths(from, to) === 1) return `${MONTH_LABELS[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`;
  const fy = gaFyOf(from);
  if (from === fy.start && to === fy.end) return `FY ${fy.label}`;
  return from === to ? gaDayLabel(from) : `${gaDayLabel(from)} – ${gaDayLabel(to)}`;
}

// The columns a columnar report was asked for: cols=FROM:TO,FROM:TO (a period each) or, for a balance sheet, cols=TO,TO (a day
// each); or mode=monthly with from and to, every month between. At most GA_EXT_COLS_MAX. PURE.
export function gaExtColumns({ cols, mode, from, to }, { asAt = false } = {}) {
  if (mode === 'monthly') {
    const range = gaExtRange(from, to, { needFrom: true });
    const months = gaMonthsBetween(range.from, range.to);
    if (months.length > GA_EXT_COLS_MAX) throw gaBad(`At most ${GA_EXT_COLS_MAX} columns: choose a shorter period.`, 'to');
    return asAt ? months.map(m => ({ from: null, to: m.to })) : months;
  }
  if (mode !== undefined && mode !== null && mode !== '') throw gaBad('mode must be monthly, or left out.', 'mode');
  const parts = typeof cols === 'string' ? cols.split(',').map(s => s.trim()).filter(Boolean) : [];
  if (!parts.length) throw gaBad('Say which columns: cols=FROM:TO,FROM:TO, or mode=monthly with from and to.', 'cols');
  if (parts.length > GA_EXT_COLS_MAX) throw gaBad(`At most ${GA_EXT_COLS_MAX} columns.`, 'cols');
  return parts.map(part => {
    const [a, b] = part.split(':');
    if (asAt) {
      if (b !== undefined) throw gaBad('A balance sheet column is one day: cols=2027-01-31,2027-02-28.', 'cols');
      return { from: null, to: gaExtRange(null, a).to };
    }
    if (b === undefined) throw gaBad('A column is a period: cols=2027-01-01:2027-01-31.', 'cols');
    const range = gaExtRange(a, b, { needFrom: true });
    return { from: range.from, to: range.to };
  });
}

// ── The figures ──────────────────────────────────────────────────────────────────────────────────────────────────

// $1 book, $2 from (or NULL), $3 to, $4 a dimension filter (jsonb, the lines whose dims hold it) or NULL, $5 a scope (text[] of
// dimension value ids: the lines tagged with any of them) or NULL.
//   p      every posted line of the book dated up to $3 that passes the filter, and whether its voucher is the Opening voucher
//          or a reversal of it
//   fig    each ledger of the book: `before`, its balance from the lines dated before $2; `ov`, the Opening voucher's lines dated
//          from $2 on; `ye`, the year-end closing journals' lines dated from $2 on (source_type 'yearend', S8, and any reversal of
//          one); `dr` and `cr`, every other line dated from $2 on; `opening_all`, every Opening voucher line up to $3
// with the book's groups, the day its books begin, the date of its live Opening voucher and the ledgers that take the change in
// closing stock, all in the one statement.
const GA_FIG_SQL = `
WITH p AS (
  SELECT ln.ledger_id, ln.debit, ln.credit, v.voucher_date,
         (v.voucher_type = 'opening' OR COALESCE(o.voucher_type = 'opening', false)) AS is_opening,
         (COALESCE(v.source_type = 'yearend', false) OR COALESCE(o.source_type = 'yearend', false)) AS is_yearend
    FROM ga_voucher_lines ln
    JOIN ga_vouchers v ON v.id = ln.voucher_id
    LEFT JOIN ga_vouchers o ON o.id = v.reversal_of_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $3::text
     AND ($4::jsonb IS NULL OR ln.dims @> $4::jsonb)
     AND ($5::text[] IS NULL OR EXISTS (SELECT 1 FROM jsonb_each_text(ln.dims) d WHERE d.value = ANY($5::text[])))
),
fig AS (
  SELECT l.id, l.group_id, l.name, l.code, l.cash_flow_class, l.report_line, l.tax_role, l.party_type, l.is_system, l.active, l.tags,
         COALESCE(SUM(p.debit - p.credit) FILTER (WHERE $2::text IS NOT NULL AND p.voucher_date < $2::text), 0) AS before,
         COALESCE(SUM(p.debit - p.credit) FILTER (WHERE ($2::text IS NULL OR p.voucher_date >= $2::text) AND p.is_opening), 0) AS ov,
         COALESCE(SUM(p.debit - p.credit) FILTER (WHERE ($2::text IS NULL OR p.voucher_date >= $2::text) AND p.is_yearend AND NOT p.is_opening), 0) AS ye,
         COALESCE(SUM(p.debit) FILTER (WHERE ($2::text IS NULL OR p.voucher_date >= $2::text) AND NOT p.is_opening AND NOT p.is_yearend), 0) AS dr,
         COALESCE(SUM(p.credit) FILTER (WHERE ($2::text IS NULL OR p.voucher_date >= $2::text) AND NOT p.is_opening AND NOT p.is_yearend), 0) AS cr,
         COALESCE(SUM(p.debit - p.credit) FILTER (WHERE p.is_opening), 0) AS opening_all
    FROM ga_ledgers l
    LEFT JOIN p ON p.ledger_id = l.id
   WHERE l.book_id = $1
   GROUP BY l.id
)
SELECT
  (SELECT books_begin FROM ga_books WHERE id = $1) AS books_begin,
  (SELECT MAX(voucher_date) FROM ga_vouchers
    WHERE book_id = $1 AND voucher_type = 'opening' AND status = 'posted' AND reversed_by_id IS NULL) AS opening_date,
  (SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY g.sort_order, g.id), '[]'::jsonb) FROM (
     SELECT id, parent_id, name, nature, affects_gross_profit, is_system, sort_order FROM ga_groups WHERE book_id = $1) g) AS groups,
  (SELECT COALESCE(jsonb_agg(to_jsonb(f) ORDER BY lower(f.name), f.id), '[]'::jsonb) FROM fig f) AS ledgers,
  (SELECT COALESCE(jsonb_agg(DISTINCT c.change_ledger_id), '[]'::jsonb) FROM ga_closing_stock c WHERE c.book_id = $1) AS change_ledgers`;

// The group tree of a book, from its groups: a group's chain up to its primary group, its primary group, whether it is or lies under a
// group of a name, its sub-groups in order, and the primary groups in order. A group whose parent is not one of the book's is a
// primary group; a loop (the app never makes one) is walked once, and the groups it leaves unreachable are primary groups too, listed
// last, so none is lost. PURE.
export function gaExtTree(groups) {
  const byId = new Map(groups.map(g => [g.id, g]));
  const parentOf = id => { const g = byId.get(id); return g && byId.has(g.parent_id) && g.parent_id !== g.id ? g.parent_id : null; };
  const chain = id => {
    const out = [];
    const seen = new Set();
    for (let at = byId.has(id) ? id : null; at != null && !seen.has(at); at = parentOf(at)) { seen.add(at); out.push(byId.get(at)); }
    return out;
  };
  const inOrder = (a, b) => a.sort_order - b.sort_order || a.id - b.id;
  const kids = new Map();
  for (const g of groups) {
    const parent = parentOf(g.id);
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(g);
  }
  for (const list of kids.values()) list.sort(inOrder);
  // The primary groups: those with no parent of the book's, then whatever a loop leaves unreachable from them.
  const reach = new Set();
  const mark = id => { if (reach.has(id)) return; reach.add(id); for (const k of kids.get(id) ?? []) mark(k.id); };
  for (const g of kids.get(null) ?? []) mark(g.id);
  const tops = [...(kids.get(null) ?? []), ...groups.filter(g => !reach.has(g.id) && !(kids.get(null) ?? []).includes(g)).sort(inOrder)];
  const children = id => (kids.get(id) ?? []).filter(k => k.id !== id);
  const lower = name => String(name).toLowerCase();
  return {
    byId,
    chain,
    tops: () => tops,
    children,
    topOf: id => { const c = chain(id); return c.length ? c[c.length - 1] : null; },
    under: (id, name) => chain(id).some(g => lower(g.name) === lower(name)),
    natureOf: id => byId.get(id)?.nature ?? null,
    gpOf: id => byId.get(id)?.affects_gross_profit === true,
  };
}

// A pool row's figures as whole paise, with what every statement asks of a ledger worked out once.
function gaFigLedger(l, tree) {
  const before = gaToPaise(l.before);
  const ov = gaToPaise(l.ov);
  const dr = gaToPaise(l.dr);
  const cr = gaToPaise(l.cr);
  const ye = gaToPaise(l.ye);
  return {
    id: l.id, group_id: l.group_id, name: l.name, code: l.code, cash_flow_class: l.cash_flow_class, report_line: l.report_line,
    tax_role: l.tax_role, party_type: l.party_type, is_system: l.is_system, active: l.active, tags: Array.isArray(l.tags) ? l.tags : [],
    nature: tree.natureOf(l.group_id), group_name: tree.byId.get(l.group_id)?.name ?? '',
    before, ov, dr, cr, ye, mv: dr - cr, opening: before + ov, closing: before + ov + dr - cr + ye, opening_all: gaToPaise(l.opening_all),
  };
}

// The figures of one column: every ledger's balance before `from`, the Opening voucher's lines and every other line from `from` to `to`,
// and the tree. `dims` narrows every figure to the lines tagged with one dimension value; `scope` to the lines tagged with any of a
// scoped grant's values (design §7).
export async function gaExtFigures(bookId, { from = null, to, dims = null, scope = null } = {}) {
  const row = await one(GA_FIG_SQL, [bookId, from, to, dims ? JSON.stringify(dims) : null, scope ? scope.map(String) : null]);
  const tree = gaExtTree(row.groups);
  return {
    book_id: bookId, from, to, books_begin: row.books_begin, opening_date: row.opening_date, tree,
    ledgers: row.ledgers.map(l => gaFigLedger(l, tree)),
    change_ids: new Set(row.change_ledgers.map(Number)),
    filtered: Boolean(dims || scope),
  };
}

// What kind of ledger it is, by where it is filed. PURE, given the tree.
export function gaLedgerKinds(tree) {
  return {
    isPl: l => l.nature === 'income' || l.nature === 'expense',
    isCash: l => GA_BANK_CASH_GROUPS.some(name => tree.under(l.group_id, name)),
    isCashInHand: l => tree.under(l.group_id, GA_CASH_IN_HAND),
    isStock: l => tree.under(l.group_id, GA_STOCK_GROUP),
    isParty: l => l.party_type != null || GA_PARTY_GROUPS.some(name => tree.under(l.group_id, name)),
    isLoan: l => tree.under(l.group_id, GA_LOANS_GROUP),
    isPlSystem: l => tree.chain(l.group_id).some(g => g.is_system && g.name === GA_PL_SYSTEM_GROUP),
  };
}

// The ledgers that take the change in closing stock: those named by a closing-stock entry, and those whose report line says so.
const gaIsChangeLedger = (fig, l) => fig.change_ids.has(l.id) || l.report_line === GA_CHANGE_LINE;

// ── Statement formats and their mapping ──────────────────────────────────────────────────────────────────────────

// The lines of the two statutory formats. `side` is where a balance sheet line stands (liability or asset) and `section` the heading
// it sits under; a profit and loss line is `income`, `expense` or `tax` (below the profit before tax). The ICAI format for
// non-corporate entities (Guidance Note on Financial Statements of Non-Corporate Entities, 2022) follows Schedule III with the owners'
// funds in place of shareholders' funds. Both are templates to CONFIRM with a professional (design §14): the app records who did.
const GA_BS_SCHEDULE3 = [
  ['share_capital', 'Share capital', 'liability', "Shareholders' funds"],
  ['reserves', 'Reserves and surplus', 'liability', "Shareholders' funds"],
  ['lt_borrowings', 'Long-term borrowings', 'liability', 'Non-current liabilities'],
  ['deferred_tax_liability', 'Deferred tax liabilities (net)', 'liability', 'Non-current liabilities'],
  ['other_lt_liabilities', 'Other long-term liabilities', 'liability', 'Non-current liabilities'],
  ['lt_provisions', 'Long-term provisions', 'liability', 'Non-current liabilities'],
  ['st_borrowings', 'Short-term borrowings', 'liability', 'Current liabilities'],
  ['trade_payables', 'Trade payables', 'liability', 'Current liabilities'],
  ['other_current_liabilities', 'Other current liabilities', 'liability', 'Current liabilities'],
  ['st_provisions', 'Short-term provisions', 'liability', 'Current liabilities'],
  ['ppe', 'Property, plant and equipment and intangible assets', 'asset', 'Non-current assets'],
  ['nc_investments', 'Non-current investments', 'asset', 'Non-current assets'],
  ['deferred_tax_asset', 'Deferred tax assets (net)', 'asset', 'Non-current assets'],
  ['lt_loans_advances', 'Long-term loans and advances', 'asset', 'Non-current assets'],
  ['other_nc_assets', 'Other non-current assets', 'asset', 'Non-current assets'],
  ['current_investments', 'Current investments', 'asset', 'Current assets'],
  ['inventories', 'Inventories', 'asset', 'Current assets'],
  ['trade_receivables', 'Trade receivables', 'asset', 'Current assets'],
  ['cash', 'Cash and cash equivalents', 'asset', 'Current assets'],
  ['st_loans_advances', 'Short-term loans and advances', 'asset', 'Current assets'],
  ['other_current_assets', 'Other current assets', 'asset', 'Current assets'],
];
const GA_BS_ICAI = [
  ['owners_capital', "Owners' capital account", 'liability', "Owners' funds"],
  ['owners_current', "Owners' current account", 'liability', "Owners' funds"],
  ['reserves', 'Reserves and surplus', 'liability', "Owners' funds"],
  ...GA_BS_SCHEDULE3.slice(2, 18),
  ['cash', 'Cash and bank balances', 'asset', 'Current assets'],
  ...GA_BS_SCHEDULE3.slice(19),
];
const GA_PL_LINES = [
  ['revenue', 'Revenue from operations', 'income'],
  ['other_income', 'Other income', 'income'],
  ['materials', 'Cost of materials consumed', 'expense'],
  ['purchases_trade', 'Purchases of stock-in-trade', 'expense'],
  [GA_CHANGE_LINE, 'Changes in inventories of finished goods, work-in-progress and stock-in-trade', 'expense'],
  ['employee_benefits', 'Employee benefits expense', 'expense'],
  ['finance_costs', 'Finance costs', 'expense'],
  ['depreciation', 'Depreciation and amortisation expense', 'expense'],
  ['other_expenses', 'Other expenses', 'expense'],
  ['exceptional', 'Exceptional items', 'expense'],
  ['tax_expense', 'Tax expense', 'tax'],
];
const gaLines = rows => Object.freeze(rows.map(([key, label, side, section]) => Object.freeze({ key, label, side, ...(section ? { section } : {}) })));

export const GA_TEMPLATES = Object.freeze({
  schedule3: Object.freeze({
    key: 'schedule3', label: 'Schedule III (companies)', capital: 'share_capital',
    bs: gaLines(GA_BS_SCHEDULE3), pl: gaLines(GA_PL_LINES),
    aliases: Object.freeze({ owners_capital: 'share_capital', owners_current: 'share_capital' }),
    sides: Object.freeze({ liability: 'Equity and liabilities', asset: 'Assets' }),
  }),
  icai_noncorp: Object.freeze({
    key: 'icai_noncorp', label: 'ICAI format for non-corporate entities', capital: 'owners_capital',
    bs: gaLines(GA_BS_ICAI), pl: gaLines(GA_PL_LINES),
    aliases: Object.freeze({ share_capital: 'owners_capital' }),
    sides: Object.freeze({ liability: "Owners' funds and liabilities", asset: 'Assets' }),
  }),
});
export const GA_TEMPLATE_KEYS = Object.freeze(Object.keys(GA_TEMPLATES));
export const GA_DEFAULT_TEMPLATE = 'icai_noncorp';   // both books are proprietorships (design §14)

// Where each of Tally's groups falls by default, by the group's own name or its nearest ancestor's ('capital' is the template's own
// capital line). The defaults are a starting point to confirm, never a ruling: a group or a ledger is moved in the mapping.
const GA_DEFAULT_LINE = Object.freeze({
  'capital account': 'capital',
  'reserves & surplus': 'reserves',
  'profit & loss': 'reserves',
  'loans (liability)': 'lt_borrowings',
  'bank od a/c': 'st_borrowings',
  'secured loans': 'lt_borrowings',
  'unsecured loans': 'lt_borrowings',
  'current liabilities': 'other_current_liabilities',
  'duties & taxes': 'other_current_liabilities',
  provisions: 'st_provisions',
  'sundry creditors': 'trade_payables',
  'suspense a/c': 'other_current_liabilities',
  'branch / divisions': 'other_current_liabilities',
  'fixed assets': 'ppe',
  investments: 'nc_investments',
  'current assets': 'other_current_assets',
  'bank accounts': 'cash',
  'cash-in-hand': 'cash',
  'deposits (asset)': 'lt_loans_advances',
  'loans & advances (asset)': 'st_loans_advances',
  'stock-in-hand': 'inventories',
  'sundry debtors': 'trade_receivables',
  'misc. expenses (asset)': 'other_nc_assets',
  'sales accounts': 'revenue',
  'direct incomes': 'revenue',
  'indirect incomes': 'other_income',
  'purchase accounts': 'materials',
  'direct expenses': 'other_expenses',
  'indirect expenses': 'other_expenses',
});
const GA_FALLBACK_LINE = Object.freeze({
  asset: 'other_current_assets', liability: 'other_current_liabilities', income: 'other_income', expense: 'other_expenses',
});

// The line keys a statement of a template takes.
const gaLineKeys = (template, statement) => new Set(template[statement].map(l => l.key));
const gaStatementOf = nature => (nature === 'income' || nature === 'expense' ? 'pl' : 'bs');

// A key as this template spells it: another template's capital line is this one's, and 'capital' is the template's own.
function gaTemplateKey(template, key) {
  if (key === 'capital') return template.capital;
  return Object.prototype.hasOwnProperty.call(template.aliases, key) ? template.aliases[key] : key;
}

// The overrides a mapping row holds, read safely: { groups: { id: key }, ledgers: { id: key } }, only keys the template's right
// statement takes. PURE.
export function gaCleanOverrides(raw) {
  const out = { groups: {}, ledgers: {} };
  for (const part of ['groups', 'ledgers']) {
    const given = raw && typeof raw === 'object' && raw[part] && typeof raw[part] === 'object' && !Array.isArray(raw[part]) ? raw[part] : {};
    for (const [id, key] of Object.entries(given)) {
      if (gaIdOf(id) != null && typeof key === 'string' && /^[a-z_]{1,40}$/.test(key)) out[part][String(gaIdOf(id))] = key;
    }
  }
  return out;
}

// The line a ledger falls into under a template, and why: an override of the ledger, the ledger's own report line, the stock change,
// an override of its group or of the nearest group above it, the default for its group or the nearest above, or the fallback for its
// nature (then `unmapped`). PURE.
export function gaResolveLine({ ledger, tree, template, overrides = { groups: {}, ledgers: {} }, isChange = false }) {
  const statement = gaStatementOf(ledger.nature);
  const keys = gaLineKeys(template, statement);
  const take = key => { const k = gaTemplateKey(template, key); return keys.has(k) ? k : null; };
  const own = overrides.ledgers?.[String(ledger.id)];
  if (own && take(own)) return { line: take(own), source: 'ledger_override' };
  if (ledger.report_line && take(ledger.report_line)) return { line: take(ledger.report_line), source: 'report_line' };
  if (statement === 'pl' && isChange) return { line: GA_CHANGE_LINE, source: 'stock_change' };
  const chain = tree.chain(ledger.group_id);
  for (const g of chain) {
    const set = overrides.groups?.[String(g.id)];
    if (set && take(set)) return { line: take(set), source: 'group_override', group_id: g.id };
  }
  for (const g of chain) {
    const name = String(g.name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(GA_DEFAULT_LINE, name) && take(GA_DEFAULT_LINE[name])) {
      return { line: take(GA_DEFAULT_LINE[name]), source: 'default', group_id: g.id };
    }
  }
  return { line: take(GA_FALLBACK_LINE[ledger.nature] ?? 'other_current_assets') ?? template[statement][0].key, source: 'fallback', unmapped: true };
}

// The line a group falls into (for the mapping screen): its own override, then the default by its name or the nearest above.
export function gaResolveGroupLine({ group, tree, template, overrides = { groups: {}, ledgers: {} } }) {
  const statement = gaStatementOf(group.nature);
  const keys = gaLineKeys(template, statement);
  const take = key => { const k = gaTemplateKey(template, key); return keys.has(k) ? k : null; };
  const chain = tree.chain(group.id);
  for (const g of chain) {
    const set = overrides.groups?.[String(g.id)];
    if (set && take(set)) return { line: take(set), source: g.id === group.id ? 'group_override' : 'inherited_override' };
  }
  for (const g of chain) {
    const name = String(g.name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(GA_DEFAULT_LINE, name) && take(GA_DEFAULT_LINE[name])) return { line: take(GA_DEFAULT_LINE[name]), source: 'default' };
  }
  return { line: take(GA_FALLBACK_LINE[group.nature] ?? '') ?? template[statement][0].key, source: 'fallback', unmapped: true };
}

// The book's mapping row for a template: the overrides and whether a person confirmed it. A template nobody has touched is the
// defaults, unconfirmed.
export async function gaMappingOf(bookId, templateKey) {
  const row = await one(
    `SELECT id, template, overrides, status, version, confirmed_by, confirmed_at, confirm_note, updated_by, updated_at
       FROM ga_report_mappings WHERE book_id = $1 AND template = $2`, [bookId, templateKey]);
  return row
    ? { ...row, overrides: gaCleanOverrides(row.overrides) }
    : { id: null, template: templateKey, overrides: { groups: {}, ledgers: {} }, status: 'unconfirmed', version: 0, confirmed_by: null, confirmed_at: null, confirm_note: null };
}

const gaMappingNote = mapping => (mapping.status === 'confirmed'
  ? `Mapping confirmed by ${mapping.confirmed_by}${mapping.confirm_note ? ` — ${mapping.confirm_note}` : ''}.`
  : 'Mapping not confirmed — needs professional confirmation before it is relied on.');

// ── Building the rows ────────────────────────────────────────────────────────────────────────────────────────────

const zeros = n => new Array(n).fill(0);
const add = (into, values) => { values.forEach((v, i) => { into[i] += v ?? 0; }); return into; };
const nonZero = values => values.some(v => v != null && v !== 0);

// The rows of some primary groups of the tree, each figure a column's: a group row (its figures the sum of everything under it), then
// its sub-groups, then its ledgers by name. `value(ledger, column)` is a ledger's figure in a column, or 0 to leave it out. A ledger
// with nothing in any column is left out, and so is a group with nothing under it. Answers { rows, totals }. PURE.
export function gaTreeRows({ tree, tops, ledgersOf, value, ncols, prefix = '', depth = 0 }) {
  const walk = (g, level, seen) => {
    if (seen.has(g.id)) return null;
    seen.add(g.id);
    const totals = zeros(ncols);
    const subRows = [];
    for (const sub of tree.children(g.id)) {
      const r = walk(sub, level + 1, seen);
      if (r) { subRows.push(...r.rows); add(totals, r.totals); }
    }
    const own = [];
    for (const l of ledgersOf(g.id)) {
      const values = Array.from({ length: ncols }, (_, i) => value(l, i));
      if (!nonZero(values)) continue;
      add(totals, values);
      own.push({ key: `${prefix}l${l.id}`, label: l.name, kind: 'ledger', depth: level + 1, values, ledger_id: l.id, group_id: g.id });
    }
    if (!subRows.length && !own.length) return null;
    return { rows: [{ key: `${prefix}g${g.id}`, label: g.name, kind: 'group', depth: level, values: totals.slice(), group_id: g.id }, ...subRows, ...own], totals };
  };
  const rows = [];
  const totals = zeros(ncols);
  const seen = new Set();
  for (const g of tops) {
    const r = walk(g, depth, seen);
    if (r) { rows.push(...r.rows); add(totals, r.totals); }
  }
  return { rows, totals };
}

// The ledgers of a figures set by their group, in name order (the SQL already sorts them so).
const gaByGroup = ledgers => {
  const map = new Map();
  for (const l of ledgers) { if (!map.has(l.group_id)) map.set(l.group_id, []); map.get(l.group_id).push(l); }
  return id => map.get(id) ?? [];
};

// One figures set per column, each with its ledgers by id.
const gaIndexed = figs => figs.map(f => ({ ...f, byId: new Map(f.ledgers.map(l => [l.id, l])) }));

// The Opening voucher's profit-and-loss balances belong with a column when the column starts on or before the day the books begin
// and ends in the same financial year as the Opening voucher (the books began part-way through it).
function gaCarriesIn(fig) {
  if (!fig.opening_date || !fig.books_begin || fig.from == null || fig.from > fig.books_begin || fig.opening_date > fig.to) return false;
  return gaFyOf(fig.opening_date).label === gaFyOf(fig.to).label;
}

// ── Profit and loss ──────────────────────────────────────────────────────────────────────────────────────────────

// The profit and loss figures of one column, the ledgers' own: the net profit, the stock positions and what moved them.
function gaPlFacts(fig) {
  const kinds = gaLedgerKinds(fig.tree);
  const pl = fig.ledgers.filter(kinds.isPl);
  const stock = fig.ledgers.filter(kinds.isStock);
  const changes = pl.filter(l => gaIsChangeLedger(fig, l));
  const sum = (list, f) => list.reduce((s, l) => s + f(l), 0);
  const opening = sum(stock, l => l.opening);
  const closing = sum(stock, l => l.closing);
  const change = sum(changes, l => l.mv);
  const carried = gaCarriesIn(fig);
  return {
    net: -sum(pl, l => l.mv),
    opening_stock: opening, closing_stock: closing,
    // What moved the stock ledgers other than the closing-stock journals (a purchase posted straight to stock, say): kept on its
    // own line in Tally's layout so the net profit stays the ledgers' own.
    other_stock: (closing - opening) + change,
    stock_ids: stock.map(l => l.id),
    change_ids: new Set(changes.map(l => l.id)),
    carried_in: carried ? -sum(pl, l => l.opening_all) : null,
    carried_ledgers: carried ? pl.filter(l => l.opening_all !== 0) : [],
  };
}

const gaPresentPl = l => (l.nature === 'income' ? -l.mv : l.mv);

// Tally's layout: the Trading account (the groups that make the gross profit, with opening and closing stock) and the Profit and Loss
// account, each a Dr side and a Cr side that balance, column by column. The balancing figures (gross profit c/o and b/f, nett profit)
// stand on the side Tally puts them: a profit on the Dr side, a loss on the Cr side.
function gaPlTally(figs, facts, ncols) {
  const tree = figs[0].tree;
  const ledgersOf = gaByGroup(figs[0].ledgers);
  const tops = tree.tops();
  const pick = (nature, gp) => tops.filter(g => g.nature === nature && tree.gpOf(g.id) === gp);
  const valueIn = (l, i) => {
    const f = figs[i].byId.get(l.id);
    return f && !facts[i].change_ids.has(l.id) ? gaPresentPl(f) : 0;
  };
  const side = (nature, gp, prefix) => gaTreeRows({ tree, tops: pick(nature, gp), ledgersOf, value: valueIn, ncols, prefix });
  const figure = (key, label, values, extra = {}) => ({ key, label, kind: 'figure', depth: 0, values, ...extra });
  const balance = (key, label, values) => ({ key, label, kind: 'balance', depth: 0, values });
  const onlyOne = ids => (ids.length === 1 ? { ledger_id: ids[0] } : {});

  // Trading
  const tDr = side('expense', true, 'td-');
  const tCr = side('income', true, 'tc-');
  const os = facts.map(f => f.opening_stock);
  const cs = facts.map(f => f.closing_stock);
  const addIn = facts.map(f => Math.max(f.other_stock, 0));
  const takeOut = facts.map(f => Math.max(-f.other_stock, 0));
  const drRows = [];
  const crRows = [];
  if (nonZero(os)) drRows.push(figure('opening-stock', 'Opening Stock', os, onlyOne(facts[0].stock_ids)));
  drRows.push(...tDr.rows);
  if (nonZero(addIn)) drRows.push(figure('stock-added', 'Stock added outside the closing-stock journals', addIn));
  crRows.push(...tCr.rows);
  if (nonZero(cs)) crRows.push(figure('closing-stock', 'Closing Stock', cs, onlyOne(facts[0].stock_ids)));
  if (nonZero(takeOut)) crRows.push(figure('stock-taken', 'Stock taken out outside the closing-stock journals', takeOut));
  const drSum = zeros(ncols).map((_, i) => os[i] + tDr.totals[i] + addIn[i]);
  const crSum = zeros(ncols).map((_, i) => tCr.totals[i] + cs[i] + takeOut[i]);
  const gross = zeros(ncols).map((_, i) => crSum[i] - drSum[i]);
  const gpCo = gross.map(v => (v >= 0 ? v : null));
  const glCo = gross.map(v => (v < 0 ? -v : null));
  if (gpCo.some(v => v != null)) drRows.push(balance('gross-profit-co', 'Gross Profit c/o', gpCo));
  if (glCo.some(v => v != null)) crRows.push(balance('gross-loss-co', 'Gross Loss c/o', glCo));
  const tradingTotal = zeros(ncols).map((_, i) => Math.max(drSum[i], crSum[i]));

  // Profit and Loss
  const pDr = side('expense', false, 'pd-');
  const pCr = side('income', false, 'pc-');
  const plDr = [];
  const plCr = [];
  if (glCo.some(v => v != null)) plDr.push(balance('gross-loss-bf', 'Gross Loss b/f', glCo));
  plDr.push(...pDr.rows);
  if (gpCo.some(v => v != null)) plCr.push(balance('gross-profit-bf', 'Gross Profit b/f', gpCo));
  plCr.push(...pCr.rows);
  const net = zeros(ncols).map((_, i) => gross[i] + pCr.totals[i] - pDr.totals[i]);
  const np = net.map(v => (v >= 0 ? v : null));
  const nl = net.map(v => (v < 0 ? -v : null));
  if (np.some(v => v != null)) plDr.push(balance('nett-profit', 'Nett Profit', np));
  if (nl.some(v => v != null)) plCr.push(balance('nett-loss', 'Nett Loss', nl));
  const plTotal = zeros(ncols).map((_, i) => Math.max(Math.max(gross[i], 0) + pCr.totals[i], Math.max(-gross[i], 0) + pDr.totals[i]));

  return {
    sections: [
      { key: 'trading', label: 'Trading account', dr: { label: 'Particulars (Dr)', rows: drRows }, cr: { label: 'Particulars (Cr)', rows: crRows },
        totals: tradingTotal, result: { key: 'gross', label: 'Gross profit', values: gross } },
      { key: 'pl', label: 'Profit and loss account', dr: { label: 'Particulars (Dr)', rows: plDr }, cr: { label: 'Particulars (Cr)', rows: plCr },
        totals: plTotal, result: { key: 'net', label: 'Net profit', values: net } },
    ],
    gross_profit: gross,
    net_profit: net,
  };
}

// A statutory format: every income and expense ledger in its line, the lines in the template's order under Income and Expenses, the
// tax lines after the profit before tax.
function gaPlStatutory(figs, facts, ncols, template, overrides) {
  const tree = figs[0].tree;
  const kinds = gaLedgerKinds(tree);
  const lineOf = new Map();
  const unmapped = [];
  for (const l of figs[0].ledgers.filter(kinds.isPl)) {
    const r = gaResolveLine({ ledger: l, tree, template, overrides, isChange: facts[0].change_ids.has(l.id) || figs.some(f => gaIsChangeLedger(f, l)) });
    lineOf.set(l.id, r.line);
    if (r.unmapped) unmapped.push(l.id);
  }
  const lines = template.pl;
  const sideOf = new Map(lines.map(l => [l.key, l.side]));
  const valueIn = (l, i) => {
    const f = figs[i].byId.get(l.id);
    if (!f) return 0;
    return sideOf.get(lineOf.get(l.id)) === 'income' ? -f.mv : f.mv;
  };
  const rowsOf = side => {
    const rows = [];
    const total = zeros(ncols);
    for (const line of lines.filter(x => x.side === side)) {
      const members = figs[0].ledgers.filter(l => lineOf.get(l.id) === line.key);
      const ledgerRows = [];
      const sum = zeros(ncols);
      for (const l of members) {
        const values = Array.from({ length: ncols }, (_, i) => valueIn(l, i));
        if (!nonZero(values)) continue;
        add(sum, values);
        ledgerRows.push({ key: `l${l.id}`, label: l.name, kind: 'ledger', depth: 1, values, ledger_id: l.id, group_id: l.group_id,
          hint: l.group_name, ...(unmapped.includes(l.id) ? { unmapped: true } : {}) });
      }
      if (!ledgerRows.length) continue;
      add(total, sum);
      rows.push({ key: `line-${line.key}`, label: line.label, kind: 'line', depth: 0, values: sum, line: line.key }, ...ledgerRows);
    }
    return { rows, total };
  };
  const income = rowsOf('income');
  const expense = rowsOf('expense');
  const tax = rowsOf('tax');
  const pbt = zeros(ncols).map((_, i) => income.total[i] - expense.total[i]);
  const profit = zeros(ncols).map((_, i) => pbt[i] - tax.total[i]);
  return {
    sections: [
      { key: 'income', label: 'Income', rows: income.rows, totals: income.total, total_label: 'Total income' },
      { key: 'expenses', label: 'Expenses', rows: expense.rows, totals: expense.total, total_label: 'Total expenses' },
      ...(tax.rows.length ? [{ key: 'tax', label: 'Tax expense', rows: tax.rows, totals: tax.total, total_label: 'Total tax expense' }] : []),
    ],
    results: [
      { key: 'pbt', label: 'Profit before tax', values: pbt },
      { key: 'profit', label: 'Profit for the period', values: profit },
    ],
    net_profit: profit,
    unmapped_ledgers: unmapped.length,
  };
}

export const GA_PL_FORMATS = Object.freeze(['tally', ...GA_TEMPLATE_KEYS]);
export const GA_COMPARES = Object.freeze(['none', 'previous_period', 'previous_year']);

// The profit and loss account of several periods side by side (a column each). `format` is Tally's layout or a statutory template.
// Answers the columns, the sections, the gross and net profit of each column, and what the Opening voucher carried in.
export async function gaProfitLossColumns(bookId, periods, { format = 'tally', dims = null, scope = null } = {}) {
  const figs = gaIndexed(await Promise.all(periods.map(p => gaExtFigures(bookId, { from: p.from, to: p.to, dims, scope }))));
  const facts = figs.map(gaPlFacts);
  const ncols = figs.length;
  const columns = periods.map((p, i) => ({ key: `c${i}`, label: gaColumnLabel(p), from: p.from, to: p.to }));
  let body;
  let mapping = null;
  if (format === 'tally') {
    body = gaPlTally(figs, facts, ncols);
  } else {
    const template = GA_TEMPLATES[format];
    mapping = await gaMappingOf(bookId, format);
    body = gaPlStatutory(figs, facts, ncols, template, mapping.overrides);
    mapping = { template: format, label: template.label, status: mapping.status, confirmed_by: mapping.confirmed_by, confirmed_at: mapping.confirmed_at,
      note: gaMappingNote(mapping), unmapped_ledgers: body.unmapped_ledgers };
  }
  // The net profit is the ledgers' own, whatever the layout: a layout that disagreed with it would be a bug, not a figure.
  facts.forEach((f, i) => {
    if (body.net_profit[i] !== f.net) throw new Error(`gaProfitLossColumns: the ${format} layout's net profit ${body.net_profit[i]} is not the ledgers' ${f.net}`);
  });
  const carried = facts.map(f => f.carried_in);
  const carriedLedgers = new Map();
  facts.forEach((f, i) => {
    for (const l of f.carried_ledgers) {
      if (!carriedLedgers.has(l.id)) carriedLedgers.set(l.id, { ledger_id: l.id, label: l.name, values: zeros(ncols).map(() => null) });
      carriedLedgers.get(l.id).values[i] = l.nature === 'income' ? -l.opening_all : l.opening_all;
    }
  });
  const notes = [];
  if (carried.some(v => v != null)) {
    notes.push('The Opening voucher carries this financial year\'s profit-and-loss balances from before the books began. They are shown apart, below the profit for the period, and with it make the year to date.');
  }
  if (format === 'tally' && facts.some(f => f.change_ids.size)) {
    notes.push('Opening and closing stock are the Stock-in-Hand ledgers\' balances; the ledger that takes the change in closing stock is shown through them, not in its group.');
  }
  if (dims || scope) notes.push('Only lines tagged with the chosen dimension value are counted.');
  if (figs.some(f => f.ledgers.some(l => (l.nature === 'income' || l.nature === 'expense') && l.ye !== 0))) {
    notes.push('A year-end closing journal (and any reversal of one) is left out: the balance sheet shows where it moved the profit.');
  }
  return {
    book_id: bookId, format, columns, ...body,
    carried_in: carried.some(v => v != null) ? {
      label: 'Profit carried in with the opening balances (before the books began)',
      values: carried, ledgers: [...carriedLedgers.values()],
      with_period: { label: 'Profit for the year to date', values: carried.map((v, i) => (v == null ? null : v + body.net_profit[i])) },
    } : null,
    stock: { opening: facts.map(f => f.opening_stock), closing: facts.map(f => f.closing_stock) },
    mapping, notes,
  };
}

// The profit and loss account for [from, to], and a comparative column when asked.
export async function gaProfitLoss(bookId, { from, to, format, compare, dim } = {}) {
  const range = gaExtRange(from, to, { needFrom: true });
  const fmt = gaExtChoice(format, GA_PL_FORMATS, 'format', 'tally');
  const cmp = gaExtChoice(compare, GA_COMPARES, 'compare', 'none');
  const periods = [range];
  if (cmp !== 'none') periods.push(gaComparePeriod(range.from, range.to, cmp));
  return { ...(await gaProfitLossColumns(bookId, periods, { format: fmt, dims: gaExtDimFilter(dim) })), compare: cmp };
}

// ── Balance sheet ────────────────────────────────────────────────────────────────────────────────────────────────

// One balance sheet column's facts: from the figures of its financial year to date (from the year's first day to `to`), every ledger's
// closing balance as at `to`, and the profit in four parts that add up to it:
//   unclosed      the income and expense ledgers' balance, whatever closed them (credit positive)
//   year          this financial year's profit as the profit and loss account says it (the year-end close left out)
//   closed_ye     what a year-end close dated in this year took off the income and expense ledgers (negative of what it closed)
//   earlier       the rest: earlier years' profit still in the income and expense ledgers
// and, of the close, `transferred`: what it moved to ledgers outside the Profit & Loss A/c (the capital, for a proprietorship).
function gaBsFacts(fig) {
  const kinds = gaLedgerKinds(fig.tree);
  const pl = fig.ledgers.filter(kinds.isPl);
  const sum = (list, f) => list.reduce((s, l) => s + f(l), 0);
  const unclosed = -sum(pl, l => l.closing);
  const year = -sum(pl, l => l.ov + l.dr - l.cr);
  const closedYe = -sum(pl, l => l.ye);
  const transferred = sum(fig.ledgers.filter(l => !kinds.isPl(l) && !kinds.isPlSystem(l)), l => l.ye);
  const closed = -sum(fig.ledgers.filter(kinds.isPlSystem), l => l.closing);
  return { unclosed, year, closed_ye: closedYe, transferred, earlier: unclosed - year - closedYe, closed, kinds };
}

// Tally's layout: Liabilities (the liability groups, then the Profit & Loss A/c: its opening balance and the current period) and
// Assets (the asset groups, the closing stock among them).
function gaBsTally(figs, facts, ncols) {
  const tree = figs[0].tree;
  const kinds = facts[0].kinds;
  const ledgersOf = gaByGroup(figs[0].ledgers);
  const plSystem = new Set(tree.tops().filter(g => g.is_system && g.name === GA_PL_SYSTEM_GROUP).map(g => g.id));
  const value = sign => (l, i) => { const f = figs[i].byId.get(l.id); return f ? sign * f.closing : 0; };
  const liab = gaTreeRows({ tree, tops: tree.tops().filter(g => g.nature === 'liability' && !plSystem.has(g.id)), ledgersOf, value: value(-1), ncols, prefix: 'li-' });
  const assets = gaTreeRows({ tree, tops: tree.tops().filter(g => g.nature === 'asset'), ledgersOf, value: value(1), ncols, prefix: 'as-' });
  // The Profit & Loss A/c block: the A/c's balance and the profit not yet closed into it. Its Current Period is the year's profit as
  // the profit and loss account says it; what a year-end close moved out of the block (to the capital) is said on its own line; the
  // Opening Balance is the rest.
  const plTotal = facts.map(f => f.closed + f.unclosed);
  const plCurrent = facts.map(f => f.year);
  const plMoved = facts.map(f => f.transferred);
  const plOpening = facts.map((f, i) => plTotal[i] - plCurrent[i] - plMoved[i]);
  const plLedger = figs[0].ledgers.find(l => kinds.isPlSystem(l));
  const plRows = [
    { key: 'pl-ac', label: 'Profit & Loss A/c', kind: 'group', depth: 0, values: plTotal, ...(plLedger ? { ledger_id: plLedger.id } : {}) },
    { key: 'pl-opening', label: 'Opening Balance', kind: 'figure', depth: 1, values: plOpening },
    { key: 'pl-current', label: 'Current Period', kind: 'figure', depth: 1, values: plCurrent, drill: 'profit-loss' },
    ...(nonZero(plMoved) ? [{ key: 'pl-moved', label: 'Transferred at the year end (to the capital)', kind: 'figure', depth: 1, values: plMoved }] : []),
  ];
  const liabTotals = zeros(ncols).map((_, i) => liab.totals[i] + plTotal[i]);
  return {
    sides: [
      { key: 'liabilities', label: 'Liabilities', rows: [...liab.rows, ...plRows], totals: liabTotals },
      { key: 'assets', label: 'Assets', rows: assets.rows, totals: assets.totals },
    ],
  };
}

// A statutory format: each asset and liability ledger in its line, under its section heading, the unclosed profit in Reserves and
// surplus (what earlier years left unclosed, and this year to date).
function gaBsStatutory(figs, facts, ncols, template, overrides) {
  const tree = figs[0].tree;
  const kinds = facts[0].kinds;
  const lineOf = new Map();
  const unmapped = new Set();
  for (const l of figs[0].ledgers.filter(x => !kinds.isPl(x))) {
    const r = gaResolveLine({ ledger: l, tree, template, overrides });
    lineOf.set(l.id, r.line);
    if (r.unmapped) unmapped.add(l.id);
  }
  const sideOf = new Map(template.bs.map(x => [x.key, x.side]));
  const valueIn = (l, i) => {
    const f = figs[i].byId.get(l.id);
    if (!f) return 0;
    return sideOf.get(lineOf.get(l.id)) === 'liability' ? -f.closing : f.closing;
  };
  const sideRows = side => {
    const rows = [];
    const total = zeros(ncols);
    let section = null;
    let sectionRow = null;
    for (const line of template.bs.filter(x => x.side === side)) {
      const members = figs[0].ledgers.filter(l => lineOf.get(l.id) === line.key);
      const lineRows = [];
      const sum = zeros(ncols);
      for (const l of members) {
        const values = Array.from({ length: ncols }, (_, i) => valueIn(l, i));
        if (!nonZero(values)) continue;
        add(sum, values);
        lineRows.push({ key: `l${l.id}`, label: l.name, kind: 'ledger', depth: 2, values, ledger_id: l.id, group_id: l.group_id,
          hint: l.group_name, ...(unmapped.has(l.id) ? { unmapped: true } : {}) });
      }
      if (line.key === 'reserves') {
        const earlier = facts.map(f => f.earlier);
        const closedYe = facts.map(f => f.closed_ye);
        const year = facts.map(f => f.year);
        if (nonZero(earlier)) { lineRows.push({ key: 'pl-earlier', label: 'Profit and loss of earlier years not yet closed', kind: 'figure', depth: 2, values: earlier }); add(sum, earlier); }
        if (nonZero(year)) { lineRows.push({ key: 'pl-year', label: 'Profit for the year to date', kind: 'figure', depth: 2, values: year, drill: 'profit-loss' }); add(sum, year); }
        if (nonZero(closedYe)) { lineRows.push({ key: 'pl-closed', label: 'Closed at the year end (into the Profit & Loss A/c or the capital)', kind: 'figure', depth: 2, values: closedYe }); add(sum, closedYe); }
      }
      if (!lineRows.length) continue;
      if (line.section !== section) {
        section = line.section;
        sectionRow = { key: `sec-${side}-${rows.length}`, label: section, kind: 'heading', depth: 0, values: zeros(ncols) };
        rows.push(sectionRow);
      }
      add(sectionRow.values, sum);
      add(total, sum);
      rows.push({ key: `line-${line.key}`, label: line.label, kind: 'line', depth: 1, values: sum, line: line.key }, ...lineRows);
    }
    return { rows, total };
  };
  const liab = sideRows('liability');
  const assets = sideRows('asset');
  return {
    sides: [
      { key: 'liabilities', label: template.sides.liability, rows: liab.rows, totals: liab.total },
      { key: 'assets', label: template.sides.asset, rows: assets.rows, totals: assets.total },
    ],
    unmapped_ledgers: unmapped.size,
  };
}

// The balance sheet as at several days side by side. Each column reads its financial year to date, so the current year's profit is
// known apart from what earlier years left unclosed.
export async function gaBalanceSheetColumns(bookId, days, { format = 'tally', dims = null, scope = null } = {}) {
  const figs = gaIndexed(await Promise.all(days.map(to => gaExtFigures(bookId, { from: gaFyOf(to).start, to, dims, scope }))));
  const facts = figs.map(gaBsFacts);
  const ncols = figs.length;
  const columns = days.map((to, i) => ({ key: `c${i}`, label: gaColumnLabel({ to }), from: null, to }));
  let body;
  let mapping = null;
  if (format === 'tally') {
    body = gaBsTally(figs, facts, ncols);
  } else {
    const template = GA_TEMPLATES[format];
    const row = await gaMappingOf(bookId, format);
    body = gaBsStatutory(figs, facts, ncols, template, row.overrides);
    mapping = { template: format, label: template.label, status: row.status, confirmed_by: row.confirmed_by, confirmed_at: row.confirmed_at,
      note: gaMappingNote(row), unmapped_ledgers: body.unmapped_ledgers };
  }
  const [liab, assets] = body.sides;
  const difference = zeros(ncols).map((_, i) => liab.totals[i] - assets.totals[i]);
  const filtered = Boolean(dims || scope);
  if (!filtered && nonZero(difference)) {
    // Every voucher balances, so the sides agree. A difference would be a book whose lines do not: it is shown, as Tally shows a
    // difference in opening balances, on the side that is short, and never hidden.
    const short = difference.map(v => (v > 0 ? v : null));
    const over = difference.map(v => (v < 0 ? -v : null));
    if (short.some(v => v != null)) { assets.rows.push({ key: 'difference', label: 'Difference in balances', kind: 'balance', depth: 0, values: short }); add(assets.totals, short.map(v => v ?? 0)); }
    if (over.some(v => v != null)) { liab.rows.push({ key: 'difference', label: 'Difference in balances', kind: 'balance', depth: 0, values: over }); add(liab.totals, over.map(v => v ?? 0)); }
  }
  const notes = [];
  if (filtered) notes.push('Only lines tagged with the chosen dimension value are counted, so the two sides need not agree.');
  notes.push('The current year\'s profit is carried to reserves: the income and expense ledgers not yet closed into the Profit & Loss A/c.');
  return {
    book_id: bookId, format, columns, ...body, difference,
    profit: {
      year: facts.map(f => f.year), earlier: facts.map(f => f.earlier), closed: facts.map(f => f.closed),
      closed_at_year_end: facts.map(f => f.closed_ye), transferred: facts.map(f => f.transferred),
    },
    mapping, notes,
  };
}

export const GA_BS_FORMATS = GA_PL_FORMATS;

// The balance sheet as at `to`, and a comparative column when asked (the previous year: the same day a year before; the previous
// period: the day before the period's financial year began, i.e. the last balance sheet).
export async function gaBalanceSheet(bookId, { to, format, compare, dim } = {}) {
  const range = gaExtRange(null, to);
  const fmt = gaExtChoice(format, GA_BS_FORMATS, 'format', 'tally');
  const cmp = gaExtChoice(compare, GA_COMPARES, 'compare', 'none');
  const days = [range.to];
  if (cmp === 'previous_year') days.push(gaComparePeriod(range.to, range.to, 'previous_year').to);
  if (cmp === 'previous_period') days.push(gaAddDays(gaFyOf(range.to).start, -1));
  return { ...(await gaBalanceSheetColumns(bookId, days, { format: fmt, dims: gaExtDimFilter(dim) })), compare: cmp };
}

// ── Columnar: month on month, and any periods side by side ───────────────────────────────────────────────────────

export const GA_COLUMNAR_REPORTS = Object.freeze(['profit-loss', 'balance-sheet', 'trial-balance']);

// The trial balance's closing of every group and ledger in each column (signed: Dr positive, Cr negative).
async function gaTrialBalanceColumns(bookId, periods, { dims = null } = {}) {
  const figs = gaIndexed(await Promise.all(periods.map(p => gaExtFigures(bookId, { from: p.from, to: p.to, dims }))));
  const tree = figs[0].tree;
  const ncols = figs.length;
  const built = gaTreeRows({
    tree, tops: tree.tops(), ledgersOf: gaByGroup(figs[0].ledgers), ncols,
    value: (l, i) => figs[i].byId.get(l.id)?.closing ?? 0,
  });
  const dr = zeros(ncols);
  const cr = zeros(ncols);
  figs.forEach((f, i) => { for (const l of f.ledgers) { if (l.closing > 0) dr[i] += l.closing; else cr[i] -= l.closing; } });
  return {
    book_id: bookId, columns: periods.map((p, i) => ({ key: `c${i}`, label: gaColumnLabel({ to: p.to }), from: p.from, to: p.to })),
    sections: [{ key: 'tb', label: 'Trial balance (closing, Dr positive)', rows: built.rows, totals: built.totals }],
    totals: { closing_dr: dr, closing_cr: cr }, signed: true, notes: ['A closing is Dr when positive and Cr when negative.'],
  };
}

// Several periods side by side: the profit and loss account, the balance sheet (a day each) or the trial balance.
export async function gaColumnar(bookId, query = {}) {
  const report = gaExtChoice(query.report, GA_COLUMNAR_REPORTS, 'report', 'profit-loss');
  const format = gaExtChoice(query.format, GA_PL_FORMATS, 'format', 'tally');
  const dims = gaExtDimFilter(query.dim);
  const asAt = report === 'balance-sheet';
  const cols = gaExtColumns(query, { asAt });
  if (report === 'profit-loss') {
    // Several periods that run end to end get a Total column: the whole span read as one period, so its figures are the ledgers'
    // own for the span (a sum of columns would hide what the span's opening stock was). It is read first and moved to the end.
    const contiguous = cols.length > 1 && cols.length < GA_EXT_COLS_MAX && cols.every((c, i) => i === 0 || c.from === gaAddDays(cols[i - 1].to, 1));
    if (!contiguous) return { ...(await gaProfitLossColumns(bookId, cols, { format, dims })), report, total_column: false };
    const whole = await gaProfitLossColumns(bookId, [{ from: cols[0].from, to: cols[cols.length - 1].to }, ...cols], { format, dims });
    const last = values => (Array.isArray(values) ? [...values.slice(1), values[0]] : values);
    const rows = list => list.map(r => ({ ...r, values: last(r.values) }));
    const section = s => ({
      ...s, totals: last(s.totals),
      ...(s.rows ? { rows: rows(s.rows) } : {}),
      ...(s.dr ? { dr: { ...s.dr, rows: rows(s.dr.rows) } } : {}),
      ...(s.cr ? { cr: { ...s.cr, rows: rows(s.cr.rows) } } : {}),
      ...(s.result ? { result: { ...s.result, values: last(s.result.values) } } : {}),
    });
    return {
      ...whole,
      columns: [...whole.columns.slice(1), { ...whole.columns[0], key: 'total', label: 'Total' }],
      sections: whole.sections.map(section),
      ...(whole.results ? { results: whole.results.map(r => ({ ...r, values: last(r.values) })) } : {}),
      gross_profit: last(whole.gross_profit),
      net_profit: last(whole.net_profit),
      carried_in: whole.carried_in ? {
        ...whole.carried_in, values: last(whole.carried_in.values),
        ledgers: whole.carried_in.ledgers.map(l => ({ ...l, values: last(l.values) })),
        with_period: { ...whole.carried_in.with_period, values: last(whole.carried_in.with_period.values) },
      } : null,
      stock: { opening: last(whole.stock.opening), closing: last(whole.stock.closing) },
      report, total_column: true,
    };
  }
  if (report === 'balance-sheet') return { ...(await gaBalanceSheetColumns(bookId, cols.map(c => c.to), { format, dims })), report, total_column: false };
  return { ...(await gaTrialBalanceColumns(bookId, cols, { dims })), report, total_column: false };
}

// ── Cash flow ────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_CASH_CLASSES = Object.freeze(['operating', 'investing', 'financing']);

// The class a balance-sheet ledger's group suggests, when the ledger has none of its own (design §14: the classification is to be
// confirmed; a suggestion is labelled as one and used only when asked).
const GA_CLASS_BY_GROUP = Object.freeze({
  'fixed assets': 'investing', investments: 'investing',
  'capital account': 'financing', 'reserves & surplus': 'financing', 'loans (liability)': 'financing', 'secured loans': 'financing',
  'unsecured loans': 'financing', 'bank od a/c': 'financing',
  'current assets': 'operating', 'current liabilities': 'operating', 'sundry debtors': 'operating', 'sundry creditors': 'operating',
  'duties & taxes': 'operating', provisions: 'operating', 'stock-in-hand': 'operating', 'deposits (asset)': 'operating',
  'loans & advances (asset)': 'operating', 'misc. expenses (asset)': 'operating',
});
export function gaSuggestedClass(tree, ledger) {
  for (const g of tree.chain(ledger.group_id)) {
    const name = String(g.name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(GA_CLASS_BY_GROUP, name)) return { class: GA_CLASS_BY_GROUP[name], group: g.name };
  }
  return null;
}

// $1 book, $2 from, $3 to, $4 the cash and bank ledgers, $5 the income and expense ledgers. Every posted voucher dated in the period,
// the Opening voucher and its reversal left out (they are the opening position), and so are a year-end close and its reversal (no cash,
// and no period's profit: the net profit above leaves them out too), sorted by what it moved: cash (it has a cash or bank
// line), non-cash with an income or expense line (depreciation, a credit sale, an accrual), or a non-cash transfer between
// balance-sheet ledgers only. Answers each ledger's movement in each kind, and the receipts and payments of the cash ledgers.
const GA_CASH_SQL = `
WITH v AS (
  SELECT v.id FROM ga_vouchers v LEFT JOIN ga_vouchers o ON o.id = v.reversal_of_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
     AND v.voucher_type <> 'opening' AND COALESCE(o.voucher_type <> 'opening', true)
     AND v.source_type IS DISTINCT FROM 'yearend' AND COALESCE(o.source_type <> 'yearend', true)
),
ln AS (
  SELECT ln.voucher_id, ln.ledger_id, ln.debit, ln.credit FROM ga_voucher_lines ln JOIN v ON v.id = ln.voucher_id
),
kind AS (
  SELECT voucher_id, bool_or(ledger_id = ANY($4::int[])) AS has_cash, bool_or(ledger_id = ANY($5::int[])) AS has_pl
    FROM ln GROUP BY voucher_id
)
SELECT ln.ledger_id,
       CASE WHEN k.has_cash THEN 'cash' WHEN k.has_pl THEN 'noncash_pl' ELSE 'noncash_bs' END AS kind,
       SUM(ln.debit - ln.credit) AS mv, SUM(ln.debit) AS debit, SUM(ln.credit) AS credit, COUNT(DISTINCT ln.voucher_id)::int AS vouchers
  FROM ln JOIN kind k ON k.voucher_id = ln.voucher_id
 GROUP BY ln.ledger_id, 2`;

export const GA_CASH_METHODS = Object.freeze(['direct', 'indirect']);

// The cash flow statement for [from, to], by the direct method (each cash movement classed by the ledger on its other side) or the
// indirect (the net profit, the non-cash items added back, the changes in working capital, then investing and financing). Both start
// from the cash and bank balance before the period (with the Opening voucher's) and end at the balance as at `to`, to the paisa.
// A ledger with no cash-flow class of its own is unclassified and shown so; with `suggest`, a balance-sheet ledger takes the class its
// group suggests, labelled a suggestion. Income and expense ledgers are operating unless they say otherwise.
export async function gaCashFlow(bookId, { from, to, method, suggest } = {}) {
  const range = gaExtRange(from, to, { needFrom: true });
  const how = gaExtChoice(method, GA_CASH_METHODS, 'method', 'direct');
  const useSuggest = ['1', 'true', true].includes(suggest);
  const fig = await gaExtFigures(bookId, { from: range.from, to: range.to });
  const kinds = gaLedgerKinds(fig.tree);
  const cashIds = fig.ledgers.filter(kinds.isCash).map(l => l.id);
  const plIds = fig.ledgers.filter(kinds.isPl).map(l => l.id);
  const moves = await q(GA_CASH_SQL, [bookId, range.from, range.to, cashIds, plIds]);
  const byId = new Map(fig.ledgers.map(l => [l.id, l]));
  const cashSet = new Set(cashIds);
  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
  const opening = sum(fig.ledgers.filter(kinds.isCash), l => l.opening);
  const closing = sum(fig.ledgers.filter(kinds.isCash), l => l.closing);
  const receipts = sum(moves.filter(m => m.kind === 'cash' && cashSet.has(m.ledger_id)), m => gaToPaise(m.debit));
  const payments = sum(moves.filter(m => m.kind === 'cash' && cashSet.has(m.ledger_id)), m => gaToPaise(m.credit));

  // Each ledger's class, and where it came from: its own, the suggestion of its group, or none.
  const classOf = l => {
    if (l.cash_flow_class) return { cls: l.cash_flow_class, how: 'own' };
    if (kinds.isPl(l)) return { cls: 'operating', how: 'income_expense' };
    const s = useSuggest ? gaSuggestedClass(fig.tree, l) : null;
    return s ? { cls: s.class, how: 'suggested', group: s.group } : { cls: 'unclassified', how: 'none' };
  };
  const per = new Map();   // ledger id -> { cash, noncash_pl, noncash_bs } movement (debit positive)
  for (const m of moves) {
    if (cashSet.has(m.ledger_id)) continue;
    if (!per.has(m.ledger_id)) per.set(m.ledger_id, { cash: 0, noncash_pl: 0, noncash_bs: 0 });
    per.get(m.ledger_id)[m.kind] += gaToPaise(m.mv);
  }
  const line = (l, amount, extra = {}) => {
    const c = classOf(l);
    return { ledger_id: l.id, label: l.name, hint: l.group_name, amount_paise: amount, class: c.cls, class_source: c.how,
      ...(c.how === 'suggested' ? { suggested_by: c.group } : {}), ...(c.how === 'none' && !kinds.isPl(l) ? { suggestion: gaSuggestedClass(fig.tree, l)?.class ?? null } : {}), ...extra };
  };
  const sections = { operating: [], investing: [], financing: [], unclassified: [] };
  let net = null;
  let adjustments = [];

  if (how === 'direct') {
    for (const [id, m] of per) {
      if (m.cash === 0) continue;
      const l = byId.get(id);
      if (!l) continue;
      const row = line(l, -m.cash);
      sections[row.class].push(row);
    }
  } else {
    net = -sum(fig.ledgers.filter(kinds.isPl), l => l.mv);
    for (const [id, m] of per) {
      const l = byId.get(id);
      if (!l) continue;
      const c = classOf(l);
      if (kinds.isPl(l)) {
        // An income or expense ledger classed investing or financing (interest received, say): its cash part moves from operating to
        // its own class, so the net profit stays whole above.
        if (c.cls !== 'operating' && c.cls !== 'unclassified' && m.cash !== 0) {
          adjustments.push(line(l, m.cash, { note: `shown under ${c.cls}` }));
          sections[c.cls].push(line(l, -m.cash));
        }
        continue;
      }
      if (c.cls === 'operating') {
        const change = -(m.cash + m.noncash_pl);
        if (change !== 0) sections.operating.push(line(l, change, { note: 'change in working capital' }));
      } else if (c.cls === 'unclassified') {
        const change = -(m.cash + m.noncash_pl);
        if (change !== 0) sections.unclassified.push(line(l, change));
      } else {
        // Investing or financing: the part that moved against income or expense with no cash (depreciation, interest accrued) is a
        // non-cash item added back to the profit; the cash part is the section's.
        if (m.noncash_pl !== 0) adjustments.push(line(l, -m.noncash_pl, { note: 'non-cash item' }));
        if (m.cash !== 0) sections[c.cls].push(line(l, -m.cash));
      }
    }
  }
  const byAmount = (a, b) => Math.abs(b.amount_paise) - Math.abs(a.amount_paise) || a.label.localeCompare(b.label);
  for (const list of Object.values(sections)) list.sort(byAmount);
  adjustments = adjustments.sort(byAmount);
  const totals = Object.fromEntries(Object.entries(sections).map(([k, rows]) => [k, sum(rows, r => r.amount_paise)]));
  const operatingTotal = how === 'indirect' ? net + sum(adjustments, r => r.amount_paise) + totals.operating : totals.operating;
  const change = operatingTotal + totals.investing + totals.financing + totals.unclassified;
  if (change !== closing - opening) {
    throw new Error(`gaCashFlow: the ${how} method's change ${change} is not the cash ledgers' ${closing - opening}`);
  }
  const transfers = sum([...per.values()], m => Math.max(m.noncash_bs, 0));
  const unclassifiedCount = sections.unclassified.length;
  return {
    book_id: bookId, from: range.from, to: range.to, method: how, suggest: useSuggest,
    opening_paise: opening, closing_paise: closing, receipts_paise: receipts, payments_paise: payments,
    net_profit_paise: net, adjustments,
    sections: GA_CASH_CLASSES.concat('unclassified').map(key => ({
      key, label: key === 'unclassified' ? 'Unclassified' : `${key[0].toUpperCase()}${key.slice(1)} activities`, rows: sections[key],
      total_paise: key === 'operating' ? operatingTotal : totals[key],
    })),
    net_change_paise: change,
    notes: [
      'The Opening voucher is the opening position, not cash that moved.',
      ...(unclassifiedCount ? [`${unclassifiedCount} ledger${unclassifiedCount === 1 ? ' has' : 's have'} no cash-flow class: set it on the ledger, or turn on the group suggestions.`] : []),
      ...(transfers ? ['Transfers between balance-sheet ledgers that moved no cash (an asset bought on credit, say) are left out (AS 3).'] : []),
      'The classification of ledgers needs professional confirmation (design §14).',
    ],
  };
}

// ── General ledger ───────────────────────────────────────────────────────────────────────────────────────────────

// $1 book, $2 from (or NULL), $3 to, $4 how many entries at most. Every posted line of the book up to $3 with its ledger's running
// balance (a running sum over ALL of the ledger's lines, so the first entry shown already carries its opening), the entries from $2
// on, and each ledger's opening and closing; with each entry's other ledgers, each once, the first few.
const GA_GL_SQL = `
WITH posted AS (
  SELECT ln.ledger_id, ln.voucher_id, ln.line_no, ln.debit, ln.credit, ln.narration AS line_narration,
         v.number, v.voucher_date, v.voucher_type, v.narration, v.posted_at, v.source_type, v.source_id, v.source_key, v.reference,
         SUM(ln.debit - ln.credit) OVER (PARTITION BY ln.ledger_id ORDER BY v.voucher_date, v.posted_at, v.id, ln.line_no ROWS UNBOUNDED PRECEDING) AS balance
    FROM ga_voucher_lines ln
    JOIN ga_vouchers v ON v.id = ln.voucher_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $3::text
),
shown AS (
  SELECT * FROM posted WHERE $2::text IS NULL OR voucher_date >= $2::text
),
lsum AS (
  SELECT ledger_id,
         COALESCE(SUM(debit - credit) FILTER (WHERE $2::text IS NOT NULL AND voucher_date < $2::text), 0) AS opening,
         SUM(debit - credit) AS closing
    FROM posted GROUP BY ledger_id
),
cut AS (
  SELECT s.*, l.name AS ledger_name FROM shown s JOIN ga_ledgers l ON l.id = s.ledger_id
   ORDER BY lower(l.name), s.ledger_id, s.voucher_date, s.posted_at, s.voucher_id, s.line_no
   LIMIT $4::int
)
SELECT
  (SELECT COUNT(*)::int FROM shown) AS entry_count,
  (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY lower(x.name), x.id), '[]'::jsonb) FROM (
     SELECT l.id, l.name, g.name AS group_name, ls.opening, ls.closing
       FROM lsum ls
       JOIN ga_ledgers l ON l.id = ls.ledger_id
       JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id) x) AS ledgers,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'ledger_id', c.ledger_id, 'voucher_id', c.voucher_id, 'number', c.number, 'voucher_date', c.voucher_date,
            'voucher_type', c.voucher_type, 'narration', COALESCE(c.line_narration, c.narration), 'debit', c.debit, 'credit', c.credit,
            'balance', c.balance, 'source_type', c.source_type, 'source_id', c.source_id, 'source_key', c.source_key, 'reference', c.reference,
            'others', (SELECT COALESCE(jsonb_agg(o.name ORDER BY o.first_line), '[]'::jsonb)
                         FROM (SELECT fl.name, MIN(x.line_no) AS first_line FROM ga_voucher_lines x JOIN ga_ledgers fl ON fl.id = x.ledger_id
                                WHERE x.voucher_id = c.voucher_id AND x.ledger_id <> c.ledger_id GROUP BY fl.id, fl.name) o))
          ORDER BY lower(c.ledger_name), c.ledger_id, c.voucher_date, c.posted_at, c.voucher_id, c.line_no), '[]'::jsonb) FROM cut c) AS entries`;

const gaAgainst = names => names.slice(0, GA_AGAINST_MAX).join(', ') + (names.length > GA_AGAINST_MAX ? '…' : '');

// Every ledger of the book with a posted line, each with its opening, its entries in the period (running balance) and its closing:
// the general ledger. At most GA_GL_MAX_ENTRIES entries in one answer; past that it says so (truncated), and the totals still are
// every ledger's.
export async function gaGeneralLedger(bookId, { from, to, max = GA_GL_MAX_ENTRIES } = {}) {
  const range = gaExtRange(from, to);
  const row = await one(GA_GL_SQL, [bookId, range.from, range.to, max]);
  const entries = new Map();
  for (const e of row.entries) {
    if (!entries.has(e.ledger_id)) entries.set(e.ledger_id, []);
    entries.get(e.ledger_id).push({
      voucher_id: e.voucher_id, number: e.number, voucher_date: e.voucher_date, voucher_type: e.voucher_type, narration: e.narration,
      against: gaAgainst(e.others), debit_paise: gaToPaise(e.debit), credit_paise: gaToPaise(e.credit), balance_paise: gaToPaise(e.balance),
      source: e.source_type ? { type: e.source_type, id: e.source_id, key: e.source_key } : null, reference: e.reference,
    });
  }
  const ledgers = row.ledgers.map(l => {
    const list = entries.get(l.id) ?? [];
    return {
      id: l.id, name: l.name, group_name: l.group_name, opening_paise: gaToPaise(l.opening), closing_paise: gaToPaise(l.closing),
      debit_paise: list.reduce((s, e) => s + e.debit_paise, 0), credit_paise: list.reduce((s, e) => s + e.credit_paise, 0), entries: list,
    };
  }).filter(l => l.entries.length || l.opening_paise !== 0 || l.closing_paise !== 0);
  return { book_id: bookId, from: range.from, to: range.to, ledgers, entry_count: row.entry_count, truncated: row.entry_count > max };
}

// ── Registers ────────────────────────────────────────────────────────────────────────────────────────────────────

// Which vouchers each register lists (Tally's registers). The day book is every type.
export const GA_REGISTERS = Object.freeze({
  'day-book': Object.freeze({ label: 'Day Book', types: null }),
  sales: Object.freeze({ label: 'Sales Register', types: Object.freeze(['sales']) }),
  purchase: Object.freeze({ label: 'Purchase Register', types: Object.freeze(['purchase']) }),
  journal: Object.freeze({ label: 'Journal Register', types: Object.freeze(['journal']) }),
  'credit-note': Object.freeze({ label: 'Credit Note Register', types: Object.freeze(['credit_note']) }),
  'debit-note': Object.freeze({ label: 'Debit Note Register', types: Object.freeze(['debit_note']) }),
  receipt: Object.freeze({ label: 'Receipt Register', types: Object.freeze(['receipt']) }),
  payment: Object.freeze({ label: 'Payment Register', types: Object.freeze(['payment']) }),
  contra: Object.freeze({ label: 'Contra Register', types: Object.freeze(['contra']) }),
});

// $1 book, $2 from, $3 to, $4 types (or NULL for all), $5 the party groups' ids, $6 how many at most. Each posted voucher with its
// party (the voucher's own party ledger, else the first line on a party's ledger), its GST rows summed (a reversed voucher's tax rows
// are void: they are left out, and so are the voucher's figures from the totals), what reversed it and the ERP document it came from.
const GA_REGISTER_SQL = `
SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.narration, v.reference, v.total, v.reversed_by_id, rb.number AS reversed_by_number,
       v.reversal_of_id, ro.number AS reversal_of_number, v.source_type, v.source_id, v.source_key, v.created_by, v.approved_by, v.posted_by, v.self_approved,
       COALESCE(pl.id, fp.id) AS party_ledger_id, COALESCE(pl.name, fp.name) AS party_name,
       COALESCE(t.taxable, 0) AS taxable, COALESCE(t.cgst, 0) AS cgst, COALESCE(t.sgst, 0) AS sgst, COALESCE(t.igst, 0) AS igst,
       COALESCE(t.cess, 0) AS cess, COALESCE(t.rows, 0)::int AS tax_rows, t.gstin
  FROM ga_vouchers v
  LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
  LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
  LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id AND pl.book_id = v.book_id
  LEFT JOIN LATERAL (
    SELECT fl.id, fl.name FROM ga_voucher_lines x JOIN ga_ledgers fl ON fl.id = x.ledger_id
     WHERE x.voucher_id = v.id AND (fl.party_type IS NOT NULL OR fl.group_id = ANY($5::int[]))
     ORDER BY x.line_no LIMIT 1) fp ON v.party_ledger_id IS NULL
  LEFT JOIN LATERAL (
    SELECT SUM(x.taxable_value) AS taxable, SUM(x.cgst) AS cgst, SUM(x.sgst) AS sgst, SUM(x.igst) AS igst, SUM(x.cess) AS cess,
           COUNT(*) AS rows, MIN(x.party_gstin) AS gstin
      FROM ga_voucher_taxes x WHERE x.voucher_id = v.id AND x.tax_kind = 'gst') t ON v.reversed_by_id IS NULL
 WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
   AND ($4::text[] IS NULL OR v.voucher_type = ANY($4::text[]))
 ORDER BY v.voucher_date, v.posted_at, v.id
 LIMIT $6::int`;

// A register for [from, to]: its vouchers, each with party, taxable value, CGST, SGST, IGST, cess and total, the reversed ones marked
// and kept out of the totals, a line per month, and the totals.
export async function gaRegister(bookId, { kind, from, to, type } = {}) {
  const which = gaExtChoice(kind, Object.keys(GA_REGISTERS), 'kind', 'day-book');
  const range = gaExtRange(from, to, { needFrom: true });
  let types = GA_REGISTERS[which].types;
  if (which === 'day-book' && type) {
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(GA_VOUCHER_TYPES, type)) {
      throw gaBad(`type must be one of: ${Object.keys(GA_VOUCHER_TYPES).join(', ')}.`, 'type');
    }
    types = [type];
  }
  const partyGroups = await q(
    `WITH RECURSIVE walk AS (
       SELECT id FROM ga_groups WHERE book_id = $1 AND lower(name) = ANY($2::text[])
       UNION
       SELECT g.id FROM ga_groups g JOIN walk w ON g.parent_id = w.id WHERE g.book_id = $1)
     SELECT id FROM walk`, [bookId, GA_PARTY_GROUPS.map(n => n.toLowerCase())]);
  const rows = await q(GA_REGISTER_SQL, [bookId, range.from, range.to, types ? [...types] : null, partyGroups.map(g => g.id), GA_REGISTER_MAX + 1]);
  const vouchers = rows.slice(0, GA_REGISTER_MAX).map(v => ({
    id: v.id, number: v.number, voucher_date: v.voucher_date, voucher_type: v.voucher_type, narration: v.narration, reference: v.reference,
    party_ledger_id: v.party_ledger_id, party_name: v.party_name, party_gstin: v.gstin,
    taxable_paise: gaToPaise(v.taxable), cgst_paise: gaToPaise(v.cgst), sgst_paise: gaToPaise(v.sgst), igst_paise: gaToPaise(v.igst),
    cess_paise: gaToPaise(v.cess), tax_rows: v.tax_rows, total_paise: gaToPaise(v.total),
    reversed: v.reversed_by_id != null, reversed_by_number: v.reversed_by_number, reversal_of_number: v.reversal_of_number,
    source: v.source_type ? { type: v.source_type, id: v.source_id, key: v.source_key } : null,
    created_by: v.created_by, approved_by: v.approved_by, posted_by: v.posted_by, self_approved: v.self_approved,
  }));
  const counted = vouchers.filter(v => !v.reversed);
  const total = key => counted.reduce((s, v) => s + v[key], 0);
  const months = new Map();
  for (const v of counted) {
    const key = v.voucher_date.slice(0, 7);
    if (!months.has(key)) months.set(key, { month: key, label: gaColumnLabel({ from: `${key}-01`, to: gaMonthEnd(`${key}-01`) }), count: 0, taxable_paise: 0, tax_paise: 0, total_paise: 0 });
    const m = months.get(key);
    m.count += 1;
    m.taxable_paise += v.taxable_paise;
    m.tax_paise += v.cgst_paise + v.sgst_paise + v.igst_paise + v.cess_paise;
    m.total_paise += v.total_paise;
  }
  return {
    book_id: bookId, kind: which, label: GA_REGISTERS[which].label, from: range.from, to: range.to, vouchers,
    truncated: rows.length > GA_REGISTER_MAX, months: [...months.values()],
    totals: {
      count: counted.length, reversed: vouchers.length - counted.length, taxable_paise: total('taxable_paise'), cgst_paise: total('cgst_paise'),
      sgst_paise: total('sgst_paise'), igst_paise: total('igst_paise'), cess_paise: total('cess_paise'), total_paise: total('total_paise'),
    },
  };
}

// ── Ratios ───────────────────────────────────────────────────────────────────────────────────────────────────────

// A ratio from two whole-paise figures, to two places, or null with the reason when it cannot be worked out. PURE.
export function gaRatio(numerator, denominator, { scale = 1, places = 2 } = {}) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  const f = 10 ** places;
  return Math.round((numerator * scale / denominator) * f) / f;
}

// Sums of a balance sheet's statutory lines (the icai_noncorp or schedule3 mapping) as at a day, from one figures set.
function gaLineSums(fig, template, overrides) {
  const kinds = gaLedgerKinds(fig.tree);
  const sums = {};
  for (const l of fig.ledgers.filter(x => !kinds.isPl(x))) {
    const { line } = gaResolveLine({ ledger: l, tree: fig.tree, template, overrides });
    const side = template.bs.find(x => x.key === line)?.side;
    sums[line] = (sums[line] ?? 0) + (side === 'liability' ? -l.closing : l.closing);
  }
  return sums;
}

// The ratios of [from, to] (design MASTER §4 B50): current, quick, debtor days, creditor days, stock turnover, gross profit % and net
// profit %, each with the figures it is made of and how, from the balance sheet as at `to` (and as at the day before `from`, for the
// averages) in the book's statement mapping, and the profit and loss account of the period in Tally's layout.
export async function gaRatios(bookId, { from, to, template } = {}) {
  const range = gaExtRange(from, to, { needFrom: true });
  const tplKey = gaExtChoice(template, GA_TEMPLATE_KEYS, 'template', GA_DEFAULT_TEMPLATE);
  const tpl = GA_TEMPLATES[tplKey];
  const mapping = await gaMappingOf(bookId, tplKey);
  const [endFig, startFig] = await Promise.all([
    gaExtFigures(bookId, { from: range.from, to: range.to }),
    gaExtFigures(bookId, { from: null, to: gaAddDays(range.from, -1) }),
  ]);
  const pl = await gaProfitLossColumns(bookId, [range], { format: 'tally' });
  const end = gaLineSums(endFig, tpl, mapping.overrides);
  const start = gaLineSums(startFig, tpl, mapping.overrides);
  const pick = (sums, keys) => keys.reduce((s, k) => s + (sums[k] ?? 0), 0);
  const currentAssetKeys = tpl.bs.filter(l => l.section === 'Current assets').map(l => l.key);
  const currentLiabKeys = tpl.bs.filter(l => l.section === 'Current liabilities').map(l => l.key);
  const ca = pick(end, currentAssetKeys);
  const cl = pick(end, currentLiabKeys);
  const inv = pick(end, ['inventories']);
  const invStart = pick(start, ['inventories']);
  const recv = pick(end, ['trade_receivables']);
  const recvStart = pick(start, ['trade_receivables']);
  const pay = pick(end, ['trade_payables']);
  const payStart = pick(start, ['trade_payables']);
  const days = gaDaysIn(range.from, range.to);
  // The Trading account's income side (Sales Accounts and Direct Incomes, the closing-stock ledger left out) less the gross profit is
  // the cost of goods sold: opening stock, purchases and direct expenses, less closing stock.
  const tradingIncome = pl.sections[0].cr.rows.filter(r => r.kind === 'group' && r.depth === 0).reduce((s, r) => s + r.values[0], 0);
  const sumUnder = name => endFig.ledgers.filter(l => endFig.tree.under(l.group_id, name) && !gaIsChangeLedger(endFig, l))
    .reduce((s, l) => s + (l.nature === 'income' ? -l.mv : l.mv), 0);
  const revenue = sumUnder('Sales Accounts');
  const purchases = sumUnder('Purchase Accounts');
  const gross = pl.gross_profit[0];
  const net = pl.net_profit[0];
  const cogs = tradingIncome - gross;
  const avg = (a, b) => Math.round((a + b) / 2);
  const ratio = (key, label, value, formula, parts, unit = '') => ({ key, label, value, unit, formula, parts,
    ...(value == null ? { why: 'The figure it divides by is nil, so the ratio cannot be worked out.' } : {}) });
  const ratios = [
    ratio('current', 'Current ratio', gaRatio(ca, cl), 'Current assets ÷ current liabilities',
      [{ label: 'Current assets', paise: ca }, { label: 'Current liabilities', paise: cl }], ':1'),
    ratio('quick', 'Quick ratio', gaRatio(ca - inv, cl), '(Current assets − inventories) ÷ current liabilities',
      [{ label: 'Current assets less inventories', paise: ca - inv }, { label: 'Current liabilities', paise: cl }], ':1'),
    ratio('debtor_days', 'Debtor days', gaRatio(avg(recv, recvStart), revenue, { scale: days, places: 0 }),
      `Average trade receivables ÷ revenue × ${days} days`,
      [{ label: 'Average trade receivables', paise: avg(recv, recvStart) }, { label: 'Revenue (Sales Accounts)', paise: revenue }], ' days'),
    ratio('creditor_days', 'Creditor days', gaRatio(avg(pay, payStart), purchases, { scale: days, places: 0 }),
      `Average trade payables ÷ purchases × ${days} days`,
      [{ label: 'Average trade payables', paise: avg(pay, payStart) }, { label: 'Purchases (Purchase Accounts)', paise: purchases }], ' days'),
    ratio('stock_turnover', 'Stock turnover', gaRatio(cogs, avg(inv, invStart)), 'Cost of goods sold ÷ average inventory',
      [{ label: 'Cost of goods sold', paise: cogs }, { label: 'Average inventory', paise: avg(inv, invStart) }], ' times'),
    ratio('gp_pct', 'Gross profit %', gaRatio(gross, revenue, { scale: 100 }), 'Gross profit ÷ revenue × 100',
      [{ label: 'Gross profit', paise: gross }, { label: 'Revenue (Sales Accounts)', paise: revenue }], '%'),
    ratio('np_pct', 'Net profit %', gaRatio(net, revenue, { scale: 100 }), 'Net profit ÷ revenue × 100',
      [{ label: 'Net profit', paise: net }, { label: 'Revenue (Sales Accounts)', paise: revenue }], '%'),
  ];
  return {
    book_id: bookId, from: range.from, to: range.to, days, template: tplKey, mapping_status: mapping.status, ratios,
    notes: [
      `Balance-sheet figures are the ${tpl.label} lines as the book's mapping places them (${mapping.status === 'confirmed' ? 'confirmed' : 'not yet confirmed'}).`,
      'Averages are of the balance the day before the period began and the balance at its end.',
      'Cost of goods sold is revenue and other trading income less the gross profit, with opening and closing stock (Tally\'s Trading account).',
    ],
  };
}
