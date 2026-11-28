// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.1, §8.19; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 1): the trade migration's shape, held without a database. What its guards do
// is ga-pg-trade-schema.test.js (GA_PG=1); that every table it makes carries the realtime triggers and row-level security is
// ga-wiring.test.js's.
//
//   cd server && node --test src/ga-trade-migration.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const FILE = '20261123120000_ga_trade.sql';
const sql = readFileSync(new URL(`../../supabase/migrations/${FILE}`, import.meta.url), 'utf8');
const code = sql.replace(/--[^\n]*/g, '');
const tablesOf = text => [...text.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
const NINE = ['ga_party_addresses', 'ga_item_defaults', 'ga_item_overrides', 'ga_item_ledger_rules', 'ga_sales_orders',
  'ga_sales_order_lines', 'ga_arap_lines', 'ga_arap_details', 'ga_arap_detail_updates'];
// The body of one CREATE TABLE, up to its closing ");".
const tableBody = name => {
  const at = code.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  assert.ok(at >= 0, `${name} is created`);
  return code.slice(at, code.indexOf('\n);', at));
};

test('the trade migration: house header, short lock, idempotent DDL, no data, never applied remotely', () => {
  assert.match(sql, /^-- GENERAL ACCOUNTING — /);
  assert.match(sql, /set local lock_timeout = '1s';/);
  assert.match(sql, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(sql, /NOT applied to any remote database/);
  assert.doesNotMatch(code, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i, 'the migration loads and changes no data');
  assert.doesNotMatch(code, /CREATE TABLE (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(code, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(code, /ADD COLUMN (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(code, /\bdrop\s+(table|trigger)\b/i);
  assert.doesNotMatch(code, /^\s*truncate\b/im);
});

test('nine tables, each in its book; the four columns; the row guard on lines and details; append-only updates; no truncate', () => {
  assert.deepEqual(tablesOf(code), NINE);
  for (const t of NINE) assert.match(tableBody(t), /book_id INTEGER NOT NULL REFERENCES ga_books\(id\)/, `${t} carries its book`);
  for (const c of ['ga_ledgers ADD COLUMN IF NOT EXISTS gst_follows_goods', 'ga_arap_settings ADD COLUMN IF NOT EXISTS bank_details_printed',
    'ga_arap_settings ADD COLUMN IF NOT EXISTS own_invoicing_from', 'ga_vouchers ADD COLUMN IF NOT EXISTS issued_number']) {
    assert.ok(code.includes(c), c);
  }
  assert.match(code, /trigger ga_arap_rows_guard before insert or update or delete on ga_arap_lines/i);
  assert.match(code, /trigger ga_arap_rows_guard before insert or update or delete on ga_arap_details/i);
  assert.match(code, /trigger ga_arap_detail_updates_guard before update or delete on ga_arap_detail_updates/i);
  assert.match(code, /detail = 'GA_POSTED_IMMUTABLE'/);
  assert.match(code, /detail = 'GA_AUDIT_APPEND_ONLY'/);
  for (const t of NINE) assert.match(code, new RegExp(`trigger ga_no_truncate before truncate on ${t}\\b`, 'i'), `${t} cannot be emptied`);
});

test('a child stays in its parent\'s book: every link to a GA row goes through (id, book_id)', () => {
  assert.match(tableBody('ga_sales_order_lines'), /FOREIGN KEY \(order_id, book_id\) REFERENCES ga_sales_orders \(id, book_id\)/);
  const lines = tableBody('ga_arap_lines');
  assert.match(lines, /FOREIGN KEY \(voucher_id, book_id\) REFERENCES ga_vouchers \(id, book_id\)/);
  assert.match(lines, /FOREIGN KEY \(ledger_id, book_id\) REFERENCES ga_ledgers \(id, book_id\)/);
  assert.match(lines, /FOREIGN KEY \(order_line_id, book_id\) REFERENCES ga_sales_order_lines \(id, book_id\)/);
  assert.match(lines, /FOREIGN KEY \(against_line_id, book_id\) REFERENCES ga_arap_lines \(id, book_id\)/);
  assert.match(tableBody('ga_arap_details'), /FOREIGN KEY \(voucher_id, book_id\) REFERENCES ga_vouchers \(id, book_id\)/);
  assert.match(tableBody('ga_arap_detail_updates'), /FOREIGN KEY \(voucher_id, book_id\) REFERENCES ga_vouchers \(id, book_id\)/);
  assert.match(tableBody('ga_party_addresses'), /FOREIGN KEY \(ledger_id, book_id\) REFERENCES ga_ledgers \(id, book_id\)/);
  assert.match(tableBody('ga_item_ledger_rules'), /FOREIGN KEY \(ledger_id, book_id\) REFERENCES ga_ledgers \(id, book_id\)/);
  assert.match(tableBody('ga_sales_orders'), /FOREIGN KEY \(party_ledger_id, book_id\) REFERENCES ga_ledgers \(id, book_id\)/);
  assert.match(code, /CREATE UNIQUE INDEX IF NOT EXISTS ga_item_ledger_rules_one ON ga_item_ledger_rules \(book_id, purpose, COALESCE\(supply, ''\), COALESCE\(gst_rate, -1\)\) WHERE active/);
  assert.doesNotMatch(code, /REFERENCES (customers|vendors|products|materials|tools)\b/, 'an ERP master is pointed at by its bare id, never by a key');
});
