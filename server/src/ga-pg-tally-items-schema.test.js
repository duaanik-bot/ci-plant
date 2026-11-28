// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 1): what the migration's checks do, on a real database.
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-tally-items-schema.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTallyBoot } from './ga-pg-tally-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T, h, CI;
before(async () => {
  if (!ON) return;
  T = await gaTallyBoot('tally-schema');
  ({ h, CI } = T);
});
after(async () => { await T?.h.close(); });

test('the map refuses an item match without a target, a party target on an item, and keeps the old kinds working', gate, async () => {
  const refused = { code: '23514', constraint: 'ga_import_maps_one_target' };
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'item','x','g1','match')`, [CI]),
    refused, 'a match names its item');
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_party_type, target_party_id)
    VALUES ($1,'item','x','g2','match','customer',1)`, [CI]), refused, 'an item never takes a party target');
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'item','x','g3','add')`, [CI]);
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source, target_item_id)
    VALUES ($1,'item','x','g4','add','product',$2)`, [CI, T.TALLY.erp.oc101]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source)
    VALUES ($1,'item','x','g5','add','product')`, [CI]), refused, 'an add carries its whole target or none');
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'item','x','g6','unlinked')`, [CI]),
    refused, 'unlinked is a party\'s only');
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, checked, reason)
    VALUES ($1,'item','x','g7','ledger_lines', false, 'a service in Tally')`, [CI]);
  // a party: match names its ERP party; unlinked and ledger_lines name none
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_party_type, target_party_id)
    VALUES ($1,'party','Orchid','orchid','match','customer',$2)`, [CI, T.TALLY.erp.orchid]);
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'party','Walk-in','walk-in','unlinked')`, [CI]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source, target_item_id)
    VALUES ($1,'party','Lotus','lotus','match','product',1)`, [CI]), refused, 'a party never takes an item target');
  // the old kinds as before, and never with a decision
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_type) VALUES ($1,'voucher_type','Sales','sales','sales')`, [CI]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_type, decision)
    VALUES ($1,'voucher_type','Receipt','receipt','receipt','match')`, [CI]), refused);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'stock','x','s1','add')`, [CI]),
    { code: '23514', constraint: 'ga_import_maps_kind_check' });
  const [{ checked }] = await h.db.q(`SELECT checked FROM ga_import_maps WHERE book_id = $1 AND kind = 'voucher_type' AND source_key = 'sales'`, [CI]);
  assert.equal(checked, true, 'a map is checked unless it says otherwise');
});

test('the purposes take items and orders; a staged voucher keeps its inventory and header', gate, async () => {
  const [imp] = await h.db.q(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'items', '2026-04-01') RETURNING id`, [CI]);
  await h.db.q(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'orders', '2026-04-01')`, [CI]);
  await assert.rejects(h.db.q(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'stock', '2026-04-01')`, [CI]),
    { code: '23514', constraint: 'ga_imports_purpose_check' });
  await h.db.q(`INSERT INTO ga_import_items (book_id, import_id, row_no, kind, source_key, name) VALUES ($1, $2, 1, 'stock_item', 'demo-item-0001', 'An item (Demo)')`,
    [CI, imp.id]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_items (book_id, import_id, row_no, kind, source_key) VALUES ($1, $2, 2, 'godown', 'g')`, [CI, imp.id]),
    { code: '23514' });
  const [v] = await h.db.q(`INSERT INTO ga_import_vouchers (book_id, import_id, row_no, came_as) VALUES ($1, $2, 1, 'form') RETURNING inventory, header`, [CI, imp.id]);
  assert.deepEqual([v.inventory, v.header], [[], null]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_vouchers (book_id, import_id, row_no, came_as) VALUES ($1, $2, 2, 'sheet')`, [CI, imp.id]), { code: '23514' });
  await assert.rejects(h.db.q(`INSERT INTO ga_import_vouchers (book_id, import_id, row_no, header) VALUES ($1, $2, 3, '[]')`, [CI, imp.id]), { code: '23514' });
});

test('one live Tally source per order; a cancelled one frees it; a source is a pair; no truncate', gate, async () => {
  const order = (no, source = ['tally', 'orchid pharma (demo)|po-1']) => h.db.q(
    `INSERT INTO ga_sales_orders (book_id, party_ledger_id, order_no, order_date, source_type, source_key, source_entries, source_fingerprint)
     VALUES ($1, $2, $3, '2026-04-05', $4, $5, '[]', 'f') RETURNING id`, [CI, T.L.pharma, no, ...source]);
  const [first] = await order('PO-1');
  await assert.rejects(order('PO-1 again'), { code: '23505', constraint: 'ga_sales_orders_one_source' });
  await h.db.q(`UPDATE ga_sales_orders SET status = 'cancelled' WHERE id = $1`, [first.id]);
  await order('PO-1 again');
  await assert.rejects(order('PO-2', [null, 'orchid|po-2']), { code: '23514', constraint: 'ga_sales_orders_source_pair' });
  await assert.rejects(order('PO-3', ['tally', null]), { code: '23514', constraint: 'ga_sales_orders_source_pair' });
  // an order with no source, as GA's own screens make them, as before
  await h.db.q(`INSERT INTO ga_sales_orders (book_id, party_ledger_id, order_no, order_date) VALUES ($1, $2, 'OWN-1', '2026-04-06')`, [CI, T.L.pharma]);
  // a staged order points at its GA order in the same book
  const [imp] = await h.db.q(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'orders', '2026-04-01') RETURNING id`, [CI]);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_orders (book_id, import_id, row_no, source_key, order_no, order_date, order_id)
    VALUES ($1, $2, 1, 'k', 'PO-1', '2026-04-05', $3)`, [T.DP, imp.id, first.id]), { code: '23503', constraint: 'ga_import_orders_order_book_fk' });
  await h.db.q(`INSERT INTO ga_import_orders (book_id, import_id, row_no, source_key, order_no, order_date, order_id)
    VALUES ($1, $2, 1, 'k', 'PO-1', '2026-04-05', $3)`, [CI, imp.id, first.id]);
  for (const t of ['ga_import_items', 'ga_import_orders']) {
    await assert.rejects(h.db.q(`TRUNCATE ${t}`), /./, `${t} cannot be emptied`);
  }
});

test('a replay of init() over items and orders imports and item and party choices changes nothing', gate, async () => {
  // init() replays every migration at each boot, and two older files add these checks again narrower before this one widens them
  // (20261120130000's four purposes, 20261120138000's three kinds): the replay must not refuse the rows this migration allows.
  await h.db.q(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'items', '2026-04-01'), ($1, 'orders', '2026-04-01')`, [CI]);
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision)
    VALUES ($1, 'item', 'An item (Demo)', 'replay-item', 'ledger_lines'), ($1, 'party', 'A party (Demo)', 'replay-party', 'unlinked')`, [CI]);
  const shape = () => h.db.q(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d, convalidated FROM pg_constraint
    WHERE conrelid IN ('ga_imports'::regclass, 'ga_import_maps'::regclass) ORDER BY 1, 2`);
  const before = await shape();
  await h.db.init();
  assert.deepEqual(await shape(), before);
});
