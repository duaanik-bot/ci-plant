import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../../client/src/lib/general-accounting/planning.js';
import { gaCleanLedgerMaster, gaSettleLedgerMaster } from './ga-masters.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

// Planning's pure half (design 2026-11-20 §8.1): the shared rules in client/src/lib/general-accounting/planning.js, the ledger
// master's cleaning in ga-masters.js, and the shape of the slice's migration and router. What needs a database is
// ga-pg-planning.test.js (GA_PG=1).
const refusal = (status, code, field) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body.code, code, e.message);
  if (field !== undefined) assert.equal(e.body.field, field, e.message);
  return true;
};
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ── The page and dimensions ───────────────────────────────────────────────────────────────────────────────────────

test('the tab a URL names: the path after /planning/, else ?tab=, else the first; never an object\'s own key', () => {
  const params = text => new URLSearchParams(text);
  assert.equal(L.gaPlanningTab('/general-accounting/planning/budgets'), 'budgets');
  assert.equal(L.gaPlanningTab('/general-accounting/planning/budget-vs-actual/'), 'budget-vs-actual');
  assert.equal(L.gaPlanningTab('/general-accounting/planning', params('tab=recurring')), 'recurring');
  assert.equal(L.gaPlanningTab('/general-accounting/planning/constructor'), 'dimensions');
  assert.equal(L.gaPlanningTab('/general-accounting/planning'), 'dimensions');
  assert.deepEqual(L.GA_PLANNING_TABS.map(t => t.key), ['dimensions', 'budgets', 'budget-vs-actual', 'recurring', 'memo']);
  assert.equal(L.gaPlanningPath('memo'), '/general-accounting/planning/memo');
});

test('codes: made from a name in capitals, digits and underscores, cut to length; a name with nothing usable is X', () => {
  assert.equal(L.gaCodeFromName('Die Cutting'), 'DIE_CUTTING');
  assert.equal(L.gaCodeFromName('  Line 2 expansion (Demo) '), 'LINE_2_EXPANSION_DEM');
  assert.equal(L.gaCodeFromName('Café crème', 30), 'CAFE_CREME');
  assert.equal(L.gaCodeFromName('—'), 'X');
  assert.ok(L.GA_DIMENSION_CODE.test('DEPT') && !L.GA_DIMENSION_CODE.test('dept') && !L.GA_DIMENSION_CODE.test('A'.repeat(21)));
  assert.ok(L.GA_VALUE_CODE.test('L2-EXP.1') && !L.GA_VALUE_CODE.test('-L2'));
});

test('a line\'s dimensions: as the API takes them, one spelling, containment, what a nature asks for, defaults filled in', () => {
  assert.deepEqual(L.gaDimsForApi({ 4: '17', 9: '', 3: null, x: 5, 7: 0 }), { 4: 17 });
  assert.deepEqual(L.gaDimsForApi(null), {});
  assert.equal(L.gaDimsKey({ 9: 1, 4: 2 }), L.gaDimsKey({ 4: 2, 9: 1 }));
  assert.ok(L.gaDimsContain({ 4: 2, 9: 1 }, { 4: 2 }));
  assert.ok(L.gaDimsContain({ 4: 2 }, {}));
  assert.ok(!L.gaDimsContain({ 4: 3 }, { 4: 2 }));
  const dims = [
    { id: 4, name: 'Department', active: true, required_on: ['expense'], values: [{ id: 2, name: 'Printing', active: true }, { id: 3, name: 'Old', active: false }] },
    { id: 9, name: 'Project', active: true, required_on: [], values: [{ id: 1, name: 'Line 2', active: true }] },
    { id: 11, name: 'Branch', active: false, required_on: ['expense'], values: [] },
  ];
  assert.deepEqual(L.gaDimsMissing(dims, 'expense', {}).map(d => d.id), [4], 'a switched-off dimension asks for nothing');
  assert.deepEqual(L.gaDimsMissing(dims, 'expense', { 4: 2 }), []);
  assert.deepEqual(L.gaDimsMissing(dims, 'income', {}), []);
  assert.deepEqual(L.gaWithDefaultDims({ 9: 1 }, { 4: 2, 9: 7 }, dims), { 9: 1, 4: 2 }, 'the line keeps its own; the default fills the rest');
  assert.deepEqual(L.gaWithDefaultDims({}, { 4: 3 }, dims), {}, 'a switched-off default value is never put on a line');
  assert.equal(L.gaDimsText({ 4: 2, 9: 1 }, dims), 'Department: Printing · Project: Line 2');
  assert.equal(L.gaDimsText({ 4: 99, 50: 1 }, dims), 'Department: #99 · #50: #1', 'nothing tagged is shown as untagged');
});

test('a dimension\'s values as a tree: parents before children, by name, nothing lost to a loop or a missing parent', () => {
  const tree = L.gaValueTree([
    { id: 1, name: 'Printing', parent_id: null }, { id: 2, name: 'Offset', parent_id: 1 }, { id: 3, name: 'Digital', parent_id: 1 },
    { id: 4, name: 'Admin', parent_id: null }, { id: 5, name: 'Orphan', parent_id: 99 }, { id: 6, name: 'Loop A', parent_id: 7 }, { id: 7, name: 'Loop B', parent_id: 6 },
  ]);
  assert.deepEqual(tree.map(v => [v.name, v.depth]), [['Admin', 0], ['Orphan', 0], ['Printing', 0], ['Digital', 1], ['Offset', 1], ['Loop A', 0], ['Loop B', 0]]);
});

// ── The ledger master ─────────────────────────────────────────────────────────────────────────────────────────────

test('the ledger master: Udyam by its shape, tags once each in the order typed, credit days, and the form\'s changed-only body', () => {
  assert.equal(L.gaUdyamProblem('udyam-pb-03-0012345'), null);
  assert.match(L.gaUdyamProblem('UDYAM-PB-3-0012345'), /isn't an Udyam registration number/);
  assert.deepEqual(L.gaTagsOf('Packaging, packaging,  Fluence  group ,'), { tags: ['Packaging', 'Fluence group'], problem: null });
  assert.deepEqual(L.gaTagsOf(['A', 7]).tags, []);
  assert.match(L.gaTagsOf(Array.from({ length: 21 }, (_, i) => `t${i}`)).problem, /20 tags at most/);
  assert.match(L.gaTagsOf('x'.repeat(41)).problem, /40 characters/);
  assert.deepEqual(L.gaCreditDaysOf(' 45 '), { days: 45, problem: null });
  assert.match(L.gaCreditDaysOf('4.5').problem, /whole number/);
  assert.deepEqual(L.gaCreditDaysOf(''), { days: null, problem: null });

  const master = { gstin: '03AAEFT1234K1Z5', pan: 'AAEFT1234K', state_code: '03', credit_days: 7, credit_limit_paise: 5000000, tags: ['A'], default_dims: { 4: 2 } };
  const form = L.gaMasterFormOf(master);
  assert.equal(form.credit_limit, '50,000.00');
  assert.deepEqual(L.gaMasterBody(form, form), { body: {}, problem: null }, 'a form sent back as it was read sends nothing');
  assert.deepEqual(L.gaMasterBody({ ...form, credit_days: '30', tags: 'A, B' }, form).body, { credit_days: 30, tags: ['A', 'B'] });
  assert.deepEqual(L.gaMasterBody({ ...form, credit_limit: '' }, form).body, { credit_limit_paise: null });
  assert.equal(L.gaMasterBody({ ...form, credit_limit: '12,50.5' }, form).field, 'credit_limit_paise');
  const fresh = L.gaMasterBody({ ...L.gaMasterFormOf(null), gstin: ' 03aaeft1234k1z5 ', tags: 'X' }, null);
  assert.deepEqual(fresh.body, { gstin: '03AAEFT1234K1Z5', tags: ['X'] }, 'a new ledger sends only what says something');
});

test('the server\'s cleaning of the master: each field checked by itself, then settled against the GSTIN', () => {
  const g = gstinOf('03', 'AAEFT1234K');
  const settled = gaSettleLedgerMaster(null, gaCleanLedgerMaster({ gstin: g.toLowerCase(), tags: 'a, A, b', credit_limit_paise: 0 }));
  assert.deepEqual([settled.gstin, settled.pan, settled.state_code, settled.gst_registration, settled.tags, settled.credit_limit_paise],
    [g, 'AAEFT1234K', '03', 'regular', ['a', 'b'], 0]);
  assert.throws(() => gaCleanLedgerMaster({ gstin: '03AAEFT1234K1ZZ' }), refusal(400, 'GA_BAD_INPUT', 'gstin'));
  assert.throws(() => gaCleanLedgerMaster({ pan: 'ABC' }), refusal(400, 'GA_BAD_INPUT', 'pan'));
  assert.throws(() => gaCleanLedgerMaster({ state_code: '40' }), refusal(400, 'GA_BAD_INPUT', 'state_code'));
  assert.throws(() => gaCleanLedgerMaster({ credit_days: '7' }), refusal(400, 'GA_BAD_INPUT', 'credit_days'));
  assert.throws(() => gaCleanLedgerMaster({ credit_limit_paise: -1 }), refusal(400, 'GA_BAD_AMOUNT', 'credit_limit_paise'));
  assert.throws(() => gaCleanLedgerMaster({ default_dims: { '04': 1 } }), refusal(400, 'GA_BAD_INPUT', 'default_dims'));
  assert.throws(() => gaCleanLedgerMaster({ tds_rule_key: 'rent at 10%' }), refusal(400, 'GA_BAD_INPUT', 'tds_rule_key'));
  assert.throws(() => gaCleanLedgerMaster({ gst_registration: 'export' }), refusal(400, 'GA_BAD_INPUT', 'gst_registration'));
  assert.deepEqual(gaCleanLedgerMaster({}), {}, 'a field left out is not touched');
  assert.deepEqual(gaCleanLedgerMaster({ gstin: '', tags: null, default_dims: null }), { gstin: null, tags: [], default_dims: {} });
  assert.throws(() => gaSettleLedgerMaster(null, gaCleanLedgerMaster({ gstin: g, pan: 'AAAAA1111A' })), refusal(400, 'GA_BAD_INPUT', 'pan'));
  assert.throws(() => gaSettleLedgerMaster(null, gaCleanLedgerMaster({ gstin: g, state_code: '06' })), refusal(400, 'GA_BAD_INPUT', 'state_code'));
  assert.throws(() => gaSettleLedgerMaster(null, gaCleanLedgerMaster({ gstin: g, gst_registration: 'overseas' })), refusal(400, 'GA_BAD_INPUT', 'gst_registration'));
  const moved = gaSettleLedgerMaster(settled, gaCleanLedgerMaster({ gstin: gstinOf('06', 'AAEFT1234K') }));
  assert.deepEqual([moved.pan, moved.state_code], ['AAEFT1234K', '06'], 'the PAN and state that were the old GSTIN\'s follow the new one');
  const kept = gaSettleLedgerMaster({ ...settled, gstin: null, state_code: null }, gaCleanLedgerMaster({ gstin: g }));
  assert.deepEqual([kept.pan, kept.state_code], ['AAEFT1234K', '03'], 'a PAN that agrees stays; a blank state takes the GSTIN\'s');
  assert.throws(() => gaSettleLedgerMaster({ ...settled, gstin: null, state_code: '07' }, gaCleanLedgerMaster({ gstin: g })),
    refusal(400, 'GA_BAD_INPUT', 'state_code'), 'a state set by hand that a new GSTIN does not agree with is refused, not overwritten');
});

// ── Recurring schedules ───────────────────────────────────────────────────────────────────────────────────────────

test('a schedule\'s days: monthly, quarterly, yearly; 31 the last day; never before its start nor after its end', () => {
  const monthly = { frequency: 'monthly', day_of_month: 31, start_on: '2027-01-01' };
  assert.deepEqual(L.gaScheduleDates(monthly, { max: 4 }), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  assert.deepEqual(L.gaScheduleDates({ ...monthly, start_on: '2028-01-31' }, { max: 2 }), ['2028-01-31', '2028-02-29'], 'a leap year');
  assert.deepEqual(L.gaScheduleDates({ frequency: 'monthly', day_of_month: 1, start_on: '2027-01-15' }, { max: 2 }), ['2027-02-01', '2027-03-01']);
  assert.deepEqual(L.gaScheduleDates({ frequency: 'quarterly', day_of_month: 7, start_on: '2027-04-01' }, { max: 3 }), ['2027-04-07', '2027-07-07', '2027-10-07']);
  assert.deepEqual(L.gaScheduleDates({ frequency: 'yearly', day_of_month: 29, start_on: '2027-02-01' }, { max: 2 }), ['2027-02-28', '2028-02-29']);
  assert.deepEqual(L.gaScheduleDates({ ...monthly, end_on: '2027-03-30' }), ['2027-01-31', '2027-02-28']);
  assert.deepEqual(L.gaScheduleDates(monthly, { from: '2027-03-01', upTo: '2027-05-31' }), ['2027-03-31', '2027-04-30', '2027-05-31']);
  assert.deepEqual(L.gaScheduleDates({ frequency: 'weekly', day_of_month: 1, start_on: '2027-01-01' }), []);
  assert.deepEqual(L.gaScheduleDates({ frequency: 'monthly', day_of_month: 32, start_on: '2027-01-01' }), []);
  assert.equal(L.gaFirstRunOn(monthly), '2027-01-31');
  assert.equal(L.gaNextRunAfter(monthly, '2027-01-31'), '2027-02-28');
  assert.equal(L.gaNextRunAfter({ ...monthly, end_on: '2027-02-01' }, '2027-01-31'), null);
  // after the day changes, the next run is in the next period, never a second one in the period already run
  assert.equal(L.gaNextPeriodRun({ frequency: 'monthly', day_of_month: 15, start_on: '2027-01-01' }, '2027-02-28'), '2027-03-15');
  assert.equal(L.gaNextPeriodRun({ frequency: 'quarterly', day_of_month: 1, start_on: '2027-01-01' }, '2027-01-01'), '2027-04-01');
  assert.equal(L.gaNextPeriodRun(monthly, '2027-01-31'), L.gaNextRunAfter(monthly, '2027-01-31'), 'an unchanged schedule: the same day');
  assert.equal(L.gaDayAfter('2027-12-31'), '2028-01-01');
  assert.equal(L.gaRunText('Rent for {month} ({date}, {year})', '2027-02-01'), 'Rent for Feb 2027 (01 Feb 2027, 2027)');
  assert.equal(L.gaRunText(null, '2027-02-01'), null);
});

// ── Budgets ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('a budget\'s moves are one table: submit a draft, approve or send back a submitted one, archive any but an archived one', () => {
  assert.deepEqual(L.gaBudgetMove('draft', 'submit'), { ok: true, to: 'submitted', reason: false });
  assert.deepEqual(L.gaBudgetMove('submitted', 'reject'), { ok: true, to: 'draft', reason: true });
  assert.equal(L.gaBudgetMove('draft', 'approve').ok, false);
  assert.equal(L.gaBudgetMove('approved', 'archive').ok, true);
  assert.equal(L.gaBudgetMove('archived', 'archive').ok, false);
  assert.deepEqual(L.gaBudgetMove('draft', 'constructor'), { ok: false, to: null, reason: false });
});

test('budget rows from the table\'s lines; an even spread adds up to the year; months, quarters and the year to date', () => {
  const rows = L.gaBudgetRowsOf([
    { ledger_id: 5, dims: { 4: 2 }, month_no: 1, amount_paise: 100 }, { ledger_id: 5, dims: { 4: 2 }, month_no: 12, amount_paise: 300 },
    { group_id: 9, dims: {}, month_no: 2, amount_paise: 50 }, { ledger_id: 5, dims: { 4: 3 }, month_no: 1, amount_paise: 7 },
  ]);
  assert.deepEqual(rows.map(r => [r.ledger_id, r.group_id, r.dims, L.gaRowTotal(r)]), [[5, null, { 4: 2 }, 400], [null, 9, {}, 50], [5, null, { 4: 3 }, 7]]);
  assert.equal(rows[0].months[11], 300);
  const spread = L.gaSpreadEvenly(100003);
  assert.equal(spread.reduce((s, p) => s + p, 0), 100003);
  assert.deepEqual(spread.slice(0, 4), [8334, 8334, 8334, 8334]);
  assert.equal(spread[11], 8333);
  assert.deepEqual(L.gaPeriodMonths('month', 5), [5]);
  assert.deepEqual(L.gaPeriodMonths('quarter', 5), [4, 5, 6]);
  assert.deepEqual(L.gaPeriodMonths('ytd', 3), [1, 2, 3]);
  assert.equal(L.gaPeriodMonths('year', 3).length, 12);
  assert.equal(L.gaMonthNoOf('2026-27', '2027-01-15'), 10);
  assert.equal(L.gaMonthNoOf('2026-27', '2027-04-01'), null);
  assert.equal(L.gaBudgetMonths('2026-27')[0].label, 'Apr 2026');
});

test('budget against actual: variance and its percentage, favourable or adverse by the row\'s nature, totals per nature', () => {
  const months = Array(12).fill(0);
  const row = (nature, budget, actual) => ({ nature, budget: [budget, ...months.slice(1)], actual: [actual, ...months.slice(1)] });
  assert.deepEqual(L.gaBvaFigures(row('expense', 1000, 1250), [1]), { budget_paise: 1000, actual_paise: 1250, variance_paise: 250, variance_pct: 25, tone: 'adverse' });
  assert.equal(L.gaBvaFigures(row('expense', 1000, 800), [1]).tone, 'favourable');
  assert.equal(L.gaBvaFigures(row('income', 1000, 800), [1]).tone, 'adverse');
  assert.equal(L.gaBvaFigures(row('income', 1000, 1000), [1]).tone, 'neutral');
  assert.equal(L.gaBvaFigures(row('expense', 0, 500), [1]).variance_pct, null, 'nothing budgeted: no percentage');
  assert.equal(L.gaBvaFigures(row('expense', 3, 4), [1]).variance_pct, 33.3);
  assert.equal(L.gaPctText(25), '+25.0%');
  assert.equal(L.gaPctText(-3), '-3.0%');
  assert.equal(L.gaPctText(null), '—');
  const totals = L.gaBvaTotals([row('expense', 100, 120), row('income', 500, 450), row('expense', 50, 10)], [1]);
  assert.deepEqual(totals.map(t => [t.nature, t.budget_paise, t.actual_paise, t.rows]), [['expense', 150, 130, 2], ['income', 500, 450, 1]]);
});

test('an uplift is exact in whole paise, half away from zero, however large the amount', () => {
  assert.equal(L.gaUplift(1000, 10), 1100);
  assert.equal(L.gaUplift(15, 10), 17, '16.5 rounds up');
  assert.equal(L.gaUplift(-15, 10), -17, 'and away from zero below it');
  assert.equal(L.gaUplift(99_999_999_999_999, 500), 599_999_999_999_994);
  assert.equal(L.gaUplift(123, 0), 123);
  assert.equal(L.gaUplift(1000, -90), 100);
});

// ── The migration and the router ──────────────────────────────────────────────────────────────────────────────────

test('the migration: idempotent DDL, the new table with RLS, revokes and the realtime ping, and a hard stop shaped like the core\'s', () => {
  const sql = read('../../supabase/migrations/20261120131000_ga_planning.sql');
  assert.match(sql, /^-- GENERAL ACCOUNTING — /);
  assert.match(sql, /NOT applied to any remote database/);
  assert.match(sql, /set local lock_timeout = '1s';/);
  for (const bad of [/drop table/i, /drop trigger/i, /CREATE TABLE (?!IF NOT EXISTS)/i, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i, /ADD COLUMN (?!IF NOT EXISTS)/i,
    /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i]) assert.doesNotMatch(sql, bad);
  const created = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.deepEqual(created, ['ga_auto_reversals']);
  assert.match(sql, /alter table ga_auto_reversals enable row level security;/);
  assert.match(sql, /revoke all on table ga_auto_reversals from anon;/);
  assert.match(sql, /revoke all on table ga_auto_reversals from authenticated;/);
  assert.match(sql, /foreach target_table in array array\[\s*'ga_auto_reversals'\s*\] loop/);
  const shaped = [...sql.matchAll(/raise exception using\s+message = [\s\S]*?,\s+detail = '(GA_[A-Z_]+)',\s+errcode = 'P0001';/gi)];
  assert.deepEqual(shaped.map(m => m[1]), ['GA_MEMO_VOUCHER']);
  assert.match(sql, /create or replace function ga_planning_voucher_guard\(\)\s+returns trigger\s+language plpgsql\s+set search_path = ''/);
  assert.match(sql, /CONSTRAINT ga_vouchers_entry_class_check CHECK \(entry_class IN \('regular', 'memo', 'optional'\)\)/);
  // the ledger master's new choices are planning.js' own lists, the one table for the screen and the server
  const list = name => [...new RegExp(`${name} IN \\(([^)]+)\\)`).exec(sql)[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(list('gst_registration'), [...L.GA_GST_REGISTRATION_KEYS].sort());
  assert.deepEqual(list('msme_category'), [...L.GA_MSME_KEYS].sort());
  assert.deepEqual(list('entry_class'), [...L.GA_ENTRY_CLASS_KEYS].sort());
});

test('the router: every route at column 0, gaRequire before its transaction, the GA catch; only the scoped routes take a scoped grant', () => {
  const routes = noComments(read('./routes/ga-planning.js'));
  const blocks = routes.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(b => b.startsWith('r.'));
  assert.ok(blocks.length >= 35, `non-vacuous: ${blocks.length} routes`);
  for (const block of blocks) {
    const route = block.split('\n')[0];
    assert.match(route, /^r\.(get|post|put|delete)\('\/general-accounting\//, route);
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, route);
    assert.doesNotMatch(block, /next\(e\)/, route);
    const asked = block.search(/gaRequire\(|gaRowGrant\(|gaVoucherBookOf\(/);
    assert.ok(asked > 0, `${route}: asks who may`);
    const opened = block.indexOf('tx(');
    if (opened >= 0) assert.ok(asked < opened, `${route}: before the transaction`);
  }
  const scoped = blocks.filter(b => /scoped: 'allow'/.test(b)).map(b => b.split('\n')[0].replace(/, async.*/, ''));
  assert.deepEqual(scoped.sort(), [
    "r.get('/general-accounting/books/:bookId/budget-vs-actual'",
    "r.get('/general-accounting/books/:bookId/budget-vs-actual/lines'",
    "r.get('/general-accounting/books/:bookId/budgets'",
    "r.get('/general-accounting/books/:bookId/dimensions'",
    "r.get('/general-accounting/budgets/:id'",
    "r.get('/general-accounting/dimensions/:id/values'",
    "r.put('/general-accounting/budgets/:id/lines'",
  ].sort());
});
