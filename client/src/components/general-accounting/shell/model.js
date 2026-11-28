// The shell's model (master design 2026-11-20 §3, §5; S9), the pure half of the Gateway, the menus, the command palette, the
// Attention strip and the global search: what each shows and where each leads. The React half is beside it in this folder.
//
//   GA_MENUS              every keyboard menu: the Gateway's own (a short list of plain words in sections, master §8.2: Masters ·
//                         Transactions · Utilities · Reports · General Accounting), the lists it opens (Vouchers, Display More
//                         Reports) and the top menus of the keyboard layer (Alt+K book, Alt+Y data, Alt+Z exchange, Alt+O import, Alt+E export,
//                         Alt+M share, Alt+P print). An item has a letter (typing it opens the item, as on Tally's Gateway), and
//                         leads to a path (`to`: under /general-accounting, or an ERP path with a leading '/'), a shell handler
//                         (`run`, keys.js GA_SHELL_RUNS and the shell's own), or another menu (`menu`). The Gateway's items
//                         also carry `icon` (a name in GaMenu's GA_CARD_ICONS) and `blurb` (a line of at most five words) for its
//                         columns. Its Ledger (L) opens the list of ledgers (run 'ledgerList'); Planning gave it its L and is
//                         "Budgets & planning" on U, the one letter of its name still free (design 2026-11-21 §A).
//   GA_MASTER_SECTIONS    Create and Alter: the type-to-filter list of masters in sections (master §8.3), shell/MasterList.jsx.
//   gaPaletteEntries()    everything Go To (Alt+G) and Switch To (Ctrl+G) can open, matched with gaFuzzyScore.
//   GA_ATTENTION_CHIPS    the strip's chips, read from GET /general-accounting/books/:bookId/attention (ga-search.js).
//   gaSearchLinks()       where a global-search result opens.
//
// Letters avoid G: the ERP's own top bar starts its "g m" (messages) and "g n" (notifications) chords with a plain G
// (TopBar.jsx), and the Gateway lets a key typed just after a G through to it (Gateway.jsx).
//
// Pure ESM, no React, no DOM: server/src/ga-shell.test.js imports it by relative path.
import { gaPath } from '../../../lib/general-accounting/nav.js';

const item = (letter, label, more) => Object.freeze({ letter, label, ...more });
const group = (label, items) => Object.freeze({ label, items: Object.freeze(items) });
const menu = (id, title, groups, more = {}) => Object.freeze({ id, title, groups: Object.freeze(groups), ...more });

// The reports of Display More Reports: S6's report tabs (master §6) and the reports of the workspaces, in five named groups
// (design 2026-11-21 §B). Letters, labels, paths and keywords are the flat list's, unchanged.
const r = (letter, label, to, keywords) => item(letter, label, keywords ? { to, keywords } : { to });
export const GA_REPORT_GROUPS = Object.freeze([
  group('Statements', [
    r('T', 'Trial Balance', 'reports/trial-balance', 'tb'),
    r('B', 'Balance Sheet', 'reports/balance-sheet', 'bs schedule iii'),
    r('R', 'Profit & Loss', 'reports/profit-loss', 'p&l pl profit and loss income'),
    r('C', 'Cash Flow', 'reports/cash-flow', 'cashflow funds flow'),
    r('I', 'Ratio Analysis', 'reports/ratios', 'ratios current ratio debtor days gp np'),
  ]),
  group('Books', [
    r('L', 'Ledger', 'reports/ledger', 'statement account'),
    r('E', 'General Ledger', 'reports/general-ledger', 'gl'),
    r('K', 'Day Book (report)', 'reports/day-book', 'daybook'),
    r('J', 'Journal Register', 'reports/journal-register'),
  ]),
  group('Registers', [
    r('S', 'Sales Register', 'reports/sales-register'),
    r('U', 'Purchase Register', 'reports/purchase-register'),
    r('Q', 'Item-wise sales (quantities)', 'reports/sales-items', 'item wise sales quantity product'),
    r('H', 'Item-wise purchases', 'reports/purchase-items', 'item wise purchase quantity material expense'),
    r('M', 'Month-on-month (columnar)', 'reports/columnar', 'columnar comparison'),
  ]),
  group('Outstanding and planning', [
    r('V', 'Receivables: outstanding and ageing', 'receivables', 'debtors ageing outstanding bills'),
    r('Y', 'Payables: outstanding, ageing, MSME', 'payables', 'creditors ageing msme 43b'),
    r('W', 'Cash-flow projection', 'reports/cash-projection', 'projection forecast receipts payments due'),
    r('D', 'Pending sales orders', 'reports/pending-orders', 'orders pending to bill backlog due'),
  ]),
  group('Checks', [
    r('X', 'Exceptions (tax audit)', 'reports/exceptions', 'tax audit cash limits'),
    r('F', 'Self-approved entries', 'reports/self-approved'),
    r('P', 'Parallel Run (against Tally)', 'reports/parallel-run', 'tally comparison'),
    r('N', 'Mapping (Schedule III lines)', 'reports/mapping', 'schedule iii report lines balance sheet layout'),
    r('O', 'Consolidated (all books)', 'reports/consolidated', 'consolidation group'),
    r('A', 'Closing stock (valuation)', 'reports/closing-stock', 'stock inventory valuation closing'),
    r('Z', 'Lines to itemize (waiting for the ERP)', 'reports/waiting-items', 'erp missing item not in the erp ledger line waiting'),
  ]),
]);
// The same items in one flat list (Go To's palette reads this one).
export const GA_REPORT_LIST = Object.freeze(GA_REPORT_GROUPS.flatMap(g => g.items));

// A menu's groups narrowed by what was typed: an item stays when its label, keywords or hint hold every word, in any order, any
// case; a group left empty is dropped. Blank text returns `groups` itself.
export function gaMenuFilter(groups, text) {
  const words = String(text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  return groups
    .map(g => ({ ...g, items: g.items.filter(it => {
      const hay = `${it.label} ${it.keywords ?? ''} ${it.hint ?? ''}`.toLowerCase();
      return words.every(w => hay.includes(w));
    }) }))
    .filter(g => g.items.length);
}

export const GA_MENUS = Object.freeze({
  gateway: menu('gateway', 'Gateway', [
    group('Masters', [
      item('C', 'Create', { run: 'create', icon: 'plus', blurb: 'Ledgers, groups and masters' }),
      item('A', 'Alter', { run: 'alter', icon: 'pencil', blurb: 'Change any master' }),
      item('H', 'Chart of Accounts', { to: 'setup/chart-of-accounts', icon: 'tree', blurb: 'Every group and ledger' }),
    ]),
    group('Transactions', [
      item('V', 'Vouchers', { menu: 'vouchers', key: 'F10', icon: 'receipt', blurb: 'Every voucher type' }),
      item('K', 'Day Book', { to: 'vouchers', count: 'daybook_on', icon: 'book', blurb: "The day's entries" }),
      // the letters left were J and Z: a letter is one its label holds
      item('J', 'Sales orders (jobs to bill)', { to: 'sales-orders', icon: 'receipt', blurb: "Customers' POs left to bill" }),
    ]),
    group('Utilities', [
      item('N', 'Banking', { to: 'banking', count: 'bank_unmatched', icon: 'bank', blurb: 'Accounts, matching, cheques' }),
      item('I', 'Import', { menu: 'import', key: 'Alt+O', icon: 'fileIn', blurb: 'Tally, sheets, statements' }),
      item('E', 'Export', { menu: 'export', key: 'Alt+E', icon: 'fileOut', blurb: 'Excel, CSV, PDF' }),
      item('Y', 'Year-end close', { to: 'setup/year-end', icon: 'calendar', blurb: 'Close and carry forward' }),
    ]),
    group('Reports', [
      item('B', 'Balance Sheet', { to: 'reports/balance-sheet', icon: 'scale', blurb: 'As at the date' }),
      item('P', 'Profit & Loss', { to: 'reports/profit-loss', icon: 'trend', blurb: 'The period so far' }),
      item('L', 'Ledger', { run: 'ledgerList', icon: 'ledger', blurb: 'Every ledger, with its balance', wholeBook: true }),
      item('S', 'Stock Summary', { to: '/inventory', hint: "The ERP's Warehouse: stock is kept there", icon: 'package', blurb: "In the ERP's warehouse" }),
      item('R', 'Ratio Analysis', { to: 'reports/ratios', icon: 'percent', blurb: 'Liquidity, margins, turnover' }),
      item('D', 'Display More Reports', { menu: 'reports', icon: 'reports', blurb: 'Books, registers, checks' }),
      item('O', 'Dashboard', { to: 'overview', key: 'Ctrl+Alt+O', icon: 'dashboard', blurb: 'The full overview' }),
    ]),
    group('General Accounting', [
      item('Q', 'Approval queue', { to: 'vouchers?tab=approvals', key: 'Ctrl+Alt+A', count: 'approvals', cap: 'approve', icon: 'checks', blurb: 'Entries to approve' }),
      item('W', 'My work', { to: 'my-work', key: 'Ctrl+Alt+M', count: 'tasks', icon: 'user', blurb: 'Tasks and comments' }),
      item('X', 'Inbox', { to: 'inbox', key: 'Ctrl+Alt+D', count: 'inbox', icon: 'inbox', blurb: 'Bills to enter' }),
      item('M', 'Compliance', { to: 'compliance', key: 'Ctrl+Alt+L', count: 'compliance_due', icon: 'shield', blurb: 'GST, TDS, the calendar' }),
      item('T', 'Integrations', { to: 'integrations', count: 'integration_exceptions', icon: 'plug', blurb: 'ERP entries posted once' }),
      item('U', 'Budgets & planning', { to: 'planning', icon: 'target', blurb: 'Budgets and departments' }),
      item('F', 'Fixed assets', { to: 'assets', icon: 'factory', blurb: 'Register and depreciation' }),
    ]),
  ]),
  vouchers: menu('vouchers', 'Vouchers', [
    group('General Accounting', [
      item('C', 'Contra', { to: 'vouchers/new/contra', key: 'F4', cap: 'enter' }),
      item('P', 'Payment', { to: 'vouchers/new/payment', key: 'F5', cap: 'enter' }),
      item('R', 'Receipt', { to: 'vouchers/new/receipt', key: 'F6', cap: 'enter' }),
      item('J', 'Journal', { to: 'vouchers/new/journal', key: 'F7', cap: 'enter' }),
      item('S', 'Sales', { to: 'vouchers/new/sales', key: 'F8', cap: 'enter' }),
      item('U', 'Purchase', { to: 'vouchers/new/purchase', key: 'F9', cap: 'enter' }),
      item('E', 'Credit Note', { to: 'vouchers/new/credit_note', key: 'Alt+F6', cap: 'enter' }),
      item('D', 'Debit Note', { to: 'vouchers/new/debit_note', key: 'Alt+F5', cap: 'enter' }),
      item('O', 'Sales Order', { to: 'sales-orders/new', key: 'Ctrl+F8', cap: 'enter' }),
    ]),
    group('In the ERP (the record is kept there)', [
      item('N', 'Orders in the ERP', { to: '/orders', hint: "The ERP's own order book" }),
      item('H', 'Purchase Order', { to: '/procurement', key: 'Ctrl+F9', hint: 'Procurement › Purchase Orders' }),
      item('V', 'Delivery Note', { to: '/dispatch-invoice?tab=register', key: 'Alt+F8', hint: 'Dispatch Register' }),
      item('I', 'Receipt Note (GRN)', { to: '/procurement', key: 'Alt+F9', hint: 'Procurement › GRN / QC' }),
      item('T', 'Rejection Out (QC reject)', { to: '/procurement', key: 'Ctrl+F5', hint: 'Procurement › GRN / QC' }),
      item('K', 'Stock Journal (stock adjustment)', { to: '/inventory', key: 'Alt+F7', hint: 'Warehouse' }),
      item('Y', 'Physical Stock (verification)', { to: '/production/board-stock-verification', key: 'Ctrl+F7' }),
      item('L', 'Payroll', { to: '/hr?tab=payroll', key: 'Shift+F4', hint: 'HR & Payroll' }),
    ]),
  ]),
  reports: menu('reports', 'Display More Reports', GA_REPORT_GROUPS),
  import: menu('import', 'Import', [group('', [
    item('M', 'Masters and vouchers from Tally or Excel', { to: 'migration', cap: 'import' }),
    item('O', 'Opening balances (Tally trial balance)', { to: 'setup/opening-balances', cap: 'import' }),
    item('B', 'Bank statement', { to: 'banking', cap: 'reconcile', hint: 'Banking › Import statement' }),
    item('D', 'Documents: bills, receipts, invoices', { to: 'inbox', cap: 'collaborate', hint: 'The document inbox' }),
  ])], { key: 'Alt+O' }),
  export: menu('export', 'Export', [group('', [
    item('S', "This screen's export", { run: 'exportScreen', key: 'Ctrl+E', needs: 'Ctrl+E' }),
    item('W', 'The whole book (backup)', { to: 'setup/export', exports: true, hint: 'Every General Accounting record of the book' }),
    item('A', 'Audit pack', { to: 'setup/export', exports: true, hint: 'Ledger, vouchers, approvals, the audit log, the rules in force' }),
  ])], { key: 'Alt+E' }),
  share: menu('share', 'Share', [group('', [
    item('E', 'E-mail a link to this screen', { run: 'shareEmail', key: 'Ctrl+M' }),
    item('W', 'WhatsApp a link to this screen', { run: 'shareWhatsApp', key: 'Ctrl+Alt+W' }),
    item('C', 'Copy the link', { run: 'copyLink' }),
  ])], { key: 'Alt+M', note: 'A link opens only for someone with a General Accounting login to this book.' }),
  print: menu('print', 'Print', [group('', [
    item('S', 'This screen', { run: 'print', key: 'Ctrl+P' }),
  ])], { key: 'Alt+P', note: "A voucher or a report prints its own paper view, with the book's name on top." }),
  company: menu('company', 'Book', [group('', [
    item('S', 'Switch book', { run: 'switchBook', key: 'F3' }),
    item('P', 'Period', { run: 'period', key: 'Alt+F2' }),
    item('D', 'Current date', { run: 'date', key: 'F2' }),
    item('F', 'Features', { to: 'setup/features', key: 'Shift+F11' }),
    item('N', 'Numbering series', { to: 'setup/numbering' }),
    item('Y', 'Year-end close', { to: 'setup/year-end' }),
    item('M', 'Months and years', { to: 'setup/months-years' }),
    item('H', 'Chart of accounts', { to: 'setup/chart-of-accounts' }),
    item('A', 'Access', { to: 'setup/access', cap: 'admin' }),
  ])], { key: 'Alt+K' }),
  data: menu('data', 'Data', [group('', [
    item('E', 'Export the book (backup)', { to: 'setup/export', exports: true }),
    item('M', 'Migration from Tally or Excel', { to: 'migration', cap: 'import' }),
    item('A', 'Activity log', { to: 'setup/activity-log' }),
  ])], { key: 'Alt+Y' }),
  exchange: menu('exchange', 'Exchange', [group('', [
    item('P', 'Postings from the ERP', { to: 'integrations', hint: 'Sales, purchases, stock, payroll: posted once, never twice' }),
    item('D', 'Documents coming in', { to: 'inbox' }),
    item('B', 'Bank statements', { to: 'banking' }),
  ])], { key: 'Alt+Z' }),
});

// The items of a menu, flat, in order.
export const gaMenuItems = id => (GA_MENUS[id] ? GA_MENUS[id].groups.flatMap(g => g.items) : []);

// ── Create and Alter (master §8.3): a type-to-filter list in sections, as Tally's List of Masters ─────────────────────
// `form` is a form the list opens in its own dialog ('ledger' and 'group': S1's LedgerForm and GroupForm); `to` a screen where the
// master is kept (it opens with the list closed, and Esc comes back); `run` a shell handler. `pick` says what Alter first lists to
// choose from (the book's ledgers or groups). `cap` is the capability that offers the entry (caps.js).
export const GA_MASTER_SECTIONS = Object.freeze([
  Object.freeze({ label: 'Accounting masters', items: Object.freeze([
    Object.freeze({ id: 'group', label: 'Group', form: 'group', pick: 'groups', cap: 'admin', hint: 'Under a parent group; takes its nature' }),
    Object.freeze({ id: 'ledger', label: 'Ledger', form: 'ledger', pick: 'ledgers', cap: 'ledger', hint: 'Party, bank, income, expense…' }),
    Object.freeze({ id: 'voucher-type', label: 'Voucher type and numbering', to: 'setup/numbering', cap: 'admin', hint: 'Number series per type and year' }),
    Object.freeze({ id: 'dimension', label: 'Cost centre or dimension', to: 'planning', cap: 'ledger', hint: 'Departments, branches, projects, sites, product lines' }),
    Object.freeze({ id: 'budget', label: 'Budget', to: 'planning', cap: 'budget', hint: 'By ledger or group, by month' }),
    Object.freeze({ id: 'fixed-asset', label: 'Fixed asset', to: 'assets?new=asset', cap: 'enter', hint: 'Register an asset: its category, cost and use' }),
  ]) }),
  Object.freeze({ label: 'Statutory masters', items: Object.freeze([
    Object.freeze({ id: 'gst-registration', label: 'GST registration', to: 'compliance?open=gst-registration', cap: 'compliance', hint: 'The book’s GSTIN, state and filing' }),
    Object.freeze({ id: 'hsn-gst', label: 'HSN/SAC and GST rates', to: 'compliance?open=hsn-gst', cap: 'rule_propose', hint: 'Rates with their history and sources' }),
    Object.freeze({ id: 'tds-nature', label: 'TDS nature of payment', to: 'compliance?open=tds-nature', cap: 'rule_propose', hint: 'Sections, rates, thresholds' }),
    Object.freeze({ id: 'tcs-nature', label: 'TCS nature of goods', to: 'compliance?open=tcs-nature', cap: 'rule_propose', hint: 'Collection at source' }),
  ]) }),
  Object.freeze({ label: 'Statutory details', items: Object.freeze([
    Object.freeze({ id: 'company-gst', label: 'Company GST details', to: 'compliance?open=company-gst', cap: 'compliance' }),
    Object.freeze({ id: 'company-tds', label: 'Company TDS details', to: 'compliance?open=company-tds', cap: 'compliance', hint: 'TAN, deductor' }),
    Object.freeze({ id: 'company-tcs', label: 'Company TCS details', to: 'compliance?open=company-tcs', cap: 'compliance' }),
    Object.freeze({ id: 'company-pan', label: 'PAN details', to: 'compliance?open=company-pan', cap: 'compliance' }),
  ]) }),
  // own invoicing (plan 2026-11-23 Task 21): what an invoice is built and printed from
  Object.freeze({ label: 'Invoicing masters', items: Object.freeze([
    Object.freeze({ id: 'item-hsn', label: 'Item HSN and units', to: 'trade-setup/items', cap: 'ledger', hint: 'HSN/SAC, unit and UQC by kind or item' }),
    Object.freeze({ id: 'item-ledgers', label: 'Item posting ledgers', to: 'trade-setup/ledgers', cap: 'ledger', hint: 'Which ledger an item line posts to' }),
    Object.freeze({ id: 'invoice-settings', label: 'Invoice settings', to: 'trade-setup/invoice', cap: 'ledger', hint: 'Bank details, terms, declaration printed' }),
  ]) }),
  Object.freeze({ label: 'Change company', items: Object.freeze([
    Object.freeze({ id: 'change-company', label: 'Switch book', run: 'switchBook', key: 'F3', hint: 'Colour Impressions, Darbi Print Pack' }),
  ]) }),
]);

// The sections of the list for a word typed (every word must be in the master's name or its section's), and for the login (`can`).
export function gaMasterSections(filter = '', { can } = {}) {
  const words = String(filter).trim().toLowerCase().split(/\s+/).filter(Boolean);
  return GA_MASTER_SECTIONS
    .map(s => ({ label: s.label, items: s.items.filter(it => gaItemOpen(it, { can })
      && words.every(w => `${it.label} ${s.label}`.toLowerCase().includes(w))) }))
    .filter(s => s.items.length);
}

// Where the highlighted letter of a label is: its first occurrence, either case. -1 for a letter the label lacks.
export const gaLetterAt = (label, letter) => String(label).toUpperCase().indexOf(String(letter).toUpperCase());

// Whether an item is open to the login: `can` is the shell's, gaCan on the book's roles; `exports` items need the grant's can_export;
// `wholeBook` items read the whole book (the Gateway's Ledger: the list of ledgers), which the server refuses a login limited to some
// departments — `scoped`, the book's own flag from GET /general-accounting/me — so such a login is not offered them (final review,
// 2026-11-21).
export function gaItemOpen(entry, { can, canExport = true, scoped = false } = {}) {
  if (entry.cap && typeof can === 'function' && !can(entry.cap)) return false;
  if (entry.exports && !canExport) return false;
  if (entry.wholeBook && scoped) return false;
  return true;
}

// A menu's groups as the login sees them: each item it can open (gaItemOpen), a group left with none dropped. GaMenu draws these.
export function gaMenuOpenGroups(groups, { can, canExport = true, scoped = false } = {}) {
  return groups
    .map(g => ({ label: g.label, items: g.items.filter(it => gaItemOpen(it, { can, canExport, scoped })) }))
    .filter(g => g.items.length);
}

// ── Command palette (Alt+G Go To, Ctrl+G Switch To, F10 vouchers & masters) ──────────────────────────────────────────
const ACTIONS = [
  ['date', 'Change the current date', 'F2', 'today calendar'],
  ['period', 'Change the period', 'Alt+F2', 'financial year from to'],
  ['switchBook', 'Switch book', 'F3', 'company colour impressions darbi'],
  ['find', 'Find a ledger, party, voucher, bill or document', 'Alt+F', 'search gstin pan amount'],
  ['sheet', 'Keyboard shortcuts', 'F1', 'help keys tally'],
  ['notifications', 'Notifications', 'Ctrl+Alt+N', 'bell'],
  ['print', 'Print this screen', 'Ctrl+P', ''],
  ['shareEmail', 'E-mail a link to this screen', 'Ctrl+M', 'share mail'],
  ['shareWhatsApp', 'WhatsApp a link to this screen', 'Ctrl+Alt+W', 'share'],
  ['copyLink', 'Copy the link to this screen', '', 'share'],
  ['attention', 'What needs me (the Attention strip)', 'Ctrl+Alt+S', 'attention pending'],
];
const SETUP_TABS = [
  ['setup/chart-of-accounts', 'Chart of Accounts', 'groups ledgers masters'],
  ['setup/months-years', 'Months & Years', 'periods lock'],
  ['setup/opening-balances', 'Opening Balances', 'tally import'],
  ['setup/approval-rules', 'Approval Rules', 'maker checker'],
  ['setup/access', 'Access', 'users roles grants ca auditor'],
  ['setup/activity-log', 'Activity Log', 'audit edit log history'],
  ['setup/numbering', 'Numbering series', 'voucher number prefix'],
  ['setup/features', 'Features', 'f11 switches'],
  ['setup/year-end', 'Year-end close', 'carry forward'],
  ['setup/export', 'Data export (backup)', 'backup download'],
];
const SCREENS = [
  ['', 'Gateway', 'home gateway of tally menu', 'Ctrl+Alt+G'],
  ['overview', 'Overview', 'dashboard', 'Ctrl+Alt+O'],
  ['vouchers', 'Day Book', 'vouchers list', ''],
  ['vouchers?tab=approvals', 'Approval queue', 'approvals waiting pending', 'Ctrl+Alt+A'],
  ['vouchers?tab=drafts', 'My drafts', 'draft rejected sent back', ''],
  ['receivables', 'Receivables', 'debtors customers bills outstanding ageing', ''],
  ['payables', 'Payables', 'creditors vendors bills msme', ''],
  ['banking', 'Banking', 'bank cash brs reconciliation cheques statement', ''],
  ['assets', 'Fixed assets', 'depreciation register', ''],
  ['reports', 'Reports', 'trial balance', ''],
  ['compliance', 'Compliance', 'gst tds calendar returns gstr', 'Ctrl+Alt+L'],
  ['planning', 'Planning', 'budgets dimensions recurring departments', ''],
  ['inbox', 'Document inbox', 'documents ocr bills scan', 'Ctrl+Alt+D'],
  ['integrations', 'Integrations', 'erp postings automation exceptions', ''],
  ['migration', 'Migration', 'tally import xml excel', ''],
  ['my-work', 'My work', 'tasks', 'Ctrl+Alt+M'],
  ['setup', 'Setup', 'settings', ''],
];

// Everything the palette can open: screens, reports, the voucher types and the ERP's voucher screens, masters to create, Setup's
// tabs, menus and the shell's actions. `kind` groups them on screen; `id` is unique; `to`, `run` or `menu` is where each leads.
export function gaPaletteEntries() {
  const out = [];
  const seen = new Set();
  const add = entry => { if (!seen.has(entry.id)) { seen.add(entry.id); out.push(Object.freeze(entry)); } };
  for (const [to, label, keywords, key] of SCREENS) add({ id: `screen:${to}`, kind: 'Screen', label, keywords, to, key });
  for (const it of GA_REPORT_LIST) add({ id: `report:${it.to}`, kind: 'Report', label: it.label, keywords: it.keywords ?? '', to: it.to });
  for (const it of gaMenuItems('vouchers')) {
    const erp = it.to.startsWith('/');
    add({ id: `voucher:${it.to}:${it.label}`, kind: erp ? 'ERP' : 'Voucher', label: erp ? it.label : `New ${it.label}`, keywords: `voucher ${it.label}`,
      to: it.to, key: it.key, cap: it.cap, hint: it.hint });
  }
  add({ id: 'run:create', kind: 'Master', label: 'Create a master', keywords: 'new ledger group budget dimension gst hsn tds tcs', run: 'create' });
  add({ id: 'run:alter', kind: 'Master', label: 'Alter a master', keywords: 'edit change ledger group', run: 'alter' });
  for (const s of GA_MASTER_SECTIONS) for (const it of s.items) {
    if (it.run) continue;
    add({ id: `master:${it.id}`, kind: 'Master', label: it.form ? `Create: ${it.label}` : it.label, keywords: `${s.label} master`, hint: it.hint,
      cap: it.cap, ...(it.form ? { run: 'create', preset: it.id } : { to: it.to }) });
  }
  for (const [to, label, keywords] of SETUP_TABS) add({ id: `setup:${to}`, kind: 'Setup', label, keywords, to });
  add({ id: 'erp:/inventory', kind: 'ERP', label: 'Stock Summary (Warehouse)', keywords: 'stock inventory board', to: '/inventory' });
  for (const id of ['import', 'export', 'share', 'print', 'company', 'data', 'exchange']) {
    const m = GA_MENUS[id];
    add({ id: `menu:${id}`, kind: 'Menu', label: `${m.title} menu`, keywords: id, menu: id, key: m.key });
  }
  for (const [run, label, key, keywords] of ACTIONS) add({ id: `run:${run}`, kind: 'Action', label, keywords, run, key });
  return out;
}

// A loose match of a query against a text, for the palette: -1 when the query's characters are not all there in order, else a score
// (higher is better): the whole text, a start, a run of the text, the initials of its words, a scattered match, in that order.
const norm = s => String(s ?? '').toLowerCase().replace(/[^0-9a-z&]+/g, ' ').trim();
export function gaFuzzyScore(query, text) {
  const q = norm(query);
  const t = norm(text);
  if (!q) return 0;
  if (!t) return -1;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 900 - t.length;
  const at = t.indexOf(q);
  if (at >= 0) return 700 - at - t.length / 10 + (t[at - 1] === ' ' ? 50 : 0);
  const initials = t.split(' ').map(w => w[0]).join('');
  if (initials.startsWith(q.replace(/ /g, ''))) return 650 - t.length / 10;
  let from = 0;
  let prev = -2;
  let first = -1;
  let score = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const found = t.indexOf(ch, from);
    if (found < 0) return -1;
    if (first < 0) first = found;
    score += (found === prev + 1 ? 12 : 4) + (found === 0 || t[found - 1] === ' ' ? 10 : 0);
    prev = found;
    from = found + 1;
  }
  return 300 + score - (prev - first) / 2 - t.length / 10;
}

// The palette's list for a query, best first; with no query, everything in its own order. An entry the login cannot open (`can`)
// is left out.
export function gaPaletteMatches(entries, query, { can, canExport = true, limit = 60 } = {}) {
  const open = entries.filter(e => gaItemOpen(e, { can, canExport }));
  if (!norm(query)) return open.slice(0, limit);
  // A query of fewer than four letters takes a start, a run of the text or the initials, never letters scattered through it: "tb"
  // is the Trial Balance, not every name with a t before a b.
  // A hint (a quieter line of words) counts only for the words themselves, never for its initials.
  const strict = norm(query).replace(/ /g, '').length < 4;
  const field = (text, penalty, floor) => {
    const s = gaFuzzyScore(query, text);
    return s < 0 || (strict && s < floor) ? -1 : s - penalty;
  };
  const scored = [];
  for (const entry of open) {
    const score = Math.max(field(entry.label, 0, 600), field(entry.keywords, 120, 600), field(entry.hint, 200, 680));
    if (score >= 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(s => s.entry);
}

// ── The Attention strip ─────────────────────────────────────────────────────────────────────────────────────────────
// Each chip reads one figure of the attention answer; a figure that is null (not this login's to see) draws no chip.
export const GA_ATTENTION_CHIPS = Object.freeze([
  Object.freeze({ id: 'approvals', label: 'Approvals waiting', field: 'approvals', to: 'vouchers?tab=approvals', urgent: true }),
  Object.freeze({ id: 'rejected', label: 'Drafts sent back', field: 'rejected', to: 'vouchers?tab=drafts', urgent: true }),
  Object.freeze({ id: 'receivables', label: 'Receivables overdue', field: 'receivables_overdue', to: 'receivables', urgent: true }),
  Object.freeze({ id: 'payables', label: 'Payables due in 7 days', field: 'payables_due', to: 'payables', urgent: true }),
  Object.freeze({ id: 'compliance', label: 'Compliance due in 30 days', field: 'compliance_due', to: 'compliance', urgent: true }),
  Object.freeze({ id: 'bank', label: 'Bank lines to match', field: 'bank_unmatched', to: 'banking' }),
  Object.freeze({ id: 'integrations', label: 'Integration exceptions', field: 'integration_exceptions', to: 'integrations', urgent: true }),
  Object.freeze({ id: 'double_booking', label: 'Booked twice?', field: 'double_booking', to: 'integrations', urgent: true }),
  Object.freeze({ id: 'tasks', label: 'My tasks', field: 'tasks', to: 'my-work' }),
  Object.freeze({ id: 'inbox', label: 'Documents to review', field: 'inbox', to: 'inbox' }),
  Object.freeze({ id: 'drafts', label: 'My drafts', field: 'drafts', to: 'vouchers?tab=drafts' }),
]);

// The count of an attention figure (a number, or an object with `count`), or null.
export function gaAttentionCount(answer, field) {
  const v = answer ? answer[field] : null;
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  return typeof v.count === 'number' ? v.count : null;
}

// The chips to draw for an answer, each { ...chip, count, note }: `note` is the money still owed (formatted by `money`, the
// screen's INR formatter) or how many are overdue. Chips with something in them come first, in the list's order.
export function gaAttentionChips(answer, { money = p => String(p) } = {}) {
  if (!answer) return [];
  const chips = [];
  for (const chip of GA_ATTENTION_CHIPS) {
    const count = gaAttentionCount(answer, chip.field);
    if (count === null) continue;
    const v = answer[chip.field];
    let note = '';
    if (chip.field === 'receivables_overdue' && count) note = `${money(v.owed_paise)} owed`;
    else if (chip.field === 'payables_due' && count) note = v.overdue_count ? `${money(v.owed_paise)} · ${v.overdue_count} overdue` : money(v.owed_paise);
    else if ((chip.field === 'compliance_due' || chip.field === 'tasks') && v.overdue) note = `${v.overdue} overdue`;
    chips.push({ ...chip, count, note, live: count > 0 });
  }
  return [...chips.filter(c => c.live), ...chips.filter(c => !c.live)];
}

// ── Global search ───────────────────────────────────────────────────────────────────────────────────────────────────
// Where each result of GET /general-accounting/search opens: a ledger or party its ledger statement, a voucher itself, a bill and a
// document the voucher that made them (else the ledger, the inbox).
export function gaSearchLink(kind, row) {
  if (!row) return null;
  if (kind === 'parties' || kind === 'ledgers') return gaPath(`reports/ledger?ledger=${row.id}`);
  if (kind === 'vouchers') return gaPath(`vouchers/${row.id}`);
  if (kind === 'bills') return row.voucher_id ? gaPath(`vouchers/${row.voucher_id}`) : gaPath(`reports/ledger?ledger=${row.ledger_id}`);
  if (kind === 'documents') return row.voucher_id ? gaPath(`vouchers/${row.voucher_id}`) : gaPath(`inbox?document=${row.id}`);
  return null;
}

export const GA_SEARCH_GROUPS = Object.freeze([
  Object.freeze({ kind: 'parties', label: 'Parties' }),
  Object.freeze({ kind: 'ledgers', label: 'Ledgers' }),
  Object.freeze({ kind: 'vouchers', label: 'Vouchers' }),
  Object.freeze({ kind: 'bills', label: 'Bills' }),
  Object.freeze({ kind: 'documents', label: 'Documents' }),
]);

// ── Dates ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const pad = n => String(n).padStart(2, '0');
const ymd = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };

// 'Friday, 20 Nov 2026': the Gateway's current date, as Tally writes it (without its dashes).
export function gaLongDate(day) {
  if (!isDay(day)) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return `${DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${d} ${MONTHS[m - 1]} ${y}`;
}
// '20 Nov 2026'.
export function gaShortDate(day) {
  if (!isDay(day)) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

// The financial year (1 April – 31 March) that holds a day.
export function gaFinancialYear(day) {
  const [y, m] = day.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31`, label: `${start}-${pad((start + 1) % 100)}` };
}

// The periods Alt+F2 offers for the current date: this year, last year, this quarter, this month, last month, the year to date.
export function gaPeriodPresets(day) {
  if (!isDay(day)) return [];
  const [y, m] = day.split('-').map(Number);
  const fy = gaFinancialYear(day);
  const last = gaFinancialYear(`${Number(fy.from.slice(0, 4)) - 1}-06-01`);
  const qStartMonth = [4, 7, 10, 1][Math.floor(((m + 8) % 12) / 3)];
  const qYear = qStartMonth > m ? y - 1 : y;
  const monthEnd = ymd(y, m + 1, 0);
  return [
    { id: 'fy', label: `This year (${fy.label})`, from: fy.from, to: fy.to },
    { id: 'last-fy', label: `Last year (${last.label})`, from: last.from, to: last.to },
    { id: 'quarter', label: 'This quarter', from: ymd(qYear, qStartMonth, 1), to: ymd(qYear, qStartMonth + 3, 0) },
    { id: 'month', label: 'This month', from: ymd(y, m, 1), to: monthEnd },
    { id: 'last-month', label: 'Last month', from: ymd(y, m - 1, 1), to: ymd(y, m, 0) },
    { id: 'ytd', label: 'Year to date', from: fy.from, to: day },
  ];
}

// ── The keys a screen shows (shell/KeyBar.jsx, shell/ActionRail.jsx) ─────────────────────────────────────────────
// The bindings a bar or a rail draws: those marked with `flag` ('bar' or 'rail'), or, when none is marked either way, all of them.
// A binding with `show: false`, or without a label, is never drawn. One without a key is drawn as a plain button: an action of ours
// that no key fits (useGaHotkeys never matches a binding with no key, so it is the click's alone).
export function gaBindingsFor(list, flag) {
  const shown = (list || []).filter(b => b && b.label && b.show !== false);
  const marked = shown.filter(b => b.bar === true || b.rail === true);
  if (!marked.length) return shown;
  return shown.filter(b => b[flag] === true);
}
// Whether a binding can run now: not marked `disabled` (a verb the screen shows but cannot do yet, drawn greyed), and its `when`, if it
// has one.
export const gaBindingLive = b => !b.disabled && (typeof b.when !== 'function' || Boolean(b.when()));

// ── Sharing a screen ────────────────────────────────────────────────────────────────────────────────────────────────
// The text a share carries: the screen's title and its address. Nothing of the books goes with it: the address opens only for a
// login that may see the book.
export const gaShareText = (title, url) => `${title} — ${url}`;
export const gaMailtoUrl = (title, url) => `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(gaShareText(title, url))}`;
export const gaWhatsAppUrl = (title, url) => `https://wa.me/?text=${encodeURIComponent(gaShareText(title, url))}`;
