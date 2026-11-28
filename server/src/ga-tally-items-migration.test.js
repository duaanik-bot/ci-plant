// General Accounting — Tally's items, invoice lines and Sales Orders through the import (design
// docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md
// Task 1): the migration's shape, held without a database. What its checks do is ga-pg-tally-items-schema.test.js (GA_PG=1); that every
// table it makes carries the realtime triggers and row-level security is ga-wiring.test.js's.
//
//   cd server && node --test src/ga-tally-items-migration.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const FILE = '20261127120000_ga_tally_items.sql';
const sql = readFileSync(new URL(`../../supabase/migrations/${FILE}`, import.meta.url), 'utf8');
const code = sql.replace(/--[^\n]*/g, '');
const tablesOf = text => [...text.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
const TWO = ['ga_import_items', 'ga_import_orders'];
const tableBody = name => {
  const at = code.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  assert.ok(at >= 0, `${name} is created`);
  return code.slice(at, code.indexOf('\n);', at));
};

test('the tally-items migration: house header, short lock, idempotent DDL, no data, never applied remotely', () => {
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
  // every constraint it adds is dropped IF EXISTS first, so a replay adds it again
  for (const m of code.matchAll(/ADD CONSTRAINT (\w+)/g)) {
    assert.match(code, new RegExp(`DROP CONSTRAINT IF EXISTS ${m[1]}\\b`), `${m[1]} is dropped IF EXISTS before it is added`);
  }
});

test('two tables, the new columns, the widened kinds and purposes', () => {
  assert.deepEqual(tablesOf(code), TWO);
  for (const t of TWO) assert.match(tableBody(t), /book_id INTEGER NOT NULL REFERENCES ga_books\(id\)/, `${t} carries its book`);
  for (const c of ['ga_import_vouchers ADD COLUMN IF NOT EXISTS inventory', 'ga_import_vouchers ADD COLUMN IF NOT EXISTS header',
    'ga_import_vouchers ADD COLUMN IF NOT EXISTS came_as', 'ga_import_maps ADD COLUMN IF NOT EXISTS decision',
    'ga_import_maps ADD COLUMN IF NOT EXISTS checked', 'ga_import_maps ADD COLUMN IF NOT EXISTS target_item_source',
    'ga_import_maps ADD COLUMN IF NOT EXISTS target_party_type', 'ga_sales_orders ADD COLUMN IF NOT EXISTS source_key',
    'ga_sales_orders ADD COLUMN IF NOT EXISTS source_fingerprint']) assert.ok(code.includes(c), c);
  assert.match(code, /'items',\s*'orders'/);
  assert.match(code, /DROP CONSTRAINT IF EXISTS ga_imports_purpose_check/);
  assert.match(code, /DROP CONSTRAINT IF EXISTS ga_import_maps_kind_check/, 'the kind check is dropped under the name Postgres gave it');
  assert.match(code, /DROP CONSTRAINT IF EXISTS ga_import_maps_one_target/);
  assert.match(tableBody('ga_import_orders'), /FOREIGN KEY \(order_id, book_id\) REFERENCES ga_sales_orders \(id, book_id\)/);
  assert.match(code, /CREATE UNIQUE INDEX IF NOT EXISTS ga_sales_orders_one_source ON ga_sales_orders \(book_id, source_type, source_key\)/);
  for (const t of TWO) assert.match(code, new RegExp(`trigger ga_no_truncate before truncate on ${t}\\b`, 'i'), `${t} cannot be emptied`);
});
