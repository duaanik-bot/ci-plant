// GaDialog (design 2026-11-21 §B): General Accounting's own pop-up, every GA pop-up on it, the regrouped and searchable menus.
//   cd server && node --test src/ga-dialog.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GA_REPORT_GROUPS, GA_REPORT_LIST, GA_MENUS, gaMenuFilter } from '../../client/src/components/general-accounting/shell/model.js';
import { gaDialogStack } from '../../client/src/lib/general-accounting/dialogStack.js';

const CLIENT = new URL('../../client/src/', import.meta.url).pathname;
const read = p => readFileSync(join(CLIENT, p), 'utf8');
const walk = dir => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : /\.jsx?$/.test(n) ? [p] : [];
});

test('GaDialog: carries data-ci-overlay, portals to body, closes on Esc and backdrop', () => {
  const src = read('components/general-accounting/shell/GaDialog.jsx');
  assert.match(src, /data-ci-overlay/);
  assert.match(src, /createPortal\([\s\S]*document\.body/);
  assert.match(src, /key === 'Escape'[\s\S]*window\.addEventListener\('keydown'/, 'an Escape listener on window');
  assert.match(src, /<div className="absolute inset-0[^"]*" onClick=\{onClose\} \/>/, 'a click on the backdrop closes');
  assert.match(src, /useTier\(\)[\s\S]*'phone'/, 'the phone tier hands over to the shared Modal');
});

test('GaDialog: on every touch tier its height follows the visual viewport, as the shared Modal does (final review, 2026-11-21)', () => {
  // An iPad's on-screen keyboard shrinks the VISUAL viewport, not the layout one: a 92vh panel centred on the layout viewport once put
  // Save behind the keys (ui.jsx Modal). GaDialog draws tablets itself, so it tracks the visual viewport the same way.
  const src = read('components/general-accounting/shell/GaDialog.jsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.match(src, /import \{[^}]*\bisTouchTier\b[^}]*\} from '\.\.\/\.\.\/\.\.\/lib\/tier\.js';/, 'the tier helpers the shared Modal uses');
  assert.match(src, /isTouchTier\(tier\)/, 'every touch tier, tablets included');
  assert.match(src, /window\.visualViewport/);
  assert.match(src, /vv\.addEventListener\('resize', sync\)/, 'the height follows the visual viewport as the keyboard rises and falls');
  assert.match(src, /vv\.removeEventListener\('resize', sync\)/, 'and the listener goes when the dialog closes');
  assert.match(src, /maxHeight: vvh \? `\$\{Math\.round\(vvh - 24\)\}px` : \(size === 'xl' \? '96vh' : '92vh'\)/,
    'the visual viewport less 24 px; with a mouse 92vh (96vh for xl)');
  assert.match(src, /if \(phone\) \{\s*return <SharedModal /, 'a phone still gets the shared sheet, which tracks the visual viewport itself');
});

test('GaDialog: Esc closes only the dialog on top, never one under it (review, 2026-11-21)', () => {
  const stack = gaDialogStack();
  const closed = [];
  // A dialog as GaDialog puts it on the stack: its close asks its owner to shut it; it leaves the stack when it unmounts.
  const dialog = name => ({ name, close: () => closed.push(name) });
  const A = dialog('A');
  const B = dialog('B');
  const C = dialog('C');
  stack.open(A);
  stack.open(B);
  assert.equal(stack.top(), B);
  assert.equal(stack.escape(), true);
  assert.deepEqual(closed, ['B'], 'one Esc closes B, opened over A, and B only');
  stack.shut(B);
  stack.escape();
  assert.deepEqual(closed, ['B', 'A'], 'with B gone, the next Esc closes A');
  stack.shut(A);
  assert.equal(stack.escape(), false, 'nothing open: nothing to close');
  assert.deepEqual(closed, ['B', 'A']);
  // Unmounted out of order: A, B and C open, B goes first, then A — C is still the one an Esc closes.
  closed.length = 0;
  stack.open(A);
  stack.open(B);
  stack.open(C);
  stack.shut(B);
  stack.shut(A);
  stack.escape();
  assert.deepEqual(closed, ['C']);
  stack.shut(C);
  assert.equal(stack.top(), null);
  // A dialog on top that will not close now (busy) keeps the Esc: the one beneath it stays open.
  const busy = { close: () => {} };
  stack.open(A);
  stack.open(busy);
  stack.escape();
  stack.escape();
  assert.deepEqual(closed, ['C'], 'A is not closed through the busy dialog');
  // Opened again while open, a dialog keeps its place: it is not lifted over one opened after it.
  stack.open(A);
  assert.equal(stack.top(), busy);
});

test('GaDialog: one Esc listener for every GaDialog, handing Esc to the top of the stack (review, 2026-11-21)', () => {
  const src = read('components/general-accounting/shell/GaDialog.jsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.match(src, /const GA_DIALOGS = gaDialogStack\(\);/, 'one stack for the module');
  assert.match(src, /e\.key === 'Escape' && !e\.defaultPrevented\) GA_DIALOGS\.escape\(\)/, 'Esc goes to the top of it, unless a key binding took it');
  assert.equal((src.match(/window\.addEventListener\('keydown'/g) || []).length, 1, 'one listener, installed once, not one per dialog');
  assert.match(src, /GA_DIALOGS\.open\(me\);/);
  assert.match(src, /return \(\) => GA_DIALOGS\.shut\(me\);/, 'a dialog leaves the stack when it closes or unmounts');
  assert.match(src, /\}, \[shown\]\);/, 'its place is kept while it is shown (open, and its screen on show): a new onClose does not lift it over a dialog opened after it');
});

test('GaDialog: sizes md lg wide xl map to max-w-2xl, max-w-3xl, max-w-5xl, max-w-[1400px]', () => {
  const src = read('components/general-accounting/shell/GaDialog.jsx');
  const map = src.match(/GA_DIALOG_WIDTH\s*=\s*(\{[^}]*\})/);
  assert.ok(map, 'a GA_DIALOG_WIDTH map');
  assert.match(map[1], /md:\s*'max-w-2xl'/);
  assert.match(map[1], /lg:\s*'max-w-3xl'/);
  assert.match(map[1], /wide:\s*'max-w-5xl'/);
  assert.match(map[1], /xl:\s*'max-w-\[1400px\]'/);
});

test('every GA pop-up uses GaDialog: no file under components/general-accounting or pages/general-accounting imports Modal from ui.jsx', () => {
  const files = [...walk(join(CLIENT, 'components/general-accounting')), ...walk(join(CLIENT, 'pages/general-accounting'))];
  let withModal = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    const rel = relative(CLIENT, f);
    if (rel === 'components/general-accounting/shell/GaDialog.jsx') continue; // the ONE exception: it hands the phone tier to the shared Modal
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*ui\.jsx'/g)) {
      const names = m[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0]);
      assert.ok(!names.includes('Modal'), `${rel} still imports Modal from ui.jsx`);
    }
    if (/<Modal[\s>]/.test(src)) {
      withModal += 1;
      assert.match(src, /import Modal from '[^']*shell\/GaDialog\.jsx'|import Modal from '\.\/GaDialog\.jsx'/, `${rel} must import GaDialog`);
    }
  }
  assert.ok(withModal >= 40, `only ${withModal} files have <Modal`);
});

test('the ERP\'s shared Modal is untouched', () => {
  const ui = read('components/ui.jsx');
  assert.match(ui, /const MODAL_WIDTH = \{ default: 'max-w-xl', alarm: 'max-w-3xl', wide: 'max-w-5xl', xl: 'max-w-\[1400px\]' \};/);
});

const OLD_REPORTS = [
  ['T', 'Trial Balance'], ['L', 'Ledger'], ['K', 'Day Book (report)'], ['J', 'Journal Register'], ['S', 'Sales Register'],
  ['U', 'Purchase Register'], ['B', 'Balance Sheet'], ['R', 'Profit & Loss'], ['C', 'Cash Flow'], ['E', 'General Ledger'],
  ['I', 'Ratio Analysis'], ['M', 'Month-on-month (columnar)'], ['W', 'Cash-flow projection'], ['X', 'Exceptions (tax audit)'],
  ['O', 'Consolidated (all books)'], ['A', 'Closing stock (valuation)'], ['N', 'Mapping (Schedule III lines)'],
  ['P', 'Parallel Run (against Tally)'], ['F', 'Self-approved entries'],
  ['V', 'Receivables: outstanding and ageing'], ['Y', 'Payables: outstanding, ageing, MSME'],
];
// Own invoicing's four (plan 2026-11-23-ga-own-invoicing Task 18), on the letters that were free.
const OWN_REPORTS = [['Q', 'Item-wise sales (quantities)'], ['H', 'Item-wise purchases'], ['D', 'Pending sales orders'], ['Z', 'Lines to itemize (waiting for the ERP)']];

test('GA_REPORT_GROUPS: five named groups, every old report item in exactly one, letters unchanged', () => {
  assert.deepEqual(GA_REPORT_GROUPS.map(g => g.label), ['Statements', 'Books', 'Registers', 'Outstanding and planning', 'Checks']);
  const flat = GA_REPORT_GROUPS.flatMap(g => g.items);
  assert.equal(flat.length, OLD_REPORTS.length + OWN_REPORTS.length, 'no item lost, and own invoicing\'s four added');
  for (const [letter, label] of [...OLD_REPORTS, ...OWN_REPORTS]) {
    const hits = flat.filter(i => i.label === label);
    assert.equal(hits.length, 1, `${label} in exactly one group`);
    assert.equal(hits[0].letter, letter, `${label} keeps its letter`);
  }
  const names = label => GA_REPORT_GROUPS.find(g => g.label === label).items.map(i => i.label);
  assert.deepEqual(names('Statements'), ['Trial Balance', 'Balance Sheet', 'Profit & Loss', 'Cash Flow', 'Ratio Analysis']);
  assert.deepEqual(names('Books'), ['Ledger', 'General Ledger', 'Day Book (report)', 'Journal Register']);
  assert.deepEqual(names('Registers'), ['Sales Register', 'Purchase Register', 'Item-wise sales (quantities)', 'Item-wise purchases', 'Month-on-month (columnar)']);
  assert.deepEqual(names('Outstanding and planning'), ['Receivables: outstanding and ageing', 'Payables: outstanding, ageing, MSME', 'Cash-flow projection',
    'Pending sales orders']);
  assert.deepEqual(names('Checks'), ['Exceptions (tax audit)', 'Self-approved entries', 'Parallel Run (against Tally)', 'Mapping (Schedule III lines)', 'Consolidated (all books)',
    'Closing stock (valuation)', 'Lines to itemize (waiting for the ERP)']);
  assert.ok(Object.isFrozen(GA_REPORT_GROUPS) && GA_REPORT_GROUPS.every(g => Object.isFrozen(g)));
  assert.deepEqual(GA_REPORT_LIST.map(i => i.label), flat.map(i => i.label), 'the flat list is the groups flattened');
  assert.deepEqual(GA_MENUS.reports.groups, GA_REPORT_GROUPS);
});

test('gaMenuFilter: words in any order, keywords count, blank is identity, empty groups dropped', () => {
  const labels = text => gaMenuFilter(GA_REPORT_GROUPS, text).flatMap(g => g.items.map(i => i.label));
  assert.deepEqual(labels('tax audit'), ['Exceptions (tax audit)']);
  assert.deepEqual(labels('audit tax'), ['Exceptions (tax audit)'], 'any order');
  assert.ok(labels('cash limits').includes('Exceptions (tax audit)'), 'keywords count');
  assert.deepEqual(labels('register sales'), ['Sales Register']);
  assert.deepEqual(labels('SALES REGISTER'), ['Sales Register'], 'case-insensitive');
  assert.equal(gaMenuFilter(GA_REPORT_GROUPS, ''), GA_REPORT_GROUPS);
  assert.equal(gaMenuFilter(GA_REPORT_GROUPS, '   '), GA_REPORT_GROUPS);
  assert.deepEqual(gaMenuFilter(GA_REPORT_GROUPS, 'register').map(g => g.label), ['Books', 'Registers'], 'empty groups dropped');
  assert.deepEqual(gaMenuFilter(GA_REPORT_GROUPS, 'zzzz'), []);
  const hinted = gaMenuFilter(GA_MENUS.gateway.groups, 'warehouse').flatMap(g => g.items.map(i => i.label));
  assert.ok(hinted.includes('Stock Summary'), 'the hint is searched too');
});

test('menus: MenuDialog is searchable beyond six items and GaMenu has the search field', () => {
  const dlg = read('components/general-accounting/shell/MenuDialog.jsx');
  assert.match(dlg, /searchable/);
  assert.match(dlg, /'lg'/, 'size lg for a big menu');
  const menu = read('components/general-accounting/shell/GaMenu.jsx');
  assert.match(menu, /Press \/ to search/);
  assert.match(menu, /gaMenuFilter/);
});
