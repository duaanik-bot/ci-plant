// General Accounting — its own invoicing (plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 11, 18–22): the screens, held by
// their source text as the module's other screen tests are (no browser here). What a screen sends and binds is pinned; how it looks is
// checked in the local preview.
//
//   cd server && node --test src/ga-trade-ui.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');

// ── Task 11: the switch from Tally, in Setup › Numbering ─────────────────────────────────────────────────────────────

test('Setup › Numbering offers the switch from Tally to an Admin, and the dialog sends the date and the three series together', () => {
  const page = client('components/general-accounting/core/NumberingSeries.jsx');
  assert.match(page, /mayEdit && \{ key: 'Alt\+T', label: 'Switch from Tally'/);
  assert.match(page, /<SwitchFromTally book=\{book\} view=\{switchRead\.data\}/);
  assert.match(page, /useCoreRead\(`\/general-accounting\/numbering-switch\?book=\$\{book\.id\}`\)/);
  const dialog = client('components/general-accounting/core/SwitchFromTally.jsx');
  assert.match(dialog, /api\.put\('\/general-accounting\/numbering-switch', body\)/);
  assert.match(dialog, /date: `\$\{month\}-01`/);
  for (const type of ['sales', 'credit_note', 'debit_note']) assert.match(dialog, new RegExp(`key: '${type}'`));
  assert.match(dialog, /Count Tally&apos;s cancelled invoices too/);
});

// ── Task 18: the reports' screens ─────────────────────────────────────────────────────────────────────────────────────

const NEW_REPORTS = Object.freeze([['PendingOrders', 'pending_orders'], ['ItemRegister', 'item_register'], ['WaitingItems', 'waiting_items']]);

test('each new tab has its component and a Reports entry', async () => {
  const tabs = client('lib/general-accounting/reports-ext.js');
  for (const key of ['pending-orders', 'sales-items', 'purchase-items', 'waiting-items']) assert.match(tabs, new RegExp(`TAB\\('${key}'`), key);
  assert.match(tabs, /TAB\('sales-items', [^)]*\{ side: 'sales' \}\)/);
  assert.match(tabs, /TAB\('purchase-items', [^)]*\{ side: 'purchase' \}\)/);
  const page = client('pages/general-accounting/Reports.jsx');
  for (const [file] of NEW_REPORTS) {
    assert.match(page, new RegExp(`const ${file} = gaLazy\\(\\(\\) => import\\('\\.\\./\\.\\./components/general-accounting/reports/${file}\\.jsx'\\)\\);`), file);
  }
  assert.match(page, /\{tab === 'pending-orders' && <PendingOrders \{\.\.\.mine\} tab=\{tab\} \/>\}/);
  assert.match(page, /\{\(tab === 'sales-items' \|\| tab === 'purchase-items'\) && <ItemRegister \{\.\.\.mine\} tab=\{tab\} side=\{gaTabOf\(tab\)\.side\} \/>\}/);
  assert.match(page, /\{tab === 'waiting-items' && <WaitingItems \{\.\.\.mine\} tab=\{tab\} \/>\}/);
  const { GA_REPORT_LIST } = await import('../../client/src/components/general-accounting/shell/model.js');
  for (const to of ['reports/pending-orders', 'reports/sales-items', 'reports/purchase-items', 'reports/waiting-items']) {
    assert.ok(GA_REPORT_LIST.some(i => i.to === to), `Display More Reports lists ${to}`);
  }
  const letters = GA_REPORT_LIST.map(i => i.letter);
  assert.equal(new Set(letters).size, letters.length, 'each letter once');
  assert.ok(!letters.includes('G'), 'never G: the ERP\'s own chords start with it');
});

test('the export ids are GA_EXPORT_REPORTS keys', async () => {
  const { GA_EXPORT_REPORTS } = await import('./ga-reports-ext-export.js');
  for (const [file, id] of NEW_REPORTS) {
    assert.match(client(`components/general-accounting/reports/${file}.jsx`), new RegExp(`exportReport="${id}"`), file);
    assert.ok(Object.hasOwn(GA_EXPORT_REPORTS, id), id);
  }
});

test('rows open on Enter', () => {
  for (const [file] of NEW_REPORTS) {
    const src = client(`components/general-accounting/reports/${file}.jsx`);
    assert.match(src, /<tr [^>]*tabIndex=\{0\} onKeyDown=\{e => open\(e, /, file);
    assert.match(src, /const open = \(e, [a-z]+\) => \{\s*if \(e\.key === 'Enter'\)/, file);
  }
  const pending = client('components/general-accounting/reports/PendingOrders.jsx');
  assert.match(pending, /navigate\(gaPath\(`sales-orders\/\$\{r\.order_id\}`\)\)/, 'Enter opens the order');
  assert.match(pending, /gaPath\(`vouchers\/new\/sales\?\$\{new URLSearchParams\(\{ party: String\(r\.party_ledger_id\), order_lines: String\(r\.line_id\) \}\)\}`\)/,
    'Bill opens a sales invoice with the line');
  const entry = client('components/general-accounting/shell/VoucherEntry.jsx');
  assert.match(entry, /from_order_lines: lines/, 'the voucher entry hands the lines to the form as its preset');
  assert.match(entry, /<Arap book=\{book\} can=\{can\} onDone=\{finish\} preset=\{preset\} \/>/);
});

// ── Task 19: the bill form — item lines, From orders, addresses and details ───────────────────────────────────────────

test('EntryForm draws ItemPicker and AddressPicker and binds F4', () => {
  const form = client('components/general-accounting/arap/EntryForm.jsx');
  for (const name of ['ItemPicker', 'AddressPicker', 'FromOrders', 'DetailsPanel']) {
    assert.match(form, new RegExp(`import ${name}(, \\{[^}]*\\})? from '\\.\\./trade/${name}\\.jsx';`), name);
  }
  assert.match(form, /<ItemPicker [^>]*side=\{purchase \? 'purchase' : 'sales'\}/);
  assert.match(form, /<AddressPicker [^>]*addresses=\{ctx\?\.party\?\.addresses/);
  assert.match(form, /key: 'F4', label: 'From orders'/);
  assert.match(form, /<FromOrders /);
  assert.match(form, /preset\?\.from_order_lines/, 'a preset opens From orders with its lines ticked');
  assert.match(form, /for \(const w of out\.warnings \?\? \[\]\) toast\.info\(w\.message\)/, 'after posting, the submit\'s warnings are said');
  assert.match(form, /an item the ERP doesn&apos;t have yet/);
});

test('LedgerPicker gets canCreate in the line grid', () => {
  const form = client('components/general-accounting/arap/EntryForm.jsx');
  assert.match(form, /<LedgerPicker bookId=\{book\.id\} ledgers=\{itemLedgers\}[^>]*canCreate=\{can\('ledger'\)\} onCreated=\{addLedger\}/);
});

test('DetailsPanel sits in More details', () => {
  const form = client('components/general-accounting/arap/EntryForm.jsx');
  const more = form.slice(form.indexOf('const moreBlock = more && ('));
  assert.match(more.slice(0, more.indexOf('\n  );\n')), /<DetailsPanel /);
  assert.match(form, /ctx\?\.party\?\.last_dispatch/, 'a new invoice prefills the dispatch from the last one');
  const panel = client('components/general-accounting/trade/DetailsPanel.jsx');
  for (const key of ['buyer_order_no', 'payment_terms', 'dispatched_through', 'vehicle_no', 'lr_no', 'distance_km', 'destination']) assert.match(panel, new RegExp(`\\b${key}\\b`), key);
});

test('the pickers bind under their own scopes', () => {
  const item = client('components/general-accounting/trade/ItemPicker.jsx');
  assert.match(item, /key: 'Alt\+A'/);
  assert.match(item, /scope: 'Item picker'/);
  assert.match(item, /\/general-accounting\/trade\/items\?/);
  assert.match(item, /This party has no products: link its ledger to an ERP customer in the ledger master, or bill it on a ledger line\./);
  const address = client('components/general-accounting/trade/AddressPicker.jsx');
  assert.match(address, /key: 'Alt\+C'/);
  assert.match(address, /scope: 'Address picker'/);
  assert.match(address, /api\.post\('\/general-accounting\/trade\/addresses'/);
  const orders = client('components/general-accounting/trade/FromOrders.jsx');
  assert.match(orders, /\/general-accounting\/sales-orders\/pending-lines\?/);
  assert.match(orders, /order_line_id: /);
});

// ── Task 20: the sales order screens and the Gateway ──────────────────────────────────────────────────────────────────

test('the route exists', async () => {
  const nav = await import('../../client/src/lib/general-accounting/nav.js');
  assert.ok(nav.GA_ROUTES.some(r => r.path === 'sales-orders/*' && r.page === 'SalesOrders' && r.title === 'Sales orders'));
  for (const path of ['/general-accounting/sales-orders', '/general-accounting/sales-orders/new', '/general-accounting/sales-orders/12']) {
    assert.equal(nav.gaRouteOf(path)?.page, 'SalesOrders', path);
  }
  assert.match(client('pages/general-accounting/GeneralAccounting.jsx'), /import\.meta\.glob\('\.\/\{[^}]*\bSalesOrders\b[^}]*\}\.jsx'\)/);
  const page = client('pages/general-accounting/SalesOrders.jsx');
  assert.match(page, /^export default function SalesOrders\(/m);
  assert.match(page, /<SalesOrderList /);
  assert.match(page, /<SalesOrderForm /);
  const form = client('components/general-accounting/trade/SalesOrderForm.jsx');
  assert.match(form, /<ItemPicker [^>]*side="sales"/);
  assert.match(form, /confirm_duplicate: true/, 'a PO the party has already sent asks to confirm');
  assert.match(form, /<CloseShortDialog /);
  assert.match(client('components/general-accounting/trade/CloseShortDialog.jsx'), /\/close`, \{ reason/);
});

test('the Gateway\'s Sales Order opens GA\'s form', async () => {
  const { GA_MENUS, gaMenuItems } = await import('../../client/src/components/general-accounting/shell/model.js');
  const own = GA_MENUS.vouchers.groups.find(g => g.label === 'General Accounting').items.find(i => i.label === 'Sales Order');
  assert.deepEqual([own.letter, own.to, own.key], ['O', 'sales-orders/new', 'Ctrl+F8']);
  const erp = GA_MENUS.vouchers.groups.find(g => g.label.startsWith('In the ERP')).items.find(i => i.to === '/orders');
  assert.deepEqual([erp.letter, erp.label, erp.key ?? null], ['N', 'Orders in the ERP', null]);
  const gateway = gaMenuItems('gateway').find(i => i.to === 'sales-orders');
  assert.deepEqual([gateway.letter, gateway.label], ['J', 'Sales orders (jobs to bill)']);
  const { gaShellBindings } = await import('../../client/src/lib/general-accounting/keys.js');
  const ctrlF8 = gaShellBindings().find(b => b.key === 'Ctrl+F8');
  assert.deepEqual([ctrlF8.to, Boolean(ctrlF8.erp)], ['sales-orders/new', false]);
});

test('the keys are bound', async () => {
  const { GA_SCREEN_KEYS } = await import('../../client/src/lib/general-accounting/keys.js');
  const rows = GA_SCREEN_KEYS.filter(k => k.by === 'S11').map(k => `${k.scope}|${k.key}`);
  for (const k of ['Sales order|Ctrl+A', 'Sales order|Alt+X', 'Sales orders|Alt+C']) assert.ok(rows.includes(k), k);
  const form = client('components/general-accounting/trade/SalesOrderForm.jsx');
  assert.match(form, /scope: 'Sales order'/);
  const list = client('components/general-accounting/trade/SalesOrderList.jsx');
  assert.match(list, /scope: 'Sales orders'/);
  assert.match(list, /\['open', 'Open'\], \['billed', 'Billed'\], \['closed', 'Closed'\], \['cancelled', 'Cancelled'\]/);
  assert.match(list, /tabIndex=\{0\} onKeyDown=\{e => open\(e, o\)\}/, 'Enter opens an order');
});

// ── Task 21: the masters screens ──────────────────────────────────────────────────────────────────────────────────────

test('the trade setup page and its three tabs', async () => {
  const nav = await import('../../client/src/lib/general-accounting/nav.js');
  assert.ok(nav.GA_ROUTES.some(r => r.path === 'trade-setup/*' && r.page === 'TradeSetup'));
  for (const path of ['/general-accounting/trade-setup', '/general-accounting/trade-setup/items', '/general-accounting/trade-setup/ledgers',
    '/general-accounting/trade-setup/invoice']) {
    assert.equal(nav.gaRouteOf(path)?.page, 'TradeSetup', path);
  }
  assert.match(client('pages/general-accounting/GeneralAccounting.jsx'), /import\.meta\.glob\('\.\/\{[^}]*\bTradeSetup\b[^}]*\}\.jsx'\)/);
  const page = client('pages/general-accounting/TradeSetup.jsx');
  assert.match(page, /^export default function TradeSetup\(/m);
  for (const tag of ['<ItemSettings ', '<LedgerRules ', '<InvoiceSettings ']) assert.ok(page.includes(tag), tag);
  assert.match(page, /\['items', 'Item HSN and units'\], \['ledgers', 'Item posting ledgers'\], \['invoice', 'Invoice settings'\]/);
});

test('the Create/Alter list offers the three, to a login with ledger', async () => {
  const { GA_MASTER_SECTIONS } = await import('../../client/src/components/general-accounting/shell/model.js');
  const section = GA_MASTER_SECTIONS.find(s => s.label === 'Invoicing masters');
  assert.deepEqual(section?.items.map(i => [i.id, i.label, i.to, i.cap]), [
    ['item-hsn', 'Item HSN and units', 'trade-setup/items', 'ledger'],
    ['item-ledgers', 'Item posting ledgers', 'trade-setup/ledgers', 'ledger'],
    ['invoice-settings', 'Invoice settings', 'trade-setup/invoice', 'ledger'],
  ]);
});

test('item settings: kind defaults, and per-item overrides found among every item', () => {
  const s = client('components/general-accounting/trade/ItemSettings.jsx');
  assert.match(s, /\/general-accounting\/trade\/settings\?/);
  assert.match(s, /api\.put\('\/general-accounting\/trade\/item-defaults'/);
  assert.match(s, /api\.put\('\/general-accounting\/trade\/item-overrides'/);
  assert.match(s, /scope: 'all'/, 'an override is found among every item');
});

test('item posting ledgers: the rules, and the GST-follows-the-goods tick per ledger', () => {
  const s = client('components/general-accounting/trade/LedgerRules.jsx');
  assert.match(s, /api\.post\('\/general-accounting\/trade\/ledger-rules'/);
  assert.match(s, /api\.put\(`\/general-accounting\/trade\/ledger-rules\/\$\{/);
  assert.match(s, /api\.put\('\/general-accounting\/trade\/follows-goods', \{ book_id/);
  assert.match(s, /GST follows the goods/);
});

test('invoice settings: the bank details as printed, the terms and the declaration — never the switch date', () => {
  const s = client('components/general-accounting/trade/InvoiceSettings.jsx');
  assert.match(s, /api\.put\('\/general-accounting\/arap\/settings'/);
  for (const f of ['bank_details_printed', 'invoice_terms', 'invoice_declaration']) assert.ok(s.includes(f), f);
  assert.ok(s.includes("Printed on every invoice. General Accounting's bank accounts still keep only the last four digits."));
  assert.doesNotMatch(s, /own_invoicing_from/);
});

test("the ledger form keeps a party's addresses; the ERP's suggestion fills a new one, unsaved", () => {
  assert.match(client('components/general-accounting/LedgerForm.jsx'), /<PartyAddresses /);
  const s = client('components/general-accounting/trade/PartyAddresses.jsx');
  assert.match(s, /\/general-accounting\/trade\/addresses\?/);
  assert.match(s, /api\.post\('\/general-accounting\/trade\/addresses'/);
  assert.match(s, /api\.put\(`\/general-accounting\/trade\/addresses\/\$\{/);
  assert.match(s, /erp_suggestion/);
});

// ── Task 23 (found in the preview) ───────────────────────────────────────────────────────────────────────────────────

test('the bill form previews a saved draft as itself, and F4 shuts an open picker list first', () => {
  const form = client('components/general-accounting/arap/EntryForm.jsx');
  assert.match(form, /api\.post\('\/general-accounting\/arap\/preview', \{ book_id: book\.id, kind, form: built\.form, voucher_id: voucherId \}\)/);
  assert.match(form, /const openFromOrders = \(\) => \{ document\.activeElement\?\.blur\?\.\(\); setFromOrders\(\{ ticked: \[\] \}\); \};/);
  assert.equal((form.match(/setFromOrders\(\{ ticked: \[\] \}\)/g) ?? []).length, 1, 'both ways in go through openFromOrders');
});

// ── Final review C1: a note's form copies its invoice's address ──────────────────────────────────────────────────────

test("a note's form takes its invoice's bill-to (a bill's supplier address), not the party's default, once its invoice is chosen", () => {
  const form = client('components/general-accounting/arap/EntryForm.jsx');
  assert.match(form, /purchase \? \{ supplier_address: gaAddressCopy\(ctx\.against\.supplier_address\) \} : \{ bill_to: gaAddressCopy\(ctx\.against\.bill_to\) \}/);
  assert.match(form, /const againstFilled = useRef\(voucherId == null \? null : 'loaded'\);/, 'a draft reopened keeps what it was saved with');
});

// ── Final review I3: the item picker asks the server for what is typed ───────────────────────────────────────────────

test('the item picker sends what is typed to the server, which finds it among every item; the shared Select says what is typed', () => {
  const picker = client('components/general-accounting/trade/ItemPicker.jsx');
  assert.match(picker, /onQuery=\{setTyped\}/);
  assert.match(picker, /\.\.\.\(q \? \{ q \} : \{\}\)/, 'the typed text goes to GET /trade/items as q');
  assert.match(picker, /const asked = `\$\{bookId\}\|\$\{party \?\? ''\}\|\$\{side\}\|\$\{scope\}\|\$\{q\}`;/);
  const ui = client('components/ui.jsx');
  assert.match(ui, /export function SearchableSelect\(\{[\s\S]*?\bonQuery,\s*\.\.\.props\s*\}\) \{/, 'an optional prop, kept off the DOM');
  assert.equal((ui.match(/onQuery\?\.\(/g) ?? []).length, 4, 'typed in the field or the sheet, and cleared on focus or open');
});

// ── Final review I4: an admin confirms double booking from the screens ────────────────────────────────────────────────

test("an admin confirms booking beside the ERP's from the bill form and the integration rule; anyone else is told why", async () => {
  for (const f of ['components/general-accounting/arap/EntryForm.jsx', 'components/general-accounting/integrations/RulesTab.jsx']) {
    const src = client(f);
    assert.match(src, /'GA_DOUBLE_BOOKING'/, `${f} branches on the refusal`);
    assert.match(src, /confirm_double_booking: true/, `${f} sends the admin's confirmation`);
    assert.match(src, /can\('admin'\)|isAdmin/, `${f} offers it to an admin alone`);
  }
  const { HANDLED_BY } = await import('../../client/src/api.js');
  assert.deepEqual(HANDLED_BY.GA_DOUBLE_BOOKING?.at, ['components/general-accounting/arap/EntryForm.jsx', 'components/general-accounting/integrations/RulesTab.jsx']);
});
