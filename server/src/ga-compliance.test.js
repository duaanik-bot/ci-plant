// General Accounting — Compliance, the pure half (design 2026-11-20 §8.3, §10; master design W1 rows for S3). No database: the seed
// of sourced rules, the checks a rule, a profile, a code and an HSN take, the calendar, the GSTR-1 sections and their JSON, GSTR-3B,
// the GSTR-2B match and its file reader, rule 37, rule 42, rule 89(5), TDS due dates and interest, the Form 140 checks, the 26AS
// match, e-invoice and e-way bill, and the router's conventions. What needs a database is ga-pg-compliance.test.js (GA_PG=1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { GA_SEED_RULES, GA_SEED_RULES_ADDED, GA_SEED_RULES_DESIGN, GA_SEED_RULES_IT2026 } from './ga-tax-rules-seed.js';
import {
  GA_DEMO_PROFILE, GA_DEFAULT_TAX_CODES, gaCleanHsn, gaCleanRuleProposal, gaCleanTaxCode, gaCleanTaxProfile, gaRuleParamsProblem,
} from './ga-compliance.js';
import { gaClean2bLine } from './ga-compliance-gst.js';
import { gaClean26asCredit } from './ga-compliance-tds.js';
import { gaGstinCheckChar, gaIsGstin } from './ga-tax-in.js';
import * as L from '../../client/src/lib/general-accounting/compliance.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const refusal = (status, code, field) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body?.code, code, e.message);
  if (field !== undefined) assert.equal(e.body.field, field, e.message);
  return true;
};
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const active = rows => rows.map((r, i) => ({ ...r, id: i + 1, status: 'active' }));

// ── The seed ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the seed is design §10 row for row, then the S3 additions; every row proposed-to-be, sourced, and its params readable', () => {
  assert.deepEqual(GA_SEED_RULES_DESIGN.map(r => `${r.rule_key} v${r.version}`), [
    'IN.GST.RATE.4819 v1', 'IN.GST.RATE.4819 v2', 'IN.GST.RATE.4810 v1', 'IN.GST.SUPPLY.SPLIT v1', 'IN.GST.RETURN.GSTR1 v1',
    'IN.GST.RETURN.GSTR3B v1', 'IN.GST.RETURN.3B_LOCK v1', 'IN.GST.ITC.IMS v1', 'IN.GST.EINV.THRESHOLD v1', 'IN.GST.EINV.30DAY v1',
    'IN.GST.EWB.THRESHOLD v1', 'IN.GST.REFUND.INVERTED v1', 'IN.TDS.ACT2025 v1', 'IN.TDS.393.CONTRACT v1', 'IN.TDS.393.PROF v1',
    'IN.TDS.393.RENT v1', 'IN.TDS.393.COMMISSION v1', 'IN.TDS.393.GOODS v1', 'IN.TDS.APPLICABILITY v1', 'IN.TDS.RETURN.F140 v1',
    'IN.TDS.DEPOSIT v1', 'IN.TCS.SCRAP v1',
  ]);
  const confirm = GA_SEED_RULES_DESIGN.filter(r => r.confidence === 'needs_professional_confirmation').map(r => r.rule_key);
  assert.deepEqual(confirm, ['IN.GST.RATE.4810', 'IN.GST.REFUND.INVERTED', 'IN.TDS.APPLICABILITY', 'IN.TCS.SCRAP'], 'the table\'s Confirm rows');
  assert.ok(GA_SEED_RULES_ADDED.every(r => r.rule_key.startsWith('IN.')));
  for (const k of ['IN.ITAUDIT.CASH_PAYMENT', 'IN.ITAUDIT.CASH_RECEIPT', 'IN.ITAUDIT.CASH_LOAN_TAKEN', 'IN.ITAUDIT.CASH_LOAN_REPAID', 'IN.TDS.INTEREST', 'IN.TDS.NOPAN', 'IN.GST.RETURN.GSTR9']) {
    assert.ok(GA_SEED_RULES_ADDED.some(r => r.rule_key === k), k);
  }
  const keys = GA_SEED_RULES.map(r => `${r.rule_key}#${r.version}`);
  assert.equal(new Set(keys).size, keys.length, 'each key and version once');
  for (const r of GA_SEED_RULES) {
    assert.equal(gaRuleParamsProblem(r.area, r.params), null, r.rule_key);
    assert.ok(r.title && r.applicability && L.gaIsDay(r.effective_from), r.rule_key);
    assert.ok(r.effective_to == null || r.effective_to >= r.effective_from, r.rule_key);
    if (r.confidence === 'verified') {
      assert.equal(r.source_kind, 'official', r.rule_key);
      assert.match(r.source_url, /^https:\/\/[a-z0-9.-]+\.gov\.in\//, `${r.rule_key}: a verified rule's source is a gov.in page`);
      // the design's and the S3 rows were read on 2026-11-20; the income-tax research's (GA_SEED_RULES_IT2026) on 2026-11-21
      assert.equal(r.last_verified_on, GA_SEED_RULES_IT2026.includes(r) ? '2026-11-21' : '2026-11-20', r.rule_key);
    }
    // the proposal check the API runs passes every seed row (with a reason)
    assert.doesNotThrow(() => gaCleanRuleProposal({ ...r, change_reason: 'seed' }), r.rule_key);
  }
});

test('the seed\'s figures are the law as read: the no-PAN rate, the contractor thresholds, QRMP days, Form 140, the deposit and interest', () => {
  const rule = key => GA_SEED_RULES.find(r => r.rule_key === key);
  assert.deepEqual(rule('IN.TDS.393.CONTRACT').params.rates, { individual_huf: 1, company: 2, firm: 2, other: 2, no_pan: 20 });
  assert.equal(rule('IN.TDS.393.CONTRACT').params.threshold_single, 30000);
  assert.equal(rule('IN.TDS.393.CONTRACT').params.threshold_aggregate, 100000);
  assert.equal(rule('IN.TDS.393.GOODS').params.rates.no_pan, 5, 's.397(2): 5% for Table item 8(ii)');
  assert.equal(rule('IN.TDS.NOPAN').params.no_pan_rate, 20);
  const byState = rule('IN.GST.RETURN.GSTR3B').params.qrmp.qrmp_due_day_by_state;
  assert.equal(byState['03'], 24, 'Punjab: the 24th');
  assert.equal(byState['27'], 22, 'Maharashtra: the 22nd');
  assert.equal(byState['07'], 24, 'Delhi: the 24th');
  assert.equal(Object.keys(byState).length, 37);
  assert.equal(byState['97'], undefined, 'a code the rule\'s Table does not name has no day');
  assert.deepEqual(rule('IN.TDS.RETURN.F140').params.quarterly.due, { Q1: '07-31', Q2: '10-31', Q3: '01-31', Q4: '05-31' });
  assert.equal(rule('IN.TDS.DEPOSIT').params.monthly.due_day, 7);
  assert.equal(rule('IN.TDS.DEPOSIT').params.march_due, '04-30');
  assert.equal(rule('IN.TDS.INTEREST').params.late_payment_rate_pm, 1.5);
  assert.equal(rule('IN.TDS.INTEREST').params.late_deduction_rate_pm, 1);
  assert.equal(rule('IN.GST.RETURN.GSTR1').params.b2cl_invoice_value_over, 100000, 'r.59(4): ₹1 lakh');
  assert.equal(rule('IN.ITAUDIT.CASH_RECEIPT').params.limit, 200000);
  assert.equal(rule('IN.ITAUDIT.CASH_PAYMENT').params.limit, 10000);
  // what the tax-audit exception reports (S6, ga-reports-ext-desk.js) read: a limit in whole rupees and how to compare, or the days
  for (const k of ['IN.ITAUDIT.CASH_PAYMENT', 'IN.ITAUDIT.CASH_RECEIPT', 'IN.ITAUDIT.CASH_LOAN_TAKEN', 'IN.ITAUDIT.CASH_LOAN_REPAID']) {
    assert.ok(Number.isSafeInteger(rule(k).params.limit) && ['exceeds', 'at_least'].includes(rule(k).params.compare), k);
  }
  assert.equal(rule('IN.ITAUDIT.CASH_PAYMENT').params.goods_carriage_limit, 35000);
  assert.equal(rule('IN.ITAUDIT.MSME').params.days, 45);
  assert.equal(rule('IN.ITAUDIT.MSME').confidence, 'needs_professional_confirmation', 'the 2025 Act section is still to confirm');
  assert.equal(rule('IN.TCS.SCRAP').params.rate, null, 'no TCS rate until confirmed');
});

// ── The checks of a rule, a profile, a code, an HSN ─────────────────────────────────────────────────────────────────────────────

test('a proposal: a reason is required, a verified rule names its official source, params of the wrong shape are refused', () => {
  const base = { rule_key: 'IN.GST.RATE.9999', area: 'gst_rate', title: 'Test (Demo)', applicability: 'Test', params: { hsn_prefixes: ['9999'], rate: 5 },
    effective_from: '2027-04-01', change_reason: 'a test' };
  assert.equal(gaCleanRuleProposal(base).confidence, 'needs_professional_confirmation', 'unsure unless said');
  assert.throws(() => gaCleanRuleProposal({ ...base, change_reason: ' ' }), refusal(400, 'GA_REASON_REQUIRED', 'change_reason'));
  assert.throws(() => gaCleanRuleProposal({ ...base, confidence: 'verified' }), refusal(400, 'GA_BAD_INPUT', 'confidence'));
  assert.doesNotThrow(() => gaCleanRuleProposal({ ...base, confidence: 'verified', source_kind: 'official', source_url: 'https://cbic-gst.gov.in/x', last_verified_on: '2026-11-20' }));
  assert.throws(() => gaCleanRuleProposal({ ...base, rule_key: 'gst.rate' }), refusal(400, 'GA_BAD_INPUT', 'rule_key'));
  assert.throws(() => gaCleanRuleProposal({ ...base, params: { hsn_prefixes: [], rate: 5 } }), refusal(400, 'GA_BAD_INPUT', 'params'));
  assert.throws(() => gaCleanRuleProposal({ ...base, params: { hsn_prefixes: ['4819'], rate: 'five' } }), refusal(400, 'GA_BAD_INPUT', 'params'));
  assert.throws(() => gaCleanRuleProposal({ ...base, effective_to: '2027-03-31' }), refusal(400, 'GA_BAD_INPUT', 'effective_to'));
  assert.throws(() => gaCleanRuleProposal({ ...base, effective_from: '2027-02-30' }), refusal(400, 'GA_BAD_DATE', 'effective_from'));
  assert.throws(() => gaCleanRuleProposal({ ...base, source_url: 'ftp://x' }), refusal(400, 'GA_BAD_INPUT', 'source_url'));
  assert.match(gaRuleParamsProblem('tds_rate', { rates: { individual_huf: 'x' } }), /not a percentage/);
  assert.match(gaRuleParamsProblem('gst_return', { return: 'GSTR-1', frequency: 'weekly' }), /frequency/);
  assert.match(gaRuleParamsProblem('gst_return', { return: 'GSTR-3B', frequency: 'by_filing', qrmp: { qrmp_due_day_by_state: { '77': 24 } } }), /state codes/);
  assert.match(gaRuleParamsProblem('tds_return', { return: 'Form 140', frequency: 'quarterly', quarterly: { due: { Q1: '07-31' } } }), /Q1 to Q4/);
});

test('the tax profile: identities checked, one business one identity, unknowns stay To confirm, a QRMP choice above ₹5 crore warns', () => {
  const g = gstinOf('03', 'AAZPD0001Q');
  const { clean, warnings } = gaCleanTaxProfile({ gstin: g.toLowerCase(), gst_filing: 'monthly' });
  assert.equal(clean.gstin, g);
  assert.equal(clean.pan, 'AAZPD0001Q', 'the PAN read from the GSTIN');
  assert.equal(clean.state_code, '03', 'the state read from the GSTIN');
  assert.equal(clean.einvoice, 'unknown');
  assert.equal(clean.tds_deductor, 'unknown');
  assert.deepEqual(warnings, []);
  assert.throws(() => gaCleanTaxProfile({ gstin: '03AAZPD0001Q1ZX' }), refusal(400, 'GA_BAD_INPUT', 'gstin'));
  assert.throws(() => gaCleanTaxProfile({ gstin: g, pan: 'AAZPD0002R' }), refusal(400, 'GA_BAD_INPUT', 'pan'));
  assert.throws(() => gaCleanTaxProfile({ gstin: g, state_code: '06' }), refusal(400, 'GA_BAD_INPUT', 'state_code'));
  assert.throws(() => gaCleanTaxProfile({ tan: 'PTL12345E' }), refusal(400, 'GA_BAD_INPUT', 'tan'));
  assert.throws(() => gaCleanTaxProfile({ gst_filing: 'weekly' }), refusal(400, 'GA_BAD_INPUT', 'gst_filing'));
  assert.equal(gaCleanTaxProfile({ gst_filing: 'qrmp', aato_band: '10cr_plus' }).warnings.length, 1, 'a warning, never a refusal');
  assert.match(gaCleanTaxProfile({ tds_deductor: 'yes' }).warnings[0], /TAN/);
  // the demo profile is invented, valid and says so
  assert.ok(gaIsGstin(GA_DEMO_PROFILE.gstin));
  assert.match(GA_DEMO_PROFILE.legal_name, /\(Demo\)/);
  assert.equal(GA_DEMO_PROFILE.gst_filing, 'monthly');
});

test('tax codes and HSN/SAC: shapes, tax roles, services are chapter 99; the default codes are the brief\'s', () => {
  assert.deepEqual(GA_DEFAULT_TAX_CODES.filter(c => c.kind === 'gst').map(c => c.code), ['GST0', 'GST5', 'GST12', 'GST18', 'GST28', 'GST-EXEMPT', 'GST-NIL', 'NON-GST']);
  assert.ok(GA_DEFAULT_TAX_CODES.some(c => c.kind === 'tcs'));
  assert.ok(GA_DEFAULT_TAX_CODES.filter(c => c.kind === 'tds').every(c => c.rule_key === null || GA_SEED_RULES.some(r => r.rule_key === c.rule_key)));
  const code = gaCleanTaxCode({ code: 'gst18', kind: 'gst', label: 'GST 18%', rate: 18, default_ledgers: { output_igst: 7 } });
  assert.equal(code.code, 'GST18');
  assert.equal(code.rate, '18.0000');
  assert.deepEqual(code.default_ledgers, { output_igst: 7 });
  assert.throws(() => gaCleanTaxCode({ code: 'G 18', kind: 'gst', label: 'x' }), refusal(400, 'GA_BAD_INPUT', 'code'));
  assert.throws(() => gaCleanTaxCode({ code: 'G18', kind: 'vat', label: 'x' }), refusal(400, 'GA_BAD_INPUT', 'kind'));
  assert.throws(() => gaCleanTaxCode({ code: 'G18', kind: 'gst', label: 'x', default_ledgers: { output_vat: 1 } }), refusal(400, 'GA_BAD_INPUT', 'default_ledgers'));
  assert.equal(gaCleanHsn({ code: '4819 10', description: 'Cartons' }).code, '481910');
  assert.equal(gaCleanHsn({ code: '481910', description: 'Cartons' }).kind, 'goods');
  assert.equal(gaCleanHsn({ code: '998912', description: 'Printing' }).kind, 'services');
  assert.throws(() => gaCleanHsn({ code: '998912', description: 'Printing', kind: 'goods' }), refusal(400, 'GA_BAD_INPUT', 'kind'));
  assert.throws(() => gaCleanHsn({ code: '48A', description: 'x' }), refusal(400, 'GA_BAD_INPUT', 'code'));
  assert.throws(() => gaCleanHsn({ code: '4819', description: 'x', uqc: 'pieces' }), refusal(400, 'GA_BAD_INPUT', 'uqc'));
});

// ── Periods and the calendar ────────────────────────────────────────────────────────────────────────────────────────────────────

test('periods: months, financial-year quarters and years, and their labels', () => {
  assert.deepEqual(L.gaPeriodOf('2027-02'), { kind: 'month', key: '2027-02', from: '2027-02-01', to: '2027-02-28', label: 'February 2027', months: ['2027-02'] });
  const q4 = L.gaPeriodOf('2026-27-Q4');
  assert.equal(q4.from, '2027-01-01');
  assert.equal(q4.to, '2027-03-31');
  assert.deepEqual(q4.months, ['2027-01', '2027-02', '2027-03']);
  assert.equal(L.gaPeriodOf('2026-27').from, '2026-04-01');
  assert.equal(L.gaPeriodOf('2026-28'), null);
  assert.equal(L.gaPeriodOf('2026-27-Q5'), null);
  assert.equal(L.gaQuarterKeyOf('2026-11-20'), '2026-27-Q3');
  assert.equal(L.gaQuarterKeyOf('2027-03-31'), '2026-27-Q4');
  assert.equal(L.gaReadDay('05-01-2027'), '2027-01-05');
  assert.equal(L.gaReadDay('5/1/2027'), '2027-01-05');
  assert.equal(L.gaReadDay('05-Jan-2027'), '2027-01-05');
  assert.equal(L.gaReadDay(46392), '2027-01-05', 'an Excel serial day');
  assert.equal(L.gaReadDay('31-02-2027'), '');
});

const CAL_RULES = active(GA_SEED_RULES.filter(r => typeof r.params.return === 'string'));
const items = (profile, from = '2026-11-20', to = '2027-11-20') => L.gaCalendarItems({ rules: CAL_RULES, profile, from, to });
const due = (list, kind, period) => list.items.find(i => i.kind === kind && i.period_key === period)?.due_on;

test('the calendar, monthly: GSTR-1 on the 11th, GSTR-3B on the 20th, TDS on the 7th (March\'s on 30 April), Form 140, GSTR-9', () => {
  const cal = items({ gstin: gstinOf('03', 'AAZPD0001Q'), state_code: '03', gst_filing: 'monthly', tds_deductor: 'yes' });
  assert.equal(due(cal, 'GSTR-1', '2026-11'), '2026-12-11');
  assert.equal(due(cal, 'GSTR-1', '2026-12'), '2027-01-11', 'December\'s falls in the next year');
  assert.equal(due(cal, 'GSTR-3B', '2027-01'), '2027-02-20');
  assert.equal(due(cal, 'TDS deposit', '2027-01'), '2027-02-07');
  assert.equal(due(cal, 'TDS deposit', '2027-03'), '2027-04-30');
  assert.equal(due(cal, 'Form 140', '2026-27-Q3'), '2027-01-31');
  assert.equal(due(cal, 'Form 140', '2026-27-Q4'), '2027-05-31');
  assert.equal(due(cal, 'Form 140', '2027-28-Q1'), '2027-07-31');
  assert.equal(due(cal, 'GSTR-9', '2025-26'), '2026-12-31');
  assert.equal(due(cal, 'PMT-06', '2027-01'), undefined, 'no PMT-06 for a monthly filer');
  assert.ok(cal.items.every(i => i.due_on >= '2026-11-20' && i.due_on <= '2027-11-20'), 'inside the window');
  assert.ok(cal.items.every((i, k) => k === 0 || cal.items[k - 1].due_on <= i.due_on), 'in due-date order');
  assert.deepEqual(cal.notes, []);
});

test('the calendar, QRMP: GSTR-1 on the 13th after the quarter, GSTR-3B by the state (Punjab 24th, Gujarat 22nd), PMT-06 on the 25th', () => {
  const pb = items({ gstin: gstinOf('03', 'AAZPD0001Q'), state_code: '03', gst_filing: 'qrmp', tds_deductor: 'no' });
  assert.equal(due(pb, 'GSTR-1', '2026-27-Q3'), '2027-01-13');
  assert.equal(due(pb, 'GSTR-3B', '2026-27-Q3'), '2027-01-24');
  assert.equal(due(pb, 'PMT-06', '2027-01'), '2027-02-25');
  assert.equal(due(pb, 'PMT-06', '2027-02'), '2027-03-25');
  assert.equal(due(pb, 'PMT-06', '2027-03'), undefined, 'the third month is the quarter\'s return');
  assert.equal(due(pb, 'GSTR-1', '2026-12'), undefined, 'no monthly GSTR-1 under QRMP');
  assert.equal(pb.items.filter(i => i.kind === 'TDS deposit').length, 0);
  assert.ok(pb.notes.some(n => n.code === 'tds_off'));
  const gj = items({ gstin: gstinOf('24', 'AAZPD0001Q'), state_code: '24', gst_filing: 'qrmp', tds_deductor: 'no' });
  assert.equal(due(gj, 'GSTR-3B', '2026-27-Q3'), '2027-01-22');
  const nowhere = items({ gstin: gstinOf('03', 'AAZPD0001Q'), state_code: '97', gst_filing: 'qrmp' });
  assert.equal(due(nowhere, 'GSTR-3B', '2026-27-Q3'), undefined, 'no day the rule does not give');
  assert.ok(nowhere.notes.some(n => /no due day for state 97/.test(n.message)));
});

test('the calendar holds nothing it cannot source: no active rule, no GSTIN, a filing frequency To confirm', () => {
  assert.deepEqual(L.gaCalendarItems({ rules: [], profile: { gstin: 'x', gst_filing: 'monthly', tds_deductor: 'yes' }, from: '2026-11-20', to: '2027-11-20' }).items, []);
  const proposed = GA_SEED_RULES.filter(r => typeof r.params.return === 'string').map((r, i) => ({ ...r, id: i + 1, status: 'proposed' }));
  assert.deepEqual(L.gaCalendarItems({ rules: proposed, profile: { gstin: 'x', gst_filing: 'monthly', tds_deductor: 'yes' }, from: '2026-11-20', to: '2027-11-20' }).items, [], 'a proposed rule drives nothing');
  const none = items({ gstin: null, gst_filing: 'monthly', tds_deductor: 'unknown' });
  assert.equal(none.items.filter(i => i.kind.startsWith('GSTR')).length, 0);
  assert.deepEqual(none.notes.map(n => n.code).sort(), ['no_gstin', 'tds_off']);
  const unknown = items({ gstin: gstinOf('03', 'AAZPD0001Q'), gst_filing: 'unknown', tds_deductor: 'yes' });
  assert.ok(unknown.notes.some(n => n.code === 'filing_unknown'));
  assert.equal(unknown.items.filter(i => i.kind === 'GSTR-1').length, 0);
  assert.ok(unknown.items.some(i => i.kind === 'TDS deposit'));
  // a rule whose window has ended drives nothing after it
  const ended = CAL_RULES.map(r => (r.rule_key === 'IN.GST.RETURN.GSTR1' ? { ...r, effective_to: '2027-03-31' } : r));
  const cal = L.gaCalendarItems({ rules: ended, profile: { gstin: 'x', gst_filing: 'monthly' }, from: '2026-11-20', to: '2027-11-20' });
  assert.ok(cal.items.some(i => i.kind === 'GSTR-1' && i.period_key === '2027-03'));
  assert.ok(!cal.items.some(i => i.kind === 'GSTR-1' && i.period_key === '2027-04'));
});

test('items: who may move them, never to filed_confirmed; a recorded filing always says who recorded it and that no integration confirmed it', () => {
  assert.ok(L.gaCanMoveItem('upcoming', 'in_preparation'));
  assert.ok(L.gaCanMoveItem('prepared', 'in_preparation'));
  assert.ok(L.gaCanMoveItem('filed_outside', 'prepared'));
  for (const from of Object.keys(L.GA_ITEM_MOVES)) assert.ok(!L.gaCanMoveItem(from, 'filed_confirmed'), from);
  assert.ok(!L.gaCanMoveItem('upcoming', 'filed_outside'), 'a filing is recorded, not moved to');
  assert.equal(L.gaFiledText({ status: 'filed_outside', filed_recorded_by: 'Test Accountant' }), 'Recorded by Test Accountant — not confirmed by an integration');
  assert.equal(L.gaItemOverdue({ status: 'upcoming', due_on: '2026-11-11' }, '2026-11-20'), true);
  assert.equal(L.gaItemOverdue({ status: 'filed_outside', due_on: '2026-11-11' }, '2026-11-20'), false);
});

// ── GSTR-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const B2B_GSTIN = gstinOf('03', 'AAACZ1234C');
const row = (over) => ({
  voucher_id: 1, voucher_type: 'sales', number: 'CI-SV-2627-0001', voucher_date: '2027-01-10', total_paise: 10500000, party_name: 'Northwind Remedies Pvt Ltd (Demo)',
  party_gstin: B2B_GSTIN, place_of_supply: '03', supply_type: 'b2b', hsn_sac: '481910', description: 'Cartons', rate: 5, reverse_charge: false, uqc: 'NOS',
  taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000, sgst_paise: 250000, cess_paise: 0, ...over,
});
const GSTR1_ROWS = [
  row({}),
  row({ voucher_id: 2, number: 'CI-SV-2627-0002', party_gstin: null, supply_type: 'b2c', place_of_supply: '06', total_paise: 21000000, taxable_value_paise: 20000000, igst_paise: 1000000, cgst_paise: 0, sgst_paise: 0 }),
  row({ voucher_id: 3, number: 'CI-SV-2627-0003', party_gstin: null, supply_type: 'b2c', total_paise: 1180000, taxable_value_paise: 1000000, rate: 18, cgst_paise: 90000, sgst_paise: 90000 }),
  row({ voucher_id: 4, number: 'CI-SV-2627-0004', party_gstin: null, supply_type: 'b2c', place_of_supply: '06', total_paise: 5900000, taxable_value_paise: 5000000, rate: 18, igst_paise: 900000, cgst_paise: 0, sgst_paise: 0 }),
  row({ voucher_id: 5, voucher_type: 'credit_note', number: 'CI-CN-2627-0001', total_paise: 1050000, taxable_value_paise: 1000000, cgst_paise: 25000, sgst_paise: 25000 }),
  row({ voucher_id: 6, number: 'CI-SV-2627-0006', supply_type: 'nil', party_gstin: null, rate: 0, total_paise: 300000, taxable_value_paise: 300000, cgst_paise: 0, sgst_paise: 0 }),
];
const GSTR1_DOCS = L.gaDocSeries([
  { voucher_type: 'sales', number: 'CI-SV-2627-0001' }, { voucher_type: 'sales', number: 'CI-SV-2627-0002' }, { voucher_type: 'sales', number: 'CI-SV-2627-0003' },
  { voucher_type: 'sales', number: 'CI-SV-2627-0004' }, { voucher_type: 'sales', number: 'CI-SV-2627-0005', reversed: true }, { voucher_type: 'sales', number: 'CI-SV-2627-0006' },
  { voucher_type: 'credit_note', number: 'CI-CN-2627-0001' },
]);

test('GSTR-1: B2B, B2CL above the rule\'s limit, B2CS consolidated by place and rate, CDNR, Table 8, HSN split, documents issued', () => {
  const s = L.gaGstr1({ rows: GSTR1_ROWS, docs: GSTR1_DOCS, bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.b2b.map(d => d.number), ['CI-SV-2627-0001']);
  assert.deepEqual(s.b2b[0].items.map(i => [i.rate, i.taxable_value_paise, i.cgst_paise]), [[5, 10000000, 250000]]);
  assert.deepEqual(s.b2cl.map(d => d.number), ['CI-SV-2627-0002'], 'inter-State, unregistered, above ₹1 lakh');
  assert.deepEqual(s.b2cs.map(x => [x.supply, x.place_of_supply, x.rate, x.taxable_value_paise]), [['INTRA', '03', 18, 1000000], ['INTER', '06', 18, 5000000]],
    'intra-State unregistered, and inter-State up to the limit');
  assert.deepEqual(s.b2cs[0].voucher_ids, [3], 'a consolidated figure keeps its vouchers');
  assert.deepEqual(s.cdnr.map(n => [n.number, n.note_type]), [['CI-CN-2627-0001', 'C']]);
  assert.equal(s.nil[0].nil_paise, 300000);
  assert.deepEqual(s.hsn_b2b.map(h => [h.hsn_sac, h.rate, h.taxable_value_paise]), [['481910', 5, 9000000]], 'net of the credit note');
  assert.ok(s.hsn_b2c.some(h => h.rate === 18 && h.taxable_value_paise === 6000000));
  assert.deepEqual(s.docs.find(d => d.doc_type === 'Invoices for outward supply'), {
    doc_type: 'Invoices for outward supply', series: 'CI-SV-2627-', from: 'CI-SV-2627-0001', to: 'CI-SV-2627-0006', total: 6, cancelled: 1, net_issued: 5,
  });
  assert.equal(s.totals.taxable_value_paise, 10000000 + 20000000 + 1000000 + 5000000 - 1000000);
  assert.deepEqual(s.problems, []);
  // without an active rule there is no B2CL limit: said, and everything unregistered is B2CS
  const noRule = L.gaGstr1({ rows: GSTR1_ROWS, docs: [], bookState: '03', b2clOver: null });
  assert.equal(noRule.b2cl.length, 0);
  assert.ok(noRule.problems.some(p => p.code === 'no_rule'));
  // a row with no HSN is a problem said by its voucher
  assert.ok(L.gaGstr1({ rows: [row({ hsn_sac: null })], bookState: '03', b2clOver: 100000 }).problems.some(p => p.code === 'no_hsn' && p.number === 'CI-SV-2627-0001'));
});

// The HSN summary's quantities from the bill forms' line rows (plan 2026-11-23-ga-own-invoicing Task 17): a row's qty_e3 (thousandths) and its
// UQC are its line row's; has_row says whether it has one.
test('GSTR-1: the HSN summary sums row quantities and takes the row\'s UQC; a credit note takes them away', () => {
  const rows = [
    row({ qty_e3: 1000000, has_row: true }),
    row({ voucher_id: 7, number: 'CI-SV-2627-0007', qty_e3: 2500500, has_row: true, total_paise: 2100000, taxable_value_paise: 2000000, cgst_paise: 50000, sgst_paise: 50000 }),
    row({ voucher_id: 5, voucher_type: 'credit_note', number: 'CI-CN-2627-0001', qty_e3: 100000, has_row: true, total_paise: 1050000, taxable_value_paise: 1000000,
      cgst_paise: 25000, sgst_paise: 25000 }),
    row({ voucher_id: 8, number: 'CI-SV-2627-0008', hsn_sac: '32151990', uqc: 'KGS', qty_e3: 12500, has_row: true, rate: 18, total_paise: 590000, taxable_value_paise: 500000,
      cgst_paise: 45000, sgst_paise: 45000 }),
  ];
  const s = L.gaGstr1({ rows, docs: [], bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.hsn_b2b.map(h => [h.hsn_sac, h.uqc, h.qty_e3, h.qty]), [['32151990', 'KGS', 12500, 12.5], ['481910', 'NOS', 3400500, 3400.5]],
    '1,000 + 2,500.5 cartons less the 100 credited; 12.5 kg of ink');
  assert.equal(L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s }).hsn.hsn_b2b[1].qty, 3400.5);
  assert.deepEqual(s.problems.filter(p => p.code === 'hsn_qty'), []);
});

test('GSTR-1: no problem when every goods row has a line; a goods row without one asks for its quantity', () => {
  const lined = [row({ qty_e3: 1000000, has_row: true }), row({ voucher_id: 9, number: 'CI-SV-2627-0009', hsn_sac: '998912', has_row: false })];
  assert.deepEqual(L.gaGstr1({ rows: lined, docs: [], bookState: '03', b2clOver: 100000 }).problems.filter(p => p.code === 'hsn_qty'), [],
    'a service row has no quantity to give');
  const bare = [...lined, row({ voucher_id: 10, number: 'CI-SV-2627-0010', has_row: false }), row({ voucher_id: 11, number: 'CI-SV-2627-0011', has_row: false }),
    row({ voucher_id: 11, number: 'CI-SV-2627-0011', has_row: false, hsn_sac: '48211020' })];
  const p = L.gaGstr1({ rows: bare, docs: [], bookState: '03', b2clOver: 100000 }).problems.filter(x => x.code === 'hsn_qty');
  assert.equal(p.length, 1);
  assert.equal(p[0].message, '2 entries have no item lines in General Accounting (made before own invoicing, or imported): fill their quantities in the '
    + 'HSN summary from those invoices before uploading.');
  assert.deepEqual(p[0].voucher_ids, [10, 11]);
});

test('GSTR-1 JSON (format to confirm) carries the sections in the offline tool\'s shape, amounts in rupees, dates DD-MM-YYYY', () => {
  const s = L.gaGstr1({ rows: GSTR1_ROWS, docs: GSTR1_DOCS, bookState: '03', b2clOver: 100000 });
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s });
  assert.equal(j.fp, '012027');
  assert.match(j.format_note, /FORMAT TO CONFIRM/);
  assert.deepEqual(j.b2b[0].inv[0], {
    inum: 'CI-SV-2627-0001', idt: '10-01-2027', val: 105000, pos: '03', rchrg: 'N', inv_typ: 'R',
    itms: [{ num: 1, itm_det: { txval: 100000, rt: 5, iamt: 0, camt: 2500, samt: 2500, csamt: 0 } }],
  });
  assert.equal(j.b2cl[0].pos, '06');
  assert.equal(j.b2cs.length, 2);
  assert.equal(j.cdnr[0].nt[0].ntty, 'C');
  assert.equal(j.hsn.hsn_b2b[0].hsn_sc, '481910');
  assert.equal(j.doc_issue.doc_det.find(d => d.doc_typ === 'Invoices for outward supply').docs[0].cancel, 1);
  assert.equal(L.gaGstr1Json({ gstin: 'x', periodKey: '2026-27-Q4', sections: s }).fp, '032027', 'a quarter\'s last month');
  assert.deepEqual([j.exp, j.cdnur], [[], []], 'no export and no note to an unregistered buyer: the two tables are there, empty');
});

// Final review I1: Table 13 numbers each nature of document by GSTN's own code, never by its place in a list — a month with a credit note
// must not report its credit notes as outward invoices.
test('GSTR-1 JSON: Table 13 numbers each kind of document by GSTN\'s code — 1 invoices, 4 debit notes, 5 credit notes, 6 receipt vouchers — in that order', () => {
  const docs = [
    { doc_type: 'Receipt voucher', series: 'RV/', from: 'RV/1', to: 'RV/2', total: 2, cancelled: 0, net_issued: 2 },
    { doc_type: 'Credit Note', series: 'CN/', from: 'CN/1', to: 'CN/1', total: 1, cancelled: 0, net_issued: 1 },
    { doc_type: 'Invoices for outward supply', series: 'SV/', from: 'SV/1', to: 'SV/9', total: 9, cancelled: 1, net_issued: 8 },
    { doc_type: 'Debit Note', series: 'DN/', from: 'DN/1', to: 'DN/1', total: 1, cancelled: 0, net_issued: 1 },
  ];
  const s = { ...L.gaGstr1({ rows: [], docs: [], bookState: '03', b2clOver: 100000 }), docs };
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s });
  assert.deepEqual(j.doc_issue.doc_det.map(d => [d.doc_num, d.doc_typ]),
    [[1, 'Invoices for outward supply'], [4, 'Debit Note'], [5, 'Credit Note'], [6, 'Receipt voucher']]);
  assert.deepEqual(j.doc_issue.doc_det[0].docs, [{ num: 1, from: 'SV/1', to: 'SV/9', totnum: 9, cancel: 1, net_issue: 8 }]);
  const real = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: L.gaGstr1({ rows: GSTR1_ROWS, docs: GSTR1_DOCS, bookState: '03', b2clOver: 100000 }) });
  for (const d of real.doc_issue.doc_det) {
    assert.equal(d.doc_num, { 'Invoices for outward supply': 1, 'Debit Note': 4, 'Credit Note': 5, 'Receipt voucher': 6 }[d.doc_typ], d.doc_typ);
  }
});

// Final review I2: Table 8 — nil-rated, exempt and non-GST supplies — goes with the return, as GSTR-3B's 3.1(c) and (e) report the same supplies.
test('GSTR-1 JSON: Table 8 carries nil-rated, exempt and non-GST supplies by inter- or intra-State and registered or not (INTRB2B, INTRAB2B, INTRB2C, INTRAB2C)', () => {
  const base = L.gaGstr1({ rows: [], docs: [], bookState: '03', b2clOver: 100000 });
  const s = { ...base, nil: [
    { supply: 'Intra-State', recipient: 'Unregistered', nil_paise: 300000, exempt_paise: 0, non_gst_paise: 0, voucher_ids: [1] },
    { supply: 'Inter-State', recipient: 'Registered', nil_paise: 0, exempt_paise: 125050, non_gst_paise: 0, voucher_ids: [2] },
    { supply: 'Intra-State', recipient: 'Registered', nil_paise: 0, exempt_paise: 0, non_gst_paise: 99900, voucher_ids: [3] },
  ] };
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s });
  assert.deepEqual(j.nil, { inv: [
    { sply_ty: 'INTRB2B', nil_amt: 0, expt_amt: 1250.5, ngsup_amt: 0 },
    { sply_ty: 'INTRAB2B', nil_amt: 0, expt_amt: 0, ngsup_amt: 999 },
    { sply_ty: 'INTRAB2C', nil_amt: 3000, expt_amt: 0, ngsup_amt: 0 },
  ] });
  const real = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: L.gaGstr1({ rows: GSTR1_ROWS, docs: GSTR1_DOCS, bookState: '03', b2clOver: 100000 }) });
  assert.equal(real.nil.inv.reduce((a, r) => a + r.nil_amt, 0), 3000, 'the fixture\'s nil-rated supply is in it');
  assert.deepEqual(L.gaGstr1Json({ gstin: 'x', periodKey: '2027-01', sections: base }).nil, { inv: [] }, 'none: the table is there, empty');
});

// GSTR-1's tables 6A (exports) and 9B (credit and debit notes to unregistered buyers, notes on exports among them) in GSTN's GSTR-1 shape:
// gaGstr1 computed both before; the JSON (the download, and what the GST link sends) now carries them.
test('GSTR-1 JSON: 6A exports by WPAY and WOPAY, 9B notes as B2CL, EXPWP or EXPWOP; shipping-bill fields only when General Accounting holds them', () => {
  const exp = over => row({ party_gstin: null, supply_type: 'export', place_of_supply: '96', party_name: 'Harbourline Imports LLC (Demo)', rate: 18, cgst_paise: 0, sgst_paise: 0, ...over });
  const rows = [
    row({}),
    exp({ voucher_id: 7, number: 'CI-SV-2627-0007', total_paise: 5900000, taxable_value_paise: 5000000, igst_paise: 900000 }),
    exp({ voucher_id: 8, number: 'CI-SV-2627-0008', total_paise: 3000000, taxable_value_paise: 3000000, rate: 0, igst_paise: 0 }),
    exp({ voucher_id: 9, voucher_type: 'credit_note', number: 'CI-CN-2627-0009', total_paise: 590000, taxable_value_paise: 500000, igst_paise: 90000 }),
    exp({ voucher_id: 11, voucher_type: 'debit_note', number: 'CI-DN-2627-0011', total_paise: 100000, taxable_value_paise: 100000, rate: 0, igst_paise: 0 }),
    row({ voucher_id: 10, voucher_type: 'credit_note', number: 'CI-CN-2627-0010', party_gstin: null, supply_type: 'b2c', place_of_supply: '06', total_paise: 21000000,
      taxable_value_paise: 20000000, igst_paise: 1000000, cgst_paise: 0, sgst_paise: 0 }),
  ];
  const s = L.gaGstr1({ rows, docs: [], bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.exp.map(d => [d.number, d.note, d.with_tax]), [['CI-SV-2627-0007', null, true], ['CI-SV-2627-0008', null, false], ['CI-CN-2627-0009', 'C', true],
    ['CI-DN-2627-0011', 'D', false]], 'non-vacuous: the sections hold them');
  assert.deepEqual(s.cdnur.map(d => d.number), ['CI-CN-2627-0010']);
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s });
  assert.deepEqual(j.exp, [
    { exp_typ: 'WPAY', inv: [{ inum: 'CI-SV-2627-0007', idt: '10-01-2027', val: 59000, itms: [{ txval: 50000, rt: 18, iamt: 9000, csamt: 0 }] }] },
    { exp_typ: 'WOPAY', inv: [{ inum: 'CI-SV-2627-0008', idt: '10-01-2027', val: 30000, itms: [{ txval: 30000, rt: 0, iamt: 0, csamt: 0 }] }] },
  ], 'an export invoice in 6A, by whether IGST was paid; a note on an export is no 6A invoice');
  assert.deepEqual(j.cdnur, [
    { typ: 'B2CL', ntty: 'C', nt_num: 'CI-CN-2627-0010', nt_dt: '10-01-2027', val: 210000, pos: '06',
      itms: [{ num: 1, itm_det: { rt: 5, txval: 200000, iamt: 10000, csamt: 0 } }] },
    { typ: 'EXPWP', ntty: 'C', nt_num: 'CI-CN-2627-0009', nt_dt: '10-01-2027', val: 5900, itms: [{ num: 1, itm_det: { rt: 18, txval: 5000, iamt: 900, csamt: 0 } }] },
    { typ: 'EXPWOP', ntty: 'D', nt_num: 'CI-DN-2627-0011', nt_dt: '10-01-2027', val: 1000, itms: [{ num: 1, itm_det: { rt: 0, txval: 1000, iamt: 0, csamt: 0 } }] },
  ], 'a B2CL note with its place of supply; a note on an export by whether IGST was paid');
  assert.doesNotMatch(JSON.stringify(j.exp), /"sb(pcode|num|dt)"/, 'General Accounting holds no shipping bill for these: none is made up');
  // a document that does carry its shipping bill reports it
  const held = { ...s.exp[0], shipping_bill: { port_code: 'INIXY1', number: '7654321', date: '2027-01-12' } };
  const withBill = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: { ...s, exp: [held] } });
  assert.deepEqual(withBill.exp[0].inv[0], { inum: 'CI-SV-2627-0007', idt: '10-01-2027', val: 59000, sbpcode: 'INIXY1', sbnum: '7654321', sbdt: '12-01-2027',
    itms: [{ txval: 50000, rt: 18, iamt: 9000, csamt: 0 }] });
  // the numbers as issued, here as everywhere
  const erp = L.gaGstr1({ rows: [exp({ voucher_id: 12, number: 'CI-SV-2627-0012', source_type: 'sales.invoice', reference: 'EXP/0042', total_paise: 5900000,
    taxable_value_paise: 5000000, igst_paise: 900000 })], docs: [], bookState: '03', b2clOver: 100000 });
  assert.equal(L.gaGstr1Json({ gstin: 'x', periodKey: '2027-01', sections: erp }).exp[0].inv[0].inum, 'EXP/0042');
});

// The number a document is reported by (design 2026-11-21, "Settled after the design check"): what the ERP or an import made carries the
// ERP's or Tally's own invoice number in its reference; an invoice made here reports its voucher number, whatever its reference says.
test('the document number: an ERP or imported voucher reports its reference, one made here its voucher number', () => {
  assert.equal(L.gaDocNoOf({ source_type: 'sales.invoice', reference: 'CI/INV/0042', number: 'CI-SV-2627-0007' }), 'CI/INV/0042');
  assert.equal(L.gaDocNoOf({ source_type: 'tally', reference: '118', number: 'CI-SV-2627-0008' }), '118');
  assert.equal(L.gaDocNoOf({ source_type: 'sheet', reference: ' S-12 ', number: 'CI-SV-2627-0009' }), 'S-12');
  assert.equal(L.gaDocNoOf({ source_type: null, reference: 'PO-7781 (Demo)', number: 'CI-SV-2627-0010' }), 'CI-SV-2627-0010',
    'made here: its reference is the buyer\'s order number, say, never the invoice\'s');
  assert.equal(L.gaDocNoOf({ reference: 'PO-7781 (Demo)', number: 'CI-SV-2627-0011' }), 'CI-SV-2627-0011');
  assert.equal(L.gaDocNoOf({ source_type: 'recurring', reference: 'Monthly rent (Demo)', number: 'CI-SV-2627-0012' }), 'CI-SV-2627-0012',
    'a working of General Accounting\'s own is made here too');
  assert.equal(L.gaDocNoOf({ source_type: 'sales.invoice', reference: '  ', number: 'CI-SV-2627-0013' }), 'CI-SV-2627-0013', 'no reference: the voucher number');
  assert.equal(L.gaDocNoOf({}), '');
});

test('the document number rule knows every source: the ERP\'s and the imports\' are made outside, General Accounting\'s own workings are made here', () => {
  const erp = [...read('./ga-sources/index.js').matchAll(/'([a-z]+\.[a-z_]+)': /g)].map(m => m[1]);
  const adapters = [...new Set(readdirSync(new URL('./ga-sources/', import.meta.url)).filter(f => f.endsWith('.js'))
    .flatMap(f => [...read(`./ga-sources/${f}`).matchAll(/^\s+type: '([a-z0-9_.-]+)',/gm)].map(m => m[1])))];
  assert.ok(adapters.length >= 11 && erp.length >= 11, `non-vacuous: ${adapters.length} adapters, ${erp.length} ERP types`);
  for (const type of [...adapters, ...erp]) assert.equal(L.gaMadeOutside(type), true, type);
  const imports = JSON.parse(/const GA_SOURCES = (\[[^\]]*\]);/.exec(read('./ga-migration.js'))[1].replace(/'/g, '"'));
  assert.deepEqual(imports, ['tally', 'sheet']);
  for (const type of imports) assert.equal(L.gaMadeOutside(type), true, type);
  // General Accounting's own workings: every source_type its server code writes as a word of its own
  const code = readdirSync(new URL('./', import.meta.url)).filter(f => /^ga-[a-z0-9-]+\.js$/.test(f) && !f.endsWith('.test.js')).map(f => read(`./${f}`)).join('\n')
    + read('../../client/src/lib/general-accounting/core.js');
  const own = [...new Set([
    ...[...code.matchAll(/source_type: '([a-z_]+)'/g)].map(m => m[1]),
    ...[...code.matchAll(/source_type: single \? '([a-z_]+)' : '([a-z_]+)'/g)].flatMap(m => [m[1], m[2]]),
    ...[...code.matchAll(/const GA_[A-Z]+_SOURCE = '([a-z_]+)';/g)].map(m => m[1]),
  ])].sort();
  assert.deepEqual(own, ['assets', 'bank_line', 'bank_lines', 'closing_stock', 'deposit_slip', 'pdc', 'recurring', 'yearend']);
  for (const type of own) assert.equal(L.gaMadeOutside(type), false, type);
  for (const nothing of [null, undefined, '', 7]) assert.equal(L.gaMadeOutside(nothing), false, String(nothing));
});

test('GSTR-1, its documents issued, the IRP and the e-way bill JSON go by the number as issued; a problem still names the voucher', () => {
  const erp = row({ voucher_id: 41, number: 'CI-SV-2627-0041', source_type: 'sales.invoice', reference: 'CI/INV/0042' });
  const here = row({ voucher_id: 42, number: 'CI-SV-2627-0042', reference: 'PO-7781 (Demo)' });
  const note = row({ voucher_id: 43, voucher_type: 'credit_note', number: 'CI-CN-2627-0043', source_type: 'tally', reference: 'CN/7', total_paise: 1050000,
    taxable_value_paise: 1000000, cgst_paise: 25000, sgst_paise: 25000 });
  const large = row({ voucher_id: 44, number: 'CI-SV-2627-0044', source_type: 'sales.invoice', reference: 'CI/INV/0043', party_gstin: null, supply_type: 'b2c',
    place_of_supply: '06', total_paise: 21000000, taxable_value_paise: 20000000, igst_paise: 1000000, cgst_paise: 0, sgst_paise: 0, hsn_sac: null });
  const docs = L.gaDocSeries([
    { voucher_type: 'sales', number: 'CI-SV-2627-0041', source_type: 'sales.invoice', reference: 'CI/INV/0042' },
    { voucher_type: 'sales', number: 'CI-SV-2627-0044', source_type: 'sales.invoice', reference: 'CI/INV/0043' },
    { voucher_type: 'sales', number: 'CI-SV-2627-0045', source_type: 'sales.invoice', reference: 'CI/INV/0044', reversed: true },
    { voucher_type: 'sales', number: 'CI-SV-2627-0042', reference: 'PO-7781 (Demo)' },
    { voucher_type: 'credit_note', number: 'CI-CN-2627-0043', source_type: 'tally', reference: 'CN/7' },
  ]);
  assert.deepEqual(docs.filter(d => d.doc_type === 'Invoices for outward supply').map(d => [d.series, d.from, d.to, d.total, d.cancelled]),
    [['CI-SV-2627-', 'CI-SV-2627-0042', 'CI-SV-2627-0042', 1, 0], ['CI/INV/', 'CI/INV/0042', 'CI/INV/0044', 3, 1]], 'the ERP\'s series as it issued it');
  assert.deepEqual(docs.find(d => d.doc_type === 'Credit Note').from, 'CN/7');
  const s = L.gaGstr1({ rows: [erp, here, note, large], docs, bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.b2b.map(d => [d.voucher_id, d.number, d.doc_no]), [[41, 'CI-SV-2627-0041', 'CI/INV/0042'], [42, 'CI-SV-2627-0042', 'CI-SV-2627-0042']]);
  assert.ok(s.problems.some(p => p.code === 'no_hsn' && p.number === 'CI-SV-2627-0044'), 'a problem names the voucher to open');
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', sections: s });
  assert.deepEqual(j.b2b[0].inv.map(i => i.inum), ['CI/INV/0042', 'CI-SV-2627-0042']);
  assert.deepEqual(j.cdnr[0].nt.map(n => n.nt_num), ['CN/7']);
  assert.deepEqual(j.b2cl[0].inv.map(i => i.inum), ['CI/INV/0043']);
  assert.deepEqual(j.doc_issue.doc_det.find(d => d.doc_typ === 'Invoices for outward supply').docs.map(d => [d.from, d.to]),
    [['CI-SV-2627-0042', 'CI-SV-2627-0042'], ['CI/INV/0042', 'CI/INV/0044']]);
  const seller = { gstin: gstinOf('03', 'AAZPD0001Q'), legal_name: 'Demo Carton Works (Demo)', state_code: '03' };
  const doc = { voucher_type: 'sales', voucher_date: '2027-01-10', party_gstin: B2B_GSTIN, number: 'CI-SV-2627-0041', total_paise: 10500000, place_of_supply: '03',
    lines: [{ hsn_sac: '481910', description: 'Cartons', rate: 5, taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000, sgst_paise: 250000, cess_paise: 0 }] };
  assert.equal(L.gaIrpJson({ ...doc, source_type: 'sales.invoice', reference: 'CI/INV/0042' }, seller).json.DocDtls.No, 'CI/INV/0042');
  assert.equal(L.gaIrpJson({ ...doc, reference: 'PO-7781 (Demo)' }, seller).json.DocDtls.No, 'CI-SV-2627-0041');
  assert.equal(L.gaEwbJson([{ ...doc, source_type: 'tally', reference: '118' }], seller).billLists[0].docNo, '118');
  assert.equal(L.gaEwbJson([{ ...doc, reference: 'PO-7781 (Demo)' }], seller).billLists[0].docNo, 'CI-SV-2627-0041');
  // two documents of a period under one number: the portal knows a document by its number, so it is said, by both vouchers
  const twice = L.gaGstr1({ rows: [erp, row({ voucher_id: 45, number: 'CI-SV-2627-0045', source_type: 'sales.invoice', reference: 'CI/INV/0042', party_gstin: gstinOf('07', 'AADFV2222L'), place_of_supply: '07', igst_paise: 500000, cgst_paise: 0, sgst_paise: 0 })],
    bookState: '03', b2clOver: 100000 });
  assert.deepEqual(twice.problems.filter(p => p.code === 'dup_doc_no').map(p => [p.voucher_id, p.number]), [[45, 'CI-SV-2627-0045']]);
  assert.match(twice.problems.find(p => p.code === 'dup_doc_no').message, /CI\/INV\/0042.*CI-SV-2627-0041/);
});

test('GSTR-3B from the books: 3.1(a) to (e), 3.2, and table 4 with blocked credit reversed in 4B(1) and ineligible in 4D(2)', () => {
  const outward = GSTR1_ROWS.concat([row({ voucher_id: 7, supply_type: 'export', party_gstin: null, place_of_supply: '96', taxable_value_paise: 500000, igst_paise: 0, cgst_paise: 0, sgst_paise: 0 })]);
  const inward = [
    { voucher_id: 20, voucher_type: 'purchase', itc_eligibility: 'eligible', taxable_value_paise: 5000000, igst_paise: 900000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, hsn_sac: '4810' },
    { voucher_id: 21, voucher_type: 'purchase', itc_eligibility: 'blocked', taxable_value_paise: 100000, igst_paise: 0, cgst_paise: 9000, sgst_paise: 9000, cess_paise: 0, hsn_sac: '8703' },
    { voucher_id: 22, voucher_type: 'purchase', itc_eligibility: 'eligible', reverse_charge: true, taxable_value_paise: 200000, igst_paise: 0, cgst_paise: 5000, sgst_paise: 5000, cess_paise: 0, hsn_sac: '996511' },
    { voucher_id: 23, voucher_type: 'debit_note', itc_eligibility: 'eligible', taxable_value_paise: 1000000, igst_paise: 180000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, hsn_sac: '4810' },
    { voucher_id: 24, voucher_type: 'purchase', itc_eligibility: 'ineligible', taxable_value_paise: 100000, igst_paise: 18000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, hsn_sac: '4810' },
  ];
  const w = L.gaGstr3b({ outward, inward, bookState: '03' });
  assert.equal(w.t31.a.taxable_value_paise, 10000000 + 20000000 + 1000000 + 5000000 - 1000000);
  assert.equal(w.t31.b.taxable_value_paise, 500000);
  assert.equal(w.t31.c.taxable_value_paise, 300000);
  assert.equal(w.t31.d.cgst_paise, 5000, 'reverse charge inward');
  assert.deepEqual(w.t32.map(x => [x.place_of_supply, x.taxable_value_paise]), [['06', 25000000]]);
  assert.equal(w.t4.a5_all_other.igst_paise, 900000 - 180000, 'a debit note to the vendor takes credit away');
  assert.equal(w.t4.a3_reverse_charge.cgst_paise, 5000);
  assert.equal(w.t4.b1_rules_and_17_5.cgst_paise, 9000);
  assert.equal(w.t4.d2_ineligible.igst_paise, 18000);
  assert.equal(w.t4.c_net.cgst_paise, 9000 + 5000 - 9000);
  assert.deepEqual(w.t4.b1_rules_and_17_5.voucher_ids, [21]);

  // the same working as the GST portal's JSON (the GSTN keys, format to confirm), in rupees, for the month
  const j = L.gaGstr3bJson({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-01', working: w });
  assert.equal(j.gstin, gstinOf('03', 'AAZPD0001Q'));
  assert.equal(j.ret_period, '012027');
  assert.deepEqual(j.sup_details.osup_det, { txval: 350000, iamt: 19000, camt: 3150, samt: 3150, csamt: 0 }, '3.1(a)');
  assert.deepEqual(j.sup_details.osup_zero, { txval: 5000, iamt: 0, csamt: 0 }, '3.1(b)');
  assert.deepEqual(j.sup_details.osup_nil_exmp, { txval: 3000 }, '3.1(c)');
  assert.deepEqual(j.sup_details.isup_rev, { txval: 2000, iamt: 0, camt: 50, samt: 50, csamt: 0 }, '3.1(d)');
  assert.deepEqual(j.sup_details.osup_nongst, { txval: 0 }, '3.1(e)');
  assert.deepEqual(j.inter_sup.unreg_details, [{ pos: '06', txval: 250000, iamt: 19000 }], '3.2');
  assert.deepEqual(j.itc_elg.itc_avl.map(x => [x.ty, x.iamt, x.camt]), [['IMPG', 0, 0], ['IMPS', 0, 0], ['ISRC', 0, 50], ['ISD', 0, 0], ['OTH', 7200, 90]], '4A');
  assert.deepEqual(j.itc_elg.itc_rev.map(x => [x.ty, x.camt]), [['RUL', 90], ['OTH', 0]], '4B');
  assert.deepEqual(j.itc_elg.itc_net, { iamt: 7200, camt: 50, samt: 50, csamt: 0 }, '4C');
  assert.deepEqual(j.itc_elg.itc_inelg.map(x => [x.ty, x.iamt]), [['RUL', 0], ['OTH', 180]], '4D');
  assert.equal(L.gaGstr3bJson({ gstin: 'x', periodKey: '2026-27-Q4', working: w }).ret_period, '032027', 'a quarter\'s last month');
  assert.doesNotMatch(JSON.stringify(j), /voucher_ids|_paise/, 'the portal\'s keys only');
});

test('GSTR-1 places each row by itself: a mixed invoice\'s taxable line in B2B and its exempt line in Table 8; SEZ mixed with regular is said', () => {
  const rows = [
    // one invoice to a registered buyer: a taxable line and an exempt one (the invoice's value is the whole voucher's)
    row({ voucher_id: 31, number: 'CI-SV-2627-0031', total_paise: 10700000 }),
    row({ voucher_id: 31, number: 'CI-SV-2627-0031', total_paise: 10700000, supply_type: 'exempt', hsn_sac: '4903', rate: 0, taxable_value_paise: 200000, cgst_paise: 0, sgst_paise: 0 }),
    // one invoice to an unregistered buyer: a taxable line (B2CS) and a nil-rated one
    row({ voucher_id: 32, number: 'CI-SV-2627-0032', party_gstin: null, supply_type: 'b2c', total_paise: 1480000, rate: 18, taxable_value_paise: 1000000, cgst_paise: 90000, sgst_paise: 90000 }),
    row({ voucher_id: 32, number: 'CI-SV-2627-0032', party_gstin: null, supply_type: 'nil', total_paise: 1480000, hsn_sac: '4903', rate: 0, taxable_value_paise: 300000, cgst_paise: 0, sgst_paise: 0 }),
    // a registered buyer's invoice with a non-GST line
    row({ voucher_id: 33, number: 'CI-SV-2627-0033', total_paise: 1100000, taxable_value_paise: 1000000, cgst_paise: 25000, sgst_paise: 25000 }),
    row({ voucher_id: 33, number: 'CI-SV-2627-0033', total_paise: 1100000, supply_type: 'non_gst', hsn_sac: '2710', rate: 0, taxable_value_paise: 50000, cgst_paise: 0, sgst_paise: 0 }),
    // an SEZ line and a regular one on one invoice: placed, and said
    row({ voucher_id: 34, number: 'CI-SV-2627-0034', place_of_supply: '06', supply_type: 'sez', total_paise: 2100000, taxable_value_paise: 1000000, igst_paise: 50000, cgst_paise: 0, sgst_paise: 0 }),
    row({ voucher_id: 34, number: 'CI-SV-2627-0034', place_of_supply: '06', total_paise: 2100000, taxable_value_paise: 1000000, igst_paise: 50000, cgst_paise: 0, sgst_paise: 0 }),
  ];
  const s = L.gaGstr1({ rows, bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.b2b.map(d => [d.number, d.taxable_value_paise, d.value_paise, d.items.map(i => i.rate)]),
    [['CI-SV-2627-0031', 10000000, 10700000, [5]], ['CI-SV-2627-0033', 1000000, 1100000, [5]], ['CI-SV-2627-0034', 2000000, 2100000, [5]]],
    'only the taxable lines; the value is the whole invoice');
  assert.deepEqual(s.b2cs.map(x => [x.supply, x.place_of_supply, x.rate, x.taxable_value_paise, x.voucher_ids]), [['INTRA', '03', 18, 1000000, [32]]]);
  const nil = Object.fromEntries(s.nil.map(n => [n.recipient, n]));
  assert.deepEqual([nil.Registered.supply, nil.Registered.exempt_paise, nil.Registered.non_gst_paise, nil.Registered.voucher_ids], ['Intra-State', 200000, 50000, [31, 33]]);
  assert.deepEqual([nil.Unregistered.nil_paise, nil.Unregistered.voucher_ids], [300000, [32]]);
  assert.ok(s.hsn_b2b.some(h => h.hsn_sac === '4903' && h.rate === 0 && h.taxable_value_paise === 200000), 'an exempt line is in the HSN summary at 0%');
  assert.equal(s.b2b.find(d => d.number === 'CI-SV-2627-0034').invoice_type, 'SEZ with payment');
  assert.deepEqual(s.problems.map(p => [p.code, p.number]), [['mixed_sez', 'CI-SV-2627-0034']]);
  assert.equal(s.totals.taxable_value_paise, 10000000 + 1000000 + 1000000 + 2000000, 'Table 8 is not liability');
  // the whole-voucher view this replaces: the first row's type decided it all, and the exempt line was B2B
  assert.ok(!s.b2b.some(d => d.items.some(i => i.rate === 0)));
});

test('GSTR-1 Table 11: GST on a receipt\'s advance in 11A and an adjustment in 11B, by place and rate; never B2B, B2CS or HSN; 3B 3.1(a) the same, never 3.2', () => {
  const rows = [
    row({}),
    // Receivables books GST on an advance as an outward row on the receipt (supply type b2b or b2c by the payer's GSTIN)
    row({ voucher_id: 41, voucher_type: 'receipt', number: 'CI-RC-2627-0041', total_paise: 118000, hsn_sac: '998912', description: 'GST on advance received (services)', rate: 18,
      taxable_value_paise: 100000, cgst_paise: 9000, sgst_paise: 9000 }),
    row({ voucher_id: 42, voucher_type: 'receipt', number: 'CI-RC-2627-0042', party_gstin: null, supply_type: 'b2c', place_of_supply: '06', total_paise: 59000, hsn_sac: '998912',
      rate: 18, taxable_value_paise: 50000, igst_paise: 9000, cgst_paise: 0, sgst_paise: 0 }),
    // an earlier advance set against this period's invoice: section code advance_adjustment, figures positive
    row({ voucher_id: 43, voucher_type: 'journal', number: 'CI-JV-2627-0043', section_code: 'advance_adjustment', total_paise: 18000, hsn_sac: '998912', rate: 18,
      taxable_value_paise: 100000, cgst_paise: 9000, sgst_paise: 9000 }),
  ];
  assert.deepEqual([L.gaAdvanceOf(rows[1]), L.gaAdvanceOf(rows[3]), L.gaAdvanceOf(rows[0]), L.gaAdvanceOf({ section_code: '11A(2)' }), L.gaAdvanceOf({ section_code: '11B (1)' })],
    ['received', 'adjusted', null, 'received', 'adjusted']);
  const s = L.gaGstr1({ rows, bookState: '03', b2clOver: 100000 });
  assert.deepEqual(s.b2b.map(d => d.voucher_id), [1], 'the registered payer\'s advance is not a B2B invoice');
  assert.deepEqual(s.b2cs, [], 'nor the unregistered payer\'s a B2CS supply');
  assert.deepEqual(s.at.map(a => [a.supply, a.place_of_supply, a.rate, a.taxable_value_paise, a.igst_paise, a.cgst_paise, a.voucher_ids]),
    [['INTRA', '03', 18, 100000, 0, 9000, [41]], ['INTER', '06', 18, 50000, 9000, 0, [42]]]);
  assert.deepEqual(s.txpd.map(a => [a.supply, a.place_of_supply, a.rate, a.taxable_value_paise, a.sgst_paise, a.voucher_ids]), [['INTRA', '03', 18, 100000, 9000, [43]]]);
  assert.deepEqual(s.hsn_b2b.map(h => h.hsn_sac), ['481910'], 'advances are not in the HSN summary');
  assert.equal(s.totals.taxable_value_paise, 10000000 + 100000 + 50000 - 100000);
  assert.deepEqual([s.totals.cgst_paise, s.totals.igst_paise], [250000 + 9000 - 9000, 9000]);
  assert.deepEqual(s.problems, []);
  const j = L.gaGstr1Json({ gstin: gstinOf('03', 'AAZPD0001Q'), periodKey: '2027-02', sections: s });
  assert.deepEqual(j.at, [
    { pos: '03', sply_ty: 'INTRA', itms: [{ rt: 18, ad_amt: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 }] },
    { pos: '06', sply_ty: 'INTER', itms: [{ rt: 18, ad_amt: 500, iamt: 90, camt: 0, samt: 0, csamt: 0 }] },
  ]);
  assert.deepEqual(j.txpd.map(x => [x.pos, x.itms[0].ad_amt]), [['03', 1000]]);
  assert.equal(j.b2b.length, 1);
  // documents issued: the receipt voucher issued for the advance
  assert.deepEqual(L.gaDocSeries([{ voucher_type: 'receipt', number: 'CI-RC-2627-0041' }, { voucher_type: 'receipt', number: 'CI-RC-2627-0042' }]).map(d => [d.doc_type, d.total]),
    [['Receipt voucher', 2]]);
  const w = L.gaGstr3b({ outward: rows, inward: [], bookState: '03' });
  assert.equal(w.t31.a.taxable_value_paise, 10000000 + 100000 + 50000 - 100000);
  assert.equal(w.t31.a.igst_paise, 9000);
  assert.deepEqual(w.t32, [], 'an inter-State advance from an unregistered payer is kept out of 3.2 (to confirm)');
  assert.deepEqual([w.advances.received.cgst_paise, w.advances.received.igst_paise, w.advances.adjusted.cgst_paise], [9000, 9000, 9000]);
  assert.deepEqual(w.advances.received.voucher_ids, [41, 42]);
});

// ── GSTR-2B ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const SUP = gstinOf('06', 'AABCG4321T');
const heads = (igst, taxable = igst * 5) => ({ taxable_value_paise: taxable, igst_paise: igst, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 });
test('GSTR-2B match: matched, amounts differ, probable, in books only (ITC at risk), in 2B only, and IMS rejects put credit at risk', () => {
  const books = [
    { key: 1, voucher_id: 1, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB/0101', ...heads(900000) },
    { key: 2, voucher_id: 2, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB-102', ...heads(900000) },
    { key: 3, voucher_id: 3, supplier_gstin: SUP, doc_type: 'credit_note', doc_no: 'OUR-DN-1', ...heads(18000) },
    { key: 4, voucher_id: 4, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB-104', ...heads(50000) },
    { key: 5, voucher_id: 5, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB-105', ...heads(10000) },
  ];
  const portal = [
    { id: 11, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'gb 101', itc_available: 'yes', ...heads(900000) },
    { id: 12, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB102', itc_available: 'yes', ...heads(800000) },
    { id: 13, supplier_gstin: SUP, doc_type: 'credit_note', doc_no: 'CN-77', itc_available: 'yes', ...heads(18000) },
    { id: 15, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB-105', itc_available: 'yes', ...heads(10000) },
    { id: 16, supplier_gstin: SUP, doc_type: 'invoice', doc_no: 'GB-999', itc_available: 'no', ...heads(7000) },
  ];
  const m = L.gaMatch2b({ books, portal, ims: [{ supplier_gstin: SUP, doc_type: 'invoice', doc_key: L.gaDocKey('GB-105'), action: 'reject' }] });
  const by = k => m.rows.find(r => r.books?.key === k);
  assert.equal(by(1).status, 'matched', 'GB/0101 is gb 101');
  assert.equal(by(2).status, 'amount_differs');
  assert.equal(by(2).at_risk_paise, 100000);
  assert.equal(by(3).status, 'probable', 'a note numbered by the other side');
  assert.equal(by(4).status, 'books_only');
  assert.equal(by(4).at_risk_paise, 50000);
  assert.equal(by(5).ims, 'reject');
  assert.equal(by(5).at_risk_paise, 10000, 'rejected in IMS: at risk');
  assert.equal(m.rows.find(r => r.portal?.id === 16).status, 'portal_only');
  assert.deepEqual(m.summary, { matched: 2, amount_differs: 1, probable: 1, books_only: 1, portal_only: 1, at_risk_paise: 160000 });
  assert.equal(L.gaDocKey('INV/0012'), L.gaDocKey('inv-12'));
  assert.equal(L.gaDocKey('GB101'), 'GB101', 'a zero inside the number stays');
  assert.equal(L.gaDocKey('0100'), '100');
});

test('a GSTR-2B file read: the JSON seen in downloads (format to confirm) and a sheet by its column names', () => {
  const json = { data: { docdata: {
    b2b: [{ ctin: SUP, trdnm: 'Greyleaf Boards Pvt Ltd (Demo)', supprd: '012027', inv: [{ inum: 'GB-101', dt: '05-01-2027', val: 59000, pos: '03', rev: 'N', itcavl: 'Y', txval: 50000, igst: 9000, cgst: 0, sgst: 0, cess: 0 }] }],
    cdnr: [{ ctin: SUP, nt: [{ ntnum: 'CN-77', typ: 'C', dt: '20-01-2027', val: 1180, txval: 1000, igst: 180 }] }],
  } } };
  const a = L.gaRead2b(json);
  assert.deepEqual(a.problems, []);
  assert.equal(a.lines.length, 2);
  assert.deepEqual([a.lines[0].doc_date, a.lines[0].igst_paise, a.lines[0].itc_available, a.lines[0].place_of_supply], ['2027-01-05', 900000, 'yes', '03']);
  assert.equal(a.lines[1].doc_type, 'credit_note');
  const sheet = [
    ['Goods and Services Tax - GSTR-2B'],
    ['GSTIN of supplier', 'Trade/Legal name', 'Invoice number', 'Invoice type', 'Invoice Date', 'Invoice Value(₹)', 'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', 'Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)', 'ITC Availability'],
    [SUP, 'Greyleaf Boards Pvt Ltd (Demo)', 'GB-101', 'Regular', '05/01/2027', '59,000.00', '03-Punjab', 'No', '50,000.00', '9,000.00', '0', '0', '0', 'Yes'],
  ];
  const b = L.gaRead2b(sheet);
  assert.deepEqual(b.problems, []);
  assert.deepEqual([b.lines[0].doc_no, b.lines[0].doc_value_paise, b.lines[0].place_of_supply, b.lines[0].reverse_charge], ['GB-101', 5900000, '03', false]);
  assert.match(L.gaRead2b({ foo: 1 }).problems[0], /docdata/);
  // and the server's own check of a line
  assert.equal(gaClean2bLine(b.lines[0], 0).supplier_gstin, SUP);
  assert.throws(() => gaClean2bLine({ ...b.lines[0], doc_no: '' }, 0), refusal(400, 'GA_BAD_INPUT', 'lines[0].doc_no'));
  assert.throws(() => gaClean2bLine({ ...b.lines[0], igst_paise: 1.5 }, 0), refusal(400, 'GA_BAD_AMOUNT', 'lines[0].igst_paise'));
});

// ── ITC workings ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('rule 37: a bill unpaid after 180 days reverses its ITC in proportion; rule 42 and rule 89(5) as the rules write them', () => {
  assert.equal(L.gaItc180({ bill_date: '2027-01-05', amount_paise: 5900000, outstanding_paise: 5900000, itc_paise: 900000 }, '2027-07-04'), null, '180 days exactly: not yet');
  const flag = L.gaItc180({ bill_date: '2027-01-05', amount_paise: 5900000, outstanding_paise: 2950000, itc_paise: 900000 }, '2027-07-10');
  assert.deepEqual(flag, { days: 186, deadline: '2027-07-04', reverse_paise: 450000 });
  assert.equal(L.gaItc180({ bill_date: '2027-01-05', amount_paise: 5900000, outstanding_paise: 0, itc_paise: 900000 }, '2027-12-31'), null, 'paid in full');
  // r.42: T 1,00,000; T1 0; T2 5,000; T3 10,000 → C1 85,000; T4 15,000 → C2 70,000; E/F = 1/4 → D1 17,500; D2 5% → 3,500; C3 49,000
  const w = L.gaRule42({ T: 10000000, T2: 500000, T3: 1000000, T4: 1500000, E: 2500000, F: 10000000, nonBusiness: true });
  assert.deepEqual(w, { C1: 8500000, C2: 7000000, D1: 1750000, D2: 350000, C3: 4900000, reverse_paise: 2100000 });
  assert.equal(L.gaRule42({ T: 100, F: 0 }).D1, 0);
  // r.89(5): (turnover 50,00,000 × ITC 9,00,000 ÷ ATT 60,00,000) − (tax 2,50,000 × ITC 9,00,000 ÷ ITC 10,00,000) = 7,50,000 − 2,25,000
  const r = L.gaInvertedRefund({ turnover_inverted: 500000000, net_itc: 90000000, adjusted_total_turnover: 600000000, tax_payable_inverted: 25000000, itc_inputs_and_services: 100000000 });
  assert.deepEqual(r, { first_paise: 75000000, second_paise: 22500000, max_refund_paise: 52500000 });
  assert.equal(L.gaInvertedRefund({ adjusted_total_turnover: 0 }), null);
});

// ── TDS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const DEPOSIT = GA_SEED_RULES.find(r => r.rule_key === 'IN.TDS.DEPOSIT').params;
const INTEREST = GA_SEED_RULES.find(r => r.rule_key === 'IN.TDS.INTEREST').params;
test('TDS: the deposit day (7th; March\'s 30 April), months counted the calendar way, and 1.5% a month on a late deposit', () => {
  assert.equal(L.gaTdsDueOn('2027-01-15', DEPOSIT), '2027-02-07');
  assert.equal(L.gaTdsDueOn('2027-03-31', DEPOSIT), '2027-04-30');
  assert.equal(L.gaTdsDueOn('2026-12-31', DEPOSIT), '2027-01-07');
  assert.equal(L.gaMonthsTouched('2027-01-15', '2027-02-10'), 2);
  assert.equal(L.gaMonthsTouched('2027-01-15', '2027-01-20'), 1);
  assert.equal(L.gaMonthsTouched('2027-01-15', '2027-01-15'), 0);
  const onTime = L.gaTdsLateInterest({ amount_paise: 80000, deducted_on: '2027-01-15', paid_on: '2027-02-07', asOn: '2027-06-30', deposit: DEPOSIT, interest: INTEREST });
  assert.deepEqual([onTime.late, onTime.interest_paise], [false, 0]);
  const late = L.gaTdsLateInterest({ amount_paise: 80000, deducted_on: '2027-01-15', paid_on: '2027-02-15', asOn: '2027-06-30', deposit: DEPOSIT, interest: INTEREST });
  assert.deepEqual([late.late, late.months, late.interest_paise], [true, 2, 2400], '₹800 × 1.5% × 2');
  const unpaid = L.gaTdsLateInterest({ amount_paise: 100000, deducted_on: '2027-01-15', paid_on: null, asOn: '2027-04-10', deposit: DEPOSIT, interest: INTEREST });
  assert.deepEqual([unpaid.late, unpaid.months, unpaid.interest_paise], [true, 4, 6000], 'unpaid: as on the day asked');
  assert.equal(L.gaTdsLateInterest({ amount_paise: 100000, deducted_on: '2027-01-15', asOn: '2027-04-10', deposit: DEPOSIT, interest: null }).interest_paise, 0, 'no rule, no interest');
});

const CONTRACT = { rule_key: 'IN.TDS.393.CONTRACT', params: GA_SEED_RULES.find(r => r.rule_key === 'IN.TDS.393.CONTRACT').params };
test('Form 140 checks: PAN shape and absence, a missing challan, a rate that is not the rule\'s, a sum that is not the rate, thresholds', () => {
  const ok = { party_pan: 'AABFR2468M', deductee_kind: 'firm', rate: 2, taxable_value_paise: 4000000, withheld_paise: 80000, challan: { id: 1 }, rule_key: 'IN.TDS.393.CONTRACT' };
  assert.deepEqual(L.gaForm140Checks(ok, { rule: CONTRACT, aggregate_paise: 4000000 }), []);
  const codes = (r, opts = {}) => L.gaForm140Checks(r, { rule: CONTRACT, aggregate_paise: 4000000, ...opts }).map(c => c.code).sort();
  assert.deepEqual(codes({ ...ok, challan: null }), ['no_challan']);
  assert.deepEqual(codes({ ...ok, party_pan: null, rate: 2 }), ['no_pan', 'rate_mismatch'], 'no PAN: 20%');
  assert.deepEqual(codes({ ...ok, party_pan: null, rate: 20, withheld_paise: 800000 }), ['no_pan']);
  assert.deepEqual(codes({ ...ok, party_pan: 'ABC123' }), ['bad_pan', 'rate_mismatch']);
  assert.deepEqual(codes({ ...ok, rate: 1, withheld_paise: 40000 }), ['rate_mismatch'], 'a firm is 2%');
  assert.deepEqual(codes({ ...ok, withheld_paise: 70000 }), ['amount_mismatch']);
  assert.deepEqual(codes({ ...ok, party_pan: 'AABPR2468M' }), ['kind_mismatch'], 'the PAN says an individual; the row\'s own kind decides its rate');
  assert.deepEqual(codes({ ...ok, taxable_value_paise: 2000000, withheld_paise: 40000 }, { aggregate_paise: 2000000 }), ['under_threshold']);
  assert.deepEqual(L.gaForm140Checks(ok, { rule: null }).map(c => c.code), ['no_rule']);
});

test('TDS receivable against 26AS: matched by amount, date and a shared name; credits at risk; credits not in the books', () => {
  const books = [
    { id: 1, party_name: 'Northwind Remedies Pvt Ltd (Demo)', voucher_date: '2027-02-10', withheld_paise: 200000 },
    { id: 2, party_name: 'Bluepeak Pharma LLP (Demo)', voucher_date: '2027-02-12', withheld_paise: 150000 },
    { id: 3, party_name: 'Sunvale Foods Pvt Ltd (Demo)', voucher_date: '2027-02-14', withheld_paise: 99900 },
  ];
  const credits = [
    { id: 11, deductor_name: 'NORTHWIND REMEDIES PRIVATE LIMITED', txn_date: '2027-02-08', tds_deducted_paise: 200000 },
    { id: 12, deductor_name: 'SOMEONE ELSE', txn_date: '2027-02-13', tds_deducted_paise: 150050 },
    { id: 13, deductor_name: 'CORALA HEALTHCARE', txn_date: '2027-03-01', tds_deducted_paise: 50000 },
  ];
  const m = L.gaMatch26as({ books, credits });
  assert.deepEqual(m.rows.map(r => [r.books?.id ?? null, r.credit?.id ?? null, r.status]), [[1, 11, 'matched'], [2, 12, 'probable'], [3, null, 'not_in_26as'], [null, 13, 'not_in_books']]);
  assert.equal(m.summary.at_risk_paise, 99900);
  assert.equal(m.summary.unclaimed_paise, 50000);
  const sheet = L.gaRead26as([['Sr. No.', 'Name of Deductor', 'TAN of Deductor', 'Section', 'Transaction Date', 'Amount Paid / Credited', 'Tax Deducted', 'TDS Deposited', 'Status of Booking'],
    [1, 'NORTHWIND REMEDIES PRIVATE LIMITED', 'PTLN01234A', '393(1)', '08-Feb-2027', '1,00,000.00', '2,000.00', '2,000.00', 'F']]);
  assert.deepEqual(sheet.problems, []);
  assert.deepEqual([sheet.credits[0].deductor_tan, sheet.credits[0].tds_deducted_paise, sheet.credits[0].txn_date], ['PTLN01234A', 200000, '2027-02-08']);
  assert.equal(gaClean26asCredit(sheet.credits[0], 0).deductor_tan, 'PTLN01234A');
  assert.throws(() => gaClean26asCredit({ ...sheet.credits[0], deductor_tan: 'X1' }, 0), refusal(400, 'GA_BAD_INPUT', 'credits[0].deductor_tan'));
});

// ── e-Invoice and e-way bill ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('e-invoice: required, not required or To confirm from the profile and the active rule; the 30-day window; the IRP JSON (format to confirm)', () => {
  const rules = active(GA_SEED_RULES.filter(r => r.area === 'einvoice'));
  assert.equal(L.gaEinvoiceApplies({ rules: [], profile: {}, day: '2027-01-31' }).state, 'no_rule');
  assert.equal(L.gaEinvoiceApplies({ rules, profile: { einvoice: 'unknown' }, day: '2027-01-31' }).state, 'to_confirm');
  assert.equal(L.gaEinvoiceApplies({ rules, profile: { einvoice: 'unknown', aato_band: '5_to_10cr' }, day: '2027-01-31' }).state, 'required');
  assert.equal(L.gaEinvoiceApplies({ rules, profile: { einvoice: 'not_required', aato_band: '10cr_plus' }, day: '2027-01-31' }).state, 'not_required', 'the profile\'s own answer first');
  const applies = { state: 'required' };
  const doc = { voucher_type: 'sales', voucher_date: '2027-01-10', party_gstin: B2B_GSTIN, number: 'CI-SV-2627-0001', total_paise: 10500000, place_of_supply: '03',
    lines: [{ hsn_sac: '481910', description: 'Cartons', rate: 5, taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000, sgst_paise: 250000, cess_paise: 0 }] };
  assert.deepEqual(L.gaEinvoiceDoc(doc, { applies, rules, profile: { aato_band: '10cr_plus' }, today: '2027-02-15' }), { needs: true, window_ends: '2027-02-09', past_window: true });
  assert.equal(L.gaEinvoiceDoc({ ...doc, party_gstin: null }, { applies, rules, profile: {}, today: '2027-02-15' }).needs, false, 'B2C needs no IRN');
  const { json, to_fill } = L.gaIrpJson(doc, { gstin: gstinOf('03', 'AAZPD0001Q'), legal_name: 'Demo Carton Works (Demo)', state_code: '03' });
  assert.equal(json.Version, '1.1');
  assert.deepEqual(json.DocDtls, { Typ: 'INV', No: 'CI-SV-2627-0001', Dt: '10/01/2027' });
  assert.equal(json.ValDtls.TotInvVal, 105000);
  assert.equal(json.ItemList[0].IsServc, 'N');
  assert.ok(to_fill.some(t => /PIN/.test(t)));
  const ewb = active(GA_SEED_RULES.filter(r => r.rule_key === 'IN.GST.EWB.THRESHOLD'))[0];
  assert.equal(L.gaEwbNeeded(doc, ewb).needs, true);
  assert.equal(L.gaEwbNeeded({ ...doc, total_paise: 5000000 }, ewb).needs, false, '₹50,000 is not above ₹50,000');
  assert.equal(L.gaEwbNeeded({ ...doc, lines: [{ ...doc.lines[0], hsn_sac: '998912' }] }, ewb).needs, false, 'services move no goods');
  assert.equal(L.gaEwbNeeded(doc, null).needs, null);
  assert.equal(L.gaEwbJson([doc], { gstin: 'x', state_code: '03' }).billLists[0].itemList[0].cgstRate, 2.5);
});

// ── Connectors and the router ────────────────────────────────────────────────────────────────────────────────────────────────────

test('connectors: the eight of the design, each with what it needs, environment variable names only, and a local workflow', () => {
  assert.deepEqual(L.GA_CONNECTORS.map(c => c.code), ['gsp', 'irp_einvoice', 'ewaybill', 'traces', 'bank_feed', 'email', 'cloud_storage', 'ai_extraction']);
  for (const c of L.GA_CONNECTORS) {
    assert.ok(c.needs && c.local && c.does, c.code);
    assert.ok(c.env.length > 0 && c.env.every(n => /^GA_[A-Z0-9_]+$/.test(n)), c.code);
  }
});

test('the router keeps the module\'s conventions: every route at column 0, gaRequire before tx, every catch through gaMapDbError, no minting', () => {
  const src = read('./routes/ga-compliance.js');
  const routes = [...src.matchAll(/^r\.(get|post|put|delete)\('(\/general-accounting\/[^']+)'/gm)];
  assert.ok(routes.length >= 45, `${routes.length} routes`);
  const blocks = src.split(/^r\./m).slice(1);
  for (const b of blocks) {
    assert.match(b, /catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, b.slice(0, 80));
    const at = b.indexOf('tx(');
    if (at >= 0) assert.ok(/gaRequire(Profile|Export)?\(req/.test(b.slice(0, at)), `gaRequire before tx: ${b.slice(0, 80)}`);
    else assert.match(b, /gaRequire(Profile|Export)?\(req/, b.slice(0, 80));
  }
  for (const minter of ['nextNumber', 'gaSubmitVoucher', 'gaApproveVoucher', 'gaPostLocked', 'gaReverseVoucher']) {
    for (const f of ['./routes/ga-compliance.js', './ga-compliance.js', './ga-compliance-gst.js', './ga-compliance-tds.js', './ga-tax-rules-seed.js']) {
      assert.doesNotMatch(read(f), new RegExp(`\\b${minter}\\(`), `${f} calls ${minter}`);
    }
  }
  assert.doesNotMatch(read('../../client/src/lib/general-accounting/compliance.js'), /Object\.hasOwn\(/);
  assert.doesNotMatch(read('../../client/src/lib/general-accounting/compliance.js'), /^import /m, 'the lib imports nothing');
});

// ── Final review I6: the e-way bill's destination is the ship-to, its origin the dispatch-from ──────────────────────────

test('an e-way bill to a ship-to of its own carries it as the destination (type 2); a dispatch-from as the origin (type 3); both, type 4', () => {
  const seller = { gstin: '03AAACC1111C1Z5', legal_name: 'Demo Carton Works (Demo)', address: '12 Industrial Area', city: 'Demo Town', pin: '140401', state_code: '03' };
  const doc = {
    voucher_type: 'sales', number: 'CI-SV-2627-0050', voucher_date: '2027-01-10', reference: null, source_type: null, total_paise: 1050000,
    party_gstin: '06AAACZ1234C1Z9', party_name: 'Northwind Remedies Pvt Ltd (Demo)', party_address: 'Plot 4, Demo Estate', party_place: 'Sonipat', party_pin: '131001',
    place_of_supply: '06', lines: [{ description: 'Carton (Demo)', hsn_sac: '48192010', qty: 1000, unit: 'NOS', taxable_value_paise: 1000000, igst_paise: 50000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, rate: 5 }],
  };
  const plain = L.gaEwbJson([doc], seller).billLists[0];
  assert.deepEqual([plain.transactionType, plain.toAddr1, plain.toPlace, plain.toPincode, plain.toStateCode, plain.actToStateCode], [1, 'Plot 4, Demo Estate', 'Sonipat', 131001, 6, 6]);
  const ship = { name: 'Northwind Depot (Demo)', line1: 'Shed 9, Demo Logistics Park', line2: 'Gate 2', place: 'Rajpura', pin: '140401', state_code: '03', gstin: null };
  const shipped = L.gaEwbJson([{ ...doc, ship_to: ship }], seller).billLists[0];
  assert.deepEqual([shipped.transactionType, shipped.toGstin, shipped.toAddr1, shipped.toAddr2, shipped.toPlace, shipped.toPincode, shipped.toStateCode, shipped.actToStateCode],
    [2, '06AAACZ1234C1Z9', 'Shed 9, Demo Logistics Park', 'Gate 2', 'Rajpura', 140401, 6, 3], 'the buyer stays the bill-to; the goods go to the ship-to');
  const from = { name: null, line1: 'Godown 2, Demo Road', line2: null, place: 'Khanna', pin: '141401', state_code: '03', gstin: null };
  const dispatched = L.gaEwbJson([{ ...doc, dispatch_from: from }], seller).billLists[0];
  assert.deepEqual([dispatched.transactionType, dispatched.fromAddr1, dispatched.fromPlace, dispatched.fromPincode, dispatched.fromStateCode, dispatched.actFromStateCode],
    [3, 'Godown 2, Demo Road', 'Khanna', 141401, 3, 3]);
  assert.equal(L.gaEwbJson([{ ...doc, ship_to: ship, dispatch_from: from }], seller).billLists[0].transactionType, 4);
});
