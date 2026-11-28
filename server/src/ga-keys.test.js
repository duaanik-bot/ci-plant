import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GA_EXTRA_KEYS, GA_KEY_ROWS, GA_KEY_SECTIONS, GA_KEY_STATUS, GA_SCREEN_KEYS, GA_SHELL_RUNS, GA_SHELL_SCOPE, gaIsErpTarget, gaIsReservedKey,
  gaKeyRowsOf, gaKeyTarget, gaShellBindings, gaTableBindings,
} from '../../client/src/lib/general-accounting/keys.js';
import { GA_BROWSER_RESERVED, gaIsTyping, gaKeyLabel, gaKeyOf, gaNormKey } from '../../client/src/lib/general-accounting/keymatch.js';
import { gaPath, gaRouteOf } from '../../client/src/lib/general-accounting/nav.js';
import {
  GA_MASTER_SECTIONS, GA_MENUS, gaFuzzyScore, gaLetterAt, gaMenuItems, gaPaletteEntries, gaPaletteMatches,
} from '../../client/src/components/general-accounting/shell/model.js';

// The keyboard of General Accounting (master design 2026-11-20 §5; S9): the binding table against Anik's own list of Tally keys, the
// keys the browser keeps, one binding per key in a scope, and every binding leading somewhere real. Pure: nothing here needs a browser.

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const client = rel => read(`../../client/src/${rel}`);
const LIST = read('../../docs/superpowers/specs/2026-11-20-ga-shortcuts-PARKED-prompt-4.md');

// Anik's list, section by section: "N. Title: item · item · …", an item running on over an indented line now and then.
function anikSections() {
  const out = new Map();
  let at = null;
  for (const line of LIST.split('\n')) {
    const m = /^(\d{1,2})\. ([^:]+): (.*)$/.exec(line);
    if (m) { at = Number(m[1]); out.set(at, m[3]); continue; }
    // An item broken across two lines just after a slash ("Change period/" + "company period") is one word again.
    if (at && /^ {3,4}\S/.test(line)) { const was = out.get(at); out.set(at, `${was}${was.endsWith('/') ? '' : ' '}${line.trim()}`); continue; }
    at = null;
  }
  return new Map([...out].map(([no, body]) => [no, body.split(' · ').map(s => s.trim())]));
}

// The routes of the ERP's own screens (App.jsx), for the keys that open one.
const APP = client('App.jsx');
const erpRouteExists = to => APP.includes(`<Route path="${to.split(/[?#]/)[0]}"`);

test('every row of Anik\'s list is in the table, once, in its section and order, with a status', () => {
  const sections = anikSections();
  assert.equal(sections.size, 22, 'non-vacuous: the twenty-two sections of the list');
  assert.deepEqual(GA_KEY_SECTIONS.map(s => s.no), [...sections.keys()]);
  let total = 0;
  for (const [no, items] of sections) {
    const rows = gaKeyRowsOf(no);
    assert.deepEqual(rows.map(r => r.item), items, `section ${no}: the list's items, in its order`);
    total += items.length;
  }
  assert.equal(GA_KEY_ROWS.length, total);
  assert.ok(total >= 290, `non-vacuous: ${total} rows`);
  for (const row of GA_KEY_ROWS) {
    assert.ok(Object.prototype.hasOwnProperty.call(GA_KEY_STATUS, row.status), `${row.item}: a status of the four`);
    assert.ok(row.does && row.tally, `${row.item}: what Tally does, and on which key`);
    assert.ok(row.item.includes(row.tally.split(/[ /,(]/)[0]) || row.item.endsWith(row.tally.split(' ')[0]) || row.item.includes(row.tally.replace(/ /g, '').split('/')[0]),
      `${row.item}: Tally's key is the list's`);
  }
});

test('a row\'s status says what it must: a bound key and what it does, an ERP screen, nothing for what General Accounting lacks, an alternative for the browser\'s keys', () => {
  for (const row of GA_KEY_ROWS) {
    const where = `${row.section}. ${row.item}`;
    if (row.status === 'none') {
      assert.equal(row.key, undefined, `${where}: no key for what General Accounting does not have`);
      assert.ok(row.note && row.note.length > 10, `${where}: says why`);
      continue;
    }
    assert.ok(row.action, `${where}: what General Accounting does`);
    assert.ok(row.scope, `${where}: where`);
    assert.ok(row.by, `${where}: who binds it`);
    if (row.status === 'erp') {
      assert.ok(gaIsErpTarget(row.to), `${where}: an ERP screen`);
      assert.ok(erpRouteExists(row.to), `${where}: ${row.to} is a screen of the ERP (App.jsx)`);
      assert.equal(row.by, 'shell');
    }
    if (row.status === 'reserved') {
      assert.ok(gaIsReservedKey(row.tally.split(' ')[0]) || ['Ctrl+T', 'F11', 'F12', 'Ctrl+Q', 'Alt+F4', 'Ctrl+F4'].includes(row.tally), `${where}: a key the browser keeps`);
      assert.ok(row.note, `${where}: says what to press instead`);
      if (row.key) assert.ok(!gaIsReservedKey(row.key), `${where}: the alternative is not the browser's too`);
    }
    if (row.status === 'bound') assert.ok(row.key, `${where}: the key`);
  }
  // Rejection In: the ERP has no screen for goods a customer returns, so no key (Anik: never a key for what we lack)
  assert.equal(GA_KEY_ROWS.find(r => r.item === 'Rejection In Ctrl+F6').status, 'none');
});

test('no browser-reserved key is bound, anywhere: not a row, not an alternative, not one of our own, not a menu letter', () => {
  assert.ok(GA_BROWSER_RESERVED.includes('Ctrl+F4'), 'Chrome on Windows closes the tab on Ctrl+F4, as on Ctrl+W');
  for (const b of gaTableBindings()) assert.ok(!gaIsReservedKey(b.key), `${b.scope}: ${b.key}`);
  for (const b of gaShellBindings()) assert.ok(!gaIsReservedKey(b.key), `shell: ${b.key}`);
  for (const id of Object.keys(GA_MENUS)) for (const it of gaMenuItems(id)) {
    if (it.key) assert.ok(!gaIsReservedKey(it.key), `${id}: ${it.label} shows ${it.key}`);
  }
  // Tally's payroll key is the browser's tab-closer: it moved
  const payroll = GA_KEY_ROWS.find(r => r.item === 'Payroll Ctrl+F4');
  assert.deepEqual([payroll.status, payroll.key, payroll.to], ['reserved', 'Shift+F4', '/hr?tab=payroll']);
});

test('no two bindings share a key in one scope (one binding named by two rows is one binding)', () => {
  const seen = new Map();
  for (const b of gaTableBindings()) {
    const id = `${b.scope}|${b.key}`;
    const action = `${b.from.run ?? ''}|${b.from.to ?? ''}|${b.from.action}`;
    if (seen.has(id)) {
      const before = seen.get(id);
      const same = before.from.run === b.from.run && before.from.to === b.from.to && (before.from.run || before.from.to);
      assert.ok(same, `${b.scope}: ${b.key} is bound to "${before.from.action}" and to "${b.from.action}"`);
    } else seen.set(id, { ...b, action });
  }
  // the shell installs each key once
  const keys = gaShellBindings().map(b => b.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.length >= 40, `non-vacuous: ${keys.length} shell keys`);
  // the menus: one letter per item in each, every letter in its label, never G (the ERP's top bar starts its g-m and g-n chords with it)
  for (const [id, m] of Object.entries(GA_MENUS)) {
    const letters = gaMenuItems(id).map(it => it.letter);
    assert.equal(new Set(letters).size, letters.length, `${id}: a letter once`);
    for (const it of gaMenuItems(id)) {
      assert.match(it.letter, /^[A-Z]$/, `${id}: ${it.label}`);
      assert.ok(gaLetterAt(it.label, it.letter) >= 0, `${id}: "${it.label}" holds ${it.letter}`);
      assert.notEqual(it.letter, 'G', `${id}: ${it.label}`);
    }
    assert.ok(m.title, id);
  }
  // the Gateway's letters do not clash with a plain key the shell binds everywhere
  const plain = gaShellBindings().map(b => b.key).filter(k => gaIsTyping(k));
  assert.deepEqual(plain, ['?'], 'the shell binds one plain key, and it is no letter');
});

test('every bound action leads somewhere: a handler of the shell, a screen of the route contract, or a screen of the ERP', () => {
  const shellKeys = client('components/general-accounting/shell/ShellKeys.jsx');
  const handlers = shellKeys.slice(shellKeys.indexOf('const handlers = {'), shellKeys.indexOf('const handlersRef'));
  for (const name of GA_SHELL_RUNS) assert.match(handlers, new RegExp(`\\n    ${name}: `), `the shell implements ${name}`);
  const leads = (entry, where) => {
    if (entry.run) assert.ok(GA_SHELL_RUNS.includes(entry.run), `${where}: ${entry.run} is a shell handler`);
    else if (entry.menu) assert.ok(GA_MENUS[entry.menu], `${where}: the menu ${entry.menu}`);
    else if (gaIsErpTarget(entry.to)) assert.ok(erpRouteExists(entry.to), `${where}: ${entry.to} is an ERP screen`);
    else {
      assert.equal(typeof entry.to, 'string', `${where}: leads somewhere`);
      assert.ok(gaRouteOf(gaKeyTarget(entry.to)), `${where}: ${gaKeyTarget(entry.to)} is a route of the contract`);
    }
  };
  for (const b of gaShellBindings()) leads(b, `the shell's ${b.key}`);
  for (const id of Object.keys(GA_MENUS)) for (const it of gaMenuItems(id)) leads(it, `${id} menu: ${it.label}`);
  for (const s of GA_MASTER_SECTIONS) for (const it of s.items) if (!it.form) leads(it, `masters: ${it.label}`);
  const entries = gaPaletteEntries();
  assert.equal(new Set(entries.map(e => e.id)).size, entries.length, 'palette entries are unique');
  for (const e of entries) leads(e, `palette: ${e.label}`);
  // the voucher keys open the route contract's voucher entry, a type each
  for (const [key, type] of [['F4', 'contra'], ['F5', 'payment'], ['F6', 'receipt'], ['F7', 'journal'], ['F8', 'sales'], ['F9', 'purchase'],
    ['Alt+F6', 'credit_note'], ['Alt+F5', 'debit_note']]) {
    const b = gaShellBindings().find(x => x.key === key);
    assert.equal(b.to, `vouchers/new/${type}`, key);
    assert.equal(gaRouteOf(gaPath(b.to)).shell, 'VoucherEntry', key);
  }
  // Ctrl+F8, Tally's Sales Order, opens General Accounting's own (own invoicing, plan 2026-11-23 Task 20)
  assert.equal(gaShellBindings().find(x => x.key === 'Ctrl+F8').to, 'sales-orders/new');
  assert.equal(gaRouteOf(gaPath('sales-orders/new'))?.page, 'SalesOrders');
  // Tally's own keys for the ERP's voucher screens
  for (const [key, to] of [['Ctrl+F9', '/procurement'], ['Alt+F8', '/dispatch-invoice?tab=register'], ['Alt+F9', '/procurement'],
    ['Alt+F7', '/inventory'], ['Ctrl+F7', '/production/board-stock-verification'], ['Ctrl+F5', '/procurement'], ['Shift+F4', '/hr?tab=payroll']]) {
    const b = gaShellBindings().find(x => x.key === key);
    assert.deepEqual([b.to, b.erp], [to, true], key);
  }
});

test('the global layer: Tally\'s keys where the brief puts them, checked against TallyPrime\'s own help', () => {
  const run = key => gaShellBindings().find(b => b.key === gaNormKey(key))?.run;
  assert.equal(run('Alt+G'), 'goTo');
  assert.equal(run('Ctrl+G'), 'switchTo');
  assert.equal(run('Alt+F'), 'find');
  assert.equal(run('Alt+K'), 'menuCompany');
  assert.equal(run('F3'), 'switchBook');
  assert.equal(run('F2'), 'date');
  assert.equal(run('Alt+F2'), 'period');
  assert.equal(run('Alt+O'), 'menuImport');
  assert.equal(run('Alt+E'), 'menuExport');
  assert.equal(run('Alt+P'), 'menuPrint');
  assert.equal(run('Alt+M'), 'menuShare');
  assert.equal(run('F1'), 'sheet');
  assert.equal(run('?'), 'sheet');
  assert.equal(run('Esc'), 'back');
  assert.equal(run('F10'), 'vouchersList');
  // TallyPrime (not Tally.ERP 9): Alt+F6 Credit Note, Alt+F5 Debit Note, Ctrl+F8 Sales Order, Ctrl+F9 Purchase Order — and the note says so
  assert.match(GA_KEY_ROWS.find(r => r.item === 'Credit Note Alt+F6').note, /Tally\.ERP 9 used Ctrl\+F8/);
  assert.match(GA_KEY_ROWS.find(r => r.item === 'Debit Note Alt+F5').note, /Tally\.ERP 9 used Ctrl\+F9/);
  // our own keys use what Tally leaves free
  const tallyKeys = new Set(GA_KEY_ROWS.flatMap(r => r.tally.split(/ \/ |, | or /).map(k => gaNormKey(k.replace(/\s*\(.*\)$/, '')))));
  for (const x of GA_EXTRA_KEYS) assert.ok(!tallyKeys.has(gaNormKey(x.key)), `${x.key} (${x.action}) is a key Tally does not use`);
  for (const x of GA_EXTRA_KEYS) assert.equal(x.scope, GA_SHELL_SCOPE);
});

test('keymatch: every key the table writes is in the one spelling a key press is read in, and reads back the same', () => {
  for (const b of gaTableBindings()) {
    assert.equal(gaNormKey(b.key), b.key, `${b.scope}: ${b.key}`);
    assert.ok(gaKeyLabel(b.key).length > 0);
  }
  assert.equal(gaKeyOf({ key: 'F4', code: 'F4', ctrlKey: true }), 'Ctrl+F4');
  assert.equal(gaKeyOf({ key: '?', code: 'Slash', shiftKey: true }), '?');
  assert.equal(gaKeyOf({ key: 'ç', code: 'KeyC', altKey: true }), 'Alt+C', 'Option+C on a Mac is Alt+C');
  assert.equal(gaKeyOf({ key: 'F11', code: 'F11', shiftKey: true }), 'Shift+F11');
});

test('the palette finds what a Tally hand types: initials, a start, a word, a scattered match, best first', () => {
  assert.ok(gaFuzzyScore('tb', 'Trial Balance') > 0);
  assert.ok(gaFuzzyScore('bal sh', 'Balance Sheet') > 0);
  assert.equal(gaFuzzyScore('xyz', 'Balance Sheet'), -1);
  assert.ok(gaFuzzyScore('Balance Sheet', 'Balance Sheet') > gaFuzzyScore('bal', 'Balance Sheet'));
  assert.ok(gaFuzzyScore('bal', 'Balance Sheet') > gaFuzzyScore('bs', 'Balance Sheet'));
  const entries = gaPaletteEntries();
  const all = () => true;
  assert.equal(gaPaletteMatches(entries, 'trial', { can: all })[0].label, 'Trial Balance');
  const tb = gaPaletteMatches(entries, 'tb', { can: all }).map(e => e.label);
  assert.equal(tb[0], 'Trial Balance');
  assert.ok(!tb.includes('GST registration') && !tb.includes('Switch book'), `a short query takes no scattered letters: ${tb.join(', ')}`);
  assert.equal(gaPaletteMatches(entries, 'profit', { can: all })[0].label, 'Profit & Loss');
  assert.equal(gaPaletteMatches(entries, 'bs', { can: all })[0].label, 'Balance Sheet');
  assert.equal(gaPaletteMatches(entries, 'pl', { can: all })[0].label, 'Planning', 'a start beats a keyword');
  assert.match(gaPaletteMatches(entries, 'journal', { can: all })[0].label, /Journal/);
  // a login that cannot enter vouchers is not offered a new one
  const viewer = cap => cap === 'view';
  assert.ok(!gaPaletteMatches(entries, 'new sales', { can: viewer }).some(e => e.label === 'New Sales'));
  assert.ok(gaPaletteMatches(entries, 'new sales', { can: all }).some(e => e.label === 'New Sales'));
});

// A key shown is a key that works (Anik: never a key for something we lack). The screens' own keys (GA_SCREEN_KEYS), and the Tally rows a
// slice binds through useGaHotkeys under a scope of its own, are found in that screen's code: the key, under the scope the table names.
const SCOPE_FILES = {
  'Numbering': ['components/general-accounting/core/NumberingSeries.jsx'],
  'Switch from Tally': ['components/general-accounting/core/SwitchFromTally.jsx'],
  'Item picker': ['components/general-accounting/trade/ItemPicker.jsx'],
  'Address picker': ['components/general-accounting/trade/AddressPicker.jsx'],
  'Sales orders': ['components/general-accounting/trade/SalesOrderList.jsx'],
  'Sales order': ['components/general-accounting/trade/SalesOrderForm.jsx'],
  'Voucher entry and forms': ['components/general-accounting/VoucherForm.jsx'],
  'Voucher view': ['components/general-accounting/VoucherDetail.jsx'],
  'Day Book': ['pages/general-accounting/Vouchers.jsx'],
  'Invoice, bill, receipt and payment forms': ['components/general-accounting/arap/EntryForm.jsx'],
  'Bank reconciliation': ['components/general-accounting/banking/StatementsTab.jsx'],
  'Bank accounts': ['components/general-accounting/banking/AccountsTab.jsx'],
  'Cheque books': ['components/general-accounting/banking/ChequesTab.jsx'],
  'Cheque': ['components/general-accounting/banking/ChequesTab.jsx'],
  'Reconciliation summary': ['components/general-accounting/banking/ReconciliationTab.jsx'],
  'Reports': ['components/general-accounting/reports/ReportFrame.jsx', 'pages/general-accounting/Reports.jsx'],
  'Overview': ['pages/general-accounting/Overview.jsx'],
  'Record panel': ['components/general-accounting/RecordPanel.jsx'],
  'Record': ['components/general-accounting/collab/RecordDrawer.jsx'],
  'My work': ['pages/general-accounting/MyWork.jsx'],
  'Inbox': ['components/general-accounting/intake/InboxList.jsx'],
  'Document review': ['components/general-accounting/intake/DocumentReview.jsx'],
  'Migration': ['components/general-accounting/intake/MigrationStart.jsx'],
  'Migration import': ['components/general-accounting/intake/MigrationImport.jsx'],
  'Migration items': ['components/general-accounting/intake/MigrationItems.jsx'],
  'Fixed assets': ['pages/general-accounting/Assets.jsx'],
  'Asset categories': ['components/general-accounting/assets/CategoriesTab.jsx'],
  'Income-tax depreciation': ['components/general-accounting/assets/TaxTab.jsx'],
  'Fixed asset': ['components/general-accounting/assets/AssetDrawer.jsx'],
  'Depreciation run': ['components/general-accounting/assets/DepreciationTab.jsx'],
};
test('every key a screen is said to bind is in that screen\'s code, under the scope the table names', () => {
  const bound = (scope, key, what) => {
    const files = SCOPE_FILES[scope];
    assert.ok(files, `${what}: the scope "${scope}" is one this test knows the screen of`);
    const text = files.map(f => client(f)).join('\n');
    // VoucherForm's scope is its type's ("Journal entry") and S2's forms' their own ("Sales invoice"); the related drawer's binding is
    // the shell's (useGaRelated: Ctrl+O)
    const scoped = scope === 'Voucher entry and forms' ? /scope: `\$\{gaTypeLabel\(type\)\} entry`/.test(text)
      : scope === 'Invoice, bill, receipt and payment forms' ? /\{ scope: meta\.label \}/.test(text) : text.includes(`scope: '${scope}'`);
    assert.ok(scoped, `${what}: ${files.join(', ')} binds under "${scope}"`);
    const keyed = text.includes(`key: '${key}'`) || (key === 'Ctrl+O' && /related\.binding/.test(text));
    assert.ok(keyed, `${what}: ${files.join(', ')} binds ${key}`);
  };
  for (const own of GA_SCREEN_KEYS) bound(own.scope, own.key, `${own.by} ${own.action}`);
  const mine = GA_KEY_ROWS.filter(r => r.status === 'bound' && Object.prototype.hasOwnProperty.call(SCOPE_FILES, r.scope) && /^S\d/.test(r.by)
    && !(r.scope === 'Reports' && ['Enter', 'Shift+Enter', 'Alt+Enter', 'Space', 'Alt+F1', 'Alt+C', 'Alt+D', 'Alt+N', 'Ctrl+F', 'Ctrl+H'].includes(r.key)));
  assert.ok(mine.length >= 20, `non-vacuous: ${mine.length} rows`);
  for (const r of mine) for (const k of [r.key, ...(r.also ?? [])]) bound(r.scope, k, `${r.section}. ${r.item}`);
  // the statement keys a report's rows take themselves (StatementTable's own keydown), and the column keys of the columnar report
  const table = client('components/general-accounting/reports/StatementTable.jsx');
  for (const k of ["e.key === 'Enter' && (e.shiftKey || e.altKey)", "e.key === ' '"]) assert.ok(table.includes(k), k);
  for (const k of ['Alt+C', 'Alt+D']) assert.ok(client('components/general-accounting/reports/Columnar.jsx').includes(`key: '${k}'`), k);
});
