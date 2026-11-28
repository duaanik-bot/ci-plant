import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GA_FEATURES, GA_GST_NUMBER_MAX, GA_GST_NUMBER_RULE, GA_SERIES_TYPES, GA_YEAREND_SOURCE, gaAdjustmentCheck, gaAdjustmentInView,
  gaFeatureChanges, gaFeaturesOf, gaFySwap, gaFyForms, gaNamesYear, gaSeriesCheck, gaSeriesClash, gaSeriesCounter, gaSeriesNumber,
  gaYearendKey, gaYearendKeyOf,
} from '../../client/src/lib/general-accounting/core.js';
import { gaCheckGstNumber } from './ga-numbering.js';
import { gaClosingJournals, gaClosingLinesOf } from './ga-yearend.js';
import { gaConsolidationModel, gaConsolidationStatements } from './ga-consolidation.js';
import { gaPrefix } from './ga-rules.js';

// The Core slice (S8, master design rows B4, B23, C1) without a database: the series rules and the clash test, the feature switches,
// the year-end's closing lines, the consolidated statements, and the source pins that keep the posting's lock order and the routes'
// shape. The real-database half is ga-pg-core.test.js.

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const bodyOf = (src, head) => {
  const at = src.indexOf(head);
  assert.ok(at >= 0, `cannot find ${head}`);
  const end = src.indexOf('\n}\n', at);
  return src.slice(at, end);
};

// ── Feature switches ─────────────────────────────────────────────────────────────────────────────────────────────────

test('the features: the eleven of the brief, every one on but multi-currency, which is locked off (W2)', () => {
  assert.deepEqual(GA_FEATURES.map(f => f.key), ['gst', 'tds', 'tcs', 'bill_wise', 'dimensions', 'budgets', 'cheques', 'assets',
    'documents_inbox', 'integrations', 'multi_currency']);
  const defaults = gaFeaturesOf({});
  assert.equal(Object.values(defaults).filter(Boolean).length, 10);
  assert.equal(defaults.multi_currency, false);
  assert.equal(GA_FEATURES.find(f => f.key === 'multi_currency').locked, true);
  assert.ok(Object.isFrozen(GA_FEATURES) && GA_FEATURES.every(f => Object.isFrozen(f)));
});

test('gaFeaturesOf lays what was set over the defaults; a locked feature, junk and a non-object are ignored', () => {
  assert.equal(gaFeaturesOf({ tcs: false }).tcs, false);
  assert.equal(gaFeaturesOf({ tcs: false }).gst, true);
  assert.equal(gaFeaturesOf({ multi_currency: true }).multi_currency, false, 'a feature of a later build stays off');
  assert.equal(gaFeaturesOf({ gst: 'no' }).gst, true, 'only a real boolean counts');
  for (const junk of [null, undefined, [], 'x', 4]) assert.deepEqual(gaFeaturesOf(junk), gaFeaturesOf({}));
  assert.deepEqual(gaFeatureChanges(gaFeaturesOf({}), gaFeaturesOf({ budgets: false, tds: false })).map(c => [c.key, c.from, c.to]),
    [['tds', true, false], ['budgets', true, false]]);
});

// ── Numbering series ─────────────────────────────────────────────────────────────────────────────────────────────────

test('the GST rule is cited from the official CBIC text, verified, and the limit is 16', () => {
  assert.equal(GA_GST_NUMBER_MAX, 16);
  assert.equal(GA_GST_NUMBER_RULE.source_kind, 'official');
  assert.equal(GA_GST_NUMBER_RULE.confidence, 'verified');
  assert.ok(GA_GST_NUMBER_RULE.sources.every(u => u.startsWith('https://taxinformation.cbic.gov.in/')));
  assert.match(GA_GST_NUMBER_RULE.title, /rule 46\(b\).*rule 53\(1A\)\(c\)/);
  assert.ok(GA_GST_NUMBER_RULE.quote.split(/\s+/).length < 15, 'a short quote, the rest said in our own words');
});

test('the default series is today\'s format, so nothing changes until a series is set', () => {
  assert.equal(gaPrefix('CI', 'sales', '2627'), 'CI-SV-2627-');
  assert.equal(`${gaPrefix('CI', 'sales', '2627')}0001`.length, 15, 'within the GST 16');
  assert.equal(gaSeriesNumber({ prefix: 'DCC/26-27/', width: 4 }, 1), 'DCC/26-27/0001');
  assert.equal(gaSeriesNumber({ prefix: 'DCC/26-27/', width: 4 }, 12345), 'DCC/26-27/12345', 'the width only pads');
  assert.equal(gaSeriesNumber({ prefix: 'INV-', suffix: '/A', width: 3 }, 7), 'INV-007/A');
  assert.deepEqual(GA_SERIES_TYPES.slice().sort(), ['contra', 'credit_note', 'debit_note', 'journal', 'payment', 'purchase', 'receipt', 'sales']);
});

test('gaSeriesCheck: a GST document is refused past 16 characters or with a character the rule does not take', () => {
  const ok = gaSeriesCheck({ prefix: 'DCC/26-27/', width: 4 }, { type: 'sales', year: '2026-27' });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.series, { prefix: 'DCC/26-27/', suffix: '', width: 4, start_no: 1, restart: 'yearly' });
  assert.ok(ok.warnings.some(w => w.kind === 'room' && /9,99,999/.test(w.message)), JSON.stringify(ok.warnings));
  const long = gaSeriesCheck({ prefix: 'COLOURIMPRESS/2026/', width: 4 }, { type: 'sales' });
  assert.equal(long.problems[0].field, 'prefix');
  assert.match(long.problems[0].message, /23 characters\. A GST document number is 16 at most \(CGST Rules, rule 46\(b\)\)/);
  assert.match(gaSeriesCheck({ prefix: 'CN 26', width: 4 }, { type: 'credit_note' }).problems[0].message, /53\(1A\)\(c\)/);
  assert.equal(gaSeriesCheck({ prefix: 'DN_26/', width: 4 }, { type: 'debit_note' }).problems.length, 1, 'no underscore on a GST document');
  assert.deepEqual(gaSeriesCheck({ prefix: 'JV_26.', width: 4 }, { type: 'journal' }).problems, [], 'a journal takes _ and .');
  assert.equal(gaSeriesCheck({ prefix: 'JV 26', width: 4 }, { type: 'journal' }).problems.length, 1, 'never a space');
  assert.equal(gaSeriesCheck({ prefix: 'A'.repeat(21) }, { type: 'journal' }).problems[0].field, 'prefix');
  // the start number counts towards the length
  assert.equal(gaSeriesCheck({ prefix: 'DCC/26-27/', width: 4, start_no: 1234567 }, { type: 'sales' }).problems.length, 1);
});

test('gaSeriesCheck: the counter, the first number and the restart are checked; a bare counter is refused', () => {
  const field = input => gaSeriesCheck(input, { type: 'journal' }).problems.map(p => p.field);
  assert.deepEqual(field({ prefix: '', suffix: '' }), ['prefix']);
  assert.deepEqual(field({ prefix: 'J/', width: 0 }), ['width']);
  assert.deepEqual(field({ prefix: 'J/', width: 10 }), ['width']);
  assert.deepEqual(field({ prefix: 'J/', width: 2.5 }), ['width']);
  assert.deepEqual(field({ prefix: 'J/', start_no: 0 }), ['start_no']);
  assert.deepEqual(field({ prefix: 'J/', start_no: 1e9 }), ['start_no']);
  assert.deepEqual(field({ prefix: 'J/', restart: 'monthly' }), ['restart']);
  assert.equal(field({ prefix: 7 })[0], 'prefix', 'text only');
  assert.deepEqual(gaSeriesCheck({ prefix: '  J/  ' }, { type: 'journal' }).series.prefix, 'J/', 'trimmed');
});

test('gaSeriesCheck warns (never refuses) a yearly series that names no year, and a GST number that may not suit the e-invoice portal', () => {
  const noYear = gaSeriesCheck({ prefix: 'INV/', width: 4 }, { type: 'sales', year: '2026-27' });
  assert.deepEqual(noYear.problems, []);
  assert.ok(noYear.warnings.some(w => w.kind === 'no_year'));
  assert.ok(!gaSeriesCheck({ prefix: 'INV/', width: 4, restart: 'never' }, { type: 'sales', year: '2026-27' }).warnings.some(w => w.kind === 'no_year'));
  assert.ok(!gaSeriesCheck({ prefix: 'INV/2627/' }, { type: 'sales', year: '2026-27' }).warnings.some(w => w.kind === 'no_year'));
  assert.ok(gaSeriesCheck({ prefix: '/INV' }, { type: 'sales' }).warnings.some(w => w.kind === 'einvoice'));
  assert.ok(gaSeriesCheck({ suffix: '/S' }, { type: 'sales' }).warnings.some(w => w.kind === 'einvoice'), 'a leading zero of the counter');
});

test('the financial year in its forms, found and moved on to the next', () => {
  assert.deepEqual(gaFyForms('2026-27'), ['2026-2027', '2026-27', '2026/27', '26-27', '26/27', '2627', '2026']);
  assert.deepEqual(gaFyForms('nonsense'), []);
  assert.equal(gaNamesYear('DCC/26-27/', '2026-27'), true);
  assert.equal(gaNamesYear('DCC/', '2026-27'), false);
  assert.deepEqual(gaFySwap('DCC/26-27/', '2026-27', '2027-28'), { text: 'DCC/27-28/', changed: true });
  assert.deepEqual(gaFySwap('INV/2026-27/', '2026-27', '2027-28'), { text: 'INV/2027-28/', changed: true }, 'the longest form, once');
  assert.deepEqual(gaFySwap('S2627-', '2026-27', '2027-28'), { text: 'S2728-', changed: true });
  assert.deepEqual(gaFySwap('FY2026/', '2026-27', '2027-28'), { text: 'FY2027/', changed: true });
  assert.deepEqual(gaFySwap('DCC/', '2026-27', '2027-28'), { text: 'DCC/', changed: false });
  assert.deepEqual(gaFySwap('A/99-00/', '2099-00', '2100-01'), { text: 'A/00-01/', changed: true });
});

test('gaSeriesClash: two series clash when one number could be both, capitals aside; never when the text keeps them apart', () => {
  const s = (prefix, suffix = '') => ({ prefix, suffix });
  assert.equal(gaSeriesClash(s('DCC/26-27/'), s('DCC/26-27/')), true);
  assert.equal(gaSeriesClash(s('DCC/26-27/'), s('dcc/26-27/')), true, 'the GST portal reads capitals and small letters alike');
  assert.equal(gaSeriesClash(s('DCC/26-27/'), s('DCC/27-28/')), false);
  assert.equal(gaSeriesClash(s('INV'), s('INV0')), true, 'INV0001 is INV + 0001 and INV0 + 001');
  assert.equal(gaSeriesClash(s('INV/'), s('INV/', '/X')), false, 'a suffix keeps them apart');
  assert.equal(gaSeriesClash(s('INV/', '/X'), s('INV/', '/Y')), false);
  assert.equal(gaSeriesClash(s('INV2627'), s('INV')), true, 'INV26270001 is both');
  assert.equal(gaSeriesClash(s('CI-SV-'), s('CI-SV-2627-')), false, 'CI-SV- takes only digits after it, and the default has a dash');
  assert.equal(gaSeriesClash(s('A', '1'), s('A1')), true, 'A·1·1 is A + 1 + suffix 1, and A1 + 1');
  assert.equal(gaSeriesClash(s('', 'X'), s('', 'X')), true);
  assert.equal(gaSeriesClash(s('', '/S'), s('S/', '')), false);
  // the defaults of two books never clash, and a default clashes only with its own text
  assert.equal(gaSeriesClash(s(gaPrefix('CI', 'sales', '2627')), s(gaPrefix('DP', 'sales', '2627'))), false);
  assert.equal(gaSeriesClash(s(gaPrefix('CI', 'sales', '2627')), s(gaPrefix('CI', 'sales', '2728'))), false);
  assert.equal(gaSeriesClash(s('CI-SV-2627-'), s(gaPrefix('CI', 'sales', '2627'))), true);
});

test('gaSeriesCounter reads a number of a series back, capitals aside, and nothing else', () => {
  assert.equal(gaSeriesCounter({ prefix: 'DCC/26-27/' }, 'DCC/26-27/0042'), 42);
  assert.equal(gaSeriesCounter({ prefix: 'DCC/26-27/' }, 'dcc/26-27/0042'), 42);
  assert.equal(gaSeriesCounter({ prefix: 'INV-', suffix: '/A' }, 'INV-007/A'), 7);
  assert.equal(gaSeriesCounter({ prefix: 'INV-', suffix: '/A' }, 'INV-007/B'), null);
  assert.equal(gaSeriesCounter({ prefix: 'INV-' }, 'INV-2627-0001'), null);
  assert.equal(gaSeriesCounter({ prefix: 'INV-' }, 'INV-'), null);
});

test('gaCheckGstNumber: a GST document past 16 characters is refused before it is written; any other type passes', () => {
  assert.doesNotThrow(() => gaCheckGstNumber('sales', 'CI-SV-2627-0001'));
  assert.doesNotThrow(() => gaCheckGstNumber('sales', 'CI-SV-2627-99999'), '16 exactly');
  assert.throws(() => gaCheckGstNumber('sales', 'ABCD-SV-2627-0001'), e => e.status === 409 && e.body.code === 'GA_BAD_INPUT'
    && /17 characters\. A GST document number is 16 at most/.test(e.message) && /Setup › Numbering/.test(e.message));
  assert.throws(() => gaCheckGstNumber('credit_note', 'CN_1'), e => e.status === 409);
  assert.doesNotThrow(() => gaCheckGstNumber('journal', 'ABCD-JV-2627-000001'));
  assert.doesNotThrow(() => gaCheckGstNumber('purchase', 'ABCD-PU-2627-000001'));
});

// ── Year-end ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the closing journals carry the year-end tag and a key per year, kind and part', () => {
  assert.equal(GA_YEAREND_SOURCE, 'yearend');
  assert.equal(gaYearendKey('2026-27', 'pl', 1), '2026-27:pl:1');
  assert.deepEqual(gaYearendKeyOf('2026-27:capital:3'), { year: '2026-27', kind: 'capital', n: 3 });
  assert.equal(gaYearendKeyOf('2026-27:other:1'), null);
  assert.ok(/^[a-z][a-z0-9_.-]{0,49}$/.test(GA_YEAREND_SOURCE), 'a source type ga-vouchers.js takes');
});

test('gaClosingLinesOf: one line per ledger and dimensions switched on; switched-off ledgers listed, not closed; zeros dropped', () => {
  const ledgers = new Map([
    [1, { id: 1, name: 'Sales (Demo)', active: true, group_name: 'Sales Accounts', nature: 'income' }],
    [2, { id: 2, name: 'Rent (Demo)', active: true, group_name: 'Indirect Expenses', nature: 'expense' }],
    [3, { id: 3, name: 'Old Expense (Demo)', active: false, group_name: 'Indirect Expenses', nature: 'expense' }],
  ]);
  const active = new Set(['7:70', '7:71']);
  // the SQL hands NUMERIC rupees; the lines are whole paise
  const figs = [
    { ledger_id: 1, dims: {}, bal: -1000 },
    { ledger_id: 2, dims: { 7: 70 }, bal: 200 },
    { ledger_id: 2, dims: { 7: 71 }, bal: 100 },
    { ledger_id: 2, dims: { 7: 72 }, bal: 5 },              // a value switched off since: closed untagged
    { ledger_id: 2, dims: {}, bal: -5 },                    // and with this, the untagged balance is nil
    { ledger_id: 3, dims: {}, bal: 9.99 },
    { ledger_id: 1, dims: { 7: 70 }, bal: 0 },
  ];
  const out = gaClosingLinesOf(figs, ledgers, active);
  assert.deepEqual(out.lines.map(l => [l.ledger_id, l.dims, l.bal_paise]), [[1, {}, -100000], [2, { 7: 70 }, 20000], [2, { 7: 71 }, 10000]]);
  assert.deepEqual(out.inactive.map(l => [l.ledger_id, l.bal_paise]), [[3, 999]]);
  assert.equal(out.net_paise, -70000, 'a profit of ₹700: income exceeds expense');
});

test('gaClosingJournals: debit balances credited, credit balances debited, the net to the Profit & Loss A/c; balanced; in parts past 199 lines', () => {
  const lines = [{ ledger_id: 1, dims: {}, bal_paise: -100000 }, { ledger_id: 2, dims: { 7: 70 }, bal_paise: 30000 }];
  const [j] = gaClosingJournals(lines, 99, { label: '2026-27', date: '2027-03-31', firstN: 1 });
  assert.equal(j.voucher_date, '2027-03-31');
  assert.equal(j.source_type, 'yearend');
  assert.equal(j.source_key, '2026-27:pl:1');
  assert.deepEqual(j.lines.map(l => [l.ledger_id, l.debit_paise, l.credit_paise]), [[1, 100000, 0], [2, 0, 30000], [99, 0, 70000]]);
  assert.deepEqual(j.lines[1].dims, { 7: 70 }, 'a department closes to zero too');
  const many = Array.from({ length: 250 }, (_, i) => ({ ledger_id: i + 1, dims: {}, bal_paise: i % 2 ? 100 : -300 }));
  const parts = gaClosingJournals(many, 999, { label: '2026-27', date: '2027-03-31', firstN: 4 });
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map(p => p.source_key), ['2026-27:pl:4', '2026-27:pl:5']);
  assert.ok(parts.every(p => p.lines.length <= 200));
  for (const p of parts) {
    assert.equal(p.lines.reduce((s, l) => s + l.debit_paise, 0), p.lines.reduce((s, l) => s + l.credit_paise, 0), 'each part balances');
    assert.match(p.narration, /\(part [12] of 2\)$/);
  }
  const loss = gaClosingJournals([{ ledger_id: 2, dims: {}, bal_paise: 5000 }], 99, { label: '2026-27', date: '2027-03-31', firstN: 1 })[0];
  assert.deepEqual(loss.lines.at(-1), { ledger_id: 99, debit_paise: 5000, credit_paise: 0, narration: 'Loss for the year' });
});

// ── Consolidation ────────────────────────────────────────────────────────────────────────────────────────────────────

const consolidationFixture = (adjustments = []) => {
  const books = [{ id: 1, code: 'CI', name: 'Colour Impressions' }, { id: 2, code: 'DP', name: 'Darbi Print Pack' }];
  const g = (id, book, name, nature, parent = null, gp = false, extra = {}) => ({ id, book_id: book, parent_id: parent, name, nature, affects_gross_profit: gp, is_system: true, sort_order: id, ...extra });
  const groups = [
    g(10, 1, 'Capital Account', 'liability'), g(11, 1, 'Sales Accounts', 'income', null, true), g(12, 1, 'Indirect Expenses', 'expense'),
    g(13, 1, 'Current Assets', 'asset'), g(14, 1, 'Sundry Debtors', 'asset', 13), g(15, 1, 'Profit & Loss', 'liability'),
    g(20, 2, 'Capital Account', 'liability'), g(21, 2, 'Sales Accounts', 'income', null, true), g(22, 2, 'Indirect Expenses', 'expense'),
    g(23, 2, 'Current Assets', 'asset'), g(24, 2, 'Sundry Debtors', 'asset', 23), g(25, 2, 'Profit & Loss', 'liability'),
    g(26, 2, 'Purchase Accounts', 'expense', null, true),
  ];
  const f = (book, id, group, name, closing, movement) => ({ book_id: book, id, group_id: group, name, closing, movement });
  // NUMERIC rupees, as the SQL hands them: ₹10 of CI's sales is 1,000 paise
  const figures = [
    f(1, 101, 11, 'Sales A/c (Demo)', -10, -10), f(1, 102, 12, 'Rent (Demo)', 3, 3), f(1, 103, 14, 'Darbi Print Pack (Demo)', 7, 7),
    f(1, 104, 15, 'Profit & Loss A/c', 0, 0), f(1, 105, 10, 'Capital (Demo)', 0, 0),
    f(2, 201, 21, 'sales a/c (demo)', -5, -5), f(2, 202, 26, 'Purchases (Demo)', 2, 2), f(2, 203, 24, 'Northwind (Demo)', 3, 3),
  ];
  const model = gaConsolidationModel({ books, groups, figures, adjustments });
  return { books, model, statements: gaConsolidationStatements(model) };
};

test('consolidation: a group and a ledger are the same in two books by nature and name, capitals aside; each book has its column', () => {
  const { statements } = consolidationFixture();
  const sales = statements.pl.rows.find(r => r.kind === 'ledger' && /sales a\/c/i.test(r.name));
  assert.deepEqual(sales.members, { 1: 101, 2: 201 });
  assert.deepEqual(sales.values, { by_book: { 1: 1000, 2: 500 }, total: 1500, elim: 0, consolidated: 1500 });
  assert.equal(statements.pl.net_profit.consolidated, 1000, '1,500 of sales less 300 rent and 200 purchases');
  assert.deepEqual(statements.pl.gross_profit.by_book, { 1: 1000, 2: 300 });
});

test('consolidation: the balance sheet balances in every column, with the profit not yet closed on the liabilities side', () => {
  const { statements } = consolidationFixture();
  const diff = statements.bs.rows.find(r => r.key === 'bs-difference');
  assert.deepEqual(diff.values.by_book, { 1: 0, 2: 0 });
  assert.equal(diff.values.consolidated, 0);
  assert.deepEqual(statements.bs.rows.find(r => r.key === 'bs-unclosed').values.by_book, { 1: 700, 2: 300 });
  const tbDr = statements.tb.rows.find(r => r.key === 'tb-dr');
  const tbCr = statements.tb.rows.find(r => r.key === 'tb-cr');
  assert.deepEqual([tbDr.values.by_book, tbCr.values.by_book], [{ 1: 1000, 2: 500 }, { 1: 1000, 2: 500 }]);
  assert.equal(tbDr.values.elim, null, 'no eliminations figure on the side totals');
});

test('consolidation: an elimination lands on its ledgers\' rows, in its own column, and every statement still balances', () => {
  // DP sold ₹200 to CI… eliminated by hand: Dr DP's sales 200, Cr DP's purchases 200 (both ledgers of the view)
  const adj = { id: 1, status: 'active', lines: [
    { book_id: 2, ledger_id: 201, debit_paise: 200, credit_paise: 0 }, { book_id: 2, ledger_id: 202, debit_paise: 0, credit_paise: 200 },
  ] };
  const { statements } = consolidationFixture([adj]);
  const sales = statements.pl.rows.find(r => r.kind === 'ledger' && /sales a\/c/i.test(r.name));
  assert.deepEqual([sales.values.total, sales.values.elim, sales.values.consolidated], [1500, -200, 1300]);
  assert.equal(statements.pl.net_profit.consolidated, 1000, 'an elimination of both sides moves no profit');
  assert.equal(statements.bs.rows.find(r => r.key === 'bs-difference').values.consolidated, 0);
  assert.equal(gaAdjustmentInView({ period_from: '2026-04-01', period_to: '2027-03-31' }, '2026-04-01', '2027-03-31'), true);
  assert.equal(gaAdjustmentInView({ period_from: '2026-04-01', period_to: '2027-03-31' }, '2026-05-01', '2027-03-31'), false);
});

test('gaAdjustmentCheck: balanced lines with one side each, a book and a ledger on every line', () => {
  const ok = gaAdjustmentCheck([{ book_id: 1, ledger_id: 5, debit_paise: 100 }, { book_id: 2, ledger_id: '6', credit_paise: 100 }]);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.lines[1].ledger_id, 6);
  assert.match(gaAdjustmentCheck([{ book_id: 1, ledger_id: 5, debit_paise: 100 }, { book_id: 2, ledger_id: 6, credit_paise: 90 }]).problems[0].message, /must be equal/);
  assert.equal(gaAdjustmentCheck([{ book_id: 1, ledger_id: 5, debit_paise: 100 }]).problems[0].field, 'lines');
  assert.match(gaAdjustmentCheck([{ book_id: 1, ledger_id: 5, debit_paise: 100, credit_paise: 100 }, { book_id: 1, ledger_id: 6, credit_paise: 100 }]).problems[0].message, /not both/);
  assert.equal(gaAdjustmentCheck([{ ledger_id: 5, debit_paise: 1 }, { book_id: 1, ledger_id: 6, credit_paise: 1 }]).problems[0].field, 'lines[0].book_id');
  assert.equal(gaAdjustmentCheck('x').problems[0].field, 'lines');
});

// ── Source pins ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('gaPostLocked mints from the book\'s series where one is set and from the default otherwise, after its checks and before it posts', () => {
  const post = bodyOf(read('./ga-vouchers.js'), 'export async function gaPostLocked(');
  const at = {
    checked: post.search(/gaPostingProblem\(/),
    series: post.search(/await gaSeriesFor\(oc, ctx\)/),
    mint: post.search(/series \? await gaMintFromSeries\(oc, ctx, series\) : await nextNumber\(ctx\.prefix, 'ga_vouchers', 'number', oc\)/),
    gst: post.search(/gaCheckGstNumber\(v\.voucher_type, number\)/),
    posted: post.search(/SET status = 'posted'/),
  };
  for (const [step, i] of Object.entries(at)) assert.ok(i >= 0, `gaPostLocked has no ${step} step`);
  assert.ok(at.checked < at.series && at.series < at.mint && at.mint < at.gst && at.gst < at.posted, 'check, find the series, mint, check the length, post');
  // the series key stays gaPrefix's, locked by gaVoucherCtx before the voucher; the text's own lock comes after, inside the minter
  const ctx = bodyOf(read('./ga-vouchers.js'), 'export async function gaVoucherCtx(');
  assert.match(ctx, /await lockDocNumber\(place\.prefix, oc\)/);
  const mint = bodyOf(read('./ga-numbering.js'), 'export async function gaMintFromSeries(');
  assert.ok(mint.search(/pg_advisory_xact_lock/) < mint.search(/gaTopCounter\(oc, series\)/), 'the text is locked before its highest counter is read');
});

test('a series is set under the configuration lock, then its series key, before it reads the row it changes', () => {
  const save = bodyOf(read('./ga-numbering.js'), 'export async function gaSaveSeries(');
  const config = save.search(/GA_SERIES_CONFIG_LOCK/);
  const key = save.search(/await lockDocNumber\(gaPrefix\(book\.code, type, year\.short\), oc\)/);
  const row = save.search(/FROM ga_number_series WHERE book_id = \$1 AND year_id = \$2 AND voucher_type = \$3 FOR UPDATE/);
  const clash = save.search(/gaSeriesConflicts\(qc, self/);
  assert.ok(config >= 0 && config < key && key < row && row < clash);
  assert.match(save, /gaAudit\(qc, \{\s*bookId: book\.id, entity: 'number_series'/);
});

test('the Core router keeps the module\'s route rules: column-0 routes, gaRequire before tx, every handler mapped', async () => {
  const src = read('./routes/ga-core.js');
  const heads = [...src.matchAll(/^r\.(get|post|put|patch|delete)\('(\/general-accounting\/[^']+)'/gm)].map(m => `${m[1].toUpperCase()} ${m[2]}`);
  const { default: router } = await import('./routes/ga-core.js');
  const live = router.stack.map(l => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  assert.deepEqual(heads, live, 'every route is a literal at column 0');
  assert.equal(live.length, 16, 'the fourteen of S8, and the switch from Tally\'s two (own invoicing, plan 2026-11-23 Task 11)');
  const blocks = src.split(/^r\./m).slice(1);
  for (const block of blocks) {
    assert.match(block, /catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, block.slice(0, 60));
    const ask = block.search(/gaRequire\(|gaReadableBooks\(|gaGrantsFor\(/);
    const work = block.search(/tx\(/);
    assert.ok(ask >= 0, `${block.slice(0, 60)} asks nobody`);
    if (work >= 0) assert.ok(ask < work, `${block.slice(0, 60)} opens its transaction before it asks`);
  }
  assert.doesNotMatch(src, /nextNumber\(|gaPostLocked\(|gaSubmitVoucher\(|gaApproveVoucher\(/, 'no route of the Core mints a number');
});

test('the Core migration: idempotent, RLS on, the API roles revoked, the realtime ping, guards on the adjustments, never applied remotely', () => {
  const sql = read('../../supabase/migrations/20261120139000_ga_core.sql');
  const code = sql.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
  assert.match(sql, /^-- GENERAL ACCOUNTING — Core/);
  assert.match(sql, /NOT applied to any remote database/);
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.deepEqual(tables, ['ga_number_series', 'ga_consolidation_adjustments', 'ga_consolidation_adjustment_lines']);
  for (const t of tables) {
    assert.match(sql, new RegExp(`alter table ${t} enable row level security;`));
    assert.match(sql, new RegExp(`'${t}'`), `${t} has the realtime ping`);
  }
  assert.match(sql, /revoke all on table ga_number_series, ga_consolidation_adjustments, ga_consolidation_adjustment_lines from anon;/);
  assert.match(sql, /ALTER TABLE ga_books ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '\{\}'::jsonb/);
  assert.doesNotMatch(code, /CREATE TABLE ga_|ADD COLUMN (?!IF NOT EXISTS)/, 'every CREATE and ADD COLUMN is idempotent');
  assert.match(sql, /create or replace trigger ga_consolidation_guard before update or delete on ga_consolidation_adjustment_lines/);
  assert.match(sql, /detail = 'GA_ADJUSTMENT_FINAL'/);
});
