// Integrations and automation (S4, design 2026-11-20 §8.4), the pure half: the adapters' arithmetic (an invoice's tax spread over its
// rates to the paisa, a bill's GST split by where the vendor is, a GRN's rate, a day of stock movements, a payroll month's totals and its
// statutory heads), what a document is to the books (gaIntClassify), a rule cleaned and its mapping's problems, what a login may do with
// a link, the period a run covers, the client library, and the shape of the routes and the screens.
//
//   cd server && node --test src/ga-integrations*.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GA_INT_GONE, gaIntApportion, gaIntFingerprint, gaIntGstin, gaIntProblem, gaIntIsProblem, gaIntRateGroups, gaIntSpreadTax, gaIntSplitTax, gaIntStateCode,
} from './ga-sources/common.js';
import { GA_INT_SOURCES, GA_INT_SOURCE_TYPES, gaIntDocLabel, gaIntSourceOf, gaIntSourceUrl } from './ga-sources/index.js';
import { gaSalesInvoiceDoc, gaSalesInvoiceFigures, gaSourceSalesInvoices } from './ga-sources/sales-invoices.js';
import { gaPurchaseBillDoc, gaPurchaseBillFigures, gaSourcePurchaseBills } from './ga-sources/purchase-bills.js';
import { gaCustomerReceiptDoc, gaSourceCustomerReceipts } from './ga-sources/customer-receipts.js';
import { gaGrnDoc, gaGrnRate } from './ga-sources/grn-receipts.js';
import { gaFgDayDoc, gaMaterialDayDoc, gaMoveRate } from './ga-sources/stock-movements.js';
import {
  gaAdvanceDoc, gaIntMonthEnd, gaIntStatutoryOf, gaIntTextPaise, gaPayrollRunDoc, gaPayrollTotals, gaSourcePayrollRuns,
} from './ga-sources/hr-payroll.js';
import {
  gaIntClassify, gaIntCleanRule, gaIntDefaultRule, gaIntLinkActions, gaIntMappingIds, gaIntMappingProblems, gaIntSame, gaIntWindowOf,
} from './ga-integrations.js';
import {
  GA_INT_TABS, gaIntCountsText, gaIntMappingToSave, gaIntMissing, gaIntRateText, gaIntRateTyped, gaIntRuleSummary, gaIntRupeesTyped, gaIntTabOf,
} from '../../client/src/lib/general-accounting/integrations.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = rel => fs.readFileSync(path.join(HERE, rel), 'utf8');
const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);
const book = { id: 1, name: 'Colour Impressions', billing_entity_id: 7, books_begin: '2027-01-01' };

// A build context in plan mode whose reads answer a linked party ledger (id 900) and nothing else.
const planCtx = (mapping, more = {}) => ({
  plan: true, notes: [], book, entity: { hsn: '48192010' }, bookState: '03', rule: { name: 'Test rule', version: 1, mapping }, mapping,
  read: async sql => (/party_type = \$2/.test(sql) ? [{ id: 900, name: 'Party (Demo)', active: true }] : []), ...more,
});
const balanced = lines => assert.equal(sum(lines, l => l.debit_paise), sum(lines, l => l.credit_paise), 'balanced');

test('the registry: eleven sources, each with its fields, its module and its voucher type', () => {
  assert.equal(GA_INT_SOURCES.length, 11);
  assert.equal(new Set(GA_INT_SOURCE_TYPES).size, 11);
  for (const s of GA_INT_SOURCES) {
    assert.match(s.type, /^[a-z][a-z0-9_.-]{0,49}$/, 'a source type gaCreateTaxedDraft takes');
    assert.ok(s.label && s.module && s.about, s.type);
    assert.ok(['sales', 'receipt', 'purchase', 'payment', 'journal'].includes(s.voucher_type), s.type);
    assert.ok(['id', 'key'].includes(s.identity), s.type);
    assert.equal(typeof s.load, 'function');
    assert.equal(typeof s.build, 'function');
    for (const f of s.fields) {
      assert.ok(['ledger', 'bool', 'choice', 'ledger_map', 'rate_per_1000'].includes(f.kind), `${s.type}.${f.key}`);
      assert.ok(f.label, `${s.type}.${f.key}`);
    }
    assert.ok(gaIntSourceUrl(s.type, '1')?.startsWith('/'), `${s.type} names an ERP screen`);
  }
  assert.equal(gaIntSourceOf('nope'), null);
  assert.equal(gaIntSourceUrl('sales.invoice', '12'), '/invoices/12');
  assert.equal(gaIntSourceUrl('sales.invoice', '12', '/somewhere'), '/somewhere', 'the link\'s own screen first');
  assert.equal(gaIntSourceUrl('tally', 'x'), null);
  assert.equal(gaIntDocLabel('hr.run', 'Payroll 2027-01'), 'Payroll run Payroll 2027-01');
  assert.ok(GA_INT_SOURCES.filter(s => s.entity).every(s => s.type.startsWith('sales.')), 'only sales documents carry a billing entity');
});

test('apportioning and tax spreading add up to the paisa; the odd paisa of a split goes to CGST', () => {
  assert.deepEqual(gaIntApportion(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(gaIntApportion(7, [0, 0]), [7, 0], 'all weights zero: the whole to the first');
  assert.deepEqual(gaIntApportion(0, [3, 5]), [0, 0]);
  for (const [total, weights] of [[123457, [5, 12, 18]], [1, [2, 3]], [999999, [1, 0, 7, 7]]]) {
    assert.equal(sum(gaIntApportion(total, weights), x => x), total);
  }
  const groups = gaIntRateGroups([{ amount_paise: 100000, rate_e4: 50000 }, { amount_paise: 33300, rate_e4: 180000, hsn: '4810' }, { amount_paise: 50000, rate_e4: 50000 }]);
  assert.deepEqual(groups.map(g => [g.rate_e4, g.taxable_paise, g.tax_paise]), [[50000, 150000, 7500], [180000, 33300, 5994]]);
  const spread = gaIntSpreadTax(groups, { cgst_paise: 6747, sgst_paise: 6747, igst_paise: 0 });
  assert.equal(sum(spread, g => g.cgst_paise), 6747);
  assert.equal(sum(spread, g => g.sgst_paise), 6747);
  assert.deepEqual(gaIntSplitTax(101, true), { cgst_paise: 51, sgst_paise: 50, igst_paise: 0 });
  assert.deepEqual(gaIntSplitTax(101, false), { cgst_paise: 0, sgst_paise: 0, igst_paise: 101 });
});

test('a state from a GSTIN, a code or a name; a fingerprint that moves with what matters', () => {
  assert.equal(gaIntStateCode({ gstin: '02AAACN1234Q1ZM' }), '02');
  assert.equal(gaIntStateCode({ state_code: '06' }), '06');
  assert.equal(gaIntStateCode({ state: 'Himachal Pradesh' }), '02');
  assert.equal(gaIntStateCode({ state: 'punjab ' }), '03');
  assert.equal(gaIntStateCode({ state: 'Atlantis' }), null);
  assert.equal(gaIntGstin('02AAACN1234Q1ZM'), '02AAACN1234Q1ZM');
  assert.equal(gaIntGstin('02AAACN1234Q1ZX'), null, 'a GSTIN whose check character is wrong is no GSTIN');
  assert.equal(gaIntFingerprint(['a', 1]), gaIntFingerprint(['a', 1]));
  assert.notEqual(gaIntFingerprint(['a', 1]), gaIntFingerprint(['a', 2]));
  assert.notEqual(gaIntFingerprint(['x']), GA_INT_GONE);
  const p = gaIntProblem('No.');
  assert.ok(gaIntIsProblem(p));
  assert.equal(gaIntIsProblem(new Error('x')), false);
});

const invoiceRow = (over = {}) => ({
  id: 12, invoice_number: 'CI-TRD-0012', invoice_date: '2027-01-10', customer_id: 5, customer_name: 'Bluepeak Pharma LLP (Demo)',
  customer_gstin: '03AAKFB5678R1ZQ', customer_state: 'Punjab', kind: 'direct', entity_id: 7, status: 'open',
  subtotal: 8249.25, cgst: 206.24, sgst: 206.23, igst: 0, round_off: 0.28, total: 8662, ...over,
});

test('a sales invoice: its document, its figures, and the voucher it makes — customer first, sales per rate, its own tax, round-off', async () => {
  const doc = gaSalesInvoiceDoc(invoiceRow(), [{ amount: 7500, gst_pct: 5 }, { amount: 749.25, gst_pct: 5 }], { book });
  assert.equal(doc.source_id, '12');
  assert.equal(doc.amount_paise, 866200);
  assert.equal(doc.doc_url, '/invoices/12');
  assert.equal(doc.gone, null);
  assert.equal(gaSalesInvoiceDoc(invoiceRow({ status: 'cancelled' }), [], { book }).gone, 'cancelled');
  assert.equal(gaSalesInvoiceDoc(invoiceRow({ entity_id: 8 }), [], { book }).gone, 'another_book');
  const paid = gaSalesInvoiceDoc(invoiceRow({ status: 'paid' }), [{ amount: 7500, gst_pct: 5 }, { amount: 749.25, gst_pct: 5 }], { book });
  assert.equal(paid.fingerprint, doc.fingerprint, 'a payment landing (open → paid) changes nothing');
  const edited = gaSalesInvoiceDoc(invoiceRow(), [{ amount: 7600, gst_pct: 5 }, { amount: 749.25, gst_pct: 5 }], { book });
  assert.notEqual(edited.fingerprint, doc.fingerprint);

  const built = await gaSourceSalesInvoices.build(doc, planCtx({ sales_ledger: 10, output_cgst: 11, output_sgst: 12, output_igst: 13, round_off: 14 }));
  balanced(built.lines);
  assert.equal(built.voucher_type, 'sales');
  assert.equal(built.reference, 'CI-TRD-0012');
  assert.deepEqual([built.lines[0].ledger_id, built.lines[0].debit_paise, built.lines[0].bill_ref], [900, 866200, 'CI-TRD-0012']);
  assert.equal(built.taxes.length, 1);
  const t = built.taxes[0];
  assert.deepEqual([t.tax_kind, t.direction, t.supply_type, t.place_of_supply, t.party_gstin, t.rate], ['gst', 'outward', 'b2b', '03', '03AAKFB5678R1ZQ', '5.0000']);
  assert.equal(built.lines[t.line_no - 1].ledger_id, 10, 'the tax row names its sales line');
  assert.deepEqual([t.taxable_value_paise, t.cgst_paise, t.sgst_paise, t.igst_paise], [824925, 20624, 20623, 0]);
  const round = built.lines.find(l => l.ledger_id === 14);
  assert.equal(round.credit_paise, 28, 'rounded up 28 paise: credited');
  await assert.rejects(() => gaSourceSalesInvoices.build(doc, planCtx({ sales_ledger: 10 })), e => gaIntIsProblem(e) && /Output CGST|CGST/.test(e.message));
  assert.throws(() => gaSalesInvoiceFigures({ ...doc.data, round_off_paise: 500 }, 'Invoice X'), /doesn't add up/);
});

test('a two-rate invoice spreads the ERP\'s IGST over its rates and keeps the total', async () => {
  const doc = gaSalesInvoiceDoc(invoiceRow({ customer_gstin: '02AAACN1234Q1ZM', customer_state: 'Himachal Pradesh', subtotal: 1500, cgst: 0, sgst: 0, igst: 140, round_off: 0, total: 1640 }),
    [{ amount: 1000, gst_pct: 5 }, { amount: 500, gst_pct: 18 }], { book });
  const built = await gaSourceSalesInvoices.build(doc, planCtx({ sales_ledger: 10, output_igst: 13, round_off: 14 }));
  balanced(built.lines);
  assert.deepEqual(built.taxes.map(t => [t.rate, t.taxable_value_paise, t.igst_paise]), [['5.0000', 100000, 5000], ['18.0000', 50000, 9000]]);
  assert.equal(built.taxes[0].place_of_supply, '02');
});

test('a purchase bill: GST split by where the vendor is, the vendor\'s bill as the reference, ITC ineligible as cost; no state is a problem', async () => {
  const row = { id: 3, bill_number: 'CI-PB-0003', vendor_id: 4, vendor_bill_no: 'GB/77', bill_date: '2027-01-15', subtotal: 1000, tax: 180, round_off: 0, total: 1180,
    vendor_name: 'Greyleaf Boards Pvt Ltd (Demo)', vendor_gstin: '06AABCG4321T1ZC', vendor_state: 'Haryana', vendor_state_code: null };
  const doc = gaPurchaseBillDoc(row, [{ amount: 600, gst_pct: 18, material_id: 1 }, { amount: 400, gst_pct: 18, material_id: null }]);
  const mapping = { stock_ledger: 20, value_ledger: 21, input_cgst: 22, input_sgst: 23, input_igst: 24, round_off: 25 };
  const built = await gaSourcePurchaseBills.build(doc, planCtx(mapping));
  balanced(built.lines);
  assert.equal(built.reference, 'GB/77');
  assert.deepEqual([built.lines[0].credit_paise, built.lines[0].bill_ref, built.lines[0].bill_date], [118000, 'GB/77', '2027-01-15']);
  assert.equal(sum(built.taxes, t => t.igst_paise), 18000, 'Haryana to Punjab: IGST');
  assert.ok(built.taxes.every(t => t.direction === 'inward' && t.itc_eligibility === 'eligible' && t.reverse_charge === false && t.party_gstin === '06AABCG4321T1ZC'));
  assert.deepEqual(built.lines.filter(l => l.ledger_id === 20 || l.ledger_id === 21).map(l => l.debit_paise), [60000, 40000]);

  const blocked = await gaSourcePurchaseBills.build(doc, planCtx({ ...mapping, itc_eligibility: 'blocked' }));
  balanced(blocked.lines);
  assert.equal(blocked.lines.some(l => l.ledger_id === 24), false, 'no input tax debited');
  assert.deepEqual(blocked.lines.filter(l => l.ledger_id === 20 || l.ledger_id === 21).map(l => l.debit_paise), [70800, 47200], 'the tax is part of the cost');

  const intra = gaPurchaseBillFigures({ ...doc.data }, { what: 'Bill', ledgerOf: i => (i.stock ? 20 : 21), vendorState: '03', bookState: '03' });
  assert.deepEqual([intra.cgst_paise, intra.sgst_paise, intra.igst_paise], [9000, 9000, 0]);
  assert.throws(() => gaPurchaseBillFigures({ ...doc.data }, { what: 'Bill', ledgerOf: () => 20, vendorState: null, bookState: '03' }), /no GSTIN and no state/);
});

test('a receipt: bank by mode, the customer credited, and Pick when the invoice\'s bill is known', async () => {
  const doc = gaCustomerReceiptDoc({ id: 8, payment_number: 'CI-RCPT-0008', customer_id: 5, invoice_id: 12, amount: 5000, mode: 'cash', reference: null,
    day: '2027-02-01', customer_name: 'Bluepeak Pharma LLP (Demo)', invoice_number: 'CI-TRD-0012', entity_id: 7 }, { book });
  const ctx = planCtx({ bank_ledger: 30, cash_ledger: 31 }, {
    read: async sql => (/party_type = \$2/.test(sql) ? [{ id: 900, name: 'Party', active: true }] : /FROM ga_source_links s JOIN ga_bills/.test(sql) ? [{ id: 77 }] : []),
  });
  const built = await gaSourceCustomerReceipts.build(doc, ctx);
  balanced(built.lines);
  assert.equal(built.lines[0].ledger_id, 31, 'a cash receipt goes to Cash, bank first');
  assert.deepEqual(built.allocation_plan, { mode: 'pick', bills: [{ bill_id: 77, amount_paise: 500000 }] });
});

test('a GRN is valued at its PO rate less discount, waits for QC, and is gone when rejected', () => {
  assert.deepEqual(gaGrnRate({ po_rate: 6.5, discount_pct: 2 }), { rate: 6.5 * 0.98, basis: 'po' });
  assert.deepEqual(gaGrnRate({ po_rate: 0, last_rate: 7, std_rate: 6 }), { rate: 7, basis: 'last' });
  assert.deepEqual(gaGrnRate({ std_rate: 6 }), { rate: 6, basis: 'standard' });
  assert.deepEqual(gaGrnRate({}), { rate: null, basis: null });
  const r = { id: 1, grn_number: 'CI-GRN-0001', material_id: 2, qty: 12000, status: 'quarantine', day: '2027-01-18', po_rate: 6.85, discount_pct: 0,
    material_name: 'FBB Board 270 GSM', category: 'board', unit: 'sheets', po_number: 'CI-VPO-0001', vendor_name: 'Vendor (Demo)' };
  assert.match(gaGrnDoc(r, 'accepted').skip, /Waiting for QC/);
  assert.equal(gaGrnDoc(r, 'received').skip, null);
  assert.equal(gaGrnDoc(r).amount_paise, 8220000);
  assert.equal(gaGrnDoc({ ...r, status: 'rejected' }).gone, 'rejected');
  assert.equal(gaGrnDoc({ ...r, status: 'accepted' }).fingerprint, gaGrnDoc(r).fingerprint, 'QC releasing it changes nothing posted');
});

test('a day of stock movements: issues out, returns back, only once the day is over; finished goods at standard', () => {
  assert.deepEqual(gaMoveRate({ grn_rate: 10, discount_pct: 10 }), { rate: 9, basis: 'grn' });
  assert.deepEqual(gaMoveRate({ std_rate: 5, last_rate: 6 }), { rate: 5, basis: 'standard' });
  const moves = [{ id: 1, material_id: 1, qty: -100, grn_rate: 6.5, discount_pct: 0, material_name: 'Board' }, { id: 2, material_id: 1, qty: 10, grn_rate: 6.5, discount_pct: 0, material_name: 'Board' }];
  const doc = gaMaterialDayDoc('stock.consumption', '2027-01-21', moves, '2027-01-22');
  assert.equal(doc.amount_paise, 58500);
  assert.equal(doc.skip, null);
  assert.match(gaMaterialDayDoc('stock.consumption', '2027-01-22', moves, '2027-01-22').skip, /not over/);
  assert.deepEqual(gaMaterialDayDoc('stock.wastage', '2027-01-21', [{ id: 3, material_id: 1, qty: -5, material_name: 'Ink' }], '2027-01-30').data.missing, ['Ink']);
  const fg = gaFgDayDoc('2027-01-21', [{ id: 1, product_id: 1, qty: 30000 }, { id: 2, product_id: 2, qty: -500 }], 85000, '2027-01-30');
  assert.equal(fg.amount_paise, Math.round(29500 * 85000 / 1000));
  assert.equal(gaFgDayDoc('2027-01-21', [{ id: 1, product_id: 1, qty: 10 }], null, '2027-01-30').data.value_paise, null, 'no standard rate: the build says so');
});

test('payroll: exact breakdown amounts, the statutory heads by name, the month\'s totals, and a balanced journal', async () => {
  assert.equal(gaIntTextPaise('1234.5'), 123450);
  assert.equal(gaIntTextPaise('-12.05'), -1205);
  assert.equal(gaIntTextPaise('x'), 0);
  assert.equal(gaIntMonthEnd('2027-02'), '2027-02-28');
  assert.equal(gaIntMonthEnd('2028-02'), '2028-02-29');
  for (const [label, key] of [['PF', 'pf'], ['EPF employee share', 'pf'], ['Provident Fund', 'pf'], ['ESI', 'esi'], ['ESIC', 'esi'], ['P.T.', 'pt'],
    ['Professional Tax', 'pt'], ['LWF', 'lwf'], ['Labour Welfare Fund', 'lwf']]) {
    assert.equal(gaIntStatutoryOf({ code: 'ADJ:1', label })?.key, key, label);
  }
  for (const label of ['Advance recovery', 'Loan CI-LN-0001', 'Misc deduction', 'Optional deduction', 'Uniform']) assert.equal(gaIntStatutoryOf({ code: 'ADJ:2', label }), null, label);
  const lines = [
    { worker_type: 'employee', basic: 10000, ot_amount: 500, gross: 10500, adj_deductions: 75, advance_recovery: 1000, total_deductions: 1075, net: 9425, payable: 9425, rounding: 0,
      breakdown: [{ code: 'ADJ:1', label: 'ESI', kind: 'deduction', amount: '75.00' }, { code: 'PF_ER', label: 'PF employer', kind: 'employer', amount: '1200.00' }] },
    { worker_type: 'contractor', basic: 8000.4, gross: 8000.4, misc_deduction: 100, total_deductions: 100, net: 7900.4, payable: 7900, rounding: -0.4, breakdown: [] },
  ];
  const totals = gaPayrollTotals(lines);
  assert.deepEqual([totals.gross, totals.contract_gross, totals.statutory.esi, totals.employer.pf, totals.payable], [1850040, 800040, 7500, 120000, 1732500]);
  const doc = gaPayrollRunDoc({ id: 4, month: '2027-01', status: 'finalised', finalised_on: '2027-02-02' }, lines);
  assert.equal(doc.date, '2027-01-31');
  assert.equal(gaPayrollRunDoc({ id: 4, month: '2027-01', status: 'approved' }, lines).gone, 'not_finalised');
  const mapping = { salary_expense: 40, contract_expense: 41, salary_payable: 42, staff_advances: 43, other_recoveries: 44, esi_payable: 45, pf_payable: 46,
    employer_contribution: 47, round_off: 48 };
  const built = await gaSourcePayrollRuns.build(doc, planCtx(mapping));
  balanced(built.lines);
  const on = id => sum(built.lines.filter(l => l.ledger_id === id), l => l.debit_paise - l.credit_paise);
  assert.deepEqual([on(40), on(41), on(47), on(46), on(45), on(44), on(43), on(42), on(48)], [1050000, 800040, 120000, -120000, -7500, -10000, -100000, -1732500, -40]);
  assert.equal(built.narration.includes('T-01'), false);
  const other = { ...doc, data: { ...doc.data, totals: { ...totals, employer_other: 500 } } };
  await assert.rejects(() => gaSourcePayrollRuns.build(other, planCtx(mapping)), /name no statutory head/);
});

test('advances: an opening balance and a recovery through payroll are skipped', () => {
  assert.match(gaAdvanceDoc({ id: 1, person_id: 1, day: '2027-01-01', kind: 'opening', amount: 100, run_id: null, person_code: 'E1' }).skip, /opening balance/);
  assert.match(gaAdvanceDoc({ id: 2, person_id: 1, day: '2027-01-31', kind: 'recovered', amount: 100, run_id: 9, person_code: 'E1' }).skip, /through payroll/);
  assert.equal(gaAdvanceDoc({ id: 3, person_id: 1, day: '2027-01-08', kind: 'given', amount: 100, run_id: null, person_code: 'E1' }).skip, null);
});

test('what a document is to the books', () => {
  const doc = { source_id: '1', date: '2027-01-10', fingerprint: 'A', gone: null, skip: null };
  const live = { status: 'posted', source_fingerprint: 'A' };
  const start = '2027-01-01';
  const c = args => gaIntClassify({ start, ...args }).state;
  assert.equal(c({ doc, live: null, link: null }), 'new');
  assert.equal(c({ doc, live, link: null }), 'in_books');
  assert.equal(c({ doc, live: { ...live, status: 'submitted' }, link: null }), 'waiting');
  assert.equal(c({ doc: { ...doc, fingerprint: 'B' }, live, link: null }), 'changed');
  assert.equal(c({ doc: { ...doc, fingerprint: 'B' }, live, link: { fingerprint: 'B' } }), 'in_books', 'a change a person accepted');
  assert.equal(c({ doc: null, live, link: null }), 'deleted');
  assert.equal(c({ doc: { ...doc, gone: 'cancelled' }, live, link: null }), 'deleted');
  assert.equal(c({ doc: null, live, link: { fingerprint: GA_INT_GONE } }), 'in_books', 'a deletion a person accepted');
  assert.equal(c({ doc: { ...doc, gone: 'cancelled' }, live: null, link: null }), 'skipped');
  assert.equal(c({ doc: { ...doc, date: '2026-12-31' }, live: null, link: null }), 'skipped', 'before the rule\'s first day');
  assert.equal(c({ doc: { ...doc, skip: 'Waiting for QC' }, live: null, link: null }), 'skipped');
  const ignored = { status: 'skipped', resolution: 'ignored', seen_fingerprint: 'A' };
  assert.equal(c({ doc, live: null, link: ignored }), 'skipped');
  assert.equal(c({ doc: { ...doc, fingerprint: 'B' }, live: null, link: ignored }), 'new', 'changed since: looked at again');
  assert.equal(gaIntClassify({ start, doc, live: null, link: ignored, explicit: true }).state, 'new', 'a person picked it');
  assert.equal(c({ doc, live: null, link: { status: 'pending' } }), 'new');
  assert.equal(c({ doc, live: null, link: { status: 'changed', voucher_id: 4 } }), 'new', 'its posting reversed: post it as it now stands');
});

test('a rule cleaned: one spelling, the source\'s own mapping keys, and refusals for the wrong kind of value', () => {
  const a = gaIntSourceOf('sales.receipt');
  const clean = gaIntCleanRule(a, { mode: 'submit', enabled: true, mapping: { bank_ledger: '12', create_parties: true, stray: 5, mode_ledgers: { cash: 9, upi: '' } },
    default_dims: { 4: 17, 5: null }, auto_limit_paise: 5000000 });
  assert.deepEqual(clean.mapping, { create_parties: true, bank_ledger: 12, mode_ledgers: { cash: 9 } });
  assert.deepEqual(clean.default_dims, { 4: 17 });
  assert.equal(clean.auto_limit_paise, 5000000);
  assert.throws(() => gaIntCleanRule(a, { mode: 'auto' }), /The mode is one of/);
  assert.throws(() => gaIntCleanRule(a, { mapping: { mode_ledgers: { card: 3 } } }), /card is not one of/);
  assert.throws(() => gaIntCleanRule(a, { auto_limit_paise: 1.5 }), e => e.body?.code === 'GA_BAD_AMOUNT');
  assert.throws(() => gaIntCleanRule(a, { default_dims: { dept: 3 } }), /dimension id to value id/);
  const kept = gaIntCleanRule(a, { notes: 'x' }, { name: 'Mine', enabled: true, mode: 'post', auto_limit_paise: 7, post_from: '2027-02-01', notes: null, default_dims: {}, mapping: { bank_ledger: 3 } });
  assert.deepEqual([kept.name, kept.enabled, kept.mode, kept.auto_limit_paise, kept.post_from, kept.mapping.bank_ledger], ['Mine', true, 'post', 7, '2027-02-01', 3]);
  const def = gaIntDefaultRule(gaIntSourceOf('purchase.bill'), book);
  assert.deepEqual([def.enabled, def.mode, def.mapping.create_parties, def.mapping.itc_eligibility, def.needs_confirmation], [false, 'review', false, 'eligible', true]);
});

test('a mapping\'s problems: what is required, what must be bank or cash, what is switched off or another book\'s', () => {
  const a = gaIntSourceOf('sales.receipt');
  const facts = new Map([[1, { name: 'Bank', active: true, is_bank_cash: true }], [2, { name: 'Sales', active: true, is_bank_cash: false }], [3, { name: 'Old', active: false, is_bank_cash: true }]]);
  assert.deepEqual(gaIntMappingProblems(a, {}, facts).map(p => p.field), ['mapping.bank_ledger']);
  assert.deepEqual(gaIntMappingProblems(a, { bank_ledger: 1 }, facts), []);
  assert.match(gaIntMappingProblems(a, { bank_ledger: 2 }, facts)[0].message, /isn't a bank or cash ledger/);
  assert.match(gaIntMappingProblems(a, { bank_ledger: 3 }, facts)[0].message, /switched off/);
  assert.match(gaIntMappingProblems(a, { bank_ledger: 1, mode_ledgers: { cash: 99 } }, facts)[0].message, /isn't one of this book's/);
  assert.deepEqual(gaIntMappingIds(a, { bank_ledger: 1, cash_ledger: 3, mode_ledgers: { upi: 2 } }).sort(), [1, 2, 3]);
  const fg = gaIntSourceOf('production.fg_receipt');
  assert.ok(gaIntMappingProblems(fg, { fg_ledger: 1, production_ledger: 2 }, facts).some(p => p.field === 'mapping.standard_rate'));
});

test('what a login may do with a link', () => {
  const acct = ['accountant'];
  const posted = { id: 1, status: 'posted', reversed_by_id: null, created_by_id: 5 };
  const changed = { status: 'changed' };
  assert.deepEqual(Object.entries(gaIntLinkActions(changed, posted, null, acct, 5)).filter(([, v]) => v).map(([k]) => k).sort(), ['accept', 'exception', 'reverse']);
  assert.equal(gaIntLinkActions(changed, posted, { id: 9 }, acct, 5).reverse, false, 'a reversal on its way');
  assert.equal(gaIntLinkActions(changed, { ...posted, status: 'draft' }, null, acct, 5).discard, true);
  assert.equal(gaIntLinkActions(changed, { ...posted, status: 'draft' }, null, acct, 6).discard, false, "someone else's draft: an Admin's");
  assert.equal(gaIntLinkActions(changed, posted, null, ['viewer'], 5).accept, false);
  assert.deepEqual([gaIntLinkActions({ status: 'failed' }, null, null, acct).retry, gaIntLinkActions({ status: 'pending' }, null, null, acct).post], [true, true]);
  assert.equal(gaIntLinkActions(changed, posted, null, ['admin'], 5).reverse, false, 'reversing needs the right to enter');
});

test('the period a run covers: from the rule\'s first day to today, or to the end of that financial year when the books begin later', () => {
  const ctx = today => ({ rule: { post_from: null }, book: { books_begin: '2027-01-01' }, today });
  assert.deepEqual(gaIntWindowOf({}, ctx('2026-11-20')), { from: '2027-01-01', to: '2027-03-31', start: '2027-01-01' });
  assert.deepEqual(gaIntWindowOf({}, ctx('2027-06-05')), { from: '2027-01-01', to: '2027-06-05', start: '2027-01-01' });
  assert.equal(gaIntWindowOf({ from: '2027-02-01', to: '2027-02-28' }, ctx('2027-06-05')).from, '2027-02-01');
  assert.throws(() => gaIntWindowOf({ from: '2027-03-01', to: '2027-02-01' }, ctx('2027-06-05')), /ends before it starts/);
});

test('the client library: tabs, a rule summary, what is missing, the mapping a save sends, typed rates', () => {
  assert.deepEqual(GA_INT_TABS.map(t => t.key), ['sources', 'rules', 'preview', 'exceptions', 'history']);
  assert.equal(gaIntTabOf('exceptions/more', null), 'exceptions');
  assert.equal(gaIntTabOf('', 'history'), 'history');
  assert.equal(gaIntTabOf(undefined, 'nope'), 'sources');
  assert.equal(gaIntRuleSummary(null), 'Not set up');
  assert.equal(gaIntRuleSummary({ id: 1, enabled: true, mode: 'submit', version: 3 }), 'On · Submit · v3');
  assert.equal(gaIntRuleSummary({ id: 1, enabled: false, mode: 'post', version: 2 }), 'Off · v2');
  const fields = gaIntSourceOf('sales.invoice').fields;
  assert.deepEqual(gaIntMissing(fields, {}), ['Sales']);
  assert.deepEqual(gaIntMissing(fields, { sales_ledger: 3 }), []);
  assert.deepEqual(gaIntMappingToSave(fields, { sales_ledger: '3', create_parties: true, output_cgst: '', nonsense: 1 }), { create_parties: true, sales_ledger: 3 });
  const hr = gaIntSourceOf('hr.payment_batch').fields;
  assert.deepEqual(gaIntMappingToSave(hr, { channel_ledgers: { BANK: '4', CASH: '' } }), { channel_ledgers: { BANK: 4 } });
  assert.equal(gaIntRateTyped('850.5'), 85050);
  assert.equal(gaIntRateTyped(''), null);
  assert.ok(Number.isNaN(gaIntRateTyped('8,50')));
  assert.equal(gaIntRateText(85050), '850.50');
  assert.equal(gaIntRupeesTyped('1,00,000'), 10000000);
  assert.equal(gaIntCountsText({ posted: 3, existing: 0, failed: 1 }), '3 posted · 1 failed');
});

test('the routes keep the module\'s rules: column 0, gaRequire before any transaction, every handler mapped', () => {
  const src = read('routes/ga-integrations.js');
  const heads = [...src.matchAll(/^r\.(get|post|put|patch|delete)\('([^']+)'/gm)];
  assert.equal(heads.length, 15);
  for (const [, , route] of heads) assert.match(route, /^\/general-accounting\//);
  const blocks = src.split(/^r\./m).slice(1);
  for (const b of blocks) {
    assert.match(b, /catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/);
    const req = b.search(/gaRequire\(|gaRowGrant\(/);
    const txAt = b.indexOf('tx(');
    assert.ok(req >= 0, 'every route asks gaRequire');
    if (txAt >= 0) assert.ok(req < txAt, 'gaRequire before the transaction');
  }
  assert.doesNotMatch(src, /^r\.(post|put|patch|delete)\(\s*'[^']+'\s*,\s*[A-Za-z_$][\w$]*\s*\)/m, 'no handler passed by name');
});

test('the screens: no Object.hasOwn, no raw storage, no figures made up', () => {
  const dir = path.join(HERE, '../../client/src');
  const files = ['pages/general-accounting/Integrations.jsx', 'lib/general-accounting/integrations.js',
    ...fs.readdirSync(path.join(dir, 'components/general-accounting/integrations')).map(f => `components/general-accounting/integrations/${f}`)];
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(text, /Object\.hasOwn\(/, f);
    assert.doesNotMatch(text, /window\.(localStorage|sessionStorage)|\blocalStorage\./, f);
  }
});

// A rule read back from the database has its mapping's keys in JSONB's order (shorter keys first), and the screen or the demo sends them
// in its own: the same rule saved again must read as unchanged, or every save of it would make a new version and an audit row.
test('a rule saved as it is reads as unchanged, whatever order its mapping\'s keys come in', () => {
  const sent = { salary_payable: 33, paid_from: 31, channel_ledgers: { 'DEMO-BANK': 31, CASH: 7 } };
  const stored = { paid_from: 31, salary_payable: 33, channel_ledgers: { CASH: 7, 'DEMO-BANK': 31 } };
  assert.equal(gaIntSame(stored, sent), true, 'the keys in another order are the same mapping');
  assert.equal(gaIntSame(stored, { ...sent, paid_from: 32 }), false, 'a ledger changed is a change');
  assert.equal(gaIntSame({ list: [1, 2] }, { list: [2, 1] }), false, 'a list\'s order is part of it');
  assert.equal(gaIntSame(null, undefined), true);
  assert.equal(gaIntSame({}, null), false);
  assert.equal(gaIntSame(500, 500), true);
});

// A voucher that another part of General Accounting made (no ERP document): its drawer says what made it, in words, and opens that screen.
test('a voucher made inside General Accounting says what made it, in words, and opens that screen; a reversal of one says so', async () => {
  const { gaIntVoucherSource } = await import('./ga-integrations.js');
  const none = async () => [];
  const of = async (source_type, extra = {}) => gaIntVoucherSource({ id: 9, book_id: 1, source_type, source_id: 3, source_key: null, reversal_of_id: null, ...extra }, { read: none });
  assert.deepEqual([(await of('bank_line')).label, (await of('bank_line')).url], ['Made from a bank statement line', '/general-accounting/banking/statements']);
  assert.equal((await of('assets')).label, 'Made by the fixed-asset register');
  assert.equal((await of('recurring')).url, '/general-accounting/planning/recurring');
  assert.equal((await of('tally')).label, 'Imported from Tally');
  assert.equal((await of('yearend')).url, '/general-accounting/setup/year-end');
  assert.equal((await of('something_new')).label, 'From something_new', 'a source nobody has named is said as it is');
  assert.equal((await of('something_new')).url, null);
  // a reversal of a recurring entry's voucher: read through to the original
  const original = { id: 5, book_id: 1, source_type: 'recurring', source_id: 2, source_key: 'r:2', reference: null };
  const rev = await gaIntVoucherSource({ id: 10, book_id: 1, source_type: null, reversal_of_id: 5 }, { read: async () => [original] });
  assert.deepEqual([rev.reverses, rev.label], [true, 'Reverses an entry made by a recurring entry']);
});
