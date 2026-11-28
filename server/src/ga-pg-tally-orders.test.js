// General Accounting — Tally's Sales Orders through the import (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 10;
// design §8.7, rulings R6, R7, R14, R15, R20): an orders import staged, checked and committed on a real database, with the masters and
// items of the invented samples (docs/ga-samples) committed first and the copy's unchecked choices on (R1).
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-tally-orders.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTallyBoot, gaTallySample } from './ga-pg-tally-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const DAYBOOK = 'demo-tally-items-daybook.xml';
const MASTERS = 'demo-tally-items-masters.xml';

const withUnchecked = async fn => {
  const saved = process.env.GA_MIG_UNCHECKED;
  process.env.GA_MIG_UNCHECKED = 'use';      // the harness serves the app in this process, so the server reads it at call time (R1)
  try { return await fn(); } finally { if (saved === undefined) delete process.env.GA_MIG_UNCHECKED; else process.env.GA_MIG_UNCHECKED = saved; }
};
// The sample with one entry's text changed inside that entry only.
const changeIn = (xml, guid, from, to) => {
  const start = xml.indexOf(`REMOTEID="${guid}"`);
  const end = xml.indexOf('</VOUCHER>', start);
  assert.ok(start > 0 && end > start && xml.slice(start, end).includes(from), `${guid} holds ${from}`);
  return xml.slice(0, start) + xml.slice(start, end).replaceAll(from, to) + xml.slice(end);
};

let T, h, CI, first;
before(async () => {
  if (!ON) return;
  T = await gaTallyBoot('tally-orders');
  ({ h, CI } = T);
  // The copy's way (R1): the masters and the items committed with the unchecked choices written. Item 3 is doubtful, so it is an add with
  // no ERP item yet: a person checks it as Orchid's Para 650 box on Migration › Items, as the copy's walkthrough would.
  await withUnchecked(async () => {
    await T.commitAll(await T.upload('masters', MASTERS));
    await T.commitAll(await T.upload('items', DAYBOOK));
  });
  await T.ok('PUT', '/general-accounting/migration/items/choice', { book_id: CI, source_key: 'demo-item-0003', decision: 'match', item_source: 'product',
    item_id: T.TALLY.erp.oc104 });
});
after(async () => { await T?.h.close(); });

const run = fn => withUnchecked(fn);
const tallyOrders = () => h.db.q(`SELECT id, party_ledger_id, order_no, order_date, our_ref, due_date, narration, status, source_type, source_key, source_entries,
  source_fingerprint FROM ga_sales_orders WHERE book_id = $1 AND source_type = 'tally' ORDER BY id`, [CI]);
const ledgerOf = async name => (await h.db.one('SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = $2', [CI, name])).id;
const rowsOf = id => h.db.q('SELECT source_key, status, problems, order_id FROM ga_import_orders WHERE import_id = $1 ORDER BY row_no', [id]);
const codes = r => r.problems.map(p => p.code);
const orderCount = async () => (await h.db.one('SELECT COUNT(*)::int AS n FROM ga_sales_orders WHERE book_id = $1', [CI])).n;

test('PO-7001 comes in with three lines; line 3 is closed 500 with "Closed in Tally on 2026-06-01: Customer cut the order"; pending is 10,000, 5,000 and 1,500', gate, () => run(async () => {
  first = await T.upload('orders', DAYBOOK);
  const view = await T.viewOf(first);
  assert.equal(view.import.purpose, 'orders');
  assert.deepEqual(view.rows.map(r => [r.order_no, r.party_name, r.status, r.lines]), [['PO-7001', 'Orchid Pharma (Demo)', 'ok', 3], ['LF-22', 'Lotus Foods (Demo)', 'error', 1]]);
  const staged = await rowsOf(first);
  assert.deepEqual(codes(staged[1]), ['ORDER_LINE_NO_ITEM', 'ORDER_NO_LINES'], 'Lotus Biscuit Tray is still to be added to the ERP');
  assert.deepEqual(await T.commitAll(first), { committed: 1, failed: 0 });
  const [po] = await tallyOrders();
  assert.deepEqual([po.party_ledger_id, po.order_no, po.order_date, po.due_date, po.our_ref, po.status, po.source_key],
    [await ledgerOf('Orchid Pharma (Demo)'), 'PO-7001', '2026-04-05', '2026-05-05', 'PO-7001', 'open', 'orchid pharma (demo)|po-7001']);
  assert.equal(po.narration, 'Order PO-7001 (Demo)\nOrder PO-7001, a later line (Demo)');
  assert.deepEqual(po.source_entries.map(e => e.guid), ['demo-so-0001', 'demo-so-0002']);
  assert.match(po.source_fingerprint, /^[0-9a-f]{64}$/);
  const order = await T.ok('GET', `/general-accounting/sales-orders/${po.id}`);
  const E = T.TALLY.erp;
  assert.deepEqual(order.lines.map(l => [l.line_no, l.item_source, l.item_id, Number(l.qty), Number(l.rate), l.due_date, l.pending_e3]), [
    [1, 'product', E.oc101, 10000, 2.45, '2026-05-05', 10000000], [2, 'product', E.oc102, 5000, 3.1, '2026-05-05', 5000000],
    [3, 'product', E.oc104, 2000, 1.8, '2026-05-10', 1500000]]);
  assert.equal(order.lines[0].description, 'Amoxy 500 carton (Demo)', "Tally's line text");
  assert.equal(order.lines[0].hsn_sac, '48192090');
  const third = order.lines[2];
  assert.deepEqual([Number(third.closed_qty), third.closed_reason, third.closed_by], [500, 'Closed in Tally on 2026-06-01: Customer cut the order', 'Test MD']);
  assert.equal((await h.db.one(`SELECT to_char(closed_at, 'YYYY-MM-DD') AS d FROM ga_sales_order_lines WHERE id = $1`, [third.id])).d, '2026-06-01');
  assert.equal(order.shown_status, 'open');
  const audits = await h.db.q(`SELECT action, source, after FROM ga_audit_log WHERE entity = 'sales_order' AND entity_id = $1 ORDER BY id`, [po.id]);
  assert.deepEqual(audits.map(a => [a.action, a.source]), [['create', 'import'], ['close', 'import']]);
  assert.deepEqual(audits[1].after, { line_id: third.id, from: 'tally' });
  const row = (await rowsOf(first))[0];
  assert.deepEqual([row.status, row.order_id], ['imported', po.id]);
}));

test('LF-22 comes in under Lotus once Lotus\'s addition is taken back', gate, () => run(async () => {
  // The ERP-side loader's work, done by SQL here (test setup only), and its results taken back.
  const lotus = (await h.db.one(`INSERT INTO customers (name, state, gstin, segment) VALUES ('Lotus Foods (Demo)', 'Delhi', $1, 'fmcg') RETURNING id`,
    [T.TALLY.gstin.lotus])).id;
  const tray = (await h.db.one(`INSERT INTO products (customer_id, name, code, board_material_id, product_type, is_draft, spec_incomplete, draft_source)
    VALUES ($1, 'Lotus Biscuit Tray (Demo)', 'LF-001', $2, 'carton', 1, 1, 'tally:demo-item-0004') RETURNING id`, [lotus, T.TALLY.erp.placeholder])).id;
  assert.deepEqual(await T.ok('POST', '/general-accounting/migration/additions/results', { book_id: CI,
    results: [{ key: 'party:lotus foods (demo)', erp_id: lotus }, { key: 'item:demo-item-0004', erp_id: tray }] }), { taken: 2, unknown: [] });
  await T.ok('POST', `/general-accounting/migration/imports/${first}/check`, {});
  assert.deepEqual((await rowsOf(first)).map(r => [r.source_key, r.status]), [['orchid pharma (demo)|po-7001', 'imported'], ['lotus foods (demo)|lf-22', 'ok']]);
  assert.deepEqual(await T.commitAll(first), { committed: 1, failed: 0 });
  const lf = (await tallyOrders()).find(o => o.order_no === 'LF-22');
  assert.deepEqual([lf.party_ledger_id, lf.order_date, lf.due_date, lf.our_ref, lf.source_key],
    [await ledgerOf('Lotus Foods (Demo)'), '2026-04-12', null, 'LF-22', 'lotus foods (demo)|lf-22']);
  const order = await T.ok('GET', `/general-accounting/sales-orders/${lf.id}`);
  assert.deepEqual(order.lines.map(l => [l.item_id, Number(l.qty), Number(l.rate), l.pending_e3, Number(l.closed_qty)]), [[tray, 1000, 12, 1000000, 0]]);
}));

test('a re-run makes nothing', gate, () => run(async () => {
  const before = await orderCount();
  const again = await T.upload('orders', DAYBOOK);
  const rows = await rowsOf(again);
  assert.deepEqual(rows.map(r => [r.status, codes(r)]), [['duplicate', ['DUP_IMPORTED']], ['duplicate', ['DUP_IMPORTED']]]);
  assert.deepEqual(rows.map(r => r.order_id), (await tallyOrders()).map(o => o.id), 'each names the order it is');
  assert.deepEqual(await T.commitAll(again), { committed: 0, failed: 0 });
  assert.equal(await orderCount(), before);
}));

test('an order changed in Tally is ORDER_CHANGED, and nothing changes', gate, () => run(async () => {
  const po = (await tallyOrders()).find(o => o.order_no === 'PO-7001');
  const lines = () => h.db.q('SELECT id, qty, closed_qty FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY line_no', [po.id]);
  const was = await lines();
  const id = await T.uploadXml('orders', changeIn(gaTallySample(DAYBOOK), 'demo-so-0001', ' 10000 NOS', ' 12000 NOS'), 'changed.xml');
  const rows = await rowsOf(id);
  assert.deepEqual(rows.map(r => [r.status, codes(r)]), [['duplicate', ['ORDER_CHANGED']], ['duplicate', ['DUP_IMPORTED']]]);
  assert.match(rows[0].problems[0].message, /changed in Tally since it was imported/);
  assert.equal(rows[0].order_id, po.id);
  await T.commitAll(id);
  assert.deepEqual(await lines(), was);
  assert.equal((await tallyOrders()).find(o => o.id === po.id).source_fingerprint, po.source_fingerprint);
}));

test('with an own order PO-7001 for Orchid made first: ORDER_HELD, nothing made', gate, () => run(async () => {
  // PO-7001 is in the books from Tally by now, so the same case is played with the file's order renumbered PO-7002.
  const own = await T.ok('POST', '/general-accounting/sales-orders', { book_id: CI, party_ledger_id: await ledgerOf('Orchid Pharma (Demo)'), order_no: 'PO-7002',
    order_date: '2026-04-20', lines: [{ item: { source: 'product', id: T.TALLY.erp.oc101 }, qty: '100', rate: '2.45' }] });
  const xml = changeIn(changeIn(gaTallySample(DAYBOOK), 'demo-so-0001', 'PO-7001', 'PO-7002'), 'demo-so-0002', 'PO-7001', 'PO-7002');
  const before = await orderCount();
  const id = await T.uploadXml('orders', xml, 'held.xml');
  const rows = await rowsOf(id);
  assert.deepEqual(rows.map(r => [r.source_key, r.status, codes(r)]), [['orchid pharma (demo)|po-7002', 'duplicate', ['ORDER_HELD']],
    ['lotus foods (demo)|lf-22', 'duplicate', ['DUP_IMPORTED']]]);
  assert.equal(rows[0].problems[0].order_id, own.order.order.id, 'the own order is named');
  assert.equal(rows[0].order_id, null, 'and not taken');
  await T.commitAll(id);
  assert.equal(await orderCount(), before, 'nothing made');
}));

test('a line with no order number belongs to no order, and the import says so', gate, () => run(async () => {
  const xml = changeIn(gaTallySample(DAYBOOK), 'demo-so-0003', '<ORDERNO>LF-22</ORDERNO>', '');
  const id = await T.uploadXml('orders', xml, 'no-number.xml');
  assert.deepEqual((await rowsOf(id)).map(r => r.source_key), ['orchid pharma (demo)|po-7001'], 'LF-22 is no order now');
  const view = await T.viewOf(id);
  assert.ok(view.import.summary.parse_problems.includes('1 Sales Order line names no order number, so it belongs to no order and is left out.'),
    JSON.stringify(view.import.summary.parse_problems));
  assert.deepEqual([view.import.summary.counts.orders, view.import.summary.counts.order_lines], [1, 3]);
}));
