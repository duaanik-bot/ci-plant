// The list of ledgers (design 2026-11-21 §C), its pure half: client/src/lib/general-accounting/ledgerList.js, imported by relative
// path like the module's other pure client helpers. The rows the list draws (groups in the chart's order, ledgers A–Z inside, the
// switched-off ones last), what a search keeps, and how the lit row moves. PURE: no database. Invented names only.
//   cd server && node --test src/ga-ledger-list.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaLedgerListMove, gaLedgerListRows, gaLedgerMatches } from '../../client/src/lib/general-accounting/ledgerList.js';
import * as LL from '../../client/src/lib/general-accounting/ledgerList.js';
import { gaNormKey } from '../../client/src/lib/general-accounting/keymatch.js';

const L = (id, group_id, group_name, name, more = {}) => ({ id, group_id, group_name, name, code: null, party_name: null, active: true, ...more });

// The chart puts Sundry Debtors (30) before Bank Accounts (10): the list follows the chart, not the names.
const CHART = [{ id: 1, name: 'Current Assets', depth: 0 }, { id: 30, name: 'Sundry Debtors', depth: 1 }, { id: 10, name: 'Bank Accounts', depth: 1 }];
const LEDGERS = [
  L(5, 10, 'Bank Accounts', 'Westbrook Bank current a/c', { code: 'BK-02' }),
  L(1, 30, 'Sundry Debtors', 'Northwind Remedies Pvt Ltd', { code: 'DR-001', party_name: 'Northwind Remedies Private Limited' }),
  L(2, 30, 'Sundry Debtors', 'Alder Pharma', { active: false }),
  L(3, 30, 'Sundry Debtors', 'Northern Board Mills'),
  L(4, 10, 'Bank Accounts', 'Eastgate Bank OD a/c'),
  L(6, 30, 'Sundry Debtors', 'Birchwood Labs'),
];
const BALANCES = new Map([[1, 12450000], [3, 3820000], [5, -150000]]);
const rowsOf = (search = '', more = {}) => gaLedgerListRows(LEDGERS, { groupsInOrder: CHART, balances: BALANCES, search, showBalances: true, ...more });
const shown = rows => rows.map(r => (r.kind === 'group' ? `# ${r.name} (${r.count})` : r.ledger.name));
const ledgerRow = (rows, id) => rows.find(r => r.kind === 'ledger' && r.ledger.id === id);

test('gaLedgerListRows: grouped in chart order, A–Z inside, switched-off last, counts per group', () => {
  const rows = rowsOf();
  assert.deepEqual(shown(rows), [
    '# Sundry Debtors (4)', 'Birchwood Labs', 'Northern Board Mills', 'Northwind Remedies Pvt Ltd', 'Alder Pharma',
    '# Bank Accounts (2)', 'Eastgate Bank OD a/c', 'Westbrook Bank current a/c',
  ]);
  assert.deepEqual(rows[0], { kind: 'group', id: 30, name: 'Sundry Debtors', count: 4 });
  assert.equal(ledgerRow(rows, 2).off, true, 'Alder Pharma is switched off: last of its group, and marked');
  assert.equal(ledgerRow(rows, 6).off, false);
  assert.equal(ledgerRow(rows, 1).closing_paise, 12450000, 'a debit balance as the trial balance gave it');
  assert.equal(ledgerRow(rows, 5).closing_paise, -150000, 'a credit balance keeps its sign');
  assert.equal(ledgerRow(rows, 6).closing_paise, null, 'no figure in the trial balance: null, never a made-up zero');
  assert.equal(ledgerRow(rows, 1).ledger, LEDGERS[1], 'the row carries the ledger itself');
  // A group the chart does not list goes after the listed ones, by name.
  const strays = gaLedgerListRows([...LEDGERS, L(7, 99, 'Suspense', 'Zephyr suspense'), L(8, 98, 'Branch Divisions', 'Harbour branch')],
    { groupsInOrder: CHART, balances: BALANCES, search: '', showBalances: true });
  assert.deepEqual(strays.filter(r => r.kind === 'group').map(r => r.name), ['Sundry Debtors', 'Bank Accounts', 'Branch Divisions', 'Suspense']);
  // With no chart at all (the trial balance not read), every group goes by name.
  assert.deepEqual(gaLedgerListRows(LEDGERS, { search: '' }).filter(r => r.kind === 'group').map(r => r.name), ['Bank Accounts', 'Sundry Debtors']);
});

test('gaLedgerListRows: search narrows by name, code, group and party, and drops empty groups', () => {
  assert.deepEqual(shown(rowsOf('nor')), ['# Sundry Debtors (2)', 'Northern Board Mills', 'Northwind Remedies Pvt Ltd'],
    'Northwind and Northern stay; Bank Accounts, with neither, is dropped');
  assert.deepEqual(shown(rowsOf('bk-02')), ['# Bank Accounts (1)', 'Westbrook Bank current a/c'], 'by code, any case');
  assert.deepEqual(shown(rowsOf('accounts bank')), ['# Bank Accounts (2)', 'Eastgate Bank OD a/c', 'Westbrook Bank current a/c'], 'by group, words in any order');
  assert.deepEqual(shown(rowsOf('private')), ['# Sundry Debtors (1)', 'Northwind Remedies Pvt Ltd'], "by the linked party's name");
  assert.deepEqual(shown(rowsOf('mills NOR')), ['# Sundry Debtors (1)', 'Northern Board Mills'], 'every word must be there');
  assert.deepEqual(shown(rowsOf('alder')), ['# Sundry Debtors (1)', 'Alder Pharma'], 'a switched-off ledger is still found');
  assert.deepEqual(rowsOf('zzz'), []);
  assert.deepEqual(rowsOf('   '), rowsOf(''), 'blank is everything');
  // the test itself
  assert.equal(gaLedgerMatches(LEDGERS[1], ['NORTHWIND', 'dr-001']), true);
  assert.equal(gaLedgerMatches(LEDGERS[1], ['northwind', 'bank']), false);
  assert.equal(gaLedgerMatches(LEDGERS[1], []), true, 'no words: every ledger');
  assert.equal(gaLedgerMatches(LEDGERS[1], '  remedies   private '), true, 'a typed text is read as its words');
  assert.equal(gaLedgerMatches({ id: 9, name: 'Quayside Stores' }, ['quay']), true, 'no code, group or party: no error');
  assert.equal(gaLedgerMatches({ id: 9, name: 'Quayside Stores' }, ['null']), false, 'a missing field is not the word "null"');
});

test('gaLedgerListRows: no balances for a department-limited login', () => {
  const rows = rowsOf('', { showBalances: false }).filter(r => r.kind === 'ledger');
  assert.equal(rows.length, 6, 'every ledger is still listed, by name');
  assert.ok(rows.every(r => r.closing_paise === null), 'and none carries a figure');
  const unread = gaLedgerListRows(LEDGERS, { groupsInOrder: CHART, balances: null, search: '', showBalances: true }).filter(r => r.kind === 'ledger');
  assert.ok(unread.every(r => r.closing_paise === null), 'a trial balance not read gives no figures either');
});

test('gaLedgerListRows: an empty book gives no rows; 2,000 ledgers build in under 200 ms', () => {
  assert.deepEqual(gaLedgerListRows([], { groupsInOrder: CHART, balances: BALANCES, search: '', showBalances: true }), []);
  assert.deepEqual(gaLedgerListRows(null, {}), [], 'ledgers not read yet: nothing');
  const groups = Array.from({ length: 40 }, (_, g) => ({ id: g + 1, name: `Group ${String(g + 1).padStart(2, '0')}`, depth: 1 }));
  const many = Array.from({ length: 2000 }, (_, i) => L(i + 1, (i % 40) + 1, `Group ${String((i % 40) + 1).padStart(2, '0')}`,
    `Quayside Traders ${String(2000 - i).padStart(4, '0')}`, { code: `QT-${i + 1}`, active: i % 97 !== 0 }));
  const balances = new Map(many.map(l => [l.id, l.id * 100]));
  const started = performance.now();
  const rows = gaLedgerListRows(many, { groupsInOrder: groups, balances, search: '', showBalances: true });
  const narrowed = gaLedgerListRows(many, { groupsInOrder: groups, balances, search: 'traders 19', showBalances: true });
  const ms = performance.now() - started;
  assert.equal(rows.filter(r => r.kind === 'ledger').length, 2000);
  assert.equal(rows.filter(r => r.kind === 'group').length, 40);
  assert.equal(rows[0].name, 'Group 01');
  assert.ok(narrowed.length > 0 && narrowed.length < rows.length, 'a search narrows the 2,000');
  assert.ok(ms < 200, `two builds of 2,000 ledgers took ${ms.toFixed(1)} ms`);
});

test('gaLedgerListMove: skips group rows, clamps, pages, -1 starts at the first ledger', () => {
  const rows = rowsOf();
  // 0 # Sundry Debtors · 1 Birchwood · 2 Northern · 3 Northwind · 4 Alder · 5 # Bank Accounts · 6 Eastgate · 7 Westbrook
  assert.equal(gaLedgerListMove(rows, -1, 'down'), 1, 'nothing lit: the first ledger');
  assert.equal(gaLedgerListMove(rows, -1, 'up'), 1);
  assert.equal(gaLedgerListMove(rows, -1, 'pageDown'), 1);
  assert.equal(gaLedgerListMove(rows, 1, 'down'), 2);
  assert.equal(gaLedgerListMove(rows, 4, 'down'), 6, 'over the group row');
  assert.equal(gaLedgerListMove(rows, 6, 'up'), 4, 'and back over it');
  assert.equal(gaLedgerListMove(rows, 1, 'up'), 1, 'clamped at the first ledger: never onto a group row');
  assert.equal(gaLedgerListMove(rows, 7, 'down'), 7, 'clamped at the last');
  assert.equal(gaLedgerListMove(rows, 1, 'pageDown', 3), 4, 'a page counts ledgers, not rows');
  assert.equal(gaLedgerListMove(rows, 3, 'pageDown', 3), 7);
  assert.equal(gaLedgerListMove(rows, 6, 'pageDown', 3), 7, 'a page past the end stops at the last');
  assert.equal(gaLedgerListMove(rows, 7, 'pageUp', 3), 3);
  assert.equal(gaLedgerListMove(rows, 2, 'pageUp', 3), 1, 'a page past the top stops at the first');
  assert.equal(gaLedgerListMove(rows, 1, 'pageDown'), 7, 'ten to a page by default');
  assert.equal(gaLedgerListMove(rows, 6, 'first'), 1);
  assert.equal(gaLedgerListMove(rows, 1, 'last'), 7);
  assert.equal(gaLedgerListMove(rows, -1, 'last'), 7, 'first and last do not depend on where the light is');
  assert.equal(gaLedgerListMove(rows, 5, 'down'), 6, 'from a group row: the ledger under it');
  assert.equal(gaLedgerListMove(rows, 5, 'up'), 4, 'or the one above it');
  assert.equal(gaLedgerListMove(rows, 99, 'down'), 7, 'a light past the end is clamped');
  assert.equal(gaLedgerListMove([], -1, 'down'), -1, 'no ledgers: nothing to light');
  assert.equal(gaLedgerListMove(rowsOf('zzz'), 0, 'last'), -1);
});

test('the list binds no printable key of its own: every key typed goes to the search box', () => {
  const src = readFileSync(new URL('../../client/src/components/general-accounting/LedgerList.jsx', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const keys = [...src.matchAll(/\{ key: '([^']+)', label:/g)].map(m => m[1]);
  assert.ok(keys.length >= 8, `non-vacuous: ${keys.join(' ')}`);
  for (const key of keys) {
    const name = gaNormKey(key);
    const typed = name.split('+').pop().length === 1 && !/(^|\+)(Ctrl|Alt|Meta)\+/.test(name);
    assert.ok(!typed, `${key} is a key a person types into the search box: the list may not take it`);
  }
  // and one typed while the keyboard is elsewhere in the list (a click on a group's name) goes back to the box
  assert.match(src, /window\.addEventListener\('keydown', toSearch, true\)/);
  assert.match(src, /e\.key\.length !== 1/);
  assert.match(src, /input\.focus\(\);/);
  // The cursor starts in the search box, put there without scrolling the window (final review F8): React's autoFocus calls focus()
  // with no preventScroll, so a list prepared during a switch (laid over the page on show, at the top) scrolled the page on show up to
  // its box while the hold lasted. A layout effect: in the same commit as the box, as autoFocus was, so type-ahead still lands in it.
  assert.ok(!/autoFocus/.test(src), 'no autoFocus: it scrolls the window');
  assert.match(src, /<input ref=\{inputRef\} value=\{search\} /);
  assert.match(src, /useLayoutEffect\(\(\) => \{ inputRef\.current\?\.focus\(\{ preventScroll: true \}\); \}, \[\]\);/, 'the cursor starts in the search box');
});

test('a department-limited login reads none of the ledgers, their balances or a statement (the server refuses it them): the Ledger screens say so in their place (final review)', () => {
  assert.equal(typeof LL.gaLedgerAccess, 'function', 'the rule, in the pure half');
  assert.deepEqual(LL.gaLedgerAccess({ id: 3, scoped: true }), { open: false, note: "The ledger list isn't open to a department-limited login: it covers the whole book." });
  assert.deepEqual(LL.gaLedgerAccess({ id: 3, scoped: false }), { open: true, note: null });
  assert.deepEqual(LL.gaLedgerAccess({ id: 3 }), { open: true, note: null }, 'a book not said to be limited is not');
  const src = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  // the list (the shell's dialog, the Reports page): drawn only when open; the closed one asks the server nothing and shows the note
  const list = src('components/general-accounting/LedgerList.jsx');
  assert.match(list, /export default function LedgerList\(props\) \{\s*const access = gaLedgerAccess\(props\.book\);\s*return access\.open \? <LedgerListOpen \{\.\.\.props\} \/> : <LedgerListClosed /);
  const closed = list.match(/export function LedgerListClosed\([^)]*\) \{([\s\S]*?)\n\}\n/)?.[1] ?? '';
  assert.match(closed, /\{note\}/, 'the note');
  assert.doesNotMatch(closed, /useBookLedgers|useReport|api\./, 'and no read');
  assert.match(list, /function LedgerListOpen\(\{ book, can, on, from, to, mode = 'page', onOpen, onClose \}\) \{\s*const dialog = mode === 'dialog';\s*const \{ ledgers, failed, reload, add \} = useBookLedgers\(book\.id\);/,
    'the ledgers are read only by the open list');
  // the statement (Reports › Ledger, a ledger chosen or not): the note before any read
  const statement = src('components/general-accounting/LedgerStatement.jsx');
  assert.match(statement, /export default function LedgerStatement\(props\) \{\s*const access = gaLedgerAccess\(props\.book\);\s*if \(!access\.open\) return <LedgerListClosed mode="page" note=\{access\.note\} \/>;\s*return <LedgerStatementOpen \{\.\.\.props\} \/>;/);
  // and Reports offers no export of a statement this login cannot read
  assert.match(src('pages/general-accounting/Reports.jsx'), /\{ ledger: ledgerId, from, to \}, ledgerId == null \|\| Boolean\(book\.scoped\)\)\}/);
});
