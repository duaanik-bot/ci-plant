import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  GA_ASSET_OWN_TABLES, gaAccumAt, gaAddDays, gaAddMonths, gaAssetCharge, gaDateOfNo, gaDayNo, gaDaysIn, gaDepFor, gaDimsTimeline,
  gaDisposalPlan, gaItYear, gaLifeText, gaLinesFingerprint, gaMethodText, gaPeriodKind, gaPolicySchedule, gaRateE4Of, gaRateText,
  gaRunJournal, gaRunPresets, gaRunProblem, gaSegments, gaSplitByDays, gaTaxYearOf, gaTermsOf, gaTermsProblem,
} from '../../client/src/lib/general-accounting/assets.js';
import { GA_ITDEP_RULES, gaCleanAsset, gaCleanCategory } from './ga-assets.js';
import { gaCleanRuleProposal } from './ga-compliance.js';

// Fixed assets (S10, master design rows B39–B41), held without a database: the depreciation arithmetic (SLM and WDV by days, runs that
// add up to the year, an opening part-way through a year, departments over time), the disposal journal, the income-tax block year, the
// rules and their official sources, the migration's conventions and the router's. What needs a database is ga-pg-assets.test.js.

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sum = list => list.reduce((s, x) => s + x, 0);
const months = (fy, fn) => Array.from({ length: 12 }, (_, i) => {
  const from = gaAddMonths(fy, i);
  return fn(from, gaAddDays(gaAddMonths(from, 1), -1));
});
const SLM = { cost_paise: 32_00_000_00, salvage_paise: 1_60_000_00, method: 'slm', life_months: 180, purchase_date: '2026-04-10', put_to_use_date: '2026-04-20' };
const WDV = { cost_paise: 6_00_000_00, salvage_paise: 0, method: 'wdv', rate: '15', purchase_date: '2026-06-05', put_to_use_date: '2026-06-15' };
const LEDGERS = { asset_ledger_id: 1, accum_ledger_id: 2, expense_ledger_id: 3, proceeds_ledger_id: 4, gain_ledger_id: 5, loss_ledger_id: 6 };
const balanced = lines => {
  const dr = sum(lines.map(l => l.debit_paise));
  const cr = sum(lines.map(l => l.credit_paise));
  assert.equal(dr, cr, `debits ${dr} and credits ${cr}`);
  for (const l of lines) assert.ok((l.debit_paise > 0) !== (l.credit_paise > 0), 'each line one side');
  return dr;
};

// ── Days and rates ────────────────────────────────────────────────────────────────────────────────────────────────

test('days: a day number and back, months held to their last day, both ends counted', () => {
  for (const d of ['2000-01-01', '2026-02-28', '2028-02-29', '2027-03-31', '2099-12-31']) assert.equal(gaDateOfNo(gaDayNo(d)), d);
  assert.equal(gaAddMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(gaAddMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(gaAddMonths('2026-04-20', 180), '2041-04-20');
  assert.equal(gaAddMonths('2026-11-15', -8), '2026-03-15');
  assert.equal(gaDaysIn('2026-04-01', '2027-03-31'), 365);
  assert.equal(gaDaysIn('2027-04-01', '2028-03-31'), 366);
  assert.equal(gaAddDays('2027-01-01', -1), '2026-12-31');
});

test('a rate is typed: four decimals at most, above 0 and up to 100; a float that is not what it prints as is refused', () => {
  assert.equal(gaRateE4Of('15'), 150000);
  assert.equal(gaRateE4Of(13.91), 139100);
  assert.equal(gaRateE4Of('100'), 1000000);
  for (const bad of ['0', '100.0001', '-5', '1e1', '15%', 0.1 + 0.2, null, '']) assert.equal(gaRateE4Of(bad), null, String(bad));
  assert.equal(gaRateText(139100), '13.91');
  assert.equal(gaRateText(150000), '15');
  assert.equal(gaLifeText(42), '3 years 6 months');
  assert.equal(gaMethodText({ method: 'wdv', rate: '40' }), 'WDV · 40%');
  assert.equal(gaMethodText({ method: 'slm', life_months: 180 }), 'SLM · 15 years');
});

// ── Book depreciation ─────────────────────────────────────────────────────────────────────────────────────────────

test('SLM: twelve monthly runs add up to the year to the paisa, and the life ends exactly on the salvage value', () => {
  const t = gaTermsOf(SLM);
  const year = gaDepFor(t, '2026-04-01', '2027-03-31');
  assert.equal(sum(months('2026-04-01', (f, to) => gaDepFor(t, f, to))), year);
  assert.equal(gaDepFor(t, '2026-04-01', '2026-04-19'), 0, 'nothing before it is put to use');
  assert.equal(gaAccumAt(t, '2041-04-19'), SLM.cost_paise - SLM.salvage_paise, 'the last day of the life');
  assert.equal(gaDepFor(t, '2041-04-20', '2042-03-31'), 0, 'nothing after it');
  // the year is the depreciable amount over the life, for the days of the first year in use (346 of 5,479)
  const span = gaDaysIn('2026-04-20', '2041-04-19');
  assert.equal(year, Math.round((SLM.cost_paise - SLM.salvage_paise) * gaDaysIn('2026-04-20', '2027-03-31') / span));
});

test('WDV: the first year on cost for the days in use, then the rate on the written-down value; quarters add up to the year', () => {
  const t = gaTermsOf(WDV);
  assert.equal(gaDepFor(t, '2026-04-01', '2027-03-31'), Math.round(WDV.cost_paise * 0.15 * 290 / 365));
  const quarters = ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01'].map(f => gaDepFor(t, f, gaAddDays(gaAddMonths(f, 3), -1)));
  assert.equal(sum(quarters), gaDepFor(t, '2027-04-01', '2028-03-31'));
  const rows = gaPolicySchedule(t, '2029-03-31');
  assert.deepEqual(rows.map(r => r.year), ['2026-27', '2027-28', '2028-29']);
  assert.equal(rows[1].opening_paise, rows[0].closing_paise);
  assert.equal(rows[1].depreciation_paise, Math.round(rows[1].opening_paise * 0.15 * 366 / 366));
});

test('WDV never takes an asset below its salvage value', () => {
  const t = gaTermsOf({ ...WDV, salvage_paise: 5_00_000_00, rate: '40' });
  assert.equal(gaAccumAt(t, '2040-03-31'), 1_00_000_00);
  assert.equal(gaDepFor(t, '2035-04-01', '2036-03-31'), 0);
});

test('an opening part-way through a year: the rest of that year and the years after are what the policy would have charged anyway', () => {
  const plain = gaTermsOf(WDV);
  const opened = gaTermsOf({ ...WDV, opening_accum_paise: gaAccumAt(plain, '2026-12-31'), dep_charged_to: '2026-12-31' });
  assert.equal(gaDepFor(opened, '2027-01-01', '2027-03-31'), gaDepFor(plain, '2027-01-01', '2027-03-31'));
  assert.equal(gaDepFor(opened, '2027-04-01', '2028-03-31'), gaDepFor(plain, '2027-04-01', '2028-03-31'));
  assert.equal(gaDepFor(opened, '2026-04-01', '2026-12-31'), 0, 'nothing again for the days the opening covers');
  const slmOpened = gaTermsOf({ ...SLM, opening_accum_paise: gaAccumAt(gaTermsOf(SLM), '2026-12-31'), dep_charged_to: '2026-12-31' });
  assert.equal(gaAccumAt(slmOpened, '2041-04-19'), SLM.cost_paise - SLM.salvage_paise, 'SLM spreads what is left over the life that is left');
});

test('an asset that leaves stops the day before; one never put to use depreciates nothing', () => {
  const t = gaTermsOf(WDV, { disposal_date: '2027-10-01' });
  assert.equal(gaAccumAt(t, '2028-03-31'), gaAccumAt(t, '2027-09-30'));
  assert.equal(gaDepFor(gaTermsOf({ ...WDV, put_to_use_date: null }), '2026-04-01', '2030-03-31'), 0);
});

test('the terms: what can not be depreciated on is said in a sentence', () => {
  assert.equal(gaTermsProblem(SLM), '');
  assert.match(gaTermsProblem({ ...SLM, salvage_paise: SLM.cost_paise + 1 }), /salvage value can't be more than the cost/);
  assert.match(gaTermsProblem({ ...SLM, life_months: null }), /useful life/);
  assert.match(gaTermsProblem({ ...WDV, rate: '0' }), /needs its rate/);
  assert.match(gaTermsProblem({ ...WDV, put_to_use_date: '2026-06-01' }), /before it was bought/);
  assert.match(gaTermsProblem({ ...WDV, opening_accum_paise: 100 }), /charged up to/);
});

// ── Departments and the run's journal ─────────────────────────────────────────────────────────────────────────────

test('a charge is split by the days the asset sat in each department, in whole paise that add up exactly', () => {
  assert.deepEqual(gaSplitByDays(1001, [{ days: 10 }, { days: 20 }, { days: 1 }]).map(p => p.amount), [323, 646, 32]);
  const asset = { ...WDV, code: 'DC-001', dims: { 4: 18 } };
  const moves = [{ transfer_date: '2026-09-01', from_dims: { 4: 17 }, to_dims: { 4: 18 } }];
  const timeline = gaDimsTimeline(asset, moves);
  assert.deepEqual(gaSegments(timeline, { from: '2026-06-15', to: '2026-09-30' }).map(s => [s.from, s.to, s.days, s.dims[4]]),
    [['2026-06-15', '2026-08-31', 78, 17], ['2026-09-01', '2026-09-30', 30, 18]]);
  const charge = gaAssetCharge(asset, moves, '2026-04-01', '2026-09-30');
  assert.equal(sum(charge.segments.map(s => s.amount)), charge.amount);
  assert.equal(charge.amount, gaDepFor(gaTermsOf(asset), '2026-04-01', '2026-09-30'));
});

test('the run journal: a debit per depreciation ledger and department, a credit per accumulated ledger and department, balanced', () => {
  const charges = [
    { code: 'PM-001', expense_ledger_id: 3, credit_ledger_id: 2, segments: [{ dims: { 4: 17 }, amount: 500 }] },
    { code: 'DC-001', expense_ledger_id: 3, credit_ledger_id: 2, segments: [{ dims: { 4: 17 }, amount: 250 }, { dims: { 4: 18 }, amount: 100 }] },
    { code: 'IT-001', expense_ledger_id: 3, credit_ledger_id: 9, segments: [{ dims: {}, amount: 75 }] },
  ];
  const lines = gaRunJournal(charges);
  assert.equal(balanced(lines), 925);
  assert.equal(lines.filter(l => l.debit_paise > 0).length, 3);
  assert.deepEqual(lines.find(l => l.debit_paise === 750).dims, { 4: 17 });
  assert.match(lines.find(l => l.debit_paise === 750).narration, /PM-001, DC-001/);
  assert.equal(gaLinesFingerprint(lines), gaLinesFingerprint([...lines].reverse()), 'the fingerprint does not depend on the order');
});

test('a run stays inside one financial year, and its period is named', () => {
  assert.match(gaRunProblem('2027-01-01', '2027-06-30'), /inside one financial year/);
  assert.match(gaRunProblem('2027-02-01', '2027-01-31'), /ends before it starts/);
  assert.equal(gaRunProblem('2026-04-01', '2026-09-30'), '');
  assert.equal(gaPeriodKind('2026-04-01', '2026-09-30'), 'half_year');
  assert.equal(gaPeriodKind('2027-01-01', '2027-03-31'), 'quarter');
  assert.equal(gaPeriodKind('2026-11-01', '2026-11-30'), 'month');
  assert.equal(gaPeriodKind('2026-04-01', '2027-03-31'), 'year');
  assert.equal(gaPeriodKind('2026-04-05', '2026-04-30'), 'custom');
  assert.deepEqual(gaRunPresets('2027-02-14').map(p => [p.key, p.from, p.to]), [
    ['month', '2027-02-01', '2027-02-28'], ['quarter', '2027-01-01', '2027-03-31'], ['half_year', '2026-10-01', '2027-03-31'], ['year', '2026-04-01', '2027-03-31'],
  ]);
});

// ── Disposals ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('a disposal: the depreciation no run charged, the book value, the profit or loss, and a balanced journal either way the books keep it', () => {
  const asset = { ...WDV, code: 'DC-001', name: 'Die cutter (Demo)' };
  const booked = gaAccumAt(gaTermsOf(asset), '2027-03-31');
  const plan = gaDisposalPlan({ asset, date: '2027-10-01', proceeds_paise: 4_00_000_00, booked_paise: booked, ledgers: LEDGERS });
  assert.equal(plan.catch_up_paise, gaDepFor(gaTermsOf(asset), '2027-04-01', '2027-09-30'));
  assert.equal(plan.nbv_paise, asset.cost_paise - booked - plan.catch_up_paise);
  assert.equal(plan.gain_loss_paise, 4_00_000_00 - plan.nbv_paise);
  assert.equal(balanced(plan.lines), asset.cost_paise);
  assert.ok(plan.lines.some(l => l.ledger_id === LEDGERS.loss_ledger_id), 'a loss here');
  // Tally's net way: no accumulated ledger, the asset ledger holds cost less depreciation
  const net = gaDisposalPlan({ asset, date: '2027-10-01', proceeds_paise: 0, booked_paise: booked, ledgers: { ...LEDGERS, accum_ledger_id: null, proceeds_ledger_id: null } });
  balanced(net.lines);
  assert.equal(net.lines.find(l => l.ledger_id === LEDGERS.asset_ledger_id).credit_paise, asset.cost_paise - booked);
  // a profit, and a ledger missing for it
  const gain = gaDisposalPlan({ asset, date: '2027-10-01', proceeds_paise: 6_00_000_00, booked_paise: booked, ledgers: LEDGERS });
  assert.ok(gain.gain_loss_paise > 0);
  balanced(gain.lines);
  assert.match(gaDisposalPlan({ asset, date: '2027-10-01', proceeds_paise: 6_00_000_00, booked_paise: booked, ledgers: { ...LEDGERS, gain_ledger_id: null } }).missing, /profit/);
  assert.match(gaDisposalPlan({ asset, date: '2027-10-01', proceeds_paise: 100, booked_paise: booked, ledgers: { ...LEDGERS, proceeds_ledger_id: null } }).missing, /sale money goes/);
});

// ── Income tax ────────────────────────────────────────────────────────────────────────────────────────────────────

const Y = gaTaxYearOf('2026-27');
const HALF = { min_days: 180, factor_pct: 50 };

test('the income-tax year: full rate on the opening and on additions used 180 days or more, half on those used less (s.33(4))', () => {
  const row = gaItYear({
    year: Y, opening_paise: 18_40_000_00, rate_e4: 150000, half: HALF,
    additions: [{ code: 'A', cost_paise: 10_00_000_00, put_to_use_date: '2026-04-20' }, { code: 'B', cost_paise: 1_00_000_00, put_to_use_date: '2026-11-01' }],
  });
  assert.equal(row.dep_full_paise, 4_26_000_00);
  assert.equal(row.dep_short_paise, 7_500_00);
  assert.equal(row.closing_paise, 18_40_000_00 + 11_00_000_00 - 4_33_500_00);
});

test('180 days, both ends counted to 31 March: put to use on 3 October is a full year\'s rate, on 4 October half (in a 365-day year)', () => {
  const at = day => gaItYear({ year: Y, additions: [{ code: 'X', cost_paise: 1_00_000_00, put_to_use_date: day }], rate_e4: 150000, half: HALF }).additions[0];
  assert.deepEqual([at('2026-10-03').days_used, at('2026-10-03').kind], [180, 'full']);
  assert.deepEqual([at('2026-10-04').days_used, at('2026-10-04').kind], [179, 'short']);
  assert.equal(at(null).kind, 'unused');
  assert.equal(at('2027-04-02').kind, 'unused', 'acquired in the year, put to use after it');
});

test('moneys payable never take the block below nil (s.41(1)(c)); they come off the full-rate part first; a block with nothing left takes none', () => {
  const big = gaItYear({ year: Y, opening_paise: 1_00_000_00, sales: [{ code: 'S', proceeds_paise: 1_50_000_00 }], rate_e4: 150000, half: HALF });
  assert.deepEqual([big.moneys_counted_paise, big.excess_paise, big.wdv_before_paise, big.depreciation_paise], [1_00_000_00, 50_000_00, 0, 0]);
  const order = gaItYear({ year: Y, opening_paise: 1_00_000_00, rate_e4: 150000, half: HALF,
    additions: [{ code: 'H', cost_paise: 1_00_000_00, put_to_use_date: '2027-01-01' }], sales: [{ code: 'S', proceeds_paise: 1_20_000_00 }] });
  assert.deepEqual([order.full_base_paise, order.short_base_paise], [0, 80_000_00]);
  const gone = gaItYear({ year: Y, opening_paise: 1_00_000_00, sales: [{ code: 'S', proceeds_paise: 30_000_00 }], ceased: true, rate_e4: 150000, half: HALF });
  assert.deepEqual([gone.depreciation_paise, gone.closing_paise, gone.ceased_left_paise], [0, 0, 70_000_00]);
});

test('without the rules it needs, the income-tax depreciation is not worked out at all', () => {
  assert.equal(gaItYear({ year: Y, opening_paise: 100, rate_e4: null, half: HALF }).depreciation_paise, null);
  const noHalf = gaItYear({ year: Y, additions: [{ code: 'B', cost_paise: 100, put_to_use_date: '2027-01-01' }], rate_e4: 150000, half: null });
  assert.deepEqual([noHalf.depreciation_paise, noHalf.missing], [null, 'half']);
  assert.equal(gaItYear({ year: Y, opening_paise: 1000, rate_e4: 150000, half: null }).depreciation_paise, 150, 'no short additions: the half rule is not needed');
});

test('every IN.ITDEP rule names its official source on the Income Tax Department\'s site and the day it was checked; the registry takes each', () => {
  const rates = Object.fromEntries(GA_ITDEP_RULES.filter(r => r.rule_key.startsWith('IN.ITDEP.BLOCK.')).map(r => [r.rule_key.slice(15), r.params.rate]));
  assert.deepEqual(rates, { BUILDING_RES: 5, BUILDING: 10, BUILDING_TEMP: 40, FURNITURE: 10, PLANT: 15, MOTOR_CAR: 15, COMPUTERS: 40, INTANGIBLES: 25, ENERGY: 40 });
  // the build's own reading of 2026-11-20, and the income-tax research's of 2026-11-21 (the pages exactly as its report gives them)
  const research = ['IN.ITDEP.BLOCK.ENERGY', 'IN.ITDEP.COST'];
  for (const rule of GA_ITDEP_RULES) {
    if (research.includes(rule.rule_key)) {
      assert.match(rule.source_url, /^https:\/\/www\.incometaxindia\.gov\.in\/w\/(appendix-i-1|section-39-172)$/, rule.rule_key);
      assert.equal(rule.last_verified_on, '2026-11-21', rule.rule_key);
    } else {
      assert.match(rule.source_url, /^https:\/\/wm\.incometaxindia\.gov\.in\/w\/(section-33-180|appendix-i-1|rule-25-9)$/, rule.rule_key);
      assert.equal(rule.last_verified_on, '2026-11-20');
    }
    assert.equal(rule.source_kind, 'official');
    assert.equal(rule.effective_from, '2026-04-01');
    assert.equal(rule.area, 'other');
    const clean = gaCleanRuleProposal({ ...rule, params: { ...rule.params } });
    assert.equal(clean.rule_key, rule.rule_key);
  }
  assert.deepEqual(GA_ITDEP_RULES.find(r => r.rule_key === 'IN.ITDEP.HALF_RATE').params, { min_days: 180, factor_pct: 50 });
  for (const key of ['IN.ITDEP.ADDITIONAL', 'IN.ITDEP.CAP40', 'IN.ITDEP.BLOCK.ENERGY']) {
    assert.equal(GA_ITDEP_RULES.find(r => r.rule_key === key).confidence, 'needs_professional_confirmation', key);
  }
});

// ── The forms' checks ─────────────────────────────────────────────────────────────────────────────────────────────

test('a category: its code, its method\'s terms and its ledgers; an asset takes what it leaves out from its category', () => {
  const c = gaCleanCategory({ code: 'pm', name: 'Plant', method: 'slm', life_months: 180, salvage_pct: '5', asset_ledger_id: 1, expense_ledger_id: 3 });
  assert.deepEqual([c.code, c.method, c.life_months, c.rate, c.salvage_pct, c.accum_ledger_id], ['PM', 'slm', 180, null, '5', null]);
  assert.throws(() => gaCleanCategory({ ...c, method: 'wdv', rate: null }), e => e.body.field === 'rate');
  assert.throws(() => gaCleanCategory({ ...c, expense_ledger_id: null }), e => e.body.field === 'expense_ledger_id');
  const asset = gaCleanAsset({ name: 'Press (Demo)', purchase_date: '2026-04-10', put_to_use_date: '2026-04-20', cost_paise: 10_00_000_00 }, c);
  assert.deepEqual([asset.method, asset.life_months, asset.salvage_paise, asset.code], ['slm', 180, 50_000_00, null]);
  assert.throws(() => gaCleanAsset({ name: 'X', purchase_date: '2026-04-10', put_to_use_date: '2026-04-01', cost_paise: 100 }, c), /before it was bought/);
  assert.throws(() => gaCleanAsset({ name: 'X', purchase_date: '2026-04-10', cost_paise: 0 }, c), e => e.body.code === 'GA_BAD_AMOUNT');
  assert.throws(() => gaCleanAsset({ name: 'X', purchase_date: '2026-04-10', cost_paise: 100, dims: { dept: 4 } }, c), /dimension id to value id/);
});

// ── The migration and the router ──────────────────────────────────────────────────────────────────────────────────

const MIGRATION = read('../../supabase/migrations/20261120139500_ga_assets.sql');

test('the migration: its header, a short lock, idempotent DDL, and every table it makes with RLS, both revokes and the realtime ping', () => {
  assert.match(MIGRATION, /^-- GENERAL ACCOUNTING — Fixed assets/);
  assert.match(MIGRATION, /NOT applied to any remote database/);
  assert.match(MIGRATION, /^set local lock_timeout = '1s';$/m);
  const made = [...MIGRATION.matchAll(/^CREATE TABLE (IF NOT EXISTS )?(ga_\w+) \(/gm)];
  assert.ok(made.every(m => m[1]), 'every CREATE TABLE is IF NOT EXISTS');
  const tables = made.map(m => m[2]);
  assert.deepEqual([...tables].sort(), [...GA_ASSET_OWN_TABLES].sort(), 'the screens listen to exactly the tables it makes');
  assert.ok([...MIGRATION.matchAll(/^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/gm)].every(m => m[2]), 'every index IF NOT EXISTS');
  assert.doesNotMatch(MIGRATION, /DROP (TABLE|TRIGGER)/i);
  const realtime = MIGRATION.slice(MIGRATION.indexOf('-- Realtime'));
  for (const t of tables) {
    assert.match(MIGRATION, new RegExp(`^alter table ${t} enable row level security;$`, 'm'), `${t} RLS`);
    assert.ok(realtime.includes(`'${t}'`), `${t} in the realtime block`);
    const revokes = MIGRATION.match(/revoke all on table ([\s\S]*?) from (anon|authenticated);/g);
    assert.ok(revokes.length === 2 && revokes.every(rv => rv.includes(t)), `${t} revoked from both roles`);
  }
});

test('the migration: money never NaN, dates in the format, every row in its own book by composite keys', () => {
  for (const m of MIGRATION.matchAll(/^\s+(\w+) NUMERIC\(18,2\)([^\n]*)$/gm)) assert.match(m[2], /<> 'NaN'::numeric/, m[1]);
  for (const m of MIGRATION.matchAll(/^\s+(\w+(?:_date|_from|_to|_start))\s+TEXT([^\n]*)$/gm)) assert.match(m[2], /\^\[0-9\]\{4\}-/, m[1]);
  assert.match(MIGRATION, /FOREIGN KEY \(asset_id, book_id\) REFERENCES ga_assets \(id, book_id\)/);
  assert.match(MIGRATION, /FOREIGN KEY \(voucher_id, book_id\) REFERENCES ga_vouchers \(id, book_id\)/);
  assert.match(MIGRATION, /FOREIGN KEY \(category_id, book_id\) REFERENCES ga_asset_categories \(id, book_id\)/);
});

test('the router: every route at column 0 under /general-accounting/assets, gaRequire (or the row\'s book) before the transaction, gaMapDbError at the end', () => {
  const src = read('./routes/ga-assets.js');
  const heads = [...src.matchAll(/^r\.(get|post|put|delete)\('([^']+)'/gm)];
  assert.equal(heads.length, 25);
  heads.forEach((m, i) => {
    assert.match(m[2], /^\/general-accounting\/assets(\/|$)/, m[2]);
    const body = src.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : src.length);
    const guard = Math.min(...['gaRequire(', 'gaAssetsRowBook('].map(s => body.indexOf(s)).filter(n => n >= 0));
    const txAt = body.indexOf('tx(');
    assert.ok(Number.isFinite(guard), `${m[2]} asks who may`);
    assert.ok(txAt === -1 || guard < txAt, `${m[2]} asks before its transaction`);
    assert.match(body, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}\n\}\);/, `${m[2]} ends with gaMapDbError`);
  });
  assert.doesNotMatch(src, /nextNumber|gaSubmitVoucher|gaPostLocked/, 'nothing here mints a number');
});

test('the client code of the slice: no Object.hasOwn, no direct browser storage', () => {
  const files = ['../../client/src/lib/general-accounting/assets.js', '../../client/src/pages/general-accounting/Assets.jsx'];
  const dir = new URL('../../client/src/components/general-accounting/assets/', import.meta.url);
  let parts = [];
  try { parts = readdirSync(dir).filter(f => /\.jsx?$/.test(f)).map(f => `../../client/src/components/general-accounting/assets/${f}`); } catch { parts = []; }
  for (const rel of [...files, ...parts]) {
    let text = '';
    try { text = read(rel); } catch { continue; }
    assert.doesNotMatch(text, /Object\.hasOwn\(/, rel);
    assert.doesNotMatch(text, /window\.(localStorage|sessionStorage)|\blocalStorage\.|\bsessionStorage\./, rel);
  }
});
