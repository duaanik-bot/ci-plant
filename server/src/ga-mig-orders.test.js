// General Accounting — Tally's Sales Orders through the import (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 10;
// design §8.7, rulings R6, R7, R14, R15, R20, R26): the orders upload, its grouping into one order per party and order number, the
// fingerprint, the pre-closures, and the order check. PURE; the samples are the invented docs/ga-samples files.
//
//   cd server && node --test src/ga-mig-orders.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gaMigCheckOrder, gaMigOrderGroups } from './ga-mig-orders.js';
import { gaMigCleanUpload } from './ga-migration.js';
import { gaReadTallyXml, gaTallyUploadBody } from '../../client/src/lib/general-accounting/tally-xml.js';

const DAYBOOK = fs.readFileSync(new URL('../../docs/ga-samples/demo-tally-items-daybook.xml', import.meta.url), 'utf8');
const groupsOf = xml => gaMigOrderGroups(gaMigCleanUpload(gaTallyUploadBody({ bookId: 1, read: gaReadTallyXml(xml), purpose: 'orders' })).vouchers);
// The sample with one entry's text changed inside that entry only.
const changeIn = (xml, guid, from, to) => {
  const start = xml.indexOf(`REMOTEID="${guid}"`);
  const end = xml.indexOf('</VOUCHER>', start);
  assert.ok(start > 0 && end > start && xml.slice(start, end).includes(from), `${guid} holds ${from}`);
  return xml.slice(0, start) + xml.slice(start, end).replaceAll(from, to) + xml.slice(end);
};

test('SO-1 and SO-2 are one order PO-7001 with three lines, dated 2026-04-05 and due 2026-05-05; SO-3 is LF-22', () => {
  const body = gaTallyUploadBody({ bookId: 1, read: gaReadTallyXml(DAYBOOK), purpose: 'orders', fileName: 'd.xml' });
  assert.deepEqual([body.purpose, body.file_name, body.vouchers.map(v => v.source_key)], ['orders', 'd.xml', ['demo-so-0001', 'demo-so-0002', 'demo-so-0003']],
    'only the Sales Orders go (R26)');
  assert.ok(body.vouchers.every(v => v.inventory.length && v.header), 'each with its item lines and header');
  const groups = groupsOf(DAYBOOK);
  assert.deepEqual(groups.map(g => [g.source_key, g.party_name, g.order_no, g.order_date, g.due_date, g.lines.length]), [
    ['orchid pharma (demo)|po-7001', 'Orchid Pharma (Demo)', 'PO-7001', '2026-04-05', '2026-05-05', 3],
    ['lotus foods (demo)|lf-22', 'Lotus Foods (Demo)', 'LF-22', '2026-04-12', null, 1]]);
  const [po, lf] = groups;
  assert.deepEqual(po.entries, [{ guid: 'demo-so-0001', number: 'SO/26-27/1', date: '2026-04-05' }, { guid: 'demo-so-0002', number: '', date: '2026-04-10' }]);
  assert.deepEqual([po.our_ref, po.narration], ['PO-7001', 'Order PO-7001 (Demo)\nOrder PO-7001, a later line (Demo)']);
  assert.deepEqual(po.lines.map(l => [l.item_name, l.descriptions, l.qty_e3, l.unit, l.rate, l.amount_paise, l.hsn, l.due_date, l.entry_guid]), [
    ['OC-101 Amoxy 500 Carton (Demo)', ['Amoxy 500 carton (Demo)'], 10000000, 'NOS', '2.45', 2450000, '48192090', '2026-05-05', 'demo-so-0001'],
    ['Cefix 200 mg 10x10 Carton (Demo)', [], 5000000, 'NOS', '3.10', 1550000, '48192090', '2026-05-05', 'demo-so-0001'],
    ['Para 650 Strip Carton (Demo)', [], 2000000, 'NOS', '1.80', 360000, '48192090', '2026-05-10', 'demo-so-0002']],
    'in entry date then line order; SO-2\'s "30 Days" counted from its own date');
  assert.deepEqual([lf.our_ref, lf.entries.map(e => e.guid), lf.lines[0].due_date], ['LF-22', ['demo-so-0003'], null]);
  assert.match(po.fingerprint, /^[0-9a-f]{64}$/);
  // a voucher type whose parent is a Sales Order counts too; another type, a cancelled or an optional entry is no order
  const read = gaReadTallyXml(DAYBOOK);
  const so1 = read.vouchers.find(v => v.source_key === 'demo-so-0001');
  const more = { ...read, voucher_types: [...read.voucher_types, { name: 'Export Orders (Demo)', parent: 'Sales Order' }],
    vouchers: [{ ...so1, source_key: 'demo-so-0091', tally_type: 'Export Orders (Demo)' }, { ...so1, source_key: 'demo-so-0092', tally_type: 'Delivery Note' },
      { ...so1, source_key: 'demo-so-0093', cancelled: true }, { ...so1, source_key: 'demo-so-0094', optional: true }] };
  const sent = gaTallyUploadBody({ bookId: 1, read: more, purpose: 'orders' });
  assert.deepEqual(sent.vouchers.map(v => v.source_key), ['demo-so-0091', 'demo-so-0093', 'demo-so-0094']);
  assert.deepEqual(gaMigOrderGroups(gaMigCleanUpload(sent).vouchers).map(g => g.entries.map(e => e.guid)), [['demo-so-0091']]);
});

test('the fingerprint changes when a quantity changes', () => {
  const [po, lf] = groupsOf(DAYBOOK);
  const [more] = groupsOf(changeIn(DAYBOOK, 'demo-so-0001', ' 10000 NOS', ' 12000 NOS'));
  assert.notEqual(more.fingerprint, po.fingerprint);
  assert.equal(groupsOf(changeIn(DAYBOOK, 'demo-so-0001', ' 10000 NOS', ' 12000 NOS'))[1].fingerprint, lf.fingerprint, 'the other order is the same');
  assert.notEqual(groupsOf(changeIn(DAYBOOK, 'demo-so-0002', '20260601', '20260602'))[0].fingerprint, po.fingerprint, 'a pre-closure is part of it');
  assert.equal(groupsOf(changeIn(DAYBOOK, 'demo-so-0001', 'Order PO-7001 (Demo)', 'Order PO-7001, as agreed (Demo)'))[0].fingerprint, po.fingerprint,
    'a narration is not');
  assert.equal(groupsOf(DAYBOOK)[0].fingerprint, po.fingerprint, 'the same file, the same fingerprint');
});

test('SO-2\'s line keeps its pre-closure', () => {
  const [po] = groupsOf(DAYBOOK);
  assert.deepEqual(po.lines.map(l => l.preclosure), [null, null, { qty_e3: 500000, date: '2026-06-01', reason: 'Customer cut the order' }]);
});

test('an undecided item\'s line is left out with ORDER_LINE_NO_ITEM; with no line left, ORDER_NO_LINES', () => {
  const [po, lf] = groupsOf(DAYBOOK);
  const LEDGERS = { 'Orchid Pharma (Demo)': { id: 7, name: 'Orchid Pharma (Demo)' }, 'Lotus Foods (Demo)': { id: 8, name: 'Lotus Foods (Demo)' },
    'Kraft Boards (Demo)': { id: 9, name: 'Kraft Boards (Demo)' } };
  const ctx = (over = {}) => ({
    ledgerOf: name => LEDGERS[name] ?? null,
    sideOf: id => (id === 9 ? 'payable' : 'receivable'),
    itemTarget: name => (name.startsWith('OC-101') ? { source: 'product', id: 101 } : name.startsWith('Cefix') ? 'ledger_lines' : null),
    bySource: () => null,
    held: () => null,
    skips: {},
    ...over,
  });
  const codes = out => out.problems.map(p => `${p.level}:${p.code}`);
  const a = gaMigCheckOrder({ id: 1, ...po }, ctx());
  assert.equal(a.status, 'ok');
  assert.deepEqual(codes(a), ['warning:ORDER_LINE_NO_ITEM', 'warning:ORDER_LINE_NO_ITEM'], 'a service and an undecided item are left out; the order is made');
  assert.match(a.problems[0].message, /Line 2 \(Cefix 200 mg 10x10 Carton \(Demo\)\)/);
  assert.match(a.problems[1].message, /Line 3 \(Para 650 Strip Carton \(Demo\)\).*Migration › Items/);
  const b = gaMigCheckOrder({ id: 2, ...lf }, ctx());
  assert.equal(b.status, 'error');
  assert.deepEqual(codes(b), ['warning:ORDER_LINE_NO_ITEM', 'error:ORDER_NO_LINES']);
  assert.equal(gaMigCheckOrder({ id: 2, ...lf }, ctx({ itemTarget: () => ({ source: 'product', id: 104 }) })).status, 'ok', 'once its item is decided');
  // the party: not in the books, or not a customer's ledger
  const unmapped = gaMigCheckOrder({ id: 1, ...po, party_name: 'Nobody (Demo)' }, ctx());
  assert.deepEqual([unmapped.status, codes(unmapped)], ['error', ['error:PARTY_UNMAPPED']]);
  const vendor = gaMigCheckOrder({ id: 1, ...po, party_name: 'Kraft Boards (Demo)' }, ctx());
  assert.deepEqual([vendor.status, codes(vendor)], ['error', ['error:PARTY_UNMAPPED']]);
  assert.match(vendor.problems[0].message, /isn't a customer's ledger/);
  // found again (R15), held by an own order (R14), left out by the person, too many lines
  const same = gaMigCheckOrder({ id: 1, ...po }, ctx({ bySource: k => (k === po.source_key ? { id: 31, order_no: 'PO-7001', fingerprint: po.fingerprint } : null) }));
  assert.deepEqual([same.status, codes(same), same.order_id], ['duplicate', ['info:DUP_IMPORTED'], 31]);
  const changed = gaMigCheckOrder({ id: 1, ...po }, ctx({ bySource: () => ({ id: 31, order_no: 'PO-7001', fingerprint: 'f'.repeat(64) }) }));
  assert.deepEqual([changed.status, codes(changed), changed.order_id], ['duplicate', ['warning:ORDER_CHANGED'], 31]);
  assert.match(changed.problems[0].message, /changed in Tally since it was imported/);
  const held = gaMigCheckOrder({ id: 1, ...po }, ctx({ held: (ledgerId, no) => (ledgerId === 7 && no === 'PO-7001' ? { id: 44, order_no: 'PO-7001', order_date: '2026-04-20' } : null) }));
  assert.deepEqual([held.status, codes(held), held.order_id ?? null], ['duplicate', ['warning:ORDER_HELD'], null]);
  assert.equal(held.problems[0].order_id, 44, 'the own order is named, not taken');
  assert.deepEqual(gaMigCheckOrder({ id: 1, ...po }, ctx({ skips: { 1: 'skip' } })).status, 'skipped');
  const many = { id: 3, ...po, lines: Array.from({ length: 201 }, () => po.lines[0]) };
  assert.deepEqual(codes(gaMigCheckOrder(many, ctx())), ['error:ORDER_TOO_MANY_LINES']);
});
