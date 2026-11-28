// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.2–§8.9, §8.11; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 4, 6, 9, 10): the bill form's new fields cleaned and built, without a
// database (ga-arap-build.js is pure). Every party, item, GSTIN, figure and rule here is invented.
//
//   cd server && node --test src/ga-trade-build.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaCleanAddress } from './ga-arap-build.js';
import { gaArapBuild, gaArapCleanForm, gaArapShownBuild, gaArapStampItems, gaCleanDetails } from './ga-arap-build.js';
import { ERP, G, L, LEDGER_ONLY_BILL, LEDGER_ONLY_FORM, carton, ctxOf, ledgerLine, pick } from './ga-trade-build-fixtures.js';
import { gaArapItemsForm, gaArapStateFromForm } from '../../client/src/lib/general-accounting/arap.js';
import { gaToPaiseTyped } from '../../client/src/lib/general-accounting/money.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const refused = (fn, field) => assert.throws(fn, e => e.status === 400 && e.body.code === 'GA_BAD_INPUT' && e.body.field === field, field);

// ── Task 4: an address, in one spelling ──────────────────────────────────────────────────────────────────────────────

test('an address is cleaned to one spelling; a five-digit PIN and a bad GSTIN are refused at their field', () => {
  const g = gstinOf('06', 'AABCG4321T');
  assert.deepEqual(gaCleanAddress({ address_id: '12', name: '  Greyleaf  Boards  ', line1: 'Plot 9', place: 'Sonipat', pin: '131 001',
    state_code: '06', gstin: g.toLowerCase() }, 'bill_to'),
  { address_id: 12, name: 'Greyleaf Boards', line1: 'Plot 9', line2: null, place: 'Sonipat', pin: '131001', state_code: '06', gstin: g });
  assert.equal(gaCleanAddress(null, 'bill_to'), null);
  refused(() => gaCleanAddress({ pin: '13100' }, 'bill_to'), 'bill_to.pin');
  refused(() => gaCleanAddress({ pin: '031001' }, 'ship_to'), 'ship_to.pin');
  refused(() => gaCleanAddress({ gstin: '06AABCG4321T1Z' }, 'bill_to'), 'bill_to.gstin');
  refused(() => gaCleanAddress({ state_code: 'PB' }, 'bill_to'), 'bill_to.state_code');
  refused(() => gaCleanAddress({ line1: 'x'.repeat(101) }, 'bill_to'), 'bill_to.line1');
  refused(() => gaCleanAddress('Plot 9', 'bill_to'), 'bill_to');
  refused(() => gaCleanAddress({ pin: '13100' }), 'pin');
});

// ── Task 6: the bill form's new fields, the stamp, the build ─────────────────────────────────────────────────────────


// The build of today's code (before own invoicing) for the two ledger-only forms of the fixtures: taken once, kept, never re-taken.
const BEFORE_CHANGE = {"sale": {"lines": [{"ledger_id": 1, "debit_paise": 434300, "credit_paise": 0, "narration": null, "bill_ref": null,
  "bill_date": "2027-01-15", "due_date": "2027-02-14", "dims": {}, "role": "party", "key": "party"}, {"ledger_id": 10, "debit_paise": 0,
  "credit_paise": 245000, "narration": "Printed carton (Demo)", "bill_ref": null, "bill_date": null, "due_date": null, "dims": {},
  "role": "item", "key": "item:0"}, {"ledger_id": 16, "debit_paise": 0, "credit_paise": 150000, "narration": "Packing (Demo)",
  "bill_ref": null, "bill_date": null, "due_date": null, "dims": {}, "role": "item", "key": "item:1"}, {"ledger_id": 22, "debit_paise": 0,
  "credit_paise": 39250, "narration": null, "bill_ref": null, "bill_date": null, "due_date": null, "dims": {}, "role": "tax", "key": "igst"},
  {"ledger_id": 17, "debit_paise": 0, "credit_paise": 50, "narration": "Round off", "bill_ref": null, "bill_date": null, "due_date": null,
  "dims": {}, "role": "round_off", "key": "round"}], "taxes": [{"line_no": 2, "tax_kind": "gst", "direction": "outward", "rule_id": 1,
  "rule_key": "IN.GST.RATE.4819", "hsn_sac": "48192090", "description": "Printed carton (Demo)", "taxable_value_paise": 245000,
  "rate": "5.0000", "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 12250, "place_of_supply": "02", "supply_type": "b2b",
  "party_gstin": "02AAACD1234E1ZL", "reverse_charge": false, "itc_eligibility": "not_applicable"}, {"line_no": 3, "tax_kind": "gst",
  "direction": "outward", "rule_id": null, "rule_key": null, "hsn_sac": "998540", "description": "Packing (Demo)",
  "taxable_value_paise": 150000, "rate": "18.0000", "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 27000, "place_of_supply": "02",
  "supply_type": "b2b", "party_gstin": "02AAACD1234E1ZL", "reverse_charge": false, "itc_eligibility": "not_applicable"}],
  "totals": {"taxable_paise": 395000, "cgst_paise": 0, "sgst_paise": 0, "igst_paise": 39250, "tax_paise": 39250, "charged_tax_paise": 39250,
  "rcm_paise": 0, "itc_lost_paise": 0, "tcs_paise": 0, "tds_paise": 0, "round_off_paise": 50, "invoice_total_paise": 434300,
  "party_paise": 434300, "supply": "b2b", "place_of_supply": "02", "supplier_state": "03", "intra": false, "due_date": "2027-02-14"},
  "warnings": [{"kind": "rate_confirmed", "message": "Line 2: No active rule for HSN 998540; 18% is used as you confirmed it.", "line": 2}],
  "problems": []}, "bill": {"lines": [{"ledger_id": 3, "debit_paise": 0, "credit_paise": 737500, "narration": "Bill GB/101 of 2027-01-14",
  "bill_ref": "GB/101", "bill_date": "2027-01-14", "due_date": "2027-02-13", "dims": {}, "role": "party", "key": "party"}, {"ledger_id": 13,
  "debit_paise": 625000, "credit_paise": 0, "narration": "Board (Demo)", "bill_ref": null, "bill_date": null, "due_date": null, "dims": {},
  "role": "item", "key": "item:0"}, {"ledger_id": 23, "debit_paise": 56250, "credit_paise": 0, "narration": null, "bill_ref": null,
  "bill_date": null, "due_date": null, "dims": {}, "role": "tax", "key": "cgst"}, {"ledger_id": 24, "debit_paise": 56250, "credit_paise": 0,
  "narration": null, "bill_ref": null, "bill_date": null, "due_date": null, "dims": {}, "role": "tax", "key": "sgst"}],
  "taxes": [{"line_no": 2, "tax_kind": "gst", "direction": "inward", "rule_id": 4, "rule_key": "IN.GST.RATE.4810", "hsn_sac": "48109900",
  "description": "Board (Demo)", "taxable_value_paise": 625000, "rate": "18.0000", "cgst_paise": 56250, "sgst_paise": 56250, "igst_paise": 0,
  "place_of_supply": "03", "supply_type": "b2b", "party_gstin": "03AABCG4321T1ZI", "reverse_charge": false, "itc_eligibility": "eligible"}],
  "totals": {"taxable_paise": 625000, "cgst_paise": 56250, "sgst_paise": 56250, "igst_paise": 0, "tax_paise": 112500,
  "charged_tax_paise": 112500, "rcm_paise": 0, "itc_lost_paise": 0, "tcs_paise": 0, "tds_paise": 0, "round_off_paise": 0,
  "invoice_total_paise": 737500, "party_paise": 737500, "supply": "b2b", "place_of_supply": "03", "supplier_state": "03", "intra": true,
  "due_date": "2027-02-13"}, "warnings": [], "problems": []}};

const clean = (kind, raw) => gaArapCleanForm(kind, raw);
const build = (kind, raw, ctx = ctxOf()) => gaArapBuild(kind, gaArapStampItems(clean(kind, raw), ctx), ctx);
const kinds = b => b.warnings.map(w => w.kind);
const invoice = (over = {}) => ({ party_ledger_id: L.pharma, date: '2027-01-15', lines: [carton('10000', '2.45')], ...over });

test('cleaning: an item line flagged as missing from the ERP, an order line on a note, an against line on an invoice are refused', () => {
  refused(() => clean('sales_invoice', invoice({ lines: [{ ...carton('1', '1'), erp_missing: true }] })), 'lines[0].erp_missing');
  refused(() => clean('credit_note', { party_ledger_id: L.pharma, lines: [{ ...carton('1', '1'), order_line_id: 5 }] }), 'lines[0].order_line_id');
  refused(() => clean('sales_invoice', invoice({ lines: [{ ...carton('1', '1'), against_line_id: 5 }] })), 'lines[0].against_line_id');
  refused(() => clean('sales_invoice', invoice({ bill_to: { pin: '13100' } })), 'bill_to.pin');
  refused(() => clean('sales_invoice', invoice({ lines: [{ item: { source: 'service', id: 3 } }] })), 'lines[0].item');
  refused(() => clean('sales_invoice', invoice({ lines: [{ ...carton('1', '1'), uqc: 'NUMBERS' }] })), 'lines[0].uqc');
  const f = clean('sales_invoice', invoice({ lines: [{ ...carton('1', '1'), order_line_id: '7', packages: '20 boxes', uqc: 'nos' }],
    ship_to: { name: 'Plant 2', pin: '174101' }, supplier_address: { name: 'ignored on a sale' } }));
  assert.deepEqual([f.lines[0].order_line_id, f.lines[0].packages, f.lines[0].uqc, f.lines[0].erp_missing], [7, '20 boxes', 'NOS', false]);
  assert.deepEqual([f.ship_to.name, f.supplier_address], ['Plant 2', null], 'a purchase\'s address is not a sale\'s');
  const v = clean('vendor_debit_note', { party_ledger_id: L.greyleaf, lines: [{ ledger_id: L.purchaseReturns, amount_paise: 100, against_line_id: 9 }] });
  assert.equal(v.lines[0].against_line_id, 9);
});

test('cleaning: the details are the details row\'s columns, each in one spelling', () => {
  assert.deepEqual(gaCleanDetails({ vehicle_no: 'pb 01 ab 1234', transport_mode: 'road', distance_km: 320, lr_date: '2027-01-15', destination: ' Baddi ' }, 'details'),
    { buyer_order_no: null, buyer_order_date: null, other_references: null, payment_terms: null, dispatch_doc_no: null, dispatched_through: null,
      transporter_id: null, transport_mode: 'road', vehicle_no: 'PB01AB1234', vehicle_type: null, lr_no: null, lr_date: '2027-01-15', distance_km: 320,
      destination: 'Baddi', delivery_terms: null });
  refused(() => gaCleanDetails({ transport_mode: 'truck' }, 'details'), 'details.transport_mode');
  refused(() => gaCleanDetails({ distance_km: 5000 }, 'details'), 'details.distance_km');
  assert.throws(() => gaCleanDetails({ lr_date: '15-01-2027' }, 'details'), e => e.status === 400 && e.body.code === 'GA_BAD_DATE' && e.body.field === 'details.lr_date');
  refused(() => gaCleanDetails({ colour: 'blue' }, 'details'), 'details.colour');
  assert.equal(gaCleanDetails(null, 'details'), null);
});

test('stamping: the ERP\'s name and code replace what was sent; a blank HSN, unit and UQC fill from the carton default', () => {
  const f = gaArapStampItems(clean('sales_invoice', invoice({ lines: [
    { item: { source: 'product', id: ERP.carton1, code: 'TYPED', name: 'Typed name' }, qty: '10', rate: '1' },
    { item: { source: 'product', id: ERP.carton2 }, hsn_sac: '48191010', qty: '10', rate: '1' },
    { ledger_id: L.freight, amount_paise: 100 }] })), ctxOf());
  assert.deepEqual(f.lines[0].item, { source: 'product', id: ERP.carton1, code: 'DEMO-CTN-110', name: 'Carton DP-110 (Demo)', party_code: 'DP-110' });
  assert.deepEqual([f.lines[0].hsn_sac, f.lines[0].unit, f.lines[0].uqc], ['48192090', 'NOS', 'NOS']);
  assert.equal(f.lines[1].hsn_sac, '48191010', 'what the person typed stays');
  assert.equal(f.lines[2].item, null, 'a ledger line has no item');
});

test('an item line with no ledger posts to the item posting rule\'s ledger: interstate to Pharma, local to Bluepeak', () => {
  const b = build('sales_invoice', invoice());
  assert.deepEqual(b.problems, []);
  assert.equal(b.items[0].ledger_id, L.salesInter);
  assert.equal(b.items[0].voucher_line_no, 2);
  assert.equal(b.lines[1].ledger_id, L.salesInter, 'the voucher line posts where the item does');
  assert.deepEqual([b.items[0].kind, b.items[0].uqc, b.items[0].gst_rate_e4, b.items[0].item.code], ['item', 'NOS', 50000, 'DEMO-CTN-110']);
  assert.match(b.lines[1].narration, /^Carton DP-110 \(Demo\) — Batch AB12$/);
  const local = build('sales_invoice', invoice({ party_ledger_id: L.bluepeak, lines: [{ item: { source: 'product', id: ERP.label1 }, qty: '100', rate: '1.5' }] }));
  assert.equal(local.items[0].ledger_id, L.salesLocal);
  assert.ok(local.totals.intra);
  const none = build('sales_invoice', invoice(), ctxOf({ trade: { ...ctxOf().trade, rules: [] } }));
  assert.equal(none.problems[0].field, 'lines[0].ledger_id', 'no rule: the line asks for its ledger, as today');
  assert.equal(gaArapShownBuild(b, ctxOf().ledgers).items[0].ledger_name, 'Sales Interstate (Demo)');
});

test('freight that follows the goods takes 5% with no confirmation; with an 18% line larger, 18% and a warning', () => {
  const freight = ledgerLine(L.freight, '996791', 150000);
  const one = build('sales_invoice', invoice({ lines: [carton('10000', '2.45'), freight] }));
  assert.deepEqual(one.problems, []);
  assert.equal(one.taxes[1].rate, '5.0000');
  assert.ok(!kinds(one).includes('charge_mixed_rates') && !kinds(one).includes('rate_confirmed'));
  const label = { item: { source: 'product', id: ERP.label1 }, qty: '20000', rate: '1.5' };
  const mixed = build('sales_invoice', invoice({ lines: [carton('10000', '2.45'), label, freight] }));
  assert.equal(mixed.taxes[2].rate, '18.0000');
  assert.ok(kinds(mixed).includes('charge_mixed_rates'));
  const typed = build('sales_invoice', invoice({ lines: [carton('10000', '2.45'), { ...freight, gst_rate: '18', rate_confirmed: true }] }));
  assert.equal(typed.taxes[1].rate, '5.0000');
  assert.ok(kinds(typed).includes('charge_rate_follows_goods'));
  const alone = build('sales_invoice', invoice({ lines: [freight] }));
  assert.deepEqual([alone.problems, alone.taxes[0].rate], [[], '18.0000'], 'no goods: freight takes its own SAC\'s rule, as any ledger line');
  const typedAlone = build('sales_invoice', invoice({ lines: [{ ...freight, gst_rate: '12' }] }));
  assert.equal(typedAlone.problems[0].field, 'lines[0].rate_confirmed', 'and a rate other than that rule\'s needs confirming, as today');
  // goods typed on a ledger line, as before own invoicing, are goods too
  const old = build('sales_invoice', invoice({ lines: [ledgerLine(L.salesInter, '48192090', 245000), freight] }));
  assert.equal(old.taxes[1].rate, '5.0000');
});

test('the bill-to\'s GSTIN of another state is the tax rows\' party GSTIN, and the place of supply its state', () => {
  const b = build('sales_invoice', invoice({ bill_to: { name: 'Haryana unit', line1: 'Sector 9', place: 'Sonipat', pin: '131001', state_code: '06', gstin: G.pharma06 } }));
  assert.deepEqual(b.problems, []);
  assert.deepEqual([b.taxes[0].party_gstin, b.taxes[0].place_of_supply, b.totals.place_of_supply], [G.pharma06, '06', '06']);
  const local = build('sales_invoice', invoice({ party_ledger_id: L.bluepeak, lines: [{ item: { source: 'product', id: ERP.label1 }, qty: '1', rate: '1' }],
    bill_to: { state_code: '06', gstin: G.pharma06 } }));
  assert.equal(local.totals.intra, false, 'a bill-to in another state is interstate');
  assert.equal(local.items[0].ledger_id, L.salesInter);
  const typed = build('sales_invoice', invoice({ place_of_supply: '02', bill_to: { state_code: '06', gstin: G.pharma06 } }));
  assert.equal(typed.totals.place_of_supply, '02', 'a place of supply typed on the form wins');
});

test('another customer\'s product, an inactive one, a changed HSN and a goods line with no UQC each warn, and nothing is refused', () => {
  const b = build('sales_invoice', invoice({ lines: [
    { item: { source: 'product', id: ERP.label1 }, qty: '1', rate: '1' },
    { item: { source: 'product', id: ERP.oldCarton }, qty: '1', rate: '1' },
    { item: { source: 'product', id: ERP.carton1 }, hsn_sac: '48191010', qty: '1', rate: '1' },
    { item: { source: 'tool', id: ERP.die }, hsn_sac: '82079090', qty: '1', rate: '1', gst_rate: '18', rate_confirmed: true }] }));
  assert.deepEqual(b.problems, []);
  const w = b.warnings.filter(x => x.kind.startsWith('item_') || x.kind === 'no_uqc').map(x => [x.kind, x.line]);
  assert.deepEqual(w, [['item_other_customer', 1], ['item_inactive', 2], ['item_default_changed', 3], ['no_uqc', 4]]);
  const missing = build('sales_invoice', invoice({ lines: [{ item: { source: 'product', id: 999999 }, qty: '1', rate: '1', ledger_id: L.salesInter }] }));
  assert.equal(missing.problems[0].field, 'lines[0].item');
});

test('an invoice dated before the switch warns before_switch; one on the day does not, nor a purchase bill', () => {
  const ctx = ctxOf({ switchFrom: '2027-02-01' });
  assert.ok(kinds(build('sales_invoice', invoice({ date: '2027-01-31' }), ctx)).includes('before_switch'));
  assert.ok(!kinds(build('sales_invoice', invoice({ date: '2027-02-01' }), ctx)).includes('before_switch'));
  assert.ok(!kinds(build('purchase_bill', { ...LEDGER_ONLY_BILL, date: '2027-01-31' }, ctx)).includes('before_switch'));
  assert.ok(kinds(build('credit_note', { party_ledger_id: L.pharma, date: '2027-01-31', lines: [ledgerLine(L.salesReturns, '48192090', 100)] }, ctx)).includes('before_switch'));
});

test('a purchase from a supplier address in 06 is interstate and carries that address\'s GSTIN', () => {
  const b = build('purchase_bill', { party_ledger_id: L.greyleaf, date: '2027-01-15', bill_ref: 'GB/202', bill_date: '2027-01-14',
    supplier_address: { name: 'Greyleaf Sonipat', state_code: '06', gstin: G.greyleaf06 },
    lines: [{ item: { source: 'material', id: ERP.ink }, qty: '50', rate: '400' }] });
  assert.deepEqual(b.problems, []);
  assert.deepEqual([b.totals.supplier_state, b.totals.intra, b.taxes[0].party_gstin, b.items[0].ledger_id], ['06', false, G.greyleaf06, L.purchases]);
  assert.ok(b.totals.igst_paise > 0);
});

test('a form with ledger lines only builds exactly as before', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(pick(build('sales_invoice', LEDGER_ONLY_FORM)))), BEFORE_CHANGE.sale);
  assert.deepEqual(JSON.parse(JSON.stringify(pick(build('purchase_bill', LEDGER_ONLY_BILL)))), BEFORE_CHANGE.bill);
});

test('the screens\' form carries the new fields there and back', () => {
  const state = { party_ledger_id: L.pharma, date: '2027-01-15', lines: [
    { ledger_id: null, item: { source: 'product', id: ERP.carton1, code: 'DEMO-CTN-110', name: 'Carton DP-110 (Demo)' }, description: '', hsn_sac: '48192090',
      qty: '100', rate: '2.45', unit: 'NOS', uqc: 'NOS', packages: '2 boxes', order_line_id: 7, amount_text: '' },
    { ledger_id: L.freight, description: 'Freight', amount_text: '1,500', erp_missing: true }],
    bill_to: { name: 'Head office', pin: '173205' }, ship_to: null, details: { vehicle_no: 'PB01AB1234', destination: 'Baddi' } };
  const { form } = gaArapItemsForm(state, gaToPaiseTyped);
  assert.deepEqual([form.lines[0].item.id, form.lines[0].uqc, form.lines[0].packages, form.lines[0].order_line_id, form.lines[1].erp_missing],
    [ERP.carton1, 'NOS', '2 boxes', 7, true]);
  assert.deepEqual([form.bill_to.pin, form.details.vehicle_no], ['173205', 'PB01AB1234']);
  const back = gaArapStateFromForm('sales_invoice', clean('sales_invoice', form), p => (p / 100).toFixed(2));
  assert.deepEqual([back.lines[0].item.code, back.lines[0].uqc, back.lines[0].packages, back.lines[0].order_line_id, back.lines[1].erp_missing],
    ['DEMO-CTN-110', 'NOS', '2 boxes', 7, true]);
  assert.deepEqual([back.bill_to.pin, back.details.destination], ['173205', 'Baddi']);
});

// ── Task 9: billing an order's lines ─────────────────────────────────────────────────────────────────────────────────

const OL = (id, over = {}) => [id, { id, order_id: 900, line_no: 1, order_no: 'PO-4471', party_ledger_id: L.pharma, order_status: 'open',
  item_source: 'product', item_id: ERP.carton1, item_name: 'Carton DP-110 (Demo)', rate: 2.45, unit: 'NOS',
  ordered_e3: 10000000, billed_e3: 6000000, drafts_e3: 0, closed_e3: 0, open_e3: 10000000, pending_e3: 4000000, over_e3: 0, ...over }];
const withOrders = (...lines) => ctxOf({ orderLines: new Map(lines) });

test('billing an order line: over the pending, another rate, unit or item, a closed line, no quantity and other drafts each warn', () => {
  const b = build('sales_invoice', invoice({ lines: [{ ...carton('5000', '2.50'), unit: 'BOX', order_line_id: 11 }] }), withOrders(OL(11, { drafts_e3: 1000000 })));
  assert.deepEqual(b.problems, []);
  const w = b.warnings.filter(x => x.kind.startsWith('order_')).map(x => x.kind).sort();
  assert.deepEqual(w, ['order_on_drafts', 'order_over', 'order_rate', 'order_unit']);
  assert.match(b.warnings.find(x => x.kind === 'order_over').message, /1000 over the 4000 pending on order PO-4471/);
  const two = build('sales_invoice', invoice({ lines: [{ ...carton('3000', '2.45'), order_line_id: 11 }, { ...carton('2000', '2.45'), order_line_id: 11 }] }),
    withOrders(OL(11)));
  assert.equal(two.warnings.filter(x => x.kind === 'order_over').length, 1, 'two lines billing one order line are summed');
  const closed = build('sales_invoice', invoice({ lines: [{ ...carton('10', '2.45'), order_line_id: 11 }] }), withOrders(OL(11, { closed_e3: 4000000, pending_e3: 0 })));
  assert.ok(kinds(closed).includes('order_closed'));
  const label = build('sales_invoice', invoice({ lines: [{ item: { source: 'product', id: ERP.carton2 }, qty: '10', rate: '2.45', order_line_id: 11 }] }), withOrders(OL(11)));
  assert.ok(kinds(label).includes('order_item'));
  const noQty = build('sales_invoice', invoice({ lines: [{ item: { source: 'product', id: ERP.carton1 }, amount_paise: 1000, order_line_id: 11 }] }), withOrders(OL(11)));
  assert.ok(kinds(noQty).includes('order_no_qty'));
});

test('an order line of another party, of a cancelled order, or not in the books is refused', () => {
  const at = ctx => build('sales_invoice', invoice({ lines: [{ ...carton('10', '2.45'), order_line_id: 11 }] }), ctx).problems.map(p => p.field);
  assert.deepEqual(at(withOrders(OL(11, { party_ledger_id: L.bluepeak }))), ['lines[0].order_line_id']);
  assert.deepEqual(at(withOrders(OL(11, { order_status: 'cancelled' }))), ['lines[0].order_line_id']);
  assert.deepEqual(at(withOrders()), ['lines[0].order_line_id']);
});

test('a posting and an order edit take turns: both lock the order lines FOR UPDATE, in id order', () => {
  const src = readFileSync(new URL('./ga-sales-orders.js', import.meta.url), 'utf8');
  const body = name => src.slice(src.indexOf(`export async function ${name}(`), src.indexOf('\n}\n', src.indexOf(`export async function ${name}(`)));
  assert.match(body('gaTradeOnPost'), /FROM ga_sales_order_lines WHERE id = ANY\(\$1::int\[\]\) ORDER BY id FOR UPDATE/);
  assert.match(src.slice(src.indexOf('async function gaLockOrder('), src.indexOf('\n}\n', src.indexOf('async function gaLockOrder('))),
    /SELECT \* FROM ga_sales_order_lines WHERE order_id = \$1 ORDER BY id FOR UPDATE/);
  assert.match(body('gaUpdateOrder'), /await gaLockOrder\(qc, oc, orderId\)/);
  const hooks = readFileSync(new URL('./ga-post-hooks.js', import.meta.url), 'utf8');
  assert.match(hooks, /const \{ gaTradeOnPost \} = await import\('\.\/ga-sales-orders\.js'\);/, 'reached by a literal dynamic import, never a static one');
});

// ── Task 10: notes against an invoice's lines ────────────────────────────────────────────────────────────────────────

const AL = (id, over = {}) => [id, { id, voucher_id: 77, line_no: 1, item_name: 'Carton DP-110 (Demo)', description: null, qty_e3: 10000000,
  taxable_paise: 2450000, rate: 2.45, noted_e3: 0, noted_paise: 0, ...over }];
const noteCtx = (lines, hasRows = true) => ctxOf({
  against: { id: 77, number: 'CI/26-27/0101', voucher_type: 'sales', voucher_date: '2027-01-10', status: 'posted', party_ledger_id: L.pharma,
    reversed: false, total_paise: 2572500, bills: [], bill_ref: null, place_of_supply: '02', tds_paise: 0, form: null },
  againstLines: new Map(lines), againstHasRows: hasRows,
});
const note = (lines, kind = 'credit_note') => ({ party_ledger_id: L.pharma, date: '2027-01-20', against_voucher_id: 77, lines });

test('a note line names its invoice line; past what is left after earlier notes, it warns, by quantity or by value', () => {
  const ok = build('credit_note', note([{ ...carton('1000', '2.45'), against_line_id: 51 }]), noteCtx([AL(51)]));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.items[0].ledger_id, L.salesReturns, 'a credit note posts to the sales-returns rule\'s ledger');
  assert.equal(ok.items[0].against_line_id, 51);
  const over = build('credit_note', note([{ ...carton('9500', '2.45'), against_line_id: 51 }]), noteCtx([AL(51, { noted_e3: 1000000, noted_paise: 245000 })]));
  assert.ok(kinds(over).includes('note_over_qty'));
  const value = build('credit_note', note([{ item: { source: 'product', id: ERP.carton1 }, amount_paise: 50000, against_line_id: 51 }]), noteCtx([AL(51)]));
  assert.deepEqual([value.problems, kinds(value).filter(k => k.startsWith('note_'))], [[], []], 'a rate difference: a value, no quantity, no warning');
  const tooMuch = build('credit_note', note([{ item: { source: 'product', id: ERP.carton1 }, amount_paise: 2500000, against_line_id: 51 }]), noteCtx([AL(51)]));
  assert.ok(kinds(tooMuch).includes('note_over_value'));
  const elsewhere = build('credit_note', note([{ ...carton('10', '2.45'), against_line_id: 99 }]), noteCtx([AL(51)]));
  assert.equal(elsewhere.problems[0].field, 'lines[0].against_line_id');
});

// ── Final review C1: a note follows its invoice's place of supply and GSTIN ─────────────────────────────────────────

test("a note follows its invoice's place of supply and GSTIN, not its own bill-to's, and says so when they differ", () => {
  // the invoice went to the pharma's 06 registration, IGST from 03; the note's form carries the party's default billing address, in 02
  const ctx = noteCtx([AL(51)]);
  ctx.against = { ...ctx.against, place_of_supply: '06', party_gstin: G.pharma06 };
  const bill02 = { name: 'Demo Pharma Ltd (Demo)', line1: 'Plot 4, Demo Area', place: 'Baddi', pin: '173205', state_code: '02', gstin: G.pharma02 };
  const b = build('credit_note', { ...note([{ ...carton('100', '2.45'), against_line_id: 51 }]), bill_to: bill02 }, ctx);
  assert.deepEqual(b.problems, []);
  const gst = b.taxes.filter(t => t.tax_kind === 'gst');
  assert.deepEqual([[...new Set(gst.map(t => t.place_of_supply))], [...new Set(gst.map(t => t.party_gstin))]], [['06'], [G.pharma06]]);
  assert.ok(gst.every(t => t.igst_paise > 0 && t.cgst_paise === 0), 'interstate, as the invoice was');
  assert.ok(kinds(b).includes('note_follows_invoice'));
  // a bill-to that agrees with the invoice: the same tax, no warning
  const bill06 = { ...bill02, state_code: '06', gstin: G.pharma06, place: 'Sonipat', pin: '131001' };
  const same = build('credit_note', { ...note([{ ...carton('100', '2.45'), against_line_id: 51 }]), bill_to: bill06 }, ctx);
  assert.ok(!kinds(same).includes('note_follows_invoice'));
  assert.deepEqual([...new Set(same.taxes.filter(t => t.tax_kind === 'gst').map(t => t.party_gstin))], [G.pharma06]);
  // a debit note to a vendor follows its bill: the supplier's 06 registration, IGST, though its own supplier address says 03
  const billCtx = ctxOf({ against: { id: 88, number: 'GB/DEMO/77', voucher_type: 'purchase', voucher_date: '2027-01-08', status: 'posted', party_ledger_id: L.greyleaf,
    reversed: false, total_paise: 118000, bills: [], bill_ref: 'GB/DEMO/77', place_of_supply: '03', supplier_state: '06', party_gstin: G.greyleaf06, tds_paise: 0, form: null },
  againstLines: new Map(), againstHasRows: false });
  const vdn = build('vendor_debit_note', { party_ledger_id: L.greyleaf, date: '2027-01-20', against_voucher_id: 88,
    supplier_address: { name: 'Greyleaf Boards (Demo)', line1: 'Plot 9', place: 'Ludhiana', pin: '141003', state_code: '03', gstin: G.greyleaf03 },
    lines: [ledgerLine(L.purchaseReturns, '48109200', 10000, { itc: 'eligible' })] }, billCtx);
  assert.deepEqual(vdn.problems, []);
  const vgst = vdn.taxes.filter(t => t.tax_kind === 'gst');
  assert.deepEqual([vgst[0].party_gstin, vgst[0].igst_paise > 0], [G.greyleaf06, true]);
  assert.ok(kinds(vdn).includes('note_follows_invoice'));
});

test('a quantity on a note against an invoice that has no line rows warns, and nothing is refused', () => {
  const b = build('credit_note', note([ledgerLine(L.salesReturns, '48192090', null, { qty: '10', rate: '2.45' })]), noteCtx([], false));
  assert.deepEqual(b.problems, []);
  assert.ok(kinds(b).includes('note_qty_no_line'));
  const value = build('credit_note', note([ledgerLine(L.salesReturns, '48192090', 50000)]), noteCtx([], false));
  assert.ok(!kinds(value).includes('note_qty_no_line'), 'a value-only line is what such a note is');
});

// ── "As in Tally" (plan 2026-11-27-ga-tally-items-orders Task 12; design §8.8, R10, R11) ───────────────────────────────────
// The migration commit's own way into the form: Tally's amounts, rates, GST and round-off kept. Demo Pharma is in state 02, so its
// invoices carry IGST; carton1 and carton2 take the 4819 rule's 5%.

const tallyCtx = (taxes, over = {}) => ctxOf({ asInTally: { taxes: { cgst_paise: 0, sgst_paise: 0, igst_paise: 0, ...taxes }, round_off_paise: 0,
  tolerance_paise: 100, ...over } });
const noteKinds = b => b.notes.map(n => n.kind);
const carton2 = (qty, rate, extra = {}) => ({ item: { source: 'product', id: ERP.carton2 }, qty, rate, ...extra });

test('a line\'s value is Tally\'s amount; 3,000 × 3.10 against 9,299.00 is one note', () => {
  const lines = [carton2('3000', '3.10', { amount_paise: 929900 }), carton('100', '2.45', { amount_paise: 24400 })];
  const b = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 46495 + 1220 }));
  assert.deepEqual(b.problems, []);
  assert.deepEqual(b.items.map(i => [i.taxable_paise, i.qty, i.rate]), [[929900, '3000', '3.10'], [24400, '100', '2.45']], 'quantity and rate stay as Tally had them');
  assert.deepEqual(noteKinds(b).filter(k => k === 'qty_rate_differs'), ['qty_rate_differs'], 'one note for the entry');
  assert.match(b.notes.find(n => n.kind === 'qty_rate_differs').message, /lines 1 and 2/);
  const own = build('sales_invoice', invoice({ lines }));
  assert.deepEqual([own.items[0].taxable_paise, own.notes], [930000, []], 'a person\'s form works the value out, and has no notes');
});

test('rates are taken with no warning per line and one note', () => {
  const lines = [carton('10000', '2.45', { gst_rate: '12' }), carton2('5000', '3.10', { gst_rate: '5' })];
  const b = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 294000 + 77500 }));
  assert.deepEqual(b.problems, []);
  assert.deepEqual(b.taxes.map(t => [t.rate, t.rule_id]), [['12.0000', null], ['5.0000', 1]], "the rule's id when Tally's rate is the rule's");
  assert.ok(!kinds(b).some(k => k === 'rate_confirmed' || k === 'rate_overridden'));
  assert.deepEqual(noteKinds(b).filter(k => k === 'rates_from_tally'), ['rates_from_tally']);
  assert.equal(build('sales_invoice', invoice({ lines })).problems[0].field, 'lines[0].rate_confirmed', 'a person still confirms a rate the rule doesn\'t give');
});

test('1 paisa off is put on the largest line\'s row and noted; 101 paise off is tax_differs', () => {
  const lines = [carton2('5000', '3.10'), carton('10000', '2.45')];
  const near = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 200001 }));
  assert.deepEqual(near.problems, []);
  assert.deepEqual(near.taxes.map(t => t.igst_paise), [77500, 122501], 'the larger line, line 2, carries it');
  assert.equal(near.totals.igst_paise, 200001);
  assert.equal(near.lines.find(l => l.ledger_id === L.outIgst).credit_paise, 200001);
  assert.equal(near.totals.invoice_total_paise, 4000000 + 200001);
  assert.match(near.notes.find(n => n.kind === 'tax_from_tally').message, /1 paisa/);
  const same = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 200000 }));
  assert.ok(!noteKinds(same).includes('tax_from_tally'), 'no difference, no note');
  const far = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 200101 }));
  assert.deepEqual(far.problems.map(p => [p.field, p.kind]), [['taxes', 'tax_differs']]);
  const tie = build('sales_invoice', invoice({ lines: [carton('1000', '2.45'), carton('1000', '2.45')] }), tallyCtx({ igst_paise: 24500 - 1 }));
  assert.deepEqual(tie.taxes.map(t => t.igst_paise), [12249, 12250], 'a tie goes to the lower line number');
});

test('round-off is Tally\'s paise', () => {
  const lines = [carton('1001', '2.45')];                           // ₹2,452.45 + IGST ₹122.62 = ₹2,575.07
  const b = build('sales_invoice', invoice({ lines, round_off: true, round_off_ledger_id: L.roundOff }), tallyCtx({ igst_paise: 12262 }, { round_off_paise: -12 }));
  assert.deepEqual(b.problems, []);
  assert.deepEqual([b.totals.round_off_paise, b.totals.invoice_total_paise], [-12, 257495], "Tally's, not worked out to the rupee");
  const round = b.lines.find(l => l.ledger_id === L.roundOff);
  assert.deepEqual([round.debit_paise, round.credit_paise], [12, 0]);
  const none = build('sales_invoice', invoice({ lines, round_off: true }), tallyCtx({ igst_paise: 12262 }));
  assert.deepEqual([none.totals.round_off_paise, none.lines.some(l => l.ledger_id === L.roundOff)], [0, false], 'none in Tally, none here');
});

test('no before_switch', () => {
  const ctx = ctxOf({ switchFrom: '2027-02-01', asInTally: { taxes: { cgst_paise: 0, sgst_paise: 0, igst_paise: 122500 }, round_off_paise: 0, tolerance_paise: 100 } });
  const b = build('sales_invoice', invoice({ date: '2027-01-31' }), ctx);
  assert.deepEqual(b.problems, []);
  assert.ok(!kinds(b).includes('before_switch'));
});

test('three item_other_customer warnings become one note', () => {
  const lines = [carton('100', '1'), carton2('100', '1'), carton('200', '0.5')];
  const b = build('sales_invoice', invoice({ party_ledger_id: L.bluepeak, lines }), tallyCtx({ cgst_paise: 750, sgst_paise: 750 }));
  assert.deepEqual(b.problems, []);
  assert.ok(!kinds(b).includes('item_other_customer'));
  assert.deepEqual(noteKinds(b).filter(k => k === 'items_of_another_customer'), ['items_of_another_customer']);
  assert.match(b.notes.find(n => n.kind === 'items_of_another_customer').message, /3 /);
  assert.equal(build('sales_invoice', invoice({ party_ledger_id: L.bluepeak, lines })).warnings.filter(w => w.kind === 'item_other_customer').length, 3);
});

test('a zero-value line is allowed as in Tally, and refused otherwise', () => {
  const lines = [carton('10000', '2.45'), { item: { source: 'product', id: ERP.carton2 }, description: 'Free samples', amount_paise: 0, gst_rate: '5' }];
  const b = build('sales_invoice', invoice({ lines }), tallyCtx({ igst_paise: 122500 }));
  assert.deepEqual(b.problems, []);
  assert.deepEqual(b.items.map(i => i.taxable_paise), [2450000, 0]);
  assert.equal(build('sales_invoice', invoice({ lines })).problems[0].field, 'lines[1].amount_paise');
});
