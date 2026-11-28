// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 2): what the browser's reader (lib tally-xml.js) keeps of a stock item, a
// stock group, a unit, an inventory entry, an invoice's header and a ledger's GST settings, on the invented samples of docs/ga-samples.
//
//   cd server && node --test src/ga-tally-items-reader.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  GA_TALLY_LIMITS, gaReadTallyXml, gaTallyDueText, gaTallyQty, gaTallyRate, gaTallyXmlReader,
} from '../../client/src/lib/general-accounting/tally-xml.js';

const SAMPLES = new URL('../../docs/ga-samples/', import.meta.url);
const read = file => fs.readFileSync(new URL(file, SAMPLES), 'utf8');
const DAYBOOK = read('demo-tally-items-daybook.xml');
const MASTERS = read('demo-tally-items-masters.xml');
const day = gaReadTallyXml(DAYBOOK);
const voucher = number => day.vouchers.find(v => v.number === number && v.tally_type !== 'Sales Order' && v.tally_type !== 'Purchase')
  ?? assert.fail(`no voucher ${number}`);
const byGuid = guid => day.vouchers.find(v => v.source_key === guid) ?? assert.fail(`no voucher ${guid}`);

test('the items sample reads 8 stock items, 4 groups and 3 units', () => {
  assert.equal(day.stock_items.length, 8);
  assert.equal(day.stock_groups.length, 4);
  assert.equal(day.units.length, 3);
  assert.deepEqual(day.counted, {}, 'stock items, groups and units are kept now, not counted');
  const one = day.stock_items[0];
  assert.deepEqual([one.row_no, one.guid, one.name, one.aliases, one.parent, one.category, one.base_unit, one.description],
    [1, 'demo-item-0001', 'OC-101 Amoxy 500 Carton (Demo)', ['Amoxy 500 Ctn'], 'Finished Goods (Demo)', 'Orchid Pharma (Demo)', 'NOS',
      'Amoxy 500 carton, 4 colour (Demo)']);
  assert.deepEqual([one.hsn, one.gst_rate], [null, null], 'it takes its group\'s HSN and rate: none of its own');
  const freight = day.stock_items.find(i => i.guid === 'demo-item-0007');
  assert.deepEqual([freight.hsn, freight.gst_rate, freight.taxability], ['996511', 18, 'Taxable'], 'an item with its own HSN and rate');
  assert.equal(day.stock_items.find(i => i.guid === 'demo-item-0005').base_unit, 'KGS');
  const boards = day.stock_groups.find(g => g.name === 'Boards (Demo)');
  assert.deepEqual([boards.guid, boards.parent, boards.base_unit, boards.hsn, boards.gst_rate, boards.taxability],
    ['demo-group-boards', '', 'KGS', '48109200', 12, 'Taxable'], 'the latest of its dated HSN and GST settings');
  assert.equal(day.stock_groups.find(g => g.name === 'Services (Demo)').hsn, null);
  const unit = name => day.units.find(u => u.name === name);
  assert.deepEqual([unit('NOS').uqc, unit('NOS').decimals, unit('KGS').uqc, unit('KGS').decimals], ['NOS', 0, 'KGS', 2]);
  assert.equal(unit('SHT').uqc, null);
  assert.match(unit('SHT').notes.join(' '), /SHT/);
  assert.deepEqual(day.stock_items.map(i => i.problems).flat(), []);
});

test('quantities, rates and due dates as Tally writes them', () => {
  for (const [raw, want] of [
    [' 5000 NOS', { qty_e3: 5000000, unit: 'NOS', alternate: null }],
    ['5,000.000 Nos', { qty_e3: 5000000, unit: 'Nos', alternate: null }],
    ['500.00 KGS =  1000.00 SHT', { qty_e3: 500000, unit: 'KGS', alternate: { qty_e3: 1000000, unit: 'SHT' } }],
    [' 2.50 KGS', { qty_e3: 2500, unit: 'KGS', alternate: null }],
    ['1.2345 NOS', null],
    ['', null],
    ['lots', null],
  ]) assert.deepEqual(gaTallyQty(raw), want, `qty ${JSON.stringify(raw)}`);
  for (const [raw, want] of [
    ['2.45/NOS', { rate: '2.45', per: 'NOS', rounded: false }],
    ['2.45678/NOS', { rate: '2.4568', per: 'NOS', rounded: true }],
    ['1,250.50/KGS', { rate: '1250.50', per: 'KGS', rounded: false }],
    ['62.00', { rate: '62.00', per: null, rounded: false }],
    ['', null],
    ['n/a', null],
  ]) assert.deepEqual(gaTallyRate(raw), want, `rate ${JSON.stringify(raw)}`);
  for (const [raw, from, want] of [
    ['30 Days', '2026-04-20', '2026-05-20'],
    ['5-Dec-26', '2026-04-20', '2026-12-05'],
    ['15-Jan-2027', null, '2027-01-15'],
    ['20270115', null, '2027-01-15'],
    ['30 Days', null, null],
    ['soon', '2026-04-20', null],
    ['Not Applicable', '2026-04-20', null],
  ]) assert.equal(gaTallyDueText(raw, from), want, `due ${raw} from ${from}`);
});

test('INV-1\'s item lines keep the item, text, HSN, rates, quantity, packages and PO-7001', () => {
  const inv = voucher('CI/26-27/0001');
  assert.equal(inv.inventory.length, 2);
  const [a, b] = inv.inventory;
  assert.deepEqual([a.item_name, a.descriptions, a.hsn, a.taxability, a.gst, a.qty_e3, a.unit, a.actual_qty_e3, a.alternate, a.rate, a.rate_per, a.packages],
    ['OC-101 Amoxy 500 Carton (Demo)', ['Batch A-1 (Demo)', '4 colour, UV (Demo)'], '48192090', 'Taxable', { igst: 18, cgst: 9, sgst: 9, cess: null },
      10000000, 'NOS', 10000000, null, '2.45', 'NOS', '10']);
  assert.deepEqual(a.order, { no: 'PO-7001', due_date: '2026-05-05', preclosure_qty_e3: null, preclosure_date: null, closure_reason: null });
  assert.deepEqual([b.item_name, b.qty_e3, b.rate, b.packages, b.order.no], ['Cefix 200 mg 10x10 Carton (Demo)', 3000000, '3.10', '3', 'PO-7001']);
  inv.inventory.forEach((e, i) => {
    const line = inv.lines[e.amount_line];
    assert.ok(line, `entry ${i} points at a line`);
    assert.equal(line.inv, i, 'and that line points back');
    assert.equal(line.ledger_name, 'Sales Local (Demo)');
    assert.equal(e.ledger_name, 'Sales Local (Demo)');
    assert.deepEqual(e.more_orders, []);
    assert.deepEqual(e.problems, []);
  });
  assert.deepEqual([inv.lines[inv.inventory[0].amount_line].credit_paise, inv.lines[inv.inventory[1].amount_line].credit_paise], [2450000, 930000]);
  assert.equal(inv.lines.filter(l => l.inv != null).length, 2, 'only the two allocation lines are an inventory entry\'s');
});

test('INV-1\'s header: bill-to and ship-to differ, dispatch-from, vehicle, transporter, IRN with ack and QR, one e-way bill by road at 12 km', () => {
  const h = voucher('CI/26-27/0001').header;
  assert.deepEqual(h.bill_to, { name: 'Orchid Pharma (Demo)', lines: ['Plot 1, Demo Pharma Park (Demo)', 'Mohali'], place: 'Mohali', state: 'Punjab', pin: '160055',
    gstin: '03AABCO5678F1ZH' });
  assert.deepEqual(h.ship_to, { name: 'Orchid Pharma Plant 2 (Demo)', lines: ['Plot 22, Demo Focal Point (Demo)', 'Ludhiana'], place: 'Ludhiana', state: 'Punjab',
    pin: '141010', gstin: '03AABCO5678F1ZH' });
  assert.deepEqual(h.dispatch_from, { name: 'Demo Cartons Co (Demo)', lines: ['Plot 7, Demo Phase 8 (Demo)'], place: 'Mohali', state: 'Punjab', pin: '160062', gstin: null });
  assert.deepEqual([h.shipped_by, h.vehicle_no, h.destination, h.buyer_order_no, h.buyer_order_date, h.lr_no, h.lr_date, h.delivery_terms, h.payment_due],
    ['City Transport (Demo)', 'PB10AB1234', 'Ludhiana', 'PO-7001', '2026-04-05', 'LR-5501', '2026-04-20', 'Door delivery (Demo); Freight paid (Demo)', '30 Days']);
  assert.deepEqual(h.irn, { irn: '41fae053579ce0de08c7049ab06b0887f51279f8046589106be1eb21a72681ce', ack_no: '112610000000001', ack_date: '2026-04-20',
    signed_qr: 'eyDemo.SignedQrOfInv1.Demo', cancelled: false, cancel_date: null, cancel_reason: null, cancel_code: null });
  assert.deepEqual(h.ewb, [{ number: '123456789012', date: '2026-04-20', valid_upto: '2026-04-21', cancelled: false, mode: 'road', vehicle_no: 'PB10AB1234',
    vehicle_type: 'R - Regular', transporter_id: '03AAECT7890J1ZY', distance_km: 12, from_place: 'Mohali', from_pin: '160062', to_place: 'Ludhiana', to_pin: '141010' }]);
  assert.equal(byGuid('demo-rc-0001').header, null, 'a receipt has no header to keep');
  assert.equal(voucher('CI/26-27/0002').header.ewb.length, 0, 'an invoice with an IRN and no e-way bill');
});

test('PUR-2\'s empty inventory entry is dropped; INV-2\'s "Not Applicable" line has no order', () => {
  const pur2 = byGuid('demo-pur-0002');
  assert.deepEqual(pur2.inventory, [], 'an accounting invoice\'s empty entry is no item line');
  assert.deepEqual(pur2.problems, []);
  const inv2 = voucher('CI/26-27/0002');
  assert.deepEqual(inv2.inventory.map(e => e.order?.no ?? null), ['PO-6001', null]);
  assert.equal(inv2.inventory[0].order.due_date, '2026-04-01');
});

test('PUR-1\'s freight carries its GST from the entry; the masters\' freight ledger carries its GST settings', () => {
  const pur1 = byGuid('demo-pur-0001');
  const freight = pur1.lines.find(l => l.ledger_name === 'Freight Inward (Demo)');
  assert.deepEqual(freight.gst, { igst: 18, cgst: 9, sgst: 9, cess: null, taxability: 'Taxable', hsn_sac: '996511', from: 'entry' });
  assert.ok(pur1.lines.filter(l => l !== freight).every(l => l.gst == null), 'the party, tax and item lines carry no GST of their own');
  assert.deepEqual(pur1.inventory.map(e => [e.item_name, e.qty_e3, e.unit, e.alternate, e.rate, e.rate_per, e.gst.igst]),
    [['Duplex Board 300 GSM 23x36 (Demo)', 500000, 'KGS', { qty_e3: 1000000, unit: 'SHT' }, '62.00', 'KGS', 12],
      ['Process Ink Cyan (Demo)', 20000, 'KGS', null, '410.00', 'KGS', 18]]);
  const pur2Freight = byGuid('demo-pur-0002').lines.find(l => l.ledger_name === 'Freight Inward (Demo)');
  assert.equal(pur2Freight.gst ?? null, null, 'PUR-2\'s freight has none on the entry');
  const masters = gaReadTallyXml(MASTERS);
  const ledger = masters.ledgers.find(l => l.name === 'Freight Inward (Demo)');
  assert.deepEqual(ledger.gst, { applicable: true, rate: 18, taxability: 'Taxable', hsn_sac: '996511', type_of_supply: 'Services' });
  assert.equal(masters.ledgers.find(l => l.name === 'Orchid Pharma (Demo)').gst, null, 'a party ledger has no GST settings of its own');
  assert.deepEqual(day.ledgers.find(l => l.name === 'Freight Inward (Demo)').gst, ledger.gst, 'the Day Book carries the same, as a dependent master');
});

test('SO-2\'s line carries its pre-closure: 500 NOS on 2026-06-01 with its reason', () => {
  const so2 = byGuid('demo-so-0002');
  assert.equal(so2.number, '', 'an order entry Tally left unnumbered');
  assert.deepEqual(so2.inventory[0].order, { no: 'PO-7001', due_date: '2026-05-10', preclosure_qty_e3: 500000, preclosure_date: '2026-06-01',
    closure_reason: 'Customer cut the order' }, 'its due "30 Days" counted from the entry\'s date');
  const cn = byGuid('demo-cn-0001');
  assert.equal(cn.tally_type, 'Credit Note');
  assert.deepEqual([cn.inventory[0].qty_e3, cn.inventory[0].rate, cn.inventory[0].descriptions], [null, null, ['Rate difference (Demo)']], 'a value-only line');
});

test('the two existing samples read as before: their counts unchanged and their stock arrays empty', () => {
  for (const [file, kind, vouchers, ledgers] of [['demo-tally-masters.xml', 'masters', 0, 13], ['demo-tally-daybook.xml', 'vouchers', 6, 0]]) {
    const r = gaReadTallyXml(read(file));
    assert.deepEqual([r.kind, r.vouchers.length, r.ledgers.length, r.stock_items, r.stock_groups, r.units, r.counted], [kind, vouchers, ledgers, [], [], [], {}], file);
    for (const v of r.vouchers) {
      assert.deepEqual(v.inventory, [], `${file} ${v.number}: no item lines`);
      assert.equal(v.header, null, `${file} ${v.number}: no header`);
    }
  }
});

test('the new Day Book sample read in pieces of 1 to 1,000 characters gives the same result', () => {
  const whole = gaReadTallyXml(DAYBOOK);
  for (const size of [1, 3, 7, 64, 1000]) {
    const reader = gaTallyXmlReader();
    for (let i = 0; i < DAYBOOK.length; i += size) reader.feed(DAYBOOK.slice(i, i + size));
    const pieces = reader.end();
    for (const k of ['vouchers', 'stock_items', 'stock_groups', 'units', 'ledgers']) assert.deepEqual(pieces[k], whole[k], `${k} in pieces of ${size}`);
  }
});

test('the limits: an import\'s stock lists and a voucher\'s inventory are capped, and said', () => {
  assert.deepEqual([GA_TALLY_LIMITS.stock_items, GA_TALLY_LIMITS.stock_groups, GA_TALLY_LIMITS.units, GA_TALLY_LIMITS.inventory], [20000, 5000, 2000, 500]);
  const many = `<VOUCHER VCHTYPE="Sales"><DATE>20260420</DATE><GUID>g-many</GUID>${'<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>X (Demo)</STOCKITEMNAME><AMOUNT>1.00</AMOUNT></ALLINVENTORYENTRIES.LIST>'.repeat(3)}</VOUCHER>`;
  const r = gaReadTallyXml(many, { limits: { ...GA_TALLY_LIMITS, inventory: 2 } });
  assert.match(r.vouchers[0].problems.join(' '), /3 item lines, more than an import reads \(2\)/);
});
