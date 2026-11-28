// The Gateway (design 2026-11-20-ga-gateway-cards-charts; its block first and in columns, design 2026-11-21 §A): the months a chart
// shows, the client's chart arithmetic (lib/general-accounting/gatewayCharts.js) and the arrows of its columns (lib/general-accounting/
// gateway.js), both imported by relative path like the module's other pure client helpers; its items' letters (shell/model.js); and
// the order the page draws its parts in. PURE: no database.
//   cd server && node --test src/ga-gateway.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaGatewayMonths } from './ga-gateway.js';
import { gaChartScale, gaCompactINR } from '../../client/src/lib/general-accounting/gatewayCharts.js';
import { gaColumnNeighbour } from '../../client/src/lib/general-accounting/gateway.js';
import { GA_MENUS, gaLetterAt, gaMenuItems } from '../../client/src/components/general-accounting/shell/model.js';
import * as MODEL from '../../client/src/components/general-accounting/shell/model.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('the months of the charts: the period\'s months up to the day, the last cut at the day, at most the last twelve', () => {
  const fy = gaGatewayMonths('2026-04-01', '2026-11-20');
  assert.deepEqual(fy.map(m => m.key), ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
  assert.deepEqual(fy[0], { key: '2026-04', label: 'Apr', from: '2026-04-01', to: '2026-04-30' });
  assert.deepEqual(fy[7], { key: '2026-11', label: 'Nov', from: '2026-11-01', to: '2026-11-20' });
  assert.equal(gaGatewayMonths('2024-02-10', '2024-02-29')[0].from, '2024-02-10', 'a period that starts mid-month starts there');
  assert.equal(gaGatewayMonths('2024-02-01', '2024-03-05')[0].to, '2024-02-29', 'a leap February ends on the 29th');
  const long = gaGatewayMonths('2025-04-01', '2026-11-20');
  assert.equal(long.length, 12, 'a period longer than a year shows its last twelve months');
  assert.equal(long[0].key, '2025-12');
  assert.equal(long[0].from, '2025-12-01');
  assert.throws(() => gaGatewayMonths('2026-11-21', '2026-11-20'), e => e.body?.code === 'GA_BAD_INPUT' && e.status === 400, 'a period that starts after the day');
  assert.throws(() => gaGatewayMonths('2026-04-01', '2026-13-01'), e => e.body?.code === 'GA_BAD_DATE' && e.status === 400, 'a day that is not (the module\'s own code)');
});

test('rupees on a chart: whole rupees, then K, lakh and crore, a true minus sign, trailing zeros dropped', () => {
  assert.equal(gaCompactINR(0), '₹0');
  assert.equal(gaCompactINR(99900), '₹999');
  assert.equal(gaCompactINR(4410000), '₹44.1K');
  assert.equal(gaCompactINR(100000), '₹1K');
  assert.equal(gaCompactINR(11356500), '₹1.14L');
  assert.equal(gaCompactINR(20000000), '₹2L');
  assert.equal(gaCompactINR(31941000), '₹3.19L');
  assert.equal(gaCompactINR(-56276917), '\u2212₹5.63L');
  assert.equal(gaCompactINR(1234567890), '₹1.23Cr');
  assert.equal(gaCompactINR(-650000), '\u2212₹6.5K');
});

test('a chart\'s scale: zero always inside, nice steps, at most four intervals, and a range of nothing still has a height', () => {
  assert.deepEqual(gaChartScale(0, 20000000), { lo: 0, hi: 20000000, ticks: [0, 5000000, 10000000, 15000000, 20000000] });
  assert.deepEqual(gaChartScale(0, 79044755), { lo: 0, hi: 80000000, ticks: [0, 20000000, 40000000, 60000000, 80000000] });
  assert.deepEqual(gaChartScale(-24182967, 9955050), { lo: -30000000, hi: 10000000, ticks: [-30000000, -20000000, -10000000, 0, 10000000] });
  assert.deepEqual(gaChartScale(0, 0), { lo: 0, hi: 1, ticks: [0] }, 'nothing posted: a flat baseline, never a division by zero');
  const losses = gaChartScale(-5000000, -1000000);
  assert.equal(losses.hi, 0, 'all losses: the zero line is the top');
  assert.ok(losses.lo <= -5000000 && losses.ticks.includes(0) && losses.ticks.length <= 5, JSON.stringify(losses));
  const gains = gaChartScale(300, 99999);
  assert.equal(gains.lo, 0, 'all gains: the zero line is the bottom');
  assert.ok(gains.hi >= 99999 && gains.ticks.length <= 5, JSON.stringify(gains));
});

test('gaColumnNeighbour walks Tally\'s list up/down and jumps columns left/right, clamped', () => {
  // Masters 0-2 · Transactions 3-4 · Utilities 5-8 · Reports 9-15, four columns; General Accounting 16-22, a row of tiles under them.
  const sizes = [3, 2, 4, 7, 7];
  const go = (index, dir) => gaColumnNeighbour(sizes, index, dir, { rowFrom: 4 });
  // Left and Right in the columns: the same row of the next column, clamped to its last item; the first and the last column stay.
  assert.equal(go(1, 'right'), 4);
  assert.equal(go(2, 'right'), 4, "Masters' third: Transactions has two, so its last");
  assert.equal(go(0, 'left'), 0, 'nothing left of the first column');
  assert.equal(go(3, 'left'), 0);
  assert.equal(go(4, 'right'), 6);
  assert.equal(go(8, 'right'), 12);
  assert.equal(go(7, 'left'), 4, "clamped to Transactions' last");
  assert.equal(go(15, 'left'), 8, "Reports' seventh: Utilities has four, so its last");
  assert.equal(go(9, 'right'), 9, 'nothing right of the last column: the tiles are not a column');
  assert.equal(go(15, 'right'), 15);
  // Left and Right in the row of tiles: the tile before and after, clamped at the row's ends.
  assert.equal(go(17, 'left'), 16);
  assert.equal(go(16, 'left'), 16);
  assert.equal(go(18, 'right'), 19);
  assert.equal(go(22, 'right'), 22);
  // Up and Down: Tally's single list, column after column, clamped at the very ends.
  assert.equal(go(2, 'down'), 3, 'the foot of Masters goes on to the head of Transactions');
  assert.equal(go(3, 'up'), 2);
  assert.equal(go(15, 'down'), 16, 'from the foot of Reports into the tiles');
  assert.equal(go(16, 'up'), 15);
  assert.equal(go(18, 'down'), 19);
  assert.equal(go(22, 'down'), 22);
  assert.equal(go(0, 'up'), 0);
  // Without rowFrom every group is a column; an empty Gateway is index 0; a light past the end is clamped first.
  assert.equal(gaColumnNeighbour(sizes, 16, 'left'), 9, 'as a column, the last group jumps to Reports');
  assert.equal(gaColumnNeighbour(sizes, 16, 'right'), 16);
  assert.equal(gaColumnNeighbour([], 0, 'down'), 0);
  assert.equal(go(40, 'up'), 21);
  // A column with nothing drawn in it is stepped over.
  assert.equal(gaColumnNeighbour([2, 0, 3], 1, 'right', { rowFrom: 3 }), 3);
});

test('the Gateway has Ledger on L opening the ledger list, and Budgets & planning on U', () => {
  const reports = GA_MENUS.gateway.groups.find(g => g.label === 'Reports').items.map(i => i.label);
  assert.deepEqual(reports, ['Balance Sheet', 'Profit & Loss', 'Ledger', 'Stock Summary', 'Ratio Analysis', 'Display More Reports', 'Dashboard']);
  const items = gaMenuItems('gateway');
  const ledger = items.find(i => i.label === 'Ledger');
  assert.deepEqual([ledger.letter, ledger.run, ledger.icon, ledger.blurb], ['L', 'ledgerList', 'ledger', 'Every ledger, with its balance']);
  const planning = items.find(i => i.to === 'planning');
  assert.deepEqual([planning.letter, planning.label, planning.icon], ['U', 'Budgets & planning', 'target']);
  // GaMenu draws the Ledger's icon, and the shell opens the list in a dialog, a ledger opening its statement for the session's period.
  assert.match(noComments(client('components/general-accounting/shell/GaMenu.jsx')), /\bledger: BookText\b/);
  const shell = noComments(client('components/general-accounting/shell/ShellKeys.jsx'));
  assert.match(shell, /\n    ledgerList: \(\) => setLedgerList\(true\),/);
  assert.match(shell, /<LedgerList mode="dialog"/);
  assert.match(shell, /gaLedgerPath\(ledger\.id, period\.from, period\.to\)/);
});

test('a department-limited login has no Ledger on the Gateway: the list of ledgers is the whole book\'s, which the server refuses it (final review)', () => {
  const can = () => true;
  const ledger = gaMenuItems('gateway').find(i => i.run === 'ledgerList');
  assert.equal(MODEL.gaItemOpen(ledger, { can, scoped: true }), false, 'hidden for a book this login sees only some departments of');
  assert.equal(MODEL.gaItemOpen(ledger, { can, scoped: false }), true);
  assert.equal(MODEL.gaItemOpen(ledger, { can }), true, 'a login is not limited unless the book says so');
  assert.equal(typeof MODEL.gaMenuOpenGroups, 'function', 'the groups a menu draws, for the login');
  const reportsOf = scoped => MODEL.gaMenuOpenGroups(GA_MENUS.gateway.groups, { can, canExport: true, scoped }).find(g => g.label === 'Reports').items.map(i => i.label);
  assert.ok(reportsOf(false).includes('Ledger'), 'a login of the whole book keeps it');
  assert.deepEqual(reportsOf(true), ['Balance Sheet', 'Profit & Loss', 'Stock Summary', 'Ratio Analysis', 'Display More Reports', 'Dashboard']);
  const shown = scoped => MODEL.gaMenuOpenGroups(GA_MENUS.gateway.groups, { can, scoped }).flatMap(g => g.items);
  assert.deepEqual(shown(false).filter(i => !shown(true).includes(i)).map(i => i.label), ['Ledger'], 'this hides the Ledger alone');
  // the groups and the item's own rights still apply as before: an export on a grant that may not export, a cap the login lacks
  assert.equal(MODEL.gaMenuOpenGroups(GA_MENUS.gateway.groups, { can: cap => cap !== 'approve', scoped: false }).flatMap(g => g.items).some(i => i.label === 'Approval queue'), false);
  // GaMenu draws what gaMenuOpenGroups gives, and the Gateway says whether its book is limited
  assert.match(noComments(client('components/general-accounting/shell/GaMenu.jsx')), /gaMenuOpenGroups\(menu\.groups, \{ can, canExport, scoped \}\)/);
  assert.match(noComments(client('pages/general-accounting/Gateway.jsx')), /<GaMenu menu=\{GA_MENUS\.gateway\}[^>]*\bscoped=\{Boolean\(book\.scoped\)\}/);
});

test('every Gateway letter is unique and lit in its label', () => {
  const items = gaMenuItems('gateway');
  // own invoicing (plan 2026-11-23 Task 20): Transactions gains Sales orders (jobs to bill), on J
  assert.equal(items.length, 24, 'non-vacuous: 3 masters, 3 transactions, 4 utilities, 7 reports and 7 of General Accounting');
  const letters = items.map(i => i.letter);
  assert.equal(new Set(letters).size, letters.length, letters.join(''));
  for (const it of items) {
    assert.match(it.letter, /^[A-Z]$/, it.label);
    assert.notEqual(it.letter, 'G', `${it.label}: G starts the ERP's own chords`);
    assert.ok(gaLetterAt(it.label, it.letter) >= 0, `"${it.label}" holds its letter ${it.letter}`);
  }
});

test('the Gateway page draws the panel before the charts', () => {
  const src = noComments(client('pages/general-accounting/Gateway.jsx'));
  const at = tag => src.search(new RegExp(`<${tag}[\\s>]`));
  const order = ['AttentionStrip', 'GaMenu', 'GatewayCharts', 'KeyBar'].map(at);
  assert.ok(order.every(i => i >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the attention chips and the menu in the panel, then the charts, then the key bar');
  assert.match(src, /<GaMenu[^>]*layout="gateway"/);
});

test('the Gateway\'s title reads whole: its chips wrap beneath it before it is cut (review, 2026-11-21)', () => {
  const src = noComments(client('pages/general-accounting/Gateway.jsx'));
  const title = src.match(/<h1 className="([^"]*)">Gateway of \{book\.name\}<\/h1>/);
  assert.ok(title, 'the title is "Gateway of <book>"');
  assert.doesNotMatch(title[1], /\btruncate\b/, 'never cut short with an ellipsis');
  const block = src.match(/<div className="([^"]*)">\s*<span aria-hidden className="grid h-11 w-11/);
  assert.ok(block, "the title's block: the icon, the title and the last-entry line");
  assert.match(block[1], /\bflex-auto\b/, 'as wide as its words, so the chips go beneath it when the line runs out');
  assert.doesNotMatch(block[1], /\bflex-1\b/, 'a block that starts from nothing shrinks to make room for the chips, and cuts the title');
});

test('the months are read one after another: production\'s pool has one client and a ten-second wait for it (review, 2026-11-21)', () => {
  const src = readFileSync(new URL('./ga-gateway.js', import.meta.url), 'utf8').replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(src, /Promise\.all\(/, 'no month queues in the pool behind the others');
  assert.match(src, /for \(const m of months\) figs\.push\(await gaExtFigures\(/);
});
