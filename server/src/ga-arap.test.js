// Receivables and payables (S2, design 2026-11-20 §8.2), the pure half: the shared lib (lib/general-accounting/arap.js), the entry
// forms' arithmetic (ga-arap-build.js) against a made-up book, the post hooks' pure pieces, and the shape of the slice's routes and
// migration. No database: the real-database scenarios are ga-pg-arap.test.js.
//
//   cd server && node --test src/ga-arap.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  gaArapAddDays, gaArapBillOrder, gaArapBucketIndex, gaArapBucketLabels, gaArapBucketsOf, gaArapConfirmationText, gaArapDaysBetween, gaArapFyEnd,
  gaArapFyStart, gaArapInterest, gaArapItemsForm, gaArapLineValue, gaArapMailto, gaArapMoneyForm, gaArapPlanAuto, gaArapPlanPick, gaArapQtyE3,
  gaArapRaisedStatus, gaArapReminderText, gaArapSettledStatus, gaArapStateFromForm, gaArapTaxLists, gaArapTdsRuleOf, gaArapTdsSections, gaArapUnitRateE4,
  gaArapWaLink, gaArapWeekday, GA_ARAP_KINDS,
} from '../../client/src/lib/general-accounting/arap.js';
import { gaToPaiseTyped } from '../../client/src/lib/general-accounting/money.js';
import { gaAdvanceOf } from '../../client/src/lib/general-accounting/compliance.js';
import { gaArapAdvanceShare, gaArapBuild, gaArapCleanForm, gaArapGstRuleFor, gaArapSpecOf, gaInclusiveTax } from './ga-arap-build.js';
import { gaAfterPost, gaAfterReverse, gaArapBillKind, gaArapPartyCte, gaArapRaises, GA_ARAP_PARTY_GROUP_NAMES } from './ga-post-hooks.js';
import { gaArapDemoGstin, gaArapMsmeOf, GA_ARAP_DEMO_PARTIES } from './ga-arap.js';
import { gaIsGstin } from './ga-tax-in.js';
import { GA_PARTY_GROUPS } from './ga-groups.js';
import { gaCleanTaxes } from './ga-vouchers.js';
import { gaBalanceProblem } from './ga-rules.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

// ── The shared lib ───────────────────────────────────────────────────────────────────────────────────────────────────

test('dates: days added and between, the weekday, the financial year a day is in', () => {
  assert.equal(gaArapAddDays('2027-01-05', 30), '2027-02-04');
  assert.equal(gaArapAddDays('2027-02-27', 2), '2027-03-01');
  assert.equal(gaArapAddDays('2027-02-30', 1), null);
  assert.equal(gaArapDaysBetween('2027-02-04', '2027-03-31'), 55);
  assert.equal(gaArapDaysBetween('2027-03-31', '2027-02-04'), -55);
  assert.equal(gaArapWeekday('2027-01-05'), 'Tuesday');
  assert.deepEqual([gaArapFyStart('2027-01-05'), gaArapFyEnd('2027-01-05'), gaArapFyStart('2026-04-01'), gaArapFyEnd('2026-04-01')],
    ['2026-04-01', '2027-03-31', '2026-04-01', '2027-03-31']);
});

test('Auto settles the oldest first: due date, then bill date, then ref; a short payment leaves the last bill part paid', () => {
  const bills = [
    { id: 3, due_date: '2027-02-01', bill_date: '2027-01-02', bill_ref: 'B', outstanding_paise: 500 },
    { id: 1, due_date: '2027-02-01', bill_date: '2027-01-01', bill_ref: 'C', outstanding_paise: 300 },
    { id: 2, due_date: null, bill_date: '2026-12-01', bill_ref: 'A', outstanding_paise: 900 },
    { id: 4, due_date: '2027-01-15', bill_date: '2027-01-01', bill_ref: 'D', outstanding_paise: 0 },
  ];
  assert.deepEqual([...bills].sort(gaArapBillOrder).map(b => b.id), [4, 1, 3, 2]);
  assert.deepEqual(gaArapPlanAuto(700, bills), { allocations: [{ bill_id: 1, amount_paise: 300 }, { bill_id: 3, amount_paise: 400 }], left_paise: 0 });
  assert.deepEqual(gaArapPlanAuto(2000, bills).left_paise, 300, 'more than is owed stays on account');
});

test('Pick trims to what a bill owes and to the money there is, never refuses, and skips a bill it may not settle', () => {
  const bills = new Map([[1, { id: 1, outstanding_paise: 1000 }], [2, { id: 2, outstanding_paise: 500 }]]);
  const plan = gaArapPlanPick(1200, [{ bill_id: 1, amount_paise: 1500 }, { bill_id: 9, amount_paise: 10 }, { bill_id: 2, amount_paise: 500 }], bills);
  assert.deepEqual(plan.allocations, [{ bill_id: 1, amount_paise: 1000 }, { bill_id: 2, amount_paise: 200 }]);
  assert.deepEqual(plan.trimmed.map(t => [t.bill_id, t.why]), [[1, 'bill_owes_less'], [2, 'money_ran_out']]);
  assert.deepEqual(plan.skipped, [{ bill_id: 9, why: 'not_open' }]);
  assert.equal(plan.left_paise, 0);
});

test('aging buckets as a person writes them, their labels, and where a number of days falls', () => {
  for (const text of ['30, 60, 90', '0-30,31-60,61-90,90+', '0–30, 31–60, 61–90, 91+', [30, 60, 90], '', null]) {
    assert.deepEqual(gaArapBucketsOf(text), { limits: [30, 60, 90] }, JSON.stringify(text));
  }
  assert.deepEqual(gaArapBucketsOf('0-15,16-45,46+').limits, [15, 45]);
  assert.deepEqual(gaArapBucketsOf('0-30, 60+').limits, [30, 59], 'a gap before the open bucket becomes a bucket');
  assert.match(gaArapBucketsOf('60, 30').problem, /must end after the one before/);
  assert.match(gaArapBucketsOf('soon').problem, /isn't a bucket/);
  assert.deepEqual(gaArapBucketLabels([30, 60, 90]), ['0–30', '31–60', '61–90', 'Over 90']);
  assert.deepEqual([0, 30, 31, 90, 91, 400].map(d => gaArapBucketIndex(d, [30, 60, 90])), [0, 0, 1, 2, 3, 3]);
});

test('interest: simple on a 365-day year, compounded by whole periods with the rest simple, all in whole paise', () => {
  assert.equal(gaArapInterest({ principal_paise: 10000000, rate: 18, days: 365 }), 1800000);
  assert.equal(gaArapInterest({ principal_paise: 10000000, rate: '18', days: 30 }), 147945);   // ₹1,00,000 × 18% × 30/365 = ₹1,479.45
  // twelve months at 1%, each rounded to the paisa as it is added: ₹12,682.51 (the unrounded (1.01)^12 − 1 is ₹12,682.50…)
  assert.equal(gaArapInterest({ principal_paise: 10000000, rate: 12, days: 365, basis: 'compound', compounding: 'monthly' }), 1268251);
  assert.equal(gaArapInterest({ principal_paise: 10000000, rate: 12, days: 365, basis: 'compound', compounding: 'yearly' }), 1200000);
  const c = gaArapInterest({ principal_paise: 10000000, rate: 24, days: 55, basis: 'compound', compounding: 'monthly' });
  assert.ok(c > gaArapInterest({ principal_paise: 10000000, rate: 24, days: 55 }));
  assert.equal(gaArapInterest({ principal_paise: 500, rate: 18, days: 0 }), 0);
  assert.equal(gaArapInterest({ principal_paise: 500, rate: 'x', days: 4 }), null);
});

test('quantities and rates: read exactly, and quantity × rate rounded half up once', () => {
  assert.deepEqual([gaArapQtyE3('2,500'), gaArapQtyE3('12.5'), gaArapQtyE3('1.2345'), gaArapUnitRateE4('2.375'), gaArapUnitRateE4('2.37555')], [2500000, 12500, null, 23750, null]);
  assert.equal(gaArapLineValue('2500', '2.375'), 593750);
  assert.equal(gaArapLineValue('3', '0.3333'), 100, '0.9999 rupees is 99.99 paise, half up to 100');
  assert.equal(gaArapLineValue('1', 'x'), null);
});

test('the words for a row, and the letters: reminder and balance confirmation, with links that send nothing', () => {
  assert.equal(gaArapRaisedStatus({ status: 'posted', outstanding_paise: 10, total_paise: 10, due_date: '2027-01-01' }, '2027-02-01').key, 'overdue');
  assert.equal(gaArapRaisedStatus({ status: 'posted', outstanding_paise: 5, total_paise: 10, due_date: '2027-03-01' }, '2027-02-01').key, 'part');
  assert.equal(gaArapRaisedStatus({ status: 'posted', outstanding_paise: 0, total_paise: 10 }, '2027-02-01').key, 'settled');
  assert.equal(gaArapSettledStatus({ status: 'posted', on_account_paise: 10, allocated_paise: 0 }).key, 'on_account');
  assert.equal(gaArapSettledStatus({ status: 'submitted' }).label, 'Waiting approval');
  const r = gaArapReminderText({ party: 'Northwind Remedies Pvt Ltd (Demo)', from: 'Demo Book', asOn: '2027-03-31', total_paise: 7932800,
    bills: [{ bill_ref: 'CI-SV-2627-0001', bill_date: '2027-01-05', due_date: '2027-02-04', outstanding_paise: 7932800, days_overdue: 55 }] });
  assert.match(r.subject, /₹79,328\.00 overdue as on 31-03-2027/);
  assert.match(r.body, /CI-SV-2627-0001 dated 05-01-2027, due 04-02-2027: ₹79,328\.00 \(55 days overdue\)/);
  const c = gaArapConfirmationText({ party: 'Greyleaf Boards Pvt Ltd (Demo)', from: 'Demo Book', asOn: '2027-03-31', balance_paise: -2500000 });
  assert.match(c.body, /is ₹25,000\.00 Cr \(due to you\)/);
  assert.equal(gaArapWaLink('+91 98765 00000', 'Hi there'), 'https://wa.me/919876500000?text=Hi%20there');
  assert.equal(gaArapWaLink(null, 'x'), 'https://wa.me/?text=x', 'no phone: the person picks the chat');
  assert.equal(gaArapMailto('a@b.in', 'S', 'B o'), 'mailto:a@b.in?subject=S&body=B%20o');
  assert.equal(gaArapMailto('not an address', 'S', 'B'), 'mailto:?subject=S&body=B');
});

test('the forms the screens send: amounts typed read to paise, an unreadable one named, and a saved form reopened as typed', () => {
  const { form, bad } = gaArapItemsForm({
    party_ledger_id: 4, date: '2027-01-05', lines: [
      { ledger_id: 9, description: 'Carton', hsn_sac: '4819 20', qty: '100', rate: '2.5', amount_text: '', tax_type: 'taxable', gst_rate: '', rate_confirmed: false },
      { ledger_id: null, description: '', hsn_sac: '', qty: '', rate: '', amount_text: '' },
      { ledger_id: 9, description: 'Die', qty: '', rate: '', amount_text: '1,250.50', tax_type: 'taxable', gst_rate: '18', rate_confirmed: true },
      { ledger_id: 9, amount_text: '12.345' },
    ], tds: { apply: true, base_text: '' }, round_off: true,
  }, gaToPaiseTyped);
  assert.deepEqual(form.lines.map(l => [l.hsn_sac, l.qty, l.rate, l.amount_paise, l.gst_rate]), [['481920', '100', '2.5', null, null], [null, null, null, 125050, '18'], [null, null, null, null, null]]);
  assert.deepEqual(bad, ['lines[3].amount_paise']);
  assert.deepEqual(form.tds, { apply: true, rule_id: null, use_certificate: true, base_paise: null });
  const money = gaArapMoneyForm('receipt', { party_ledger_id: 4, date: '2027-01-20', bank_ledger_id: 2, amount_text: '1,000', settlement: { mode: 'pick', picks: { 7: '600', 8: '' } },
    tds_on: true, tds_text: '10' }, gaToPaiseTyped);
  assert.deepEqual([money.form.amount_paise, money.form.settlement, money.form.tds_paise], [100000, { mode: 'pick', bills: [{ bill_id: 7, amount_paise: 60000 }] }, 1000]);
  const again = gaArapStateFromForm('receipt', gaArapCleanForm('receipt', money.form), p => (p / 100).toFixed(2));
  assert.deepEqual([again.amount_text, again.settlement.picks, again.tds_text], ['1000.00', { 7: '600.00' }, '10.00']);
  assert.deepEqual(Object.keys(GA_ARAP_KINDS), ['sales_invoice', 'credit_note', 'debit_note', 'receipt', 'purchase_bill', 'vendor_debit_note', 'payment']);
});

// ── The build, against a made-up book ────────────────────────────────────────────────────────────────────────────────

const ledger = (id, name, extra = {}) => [id, { id, name, active: true, manual_entry: true, side: null, is_bank_cash: false, default_dims: {}, tags: [], ...extra }];
const rule = (id, area, rule_key, params, from = '2025-09-22', extra = {}) => ({ id, area, rule_key, version: 1, params, effective_from: from, effective_to: null, status: 'active', title: rule_key, ...extra });
function ctxOf(overrides = {}) {
  return {
    date: '2027-01-05',
    book: { id: 1, state_code: '03' },
    ledgers: new Map([
      ledger(1, 'Northwind (Demo)', { side: 'receivable', gstin: '02AAACN1234Q1ZM', state_code: '02', credit_days: 30, credit_limit_paise: 5000000 }),
      ledger(2, 'Bluepeak (Demo)', { side: 'receivable', gstin: '03AAKFB5678R1ZQ', state_code: '03' }),
      ledger(3, 'Walk-in (Demo)', { side: 'receivable' }),
      ledger(4, 'Roadways (Demo)', { side: 'payable', gstin: '03ABQPR2468M1Z1', tds_rule_key: 'IN.TDS.393.CONTRACT', credit_days: 15 }),
      ledger(5, 'No PAN (Demo)', { side: 'payable' }),
      ledger(10, 'Sales (Demo)'), ledger(11, 'Freight (Demo)'), ledger(12, 'Round Off (Demo)'),
      ledger(20, 'Bank (Demo)', { is_bank_cash: true }),
      ledger(30, 'Output CGST'), ledger(31, 'Output SGST'), ledger(32, 'Output IGST'), ledger(33, 'Input CGST'), ledger(34, 'Input SGST'),
      ledger(35, 'Input IGST'), ledger(36, 'RCM payable'), ledger(37, 'TDS payable'), ledger(38, 'TDS receivable'), ledger(39, 'TCS payable'),
      ledger(40, 'GST on advances'),
    ]),
    taxLedgers: { output_cgst: 30, output_sgst: 31, output_igst: 32, input_cgst: 33, input_sgst: 34, input_igst: 35, rcm_payable: 36, tds_payable: 37, tds_receivable: 38, tcs_payable: 39 },
    roundOffLedgerId: 12,
    rules: {
      gst: [rule(100, 'gst_rate', 'IN.GST.RATE.4819', { hsn_prefixes: ['481910', '481920'], rate: 5 }), rule(101, 'gst_rate', 'IN.GST.RATE.48', { hsn_prefixes: ['48'], rate: 18 })],
      tds: [rule(200, 'tds_rate', 'IN.TDS.393.CONTRACT', { section: '393(1)', table_item: '6(i)', rates: { individual_huf: 1, company: 2, firm: 2, other: 2, no_pan: 20 }, threshold_single: 30000, threshold_aggregate: 100000 }, '2026-04-01')],
      tcs: [rule(300, 'tcs_rate', 'IN.TCS.SCRAP', { rate: 1, hsn_prefixes: ['4707'] }, '2026-04-01')],
    },
    certificates: [],
    party: { balance_paise: 4900000, open_bills: [], on_account_paise: 0, tds_ytd: {}, bill_refs: new Set(), credit_days: 30, msme: { is_msme: false } },
    against: null,
    ...overrides,
  };
}
const build = (kind, form, ctx = ctxOf()) => gaArapBuild(kind, gaArapCleanForm(kind, form), ctx);
const sides = b => b.lines.map(l => [l.role, l.ledger_id, l.debit_paise, l.credit_paise]);
const balanced = b => assert.equal(gaBalanceProblem(b.lines), null, JSON.stringify(sides(b)));

test('the GST rule for an HSN: the longest prefix in force wins; a rule out of its window, or proposed, is no rule', () => {
  const rules = [rule(1, 'gst_rate', 'A', { hsn_prefixes: ['48'], rate: 18 }), rule(2, 'gst_rate', 'B', { hsn_prefixes: ['481920'], rate: 5 }),
    rule(3, 'gst_rate', 'C', { hsn_prefixes: ['4819'], rate: 12 }, '2025-04-01', { effective_to: '2025-09-21' }),
    rule(4, 'gst_rate', 'D', { hsn: '4810', rate: 18 }), rule(5, 'gst_rate', 'E', { hsn_prefixes: ['4811'], rate: 'x' }),
    rule(6, 'gst_rate', 'F', { hsn_prefixes: ['4812'], rate: 28 }, '2025-01-01', { status: 'proposed' })];
  assert.equal(gaArapGstRuleFor(rules, '48192010', '2027-01-05').rule.rule_key, 'B');
  assert.equal(gaArapGstRuleFor(rules, '48192010', '2025-06-01').rule.rule_key, 'C', 'before the 5% rule, the 12% one was in force, and 4819 is longer than 48');
  assert.equal(gaArapGstRuleFor(rules, '48192010', '2025-04-15').rate_e4, 120000);
  assert.equal(gaArapGstRuleFor(rules, '48101000', '2027-01-05').rate_e4, 180000);
  assert.equal(gaArapGstRuleFor(rules, '48110000', '2027-01-05').rule.rule_key, 'A', 'a rule whose rate cannot be read is passed over');
  assert.equal(gaArapGstRuleFor(rules, '48120000', '2027-01-05').rule.rule_key, 'A', 'a proposed rule never drives anything');
  assert.equal(gaArapGstRuleFor(rules, '39232990', '2027-01-05'), null);
});

test('a sales invoice: IGST between states, CGST and SGST within one with the odd paisa to CGST, rounded to the rupee, Tally\'s line order', () => {
  const inter = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', qty: '25000', rate: '2.35' }] });
  assert.deepEqual(inter.problems, []);
  balanced(inter);
  assert.deepEqual(sides(inter), [['party', 1, 6168800, 0], ['item', 10, 0, 5875000], ['tax', 32, 0, 293750], ['round_off', 12, 0, 50]]);
  assert.deepEqual([inter.totals.intra, inter.totals.supply, inter.taxes[0].line_no, inter.taxes[0].rule_id, inter.lines[0].due_date], [false, 'b2b', 2, 100, '2027-02-04']);
  assert.ok(inter.warnings.some(w => w.kind === 'credit_limit'), 'over the limit: warned');
  const intra = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 1010 }], round_off: false });
  assert.deepEqual(sides(intra), [['party', 2, 1061, 0], ['item', 10, 0, 1010], ['tax', 30, 0, 26], ['tax', 31, 0, 25]]);
  const specs = gaArapSpecOf(1, intra, null);
  assert.deepEqual(gaCleanTaxes(specs.taxes, specs.lines.length).map(t => [t.cgst, t.sgst, t.igst]), [[26, 25, 0]], 'the tax rows are what gaCreateTaxedDraft takes');
  assert.ok(!specs.lines.some(l => 'role' in l || 'key' in l));
});

test('the rate: no active rule needs a picked and confirmed rate; a rate against the rule needs confirming; nothing is written in', () => {
  let b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '39232990', amount_paise: 1000 }] });
  assert.equal(b.problems[0].field, 'lines[0].gst_rate');
  assert.match(b.problems[0].message, /No active rule for HSN 39232990 — pick the rate and confirm it/);
  b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '39232990', amount_paise: 1000, gst_rate: 18, rate_confirmed: true }] });
  assert.deepEqual([b.problems.length, b.taxes[0].rule_id, b.taxes[0].rate], [0, null, '18.0000']);
  b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 1000, gst_rate: 12 }] });
  assert.match(b.problems[0].message, /says 5%.*confirm 12%/);
  b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, tax_type: 'exempt', amount_paise: 1000 }] });
  assert.deepEqual([b.problems.length, b.taxes[0].supply_type, b.totals.tax_paise], [0, 'exempt', 0]);
});

test('a buyer with no GSTIN is B2C, its place of supply the book\'s when none is known; an export under LUT carries no tax', () => {
  const b = build('sales_invoice', { party_ledger_id: 3, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 10000 }] });
  assert.deepEqual([b.taxes[0].supply_type, b.taxes[0].place_of_supply, b.totals.intra], ['b2c', '03', true]);
  assert.ok(b.warnings.some(w => w.kind === 'place_of_supply_assumed'));
  const ex = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-05', supply_type: 'export', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 10000 }] });
  assert.deepEqual([ex.totals.igst_paise, ex.taxes[0].place_of_supply, ex.taxes[0].supply_type], [0, '96', 'export']);
  assert.ok(ex.warnings.some(w => w.kind === 'zero_rated'));
  const paid = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-05', supply_type: 'sez', export_with_tax: true, lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 10000 }] });
  assert.equal(paid.totals.igst_paise, 500);
});

test('TCS only when a rule is applied, on the invoice value; a missing tax ledger is said, never guessed', () => {
  let b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '47079000', amount_paise: 100000, gst_rate: 5, rate_confirmed: true }] });
  assert.ok(b.warnings.some(w => w.kind === 'tcs_suggested'));
  b = build('sales_invoice', { party_ledger_id: 2, date: '2027-01-05', tcs: { apply: true, rule_id: 300 }, lines: [{ ledger_id: 10, hsn_sac: '47079000', amount_paise: 100000, gst_rate: 5, rate_confirmed: true }] });
  balanced(b);
  assert.equal(b.totals.tcs_paise, 1050, '1% of ₹1,050');
  assert.equal(b.taxes.find(t => t.tax_kind === 'tcs').withheld_paise, 1050);
  const noLedger = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 1000 }] },
    ctxOf({ taxLedgers: { output_cgst: 30, output_sgst: 31 } }));
  assert.match(noLedger.problems[0].message, /No ledger has the tax role Output IGST/);
});

test('a purchase bill under reverse charge with TDS on a contractor: input tax and RCM payable, the vendor credited net, the section from the rule', () => {
  const b = build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'RRT/045', bill_date: '2027-01-09', reverse_charge: true,
    lines: [{ ledger_id: 11, hsn_sac: '996511', amount_paise: 4200000, gst_rate: 5, rate_confirmed: true }], tds: { apply: true } });
  assert.deepEqual(b.problems, []);
  balanced(b);
  assert.deepEqual(sides(b), [['party', 4, 0, 4158000], ['item', 11, 4200000, 0], ['tax', 33, 105000, 0], ['tax', 34, 105000, 0], ['tax', 36, 0, 210000], ['tds', 37, 0, 42000]]);
  const tds = b.taxes.find(t => t.tax_kind === 'tds');
  assert.deepEqual([tds.rate, tds.deductee_kind, tds.section_code, tds.line_no], ['1.0000', 'individual_huf', '393(1) 6(i)', 6]);
  assert.deepEqual([b.lines[0].bill_ref, b.lines[0].bill_date, b.lines[0].due_date], ['RRT/045', '2027-01-09', '2027-01-24']);
  // ineligible credit is cost; no PAN is the no-PAN rate
  const lost = build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'X1', lines: [{ ledger_id: 11, hsn_sac: '4810', amount_paise: 10000, itc: 'blocked' }] });
  assert.deepEqual(sides(lost), [['party', 4, 0, 11800], ['item', 11, 11800, 0]]);
  const nopan = build('purchase_bill', { party_ledger_id: 5, date: '2027-01-10', bill_ref: 'N1', lines: [{ ledger_id: 11, tax_type: 'non_gst', amount_paise: 5000000 }], tds: { apply: true, rule_id: 200 } });
  assert.equal(nopan.totals.tds_paise, 1000000);
  assert.ok(nopan.warnings.some(w => w.kind === 'tds_no_pan'));
  assert.match(build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', lines: [{ ledger_id: 11, tax_type: 'nil', amount_paise: 100 }] }).problems[0].message, /vendor's bill number/);
});

test('a lower-deduction certificate covers what is left of its limit, the rest at the rule\'s rate; below the thresholds is said, not refused', () => {
  const cert = { id: 9, ledger_id: 4, rule_key: 'IN.TDS.393.CONTRACT', certificate_no: 'LDC-1', rate_e4: 5000, active: true, valid_from: '2026-04-01', valid_to: '2027-03-31', amount_limit_paise: 5000000, consumed_paise: 2000000 };
  const b = build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'C1', lines: [{ ledger_id: 11, tax_type: 'exempt', amount_paise: 4000000 }], tds: { apply: true } }, ctxOf({ certificates: [cert] }));
  assert.deepEqual(b.taxes.filter(t => t.tax_kind === 'tds').map(t => [t.taxable_value_paise, t.rate, t.withheld_paise]), [[3000000, '0.5000', 15000], [1000000, '1.0000', 10000]]);
  assert.deepEqual(b.certificate, { id: 9, base_paise: 3000000 });
  const small = build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'S1', lines: [{ ledger_id: 11, tax_type: 'exempt', amount_paise: 1000000 }], tds: { apply: true } });
  assert.ok(small.warnings.some(w => w.kind === 'tds_below_threshold'));
  assert.equal(small.totals.tds_paise, 10000, 'still deducted when asked: the choice is the person\'s');
});

test('a receipt: the customer\'s TDS to TDS receivable, Pick trimmed in the preview, an advance for services with its GST inside it', () => {
  const ctx = ctxOf({ party: { balance_paise: 0, open_bills: [{ id: 7, bill_ref: 'INV-7', outstanding_paise: 50000 }], on_account_paise: 0, tds_ytd: {}, bill_refs: new Set(), msme: {} } });
  const r = build('receipt', { party_ledger_id: 2, date: '2027-01-20', bank_ledger_id: 20, amount_paise: 99000, tds_paise: 1000, tds_base_paise: 100000,
    settlement: { mode: 'pick', bills: [{ bill_id: 7, amount_paise: 100000 }] } }, ctx);
  balanced(r);
  assert.deepEqual(sides(r), [['bank', 20, 99000, 0], ['tds', 38, 1000, 0], ['party', 2, 0, 100000]]);
  assert.deepEqual(r.allocation_plan, { mode: 'pick', bills: [{ bill_id: 7, amount_paise: 100000 }] });
  assert.ok(r.warnings.some(w => w.kind === 'pick_trimmed') && r.warnings.some(w => w.kind === 'pick_left'));
  assert.equal(r.taxes[0].rate, '1.0000');
  const adv = build('receipt', { party_ledger_id: 2, date: '2027-01-20', bank_ledger_id: 20, amount_paise: 118000, settlement: { mode: 'advance' },
    advance_gst: { apply: true, hsn_sac: '998912', gst_rate: 18, rate_confirmed: true, adjust_ledger_id: 40 } });
  balanced(adv);
  assert.deepEqual(sides(adv), [['bank', 20, 118000, 0], ['party', 2, 0, 118000], ['advance_gst', 40, 18000, 0], ['tax', 30, 0, 9000], ['tax', 31, 0, 9000]]);
  assert.equal(adv.allocation_plan, null);
  assert.equal(gaInclusiveTax(118000, 180000), 18000);
  assert.equal(gaInclusiveTax(100, 180000), 15, '15.25 paise, half up');
});

// The Compliance slice's follow-up (GSTR-1 Table 11B): an invoice that takes an advance's money moves the advance's GST back from the
// GST-on-advances ledger, in the share of the money it takes, and says so on a tax row of its own.
test('an invoice set against an advance moves its GST back: Dr output tax, Cr GST on advances, a Table 11B row; two invoices move it all', () => {
  const advance = { voucher_id: 50, voucher_date: '2027-01-20', number: 'CI-RV-2627-0005', left_paise: 118000, gst: {
    tax_paise: 18000, cgst_paise: 9000, sgst_paise: 9000, igst_paise: 0, rate: '18.0000', hsn_sac: '998912', rule_id: null, rule_key: null,
    place_of_supply: '03', supply_type: 'b2b', party_gstin: '03AAKFB5678R1ZQ', advance_paise: 118000, adjust_ledger_id: 40 } };
  const plain = { voucher_id: 49, voucher_date: '2027-01-10', number: 'CI-RV-2627-0004', left_paise: 2000, gst: null };
  const position = credits => ({ party: { balance_paise: 0, open_bills: [], credits, on_account_paise: credits.reduce((x, c) => x + c.left_paise, 0),
    tds_ytd: {}, bill_refs: new Set(), msme: {} } });
  const invoice = (amount, credits, adjust = true) => build('sales_invoice', { party_ledger_id: 2, date: '2027-02-05', round_off: false, adjust_on_account: adjust,
    lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: amount }] }, ctxOf(position(credits)));
  // 50,000 at 5% within the state: 52,500 for the party. The older advance with no GST goes first (2,000), the GST one gives the rest.
  const first = invoice(50000, [plain, advance]);
  assert.deepEqual(first.problems, []);
  balanced(first);
  const take = 52500 - 2000;
  const tax = gaArapAdvanceShare(18000, take, 118000);
  assert.equal(tax, 7703, '18,000 × 50,500 / 1,18,000 = 7,703.39, half up');
  assert.deepEqual(sides(first), [['party', 2, 52500, 0], ['item', 10, 0, 50000], ['tax', 30, 0, 1250], ['tax', 31, 0, 1250],
    ['tax', 30, 3852, 0], ['tax', 31, 3851, 0], ['advance_gst', 40, 0, 7703]]);
  const row = first.taxes.find(t => t.section_code === 'advance_adjustment');
  assert.deepEqual([row.taxable_value_paise, row.cgst_paise, row.sgst_paise, row.igst_paise, row.rate, row.place_of_supply, row.hsn_sac, row.line_no],
    [take - tax, 3852, 3851, 0, '18.0000', '03', '998912', 7], 'the advance taken less its GST, the GST, the rate, the place of supply, on its own line');
  assert.equal(gaAdvanceOf(row), 'adjusted', 'the GSTR-1 working reads it as Table 11B');
  assert.equal(gaAdvanceOf(first.taxes.find(t => t.section_code !== 'advance_adjustment')), null, 'and the invoice\'s own row as a supply');
  assert.ok(first.warnings.some(w => w.kind === 'advance_gst_adjusted'));
  const specs = gaArapSpecOf(1, first, null);
  assert.equal(gaCleanTaxes(specs.taxes, specs.lines.length).length, 2, 'the rows are what gaCreateTaxedDraft takes');
  // the next invoice takes what is left: the two shares add up to the advance's GST exactly
  const rest = { ...advance, left_paise: 118000 - take };
  const second = invoice(90000, [rest]);
  balanced(second);
  const back = second.taxes.find(t => t.section_code === 'advance_adjustment');
  assert.equal(tax + back.cgst_paise + back.sgst_paise, 18000);
  assert.equal(back.taxable_value_paise + back.cgst_paise + back.sgst_paise, 118000 - take, 'it takes all that was left');
  // without Adjust money on account nothing is taken, so nothing moves; an advance whose GST ledger is not known is said, not guessed
  assert.ok(!invoice(50000, [advance], false).taxes.some(t => t.section_code === 'advance_adjustment'));
  const unknown = invoice(50000, [{ ...advance, gst: { ...advance.gst, adjust_ledger_id: null } }]);
  assert.ok(!unknown.taxes.some(t => t.section_code === 'advance_adjustment') && unknown.warnings.some(w => w.kind === 'advance_gst_unknown'));
  // between states the advance's IGST comes back as IGST
  const igst = invoice(50000, [{ ...advance, gst: { ...advance.gst, cgst_paise: 0, sgst_paise: 0, igst_paise: 18000, place_of_supply: '02' } }]);
  balanced(igst);
  assert.deepEqual(igst.lines.filter(l => l.debit_paise > 0 && l.ledger_id === 32).map(l => l.debit_paise), [gaArapAdvanceShare(18000, 52500, 118000)]);
});

test('a payment with TDS on an advance; a credit note picks the invoice it is against; a party of the wrong side is refused', () => {
  const p = build('payment', { party_ledger_id: 4, date: '2027-02-08', bank_ledger_id: 20, amount_paise: 5000000, settlement: { mode: 'advance' }, tds: { apply: true } });
  balanced(p);
  assert.deepEqual(sides(p), [['party', 4, 5000000, 0], ['bank', 20, 0, 4950000], ['tds', 37, 0, 50000]]);
  const against = { id: 50, number: 'CI-SV-2627-0009', voucher_type: 'sales', status: 'posted', reversed: false, party_ledger_id: 2, place_of_supply: '03',
    bills: [{ id: 77, bill_ref: 'CI-SV-2627-0009', status: 'open', outstanding_paise: 4725000 }], bill_ref: 'CI-SV-2627-0009', tds_paise: 0 };
  const cn = build('credit_note', { party_ledger_id: 2, date: '2027-01-16', against_voucher_id: 50, lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 150000 }] }, ctxOf({ against }));
  balanced(cn);
  assert.deepEqual(cn.allocation_plan, { mode: 'pick', bills: [{ bill_id: 77, amount_paise: 157500 }] });
  assert.deepEqual(sides(cn), [['party', 2, 0, 157500], ['item', 10, 150000, 0], ['tax', 30, 3750, 0], ['tax', 31, 3750, 0]]);
  assert.equal(cn.lines[0].bill_ref, 'CI-SV-2627-0009');
  const wrong = build('receipt', { party_ledger_id: 4, date: '2027-01-20', bank_ledger_id: 20, amount_paise: 100 });
  assert.match(wrong.problems[0].message, /vendor's ledger; a receipt is for a customer/);
  assert.throws(() => gaArapCleanForm('sales_invoice', { lines: 'many' }), e => e.status === 400);
  assert.throws(() => gaArapCleanForm('nonsense', {}), e => e.body.field === 'kind');
});

test('the tax rows as the Compliance slice\'s returns read them: positive figures, a purchase\'s reference its bill number, every TDS row its rule and kind', () => {
  const MONEY = ['taxable_value_paise', 'cgst_paise', 'sgst_paise', 'igst_paise', 'withheld_paise'];
  const positive = (b, what) => {
    assert.ok(b.taxes.length > 0, `${what} has tax rows`);
    for (const t of b.taxes) for (const k of MONEY) assert.ok(t[k] == null || t[k] >= 0, `${what}: ${t.tax_kind} ${k} = ${t[k]}`);
  };
  const ctx = ctxOf({ book: { id: 1, state_code: '03', pan: 'AAACC1234F' } });   // the business itself: a company
  // A sale and a credit note against it: outward, positive; the voucher type says the note takes away.
  const inv = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 100000 }] }, ctx);
  positive(inv, 'a sales invoice');
  assert.deepEqual(['direction', 'party_gstin', 'place_of_supply', 'supply_type', 'hsn_sac'].map(k => inv.taxes[0][k]), ['outward', '02AAACN1234Q1ZM', '02', 'b2b', '48192010']);
  const sold = { id: 50, number: 'CI-SV-2627-0009', voucher_type: 'sales', status: 'posted', reversed: false, party_ledger_id: 2, place_of_supply: '03',
    bills: [{ id: 77, bill_ref: 'CI-SV-2627-0009', status: 'open', outstanding_paise: 105000 }], bill_ref: 'CI-SV-2627-0009', tds_paise: 0 };
  const cn = build('credit_note', { party_ledger_id: 2, date: '2027-01-16', against_voucher_id: 50, lines: [{ ledger_id: 10, hsn_sac: '48192010', amount_paise: 10000 }] }, { ...ctx, against: sold });
  positive(cn, 'a credit note');
  assert.deepEqual([cn.voucher_type, cn.taxes[0].direction], ['credit_note', 'outward']);
  // A purchase bill: inward, its ITC and reverse charge said; its reference the vendor's bill number, whatever else was typed.
  const bill = build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'RRT/045', bill_date: '2027-01-09', reference: 'GRN 12',
    lines: [{ ledger_id: 11, hsn_sac: '996511', amount_paise: 100000, gst_rate: 5, rate_confirmed: true }] }, ctx);
  positive(bill, 'a purchase bill');
  assert.deepEqual([bill.reference, bill.lines[0].bill_ref, bill.lines[0].bill_date], ['RRT/045', 'RRT/045', '2027-01-09']);
  assert.ok(bill.warnings.some(w => w.kind === 'reference_is_bill_no'));
  assert.deepEqual(['direction', 'itc_eligibility', 'reverse_charge', 'party_gstin'].map(k => bill.taxes[0][k]), ['inward', 'eligible', false, '03ABQPR2468M1Z1']);
  assert.equal(build('purchase_bill', { party_ledger_id: 4, date: '2027-01-10', bill_ref: 'RRT/046', lines: [{ ledger_id: 11, tax_type: 'nil', amount_paise: 100 }] }, ctx).reference, 'RRT/046');
  // A debit note to the vendor (a purchase return): inward and positive; the type debit_note says it takes credit away.
  const bought = { id: 60, number: 'CI-PB-2627-0003', voucher_type: 'purchase', status: 'posted', reversed: false, party_ledger_id: 4, place_of_supply: '03',
    bills: [{ id: 88, bill_ref: 'RRT/045', status: 'open', outstanding_paise: 105000 }], bill_ref: 'RRT/045', tds_paise: 0 };
  const dn = build('vendor_debit_note', { party_ledger_id: 4, date: '2027-01-20', against_voucher_id: 60, reference: 'RRT/CN/7',
    lines: [{ ledger_id: 11, hsn_sac: '996511', amount_paise: 10000, gst_rate: 5, rate_confirmed: true }] }, { ...ctx, against: bought });
  positive(dn, 'a debit note to a vendor');
  assert.deepEqual([dn.voucher_type, dn.reference, dn.taxes[0].direction, dn.taxes[0].itc_eligibility], ['debit_note', 'RRT/CN/7', 'inward', 'eligible']);
  // TDS: the rule's key and section, the PAN, the kind the rate was worked out for ('other' without a PAN), the base and the amount.
  const nopan = build('purchase_bill', { party_ledger_id: 5, date: '2027-01-10', bill_ref: 'N1', lines: [{ ledger_id: 11, tax_type: 'non_gst', amount_paise: 5000000 }], tds: { apply: true, rule_id: 200 } }, ctx);
  const t1 = nopan.taxes.find(t => t.tax_kind === 'tds');
  assert.deepEqual([t1.rule_key, t1.section_code, t1.party_pan, t1.deductee_kind, t1.rate, t1.taxable_value_paise, t1.withheld_paise],
    ['IN.TDS.393.CONTRACT', '393(1) 6(i)', null, 'other', '20.0000', 5000000, 1000000]);
  // No active rule: the rate is confirmed by hand, and the row keeps the section the vendor's ledger names.
  const byHand = build('payment', { party_ledger_id: 4, date: '2027-02-08', bank_ledger_id: 20, amount_paise: 100000, settlement: { mode: 'on_account' },
    tds: { apply: true, rate: '1', rate_confirmed: true } }, { ...ctx, rules: { ...ctx.rules, tds: [] } });
  assert.deepEqual(byHand.problems, []);
  const t2 = byHand.taxes.find(t => t.tax_kind === 'tds');
  assert.deepEqual([t2.rule_id, t2.rule_key, t2.party_pan, t2.deductee_kind, t2.withheld_paise], [null, 'IN.TDS.393.CONTRACT', 'ABQPR2468M', 'individual_huf', 1000]);
  // TDS a customer deducted: the section picked names its rule; the deductee is the business itself.
  const rec = build('receipt', { party_ledger_id: 1, date: '2027-01-20', bank_ledger_id: 20, amount_paise: 99900, tds_paise: 100, tds_base_paise: 100000,
    tds_section: '194Q', tds_rule_key: 'IN.TDS.393.GOODS', settlement: { mode: 'on_account' } }, ctx);
  const t3 = rec.taxes.find(t => t.tax_kind === 'tds');
  assert.deepEqual([t3.direction, t3.rule_key, t3.section_code, t3.party_pan, t3.deductee_kind, t3.rate, t3.taxable_value_paise, t3.withheld_paise],
    ['receivable', 'IN.TDS.393.GOODS', '194Q', 'AAACN1234Q', 'company', '0.1000', 100000, 100]);
  assert.throws(() => gaArapCleanForm('receipt', { tds_rule_key: 'no spaces please' }), e => e.status === 400 && e.body.field === 'tds_rule_key');
  // TCS on a buyer without a PAN: the kind its rate was worked out for.
  const tcs = build('sales_invoice', { party_ledger_id: 3, date: '2027-01-05', lines: [{ ledger_id: 10, hsn_sac: '47079000', amount_paise: 100000, gst_rate: 18, rate_confirmed: true }],
    tcs: { apply: true, rule_id: 300 } }, ctx);
  assert.equal(tcs.taxes.find(t => t.tax_kind === 'tcs').deductee_kind, 'other');
  // What gaCreateTaxedDraft takes, every one.
  for (const b of [inv, cn, bill, dn, nopan, byHand, rec, tcs]) {
    const spec = gaArapSpecOf(1, b, null);
    assert.equal(gaCleanTaxes(spec.taxes, spec.lines.length).length, b.taxes.length);
  }
});

test('the pickers\' lists from the Compliance slice\'s masters: active HSN codes with today\'s rate, GST codes with a rate, TDS codes and the sections they name', () => {
  const lists = gaArapTaxLists(
    { codes: [{ code: 'GST18', kind: 'gst', label: 'GST 18%', rate: '18.0000', active: true }, { code: 'GST-LABEL', kind: 'gst', label: 'No rate', rate: null, active: true },
      { code: 'OLD5', kind: 'gst', rate: '5', active: false }, { code: 'GST-NIL', kind: 'gst', rate: '0', supply_type: 'nil', active: true },
      { code: '194C', kind: 'tds', label: 'Contractors', rule_key: 'IN.TDS.393.CONTRACT', section_code: '194C', rate: null, active: true },
      { code: 'TDS-RECEIVABLE', kind: 'tds', label: 'A ledger default only', rule_key: null, section_code: null, active: true }] },
    { codes: [{ code: '481920', description: 'Cartons (Demo)', kind: 'goods', rate_today: 5, active: true }, { code: '4810', description: 'Board (Demo)', rate_today: null, active: false }] });
  assert.deepEqual(lists, {
    hsn: [{ code: '481920', description: 'Cartons (Demo)', kind: 'goods', rate_today: 5 }],
    gst: [{ code: 'GST18', label: 'GST 18%', rate: 18, supply_type: null }],
    tds: [{ code: '194C', label: 'Contractors', rule_key: 'IN.TDS.393.CONTRACT', rate: null, section_code: '194C' },
      { code: 'TDS-RECEIVABLE', label: 'A ledger default only', rule_key: null, rate: null, section_code: null }],
  });
  assert.deepEqual(gaArapTaxLists(null, undefined), { hsn: [], gst: [], tds: [] }, 'a list not read is empty');
  const sections = gaArapTdsSections(lists.tds, [rule(200, 'tds_rate', 'IN.TDS.393.CONTRACT', { section: '393(1)', table_item: '6(i)' }),
    rule(201, 'tds_rate', 'IN.TDS.393.GOODS', { section: '393(1)', table_item: '8' }, '2026-04-01', { title: 'Purchase of goods' })]);
  assert.deepEqual(sections, [{ value: '194C', label: '194C — Contractors', rule_key: 'IN.TDS.393.CONTRACT' }, { value: '393(1) 8', label: 'Purchase of goods', rule_key: 'IN.TDS.393.GOODS' }]);
  assert.equal(gaArapTdsRuleOf(sections, ' 393(1) 8 '), 'IN.TDS.393.GOODS');
  assert.equal(gaArapTdsRuleOf(sections, '194J'), null);
  // the receipt's form carries the rule, and a reopened draft has it back
  const money = gaArapMoneyForm('receipt', { party_ledger_id: 1, date: '2027-01-20', bank_ledger_id: 20, amount_text: '999', tds_on: true, tds_text: '1', tds_section: '194C', tds_rule_key: 'IN.TDS.393.CONTRACT' }, gaToPaiseTyped);
  assert.deepEqual([money.form.tds_section, money.form.tds_rule_key], ['194C', 'IN.TDS.393.CONTRACT']);
  assert.equal(gaArapStateFromForm('receipt', gaArapCleanForm('receipt', money.form), p => String(p)).tds_rule_key, 'IN.TDS.393.CONTRACT');
});

// ── The post hooks, the demo, the route and migration shape ──────────────────────────────────────────────────────────

test('the post hooks keep the Foundation\'s signatures and do nothing when handed nothing; raising and settling by side', () => {
  assert.equal(gaAfterPost.length, 5);
  assert.equal(gaAfterReverse.length, 5);
  assert.equal(typeof gaAfterPost, 'function');
  return Promise.all([gaAfterPost(), gaAfterReverse()]).then(out => {
    assert.deepEqual(out, [undefined, undefined]);
    assert.deepEqual([gaArapRaises('receivable', { debit_paise: 1, credit_paise: 0 }), gaArapRaises('receivable', { debit_paise: 0, credit_paise: 1 }),
      gaArapRaises('payable', { debit_paise: 0, credit_paise: 1 })], [true, false, true]);
    assert.deepEqual(['sales', 'purchase', 'debit_note', 'credit_note', 'opening', 'receipt', 'journal'].map(gaArapBillKind), ['invoice', 'bill', 'debit_note', 'credit_note', 'opening', 'other', 'other']);
    assert.deepEqual(GA_ARAP_PARTY_GROUP_NAMES, GA_PARTY_GROUPS.map(n => n.toLowerCase()), 'debtors first, then creditors');
    assert.match(gaArapPartyCte('$1', '$2', '$3'), /ga_party AS/);
  });
});

test('MSME from the ledger master: a tag, or the Planning slice\'s category or Udyam fields', () => {
  assert.deepEqual(gaArapMsmeOf({ tags: ['MSME:Micro'] }), { is_msme: true, category: 'micro', udyam: null });
  assert.deepEqual(gaArapMsmeOf({ tags: [], msme_category: 'small', udyam_no: 'UDYAM-PB-06-0012345' }), { is_msme: true, category: 'small', udyam: 'UDYAM-PB-06-0012345' });
  assert.deepEqual(gaArapMsmeOf({ tags: ['key account'] }), { is_msme: false, category: null, udyam: null });
});

test('the demo parties are invented and marked, and every GSTIN has a valid shape and check character', () => {
  for (const p of GA_ARAP_DEMO_PARTIES) {
    assert.match(p.name, /\(Demo\)$/);
    const gstin = p.gstin ?? gaArapDemoGstin(p.state, p.pan);
    assert.ok(gaIsGstin(gstin), `${p.name}: ${gstin}`);
  }
});

test('every route of the slice is written r.<verb>(\'/general-accounting/…\' at column 0, asks gaRequire before tx, and ends with gaMapDbError', () => {
  const routes = read('./routes/ga-arap.js');
  const blocks = routes.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(b => b.startsWith('r.'));
  assert.ok(blocks.length >= 25, `${blocks.length} routes`);
  for (const block of blocks) {
    const head = block.split('\n')[0];
    assert.match(head, /^r\.(get|post|put|delete)\('\/general-accounting\//, head);
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, head);
    assert.doesNotMatch(block, /next\(e\)/, head);
    assert.match(block, /gaRequire\(req, '(view|enter|ledger|compliance)'/, head);
    if (block.includes('tx(')) assert.ok(block.indexOf('gaRequire(') < block.indexOf('tx('), `${head}: gaRequire before tx`);
  }
});

test('the migration: idempotent, row-level security on, the API roles revoked and the realtime ping on every table it adds', () => {
  const sql = read('../../supabase/migrations/20261120132000_ga_arap.sql');
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(m => m[1]);
  assert.deepEqual(tables, ['ga_tds_certificates', 'ga_arap_forms', 'ga_arap_settings', 'ga_arap_party_terms']);
  for (const t of tables) {
    assert.match(sql, new RegExp(`alter table ${t} enable row level security;`), t);
    assert.ok(sql.split('revoke all on table')[1].includes(t) && sql.split('revoke all on table')[2].includes(t), `${t} revoked`);
    assert.ok(sql.slice(sql.indexOf('foreach target_table')).includes(`'${t}'`), `${t} pings`);
  }
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /CREATE TABLE (?!IF NOT EXISTS)|CREATE INDEX (?!IF NOT EXISTS)|CREATE UNIQUE INDEX (?!IF NOT EXISTS)|ADD COLUMN (?!IF NOT EXISTS)/);
  assert.match(sql, /NOT applied to any remote database/);
});

// Plan 2026-11-24 ga-module-nav, Task 9b (design G8, §8.5): an empty table lays every heading out on one line; when the rows land,
// a narrow column wrapped its two-word heading ("MADE BY" in a 90 px column) onto a second line, the heading row grew 20 px and the
// rows moved down with it.
test('the lists keep their two-word headings "Made by" and "On account" on one line, so the table does not move as the rows land', () => {
  const src = read('../../client/src/components/general-accounting/arap/ArapLists.jsx');
  const columns = src.split('\n').filter(line => /label: '(Made by|On account)'/.test(line) && /render:/.test(line));
  assert.deepEqual(columns.map(line => line.match(/label: '([^']+)'/)[1]).sort(), ['Made by', 'On account', 'On account', 'On account', 'On account'],
    "every DataTable column of the lists so named (the sub-tab named On account is no column)");
  for (const line of columns) assert.match(line, /headClass: 'whitespace-nowrap'/, line.trim().slice(0, 90));
});

test('no General Accounting client code of this slice uses Object.hasOwn, .at() or spells the party group names', () => {
  const files = ['lib/general-accounting/arap.js', 'components/general-accounting/arap/ArapParts.jsx', 'components/general-accounting/arap/EntryForm.jsx',
    'components/general-accounting/arap/ArapLists.jsx', 'components/general-accounting/arap/ArapMore.jsx', 'components/general-accounting/arap/PartyDrawer.jsx',
    'components/general-accounting/arap/EntryDrawer.jsx', 'components/general-accounting/arap/Prints.jsx', 'components/general-accounting/arap/ArapWorkspace.jsx',
    'pages/general-accounting/Receivables.jsx', 'pages/general-accounting/Payables.jsx',
    // own invoicing's pieces of the bill form (plan 2026-11-23 Task 19)
    'components/general-accounting/trade/ItemPicker.jsx', 'components/general-accounting/trade/AddressPicker.jsx',
    'components/general-accounting/trade/DetailsPanel.jsx', 'components/general-accounting/trade/FromOrders.jsx',
    'components/general-accounting/trade/SalesOrderList.jsx', 'components/general-accounting/trade/SalesOrderForm.jsx',
    'components/general-accounting/trade/CloseShortDialog.jsx', 'components/general-accounting/trade/ItemSettings.jsx',
    'components/general-accounting/trade/LedgerRules.jsx', 'components/general-accounting/trade/InvoiceSettings.jsx',
    'components/general-accounting/trade/PartyAddresses.jsx', 'components/general-accounting/trade/DispatchUpdateDialog.jsx',
    'components/general-accounting/trade/ReenterDialog.jsx', 'components/general-accounting/trade/GstDocsPanel.jsx',
    'components/general-accounting/arap/TaxInvoicePrint.jsx', 'lib/general-accounting/invoice-print.js'];
  for (const f of files) {
    const code = read(`../../client/src/${f}`).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\bObject\.hasOwn\s*\(/, f);
    assert.doesNotMatch(code, /\.at\s*\(/, f);
    assert.doesNotMatch(code, /sundry\s+(debtors|creditors)/i, f);
    assert.doesNotMatch(code, /window\.(localStorage|sessionStorage)/, f);
  }
});
