// General Accounting's own navigation: the shell's route contract (master design 2026-11-20 §6), the pages of the in-module bar
// (components/general-accounting/GaNav.jsx: the slim row and its More menu), and which of them a path is on. The shell (pages/general-accounting/GeneralAccounting.jsx) draws one route for every entry of GA_ROUTES; the keyboard
// layer (keys.js) and the Gateway open screens by these paths only; server/src/ga-shell.test.js holds the three to each other.
//
// Pure ESM, no React, no DOM, no imports: the server tests import it by relative path.

export const GA_BASE = '/general-accounting';

// ── The route contract (master §6) ─────────────────────────────────────────────────────────────────────────────────
// `path` is under GA_BASE ('' is the Gateway). `page` is a file of pages/general-accounting/ (`${page}.jsx`), found through
// import.meta.glob so a screen another part of the build has not landed yet shows "Coming in this build" and never breaks the build;
// `shell` is a screen of the shell's own (components/general-accounting/shell/). `required` pages exist today and must go on
// existing (a test holds them). A path ending in /* takes the rest of the path as the page's own (its tab: useParams()['*']).
// More particular paths come before the general ones under the same first segment, as react-router ranks them too.
export const GA_ROUTES = Object.freeze([
  Object.freeze({ path: '', page: 'Gateway', title: 'Gateway', required: true }),
  Object.freeze({ path: 'overview', page: 'Overview', title: 'Overview', required: true }),
  Object.freeze({ path: 'vouchers', page: 'Vouchers', title: 'Day Book', required: true }),
  Object.freeze({ path: 'vouchers/new/:type', shell: 'VoucherEntry', title: 'Voucher entry' }),
  Object.freeze({ path: 'vouchers/:id/print', page: 'VoucherPrint', title: 'Voucher print', required: true }),
  Object.freeze({ path: 'vouchers/:id', shell: 'VoucherOpen', title: 'Voucher' }),
  Object.freeze({ path: 'receivables/*', page: 'Receivables', title: 'Receivables', required: true }),
  Object.freeze({ path: 'payables/*', page: 'Payables', title: 'Payables', required: true }),
  // own invoicing (design 2026-11-21-ga-own-invoicing §8.6; plan 2026-11-23 Task 20): the customers' orders kept in General Accounting
  Object.freeze({ path: 'sales-orders/*', page: 'SalesOrders', title: 'Sales orders' }),
  // own invoicing (plan 2026-11-23 Task 21): the invoicing masters — item HSN and units, item posting ledgers, invoice settings
  Object.freeze({ path: 'trade-setup/*', page: 'TradeSetup', title: 'Invoicing masters' }),
  Object.freeze({ path: 'banking/*', page: 'Banking', title: 'Banking', required: true }),
  Object.freeze({ path: 'reports/*', page: 'Reports', title: 'Reports', required: true }),
  Object.freeze({ path: 'compliance/*', page: 'Compliance', title: 'Compliance', required: true }),
  Object.freeze({ path: 'planning/*', page: 'Planning', title: 'Planning', required: true }),
  Object.freeze({ path: 'assets/*', page: 'Assets', title: 'Fixed assets' }),
  Object.freeze({ path: 'inbox', page: 'Inbox', title: 'Inbox', required: true }),
  Object.freeze({ path: 'integrations/*', page: 'Integrations', title: 'Integrations', required: true }),
  Object.freeze({ path: 'migration', page: 'Migration', title: 'Migration', required: true }),
  Object.freeze({ path: 'my-work', page: 'MyWork', title: 'My work', required: true }),
  Object.freeze({ path: 'consolidation', page: 'Consolidation', title: 'Consolidation', required: true }),
  Object.freeze({ path: 'setup/data-export', page: 'DataExport', title: 'Data export', required: true }),
  Object.freeze({ path: 'setup/export', page: 'DataExport', title: 'Data export', required: true }),
  Object.freeze({ path: 'setup/*', page: 'Setup', title: 'Setup', required: true }),
]);

// The pages the routes load, each once.
export const GA_PAGES = Object.freeze([...new Set(GA_ROUTES.filter(r => r.page).map(r => r.page))]);

// The voucher types a /vouchers/new/:type path takes, in Tally's key order, and what draws each (master §6): S1's VoucherForm for
// journal and contra; S2's form `components/general-accounting/arap/${arap}Form.jsx` for the rest. Until S2's receipt and payment
// forms land, VoucherForm draws those two (it has always typed them); the four invoice-style types wait for S2.
export const GA_VOUCHER_ROUTE_TYPES = Object.freeze([
  Object.freeze({ type: 'contra', label: 'Contra', key: 'F4', form: 'VoucherForm' }),
  Object.freeze({ type: 'payment', label: 'Payment', key: 'F5', arap: 'Payment', fallback: 'VoucherForm' }),
  Object.freeze({ type: 'receipt', label: 'Receipt', key: 'F6', arap: 'Receipt', fallback: 'VoucherForm' }),
  Object.freeze({ type: 'journal', label: 'Journal', key: 'F7', form: 'VoucherForm' }),
  Object.freeze({ type: 'sales', label: 'Sales', key: 'F8', arap: 'SalesInvoice' }),
  Object.freeze({ type: 'purchase', label: 'Purchase', key: 'F9', arap: 'PurchaseBill' }),
  Object.freeze({ type: 'credit_note', label: 'Credit Note', key: 'Alt+F6', arap: 'CreditNote' }),
  Object.freeze({ type: 'debit_note', label: 'Debit Note', key: 'Alt+F5', arap: 'DebitNote' }),
]);
export const gaVoucherRouteType = type => GA_VOUCHER_ROUTE_TYPES.find(t => t.type === type) ?? null;

// The full path of a path under the module: gaPath('vouchers?tab=drafts') is '/general-accounting/vouchers?tab=drafts', gaPath('')
// the Gateway. A path that already starts at GA_BASE is left as it is.
export function gaPath(rel = '') {
  const text = String(rel ?? '');
  if (text === GA_BASE || text.startsWith(`${GA_BASE}/`) || text.startsWith(`${GA_BASE}?`)) return text;
  const bare = text.replace(/^\/+/, '');
  if (!bare) return GA_BASE;
  return bare.startsWith('?') ? `${GA_BASE}${bare}` : `${GA_BASE}/${bare}`;
}

// Which contract route a pathname (full, or under the module) falls on, or null. ':x' takes one segment that is not empty, a final
// '*' takes whatever is left (nothing included).
export function gaRouteOf(pathname) {
  const full = String(pathname ?? '').split(/[?#]/)[0].replace(/\/+$/, '');
  let rest;
  if (full === GA_BASE || full === '') rest = '';
  else if (full.startsWith(`${GA_BASE}/`)) rest = full.slice(GA_BASE.length + 1);
  else return null;
  const parts = rest ? rest.split('/') : [];
  for (const route of GA_ROUTES) {
    const pattern = route.path ? route.path.split('/') : [];
    let ok = true;
    for (let i = 0; i < pattern.length; i += 1) {
      const p = pattern[i];
      if (p === '*' && i === pattern.length - 1) { i = pattern.length; break; }
      const seg = parts[i];
      if (seg === undefined || seg === '') { ok = false; break; }
      if (p.startsWith(':')) continue;
      if (p !== seg) { ok = false; break; }
    }
    if (!ok) continue;
    const splat = pattern[pattern.length - 1] === '*';
    if (!splat && parts.length !== pattern.length) continue;
    if (splat && parts.length < pattern.length - 1) continue;
    return route;
  }
  return null;
}

// Where Esc goes from a screen reached directly (a link from the sidebar, a bell, a bookmark), when there is no screen of this
// visit to go back to: up one level, as Tally's Esc closes a screen onto the one beneath it. A voucher's print goes to the voucher,
// a voucher or a new voucher to the Day Book, the data export to Setup, and every other screen to the Gateway. The Gateway goes
// nowhere (null).
export function gaParentPath(pathname) {
  const full = String(pathname ?? '').split(/[?#]/)[0].replace(/\/+$/, '');
  if (full === GA_BASE || !full.startsWith(`${GA_BASE}/`)) return null;
  const parts = full.slice(GA_BASE.length + 1).split('/');
  if (parts[0] === 'vouchers' && parts.length >= 3 && parts[2] === 'print' && /^\d+$/.test(parts[1])) return gaPath(`vouchers/${parts[1]}`);
  if (parts[0] === 'vouchers' && parts.length >= 2) return gaPath('vouchers');
  if (parts[0] === 'setup' && (parts[1] === 'data-export' || parts[1] === 'export')) return gaPath('setup');
  return GA_BASE;
}

// The drill path after the router moved (the shell's steps, ShellKeys): this visit's history entries in order, the last the current
// one. `entry` is { key, path, idx }, idx React Router's own number for the entry (the idx in its history state, ShellKeys); `navType`
// the navigation's type. A push adds a step, a replace swaps the last, and Back or Forward to a step held goes back to it. An entry Back
// or Forward reaches that the visit never held — the visit began at a reload, a bookmark or Back into the module, and knows nothing of
// the entries before it; or Back dropped it — takes its place by that number, after the steps before it, so it never counts as a step
// forward (re-review N2): Back from the first step gives that entry alone, and Esc from it goes up a level (gaParentPath) instead of out
// of the module. Only whole numbers place anything: a raw history write that drops React Router's record leaves it numbering every later
// entry NaN (review I1; the client's own writes now keep it), and an entry without a whole number on it and on every step goes at the
// end, as before. A push
// of the entry the steps already end with is that same entry (every push makes a new key), its effect run twice by React's StrictMode
// in development: nothing is added, so the preview's drill path and Esc are production's. Never changes `steps`.
const placed = idx => Number.isInteger(idx) && idx >= 0;
export function gaStepsAfter(steps, entry, navType) {
  const s = [...(steps || [])];
  if (navType === 'PUSH' && s.length && s[s.length - 1].key === entry.key) return s;
  if (!s.length || navType === 'PUSH') return [...s, entry];
  if (navType === 'REPLACE') { s[s.length - 1] = entry; return s; }
  const at = s.findIndex(e => e.key === entry.key);
  if (at >= 0) return s.slice(0, at + 1);
  const indexed = placed(entry.idx) && s.every(e => placed(e.idx));
  return indexed ? [...s.filter(e => e.idx < entry.idx), entry] : [...s, entry];
}

// ── The in-module bar ──────────────────────────────────────────────────────────────────────────────────────────────
// The slim row (design 2026-11-24 §3): seven pages stay on the bar; the rest sit under More, in this order.
export const GA_NAV_MAIN = Object.freeze([
  Object.freeze({ key: 'gateway', label: 'Gateway', path: '' }),
  Object.freeze({ key: 'overview', label: 'Overview', path: 'overview' }),
  Object.freeze({ key: 'vouchers', label: 'Vouchers', path: 'vouchers' }),
  Object.freeze({ key: 'receivables', label: 'Receivables', path: 'receivables' }),
  Object.freeze({ key: 'payables', label: 'Payables', path: 'payables' }),
  Object.freeze({ key: 'banking', label: 'Banking', path: 'banking' }),
  Object.freeze({ key: 'reports', label: 'Reports', path: 'reports' }),
]);
export const GA_NAV_MORE = Object.freeze([
  Object.freeze({ key: 'compliance', label: 'Compliance', path: 'compliance' }),
  Object.freeze({ key: 'assets', label: 'Assets', path: 'assets' }),
  Object.freeze({ key: 'planning', label: 'Planning', path: 'planning' }),
  Object.freeze({ key: 'inbox', label: 'Inbox', path: 'inbox' }),
  Object.freeze({ key: 'integrations', label: 'Integrations', path: 'integrations' }),
  Object.freeze({ key: 'migration', label: 'Migration', path: 'migration' }),
  Object.freeze({ key: 'my-work', label: 'My work', path: 'my-work' }),
  Object.freeze({ key: 'setup', label: 'Setup', path: 'setup' }),
]);

// Every page, flat: the row's, then More's.
export const GA_NAV = Object.freeze([...GA_NAV_MAIN, ...GA_NAV_MORE]);

// How many of the row's pages fit the rail (design 2026-11-24 §3). `keys` are in the row's order, `widths` maps a key to its measured
// width, `railWidth` is the rail's width, `moreWidth` the widest label More can show, `gap` the space between two tabs. A tab stays on
// the row while usedBefore + widths[k] + gap + moreWidth <= railWidth; the first that fails and every later tab overflow, so the order
// holds. The split takes no active key: More always reserves moreWidth, so the row never changes with the page on show. A rail not laid
// out yet (width 0 or less) shows every tab.
export function gaNavSplit({ keys, widths, railWidth, moreWidth, gap = 4 }) {
  if (!(railWidth > 0)) return { shown: [...keys], overflow: [] };
  const shown = [];
  let used = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (used + widths[key] + gap + moreWidth > railWidth) return { shown, overflow: keys.slice(i) };
    shown.push(key);
    used += widths[key] + gap;
  }
  return { shown, overflow: [] };
}

// The label of the More button: the page on show when it lives under More (its row is full, or it is one of More's own), else 'More'.
export function gaNavMoreLabel(activeKey, overflow) {
  const inMore = GA_NAV_MORE.some(i => i.key === activeKey) || (overflow ?? []).includes(activeKey);
  if (!inMore) return 'More';
  const item = GA_NAV.find(i => i.key === activeKey);
  return item ? item.label : 'More';
}

// The full path of a page of the bar: '/general-accounting', '/general-accounting/vouchers', …
export const gaNavPath = key => {
  const item = GA_NAV.find(i => i.key === key);
  return item ? (item.path ? `${GA_BASE}/${item.path}` : GA_BASE) : null;
};

// Which page of the bar a path is on: the one whose path it is or lies under (a voucher's print is on Vouchers, Setup's tabs and
// Data export are on Setup, a report's tab is on Reports), the Gateway for the module's own page, and null for a path outside
// the module or one no page claims.
export function gaNavKey(pathname) {
  const path = typeof pathname === 'string' ? pathname.replace(/\/+$/, '') : '';
  if (path === GA_BASE) return 'gateway';
  if (!path.startsWith(`${GA_BASE}/`)) return null;
  const first = path.slice(GA_BASE.length + 1).split('/')[0];
  const item = GA_NAV.find(i => i.path && i.path === first);
  return item ? item.key : null;
}
