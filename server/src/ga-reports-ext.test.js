import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gaAddMonths, gaColumnLabel, gaComparePeriod, gaExtColumns, gaExtDimFilter, gaExtRange, gaExtTree, gaMonthsBetween, gaRatio, gaResolveLine,
  gaCleanOverrides, gaTreeRows, gaWholeMonths, gaSuggestedClass, GA_TEMPLATES,
} from './ga-reports-ext.js';
import { gaRecurringDays, gaTemplateCash, GA_ITAUDIT_CHECKS } from './ga-reports-ext-desk.js';
import { gaCsv, gaExportParams, gaFileHead, GA_EXPORT_REPORTS } from './ga-reports-ext-export.js';
import { GA_SEED_RULES } from './ga-tax-rules-seed.js';
import * as X from '../../client/src/lib/general-accounting/reports-ext.js';

// Reports, overview and exports (S6, design 2026-11-20 §8.6): the pure parts, and the wiring of the slice's own files.
//   cd server && node --test src/ga-reports-ext.test.js

// ── Days and columns ─────────────────────────────────────────────────────────────────────────────────────────────

test('a comparative: the previous whole months before whole months, the same days before anything else, a year back by the calendar', () => {
  assert.deepEqual(gaComparePeriod('2027-02-01', '2027-02-28', 'previous_period'), { from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(gaComparePeriod('2027-01-01', '2027-03-31', 'previous_period'), { from: '2026-10-01', to: '2026-12-31' }, 'a quarter beside the quarter before');
  assert.deepEqual(gaComparePeriod('2026-04-01', '2027-03-31', 'previous_period'), { from: '2025-04-01', to: '2026-03-31' }, 'a year beside the year before');
  assert.deepEqual(gaComparePeriod('2027-02-10', '2027-02-19', 'previous_period'), { from: '2027-01-31', to: '2027-02-09' }, 'ten days beside the ten before');
  assert.deepEqual(gaComparePeriod('2028-02-01', '2028-02-29', 'previous_year'), { from: '2027-02-01', to: '2027-02-28' }, 'a leap February a year back');
  assert.deepEqual(gaComparePeriod('2027-02-01', '2027-02-28', 'previous_year'), { from: '2026-02-01', to: '2026-02-28' });
  assert.equal(gaComparePeriod('2027-02-01', '2027-02-28', 'none'), null);
  assert.equal(gaWholeMonths('2027-01-01', '2027-03-31'), 3);
  assert.equal(gaWholeMonths('2027-01-02', '2027-03-31'), null);
  assert.equal(gaAddMonths('2027-01-31', 1), '2027-02-28');
});

test('month-on-month columns are the calendar months a period covers, clipped to it, and their headings say what they are', () => {
  assert.deepEqual(gaMonthsBetween('2026-12-15', '2027-02-10'), [
    { from: '2026-12-15', to: '2026-12-31' }, { from: '2027-01-01', to: '2027-01-31' }, { from: '2027-02-01', to: '2027-02-10' }]);
  assert.equal(gaColumnLabel({ from: '2027-01-01', to: '2027-01-31' }), 'Jan 2027');
  assert.equal(gaColumnLabel({ from: '2026-04-01', to: '2027-03-31' }), 'FY 2026-27');
  assert.equal(gaColumnLabel({ from: null, to: '2027-03-31' }), 'As at 31 Mar 2027');
  assert.equal(gaColumnLabel({ from: '2027-01-05', to: '2027-01-20' }), '5 Jan 2027 – 20 Jan 2027');
  assert.deepEqual(gaExtColumns({ cols: '2027-01-01:2027-01-31,2027-02-01:2027-02-28' }), [{ from: '2027-01-01', to: '2027-01-31' }, { from: '2027-02-01', to: '2027-02-28' }]);
  assert.deepEqual(gaExtColumns({ cols: '2027-01-31,2027-02-28' }, { asAt: true }), [{ from: null, to: '2027-01-31' }, { from: null, to: '2027-02-28' }]);
  assert.deepEqual(gaExtColumns({ mode: 'monthly', from: '2027-01-01', to: '2027-02-28' }, { asAt: true }), [{ from: null, to: '2027-01-31' }, { from: null, to: '2027-02-28' }]);
  for (const bad of [{}, { cols: '2027-01-01' }, { cols: '2027-02-01:2027-01-01' }, { mode: 'weekly', from: '2027-01-01', to: '2027-01-31' },
    { mode: 'monthly', from: '2026-01-01', to: '2027-03-31' }, { cols: Array.from({ length: 14 }, () => '2027-01-01:2027-01-31').join(',') }]) {
    assert.throws(() => gaExtColumns(bad), e => e.status === 400, JSON.stringify(bad));
  }
  assert.throws(() => gaExtColumns({ cols: '2027-01-01:2027-01-31' }, { asAt: true }), e => e.status === 400, 'a balance sheet column is one day');
});

test('a range is two real days in order, a dimension filter is ids', () => {
  assert.deepEqual(gaExtRange('2027-01-01', '2027-01-31'), { from: '2027-01-01', to: '2027-01-31' });
  assert.throws(() => gaExtRange('2027-02-01', '2027-01-31'), e => e.body.code === 'GA_BAD_INPUT');
  assert.throws(() => gaExtRange(null, '2027-02-30'), e => e.body.code === 'GA_BAD_DATE');
  assert.throws(() => gaExtRange(null, null), e => e.body.field === 'to');
  assert.deepEqual(gaExtDimFilter('4:17'), { 4: 17 });
  assert.equal(gaExtDimFilter(''), null);
  for (const bad of ['4', '4:', 'x:1', '4:17:1', '0:3']) assert.throws(() => gaExtDimFilter(bad), e => e.status === 400, bad);
});

// ── The tree, the rows and the mapping ───────────────────────────────────────────────────────────────────────────

const groups = [
  { id: 1, parent_id: null, name: 'Capital Account', nature: 'liability', affects_gross_profit: false, is_system: true, sort_order: 1 },
  { id: 2, parent_id: null, name: 'Current Assets', nature: 'asset', affects_gross_profit: false, is_system: true, sort_order: 2 },
  { id: 3, parent_id: 2, name: 'Stock-in-Hand', nature: 'asset', affects_gross_profit: false, is_system: true, sort_order: 3 },
  { id: 4, parent_id: 2, name: 'Sundry Debtors', nature: 'asset', affects_gross_profit: false, is_system: true, sort_order: 4 },
  { id: 5, parent_id: null, name: 'Indirect Expenses', nature: 'expense', affects_gross_profit: false, is_system: true, sort_order: 5 },
  { id: 6, parent_id: 4, name: 'Pharma customers (Demo)', nature: 'asset', affects_gross_profit: false, is_system: false, sort_order: 30 },
  { id: 7, parent_id: 8, name: 'Loop A', nature: 'asset', affects_gross_profit: false, is_system: false, sort_order: 40 },
  { id: 8, parent_id: 7, name: 'Loop B', nature: 'asset', affects_gross_profit: false, is_system: false, sort_order: 41 },
];

test('the tree: chains, primary groups, "under", and a loop walked once with its groups kept', () => {
  const tree = gaExtTree(groups);
  assert.deepEqual(tree.chain(6).map(g => g.id), [6, 4, 2]);
  assert.equal(tree.topOf(6).name, 'Current Assets');
  assert.ok(tree.under(6, 'sundry debtors'));
  assert.ok(!tree.under(3, 'Sundry Debtors'));
  assert.deepEqual(tree.tops().map(g => g.id), [1, 2, 5, 7, 8], 'the loop\'s groups are kept as primary groups, last');
  assert.deepEqual(tree.chain(7).map(g => g.id), [7, 8], 'and a chain through it ends');
});

test('tree rows: a group sums everything under it; a ledger or group with nothing in any column is left out', () => {
  const tree = gaExtTree(groups);
  const ledgers = [{ id: 10, name: 'Northwind (Demo)', group_id: 6 }, { id: 11, name: 'Closing Stock (Demo)', group_id: 3 }, { id: 12, name: 'Idle (Demo)', group_id: 4 }];
  const values = { 10: [100, 50], 11: [30, 0], 12: [0, 0] };
  const byGroup = id => ledgers.filter(l => l.group_id === id);
  const out = gaTreeRows({ tree, tops: [tree.byId.get(2)], ledgersOf: byGroup, value: (l, i) => values[l.id][i], ncols: 2 });
  assert.deepEqual(out.totals, [130, 50]);
  assert.deepEqual(out.rows.map(r => [r.key, r.depth, r.values]), [
    ['g2', 0, [130, 50]], ['g3', 1, [30, 0]], ['l11', 2, [30, 0]], ['g4', 1, [100, 50]], ['g6', 2, [100, 50]], ['l10', 3, [100, 50]]]);
});

test('the mapping: an override of the ledger, its report line, the stock change, its group\'s override, the default, the fallback — in that order', () => {
  const tree = gaExtTree([...groups, { id: 9, parent_id: null, name: 'Odd Assets (Demo)', nature: 'asset', affects_gross_profit: false, is_system: false, sort_order: 50 }]);
  const tpl = GA_TEMPLATES.icai_noncorp;
  const debtor = { id: 10, group_id: 6, nature: 'asset', report_line: null };
  assert.deepEqual(gaResolveLine({ ledger: debtor, tree, template: tpl }), { line: 'trade_receivables', source: 'default', group_id: 4 });
  assert.equal(gaResolveLine({ ledger: debtor, tree, template: tpl, overrides: { groups: { 4: 'other_current_assets' }, ledgers: {} } }).source, 'group_override');
  assert.deepEqual(gaResolveLine({ ledger: debtor, tree, template: tpl, overrides: { groups: {}, ledgers: { 10: 'other_current_liabilities' } } }),
    { line: 'other_current_liabilities', source: 'ledger_override' }, 'a debtor with a credit balance can stand with the liabilities');
  assert.equal(gaResolveLine({ ledger: { ...debtor, report_line: 'st_loans_advances' }, tree, template: tpl }).source, 'report_line');
  assert.equal(gaResolveLine({ ledger: debtor, tree, template: tpl, overrides: { groups: {}, ledgers: { 10: 'revenue' } } }).source, 'default', 'a profit-and-loss line is no line for an asset');
  const capital = { id: 13, group_id: 1, nature: 'liability' };
  assert.equal(gaResolveLine({ ledger: capital, tree, template: tpl }).line, 'owners_capital');
  assert.equal(gaResolveLine({ ledger: capital, tree, template: GA_TEMPLATES.schedule3 }).line, 'share_capital');
  assert.equal(gaResolveLine({ ledger: { id: 14, group_id: 5, nature: 'expense' }, tree, template: tpl, isChange: true }).line, 'changes_in_inventories');
  assert.deepEqual(gaResolveLine({ ledger: { id: 15, group_id: 9, nature: 'asset' }, tree, template: tpl }), { line: 'other_current_assets', source: 'fallback', unmapped: true });
  assert.deepEqual(gaCleanOverrides({ groups: { 4: 'trade_receivables', x: 'a', 5: 7 }, ledgers: [] }), { groups: { 4: 'trade_receivables' }, ledgers: {} });
});

test('both templates have the lines the statements and the ratios read, each once', () => {
  for (const tpl of Object.values(GA_TEMPLATES)) {
    for (const key of ['reserves', 'inventories', 'trade_receivables', 'trade_payables', 'cash', 'other_current_assets', 'other_current_liabilities', tpl.capital]) {
      assert.equal(tpl.bs.filter(l => l.key === key).length, 1, `${tpl.key} ${key}`);
    }
    assert.ok(tpl.bs.some(l => l.section === 'Current assets') && tpl.bs.some(l => l.section === 'Current liabilities'));
    assert.deepEqual(tpl.pl.map(l => l.side).filter((s, i, a) => a.indexOf(s) === i), ['income', 'expense', 'tax']);
  }
});

test('the cash-flow classes groups suggest, and ratios that refuse to divide by nil', () => {
  const tree = gaExtTree([{ id: 1, parent_id: null, name: 'Fixed Assets', nature: 'asset', sort_order: 1 }, { id: 2, parent_id: null, name: 'Suspense A/c', nature: 'liability', sort_order: 2 }]);
  assert.deepEqual(gaSuggestedClass(tree, { group_id: 1 }), { class: 'investing', group: 'Fixed Assets' });
  assert.equal(gaSuggestedClass(tree, { group_id: 2 }), null, 'a suspense account is left unclassified');
  assert.equal(gaRatio(946000, 108000), 8.76);
  assert.equal(gaRatio(1, 0), null);
  assert.equal(gaRatio(5000, 100000, { scale: 100 }), 5);
  assert.equal(gaRatio(100, 1000, { scale: 90, places: 0 }), 9);
});

// ── Desk ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('a recurring template runs on its days (31 is the month\'s last), never past its end; only its cash lines move the projection', () => {
  const r = { frequency: 'monthly', day_of_month: 31, next_run_on: '2027-01-31', end_on: '2027-04-15' };
  assert.deepEqual(gaRecurringDays(r, '2027-01-01', '2027-06-30'), ['2027-01-31', '2027-02-28', '2027-03-31']);
  assert.deepEqual(gaRecurringDays({ ...r, frequency: 'quarterly', day_of_month: 5, next_run_on: '2027-01-05', end_on: null }, '2027-01-01', '2027-12-31'),
    ['2027-01-05', '2027-04-05', '2027-07-05', '2027-10-05']);
  assert.deepEqual(gaRecurringDays({ ...r, next_run_on: null }, '2027-01-01', '2027-06-30'), []);
  const cash = new Set([7]);
  assert.equal(gaTemplateCash({ lines: [{ ledger_id: 3, debit_paise: 500000 }, { ledger_id: 7, credit_paise: 500000 }] }, id => cash.has(id)), -500000);
  assert.equal(gaTemplateCash({ lines: [{ ledger_id: 7, debit: 12.5 }, { ledger_id: 3, credit: 12.5 }] }, id => cash.has(id)), 1250);
  assert.equal(gaTemplateCash({}, () => true), 0);
});

test('every tax-audit check reads a rule the Compliance seed proposes, with a limit in its params where it needs one', () => {
  const seeded = new Map(GA_SEED_RULES.map(r => [r.rule_key, r]));
  for (const check of GA_ITAUDIT_CHECKS) {
    assert.ok(seeded.has(check.rule_key), `${check.rule_key} is seeded`);
    if (check.kind !== 'msme') assert.ok(Number.isFinite(seeded.get(check.rule_key).params.limit), `${check.rule_key} has a limit`);
  }
});

// ── Exports ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('CSV: the letterhead on top, money in rupees with two decimals, Dr/Cr beside a balance, a formula never let in', () => {
  const sheets = [{ title: 'Trial balance', columns: [{ key: 'name', label: 'Particulars', kind: 'text' }, { key: 'amt', label: 'Amount', kind: 'money' },
    { key: 'bal', label: 'Closing', kind: 'drcr' }], rows: [{ name: 'Rent, Jan', amt: 1234550, bal: -500 }, { name: '=HYPERLINK("x")', amt: null, bal: 0 }], notes: ['a note'] }];
  const text = gaCsv(sheets, ['Colour Impressions (Demo)', 'GSTIN 03AAKFB5678R1ZQ']);
  assert.ok(text.startsWith('﻿Colour Impressions (Demo)'));
  const lines = text.split('\r\n');
  assert.ok(lines.includes('Particulars,Amount,Closing,Closing Dr/Cr'));
  assert.ok(lines.includes('"Rent, Jan",12345.50,5.00,Cr'));
  assert.ok(lines.includes(`"'=HYPERLINK(""x"")",,0.00,`), 'a cell that would be a formula starts with an apostrophe');
  assert.ok(lines.includes('Note: a note'));
});

test('an export\'s audit row keeps the report\'s own fields only, and the file head names the book and who took it', () => {
  assert.deepEqual(gaExportParams({ from: '2027-01-01', to: '2027-01-31', token: 'secret', nested: { a: 1 }, ledger: 12 }), { from: '2027-01-01', to: '2027-01-31', ledger: '12' });
  const head = gaFileHead({ legal_name: 'Colour Impressions (Demo)', name: 'CI', code: 'CI', address: 'Rajpura', gstin: '03AAKFB5678R1ZQ' }, 'Balance sheet', 'as at 2027-03-31', 'Test MD');
  assert.equal(head[0], 'Colour Impressions (Demo)');
  assert.match(head[1], /GSTIN 03AAKFB5678R1ZQ/);
  assert.match(head[3], /by Test MD/);
  for (const key of ['trial-balance', 'ledger', 'profit-loss', 'balance-sheet', 'cash-flow', 'general-ledger', 'register', 'ratios', 'columnar', 'exceptions', 'cash-projection']) {
    assert.ok(GA_EXPORT_REPORTS[key], `${key} exports`);
  }
});

// ── The client's half ────────────────────────────────────────────────────────────────────────────────────────────

test('the Reports tabs: the route contract\'s keys in four groups, the Foundation\'s five kept, anything else the trial balance', () => {
  const keys = X.GA_REPORT_TABS.map(t => t.key);
  for (const key of ['trial-balance', 'ledger', 'day-book', 'journal-register', 'sales-register', 'purchase-register', 'profit-loss', 'balance-sheet',
    'cash-flow', 'general-ledger', 'ratios', 'columnar', 'exceptions', 'consolidated', 'parallel-run', 'self-approved']) assert.ok(keys.includes(key), key);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(X.GA_REPORT_GROUPS.map(g => g.label), ['Statements', 'Books', 'Analysis', 'Checks']);
  for (const none of ['', null, 'nonsense', 'constructor', '__proto__']) assert.equal(X.gaReportTab(none), 'trial-balance', String(none));
  assert.equal(X.gaReportTab('balance-sheet/extra'), 'balance-sheet');
  assert.ok(!X.gaReportGroups().some(g => g.items.some(t => t.key === 'consolidated')), 'the consolidated tab waits for its screen');
  assert.ok(X.gaReportGroups(k => k === 'consolidated').some(g => g.items.some(t => t.key === 'consolidated')));
});

test('a report opens on the URL\'s period, else the session\'s, from the day the books begin in their first year', () => {
  const period = { from: '2026-04-01', to: '2027-03-31' };
  assert.equal(String(X.gaWithPeriod(new URLSearchParams('ledger=4'), period, '2027-01-01')), 'ledger=4&from=2027-01-01&to=2027-03-31');
  assert.equal(String(X.gaWithPeriod(new URLSearchParams('from=2027-02-01&to=2027-02-28'), period, '2027-01-01')), 'from=2027-02-01&to=2027-02-28');
  assert.equal(String(X.gaWithPeriod(new URLSearchParams(''), { from: '2027-04-01', to: '2028-03-31' }, '2027-01-01')), 'from=2027-04-01&to=2028-03-31');
  const p = new URLSearchParams('');
  X.gaWithPeriod(p, period, '2027-01-01');
  assert.equal(String(p), '', 'what it was given is not changed');
  const quick = Object.fromEntries(X.gaPeriodChoices('2027-02-10').map(c => [c.key, [c.from, c.to]]));
  assert.deepEqual(quick, { month: ['2027-02-01', '2027-02-28'], 'last-month': ['2027-01-01', '2027-01-31'], quarter: ['2027-01-01', '2027-03-31'],
    ytd: ['2026-04-01', '2027-02-10'], year: ['2026-04-01', '2027-03-31'], 'last-year': ['2025-04-01', '2026-03-31'] });
});

test('what a statement shows: condensed keeps the top rows and the figures, a hidden or folded row takes its rows with it', () => {
  const rows = [
    { key: 'g1', depth: 0, kind: 'group' }, { key: 'l1', depth: 1, kind: 'ledger' }, { key: 'g2', depth: 1, kind: 'group' }, { key: 'l2', depth: 2, kind: 'ledger' },
    { key: 'os', depth: 0, kind: 'figure' }, { key: 'g3', depth: 0, kind: 'group' }, { key: 'l3', depth: 1, kind: 'ledger' }];
  const keys = list => list.map(r => r.key);
  assert.deepEqual(keys(X.gaVisibleRows(rows)), ['g1', 'l1', 'g2', 'l2', 'os', 'g3', 'l3']);
  assert.deepEqual(keys(X.gaVisibleRows(rows, { detailed: false })), ['g1', 'os', 'g3']);
  assert.deepEqual(keys(X.gaVisibleRows(rows, { hidden: ['g2'] })), ['g1', 'l1', 'os', 'g3', 'l3']);
  assert.deepEqual(keys(X.gaVisibleRows(rows, { folded: new Set(['g1']) })), ['g1', 'os', 'g3', 'l3']);
  assert.ok(X.gaHasChildren(rows, 0) && !X.gaHasChildren(rows, 1) && !X.gaHasChildren(rows, 6));
  assert.deepEqual(X.gaRestoreLast(X.gaHide(X.gaHide([], 'a'), 'b')), ['a']);
  assert.deepEqual(X.gaHide(['a'], 'a'), ['a']);
  assert.equal(X.gaFigure(null), '');
  assert.equal(X.gaFigure(-12345, { drcr: true }), '₹123.45 Cr');
});

test('columns: Alt+C adds the period before the first, Alt+N repeats month by month, a balance sheet adds the month-end before', () => {
  assert.deepEqual(X.gaNextColumn([{ from: '2027-02-01', to: '2027-02-28' }]), { from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(X.gaNextColumn([{ from: '2027-01-01', to: '2027-03-31' }]), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(X.gaNextColumn([{ from: '2027-02-10', to: '2027-02-19' }]), { from: '2027-01-31', to: '2027-02-09' });
  assert.deepEqual(X.gaNextColumn([{ from: null, to: '2027-02-28' }], true), { from: null, to: '2027-01-31' });
  assert.equal(X.gaNextColumn([]), null);
  assert.equal(X.gaColsParam([{ from: '2027-01-01', to: '2027-01-31' }, { from: '2027-02-01', to: '2027-02-28' }]), '2027-01-01:2027-01-31,2027-02-01:2027-02-28');
  assert.equal(X.gaColsParam([{ from: null, to: '2027-01-31' }], true), '2027-01-31');
  assert.equal(X.gaMonthColumns('2026-04-01', '2028-03-31').length, X.GA_COLUMNAR_MAX, 'never more columns than a report takes');
});

test('the Overview\'s tiles: the login\'s order, unknown ones dropped, moved, added and removed; each face from the answer, never made up', () => {
  assert.deepEqual(X.gaTileLayout(null), X.GA_TILE_KEYS);
  assert.deepEqual(X.gaTileLayout(['cash_bank', 'nonsense', 'cash_bank', 'approvals']), ['cash_bank', 'approvals']);
  assert.deepEqual(X.gaTileMove(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b']);
  assert.deepEqual(X.gaTileMove(['a', 'b'], 'a', -1), ['a', 'b'], 'the first goes no higher');
  assert.deepEqual(X.gaTileAdd(['cash_bank'], 'gst'), ['cash_bank', 'gst']);
  assert.deepEqual(X.gaTileAdd(['cash_bank'], 'nonsense'), ['cash_bank']);
  assert.deepEqual(X.gaTileRemove(['cash_bank', 'gst'], 'gst'), ['cash_bank']);
  const tiles = {
    approvals: { available: true, count: 2 },
    cash_bank: { available: true, total_paise: 64800000, accounts: [{}, {}] },
    receivables: { available: false, reason: 'outside your access' },
    profit_ytd: { from: '2026-04-01', net_paise: 5000000, carried_in_paise: 24000000, with_carried_paise: 29000000 },
  };
  assert.deepEqual(X.gaTileFace('approvals', tiles), { value: '2', sub: 'waiting for you', tone: 'warn', count: 2 });
  assert.equal(X.gaTileFace('cash_bank', tiles).value, '₹6,48,000.00');
  assert.deepEqual([X.gaTileFace('receivables', tiles).value, X.gaTileFace('receivables', tiles).available], ['—', false]);
  assert.equal(X.gaTileFace('profit_ytd', tiles).value, '₹2,90,000.00');
  assert.equal(X.gaTileFace('gst', tiles).available, false, 'a tile with no answer says so');
  const text = X.gaOverviewShareText('Colour Impressions', { on: '2027-01-31', tiles }, ['approvals', 'cash_bank', 'receivables']);
  assert.match(text, /Overview as on 2027-01-31/);
  assert.match(text, /Cash and bank: ₹6,48,000\.00/);
  assert.doesNotMatch(text, /Receivables/, 'a tile outside the access is not shared');
  assert.match(X.gaWhatsAppLink('a b'), /^https:\/\/wa\.me\/\?text=a%20b$/);
  assert.match(X.gaMailLink('s', 'b'), /^mailto:\?subject=s&body=b$/);
});

test('related reports: each report names reports and workspaces that exist', () => {
  const keys = new Set(X.GA_REPORT_TABS.map(t => t.key));
  for (const [tab, list] of Object.entries(X.GA_RELATED)) {
    assert.ok(keys.has(tab), tab);
    for (const item of X.gaRelatedOf(tab)) assert.ok(item.tab ? keys.has(item.tab) : /^[a-z-]+(\?.*)?$/.test(item.to), `${tab} → ${JSON.stringify(item)}`);
    assert.ok(list.length > 0);
  }
});

// ── Wiring of the slice's own files ──────────────────────────────────────────────────────────────────────────────

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('every route of the slice: at column 0, gaRequire before any transaction, ending catch (e) { next(gaMapDbError(e)); }, and none mints', () => {
  const text = read('./routes/ga-reports-ext.js');
  const blocks = text.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(b => b.startsWith('r.'));
  assert.ok(blocks.length >= 25, `non-vacuous: ${blocks.length} routes`);
  for (const block of blocks) {
    const route = block.split('\n')[0];
    assert.match(route, /^r\.(get|post|put|delete)\('\/general-accounting\//, route);
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, route);
    assert.doesNotMatch(block, /next\(e\)/, route);
    const require = block.indexOf('gaRequire(');
    assert.ok(require > 0, `${route} asks gaRequire`);
    const opened = block.indexOf('tx(');
    if (opened > 0) assert.ok(require < opened, `${route} asks gaRequire before its transaction`);
  }
  const all = [read('./ga-reports-ext.js'), read('./ga-reports-ext-desk.js'), read('./ga-reports-ext-store.js'), read('./ga-reports-ext-export.js'), text].map(code).join('\n');
  for (const minter of ['gaSubmitVoucher', 'gaApproveVoucher', 'gaPostLocked', 'gaReverseVoucher', 'gaReverseReplace', 'nextNumber']) {
    assert.doesNotMatch(all, new RegExp(`\\b${minter}\\(`), `the slice never calls ${minter}: it mints nothing`);
  }
});

test('the reads write nothing: the statements, the desk and the export builders use the pool, and only the store and the audit write', () => {
  for (const file of ['./ga-reports-ext.js', './ga-reports-ext-desk.js']) {
    const text = code(read(file));
    assert.doesNotMatch(text, /\b(INSERT|UPDATE|DELETE)\b\s/i, `${file} writes nothing`);
    assert.doesNotMatch(text, /\btx\(/, `${file} opens no transaction`);
  }
  const exp = code(read('./ga-reports-ext-export.js'));
  assert.doesNotMatch(exp, /\b(UPDATE|DELETE)\b\s/i);
  assert.equal((exp.match(/gaAudit\(/g) || []).length, 2, 'the one audit helper and the book export\'s own, inside its snapshot');
});

test('the migration: idempotent, RLS on, both API roles revoked, the guarded realtime ping, money and dates as the core keeps them', () => {
  const sql = read('../../supabase/migrations/20261120136000_ga_reports.sql');
  assert.match(sql, /^-- GENERAL ACCOUNTING — /);
  assert.match(sql, /NOT applied to any remote database/);
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (ga_[a-z_]+)/g)].map(m => m[1]);
  assert.deepEqual(tables, ['ga_saved_views', 'ga_report_mappings', 'ga_closing_stock']);
  for (const t of tables) {
    assert.match(sql, new RegExp(`alter table ${t} enable row level security;`), t);
    assert.ok((sql.match(new RegExp(`\\b${t}\\b`, 'g')) || []).length >= 4, `${t} is revoked and pinged`);
  }
  assert.match(sql, /revoke all on table ga_saved_views, ga_report_mappings, ga_closing_stock from anon;/);
  assert.match(sql, /revoke all on table ga_saved_views, ga_report_mappings, ga_closing_stock from authenticated;/);
  assert.match(sql, /to_regprocedure\('public\.ci_erp_realtime_ping\(\)'\) is null/);
  assert.doesNotMatch(sql, /\bDROP (TABLE|TRIGGER)\b/i);
  assert.doesNotMatch(sql, /CREATE TABLE ga_/, 'every CREATE is IF NOT EXISTS');
  const ddl = sql.replace(/--[^\n]*/g, '');
  for (const m of ddl.matchAll(/(\w+) NUMERIC\(18,2\)[^,\n]*/g)) assert.match(m[0], /'NaN'::numeric/, `${m[1]} is never NaN`);
  assert.match(sql, /as_on TEXT NOT NULL CHECK \(as_on ~ '\^\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}\$'\)/);
  assert.match(sql, /FOREIGN KEY \(stock_ledger_id, book_id\) REFERENCES ga_ledgers \(id, book_id\)/);
});

const clientDir = new URL('../../client/src/', import.meta.url);
const clientFiles = [
  'lib/general-accounting/reports-ext.js', 'pages/general-accounting/Reports.jsx', 'pages/general-accounting/Overview.jsx', 'pages/general-accounting/DataExport.jsx',
  ...readdirSync(new URL('components/general-accounting/reports/', clientDir)).map(f => `components/general-accounting/reports/${f}`),
];

test('the slice\'s client code keeps the browser baseline and the module\'s rules: no Object.hasOwn, no .at(), no storage of its own, no party group names, no exporter up front', () => {
  assert.ok(clientFiles.length >= 18, `non-vacuous: ${clientFiles.length} files`);
  for (const f of clientFiles) {
    const text = code(readFileSync(new URL(f, clientDir), 'utf8'));
    assert.doesNotMatch(text, /\bObject\.hasOwn\s*\(/, f);
    assert.doesNotMatch(text, /\.at\s*\(/, f);
    assert.doesNotMatch(text, /\b(localStorage|sessionStorage)\b/, f);
    assert.doesNotMatch(text, /sundry\s+(debtors|creditors)/i, f);
    assert.doesNotMatch(text, /from\s+['"][^'"]*(exporter|exceljs)[^'"]*['"]/i, `${f} loads no exporter up front`);
    assert.doesNotMatch(text, /toISOString\(\)\.slice\(0,\s*10\)/, `${f} makes no day from the clock`);
  }
});

test('the report keys of the shell\'s table are bound where the slice has the feature', () => {
  const frame = code(readFileSync(new URL('components/general-accounting/reports/ReportFrame.jsx', clientDir), 'utf8'));
  for (const key of ['F2', 'Alt+F1', 'Alt+F5', 'Ctrl+R', 'Ctrl+U', 'Alt+U', 'Ctrl+E', 'Ctrl+P', 'Ctrl+O']) assert.ok(frame.includes(`key: '${key}'`), key);
  const columnar = code(readFileSync(new URL('components/general-accounting/reports/Columnar.jsx', clientDir), 'utf8'));
  for (const key of ['Alt+C', 'Alt+D', 'Alt+N']) assert.ok(columnar.includes(`key: '${key}'`), key);
  const pl = code(readFileSync(new URL('components/general-accounting/reports/ProfitLoss.jsx', clientDir), 'utf8'));
  for (const key of ['Ctrl+H', 'Ctrl+F']) assert.ok(pl.includes(`key: '${key}'`), key);
  const table = code(readFileSync(new URL('components/general-accounting/reports/StatementTable.jsx', clientDir), 'utf8'));
  for (const key of ["'ArrowDown'", "'ArrowUp'", "'Enter'", "' '"]) assert.ok(table.includes(key), key);
  const overview = code(readFileSync(new URL('pages/general-accounting/Overview.jsx', clientDir), 'utf8'));
  for (const key of ['Alt+A', 'Alt+D', 'Ctrl+Up', 'Ctrl+Down', 'F2', 'Ctrl+P']) assert.ok(overview.includes(`key: '${key}'`), key);
  assert.match(code(readFileSync(new URL('pages/general-accounting/DataExport.jsx', clientDir), 'utf8')), /key: 'F6'/);
  const page = code(readFileSync(new URL('pages/general-accounting/Reports.jsx', clientDir), 'utf8'));
  assert.match(page, /key: 'Esc', label: 'Back up the drill path'/);
});

// ── The local backup script ──────────────────────────────────────────────────────────────────────────────────────

test('scripts/ga-export.mjs refuses a database that is not on this machine, before it connects, whatever part of the URL names it', () => {
  const script = fileURLToPath(new URL('../../scripts/ga-export.mjs', import.meta.url));
  for (const url of ['postgresql://u:secret@db.example.com:5432/x', 'postgresql://u:secret@localhost:5432/x?host=db.example.com']) {
    const run = spawnSync(process.execPath, [script, '--out', '/nonexistent-ga-backup-dir'], { env: { ...process.env, DATABASE_URL: url, PGHOST: '' }, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 2, `${url}: ${run.stderr}`);
    assert.match(run.stderr, /refused\. This database is not on this machine/);
    assert.match(run.stderr, /host: db\.example\.com/);
    assert.doesNotMatch(run.stderr + run.stdout, /secret/, 'the password is never printed');
  }
  const text = readFileSync(script, 'utf8');
  assert.match(text, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/, 'one read-only snapshot');
  assert.match(text, /await client\.query\('ROLLBACK'\)/);
  assert.doesNotMatch(code(text), /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/, 'it writes nothing');
});
