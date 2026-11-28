// General Accounting — the income-tax rules of 2026-11-21 (design 2026-11-21 §E; research report and gap list of the same day), the
// pure half: the seed's new rows and versions (GA_SEED_RULES_IT2026), the two new depreciation rules (GA_ITDEP_RULES), the default
// tax codes for the new TDS natures, and what the code that already reads rules makes of them — the TCS and TDS arithmetic of the
// entry forms (gaArapBuild, gaTdsAmount) and the compliance calendar (gaCalendarItems). No database: ga-pg-income-tax-rules.test.js.
//   cd server && node --test src/ga-income-tax-rules.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as SEED from './ga-tax-rules-seed.js';
import { GA_ITDEP_RULES } from './ga-assets.js';
import { GA_DEFAULT_TAX_CODES, gaCleanRuleProposal, gaRuleParamsProblem } from './ga-compliance.js';
import { gaArapBuild, gaArapCleanForm } from './ga-arap-build.js';
import * as TDS from './ga-compliance-tds.js';
import { gaTdsAmount } from './ga-tax.js';
import { gaGstinCheckChar } from './ga-tax-in.js';
import * as L from '../../client/src/lib/general-accounting/compliance.js';

const IT = SEED.GA_SEED_RULES_IT2026 ?? [];
const ALL = SEED.GA_SEED_RULES;
const seed = (key, version = 1) => ALL.find(r => r.rule_key === key && r.version === version) ?? null;
const it = (key, version = 1) => IT.find(r => r.rule_key === key && r.version === version) ?? null;
const dep = key => GA_ITDEP_RULES.find(r => r.rule_key === key) ?? null;
const NEW_DEP_KEYS = ['IN.ITDEP.BLOCK.ENERGY', 'IN.ITDEP.COST'];
const NEW = () => [...IT, ...GA_ITDEP_RULES.filter(r => NEW_DEP_KEYS.includes(r.rule_key))];
const need = (row, what) => { assert.ok(row, `${what} is missing`); return row; };
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const active = rows => rows.map((r, i) => ({ ...r, id: 900 + i, status: 'active' }));

// Every key the design (§E) and the brief name, by where it lives. A key the registry already held in substance is not here: none.
const SEED_KEYS = [
  ['IN.TCS.SCRAP', 2], ['IN.TDS.393.PROF', 2], ['IN.TDS.393.CONTRACT', 2],
  ['IN.TDS.393.INTEREST_OTHER', 1], ['IN.TDS.393.BENEFIT', 1],
  ['IN.TDS.392.SALARY', 1], ['IN.TDS.393.NONRESIDENT', 1], ['IN.TDS.395.CERTIFICATE', 1], ['IN.TDS.LATE_FEE', 1], ['IN.TDS.PENALTY', 1],
  ['IN.TDS.FAILURE', 1], ['IN.TDS.RECEIVABLE.GOODS', 1], ['IN.IT.TRANSITION', 1],
  ['IN.TDS.RETURN.F138', 1], ['IN.TDS.RETURN.F144', 1], ['IN.TCS.RETURN.F143', 1], ['IN.TDS.CERT.F130', 1], ['IN.TDS.CERT.F131', 1],
  ['IN.TCS.CERT.F133', 1], ['IN.TCS.DEPOSIT', 1], ['IN.IT.ADVANCE_TAX', 1], ['IN.IT.RETURN.F26', 1], ['IN.IT.RETURN.ITR', 1],
  ['IN.IT.ADVANCE_TAX.INTEREST', 1], ['IN.IT.RETURN.LATE', 1], ['IN.ITAUDIT.APPLICABILITY', 1], ['IN.ITAUDIT.NOT_AUDITED_FEE', 1],
  ['IN.ITDISALLOW.TDS_DEFAULT', 1], ['IN.ITDISALLOW.STATUTORY_DUES', 1], ['IN.ITDISALLOW.EMPLOYEE_PF', 1], ['IN.ITDISALLOW.RELATED_PARTY', 1],
  ['IN.IT.COMPANY_RATE', 1], ['IN.IT.MAT', 1], ['IN.IT.EMPLOYMENT_DEDUCTION', 1], ['IN.IT.E_PAYMENT_ACCEPT', 1],
];

// The research report's Sources (docs/superpowers/specs/2026-11-21-ga-income-tax-research-report.md), exactly as it gives them.
const REPORT_URLS = new Set([
  'https://wm.incometaxindia.gov.in/w/section-392-6', 'https://wm.incometaxindia.gov.in/w/section-393-6', 'https://wm.incometaxindia.gov.in/w/section-394-6',
  'https://www.incometaxindia.gov.in/w/section-395-6', 'https://www.incometaxindia.gov.in/w/section-397-6', 'https://wm.incometaxindia.gov.in/w/section-398-6',
  'https://www.incometaxindia.gov.in/w/section-402-6', 'https://wm.incometaxindia.gov.in/w/tds-rates', 'https://wm.incometaxindia.gov.in/w/tcs-rates',
  'https://www.incometaxindia.gov.in/w/rule-212-1', 'https://wm.incometaxindia.gov.in/w/rule-215-1', 'https://wm.incometaxindia.gov.in/w/rule-216-1',
  'https://wm.incometaxindia.gov.in/w/rule-218-1', 'https://wm.incometaxindia.gov.in/w/rule-219-1', 'https://wm.incometaxindia.gov.in/w/rule-220-1',
  'https://wm.incometaxindia.gov.in/w/rule-221-1', 'https://www.incometaxindia.gov.in/w/section-427-6', 'https://www.incometaxindia.gov.in/w/section-428-6',
  'https://wm.incometaxindia.gov.in/w/section-446-5', 'https://www.incometaxindia.gov.in/w/section-446-6',
  'https://wm.incometaxindia.gov.in/web/guest/w/section-448-6', 'https://wm.incometaxindia.gov.in/web/guest/w/section-449-6',
  'https://www.incometaxindia.gov.in/w/section-461-6', 'https://www.incometaxindia.gov.in/w/section-465-6', 'https://www.incometaxindia.gov.in/w/section-33-187',
  'https://www.incometaxindia.gov.in/w/rule-25-9', 'https://www.incometaxindia.gov.in/w/appendix-i-1', 'https://wm.incometaxindia.gov.in/web/guest/w/section-29-207',
  'https://wm.incometaxindia.gov.in/w/section-35-181', 'https://www.incometaxindia.gov.in/w/section-36-178', 'https://wm.incometaxindia.gov.in/w/section-37-176',
  'https://www.incometaxindia.gov.in/w/section-39-172', 'https://www.incometaxindia.gov.in/w/section-185-79', 'https://www.incometaxindia.gov.in/w/section-186-41',
  'https://www.incometaxindia.gov.in/w/section-187-77', 'https://www.incometaxindia.gov.in/w/section-450-6', 'https://www.incometaxindia.gov.in/w/section-451-6',
  'https://www.incometaxindia.gov.in/w/section-452-6', 'https://www.incometaxindia.gov.in/w/section-63-130', 'https://www.incometaxindia.gov.in/w/rule-47-5',
  'https://wm.incometaxindia.gov.in/w/section-263-74', 'https://www.incometaxindia.gov.in/w/section-404-6', 'https://www.incometaxindia.gov.in/w/section-408-6',
  'https://www.incometaxindia.gov.in/w/section-423-6', 'https://www.incometaxindia.gov.in/w/section-424-6', 'https://www.incometaxindia.gov.in/w/section-425-6',
  'https://wm.incometaxindia.gov.in/w/section-199-78', 'https://www.incometaxindia.gov.in/w/section-200-77', 'https://www.incometaxindia.gov.in/w/section-201-76',
  'https://wm.incometaxindia.gov.in/w/section-205-76', 'https://www.incometaxindia.gov.in/w/section-206-77', 'https://wm.incometaxindia.gov.in/w/section-146-91',
  'https://www.incometaxindia.gov.in/w/tax-rates%E2%80%8B', 'https://wm.incometaxindia.gov.in/w/brief-on-budget',
  'https://wm.incometaxindia.gov.in/web/guest/w/tds-on-purchase-of-goods', 'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2221458',
  'https://www.pib.gov.in/PressReleasePage.aspx?PRID=2221416',
]);

// ── The list ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the list covers every gap of the notes: each key the design and the brief name is proposed, and nothing else is added', () => {
  for (const [key, version] of SEED_KEYS) need(it(key, version), `${key} v${version}`);
  for (const key of NEW_DEP_KEYS) need(dep(key), key);
  assert.deepEqual(IT.map(r => `${r.rule_key}#${r.version}`).sort(), SEED_KEYS.map(([k, v]) => `${k}#${v}`).sort(), 'the new seed rows are exactly the list');
  // the seed proposes them: GA_SEED_RULES holds every new row, after the rows it held before (a version 2 after its version 1)
  for (const r of IT) assert.ok(ALL.includes(r), `${r.rule_key} v${r.version} is in GA_SEED_RULES`);
  assert.deepEqual(ALL.slice(0, ALL.length - IT.length), [...SEED.GA_SEED_RULES_DESIGN, ...SEED.GA_SEED_RULES_ADDED], 'the earlier rows first, unchanged');
  // IN.IT.TRANSITION is a real gap: IN.TDS.ACT2025 speaks of TDS under s.393 only, the transition of every amount received too
  assert.equal(seed('IN.TDS.ACT2025').params.section, '393');
  assert.deepEqual(it('IN.IT.TRANSITION')?.params.amounts, ['paid', 'credited', 'received']);
});

test('every new rule passes gaRuleParamsProblem and the proposal check the API runs, starts 1 April 2026, and says why it exists', () => {
  const rows = NEW();
  assert.equal(rows.length, SEED_KEYS.length + NEW_DEP_KEYS.length);
  const areas = ['gst_rate', 'gst_supply', 'gst_return', 'einvoice', 'ewaybill', 'itc', 'tds_rate', 'tds_return', 'tds_deposit', 'tcs_rate', 'calendar', 'other'];
  for (const r of rows) {
    assert.ok(areas.includes(r.area), `${r.rule_key}: area ${r.area}`);
    assert.equal(gaRuleParamsProblem(r.area, r.params), null, r.rule_key);
    assert.doesNotThrow(() => gaCleanRuleProposal({ ...r, params: { ...r.params } }), r.rule_key);
    assert.equal(r.effective_from, '2026-04-01', r.rule_key);
    assert.equal(r.effective_to ?? null, null, r.rule_key);
    assert.ok(r.title.length < 160, `${r.rule_key}: a title a person reads at a glance (${r.title.length} characters)`);
    assert.ok(typeof r.change_reason === 'string' && r.change_reason.length > 20, `${r.rule_key} says why it exists`);
    assert.ok(r.applicability.length > 40, r.rule_key);
    if (r.params.needs != null) assert.equal(r.params.needs, 'tds', `${r.rule_key}: needs is gst or tds, and these are TDS/TCS dates`);
  }
});

test('rule_key + version is unique across GA_SEED_RULES and GA_ITDEP_RULES', () => {
  const keys = [...ALL.map(r => `${r.rule_key}#${r.version}`), ...GA_ITDEP_RULES.map(r => `${r.rule_key}#1`)];
  assert.equal(new Set(keys).size, keys.length, keys.filter((k, i) => keys.indexOf(k) !== i).join(', '));
  assert.ok(ALL.every(r => !r.rule_key.startsWith('IN.ITDEP.')), 'the depreciation rules are the register\'s, proposed by it alone');
});

test('every v2 names a v1 that exists, in the same area, and says what changed', () => {
  const v2 = ALL.filter(r => r.version > 1);
  for (const key of ['IN.TCS.SCRAP', 'IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT']) assert.ok(v2.some(r => r.rule_key === key), `${key} v2`);
  for (const r of v2) {
    assert.equal(r.supersedes_version, r.version - 1, r.rule_key);
    const before = need(seed(r.rule_key, r.supersedes_version), `${r.rule_key} v${r.supersedes_version}`);
    assert.equal(r.area, before.area, r.rule_key);
    assert.ok(ALL.indexOf(before) < ALL.indexOf(r), `${r.rule_key}: the version it supersedes is seeded first`);
    if (IT.includes(r)) assert.match(r.change_reason, /version 1/i, `${r.rule_key}: says what changed from version 1`);
  }
  // the contract rule keeps version 1's rates and thresholds
  const c1 = seed('IN.TDS.393.CONTRACT', 1).params;
  const c2 = need(it('IN.TDS.393.CONTRACT', 2), 'IN.TDS.393.CONTRACT v2').params;
  assert.deepEqual([c2.rates, c2.threshold_single, c2.threshold_aggregate, c2.section, c2.table_item], [c1.rates, c1.threshold_single, c1.threshold_aggregate, c1.section, c1.table_item]);
});

test('a seeded version never starts before the version it supersedes (the review refuses that, and the demo approves every verified rule)', () => {
  // The demo (gaSeedComplianceDemo) approves every proposed verified rule, oldest version first. The review ends a superseded version
  // that began earlier the day before, and replaces one that began the same day (Ruling P9); one that would begin BEFORE the version
  // it supersedes is refused — which would stop the demo — so the seed never holds one.
  const versions = ALL.filter(r => r.supersedes_version);
  assert.ok(versions.length >= 4, 'cartons 4819, TCS scrap, professional fees, contractors');
  for (const r of versions) assert.ok(r.effective_from >= seed(r.rule_key, r.supersedes_version).effective_from, `${r.rule_key} v${r.version}`);
  assert.ok(versions.filter(r => r.effective_from === seed(r.rule_key, r.supersedes_version).effective_from).length >= 3, 'same-day versions are seeded');
});

test('the approve dialog says what approving does to the version it supersedes: ended the day before, or retired from the same day (Ruling P9)', () => {
  const src = readFileSync(new URL('../../client/src/components/general-accounting/compliance/RulesTab.jsx', import.meta.url), 'utf8');
  assert.match(src, /A version it supersedes ends the day before this one starts; one that starts the same day is retired\./);
  assert.doesNotMatch(src, /A version it supersedes ends the day before\.</, 'the sentence that stopped being true with Ruling P9');
});

test('verified rules cite an official page (incometaxindia.gov.in, pib.gov.in), the date read and who read it; every web address is the report\'s', () => {
  const rows = NEW();
  const verified = rows.filter(r => r.confidence === 'verified');
  assert.ok(verified.length >= 15, `${verified.length} verified`);
  for (const r of verified) {
    assert.equal(r.source_kind, 'official', r.rule_key);
    assert.match(r.source_url, /^https:\/\/((www|wm)\.incometaxindia\.gov\.in|www\.pib\.gov\.in)\//, r.rule_key);
    assert.equal(r.last_verified_on, '2026-11-21', r.rule_key);
    assert.equal(r.verified_by, 'Income-tax research (read on the official page on 2026-11-21)', r.rule_key);
    assert.ok(r.source_title, r.rule_key);
  }
  for (const r of rows) {
    assert.ok(['verified', 'needs_professional_confirmation'].includes(r.confidence), r.rule_key);
    if (r.source_url != null) assert.ok(REPORT_URLS.has(r.source_url), `${r.rule_key}: ${r.source_url} is one of the report's pages`);
    for (const ref of r.params.references ?? []) assert.ok(REPORT_URLS.has(ref), `${r.rule_key}: reference ${ref} is one of the report's pages`);
  }
});

test('needs_professional_confirmation rules say what to confirm — every point the report marks UNCONFIRMED or dated by the Finance Act 2026', () => {
  const what = {
    'IN.TCS.SCRAP#2': /takes effect|1 April 2026/,
    'IN.TDS.393.PROF#2': /each kind of fee separately/,
    'IN.TDS.393.CONTRACT#2': /manpower supply counts as work/,
    'IN.TDS.393.NONRESIDENT#1': /DTAA/,
    'IN.TDS.395.CERTIFICATE#1': /395\(6\)/,
    'IN.IT.TRANSITION#1': /search excerpt/,
    'IN.IT.RETURN.ITR#1': /company/,
    'IN.ITDISALLOW.EMPLOYEE_PF#1': /Finance Act 2026/,
    'IN.IT.COMPANY_RATE#1': /tax year 2026-27/,
    'IN.IT.MAT#1': /Finance Act 2026/,
    'IN.IT.EMPLOYMENT_DEDUCTION#1': /Form 34/,
    'IN.IT.E_PAYMENT_ACCEPT#1': /electronic modes/,
    'IN.ITDEP.BLOCK.ENERGY#1': /sub-entry/,
  };
  for (const [key, re] of Object.entries(what)) {
    const [ruleKey, version] = key.split('#');
    const r = need(ruleKey.startsWith('IN.ITDEP.') ? dep(ruleKey) : it(ruleKey, Number(version)), key);
    assert.equal(r.confidence, 'needs_professional_confirmation', key);
    assert.match(r.applicability, /[Tt]o confirm/, `${key} says what to confirm`);
    assert.match(r.applicability, re, key);
  }
  for (const r of NEW().filter(x => x.confidence === 'needs_professional_confirmation')) {
    assert.match(r.applicability, /[Tt]o confirm/, `${r.rule_key} v${r.version ?? 1} says what to confirm`);
  }
});

// ── What the forms make of the TCS and TDS rules ─────────────────────────────────────────────────────────────────────────────────

const ledger = (id, name, extra = {}) => [id, { id, name, active: true, manual_entry: true, side: null, is_bank_cash: false, default_dims: {}, tags: [], ...extra }];
const BUYER_COMPANY = gstinOf('03', 'AAACZ1234C');
const BUYER_FIRM = gstinOf('03', 'AAKFB5678R');
const VENDOR_PERSON = gstinOf('03', 'ABQPR2468M');
function ctxWith(rules) {
  return {
    date: '2027-01-15',
    book: { id: 1, state_code: '03' },
    ledgers: new Map([
      ledger(1, 'Kesar Paper Mart Pvt Ltd (Demo)', { side: 'receivable', gstin: BUYER_COMPANY, state_code: '03' }),
      ledger(2, 'Lotus Waste Traders (Demo)', { side: 'receivable', gstin: BUYER_FIRM, state_code: '03' }),
      ledger(3, 'Cash Scrap Buyer (Demo)', { side: 'receivable' }),
      ledger(4, 'R. Mehta, Consultant (Demo)', { side: 'payable', gstin: VENDOR_PERSON, state_code: '03' }),
      ledger(10, 'Sale of Scrap (Demo)'), ledger(11, 'Professional Fees (Demo)'), ledger(12, 'Round Off (Demo)'),
      ledger(30, 'Output CGST'), ledger(31, 'Output SGST'), ledger(32, 'Output IGST'), ledger(33, 'Input CGST'), ledger(34, 'Input SGST'),
      ledger(35, 'Input IGST'), ledger(37, 'TDS payable'), ledger(39, 'TCS payable'),
    ]),
    taxLedgers: { output_cgst: 30, output_sgst: 31, output_igst: 32, input_cgst: 33, input_sgst: 34, input_igst: 35, tds_payable: 37, tcs_payable: 39 },
    roundOffLedgerId: 12,
    rules: { gst: [], tds: rules.filter(r => r.area === 'tds_rate'), tcs: rules.filter(r => r.area === 'tcs_rate') },
    certificates: [],
    party: { balance_paise: 0, open_bills: [], on_account_paise: 0, tds_ytd: {}, bill_refs: new Set(), credit_days: 30, msme: { is_msme: false } },
    against: null,
  };
}
const build = (kind, form, ctx) => gaArapBuild(kind, gaArapCleanForm(kind, form), ctx);
// ₹10,000 of waste paper (HSN 4707 90 00) at a confirmed 18%: ₹11,800 on the invoice.
const scrapLine = { ledger_id: 10, description: 'Waste board trimmings (Demo)', hsn_sac: '47079000', amount_paise: 1000000, gst_rate: 18, rate_confirmed: true };

test('IN.TCS.SCRAP v2 is 2%, 5% without PAN, none against Form 127; a line of HSN 4707 prompts it — through the sales form\'s own TCS reader', () => {
  const v2 = need(it('IN.TCS.SCRAP', 2), 'IN.TCS.SCRAP v2');
  assert.deepEqual([v2.params.section, v2.params.table_item, v2.params.goods], ['394(1)', '4', 'scrap']);
  assert.deepEqual(v2.params.rates, { individual_huf: 2, company: 2, firm: 2, other: 2, no_pan: 5 });
  assert.equal(v2.params.rate, 2);
  assert.equal(v2.params.no_pan_rate, undefined, 'the reader takes the no-PAN rate from rates.no_pan only');
  assert.deepEqual([v2.params.exempt_with, v2.params.when], ['Form 127', 'debit_or_receipt_earlier']);
  assert.deepEqual(v2.params.hsn_prefixes, ['4707'], 'GSTN: 4707 is recovered (waste and scrap) paper or paperboard');
  assert.match(v2.applicability, /Form 127/);
  assert.equal(seed('IN.TCS.SCRAP', 1).params.rate, null, 'version 1 is left as it was');
  const [rule] = active([v2]);
  const ctx = ctxWith([rule]);
  // not applied: suggested by the HSN, nothing collected
  const offered = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-15', lines: [scrapLine] }, ctx);
  assert.ok(offered.warnings.some(w => w.kind === 'tcs_suggested' && /IN\.TCS\.SCRAP/.test(w.message)), JSON.stringify(offered.warnings));
  assert.equal(offered.totals.tcs_paise ?? 0, 0, 'a buyer that gave Form 127: the person leaves TCS off, and nothing is collected');
  // applied: 2% of the invoice value for a company and for a firm, 5% for a buyer with no PAN
  for (const [party, kind, paise] of [[1, 'company', 23600], [2, 'firm', 23600], [3, 'other', 59000]]) {
    const b = build('sales_invoice', { party_ledger_id: party, date: '2027-01-15', lines: [scrapLine], tcs: { apply: true, rule_id: rule.id } }, ctx);
    assert.deepEqual(b.problems, [], JSON.stringify(b.problems));
    assert.equal(b.totals.tcs_paise, paise, `party ${party}`);
    const row = b.taxes.find(t => t.tax_kind === 'tcs');
    assert.deepEqual([row.rule_key, row.section_code, row.deductee_kind, row.taxable_value_paise, row.withheld_paise], ['IN.TCS.SCRAP', '394(1) 4', kind, 1180000, paise]);
    assert.equal(row.rate, party === 3 ? '5.0000' : '2.0000');
  }
  // a line of other goods is not prompted
  const carton = build('sales_invoice', { party_ledger_id: 1, date: '2027-01-15', lines: [{ ...scrapLine, hsn_sac: '48192010' }] }, ctx);
  assert.ok(!carton.warnings.some(w => w.kind === 'tcs_suggested'));
});

test('the TCS register\'s note follows the rule: to confirm while no version is in force; once one is, the version, its rate and the rate\'s source (final review)', () => {
  assert.equal(typeof TDS.gaTcsRegisterNote, 'function', 'ga-compliance-tds.js chooses the note by the rule in force');
  // nothing in force: the note of before, word for word
  assert.equal(TDS.gaTcsRegisterNote(null), 'TCS on the sale of scrap: rule IN.TCS.SCRAP, s.394(1) Table item 4 of the Income-tax Act 2025. Whether it applies '
    + 'to this book, its rate and the day it takes effect are for the CA to confirm before the rule is approved in Compliance › Rules; nothing is collected until it is.');
  // version 2 approved: the version in force, its rates as the sales form reads them, and where they come from
  const [v2] = active([need(it('IN.TCS.SCRAP', 2), 'IN.TCS.SCRAP v2')]);
  const on = TDS.gaTcsRegisterNote(v2);
  assert.match(on, /^TCS on the sale of scrap: rule IN\.TCS\.SCRAP v2 is in force \(approved in Compliance › Rules\): 2%, 5% without the buyer's PAN\. /);
  assert.ok(on.endsWith(`Rate source: ${v2.source_title}.`), on);
  assert.doesNotMatch(on, /to confirm|until it is/, 'nothing said to wait for an approval it has had');
  // version 1 approved: in force, but with its rate blank nothing is collected
  const [v1] = active([seed('IN.TCS.SCRAP', 1)]);
  assert.equal(TDS.gaTcsRegisterNote(v1), 'TCS on the sale of scrap: rule IN.TCS.SCRAP v1 is in force (approved in Compliance › Rules), but it carries no '
    + 'rate, so nothing is collected under it. Rate source: Not confirmed.');
  // rates that differ by the buyer's kind, a plain rate, and a rule that names no source
  assert.match(TDS.gaTcsRegisterNote({ rule_key: 'IN.TCS.SCRAP', version: 3, params: { rates: { individual_huf: 1, company: 2, other: 2, no_pan: 5 } },
    source_title: 'Invented source (test)' }), /: 1% to 2% by the buyer's kind, 5% without the buyer's PAN\. Rate source: Invented source \(test\)\.$/);
  assert.match(TDS.gaTcsRegisterNote({ rule_key: 'IN.TCS.SCRAP', version: 4, params: { rate: 1 }, source_title: null }), /: 1%\. Rate source: none named\.$/);
});

test('IN.TDS.393.PROF v2 has technical 2, royalty 10, directors 10 without threshold — merged over the rule as the form merges a variant', () => {
  const v2 = need(it('IN.TDS.393.PROF', 2), 'IN.TDS.393.PROF v2');
  const p = v2.params;
  assert.deepEqual([p.section, p.table_item, p.threshold_single, p.threshold_aggregate], ['393(1)', '6(iii)', null, 50000]);
  assert.deepEqual(Object.keys(p.variants).sort(), ['call_centre', 'directors_fees', 'royalty', 'technical_services']);
  const amount = (variant, kind = 'individual_huf', hasPan = true) => gaTdsAmount({ base_paise: 1000000, params: variant ? { ...p, ...p.variants[variant] } : p, deductee_kind: kind, has_pan: hasPan });
  assert.deepEqual([amount(null).rate, amount(null).threshold_aggregate_paise], [10, 5000000], 'professional: 10%, over ₹50,000');
  assert.deepEqual([amount('technical_services').rate, amount('technical_services').threshold_aggregate_paise], [2, 5000000]);
  assert.deepEqual([amount('royalty').rate, amount('royalty').threshold_aggregate_paise], [10, 5000000]);
  assert.deepEqual([amount('directors_fees').rate, amount('directors_fees').threshold_aggregate_paise], [10, null], 'directors\' fees: no threshold');
  assert.equal(amount('call_centre').rate, 2);
  assert.equal(amount('directors_fees', 'company', false).rate, 20, 'no PAN: 20%');
  // through the purchase bill: a ₹10,000 director's fee is past no threshold; the same fee as a professional's is below ₹50,000
  const [rule] = active([v2]);
  const ctx = ctxWith([rule]);
  const bill = variant => build('purchase_bill', { party_ledger_id: 4, date: '2027-01-15', bill_ref: `RM/${variant ?? 'P'}`, lines: [{ ledger_id: 11, tax_type: 'non_gst', amount_paise: 1000000 }],
    tds: { apply: true, rule_id: rule.id, ...(variant ? { variant } : {}) } }, ctx);
  const fee = bill('directors_fees');
  assert.deepEqual(fee.problems, [], JSON.stringify(fee.problems));
  assert.equal(fee.totals.tds_paise, 100000, '10% of ₹10,000');
  assert.ok(!fee.warnings.some(w => w.kind === 'tds_below_threshold'), JSON.stringify(fee.warnings));
  assert.ok(bill(null).warnings.some(w => w.kind === 'tds_below_threshold'), 'a professional fee of ₹10,000 is below ₹50,000');
  assert.equal(bill('technical_services').totals.tds_paise, 20000, '2% of ₹10,000');
});

test('the contract rule\'s notes, interest other than on securities and benefits to business associates carry the report\'s figures', () => {
  const c2 = need(it('IN.TDS.393.CONTRACT', 2), 'IN.TDS.393.CONTRACT v2').params;
  assert.deepEqual([c2.job_work_own_material, c2.manpower_supply], ['goods', 'work']);
  assert.deepEqual([c2.transporter_nil.max_goods_carriages, c2.transporter_nil.needs], [10, 'declaration with PAN']);
  const interest = need(it('IN.TDS.393.INTEREST_OTHER'), 'IN.TDS.393.INTEREST_OTHER');
  assert.deepEqual([interest.area, interest.params.table_item, interest.params.rates.other, interest.params.rates.no_pan, interest.params.threshold_aggregate],
    ['tds_rate', '5(iii)', 10, 20, 10000]);
  const benefit = need(it('IN.TDS.393.BENEFIT'), 'IN.TDS.393.BENEFIT');
  assert.deepEqual([benefit.area, benefit.params.table_item, benefit.params.rates.other, benefit.params.rates.no_pan, benefit.params.threshold_aggregate],
    ['tds_rate', '8(iv)', 10, 20, 20000]);
});

test('TDS on a benefit or perquisite is the business associate\'s, never the gift seller\'s: the code\'s label and the rule\'s applicability say so (final review)', () => {
  // The business gives clients gifts every Diwali: the likely slip is 10% taken off the bill of the shop the gifts were bought from.
  const code = GA_DEFAULT_TAX_CODES.find(x => x.code === 'TDS-BENEFIT');
  assert.equal(code?.label, 'TDS — benefit or perquisite to a business associate (deduct from the associate, never from the seller of the gift), s.393(1) item 8(iv)');
  const rule = need(it('IN.TDS.393.BENEFIT'), 'IN.TDS.393.BENEFIT');
  assert.match(rule.applicability, /The TDS is the business associate's — the one who receives the benefit or perquisite — never the shop or supplier the gift was bought from: the gift seller's bill carries no TDS under this rule\./);
  // the rest of the rule stays the research report's: 10% of the value over ₹20,000 (194R), 20% without a PAN
  assert.match(rule.applicability, /^A deductor liable to deduct \(see IN\.TDS\.APPLICABILITY\) giving a resident business associate a benefit or perquisite \(a gift, say\) worth over ₹20,000: TDS of 10% of its value\. /);
  assert.match(rule.applicability, / The form counts the ₹20,000 over the tax year\. Without a valid PAN: 20% \(s\.397\(2\)\(b\)\(i\)\)\.$/);
  assert.deepEqual([rule.title, rule.params.was, rule.params.on, rule.confidence],
    ['A benefit or perquisite given to a business associate (s.393(1) Table item 8(iv)): 10% of its value; over ₹20,000', '194R', 'the value of the benefit or perquisite', 'verified']);
});

test('the default tax codes: one for each new TDS nature a form picks, pointing at its rule; TCS-SCRAP names its section, not "to confirm"', () => {
  const code = c => GA_DEFAULT_TAX_CODES.find(x => x.code === c);
  assert.deepEqual([code('TDS-INTEREST')?.rule_key, code('TDS-INTEREST')?.section_code, code('TDS-INTEREST')?.roles], ['IN.TDS.393.INTEREST_OTHER', '393(1) 5(iii)', ['tds_payable']]);
  assert.deepEqual([code('TDS-BENEFIT')?.rule_key, code('TDS-BENEFIT')?.section_code, code('TDS-BENEFIT')?.roles], ['IN.TDS.393.BENEFIT', '393(1) 8(iv)', ['tds_payable']]);
  assert.doesNotMatch(code('TCS-SCRAP').label, /to confirm/);
  assert.equal(code('TCS-SCRAP').section_code, '394(1) 4');
  // every TDS or TCS code with a rule names a rate rule the seed proposes (reference rules get no code)
  for (const c of GA_DEFAULT_TAX_CODES.filter(x => x.kind !== 'gst' && x.rule_key)) {
    assert.ok(ALL.some(r => r.rule_key === c.rule_key && r.area === (c.kind === 'tds' ? 'tds_rate' : 'tcs_rate')), c.code);
  }
  assert.equal(new Set(GA_DEFAULT_TAX_CODES.map(c => c.code)).size, GA_DEFAULT_TAX_CODES.length);
});

// ── The calendar ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const CAL = () => active(IT.filter(r => typeof r.params.return === 'string'));
const due = (cal, kind, period) => cal.items.find(i => i.kind === kind && i.period_key === period)?.due_on;

test('the calendar rules give the dates of the report: statements, certificates, TCS deposit, advance tax inside its quarter, Form 26, the return', () => {
  const profile = { gstin: gstinOf('03', 'AAZPD0001Q'), state_code: '03', gst_filing: 'monthly', tds_deductor: 'yes' };
  const cal = L.gaCalendarItems({ rules: CAL(), profile, from: '2026-04-01', to: '2027-10-31' });
  const quarters = ['2026-27-Q1', '2026-27-Q2', '2026-27-Q3', '2026-27-Q4'];
  for (const kind of ['Form 138', 'Form 143', 'Form 144']) {
    assert.deepEqual(quarters.map(q => due(cal, kind, q)), ['2026-07-31', '2026-10-31', '2027-01-31', '2027-05-31'], kind);
  }
  for (const kind of ['Form 131', 'Form 133']) {
    assert.deepEqual(quarters.map(q => due(cal, kind, q)), ['2026-08-15', '2026-11-15', '2027-02-15', '2027-06-15'], `${kind}: 15 days after each statement`);
  }
  assert.equal(due(cal, 'Form 130', '2026-27'), '2027-06-15');
  assert.equal(due(cal, 'Form 130', '2025-26'), undefined, 'no rule in force for 2025-26: the 1961 Act\'s Form 16');
  assert.deepEqual(quarters.map(q => due(cal, 'Advance tax', q)), ['2026-06-15', '2026-09-15', '2026-12-15', '2027-03-15']);
  for (const q of quarters) {
    const p = L.gaPeriodOf(q);
    const day = due(cal, 'Advance tax', q);
    assert.ok(day >= p.from && day <= p.to, `advance tax for ${q} falls inside its quarter (${day})`);
  }
  assert.deepEqual(need(it('IN.IT.ADVANCE_TAX'), 'IN.IT.ADVANCE_TAX').params.instalments_pct, { Q1: 15, Q2: 45, Q3: 75, Q4: 100 });
  assert.equal(due(cal, 'TCS deposit', '2026-04'), '2026-05-07');
  assert.equal(due(cal, 'TCS deposit', '2026-12'), '2027-01-07');
  assert.equal(due(cal, 'TCS deposit', '2027-03'), '2027-04-30', 'March\'s by 30 April');
  assert.equal(due(cal, 'Form 26', '2026-27'), '2027-09-30');
  assert.equal(due(cal, 'Income-tax return', '2026-27'), '2027-10-31');
  assert.deepEqual(cal.notes, []);
});

test('the TDS and TCS dates follow the tax profile\'s "deducts TDS"; advance tax, Form 26 and the return are on every book\'s calendar', () => {
  const off = L.gaCalendarItems({ rules: CAL(), profile: { tds_deductor: 'no' }, from: '2026-04-01', to: '2027-10-31' });
  const kinds = new Set(off.items.map(i => i.kind));
  for (const k of ['Form 138', 'Form 143', 'Form 144', 'Form 130', 'Form 131', 'Form 133', 'TCS deposit']) assert.ok(!kinds.has(k), k);
  for (const k of ['Advance tax', 'Form 26', 'Income-tax return']) assert.ok(kinds.has(k), k);
  assert.match(off.notes.find(n => n.code === 'tds_off')?.message ?? '', /TCS/, 'the note says the TCS dates are off too');
  const proposed = IT.filter(r => typeof r.params.return === 'string').map((r, i) => ({ ...r, id: i + 1, status: 'proposed' }));
  assert.deepEqual(L.gaCalendarItems({ rules: proposed, profile: { tds_deductor: 'yes' }, from: '2026-04-01', to: '2027-10-31' }).items, [], 'a proposed rule drives nothing');
});

// ── Depreciation ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the energy-saving block is 40%, pickable on an asset; actual cost leaves out the GST credit, subsidies and cash over ₹10,000 a day', () => {
  const energy = need(dep('IN.ITDEP.BLOCK.ENERGY'), 'IN.ITDEP.BLOCK.ENERGY');
  assert.deepEqual([energy.area, energy.params.rate, energy.params.block], ['other', 40, 'ENERGY']);
  assert.match(energy.title, /^Depreciation block: /);
  assert.match(energy.applicability, /item III/);
  const cost = need(dep('IN.ITDEP.COST'), 'IN.ITDEP.COST');
  assert.deepEqual([cost.area, cost.params.section, cost.params.cash_payment_over_per_day, cost.confidence], ['other', '39', 10000, 'verified']);
  assert.ok(cost.params.leaves_out.some(x => /GST/.test(x)) && cost.params.leaves_out.some(x => /subsid/.test(x)));
  assert.equal(cost.params.rate, undefined, 'not a block: the schedule never reads a rate from it');
  // the asset form, the categories and the tax tab pick blocks from one list
  const form = readFileSync(new URL('../../client/src/components/general-accounting/assets/AssetForm.jsx', import.meta.url), 'utf8');
  for (const r of GA_ITDEP_RULES.filter(x => x.rule_key.startsWith('IN.ITDEP.BLOCK.'))) assert.ok(form.includes(`'${r.rule_key}'`), `${r.rule_key} in GA_ASSET_BLOCKS`);
});

// ── The figures ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('every figure is the report\'s: fees, penalties, limits, interest, rates and days', () => {
  const p = key => need(it(key), key).params;
  assert.deepEqual([p('IN.TDS.LATE_FEE').fee_per_day, p('IN.TDS.LATE_FEE').section], [200, '427']);
  assert.deepEqual([p('IN.TDS.PENALTY').min, p('IN.TDS.PENALTY').max, p('IN.TDS.PENALTY').section], [10000, 100000, '461']);
  assert.deepEqual(p('IN.TDS.FAILURE').sections, { deduct: '448', collect: '449' });
  assert.deepEqual([p('IN.TDS.393.NONRESIDENT').rates_in_force, p('IN.TDS.393.NONRESIDENT').cess_pct],
    [{ royalty_and_technical_fees: 20, other_income_foreign_company: 35, other_income_others: 30 }, 4]);
  assert.deepEqual(p('IN.TDS.393.NONRESIDENT').before_remitting, { file: 'Form 145', certificate: 'Form 146', rule: '220' });
  assert.deepEqual([p('IN.TDS.RECEIVABLE.GOODS').goods.rate, p('IN.TDS.RECEIVABLE.GOODS').goods.over, p('IN.TDS.RECEIVABLE.GOODS').goods.buyer_turnover_over], [0.1, 5000000, 100000000]);
  assert.deepEqual([p('IN.TDS.RECEIVABLE.GOODS').job_work.individual_huf, p('IN.TDS.RECEIVABLE.GOODS').job_work.others], [1, 2]);
  assert.deepEqual([p('IN.IT.ADVANCE_TAX').tax_at_least, p('IN.IT.ADVANCE_TAX').section], [10000, '408']);
  assert.deepEqual([p('IN.IT.ADVANCE_TAX.INTEREST').shortfall.rate_pm, p('IN.IT.ADVANCE_TAX.INTEREST').shortfall.paid_below_pct], [1, 90]);
  assert.deepEqual([p('IN.IT.ADVANCE_TAX.INTEREST').deferment.rate_pct, p('IN.IT.ADVANCE_TAX.INTEREST').deferment.march_rate_pct], [3, 1]);
  assert.deepEqual(p('IN.IT.ADVANCE_TAX.INTEREST').deferment.none_if_paid_pct, { '06-15': 12, '09-15': 36 });
  const late = p('IN.IT.RETURN.LATE');
  assert.deepEqual([late.belated.within_months, late.revised.within_months, late.revised.fee, late.revised.fee_after_months, late.updated.within_months],
    [9, 12, 5000, 9, 48]);
  assert.deepEqual([late.late_fee.fee, late.late_fee.section, late.late_interest.rate_pm, late.late_interest.section], [5000, '428(a)', 1, '423']);
  const audit = p('IN.ITAUDIT.APPLICABILITY');
  assert.deepEqual([audit.section, audit.turnover_over, audit.turnover_over_low_cash, audit.cash_share_at_most_pct], ['63', 10000000, 100000000, 5]);
  assert.deepEqual([p('IN.ITAUDIT.NOT_AUDITED_FEE').fee, p('IN.ITAUDIT.NOT_AUDITED_FEE').fee_more_than_one_month_late], [75000, 150000]);
  assert.deepEqual([p('IN.ITDISALLOW.TDS_DEFAULT').resident_pct, p('IN.ITDISALLOW.TDS_DEFAULT').non_resident_pct], [30, 100]);
  assert.deepEqual([p('IN.ITDISALLOW.STATUTORY_DUES').section, p('IN.ITDISALLOW.STATUTORY_DUES').msme.section, p('IN.ITDISALLOW.STATUTORY_DUES').msme.paid_by_return_date_helps],
    ['37', '37(2)(g)', false]);
  assert.equal(p('IN.ITDISALLOW.EMPLOYEE_PF').section, '29(1)(e)');
  assert.equal(p('IN.ITDISALLOW.RELATED_PARTY').section, '36(2)');
  const co = p('IN.IT.COMPANY_RATE');
  assert.deepEqual([co.normal.rate_pct, co.normal.rate_pct_turnover_upto_400_crore, co.normal.turnover_limit, co.normal.surcharge_pct, co.normal.cess_pct],
    [30, 25, 4000000000, [7, 12], 4]);
  assert.deepEqual([co.regimes.s199.rate_pct, co.regimes.s200.rate_pct, co.regimes.s200.depreciation_cap_pct, co.regimes.s201.rate_pct, co.regimes.s201.closed],
    [25, 22, 40, 15, true]);
  const mat = p('IN.IT.MAT');
  assert.deepEqual([mat.rate_pct_of_book_profit, mat.final_tax, mat.credit.cap_pct_of_year_tax, mat.credit.within_years, mat.credit.held_on], [14, true, 25, 15, '2026-03-31']);
  const emp = p('IN.IT.EMPLOYMENT_DEDUCTION');
  assert.deepEqual([emp.section, emp.deduction_pct, emp.years, emp.pay_at_most_per_month, emp.days_at_least], ['146', 30, 3, 25000, 240]);
  assert.deepEqual([p('IN.IT.E_PAYMENT_ACCEPT').turnover_over, p('IN.IT.E_PAYMENT_ACCEPT').penalty.per_day, p('IN.IT.E_PAYMENT_ACCEPT').penalty.section], [500000000, 5000, '452']);
  assert.deepEqual([p('IN.TCS.DEPOSIT').monthly.due_day, p('IN.TCS.DEPOSIT').march_due], [7, '04-30']);
  assert.deepEqual([p('IN.TDS.RETURN.F138').replaces, p('IN.TDS.RETURN.F144').replaces, p('IN.TCS.RETURN.F143').replaces], ['24Q', '27Q', '27EQ']);
  assert.deepEqual([p('IN.TDS.CERT.F130').replaces, p('IN.TDS.CERT.F131').replaces, p('IN.TCS.CERT.F133').replaces], ['16', '16A', '27D']);
});
