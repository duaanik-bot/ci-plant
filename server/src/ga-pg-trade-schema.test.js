// General Accounting — its own invoicing (plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 1) against a real Postgres: the
// trade migration's guards. A posted voucher's line rows and details are frozen with it, a dispatch update is kept as it was made, and none
// of the nine tables can be emptied. The migration's shape is ga-trade-migration.test.js's.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-schema.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTradeBoot } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const NINE = ['ga_party_addresses', 'ga_item_defaults', 'ga_item_overrides', 'ga_item_ledger_rules', 'ga_sales_orders',
  'ga_sales_order_lines', 'ga_arap_lines', 'ga_arap_details', 'ga_arap_detail_updates'];

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-schema'); });
after(async () => { await T?.h.close(); });

test('a posted invoice\'s rows are frozen; a dispatch update is append-only; none of the nine is emptied', gate, async () => {
  const { h, CI, post, saleForm } = T;
  const v = await post('sales_invoice', saleForm());
  assert.equal(v.status, 'posted');
  await assert.rejects(h.db.q(`INSERT INTO ga_arap_lines (book_id, form_id, voucher_id, line_no, voucher_line_no, kind, ledger_id, taxable)
    SELECT book_id, id, voucher_id, 99, 1, 'ledger', party_ledger_id, 1 FROM ga_arap_forms WHERE voucher_id = $1`, [v.id]), /cannot be changed/);
  await assert.rejects(h.db.q(`INSERT INTO ga_arap_details (book_id, form_id, voucher_id)
    SELECT book_id, id, voucher_id FROM ga_arap_forms WHERE voucher_id = $1`, [v.id]), /cannot be changed/);
  const u = (await h.db.q(`INSERT INTO ga_arap_detail_updates (book_id, voucher_id, changes, before, reason) VALUES ($1, $2, '{}', '{}', 'test') RETURNING id`,
    [CI, v.id]))[0];
  await assert.rejects(h.db.q('UPDATE ga_arap_detail_updates SET reason = $2 WHERE id = $1', [u.id, 'changed']), /never changed or removed/);
  await assert.rejects(h.db.q('DELETE FROM ga_arap_detail_updates WHERE id = $1', [u.id]), /never changed or removed/);
  for (const t of NINE) await assert.rejects(h.db.q(`TRUNCATE ${t} CASCADE`), /truncate|GA_NO_TRUNCATE|emptied/i, t);
});

test('a draft\'s rows can be written and rewritten; a replay of the migration changes nothing', gate, async () => {
  const { h, entry, saleForm } = T;
  const { voucher } = await entry('sales_invoice', saleForm({ date: '2027-01-16' }));
  const ins = () => h.db.q(`INSERT INTO ga_arap_lines (book_id, form_id, voucher_id, line_no, voucher_line_no, kind, ledger_id, taxable)
    SELECT book_id, id, voucher_id, 98, 2, 'ledger', party_ledger_id, 1 FROM ga_arap_forms WHERE voucher_id = $1`, [voucher.id]);
  await ins();
  await h.db.q('DELETE FROM ga_arap_lines WHERE voucher_id = $1 AND line_no = 98', [voucher.id]);
  const fs = await import('node:fs');
  await h.db.q(fs.readFileSync(new URL('../../supabase/migrations/20261123120000_ga_trade.sql', import.meta.url), 'utf8'));
});
