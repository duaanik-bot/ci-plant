// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 1): one boot of the real-database harness with what the Tally items tests
// share, for the files that opt in with GA_PG=1. Not a *.test.js, so `npm test` never runs it, and no app code imports it.
//
//   const T = await gaTallyBoot('tally-items');
//   const id = await T.upload('masters', 'demo-tally-items-masters.xml');
//   await T.commitAll(id);
//   const chain = await gaTallyChain(T);   // or the copy's whole import: masters, items, the ERP additions, orders, vouchers
//
// It builds on gaTradeBoot (ga-pg-trade-fixtures.js, { settings: true }), with the books beginning 2026-04-01 so the samples' FY 2026-27
// dates are in the books, as they are in ga-dev.mjs's copies. Every party, item, GSTIN, PAN and figure here is invented: the plan's dataset.
//   TALLY.erp   the ERP rows it inserts by SQL (test setup only: General Accounting itself never writes an ERP table), named as the plan's
//               dataset names them (a product's or material's name is what the item proposals score, so it carries no "(Demo)"):
//               orchid (customer, state 03), kraft (vendor); Orchid's products oc101 … oc104; the materials duplex (board, 300 gsm,
//               23 × 36), cyan (ink) and placeholder (the draft products' board); the tool die77
//   TALLY.gstin the samples' GSTINs, built from the PANs with gaGstinCheckChar
// It also takes the tax roles off CI's six GST ledgers (the trade fixture's) and makes them inactive, so the samples' single CGST, SGST and
// IGST ledgers become the book's (Task 7 splits them).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gaTradeBoot, gstinOf } from './ga-pg-trade-fixtures.js';
import { gaReadTallyXml, gaTallyUploadBody } from '../../client/src/lib/general-accounting/tally-xml.js';

const SAMPLES = new URL('../../docs/ga-samples/', import.meta.url);
export const gaTallySample = file => fs.readFileSync(new URL(file, SAMPLES), 'utf8');

export const TALLY_PAN = Object.freeze({ orchid: 'AABCO5678F', lotus: 'AACCL9012G', kraft: 'AADCK3456H', city: 'AAECT7890J' });
export const TALLY_GSTIN = Object.freeze({
  orchid: gstinOf('03', TALLY_PAN.orchid), orchidHp: gstinOf('02', TALLY_PAN.orchid), lotus: gstinOf('07', TALLY_PAN.lotus),
  kraft: gstinOf('03', TALLY_PAN.kraft), city: gstinOf('03', TALLY_PAN.city),
});

export async function gaTallyBoot(label) {
  const T = await gaTradeBoot(label, { settings: true, booksBegin: '2026-04-01' });
  try {
    return await gaTallySetup(T);
  } catch (e) {
    await T.h.close();    // a setup that fails must not leave its Postgres and server running
    throw e;
  }
}

async function gaTallySetup(T) {
  const { h, CI, L, ok } = T;
  const one = async (sql, args) => (await h.db.q(sql, args))[0].id;

  // The ERP's masters the dataset names (test setup only).
  const erp = {};
  erp.orchid = await one(`INSERT INTO customers (name, city, state, gstin) VALUES ('Orchid Pharma (Demo)', 'Mohali', 'Punjab', $1) RETURNING id`,
    [TALLY_GSTIN.orchid]);
  erp.kraft = await one(`INSERT INTO vendors (name, city, address, state, state_code, gstin)
    VALUES ('Kraft Boards (Demo)', 'Ludhiana', 'Plot 4, Demo Estate', 'Punjab', '03', $1) RETURNING id`, [TALLY_GSTIN.kraft]);
  const material = (name, category, unit, code, extra = {}) => one(
    `INSERT INTO materials (name, category, unit, code, gsm, sheet_w, sheet_l) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name, category, unit, code, extra.gsm ?? null, extra.w ?? null, extra.h ?? null]);
  erp.placeholder = await material('Unspecified board (Demo)', 'board', 'sheets', 'MAT-TALLY-0');
  erp.duplex = await material('Duplex 300 gsm 23 x 36', 'board', 'sheets', 'MAT-TALLY-1', { gsm: 300, w: 23, h: 36 });
  erp.cyan = await material('Cyan process ink', 'ink', 'kg', 'MAT-TALLY-2');
  const product = (code, name) => one(
    `INSERT INTO products (customer_id, name, code, board_material_id, product_type) VALUES ($1, $2, $3, $4, 'carton') RETURNING id`,
    [erp.orchid, name, code, erp.duplex]);
  erp.oc101 = await product('OC-101', 'Amoxy 500 carton');
  erp.oc102 = await product('OC-102', 'Cefix 200mg 10x10 carton');
  erp.oc103 = await product('OC-103', 'Para 500 strip carton');
  erp.oc104 = await product('OC-104', 'Para 650 box');
  erp.die77 = await one(`INSERT INTO tools (family, code, title) VALUES ('die', 'D-77', 'D-77 die (Demo)') RETURNING id`);

  // The samples bring their own single GST ledgers: the trade fixture's six tax-role ledgers step aside.
  await h.db.q('UPDATE ga_ledgers SET tax_role = NULL, active = false WHERE id = ANY($1::int[])',
    [[L.outCgst, L.outSgst, L.outIgst, L.inCgst, L.inSgst, L.inIgst]]);

  const uploadXml = async (purpose, xml, fileName, who = 'acct') => (await ok('POST', '/general-accounting/migration/imports',
    gaTallyUploadBody({ bookId: CI, read: gaReadTallyXml(xml), purpose, fileName }), who)).import.id;
  const upload = (purpose, file, who = 'acct') => uploadXml(purpose, gaTallySample(file), file, who);
  const viewOf = id => ok('GET', `/general-accounting/migration/imports/${id}`);
  // Repeats the commit until nothing is left, as MigrationImport.jsx does: the counts summed over the batches.
  const commitAll = async (id, who = 'md') => {
    let committed = 0, failed = 0;
    for (let i = 0; i < 50; i += 1) {
      const done = await ok('POST', `/general-accounting/migration/imports/${id}/commit`, {}, who);
      committed += done.committed;
      failed += done.failed;
      if (!done.remaining) return { committed, failed };
      assert.ok(done.committed + done.failed > 0, `import ${id}: a commit batch moved nothing with ${done.remaining} left`);
    }
    throw new Error(`import ${id}: still rows left after 50 commit batches`);
  };

  return { ...T, TALLY: { erp, pan: TALLY_PAN, gstin: TALLY_GSTIN }, upload, uploadXml, commitAll, viewOf };
}

// The real-books copy's whole import, on the samples (plan Task 13): the import ids { masters, items, orders, vouchers } and the ERP rows
// it adds, erp: { lotus, three, four }. In this order, with the copy's unchecked choices taken as made (GA_MIG_UNCHECKED=use, read by the
// server at call time: the harness serves the app in this process):
//   1. the masters sample, committed;
//   2. the items, committed (the unchecked choices are written);
//   3. Lotus, and the drafts of items 3 (Orchid's) and 4 (Lotus's), inserted in the ERP by SQL as the ERP-side loader would make them,
//      and its results taken back through the results route;
//   4. the orders, committed;
//   5. the vouchers, committed.
export async function gaTallyChain(T) {
  const saved = process.env.GA_MIG_UNCHECKED;
  process.env.GA_MIG_UNCHECKED = 'use';
  try {
    const DAYBOOK = 'demo-tally-items-daybook.xml';
    const masters = await T.upload('masters', 'demo-tally-items-masters.xml');
    await T.commitAll(masters);
    const items = await T.upload('items', DAYBOOK);
    await T.commitAll(items);
    const one = async (sql, args) => (await T.h.db.q(sql, args))[0].id;
    const lotus = await one(`INSERT INTO customers (name, state, gstin, segment) VALUES ('Lotus Foods (Demo)', 'Delhi', $1, 'fmcg') RETURNING id`,
      [TALLY_GSTIN.lotus]);
    const draft = (customer, name, code, guid) => one(
      `INSERT INTO products (customer_id, name, code, internal_carton_code, board_material_id, product_type, is_draft, spec_incomplete, draft_source)
       VALUES ($1, $2, $3, $3, $4, 'carton', 1, 1, $5) RETURNING id`, [customer, name, code, T.TALLY.erp.placeholder, `tally:${guid}`]);
    const three = await draft(T.TALLY.erp.orchid, 'Para 650 Strip Carton (Demo)', 'OC-105', 'demo-item-0003');
    const four = await draft(lotus, 'Lotus Biscuit Tray (Demo)', 'LF-001', 'demo-item-0004');
    const taken = await T.ok('POST', '/general-accounting/migration/additions/results', { book_id: T.CI, results: [
      { key: 'party:lotus foods (demo)', erp_id: lotus }, { key: 'item:demo-item-0003', erp_id: three }, { key: 'item:demo-item-0004', erp_id: four }] });
    assert.deepEqual(taken, { taken: 3, unknown: [] }, 'the additions come back');
    const orders = await T.upload('orders', DAYBOOK);
    await T.commitAll(orders);
    const vouchers = await T.upload('vouchers', DAYBOOK);
    const done = await T.commitAll(vouchers);
    assert.equal(done.failed, 0, 'every voucher of the sample commits');
    return { masters, items, orders, vouchers, erp: { lotus, three, four } };
  } finally {
    if (saved === undefined) delete process.env.GA_MIG_UNCHECKED; else process.env.GA_MIG_UNCHECKED = saved;
  }
}
