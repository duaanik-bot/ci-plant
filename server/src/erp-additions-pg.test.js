// The ERP additions loader on a real Postgres with the ERP's own schema (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md
// Task 9; design §8.6, R5): what one load makes, that a second run makes nothing and answers the same ids, what a live run leaves out, and
// that the masters route, which now shares its insert with the loader, still makes a customer exactly as before. Every name is invented.
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL ERP_ADDITIONS_PG=1 node --test --test-concurrency=1 src/erp-additions-pg.test.js
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gaGstinCheckChar } from './ga-tax-in.js';
import { customerInitials } from '../../client/src/lib/customerCode.js';

const ENABLED = process.env.ERP_ADDITIONS_PG === '1';
const BY = 'ERP additions loader';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const gstin = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const LOTUS_GSTIN = gstin('03', 'AAFCL2468M');
const KRAFT_GSTIN = gstin('03', 'AAGCK1357N');
const row = over => ({ checked: true, gstin: null, state_code: null, segment: null, customer_key: null, customer_id: null, party_item_code: null,
  product_type: null, category: null, unit: null, hsn: null, erp_id: null, ...over });
// The product comes first in the file: the loader makes its customer before it.
const LIST = { book_id: 1, made_at: '2026-11-28T09:00:00.000Z', rows: [
  row({ key: 'item:demo-item-0004', kind: 'product', name: 'Lotus 650 carton (Demo)', customer_key: 'party:lotus remedies (demo)', party_item_code: 'LR-650',
    product_type: 'carton', checked: false }),
  row({ key: 'item:demo-item-0005', kind: 'material', name: 'Magenta process ink (Demo)', category: 'ink', unit: 'Kgs', hsn: '3215' }),
  row({ key: 'item:demo-item-0006', kind: 'material', name: 'Duplex 350 gsm 25 x 36 (Demo)', category: 'board', unit: 'Nos', hsn: '4810' }),
  row({ key: 'party:kraft paper mills (demo)', kind: 'vendor', name: 'Kraft Paper Mills (Demo)', gstin: KRAFT_GSTIN, state_code: '03' }),
  row({ key: 'party:lotus remedies (demo)', kind: 'customer', name: 'Lotus Remedies (Demo)', gstin: LOTUS_GSTIN, state_code: '03', segment: 'fmcg',
    checked: false }),
] };

describe('the ERP additions loader — on a real Postgres', { skip: ENABLED ? false : 'set ERP_ADDITIONS_PG=1 to boot a throwaway Postgres' }, () => {
  let epg, dir, db, loader, server, base, token, first;

  before(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-additions-'));
    const port = await freePort();
    epg = new EmbeddedPostgres({ databaseDir: dir, port, user: 'postgres', password: 'postgres', persistent: false, onLog: () => {}, onError: () => {} });
    await epg.initialise();
    await epg.start();
    process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    process.env.PG_POOL_MAX = '1';
    db = await import('./db.js');
    await db.connect();
    await db.init();
    const { seedIfEmpty } = await import('./seed.js');
    await seedIfEmpty();
    const { default: jwt } = await import('jsonwebtoken');
    const { JWT_SECRET } = await import('./auth.js');
    const u = await db.one(`INSERT INTO users (name, email, password_hash, role) VALUES ('Additions checker', 'additions@test.local', 'x', 'admin')
                            RETURNING id, name, role`);
    token = jwt.sign({ id: u.id, name: u.name, role: u.role }, JWT_SECRET);
    const { default: app } = await import('./app.js');
    server = await new Promise(res => { const s = app.listen(0, () => res(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    server?.close();
    try { await (await db?.connect())?.end(); } catch {}
    try { await epg?.stop(); } catch {}
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // The loader is read when a test first loads, so the masters route's own test runs even while the loader is missing.
  const load = async (list, opts = {}) => {
    loader ??= await import('./erp-additions.js');
    return db.tx((qc, oc) => loader.erpLoadAdditions(qc, oc, list, { by: BY, ...opts }));
  };
  const post = async (url, body) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body) });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, body: json };
  };
  const counts = () => db.one(`SELECT (SELECT COUNT(*) FROM customers)::int AS customers, (SELECT COUNT(*) FROM vendors)::int AS vendors,
    (SELECT COUNT(*) FROM materials)::int AS materials, (SELECT COUNT(*) FROM products)::int AS products`);

  test('a customer (fmcg), a vendor, a board, an ink and a draft product under the new customer are made', async () => {
    first = await load(LIST);
    assert.deepEqual(first.left_out, []);
    assert.deepEqual(first.results.map(r => [r.key, r.made]), [['party:kraft paper mills (demo)', true], ['party:lotus remedies (demo)', true],
      ['item:demo-item-0005', true], ['item:demo-item-0006', true], ['item:demo-item-0004', true]]);
    const id = key => first.results.find(r => r.key === key).erp_id;
    const lotus = await db.one('SELECT name, state, gstin, segment, active FROM customers WHERE id = $1', [id('party:lotus remedies (demo)')]);
    assert.deepEqual(lotus, { name: 'Lotus Remedies (Demo)', state: 'Punjab', gstin: LOTUS_GSTIN, segment: 'fmcg', active: 1 });
    const kraft = await db.one('SELECT name, gstin, state, state_code, active FROM vendors WHERE id = $1', [id('party:kraft paper mills (demo)')]);
    assert.deepEqual(kraft, { name: 'Kraft Paper Mills (Demo)', gstin: KRAFT_GSTIN, state: 'Punjab', state_code: '03', active: 1 });
    const material = key => db.one('SELECT name, category, unit, hsn_code, gst_rate, active FROM materials WHERE id = $1', [id(key)]);
    assert.deepEqual(await material('item:demo-item-0006'),
      { name: 'Duplex 350 gsm 25 x 36 (Demo)', category: 'board', unit: 'sheets', hsn_code: '4810', gst_rate: 18, active: 1 }, 'a new board carries 18% GST');
    assert.deepEqual(await material('item:demo-item-0005'),
      { name: 'Magenta process ink (Demo)', category: 'ink', unit: 'kg', hsn_code: '3215', gst_rate: 0, active: 1 });
    const p = await db.one(`SELECT customer_id, name, code, internal_carton_code, party_item_code, product_type, is_draft, spec_incomplete, draft_source,
                                   board_material_id FROM products WHERE id = $1`, [id('item:demo-item-0004')]);
    const placeholder = await db.one(`SELECT id FROM materials WHERE category = 'board' AND name ILIKE '%unspecified%' ORDER BY id LIMIT 1`)
      ?? await db.one(`SELECT id FROM materials WHERE category = 'board' AND COALESCE(leftover, 0) = 0 ORDER BY id LIMIT 1`);
    assert.deepEqual({ ...p, code: null, internal_carton_code: null }, { customer_id: id('party:lotus remedies (demo)'), name: 'Lotus 650 carton (Demo)',
      code: null, internal_carton_code: null, party_item_code: 'LR-650', product_type: 'carton', is_draft: 1, spec_incomplete: 1,
      draft_source: 'tally:demo-item-0004', board_material_id: placeholder.id });
    assert.match(p.code, new RegExp(`^${customerInitials('Lotus Remedies (Demo)')}-\\d+$`), 'a code in the new customer\'s series');
    assert.equal(p.internal_carton_code, p.code);
    const audits = await db.q(`SELECT entity, entity_id, action, detail FROM audit_log WHERE user_name = $1 ORDER BY id`, [BY]);
    assert.deepEqual(audits.map(a => [a.entity, a.entity_id, a.action]), [['vendors', id('party:kraft paper mills (demo)'), 'create'],
      ['customers', id('party:lotus remedies (demo)'), 'create'], ['materials', id('item:demo-item-0005'), 'create'],
      ['materials', id('item:demo-item-0006'), 'create'], ['products', id('item:demo-item-0004'), 'create']]);
    assert.equal(audits[4].detail, `Draft master ${p.code} Lotus 650 carton (Demo) — From Tally (GA import)`);
  });

  test('a second run makes nothing and answers the same ids', async () => {
    const before = await counts();
    const again = await load(LIST);
    assert.deepEqual(again.results.map(r => [r.key, r.erp_id, r.made]), first.results.map(r => [r.key, r.erp_id, false]));
    // found again by R5's lookups, whatever else changed: the vendor by its GSTIN, the customer (no GSTIN now) by its name with case and
    // spaces ignored, the board by its name and category, the product by its Tally tag
    const changed = { rows: LIST.rows.map(r => ({ ...r,
      ...(r.kind === 'vendor' ? { name: 'Kraft Paper Mills Pvt (Demo)' } : {}),
      ...(r.kind === 'customer' ? { gstin: null, name: 'LOTUS   remedies (demo)' } : {}),
      ...(r.key === 'item:demo-item-0006' ? { name: 'duplex 350 GSM 25 x 36 (demo)' } : {}),
      ...(r.kind === 'product' ? { name: 'Lotus 650 carton, renamed (Demo)' } : {}) })) };
    const third = await load(changed);
    assert.deepEqual(third.results.map(r => [r.key, r.erp_id, r.made]), first.results.map(r => [r.key, r.erp_id, false]));
    assert.deepEqual(third.left_out, []);
    assert.deepEqual(await counts(), before, 'nothing made twice');
  });

  test('a live run leaves the unchecked rows out, and the product under an unchecked customer', async () => {
    const seeded = await db.one('SELECT id FROM customers ORDER BY id LIMIT 1');
    const before = await counts();
    const out = await load({ rows: [
      row({ key: 'party:neem labs (demo)', kind: 'customer', name: 'Neem Labs (Demo)', state_code: '06', segment: 'pharma', checked: false }),
      row({ key: 'item:demo-item-0101', kind: 'product', name: 'Neem 100 carton (Demo)', customer_key: 'party:neem labs (demo)', product_type: 'carton' }),
      row({ key: 'item:demo-item-0102', kind: 'material', name: 'Matt laminate film (Demo)', category: 'laminate', unit: 'Kgs', checked: false }),
      row({ key: 'party:indigo inks (demo)', kind: 'vendor', name: 'Indigo Inks (Demo)', state_code: '06' }),
      row({ key: 'item:demo-item-0103', kind: 'product', name: 'Older customer label (Demo)', customer_id: seeded.id, product_type: 'label' }),
      row({ key: 'item:demo-item-0104', kind: 'product', name: 'Lost customer label (Demo)', customer_id: 999999, product_type: 'label' }),
    ] }, { live: true });
    assert.deepEqual(out.left_out, [{ key: 'party:neem labs (demo)', why: 'unchecked' }, { key: 'item:demo-item-0102', why: 'unchecked' },
      { key: 'item:demo-item-0101', why: 'customer left out' }, { key: 'item:demo-item-0104', why: 'its customer is not in this ERP' }]);
    assert.deepEqual(out.results.map(r => [r.key, r.made]), [['party:indigo inks (demo)', true], ['item:demo-item-0103', true]]);
    const older = await db.one('SELECT customer_id, is_draft, draft_source FROM products WHERE id = $1', [out.results[1].erp_id]);
    assert.deepEqual(older, { customer_id: seeded.id, is_draft: 1, draft_source: 'tally:demo-item-0103' });
    const after = await counts();
    assert.deepEqual(after, { ...before, vendors: before.vendors + 1, products: before.products + 1 });
    const left = await db.one(`SELECT (SELECT COUNT(*) FROM customers WHERE name = 'Neem Labs (Demo)')::int AS c,
      (SELECT COUNT(*) FROM materials WHERE name = 'Matt laminate film (Demo)')::int AS m,
      (SELECT COUNT(*) FROM products WHERE draft_source IN ('tally:demo-item-0101', 'tally:demo-item-0104'))::int AS p`);
    assert.deepEqual(left, { c: 0, m: 0, p: 0 });
  });

  test('the masters route still makes a customer exactly as before', async () => {
    const made = await post('/customers', { name: 'Route Check Pharma (Demo)', city: 'Mohali', state: 'Punjab', segment: 'pharma', active: 1, colour: 'ignored' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const stored = await db.one('SELECT * FROM customers WHERE id = $1', [made.body.id]);
    assert.deepEqual(made.body, JSON.parse(JSON.stringify(stored)), 'the route answers the row it made');
    assert.deepEqual([stored.name, stored.city, stored.state, stored.segment, stored.gstin, stored.active],
      ['Route Check Pharma (Demo)', 'Mohali', 'Punjab', 'pharma', null, 1], 'only the master\'s own columns are written');
    const audit = await db.q(`SELECT action, detail, user_name FROM audit_log WHERE entity = 'customers' AND entity_id = $1`, [stored.id]);
    assert.deepEqual(audit, [{ action: 'create', detail: null, user_name: 'Additions checker' }]);
    // the rules that moved with the insert still hold on the route
    const board = await post('/materials', { name: 'Route board 300 gsm (Demo)', category: 'board', unit: 'sheets' });
    assert.equal(board.status, 200, JSON.stringify(board.body));
    assert.equal(board.body.gst_rate, 18);
    const grain = await post('/materials', { name: 'Route board 280 gsm (Demo)', category: 'board', unit: 'sheets', grain: 'diagonal' });
    assert.equal(grain.status, 400);
    assert.match(grain.body.error, /Grain runs along the long side or the short side/);
    const empty = await post('/vendors', { colour: 'ignored' });
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /Nothing to create/);
  });
});
