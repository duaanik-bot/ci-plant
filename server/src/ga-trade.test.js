// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.3, §8.4, §8.6, §8.12; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 2): the shared pure rules of client/src/lib/general-accounting/trade.js, which
// the server and the screens both read. Every figure, code and rate here is invented.
//
//   cd server && node --test src/ga-trade.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../../client/src/lib/general-accounting/trade.js';

const ink = { source: 'material', id: 2, category: 'ink', erp_hsn: null, erp_unit: 'kg' };
const carton = { source: 'product', id: 7, product_type: 'carton' };
const rule = (id, purpose, supply, rate) => ({ id, purpose, supply, gst_rate_e4: rate, ledger_id: 100 + id, active: true });

test('the lists: sources, purposes, the transport and address fields a dispatch update may change', () => {
  assert.deepEqual(T.GA_ITEM_SOURCES, ['product', 'material', 'tool']);
  assert.deepEqual(T.GA_TRADE_PURPOSES, ['sales', 'sales_return', 'purchase', 'purchase_return']);
  assert.deepEqual(T.GA_TRANSPORT_FIELDS, ['dispatched_through', 'transporter_id', 'vehicle_no', 'vehicle_type', 'lr_no', 'lr_date', 'destination', 'distance_km']);
  assert.deepEqual(T.GA_ADDRESS_UPDATE_FIELDS, ['line1', 'line2', 'place', 'pin']);
  assert.ok(Object.isFrozen(T.GA_TRANSPORT_FIELDS) && Object.isFrozen(T.GA_OWN_KINDS_OF_SOURCE));
});

test('an item\'s kind: a product\'s type, a material\'s category, a tool\'s family; a product with no type is \'\'', () => {
  assert.equal(T.gaItemKindKey(carton), 'carton');
  assert.equal(T.gaItemKindKey({ source: 'product', id: 8, product_type: null }), '');
  assert.equal(T.gaItemKindKey(ink), 'ink');
  assert.equal(T.gaItemKindKey({ source: 'tool', id: 3, family: 'die' }), 'die');
  assert.equal(T.gaItemKindKey({ source: 'product', id: 9, kind: 'label' }), 'label', 'an item already carrying its kind');
  assert.equal(T.gaItemKey('product', 7), 'product:7');
});

test('tax fill: override, then the ERP item, then the kind; UQC last from the HSN list', () => {
  const defaults = [{ item_source: 'material', item_kind: 'ink', hsn_sac: '32151990', unit: 'KG', uqc: null }];
  const f = T.gaItemTaxFill({ item: ink, defaults, hsnUqc: new Map([['3215', 'KGS']]) });
  assert.deepEqual(f, { hsn_sac: '32151990', unit: 'kg', uqc: 'KGS', from: { hsn_sac: 'kind', unit: 'erp', uqc: 'hsn' } });
  assert.equal(T.gaItemTaxFill({ item: ink, override: { hsn_sac: '32159090' }, defaults }).hsn_sac, '32159090');
  assert.equal(T.gaItemTaxFill({ item: ink, override: { hsn_sac: '32159090' }, defaults }).from.hsn_sac, 'override');
  // an exact code in the list beats a shorter one
  assert.equal(T.gaItemTaxFill({ item: ink, defaults, hsnUqc: new Map([['3215', 'KGS'], ['32151990', 'GMS']]) }).uqc, 'GMS');
  // a material's own HSN beats its kind's; a product holds none
  assert.equal(T.gaItemTaxFill({ item: { ...ink, erp_hsn: '32159040' }, defaults }).hsn_sac, '32159040');
  const none = T.gaItemTaxFill({ item: carton });
  assert.deepEqual(none, { hsn_sac: null, unit: null, uqc: null, from: { hsn_sac: null, unit: null, uqc: null } });
});

test('the purpose follows the entry', () => {
  assert.deepEqual(['sales_invoice', 'debit_note', 'credit_note', 'purchase_bill', 'vendor_debit_note'].map(T.gaPurposeOfKind),
    ['sales', 'sales', 'sales_return', 'purchase', 'purchase_return']);
  assert.equal(T.gaPurposeOfKind('receipt'), null);
});

test('ledger rule: supply beats rate, both beat neither; a switched-off rule never answers', () => {
  const rules = [rule(1, 'sales', null, null), rule(2, 'sales', null, 50000), rule(3, 'sales', 'inter', null)];
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'sales', supply: 'inter', rate_e4: 50000 }).id, 3);
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'sales', supply: 'intra', rate_e4: 50000 }).id, 2);
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'sales', supply: 'intra', rate_e4: 180000 }).id, 1);
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'purchase', supply: 'intra', rate_e4: 0 }), null);
  assert.equal(T.gaLedgerRuleFor([...rules, { ...rule(4, 'sales', 'inter', 50000), active: false }], { purpose: 'sales', supply: 'inter', rate_e4: 50000 }).id, 3);
  assert.equal(T.gaLedgerRuleFor([rule(5, 'sales', 'inter', 50000), rule(3, 'sales', 'inter', null)], { purpose: 'sales', supply: 'inter', rate_e4: 50000 }).id, 5);
});

test('goods rate: one rate; mixed takes the largest line\'s; no goods is null', () => {
  const item = (taxable, e4, extra = {}) => ({ kind: 'item', tax_type: 'taxable', taxable_paise: taxable, gst_rate_e4: e4, ...extra });
  assert.deepEqual(T.gaGoodsRate([item(1000, 50000), item(500, 50000)]), { rate_e4: 50000, mixed: false });
  assert.deepEqual(T.gaGoodsRate([item(1000, 50000), item(2000, 180000)]), { rate_e4: 180000, mixed: true });
  assert.deepEqual(T.gaGoodsRate([item(2000, 50000), item(2000, 180000)]), { rate_e4: 50000, mixed: true }, 'the first on a tie');
  assert.equal(T.gaGoodsRate([{ kind: 'ledger', tax_type: 'taxable', taxable_paise: 9, gst_rate_e4: 180000 }]), null);
  assert.equal(T.gaGoodsRate([item(1000, 0, { tax_type: 'exempt' })]), null, 'an exempt line is no goods line for a charge');
});

test('order figures never go below zero and say the over-billing', () => {
  assert.deepEqual(T.gaOrderLineFigures({ ordered_e3: 10000000, billed_e3: 11000000, drafts_e3: 0, closed_e3: 0 }),
    { open_e3: 10000000, pending_e3: 0, over_e3: 1000000, drafts_e3: 0 });
  assert.deepEqual(T.gaOrderLineFigures({ ordered_e3: 10000000, billed_e3: 6000000, drafts_e3: 3000000, closed_e3: 0 }),
    { open_e3: 10000000, pending_e3: 4000000, over_e3: 0, drafts_e3: 3000000 });
  assert.deepEqual(T.gaOrderLineFigures({ ordered_e3: 10000000, billed_e3: 6000000, drafts_e3: 0, closed_e3: 4000000 }),
    { open_e3: 6000000, pending_e3: 0, over_e3: 0, drafts_e3: 0 });
});

test('the shown status of an order', () => {
  const pend = n => ({ pending_e3: n });
  assert.equal(T.gaOrderStatusOf({ status: 'cancelled' }, [pend(5)]), 'cancelled');
  assert.equal(T.gaOrderStatusOf({ status: 'closed' }, [pend(0)]), 'closed');
  assert.equal(T.gaOrderStatusOf({ status: 'open' }, [pend(0), pend(0)]), 'billed');
  assert.equal(T.gaOrderStatusOf({ status: 'open' }, [pend(0), pend(1)]), 'open');
});

test('details with updates: transport replaces, an address merges, in id order', () => {
  const details = { vehicle_no: 'PB01AA1111', destination: 'Baddi', bill_to: { name: 'Demo', line1: 'Old road', pin: '173205', gstin: 'X' } };
  const updates = [
    { id: 9, changes: { vehicle_no: 'PB01CC3333' } },
    { id: 4, changes: { vehicle_no: 'PB01BB2222', bill_to: { line1: 'New road' } } },
  ];
  const out = T.gaDetailsEffective(details, updates);
  assert.equal(out.vehicle_no, 'PB01CC3333', 'the later update wins');
  assert.deepEqual(out.bill_to, { name: 'Demo', line1: 'New road', pin: '173205', gstin: 'X' });
  assert.equal(details.vehicle_no, 'PB01AA1111', 'the details row itself is untouched');
  assert.equal(T.gaDetailsEffective(null, updates), null);
});

test('two addresses are the same when their lines, place, PIN, state and GSTIN are', () => {
  const a = { line1: 'Plot 9,  Demo Estate', line2: null, place: 'Ludhiana', pin: '141001', state_code: '03', gstin: '03AABCG4321T1ZX' };
  assert.equal(T.gaSameAddress(a, { ...a, line1: 'plot 9, demo estate', place: 'LUDHIANA ' }), true);
  assert.equal(T.gaSameAddress(a, { ...a, pin: '141002' }), false);
  assert.equal(T.gaSameAddress(a, null), false);
  assert.equal(T.gaSameAddress(null, null), true);
});

test('the ERP sources that book what GA\'s own forms book', () => {
  assert.deepEqual(T.GA_OWN_KINDS_OF_SOURCE, { 'sales.invoice': ['sales_invoice'], 'purchase.bill': ['purchase_bill'], 'stock.grn': ['purchase_bill'] });
});
