// General Accounting — Tally's documents through the bill form (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 11;
// design §8.8, rulings R10–R13, R22–R25): the form a staged voucher row makes, its pure fallbacks, and the accounts comparison the
// commit's check reads. PURE; the rows are the invented docs/ga-samples Day Book's, checked by gaMigCheckVoucher on a fake book.
//
//   cd server && node --test src/ga-mig-forms.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { gaMigAccountsOf, gaMigFormKindOf, gaMigFormOf, gaMigSameAccounts } from './ga-mig-forms.js';
import { gaMigCheckVoucher, gaMigCleanUpload, gaMigStateCode } from './ga-migration.js';
import { gaArapCleanForm } from './ga-arap-build.js';
import { gaReadTallyXml, gaTallyUploadBody } from '../../client/src/lib/general-accounting/tally-xml.js';

const READ = gaReadTallyXml(fs.readFileSync(new URL('../../docs/ga-samples/demo-tally-items-daybook.xml', import.meta.url), 'utf8'));
const UP = gaMigCleanUpload(gaTallyUploadBody({ bookId: 1, read: READ, purpose: 'vouchers' }));

// The book (invented ids): the sample's ledgers, the single GST ledgers split onto their Input ledgers (Task 7), a cash ledger, a TDS ledger.
const L = {
  orchid: 21, orchidHp: 22, lotus: 23, kraft: 24, city: 25, cash: 26, cgst: 31, sgst: 32, igst: 33, inCgst: 34, inSgst: 35, inIgst: 36,
  salesLocal: 41, salesInter: 42, purchLocal: 43, freight: 44, round: 45, bank: 46, tds: 47, discount: 48,
};
const NAMES = {
  [L.orchid]: 'Orchid Pharma (Demo)', [L.orchidHp]: 'Orchid Pharma HP (Demo)', [L.lotus]: 'Lotus Foods (Demo)', [L.kraft]: 'Kraft Boards (Demo)',
  [L.city]: 'City Transport (Demo)', [L.cash]: 'Cash (Demo)', [L.cgst]: 'CGST', [L.sgst]: 'SGST', [L.igst]: 'IGST', [L.inCgst]: 'Input CGST',
  [L.inSgst]: 'Input SGST', [L.inIgst]: 'Input IGST', [L.salesLocal]: 'Sales Local (Demo)', [L.salesInter]: 'Sales Interstate (Demo)',
  [L.purchLocal]: 'Purchase Local (Demo)', [L.freight]: 'Freight Inward (Demo)', [L.round]: 'Round Off', [L.bank]: 'Demo Bank (Demo)',
  [L.tds]: 'TDS Payable (Demo)', [L.discount]: 'Discount Allowed (Demo)',
};
const PARTY = { [L.orchid]: 'customer', [L.orchidHp]: 'customer', [L.lotus]: 'customer', [L.kraft]: 'vendor', [L.city]: 'vendor' };
const ROLE = { [L.cgst]: 'output_cgst', [L.sgst]: 'output_sgst', [L.igst]: 'output_igst', [L.inCgst]: 'input_cgst', [L.inSgst]: 'input_sgst',
  [L.inIgst]: 'input_igst', [L.tds]: 'tds_payable' };
const LEDGERS = Object.entries(NAMES).map(([id, name]) => ({ id: Number(id), name, tally_name: name, active: true, group_id: 1,
  is_party: Boolean(PARTY[id]), party_type: PARTY[id] ?? null, is_bank_cash: Number(id) === L.cash || Number(id) === L.bank }));
const CTX = {
  book: { id: 1, code: 'CI', books_begin: '2026-04-01' },
  periods: [{ label: 'FY 2026-27', start_date: '2026-04-01', end_date: '2027-03-31', status: 'open' }],
  groupById: new Map([[1, { id: 1, name: 'Book', parent_id: null, is_party: false, is_bank_cash: false }]]),
  ledgerById: new Map(LEDGERS.map(l => [l.id, l])),
  live: new Map(), imported: new Map(), handed: new Map(), numbersHeld: new Map(), docNumbersHeld: new Map(), switchFrom: null,
  splitInputOf: new Map([[L.cgst, L.inCgst], [L.sgst, L.inSgst], [L.igst, L.inIgst]]),
};
const key = name => name.toLowerCase();
const MAP = {
  types: new Map([['sales', 'sales'], ['purchase', 'purchase'], ['credit note', 'credit_note'], ['debit note', 'debit_note']]),
  ledgers: new Map(LEDGERS.map(l => [key(l.name), { action: 'match', ledger_id: l.id }])),
};
const ITEM = { 1: 'OC-101 Amoxy 500 Carton (Demo)', 2: 'Cefix 200 mg 10x10 Carton (Demo)', 3: 'Para 650 Strip Carton (Demo)', 4: 'Lotus Biscuit Tray (Demo)',
  5: 'Duplex Board 300 GSM 23x36 (Demo)', 6: 'Process Ink Cyan (Demo)', 7: 'Freight Charges (Demo)' };
const TARGETS = { [ITEM[1]]: { source: 'product', id: 101 }, [ITEM[2]]: { source: 'product', id: 102 }, [ITEM[4]]: { source: 'product', id: 104 },
  [ITEM[5]]: { source: 'material', id: 205 }, [ITEM[6]]: { source: 'material', id: 206 }, [ITEM[7]]: 'ledger_lines' };
// What the commit hands the form (Task 13 builds it from the book): each ledger as the form reads it.
const formCtx = (over = {}) => ({
  ledgerOf: k => {
    const pick = MAP.ledgers.get(k);
    const l = pick ? CTX.ledgerById.get(pick.ledger_id) : null;
    if (!l) return null;
    return { id: l.id, is_party: l.is_party, side: l.party_type === 'customer' ? 'receivable' : l.party_type === 'vendor' ? 'payable' : null,
      tax_role: ROLE[l.id] ?? null, in_duties: Boolean(ROLE[l.id]), is_round_off: l.id === L.round, tds_tcs: l.id === L.tds };
  },
  partyChoice: () => null,
  itemTarget: name => TARGETS[name] ?? null,
  unitUqc: unit => ({ NOS: 'NOS', KGS: 'KGS' })[unit] ?? null,
  stateCodeOf: gaMigStateCode,
  splitInputOf: CTX.splitInputOf,
  ...over,
});

// A staged row as gaVoucherRowOf reads it, from the sample (a deep copy, changed by `over`), and the plan gaMigCheckVoucher makes of it.
const stagedRowOf = (id, over = {}) => {
  const v = UP.vouchers.find(x => x.source_key === id);
  assert.ok(v, id);
  return { id: 1, row_no: 1, ...structuredClone(v), problems: [], facts: {}, came_as: null, status: 'ok', voucher_id: null, ...over };
};
const planOf = (id, over = {}) => {
  const row = stagedRowOf(id, typeof over === 'function' ? {} : over);
  if (typeof over === 'function') over(row);
  const checked = gaMigCheckVoucher(row, CTX, MAP);
  assert.equal(checked.status, 'ok', JSON.stringify(checked.problems));
  return { row, plan: checked.plan };
};
const fingerprintOf = row => createHash('sha256').update(JSON.stringify(row.lines)).digest('hex').slice(0, 64);
const lineView = l => [l.item ? `${l.item.source}:${l.item.id}` : null, l.ledger_id, l.hsn_sac, l.qty, l.unit, l.uqc, l.rate, l.amount_paise, l.tax_type,
  l.gst_rate, l.packages ?? null, l.erp_missing];
const addr = (name, line1, place, pin, state, gstin) => ({ address_id: null, name, line1, line2: null, place, pin, state_code: state, gstin });
const NO_DETAILS = { buyer_order_no: null, buyer_order_date: null, other_references: null, payment_terms: null, dispatch_doc_no: null, dispatched_through: null,
  transporter_id: null, transport_mode: null, vehicle_no: null, vehicle_type: null, lr_no: null, lr_date: null, distance_km: null, destination: null,
  delivery_terms: null };

test('the form kinds: sales, credit notes, purchases, and a debit note by its party\'s side', () => {
  assert.deepEqual(['sales', 'credit_note', 'purchase'].map(t => gaMigFormKindOf(t, 'receivable')), ['sales_invoice', 'credit_note', 'purchase_bill']);
  assert.deepEqual([gaMigFormKindOf('debit_note', 'payable'), gaMigFormKindOf('debit_note', 'receivable')], ['vendor_debit_note', 'debit_note']);
  assert.deepEqual(['receipt', 'payment', 'journal', 'contra', null].map(t => gaMigFormKindOf(t, 'receivable')), [null, null, null, null, null]);
  assert.equal(gaMigFormKindOf('debit_note', null), null);
});

test('INV-1 is a sales invoice', () => {
  const { row, plan } = planOf('demo-inv-0001');
  const out = gaMigFormOf(row, plan, formCtx());
  assert.equal(out.kind, 'sales_invoice', JSON.stringify(out.fallback));
  const f = out.form;
  assert.deepEqual([f.party_ledger_id, f.date, f.narration, f.reference, f.bill_ref, f.bill_date, f.due_date],
    [L.orchid, '2026-04-20', 'Cartons against PO-7001 (Demo)', 'CI/26-27/0001', 'CI/26-27/0001', null, '2026-05-20'], 'due 30 days on');
  assert.deepEqual(f.bill_to, addr('Orchid Pharma (Demo)', 'Plot 1, Demo Pharma Park (Demo)', 'Mohali', '160055', '03', '03AABCO5678F1ZH'));
  assert.deepEqual(f.ship_to, addr('Orchid Pharma Plant 2 (Demo)', 'Plot 22, Demo Focal Point (Demo)', 'Ludhiana', '141010', '03', '03AABCO5678F1ZH'),
    'bill-to and ship-to differ');
  assert.deepEqual(f.dispatch_from, addr('Demo Cartons Co (Demo)', 'Plot 7, Demo Phase 8 (Demo)', 'Mohali', '160062', '03', null));
  assert.equal(f.supplier_address ?? null, null);
  assert.deepEqual(f.details, { ...NO_DETAILS, buyer_order_no: 'PO-7001', buyer_order_date: '2026-04-05', other_references: 'DC-101',
    dispatched_through: 'City Transport (Demo)', transporter_id: '03AAECT7890J1ZY', vehicle_no: 'PB10AB1234', transport_mode: 'road', distance_km: 12,
    destination: 'Ludhiana', lr_no: 'LR-5501', lr_date: '2026-04-20', delivery_terms: 'Door delivery (Demo); Freight paid (Demo)' });
  assert.deepEqual(f.lines.map(lineView), [
    ['product:101', L.salesLocal, '48192090', '10000', 'NOS', 'NOS', '2.45', 2450000, 'taxable', 18, '10', false],
    ['product:102', L.salesLocal, '48192090', '3000', 'NOS', 'NOS', '3.10', 930000, 'taxable', 18, '3', false]], "Tally's ledger, HSN, quantity, rate, packages");
  assert.deepEqual(f.lines.map(l => [l._order_no, l._item_key]), [['PO-7001', 'product:101'], ['PO-7001', 'product:102']], 'and order numbers');
  assert.equal(f.lines[0].description, 'Batch A-1 (Demo)\n4 colour, UV (Demo)');
  assert.deepEqual([f.round_off, f.round_off_ledger_id], [false, null]);
  assert.deepEqual(out.as_in_tally, {
    identity: { source_type: 'tally', source_key: 'demo-inv-0001', source_fingerprint: fingerprintOf(row), issued_number: 'CI/26-27/0001', reference: 'CI/26-27/0001' },
    taxes: { cgst_paise: 304200, sgst_paise: 304200, igst_paise: 0 }, round_off_paise: 0 });
  assert.deepEqual(out.notes, []);
  assert.doesNotThrow(() => gaArapCleanForm(out.kind, out.form), 'the bill form reads it');
  // a block the form refuses is left out, with a note
  const odd = planOf('demo-inv-0001', r => { r.header.ship_to.pin = '012345'; });
  const left = gaMigFormOf(odd.row, odd.plan, formCtx());
  assert.equal(left.form.ship_to, null);
  assert.deepEqual(left.notes.map(n => n.kind), ['address_left_out']);
  assert.match(left.notes[0].message, /ship-to/i);
  // every item line a ledger line when the party is kept as ledger lines on Migration › Items
  const asLedger = gaMigFormOf(row, plan, formCtx({ partyChoice: () => 'ledger_lines' }));
  assert.deepEqual(asLedger.form.lines.map(l => [l.item, l.erp_missing, l.amount_paise]), [[null, false, 2450000], [null, false, 930000]]);
});

test('PUR-1 is a purchase bill: two item lines, and the freight as a ledger line at its entry\'s 18%; reference KB/889, bill date 2026-04-14', () => {
  const { row, plan } = planOf('demo-pur-0001');
  const out = gaMigFormOf(row, plan, formCtx());
  assert.equal(out.kind, 'purchase_bill', JSON.stringify(out.fallback));
  const f = out.form;
  assert.deepEqual([f.party_ledger_id, f.reference, f.bill_ref, f.bill_date, f.due_date], [L.kraft, 'KB/889', 'KB/889', '2026-04-14', '2026-05-30']);
  assert.deepEqual(f.supplier_address, addr('Kraft Boards (Demo)', 'Plot 4, Demo Estate (Demo)', 'Ludhiana', '141003', '03', '03AADCK3456H1ZR'));
  assert.deepEqual([f.bill_to ?? null, f.ship_to ?? null, f.dispatch_from ?? null], [null, null, null]);
  assert.deepEqual(f.lines.map(lineView), [
    ['material:205', L.purchLocal, '48109200', '500', 'KGS', 'KGS', '62.00', 3100000, 'taxable', 12, null, false],
    ['material:206', L.purchLocal, '32151990', '20', 'KGS', 'KGS', '410.00', 820000, 'taxable', 18, null, false],
    [null, L.freight, '996511', null, null, null, null, 120000, 'taxable', 18, null, false]]);
  assert.deepEqual(out.as_in_tally.taxes, { cgst_paise: 270600, sgst_paise: 270600, igst_paise: 0 }, 'the plan\'s tax lines, on the Input ledgers');
  assert.deepEqual([out.as_in_tally.identity.reference, out.as_in_tally.identity.issued_number], ['KB/889', null]);
  assert.deepEqual(out.notes, []);
  assert.doesNotThrow(() => gaArapCleanForm(out.kind, out.form));
  // the New Ref named otherwise than the supplier's number: the bill keeps Tally's name, the voucher the supplier's number
  const other = planOf('demo-pur-0001', r => { r.lines[0].bills[0].name = 'KB-889/A'; });
  const named = gaMigFormOf(other.row, other.plan, formCtx());
  assert.deepEqual([named.form.bill_ref, named.form.reference, named.as_in_tally.identity.reference], ['KB-889/A', 'KB/889', 'KB/889']);
  assert.deepEqual(named.notes.map(n => n.kind), ['bill_name_differs']);
});

test('PUR-2 has ledger lines only, and its freight takes the ledger master\'s 18%', () => {
  const { row, plan } = planOf('demo-pur-0002');
  const out = gaMigFormOf(row, plan, formCtx());
  assert.equal(out.kind, 'purchase_bill', JSON.stringify(out.fallback));
  assert.deepEqual(out.form.lines.map(lineView), [[null, L.freight, '996511', null, null, null, null, 200000, 'taxable', 18, null, false]]);
  assert.deepEqual([out.form.bill_ref, out.form.reference, out.form.bill_date, out.form.due_date], ['CT-55', 'CT-55', '2026-04-17', null]);
  assert.deepEqual(out.as_in_tally.taxes, { cgst_paise: 18000, sgst_paise: 18000, igst_paise: 0 });
});

test('CN-1 is a credit note with a value-only line; DN-1 a vendor debit note', () => {
  const cn = planOf('demo-cn-0001');
  const note = gaMigFormOf(cn.row, cn.plan, formCtx());
  assert.equal(note.kind, 'credit_note', JSON.stringify(note.fallback));
  assert.deepEqual(note.form.lines.map(lineView), [['product:101', L.salesLocal, '48192090', null, null, null, null, 100000, 'taxable', 18, null, false]]);
  assert.equal(note.form.lines[0].description, 'Rate difference (Demo)');
  assert.deepEqual([note.against_ref, note.form.bill_ref ?? null, note.form.due_date ?? null, note.form.reference], ['CI/26-27/0001', null, null, '1']);
  assert.deepEqual([note.as_in_tally.identity.issued_number, note.as_in_tally.identity.reference], [null, '1']);
  assert.deepEqual(note.as_in_tally.taxes, { cgst_paise: 9000, sgst_paise: 9000, igst_paise: 0 });
  assert.equal(note.form.dispatch_from ?? null, null);
  assert.doesNotThrow(() => gaArapCleanForm(note.kind, note.form));
  const dn = planOf('demo-dn-0001');
  const back = gaMigFormOf(dn.row, dn.plan, formCtx());
  assert.equal(back.kind, 'vendor_debit_note', JSON.stringify(back.fallback));
  assert.deepEqual(back.form.lines.map(lineView), [['material:206', L.purchLocal, '32151990', '2', 'KGS', 'KGS', '410.00', 82000, 'taxable', 18, null, false]]);
  assert.deepEqual([back.against_ref, back.form.party_ledger_id], ['KB/889', L.kraft]);
  assert.deepEqual(back.as_in_tally.taxes, { cgst_paise: 7380, sgst_paise: 7380, igst_paise: 0 }, 'its GST on the Input ledgers too');
  assert.ok(back.form.supplier_address);
  assert.doesNotThrow(() => gaArapCleanForm(back.kind, back.form));
});

test('item 3 with no target is a flagged ledger line keeping its text, HSN, quantity and rate; item 7 a plain ledger line', () => {
  const four = planOf('demo-inv-0004', { cancelled: false });     // the sample's cancelled invoice, as if it stood
  const flagged = gaMigFormOf(four.row, four.plan, formCtx());
  assert.deepEqual(flagged.form.lines.map(lineView), [[null, L.salesLocal, '48192090', '100', 'NOS', 'NOS', '1.80', 18000, 'taxable', 18, null, true]]);
  assert.doesNotThrow(() => gaArapCleanForm(flagged.kind, flagged.form));
  const three = planOf('demo-inv-0003');
  const out = gaMigFormOf(three.row, three.plan, formCtx());
  assert.deepEqual(out.form.lines.map(lineView), [
    ['product:104', L.salesInter, '48192090', '607', 'NOS', 'NOS', '12.00', 728400, 'taxable', 18, '4', false],
    [null, L.salesInter, '996511', '1', 'NOS', 'NOS', '500.00', 50000, 'taxable', 18, null, false]]);
});

test('INV-3\'s round-off is Tally\'s ledger and paise', () => {
  const { row, plan } = planOf('demo-inv-0003');
  const out = gaMigFormOf(row, plan, formCtx());
  assert.deepEqual([out.form.round_off, out.form.round_off_ledger_id, out.as_in_tally.round_off_paise], [true, L.round, -12]);
  assert.ok(!out.form.lines.some(l => l.ledger_id === L.round), 'the round-off is no line of the form');
  assert.deepEqual(out.as_in_tally.taxes, { cgst_paise: 0, sgst_paise: 0, igst_paise: 140112 });
});

test('each pure fallback', () => {
  const code = (id, change, ctx = formCtx()) => {
    const { row, plan } = planOf(id, change);
    const out = gaMigFormOf(row, plan, ctx);
    assert.ok(out.fallback, JSON.stringify(out.kind));
    assert.ok(out.fallback.message, 'said');
    return out.fallback.code;
  };
  assert.equal(code('demo-pur-0003'), 'BILLS_DONT_FIT', 'an Agst Ref on a purchase');
  assert.equal(code('demo-inv-0001', r => { r.party_name = 'Cash (Demo)'; r.lines[0] = { ...r.lines[0], ledger_name: 'Cash (Demo)', bills: [] }; }), 'CASH_PARTY');
  assert.equal(code('demo-pur-0002', r => { r.reference = ''; r.lines[0].bills = []; }), 'NO_SUPPLIER_BILL_NO');
  assert.equal(code('demo-pur-0002', r => {
    r.lines[0].credit_paise = 234000;
    r.lines[0].bills[0].amount_paise = 234000;
    r.lines.push({ ledger_name: 'TDS Payable (Demo)', debit_paise: 0, credit_paise: 2000, bills: [] });
  }), 'TDS_TCS_LINE');
  assert.equal(code('demo-inv-0001', r => { r.inventory[1].amount_line = null; }), 'ITEM_NO_LEDGER');
  assert.equal(code('demo-inv-0001', r => { r.lines[2].ledger_name = 'Input CGST'; }), 'SPLIT_HEAD_MANY', 'one head on two ledgers');
  assert.equal(code('demo-inv-0001', r => {
    r.lines[0].debit_paise = 3987400;
    r.lines[0].bills[0].amount_paise = 3987400;
    r.lines.push({ ledger_name: 'Discount Allowed (Demo)', debit_paise: 1000, credit_paise: 0, bills: [] });
  }), 'FORM_REFUSED', 'a line on the party\'s side has no place on the form');
  assert.equal(code('demo-inv-0001', r => {
    r.lines[0].bills = [{ ...r.lines[0].bills[0], amount_paise: 3000000 }, { ...r.lines[0].bills[0], name: 'CI/26-27/0001-B', amount_paise: 988400 }];
  }), 'BILLS_DONT_FIT', 'two New Refs');
});

test('accounts compare per ledger and per bill: a moved paisa, a renamed New Ref and a missing Agst Ref are one difference each', () => {
  const lines = [
    { ledger_id: L.orchid, debit_paise: 11800, credit_paise: 0, bill_ref: 'S/1' }, { ledger_id: L.salesLocal, debit_paise: 0, credit_paise: 10000, bill_ref: null },
    { ledger_id: L.cgst, debit_paise: 0, credit_paise: 900, bill_ref: null }, { ledger_id: L.sgst, debit_paise: 0, credit_paise: 900, bill_ref: null },
  ];
  const a = gaMigAccountsOf({ lines, allocation: [{ ref: 'ADV-1', amount_paise: 500 }] });
  assert.deepEqual(a.byLedger[L.orchid], { debit_paise: 11800, credit_paise: 0 });
  assert.deepEqual([a.newRefs, a.agstRefs], [{ 'S/1': 11800 }, { 'ADV-1': 500 }]);
  assert.deepEqual(gaMigSameAccounts(a, gaMigAccountsOf({ lines: [...lines].reverse(), allocation: [{ ref: 'ADV-1', amount_paise: 500 }] })),
    { same: true, differences: [] }, 'the order of the lines is no difference');
  const with_ = (change, allocation = [{ ref: 'ADV-1', amount_paise: 500 }]) => gaMigSameAccounts(a, gaMigAccountsOf({ lines: change(structuredClone(lines)), allocation }));
  const moved = with_(ls => [{ ...ls[0], debit_paise: 11799 }, { ledger_id: L.orchid, debit_paise: 1, credit_paise: 0, bill_ref: null }, ...ls.slice(1)]);
  assert.deepEqual([moved.same, moved.differences.map(d => d.kind)], [false, ['new_refs']], 'a paisa moved off the bill, onto account');
  const renamed = with_(ls => [{ ...ls[0], bill_ref: 'S/01' }, ...ls.slice(1)]);
  assert.deepEqual(renamed.differences.map(d => d.kind), ['new_refs']);
  const missing = with_(ls => ls, []);
  assert.deepEqual(missing.differences.map(d => d.kind), ['agst_refs']);
  const across = with_(ls => [ls[0], { ...ls[1], credit_paise: 9999 }, { ...ls[2], credit_paise: 901 }, ls[3]]);
  assert.deepEqual(across.differences.map(d => [d.kind, d.ledger_id]), [['ledger', L.cgst], ['ledger', L.salesLocal]], 'a paisa moved between ledgers is one on each');
  assert.ok(across.differences.every(d => d.message));
});
