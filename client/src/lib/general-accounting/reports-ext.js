// What the Reports, overview and exports slice (S6, design 2026-11-20 §8.6; MASTER §3, §6, §8) decides without drawing anything: every
// report tab and the groups the Reports page draws them in, the period a report opens on, the related reports of each, what a statement
// shows (detailed or condensed, the lines hidden), the columns of a columnar report, the Overview's tiles, and the words of a share.
// The components in components/general-accounting/reports/ and the pages Reports.jsx, Overview.jsx and DataExport.jsx only draw what
// these say.
//
// Pure ESM, no React, no DOM: the server tests import this file by relative path and the browser bundles it as written. Client code:
// no Object.hasOwn and no .at() (the ERP's browser baseline). Dates are 'YYYY-MM-DD' text, worked on as UTC days.
import { gaFormatINR } from './money.js';
import { gaFyOf, gaIsValidDate } from './fy.js';

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const pad = n => String(n).padStart(2, '0');

// ── The tabs ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Every report of the Reports page, by the key of its path (/general-accounting/reports/<key>, the route contract of MASTER §6), in
// four groups. The Foundation's five (Trial Balance, Ledger, Journal Register, Parallel Run, Self-approved) keep their keys and their
// screens; the rest are this slice's. `register` names the register a tab reads (GET /general-accounting/reports/register?kind=).
// `optional` is a tab whose screen another slice builds (the consolidated statements, S8): it is drawn only once that screen exists.
// `side` names the item-wise register a tab reads (own invoicing, GET /general-accounting/reports/item-register?side=).
const TAB = (key, label, more = {}) => Object.freeze({ key, label, ...more });
export const GA_REPORT_GROUPS = Object.freeze([
  Object.freeze({ label: 'Statements', items: Object.freeze([
    TAB('trial-balance', 'Trial Balance'), TAB('profit-loss', 'Profit & Loss'), TAB('balance-sheet', 'Balance Sheet'),
    TAB('cash-flow', 'Cash Flow'), TAB('ratios', 'Ratios'),
  ]) }),
  Object.freeze({ label: 'Books', items: Object.freeze([
    TAB('ledger', 'Ledger'), TAB('general-ledger', 'General Ledger'), TAB('day-book', 'Day Book', { register: 'day-book' }),
    TAB('journal-register', 'Journal'), TAB('sales-register', 'Sales', { register: 'sales' }), TAB('purchase-register', 'Purchase', { register: 'purchase' }),
    TAB('sales-items', 'Item-wise Sales', { side: 'sales' }), TAB('purchase-items', 'Item-wise Purchases', { side: 'purchase' }),
  ]) }),
  Object.freeze({ label: 'Analysis', items: Object.freeze([
    TAB('columnar', 'Columnar'), TAB('cash-projection', 'Projection'), TAB('exceptions', 'Exceptions'), TAB('pending-orders', 'Pending Orders'),
    TAB('consolidated', 'Consolidated', { optional: true }),
  ]) }),
  Object.freeze({ label: 'Checks', items: Object.freeze([
    TAB('closing-stock', 'Closing Stock'), TAB('mapping', 'Mapping'), TAB('parallel-run', 'Parallel Run'), TAB('self-approved', 'Self-approved'),
    TAB('waiting-items', 'Waiting for ERP'),
  ]) }),
]);

// Every tab, flat, in the groups' order.
export const GA_REPORT_TABS = Object.freeze(GA_REPORT_GROUPS.flatMap(g => g.items));

// The groups as the page draws them: an optional tab only when its screen is there (`present(key)`).
export function gaReportGroups(present = () => false) {
  return GA_REPORT_GROUPS.map(g => ({ label: g.label, items: g.items.filter(t => !t.optional || present(t.key)) })).filter(g => g.items.length);
}

// The tab of every report: the first part of the path after /general-accounting/reports/, when it is one of the tabs; anything else
// (nothing, a slip, 'constructor') is the trial balance, as it always was.
export function gaReportTab(path) {
  const first = String(path ?? '').split('/').filter(Boolean)[0];
  return GA_REPORT_TABS.some(t => t.key === first) ? first : 'trial-balance';
}
export const gaTabOf = key => GA_REPORT_TABS.find(t => t.key === key) ?? null;
export const gaTabLabel = key => gaTabOf(key)?.label ?? 'Report';

// ── The period ───────────────────────────────────────────────────────────────────────────────────────────────────

// The query a report reads, with the session's period (useGaPeriod: Alt+F2, the period every screen opens on) where the URL names
// none. In the books' first year the period opens on the day the books begin (ruling R58), as the Foundation's reports do, so the
// Opening voucher is the opening and not a period's movement. A period chosen in the URL is never moved. PURE: answers a new
// URLSearchParams and changes nothing it was given.
export function gaWithPeriod(params, period, booksBegin) {
  const out = new URLSearchParams(params);
  const from = out.get('from');
  const to = out.get('to');
  if (gaIsValidDate(from) || gaIsValidDate(to)) return out;
  if (!period || !gaIsValidDate(period.from) || !gaIsValidDate(period.to)) return out;
  const start = gaIsValidDate(booksBegin) && period.from < booksBegin && booksBegin <= period.to ? booksBegin : period.from;
  out.set('from', start);
  out.set('to', period.to);
  return out;
}

const utc = day => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const dayOf = t => { const d = new Date(t); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
export const gaAddDays = (day, n) => dayOf(utc(day) + n * 86400000);
export const gaMonthEnd = day => { const [y, m] = day.split('-').map(Number); return dayOf(Date.UTC(y, m, 0)); };
export function gaAddMonths(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`;
}

// The quick periods of the period dialog (F2), around a day: this month, last month, this quarter, the year to date, the year, the last
// year. PURE.
export function gaPeriodChoices(day) {
  if (!gaIsValidDate(day)) return [];
  const fy = gaFyOf(day);
  const monthStart = `${day.slice(0, 8)}01`;
  const lastMonthStart = gaAddMonths(monthStart, -1);
  const fyMonth = ((Number(day.slice(5, 7)) + 8) % 12);           // 0 for April
  const quarterStart = gaAddMonths(fy.start, Math.floor(fyMonth / 3) * 3);
  const lastFy = gaFyOf(gaAddDays(fy.start, -1));
  return [
    { key: 'month', label: 'This month', from: monthStart, to: gaMonthEnd(day) },
    { key: 'last-month', label: 'Last month', from: lastMonthStart, to: gaMonthEnd(lastMonthStart) },
    { key: 'quarter', label: 'This quarter', from: quarterStart, to: gaMonthEnd(gaAddMonths(quarterStart, 2)) },
    { key: 'ytd', label: 'Year to date', from: fy.start, to: day },
    { key: 'year', label: `FY ${fy.label}`, from: fy.start, to: fy.end },
    { key: 'last-year', label: `FY ${lastFy.label}`, from: lastFy.start, to: lastFy.end },
  ];
}

// ── Related reports (Ctrl+O) ─────────────────────────────────────────────────────────────────────────────────────
// What each report leads to, beside the drill-down: the reports a person reading it opens next. Each a tab key, or a workspace path.
const W = (to, label) => Object.freeze({ to, label });
export const GA_RELATED = Object.freeze({
  'trial-balance': ['profit-loss', 'balance-sheet', 'general-ledger', 'columnar', 'parallel-run'],
  'profit-loss': ['balance-sheet', 'columnar', 'ratios', 'cash-flow', 'closing-stock', 'mapping', 'trial-balance'],
  'balance-sheet': ['profit-loss', 'ratios', 'cash-flow', 'closing-stock', 'mapping', W('receivables', 'Receivables'), W('payables', 'Payables')],
  'cash-flow': ['cash-projection', 'balance-sheet', 'profit-loss', W('banking', 'Banking')],
  ratios: ['balance-sheet', 'profit-loss', 'mapping'],
  ledger: ['general-ledger', 'trial-balance', W('vouchers', 'Day Book (vouchers)')],
  'general-ledger': ['trial-balance', 'ledger', 'day-book'],
  'day-book': ['journal-register', 'sales-register', 'purchase-register', W('vouchers', 'Vouchers')],
  'journal-register': ['day-book', 'self-approved'],
  'sales-register': ['day-book', W('receivables', 'Receivables'), W('compliance', 'GST returns data')],
  'purchase-register': ['day-book', W('payables', 'Payables'), W('compliance', 'GST returns data')],
  columnar: ['profit-loss', 'balance-sheet', 'trial-balance'],
  'cash-projection': ['cash-flow', W('receivables', 'Receivables'), W('payables', 'Payables'), W('planning', 'Recurring entries')],
  exceptions: ['day-book', W('compliance', 'Compliance rules')],
  'closing-stock': ['profit-loss', 'balance-sheet'],
  mapping: ['balance-sheet', 'profit-loss'],
  'parallel-run': ['trial-balance'],
  'self-approved': ['journal-register'],
});
export function gaRelatedOf(tab) {
  const list = has(GA_RELATED, tab) ? GA_RELATED[tab] : [];
  return list.map(item => (typeof item === 'string' ? { tab: item, label: gaTabLabel(item) } : { to: item.to, label: item.label }));
}

// ── What a statement shows ───────────────────────────────────────────────────────────────────────────────────────

// The rows a statement draws: condensed is its top rows only (the groups or lines at depth 0, and the figures and balancing rows),
// detailed every row; a row hidden (Ctrl+R) is left out, and so is everything beneath a row that is folded (`folded`, a Set of keys).
// PURE: rows are { key, depth, kind, … } in tree order.
export function gaVisibleRows(rows, { detailed = true, hidden = [], folded = new Set() } = {}) {
  const hide = new Set(hidden);
  const out = [];
  let skipBelow = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    const depth = r.depth ?? 0;
    if (skipBelow != null && depth > skipBelow) continue;
    skipBelow = null;
    if (hide.has(r.key)) { skipBelow = depth; continue; }
    if (!detailed && depth > 0 && r.kind !== 'figure' && r.kind !== 'balance') continue;
    out.push(r);
    if (folded.has(r.key)) skipBelow = depth;
  }
  return out;
}

// Whether a row has rows beneath it (it can be folded and opened). PURE.
export function gaHasChildren(rows, index) {
  const r = rows[index];
  const next = rows[index + 1];
  return Boolean(r && next && (next.depth ?? 0) > (r.depth ?? 0));
}

// Hide a line (Ctrl+R), bring back the last one hidden (Ctrl+U), or all of them (Alt+U). PURE: answers a new list.
export const gaHide = (hidden, key) => (key && !hidden.includes(key) ? [...hidden, key] : hidden);
export const gaRestoreLast = hidden => hidden.slice(0, -1);

// A figure as the statements write it: a balance with Dr or Cr, any other figure plain; nothing for null, so a column a row has no
// figure in stays blank (Tally leaves it blank). PURE.
export function gaFigure(paise, { drcr = false, blankZero = false } = {}) {
  if (paise == null) return '';
  if (blankZero && paise === 0) return '';
  return gaFormatINR(paise, { drcr });
}

// ── Columns (the columnar report; Alt+C adds, Alt+D removes, Alt+N repeats month by month) ───────────────────────

export const GA_COLUMNAR_MAX = 13;
// The columns as the server takes them: cols=FROM:TO,FROM:TO, or a day each for a balance sheet. PURE.
export const gaColsParam = (cols, asAt = false) => cols.map(c => (asAt ? c.to : `${c.from}:${c.to}`)).join(',');

// The column Alt+C adds: the period just before the first one, of the same length in whole months when it is whole months, else in
// days; for a balance sheet, the month-end before the earliest day. PURE.
export function gaNextColumn(cols, asAt = false) {
  const first = cols[0];
  if (!first) return null;
  if (asAt) return { from: null, to: gaAddDays(`${first.to.slice(0, 8)}01`, -1) };
  const whole = first.from.slice(8) === '01' && gaMonthEnd(first.to) === first.to;
  if (whole) {
    const months = (Number(first.to.slice(0, 4)) - Number(first.from.slice(0, 4))) * 12 + Number(first.to.slice(5, 7)) - Number(first.from.slice(5, 7)) + 1;
    const from = gaAddMonths(first.from, -months);
    return { from, to: gaAddDays(first.from, -1) };
  }
  const n = Math.round((utc(first.to) - utc(first.from)) / 86400000) + 1;
  const to = gaAddDays(first.from, -1);
  return { from: gaAddDays(to, -(n - 1)), to };
}

// Month-on-month columns between two days (Alt+N), at most GA_COLUMNAR_MAX. PURE.
export function gaMonthColumns(from, to, asAt = false) {
  const out = [];
  for (let start = from; start <= to && out.length < GA_COLUMNAR_MAX; start = gaAddMonths(`${start.slice(0, 8)}01`, 1)) {
    const end = gaMonthEnd(start) < to ? gaMonthEnd(start) : to;
    out.push(asAt ? { from: null, to: end } : { from: start, to: end });
  }
  return out;
}

// ── The Overview's tiles ─────────────────────────────────────────────────────────────────────────────────────────
// Each tile: what it shows, where it opens (a report tab with its period, or a workspace), and whether it is about what needs someone
// (attention: drawn first, small) or a figure of the books (drawn large). The default layout is every tile, attention first.
const TILE = (key, label, kind, more = {}) => Object.freeze({ key, label, kind, ...more });
export const GA_OVERVIEW_TILES = Object.freeze([
  TILE('approvals', 'Approvals waiting', 'attention', { to: 'vouchers?tab=approvals' }),
  TILE('drafts', 'My drafts', 'attention', { to: 'vouchers?tab=drafts' }),
  TILE('unreconciled', 'Bank lines to match', 'attention', { to: 'banking' }),
  TILE('compliance', 'Compliance due in 30 days', 'attention', { to: 'compliance' }),
  TILE('integration', 'Integration exceptions', 'attention', { to: 'integrations' }),
  TILE('cash_bank', 'Cash and bank', 'figure', { report: 'ledger' }),
  TILE('receivables', 'Receivables', 'figure', { to: 'receivables' }),
  TILE('payables', 'Payables', 'figure', { to: 'payables' }),
  TILE('profit_month', 'Profit this month', 'figure', { report: 'profit-loss' }),
  TILE('profit_ytd', 'Profit, year to date', 'figure', { report: 'profit-loss' }),
  TILE('gst', 'GST in the books', 'figure', { to: 'compliance' }),
  TILE('tds', 'TDS in the books', 'figure', { to: 'compliance' }),
  TILE('departments', 'Budget against actual', 'figure', { to: 'planning' }),
]);
export const GA_TILE_KEYS = Object.freeze(GA_OVERVIEW_TILES.map(t => t.key));
export const gaTileOf = key => GA_OVERVIEW_TILES.find(t => t.key === key) ?? null;

// The tiles to draw, in the login's order (its saved layout), the unknown ones dropped; with no layout, every tile. PURE.
export function gaTileLayout(saved) {
  if (!Array.isArray(saved)) return [...GA_TILE_KEYS];
  const known = saved.filter((k, i) => GA_TILE_KEYS.includes(k) && saved.indexOf(k) === i);
  return known;
}
// Move a tile up or down one place (Ctrl+Up / Ctrl+Down), add one (Alt+A), remove one (Alt+D). PURE: a new list.
export function gaTileMove(tiles, key, step) {
  const at = tiles.indexOf(key);
  const to = at + step;
  if (at < 0 || to < 0 || to >= tiles.length) return tiles;
  const out = [...tiles];
  out.splice(at, 1);
  out.splice(to, 0, key);
  return out;
}
export const gaTileAdd = (tiles, key) => (GA_TILE_KEYS.includes(key) && !tiles.includes(key) ? [...tiles, key] : tiles);
export const gaTileRemove = (tiles, key) => tiles.filter(k => k !== key);
export const gaTilesMissing = tiles => GA_TILE_KEYS.filter(k => !tiles.includes(k));

// The figure a tile shows large, and its line beneath, from the Overview's answer: { value, sub, tone, count }. A tile whose figures are
// outside the login's access says so; none is ever made up. `money` formats paise. PURE.
export function gaTileFace(key, tiles, { money = p => gaFormatINR(p) } = {}) {
  const t = tiles ? tiles[key] : null;
  if (!t) return { value: '—', sub: 'Not available', tone: 'muted', available: false };
  if (t.available === false) return { value: '—', sub: t.reason || 'Not in this login\'s access', tone: 'muted', available: false };
  switch (key) {
    case 'approvals': return { value: String(t.count), sub: t.count ? 'waiting for you' : 'nothing waiting', tone: t.count ? 'warn' : 'ok', count: t.count };
    case 'drafts': return { value: String(t.count), sub: t.sent_back ? `${t.sent_back} sent back to you` : (t.waiting ? `${t.waiting} of yours waiting for approval` : 'drafts of yours'), tone: t.sent_back ? 'warn' : 'neutral', count: t.count };
    case 'unreconciled': return { value: String(t.count), sub: t.count ? `oldest ${t.oldest_date}` : 'every line matched', tone: t.count ? 'warn' : 'ok', count: t.count };
    case 'compliance': return { value: String(t.due_count + t.overdue_count), sub: t.overdue_count ? `${t.overdue_count} overdue` : 'due in the next 30 days', tone: t.overdue_count ? 'bad' : (t.due_count ? 'warn' : 'ok'), count: t.due_count + t.overdue_count };
    case 'integration': return { value: String(t.count), sub: t.count ? 'changed, deleted or failed at the source' : 'none', tone: t.count ? 'bad' : 'ok', count: t.count };
    case 'cash_bank': return { value: money(t.total_paise), sub: `${t.accounts.length} account${t.accounts.length === 1 ? '' : 's'}`, tone: t.total_paise < 0 ? 'bad' : 'neutral' };
    case 'receivables': return { value: money(t.bill_wise ? t.total_paise : t.ledger_balance_paise),
      sub: t.bill_wise ? (t.overdue_paise ? `${money(t.overdue_paise)} overdue (${t.overdue_count})` : 'nothing overdue') : 'in the ledgers; no bills recorded yet',
      tone: t.overdue_paise ? 'warn' : 'neutral' };
    case 'payables': return { value: money(t.bill_wise ? t.total_paise : t.ledger_balance_paise),
      sub: t.bill_wise ? (t.overdue_paise ? `${money(t.overdue_paise)} overdue (${t.overdue_count})` : 'nothing overdue') : 'in the ledgers; no bills recorded yet',
      tone: t.overdue_paise ? 'warn' : 'neutral' };
    case 'profit_month': return { value: money(t.net_paise), sub: `${t.from} to ${t.to}`, tone: t.net_paise < 0 ? 'bad' : 'good' };
    case 'profit_ytd': {
      const value = t.with_carried_paise ?? t.net_paise;
      return { value: money(value), sub: t.carried_in_paise != null ? `with ${money(t.carried_in_paise)} carried in from before the books began` : `since ${t.from}`, tone: value < 0 ? 'bad' : 'good' };
    }
    case 'gst': return { value: money(t.payable_paise), sub: t.ledgers ? `output ${money(t.output_paise)} less input ${money(t.input_paise)}` : 'no GST ledgers have a tax role yet', tone: 'neutral' };
    case 'tds': return { value: money(t.payable_paise), sub: t.ledgers ? `payable; ${money(t.receivable_paise)} receivable` : 'no TDS ledgers have a tax role yet', tone: 'neutral' };
    case 'departments': {
      if (!t.rows) return { value: '—', sub: t.reason, tone: 'muted', available: false };
      const b = t.totals.expense.budget_paise;
      const a = t.totals.expense.actual_paise;
      return { value: money(a), sub: b ? `spent of ${money(b)} budgeted to date` : 'no expense budget to date', tone: b && a > b ? 'bad' : 'neutral' };
    }
    default: return { value: '—', sub: '', tone: 'muted' };
  }
}

// The words a share sends (a wa.me or mailto link, opened on the person's own device: General Accounting sends nothing itself): the
// book, the day, and each tile's figure. PURE.
export function gaOverviewShareText(bookName, answer, tiles, { money = p => gaFormatINR(p) } = {}) {
  const lines = [`${bookName} — Overview as on ${answer?.on ?? ''}`];
  for (const key of tiles) {
    const tile = gaTileOf(key);
    const face = gaTileFace(key, answer?.tiles, { money });
    if (tile && face.available !== false) lines.push(`${tile.label}: ${face.value}${face.sub ? ` (${face.sub})` : ''}`);
  }
  lines.push('From General Accounting, CI ERP.');
  return lines.join('\n');
}
export const gaWhatsAppLink = text => `https://wa.me/?text=${encodeURIComponent(text)}`;
export const gaMailLink = (subject, text) => `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;

// ── Words for the statements ─────────────────────────────────────────────────────────────────────────────────────

export const GA_PL_FORMAT_CHOICES = Object.freeze([
  { key: 'tally', label: 'Trading & P&L (Tally)' }, { key: 'icai_noncorp', label: 'ICAI non-corporate' }, { key: 'schedule3', label: 'Schedule III' },
]);
export const GA_COMPARE_CHOICES = Object.freeze([
  { key: 'none', label: 'No comparison' }, { key: 'previous_period', label: 'Previous period' }, { key: 'previous_year', label: 'Previous year' },
]);
export const GA_MAPPING_WHY = Object.freeze({
  confirmed: 'Mapping confirmed', unconfirmed: 'Mapping not confirmed — needs professional confirmation',
});

// The label of a cash-flow class as the screen says it.
export const gaClassLabel = key => ({ operating: 'Operating', investing: 'Investing', financing: 'Financing', unclassified: 'Unclassified' }[key] ?? key);

// What a check of the tax-audit exceptions says, in a word. PURE.
export const gaCheckStatus = status => ({ clear: 'Clear', exceptions: 'Exceptions', rule_not_active: 'Rule not active', needs_data: 'Needs data' }[status] ?? status);
