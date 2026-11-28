import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  GA_BASE, GA_NAV, GA_PAGES, GA_ROUTES, GA_VOUCHER_ROUTE_TYPES, gaParentPath, gaPath, gaRouteOf, gaVoucherRouteType,
} from '../../client/src/lib/general-accounting/nav.js';
import {
  GA_ATTENTION_CHIPS, GA_MASTER_SECTIONS, GA_MENUS, GA_SEARCH_GROUPS, gaAttentionChips, gaBindingLive, gaBindingsFor, gaFinancialYear, gaLongDate, gaMailtoUrl,
  gaMasterSections, gaMenuItems, gaPeriodPresets, gaSearchLink, gaShortDate, gaWhatsAppUrl,
} from '../../client/src/components/general-accounting/shell/model.js';
import {
  GA_SEARCH_KINDS, GA_SEARCH_LIMIT, GA_SEARCH_LIMIT_MAX, gaAddDays, gaAttentionDay, gaPaiseOfText, gaSearchLimit, gaSearchTerms,
} from './ga-search.js';

// The shell of General Accounting (master design 2026-11-20 §3, §5, §6, §8; S9) held without a browser or a database: the route
// contract and what the shell draws for it, the Gateway's menu and the Create/Alter list, the Attention strip's chips, where a search
// result opens, the shared screen parts other slices drop in (KeyBar, ActionRail, Drawer, RelatedDrawer, the drill path), the reading
// of a search, and the shell router's shape. ga-pg-shell.test.js asks the two routes on a real database (GA_PG=1).

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const client = rel => read(`../../client/src/${rel}`);
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const bad = (field) => e => { assert.equal(e.status, 400); assert.equal(e.body.code, 'GA_BAD_INPUT'); if (field) assert.equal(e.body.field, field); return true; };

// ── The route contract (master §6) ─────────────────────────────────────────────────────────────────────────────────

test('the route contract: every URL of master §6, the Gateway at the module\'s own path and the Overview under it', () => {
  const paths = GA_ROUTES.map(r => r.path);
  for (const path of ['', 'overview', 'vouchers', 'vouchers/new/:type', 'vouchers/:id', 'vouchers/:id/print', 'receivables/*', 'payables/*',
    'banking/*', 'reports/*', 'compliance/*', 'planning/*', 'assets/*', 'inbox', 'integrations/*', 'migration', 'my-work', 'setup/*', 'setup/export']) {
    assert.ok(paths.includes(path), path || 'the Gateway');
  }
  assert.equal(new Set(paths).size, paths.length, 'a path once');
  assert.equal(GA_ROUTES[0].page, 'Gateway');
  for (const [path, page] of [['/general-accounting', 'Gateway'], ['/general-accounting/overview', 'Overview'], ['/general-accounting/vouchers', 'Vouchers'],
    ['/general-accounting/vouchers/12/print', 'VoucherPrint'], ['/general-accounting/reports/balance-sheet', 'Reports'], ['/general-accounting/reports', 'Reports'],
    ['/general-accounting/setup/data-export', 'DataExport'], ['/general-accounting/setup/export', 'DataExport'], ['/general-accounting/setup/features', 'Setup'],
    ['/general-accounting/assets/register/3', 'Assets'], ['/general-accounting/my-work', 'MyWork'], ['/general-accounting/compliance/calendar?x=1', 'Compliance']]) {
    assert.equal(gaRouteOf(path)?.page, page, path);
  }
  assert.equal(gaRouteOf('/general-accounting/vouchers/new/journal').shell, 'VoucherEntry');
  assert.equal(gaRouteOf('/general-accounting/vouchers/12').shell, 'VoucherOpen');
  for (const outside of ['/finance', '/general-accounting/nowhere', '/general-accounting/inbox/3', '/general-accountingx']) assert.equal(gaRouteOf(outside), null, outside);
  // every page of the bar is a route of the contract
  for (const item of GA_NAV) assert.ok(gaRouteOf(gaPath(item.path)), item.label);
  assert.deepEqual([...GA_PAGES].sort(), [...new Set(GA_ROUTES.filter(r => r.page).map(r => r.page))].sort());
});

test('the voucher types of /vouchers/new/:type: S1\'s VoucherForm for journal and contra, S2\'s forms by their contracted names for the rest', () => {
  assert.deepEqual(GA_VOUCHER_ROUTE_TYPES.map(t => t.type), ['contra', 'payment', 'receipt', 'journal', 'sales', 'purchase', 'credit_note', 'debit_note']);
  assert.equal(gaVoucherRouteType('journal').form, 'VoucherForm');
  assert.equal(gaVoucherRouteType('contra').form, 'VoucherForm');
  assert.deepEqual(GA_VOUCHER_ROUTE_TYPES.filter(t => t.arap).map(t => t.arap).sort(),
    ['CreditNote', 'DebitNote', 'Payment', 'PurchaseBill', 'Receipt', 'SalesInvoice']);
  assert.equal(gaVoucherRouteType('receipt').fallback, 'VoucherForm', 'until S2 lands, VoucherForm types receipts as it always has');
  assert.equal(gaVoucherRouteType('opening'), null, 'the Opening voucher is built, never typed');
  const entry = noComments(client('components/general-accounting/shell/VoucherEntry.jsx'));
  assert.doesNotMatch(entry, /import\.meta\.glob/, 'the glob moved to lib/general-accounting/voucherForms.js (Task 8)');
  assert.match(noComments(client('lib/general-accounting/voucherForms.js')), /import\.meta\.glob\('\.\.\/\.\.\/components\/general-accounting\/arap\/\{Receipt,Payment,SalesInvoice,PurchaseBill,CreditNote,DebitNote\}Form\.jsx'\)/);
  // and a preset from the query (own invoicing, plan 2026-11-23 Task 18: a sales invoice opened with lines from orders)
  assert.match(entry, /<Arap book=\{book\} can=\{can\} onDone=\{finish\} preset=\{preset\} \/>/, 'S2\'s forms get { book, can, onDone, preset }');
  assert.match(entry, /<VoucherForm book=\{book\} type=\{spec\.type\} onSaved=/);
  // A saved voucher opens in the Day Book, in place of the entry (final review F11): straight to ?voucher=, not through vouchers/:id,
  // whose VoucherOpen only redirects; so a save takes no redirect hop, and never shows an empty page area while the Day Book is held.
  assert.match(entry, /if \(Number\.isInteger\(id\)\) navigate\(gaPath\(`vouchers\?voucher=\$\{id\}`\), \{ replace: true \}\);/, 'a saved voucher opens in the Day Book, in place of the entry');
  assert.doesNotMatch(entry, /`vouchers\/\$\{id\}`/, 'never by its address: VoucherOpen stays, for links');
  // S2's forms answer { voucher, posted } (its own workspace reads `posted`), S1's form the voucher itself: the saved one opens either way
  assert.match(entry, /const voucher = result && typeof result === 'object' && 'voucher' in result \? result\.voucher : result;/);
  assert.match(client('components/general-accounting/arap/EntryForm.jsx'), /onDone\(\{ voucher: out, posted: out\.status === 'posted' \}\)/);
  assert.match(entry, /else shell\.back\(\);/, 'anything else goes back where the user came from');
});

test('Esc with nothing of this visit behind it goes up a level, and the Gateway is the root', () => {
  assert.equal(gaParentPath('/general-accounting'), null);
  assert.equal(gaParentPath('/general-accounting/'), null);
  assert.equal(gaParentPath('/general-accounting/vouchers/12/print'), '/general-accounting/vouchers/12');
  assert.equal(gaParentPath('/general-accounting/vouchers/12'), '/general-accounting/vouchers');
  assert.equal(gaParentPath('/general-accounting/vouchers/new/sales'), '/general-accounting/vouchers');
  assert.equal(gaParentPath('/general-accounting/setup/data-export'), '/general-accounting/setup');
  assert.equal(gaParentPath('/general-accounting/reports/balance-sheet?from=2027-01-01'), GA_BASE);
  assert.equal(gaParentPath('/general-accounting/vouchers'), GA_BASE, 'the Day Book sits on the Gateway');
  assert.equal(gaParentPath('/finance'), null);
  assert.equal(gaPath(''), GA_BASE);
  assert.equal(gaPath('vouchers?tab=drafts'), '/general-accounting/vouchers?tab=drafts');
  assert.equal(gaPath('/general-accounting/inbox'), '/general-accounting/inbox');
});

// ── The shell's file ───────────────────────────────────────────────────────────────────────────────────────────────

test('the shell draws a route per entry of the contract, finds its pages at build time, and wraps them in the period, the keys and the header', () => {
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  const glob = /import\.meta\.glob\('\.\/\{([A-Za-z,]+)\}\.jsx'\)/.exec(shell);
  assert.deepEqual(glob[1].split(',').sort(), [...GA_PAGES].sort());
  for (const route of GA_ROUTES.filter(r => r.required && r.page)) {
    const file = new URL(`../../client/src/pages/general-accounting/${route.page}.jsx`, import.meta.url);
    assert.ok(existsSync(file), `${route.page}.jsx is there`);
  }
  assert.match(shell, /if \(!Page\) return <ShellNotice kind="coming" title=\{route\.title\} book=\{props\.book\} \/>;/, 'a page not landed yet is Coming in this build');
  assert.match(shell, /<Route path="\*" element=\{<ShellNotice kind="missing" book=\{book\} \/>\} \/>/, 'any other path says there is no such screen');
  // The bar and the pages are the screen stack's (shell/GaScreens.jsx draws the bar, then the screens; ga-foundation.test.js holds that
  // order), so the shell's own order ends with the stack.
  const order = ['<GaPeriodProvider>', '<ShellKeys me={me} book={book} can={can} setBook={setBook}>', '<BookSwitch', '<ModuleHeader />',
    '<GaScreens key={book.id} routes={routesFor} />'].map(t => shell.indexOf(t));
  assert.ok(order.every(i => i >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'period, keys, book switch, header, then the screens (the bar and the pages)');
  assert.ok(!/Object\.hasOwn\(/.test(shell));
});

test('every client file of the shell keeps the ERP\'s browser baseline and its storage rule', () => {
  const files = ['pages/general-accounting/GeneralAccounting.jsx', 'pages/general-accounting/Gateway.jsx', 'lib/general-accounting/keys.js',
    'lib/general-accounting/nav.js', 'lib/general-accounting/screens.js', 'lib/general-accounting/screenContext.js', 'lib/general-accounting/hotkeys.js', 'lib/general-accounting/keymatch.js', 'lib/general-accounting/period.js',
    ...['ActionRail', 'AttentionStrip', 'BookPicker', 'CommandPalette', 'Drawer', 'GaMenu', 'GatewayCharts', 'KeyBar', 'MasterList', 'MenuDialog', 'ModuleHeader',
      'PeriodDialog', 'RelatedDrawer', 'ShellKeys', 'ShellNotice', 'ShortcutSheet', 'VoucherEntry', 'VoucherOpen'].map(n => `components/general-accounting/shell/${n}.jsx`),
    'lib/general-accounting/gatewayCharts.js',
    'components/general-accounting/shell/model.js', 'components/general-accounting/shell/context.js', 'lib/slidingPill.js',
    'lib/requestWatch.js', 'lib/general-accounting/codeWatch.js', 'lib/general-accounting/gaLazy.js', 'lib/general-accounting/loadAhead.js', 'lib/general-accounting/voucherForms.js',
    'components/general-accounting/shell/GaScreens.jsx', 'components/general-accounting/shell/Loading.jsx'];
  for (const f of files) {
    const text = noComments(client(f));
    assert.doesNotMatch(text, /Object\.hasOwn\(/, f);
    assert.doesNotMatch(text, /window\.(localStorage|sessionStorage)|\blocalStorage\.|\bsessionStorage\./, `${f}: storage only through lib/safeStorage.js`);
    assert.doesNotMatch(text, /\bfetch\(/, `${f}: the server only through api.js`);
  }
});

test('the hotkey layer keeps its API (other slices call it) and gives the shared parts what they draw', async () => {
  const hotkeys = client('lib/general-accounting/hotkeys.js');
  for (const name of ['useGaHotkeys', 'gaActiveBindings', 'gaOnBindingsChange', 'gaOverlayOpen', 'gaFindBinding', 'gaRunBinding', 'gaScopeBindings', 'useGaBindingsVersion']) {
    assert.match(hotkeys, new RegExp(`^export function ${name}\\(`, 'm'), name);
  }
  assert.match(hotkeys, /window\.addEventListener\('keydown', onKeyDown, true\)/, 'one capture-phase listener');
  assert.match(hotkeys, /querySelector\('\[data-ci-overlay\]:not\(\.ci-select-dock\)'\)/, 'an open dialog or pop-up of the ERP is an overlay; the selection dock is not');
  const period = client('lib/general-accounting/period.js');
  for (const name of ['GaPeriodProvider', 'useGaPeriod', 'gaFyOf']) assert.match(period, new RegExp(`export function ${name}\\(`), name);
  // the shell's keys stand back while a dialog is open, and bind under one scope
  const keys = noComments(client('components/general-accounting/shell/ShellKeys.jsx'));
  assert.match(keys, /when: noOverlay,/);
  assert.match(keys, /useGaHotkeys\(bindings, \{ scope: GA_SHELL_SCOPE, outer: true \}\);/, 'beneath every screen, whatever the mount order');
  assert.match(hotkeys, /export function useGaHotkeys\(bindings, \{ scope = 'Screen', enabled = true, outer = false \} = \{\}\)/);
});

test('the shared screen parts: KeyBar and ActionRail draw a screen\'s own bindings, Drawer is a dialog layer, Related binds Ctrl+O', () => {
  const bar = noComments(client('components/general-accounting/shell/KeyBar.jsx'));
  assert.match(bar, /export default function KeyBar\(\{ bindings, scope, sticky = true, extra = null \}\)/);
  assert.match(bar, /gaBindingsFor\(bindings \?\? \(scope \? gaScopeBindings\(scope\) : \[\]\), 'bar'\)/);
  assert.match(bar, /onClick=\{\(\) => \{ if \(gaBindingLive\(b\)\) b\.run\(\); \}\}/, 'a click runs the binding, as the key does');
  const rail = noComments(client('components/general-accounting/shell/ActionRail.jsx'));
  assert.match(rail, /export default function ActionRail\(\{ bindings, scope, title = 'Actions', sticky = true \}\)/);
  const drawer = noComments(client('components/general-accounting/shell/Drawer.jsx'));
  assert.match(drawer, /export default function Drawer\(\{ open, onClose, title, subtitle, width = 'md', footer, layer, actions, children \}\)/);
  assert.match(drawer, /<div ref=\{root\} data-ci-overlay /, 'a drawer is an overlay: the shell\'s keys stand back and its Esc is its own');
  const related = noComments(client('components/general-accounting/shell/RelatedDrawer.jsx'));
  assert.match(related, /key: 'Ctrl\+O', label: 'Related', run: show, rail: true/);
  assert.match(related, /export default function RelatedDrawer\(\{ open, onClose, title = 'Related', subtitle, groups = \[\] \}\)/);
  const header = noComments(client('components/general-accounting/shell/ModuleHeader.jsx'));
  assert.match(header, /export function useGaCrumb\(label\)/);
  for (const [label, key] of [['Company', 'Alt+K'], ['Data', 'Alt+Y'], ['Import', 'Alt+O'], ['Export', 'Alt+E'], ['Share', 'Alt+M'], ['Print', 'Alt+P'], ['Help', 'F1']]) {
    assert.ok(header.includes(`['${label}', '${key}',`), `${label} ${key} in the top menu`);
  }
  // gaBindingsFor, the one rule both draw by: the marked ones, else every one; never a hidden one
  const keys = [{ key: 'Ctrl+A', label: 'Accept', bar: true, run() {} }, { key: 'F2', label: 'Date', rail: true, run() {} }, { key: 'Esc', label: 'Quit', run() {} },
    { key: 'Alt+D', label: 'Delete', bar: true, show: false, run() {} }];
  assert.deepEqual(gaBindingsFor(keys, 'bar').map(b => b.label), ['Accept']);
  assert.deepEqual(gaBindingsFor(keys, 'rail').map(b => b.label), ['Date']);
  assert.deepEqual(gaBindingsFor([{ key: 'F2', label: 'Date' }, { key: 'Esc', label: 'Quit' }], 'bar').map(b => b.label), ['Date', 'Quit']);
  // a binding with no key is still drawn, as a plain button (an action of ours no key fits); one with no label never is
  assert.deepEqual(gaBindingsFor([{ key: '', label: 'Reverse it on a day', rail: true, run() {} }, { key: 'F2', rail: true, run() {} }], 'rail').map(b => b.label),
    ['Reverse it on a day']);
  assert.equal(gaBindingLive({ when: () => false }), false);
  assert.equal(gaBindingLive({}), true);
  assert.equal(gaBindingLive({ disabled: true }), false, 'a verb the screen shows but cannot do yet is greyed');
  assert.equal(gaBindingLive({ disabled: false, when: () => true }), true);
  assert.match(bar, /import \{ gaBindingLive, gaBindingsFor \} from '\.\/model\.js';/);
  assert.match(rail, /import \{ gaBindingLive, gaBindingsFor \} from '\.\/model\.js';/);
  // what the bar and the rail draw of a binding: no key box for a keyless one, the main verb in the accent colour, a toggle pressed while on
  assert.match(bar, /\{keyText && <Kbd>\{keyText\}<\/Kbd>\}\{b\.label\}/);
  assert.match(bar, /b\.primary\s*\? 'bg-\[#0A84FF\] text-white/);
  assert.match(rail, /\{keyText && <Kbd>\{keyText\}<\/Kbd>\}/);
  assert.match(rail, /aria-pressed=\{b\.active === undefined \? undefined : Boolean\(b\.active\)\}/);
  // the drawer's Esc: whether it was the top layer is read on the way down (capture), so a picker's list that this very Esc closes
  // is still on the page when it looks; it closes only on the way back up, and a key a screen handled itself never reaches it
  assert.match(drawer, /window\.addEventListener\('keydown', seen, true\);/);
  assert.match(drawer, /window\.addEventListener\('keydown', onKey\);/);
  assert.match(drawer, /const seen = e => \{ if \(e\.key === 'Escape'\) wasTop = onTop\(\); \};/);
  assert.match(drawer, /data-ci-overlay className=\{`no-print /, 'a drawer is never what a page prints');
});

// ── The Gateway and its lists (master §8.2, §8.3) ──────────────────────────────────────────────────────────────────

test('the Gateway: the sections and plain words of master §8.2, one letter each, Create and Alter opening the list of masters', () => {
  const g = GA_MENUS.gateway;
  assert.deepEqual(g.groups.map(x => x.label), ['Masters', 'Transactions', 'Utilities', 'Reports', 'General Accounting']);
  assert.deepEqual(g.groups[0].items.map(i => i.label), ['Create', 'Alter', 'Chart of Accounts']);
  // own invoicing (plan 2026-11-23 Task 20): Transactions gains the book's own sales orders
  assert.deepEqual(g.groups[1].items.map(i => i.label), ['Vouchers', 'Day Book', 'Sales orders (jobs to bill)']);
  assert.deepEqual(g.groups[2].items.map(i => i.label), ['Banking', 'Import', 'Export', 'Year-end close']);
  assert.deepEqual(g.groups[3].items.map(i => i.label), ['Balance Sheet', 'Profit & Loss', 'Ledger', 'Stock Summary', 'Ratio Analysis', 'Display More Reports', 'Dashboard']);
  assert.deepEqual(g.groups[4].items.map(i => i.label), ['Approval queue', 'My work', 'Inbox', 'Compliance', 'Integrations', 'Budgets & planning', 'Fixed assets']);
  // Tally's own letters where Tally has the item
  const letter = label => gaMenuItems('gateway').find(i => i.label === label).letter;
  for (const [label, l] of [['Create', 'C'], ['Alter', 'A'], ['Chart of Accounts', 'H'], ['Vouchers', 'V'], ['Day Book', 'K'], ['Banking', 'N'],
    ['Balance Sheet', 'B'], ['Profit & Loss', 'P'], ['Stock Summary', 'S'], ['Ratio Analysis', 'R'], ['Display More Reports', 'D']]) {
    assert.equal(letter(label), l, label);
  }
  assert.equal(gaMenuItems('gateway').find(i => i.label === 'Create').run, 'create');
  assert.equal(gaMenuItems('gateway').find(i => i.label === 'Stock Summary').to, '/inventory', 'stock is the ERP\'s');
  // the Create/Alter list: the sections of §8.3, Change company in the same list
  assert.deepEqual(GA_MASTER_SECTIONS.map(s => s.label), ['Accounting masters', 'Statutory masters', 'Statutory details', 'Invoicing masters', 'Change company']);
  assert.deepEqual(GA_MASTER_SECTIONS[0].items.map(i => i.id), ['group', 'ledger', 'voucher-type', 'dimension', 'budget', 'fixed-asset']);
  assert.deepEqual(GA_MASTER_SECTIONS[1].items.map(i => i.id), ['gst-registration', 'hsn-gst', 'tds-nature', 'tcs-nature']);
  assert.deepEqual(GA_MASTER_SECTIONS[2].items.map(i => i.id), ['company-gst', 'company-tds', 'company-tcs', 'company-pan']);
  // A statutory master or detail opens its own form on the Compliance page (?open=<id>, which the page takes off the address once it
  // has opened it): every id the list offers is one of the page's, and a fixed asset opens the register form of the Assets page.
  const statutory = noComments(client('components/general-accounting/compliance/Statutory.jsx'));
  const pageIds = [...statutory.matchAll(/\{ id: '([a-z-]+)', section: '/g)].map(m => m[1]);
  assert.equal(pageIds.length, 8, 'non-vacuous: the Compliance page lists its eight statutory forms');
  for (const it of [...GA_MASTER_SECTIONS[1].items, ...GA_MASTER_SECTIONS[2].items]) {
    assert.equal(it.to, `compliance?open=${it.id}`, it.id);
    assert.ok(pageIds.includes(it.id), `${it.id} is a form the Compliance page opens`);
  }
  assert.match(noComments(client('pages/general-accounting/Compliance.jsx')), /query\.get\('open'\)/);
  assert.equal(GA_MASTER_SECTIONS[0].items.find(i => i.id === 'fixed-asset').to, 'assets?new=asset');
  assert.match(noComments(client('pages/general-accounting/Assets.jsx')), /query\.get\('new'\) === 'asset'/);
  const all = () => true;
  // own invoicing (plan 2026-11-23 Task 21): "ledg" finds the item posting ledgers too
  assert.deepEqual(gaMasterSections('ledg', { can: all }).flatMap(s => s.items.map(i => i.id)), ['ledger', 'item-ledgers']);
  assert.deepEqual(gaMasterSections('tds', { can: all }).flatMap(s => s.items.map(i => i.id)), ['tds-nature', 'company-tds']);
  const accountant = cap => ['view', 'enter', 'ledger', 'import', 'compliance', 'rule_propose', 'budget'].includes(cap);
  assert.ok(!gaMasterSections('', { can: accountant }).flatMap(s => s.items).some(i => i.id === 'group'), 'groups are the admin\'s');
  const list = noComments(client('components/general-accounting/shell/MasterList.jsx'));
  assert.match(list, /import\.meta\.glob\('\.\.\/\{LedgerForm,GroupForm\}\.jsx'\)/, 'S1\'s forms are found at build time');
});

test('the Attention strip: a chip per figure the server gave, the waiting ones first, money as the screen writes it', () => {
  const answer = {
    approvals: 2, rejected: 0, drafts: 3, receivables_overdue: { count: 1, owed_paise: 118000 }, payables_due: { count: 2, owed_paise: 50000, overdue_count: 1, overdue_paise: 20000 },
    compliance_due: { count: 1, overdue: 1 }, bank_unmatched: 0, integration_exceptions: null, tasks: { count: 0, overdue: 0 }, inbox: null,
  };
  const chips = gaAttentionChips(answer, { money: p => `₹${p / 100}` });
  assert.deepEqual(chips.map(c => c.id), ['approvals', 'receivables', 'payables', 'compliance', 'drafts', 'rejected', 'bank', 'tasks']);
  assert.ok(!chips.some(c => c.id === 'integrations' || c.id === 'inbox'), 'a figure that is null is no chip');
  assert.equal(chips.find(c => c.id === 'receivables').note, '₹1180 owed');
  assert.equal(chips.find(c => c.id === 'payables').note, '₹500 · 1 overdue');
  assert.equal(chips.find(c => c.id === 'compliance').note, '1 overdue');
  assert.deepEqual(gaAttentionChips(null), []);
  assert.equal(GA_ATTENTION_CHIPS.length, 11);
  for (const chip of GA_ATTENTION_CHIPS) assert.ok(gaRouteOf(gaPath(chip.to)), `${chip.label} opens a screen of the contract`);
});

test('a search result opens its own screen: a ledger its statement, a voucher itself, a bill or a document the voucher behind it', () => {
  assert.equal(gaSearchLink('parties', { id: 4 }), '/general-accounting/reports/ledger?ledger=4');
  assert.equal(gaSearchLink('ledgers', { id: 9 }), '/general-accounting/reports/ledger?ledger=9');
  assert.equal(gaSearchLink('vouchers', { id: 12 }), '/general-accounting/vouchers/12');
  assert.equal(gaSearchLink('bills', { id: 3, voucher_id: 12, ledger_id: 4 }), '/general-accounting/vouchers/12');
  assert.equal(gaSearchLink('bills', { id: 3, voucher_id: null, ledger_id: 4 }), '/general-accounting/reports/ledger?ledger=4');
  assert.equal(gaSearchLink('documents', { id: 5, voucher_id: null }), '/general-accounting/inbox?document=5');
  assert.deepEqual(GA_SEARCH_GROUPS.map(g => g.kind), [...GA_SEARCH_KINDS]);
});

test('the Gateway in columns: every item an icon the menu draws and a short line; the columns keep the letters and keys, and the arrows walk Tally\'s list and jump columns', () => {
  const menuSrc = noComments(client('components/general-accounting/shell/GaMenu.jsx'));
  const mapBody = menuSrc.match(/GA_CARD_ICONS = Object\.freeze\(\{([\s\S]*?)\}\)/);
  assert.ok(mapBody, 'GaMenu keeps one map of the icons an item draws');
  const drawn = new Set([...mapBody[1].matchAll(/(\w+): (\w+)/g)].map(m => m[1]));
  for (const it of gaMenuItems('gateway')) {
    assert.ok(typeof it.icon === 'string' && drawn.has(it.icon), `${it.label}: its icon (${it.icon}) is one GaMenu draws`);
    const words = typeof it.blurb === 'string' ? it.blurb.trim().split(/\s+/).filter(Boolean) : [];
    assert.ok(words.length >= 1 && words.length <= 5, `${it.label}: a line of at most five words (${it.blurb})`);
  }
  // one menu, two layouts: the Gateway's columns and the list the menus inside dialogs keep
  assert.match(menuSrc, /layout = 'list'/, 'the list stays the default');
  assert.match(menuSrc, /layout === 'gateway'/);
  assert.doesNotMatch(menuSrc, /layout === 'cards'/, 'the cards are gone: nothing else drew them');
  // Up and Down the item before and after in Tally's single list; Left and Right the column beside (gaColumnNeighbour), the first four
  // sections being the columns and the rest the row of tiles
  for (const label of ['Next item', 'Previous item', 'Column to the right', 'Column to the left']) assert.ok(menuSrc.includes(`'${label}'`), label);
  assert.match(menuSrc, /gaColumnNeighbour\(sizes, i, dir, \{ rowFrom: GA_GATEWAY_COLUMNS \}\)/);
  assert.match(menuSrc, /const GA_GATEWAY_COLUMNS = 4;/);
  // the Gateway draws its menu in columns
  assert.match(noComments(client('pages/general-accounting/Gateway.jsx')), /<GaMenu[^>]*layout="gateway"/);
});

test('the Gateway\'s charts: drawn from the charts route in the validated colours, absent where the route says so, each opening a screen of the module', () => {
  const src = noComments(client('components/general-accounting/shell/GatewayCharts.jsx'));
  assert.match(src, /\/general-accounting\/books\/\$\{bookId\}\/gateway-charts\?on=/);
  assert.match(src, /available === false/, 'a login limited to some departments gets no charts section at all');
  assert.match(src, /gaChartScale\(/);
  assert.match(src, /gaCompactINR\(/);
  assert.match(src, /className="sr-only"/, 'every chart carries its figures as a table for a screen reader');
  for (const hex of ['#2a78d6', '#eb6834', '#e34948', '#86b6ef', '#5598e7', '#1c5cab', '#104281']) assert.ok(src.includes(`'${hex}'`), hex);
  const opens = ['banking', 'receivables?tab=ageing', 'payables?tab=ageing'];
  for (const to of opens) {
    assert.ok(src.includes(`'${to}'`) || src.includes(`"${to}"`), `${to} is opened`);
    assert.ok(gaRouteOf(gaPath(to)), `${to} is a screen of the module`);
  }
  // A chart and the screen it opens show the same figures (review, 2026-11-21). The month charts open the Profit & Loss for the very
  // days drawn — its Sales, Purchase and profit lines are their figures; the Sales Register shows invoice values with GST, not these —
  // and the charts' day is F2's, the day Receivables, Payables and Banking use.
  assert.match(src, /reports\/profit-loss\?from=\$\{data\.from\}&to=\$\{data\.on\}/);
  assert.ok(gaRouteOf(gaPath('reports/profit-loss')));
  assert.doesNotMatch(src, /sales-register/);
  const gateway = noComments(client('pages/general-accounting/Gateway.jsx'));
  assert.match(gateway, /<GatewayCharts bookId=\{book\.id\} on=\{date\}/);
  assert.doesNotMatch(gateway, /<ActionRail/, 'one key bar at the foot: the rail\'s keys and the verbs together');
  for (const key of ["'F2'", "'Alt+F2'", "'F3'", "'F10'", "'Shift+F11'", "'Ctrl+Alt+S'", "'Alt+G'", "'Alt+F'", "'Ctrl+Alt+A'", "'F1'"]) {
    assert.ok(gateway.includes(`key: ${key}`), `the Gateway still shows ${key}`);
  }
});

test('the Gateway: only a key that moves the lit item scrolls the page; a mouse resting on an item never does (review, 2026-11-21)', () => {
  const src = noComments(client('components/general-accounting/shell/GaMenu.jsx'));
  const effect = src.match(/const shown = useRef\(lit\);[\s\S]*?\}, \[lit\]\);/);
  assert.ok(effect, 'the effect that keeps the lit item in view');
  assert.match(effect[0], /if \(!byKeys\.current\) return;/, 'it scrolls only after a key moved the lit item');
  assert.match(src, /const walk = next => \{ byKeys\.current = true; setLit\(next\); \};/);
  assert.match(src, /const hover = index => \{ byKeys\.current = false; setLit\(index\); \};/, 'the mouse lights a card, and scrolls nothing');
  assert.ok(!src.includes('onMouseEnter={() => setLit(index)}') && src.includes('onMouseEnter={() => hover(index)}'), 'every item and row lights through hover');
  for (const label of ['Column to the right', 'Column to the left', 'Next item', 'Previous item', 'First item', 'Last item', 'Next group', 'Previous group']) {
    const lines = src.split('\n').filter(l => l.includes(`label: '${label}'`));
    assert.ok(lines.length > 0, label);
    for (const line of lines) assert.match(line, /run: \(\) => walk\(/, `${label} moves the lit item through walk`);
  }
});

test('dates as the Gateway writes them, the financial year, the periods Alt+F2 offers, and the share links', () => {
  assert.equal(gaLongDate('2026-11-20'), 'Friday, 20 Nov 2026');
  assert.equal(gaShortDate('2027-01-05'), '5 Jan 2027');
  assert.equal(gaLongDate('nonsense'), '—');
  assert.deepEqual(gaFinancialYear('2027-02-10'), { from: '2026-04-01', to: '2027-03-31', label: '2026-27' });
  const p = Object.fromEntries(gaPeriodPresets('2027-02-10').map(x => [x.id, [x.from, x.to]]));
  assert.deepEqual(p.fy, ['2026-04-01', '2027-03-31']);
  assert.deepEqual(p['last-fy'], ['2025-04-01', '2026-03-31']);
  assert.deepEqual(p.quarter, ['2027-01-01', '2027-03-31']);
  assert.deepEqual(p.month, ['2027-02-01', '2027-02-28']);
  assert.deepEqual(p['last-month'], ['2027-01-01', '2027-01-31']);
  assert.deepEqual(p.ytd, ['2026-04-01', '2027-02-10']);
  assert.deepEqual(Object.fromEntries(gaPeriodPresets('2026-11-20').map(x => [x.id, [x.from, x.to]])).quarter, ['2026-10-01', '2026-12-31']);
  assert.match(gaWhatsAppUrl('Day Book · CI', 'https://x.test/general-accounting/vouchers'), /^https:\/\/wa\.me\/\?text=Day%20Book/);
  assert.match(gaMailtoUrl('Day Book', 'https://x.test/a'), /^mailto:\?subject=Day%20Book&body=/);
});

// ── The shell's reads, without a database ──────────────────────────────────────────────────────────────────────────

test('a search is read the way it was typed: trimmed, escaped for LIKE, a GSTIN in capitals, an amount in rupees', () => {
  const t = gaSearchTerms('  Northwind   Remedies ');
  assert.deepEqual([t.text, t.like, t.short, t.amount_paise], ['Northwind Remedies', '%Northwind Remedies%', false, null]);
  assert.equal(gaSearchTerms('50%_off!').like, '%50!%!_off!!%', 'a % _ or ! is a character, not a wildcard');
  assert.equal(gaSearchTerms('03aaapz 1234c').code, '03AAAPZ1234C');
  for (const [typed, paise] of [['12,500', 1250000], ['₹ 1,18,000.50', 11800050], ['Rs. 1180', 118000], ['1180/-', 118000], ['7', 700], ['0', null], ['12.345', null]]) {
    assert.equal(gaSearchTerms(typed).amount_paise, paise, typed);
  }
  assert.equal(gaSearchTerms('a').short, true);
  assert.equal(gaSearchTerms('7').short, false, 'a single digit is an amount');
  assert.equal(gaSearchTerms(undefined).short, true);
  assert.throws(() => gaSearchTerms('x'.repeat(101)), bad('q'));
  assert.throws(() => gaSearchTerms(['a', 'b']), bad('q'));
  assert.equal(gaSearchLimit(undefined), GA_SEARCH_LIMIT);
  assert.equal(gaSearchLimit('25'), GA_SEARCH_LIMIT_MAX);
  for (const no of ['0', '26', '-1', 'x', '1.5']) assert.throws(() => gaSearchLimit(no), bad('limit'), no);
});

test('the strip\'s day: a real day, else today at the plant; whole paise from NUMERIC text with no float', () => {
  assert.equal(gaAttentionDay('2027-01-20'), '2027-01-20');
  assert.match(gaAttentionDay(undefined), /^\d{4}-\d{2}-\d{2}$/);
  for (const no of ['2027-02-30', '20-01-2027', 'today', '2027-1-1']) assert.throws(() => gaAttentionDay(no), bad('on'), no);
  assert.equal(gaAddDays('2027-02-25', 7), '2027-03-04');
  assert.equal(gaAddDays('2027-12-31', 1), '2028-01-01');
  for (const [text, paise] of [['1234.50', 123450], ['0', 0], ['-0.05', -5], ['90071992547409.91', 9007199254740991], [null, 0], ['7.5', 750]]) {
    assert.equal(gaPaiseOfText(text), paise, String(text));
  }
  assert.throws(() => gaPaiseOfText('1e5'));
});

test('the shell router: three reads, written the module\'s way, each asking gaRequire with scoped grants allowed before it reads', () => {
  const router = read('./routes/ga-shell.js');
  const routes = [...router.matchAll(/^r\.(get|post|put|patch|delete)\('([^']+)'/gm)].map(m => `${m[1].toUpperCase()} ${m[2]}`);
  assert.deepEqual(routes, ['GET /general-accounting/books/:bookId/attention', 'GET /general-accounting/search',
    'GET /general-accounting/books/:bookId/gateway-charts']);
  const body = noComments(router);
  assert.equal((body.match(/await gaRequire\(req, 'view', bookId, \{ scoped: 'allow' \}\);/g) || []).length, 3);
  assert.equal((body.match(/\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/g) || []).length, 3);
  assert.doesNotMatch(body, /\btx\(/, 'a read goes through the pool, so its answer can be cached until a table it read changes');
  const app = read('./app.js');
  assert.match(app, /import gaShell from '\.\/routes\/ga-shell\.js';/);
  assert.match(app, /app\.use\('\/api', gaShell\);/);
  // the search never reads a document's content
  assert.doesNotMatch(noComments(read('./ga-search.js')), /\bd\.content\b|SELECT \* FROM ga_documents/);
});
