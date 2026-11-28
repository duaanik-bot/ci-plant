import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../../supabase/migrations/', import.meta.url);
const files = readdirSync(DIR).filter(f => f.endsWith('_general_accounting_core.sql'));
const sql = files.length === 1 ? readFileSync(new URL(files[0], DIR), 'utf8') : '';
const GA_TABLES = ['ga_books', 'ga_years', 'ga_periods', 'ga_groups', 'ga_ledgers', 'ga_vouchers', 'ga_voucher_lines',
  'ga_access', 'ga_approval_rules', 'ga_audit_log', 'ga_imports', 'ga_import_ledgers', 'ga_import_bills'];

test('one general_accounting migration, after the newest existing one, never named like a plate migration', () => {
  assert.equal(files.length, 1);
  assert.ok(files[0] > '20261006190000', files[0]);
  assert.doesNotMatch(files[0], /plate/i);
});

test('standard header, short lock, idempotent DDL, no DROP TRIGGER', () => {
  assert.match(sql, /^-- /);
  assert.match(sql, /set local lock_timeout = '1s';/);
  assert.match(sql, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.doesNotMatch(sql, /drop trigger/i);
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(sql, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i);
});

test('every general_accounting table, each in the guarded realtime block', () => {
  for (const t of GA_TABLES) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), t);
    assert.ok(sql.includes(`'${t}'`), `${t} missing from the realtime array`);
  }
  assert.match(sql, /to_regprocedure\('public\.ci_erp_realtime_ping\(\)'\) is null/);
  assert.match(sql, /create or replace trigger ci_erp_realtime_ping after insert or update or delete on public\.%I for each row/);
  assert.match(sql, /create or replace trigger ci_erp_realtime_ping_truncate after truncate on public\.%I for each statement/);
});

test('isolation: everything the migration alters, indexes, triggers on or references is a ga_ table', () => {
  const targets = [
    ...[...sql.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...sql.matchAll(/REFERENCES (?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...sql.matchAll(/INDEX IF NOT EXISTS \w+\s+ON (?:public\.)?(\w+)/gi)].map(m => m[1]),
    // `on public.%I` is the realtime block's format() template, which test 3 requires verbatim and the
    // next test checks the tables of. It is the one target skipped. Any other name after ON is captured,
    // so `on other_schema.some_table` reads as "other_schema" and fails here.
    ...[...sql.matchAll(/\b(?:BEFORE|AFTER)\s+[A-Z ,]+?\s+ON (?!public\.%I\b)(?:public\.)?(\w+)/gi)].map(m => m[1]),
  ];
  assert.ok(targets.length >= 25, `non-vacuous: only ${targets.length} targets found`);
  assert.deepEqual(targets.filter(t => !t.startsWith('ga_')), []);
});

test('the realtime block names exactly the thirteen general_accounting tables (its %I targets are invisible to the isolation scan)', () => {
  // Every `foreach … in array array[…] loop` runs a template whose %I target the isolation scan cannot
  // see, so every such loop, not only the first, may name general_accounting tables only.
  const loops = [...sql.matchAll(/foreach\s+\w+\s+in\s+array\s+array\[([^\]]*)\]\s+loop\b([\s\S]*?)\bend\s+loop/gi)];
  const names = loop => [...loop[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(loops.length >= 1, 'non-vacuous: no foreach loop found');
  for (const loop of loops) assert.deepEqual(names(loop).filter(t => !t.startsWith('ga_')), [], 'a loop names a table outside General Accounting');
  const realtime = loops.filter(loop => /ci_erp_realtime_ping/.test(loop[2]));
  assert.equal(realtime.length, 1, 'one realtime loop');
  assert.deepEqual(names(realtime[0]).sort(), [...GA_TABLES].sort());
});

// The core is the ERP schema's last statement (initErpSchema, which Finance's pins hold to that too), and init() then replays the
// General Accounting Foundation and the eight slices' migrations, in the order of design 2026-11-20 §6: core → extensions → slices.
test('init() replays the general_accounting migration as the ERP schema\'s last statement, then the extensions and the slices', () => {
  const db = readFileSync(new URL('./db.js', import.meta.url), 'utf8');
  assert.match(db, new RegExp(`await pool\\.query\\(migration\\('${files[0]}'\\)\\);\\n\\}`));
  const init = db.slice(db.indexOf('export async function init() {'), db.indexOf('async function initErpSchema() {'));
  assert.ok(init.length > 100, 'non-vacuous: init() is where this pin looks for it, ahead of initErpSchema');
  const steps = ['await initErpSchema();', ...['20261120130000_ga_extensions.sql', '20261120131000_ga_planning.sql', '20261120132000_ga_arap.sql',
    '20261120133000_ga_compliance.sql', '20261120134000_ga_integrations.sql', '20261120135000_ga_banking.sql', '20261120136000_ga_reports.sql',
    '20261120137000_ga_collab.sql', '20261120138000_ga_intake.sql', '20261120139000_ga_core.sql', '20261120139500_ga_assets.sql',
    '20261121120000_ga_gst_link.sql', '20261121130000_ga_hsn_directory.sql', '20261123120000_ga_trade.sql',
    '20261127120000_ga_tally_items.sql'].map(f => `await pool.query(gaMigrationSql('${f}'));`)];
  const at = steps.map(step => { assert.ok(init.includes(step), step); return init.indexOf(step); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in this order');
  for (const f of steps.slice(1).map(step => /'([^']+)'/.exec(step)[1])) {
    assert.ok(readdirSync(DIR).includes(f), `${f} is a file of supabase/migrations`);
  }
});

// ── The hard stops (spec §7.2, H1–H10). ga-pg-db.test.js proves what they do; these pin their shape. ──

// What the triggers raise: the twelve of the brief, and GA_BAD_REVERSAL (Ruling R18). Task 6's
// gaMapDbError maps every one of them.
const HARD_STOP_CODES = ['GA_UNBALANCED', 'GA_TOO_FEW_LINES', 'GA_POSTED_IMMUTABLE', 'GA_PERIOD_LOCKED', 'GA_PERIOD_CLOSING',
  'GA_BEFORE_BOOKS', 'GA_BAD_DATE', 'GA_WRONG_BOOK', 'GA_LEDGER_INACTIVE', 'GA_SYSTEM_LEDGER', 'GA_AUDIT_APPEND_ONLY', 'GA_NO_TRUNCATE',
  'GA_BAD_REVERSAL'];
const HARD_STOP_FUNCTIONS = ['ga_audit_guard', 'ga_line_guard', 'ga_no_truncate', 'ga_voucher_guard', 'ga_voucher_post_check'];

test('the eight hard-stop triggers, each on its own table, the two posting checks deferred to COMMIT', () => {
  const words = text => text.split(' ').join('\\s+');
  for (const [name, timing, table, fn] of [
    ['ga_voucher_guard', 'before update or delete', 'ga_vouchers', 'ga_voucher_guard'],
    ['ga_line_guard', 'before insert or update or delete', 'ga_voucher_lines', 'ga_line_guard'],
    ['ga_voucher_post_check_ins', 'after insert', 'ga_vouchers', 'ga_voucher_post_check'],
    ['ga_voucher_post_check_upd', 'after update', 'ga_vouchers', 'ga_voucher_post_check'],
    ['ga_audit_guard', 'before update or delete', 'ga_audit_log', 'ga_audit_guard'],
    ['ga_no_truncate', 'before truncate', 'ga_vouchers', 'ga_no_truncate'],
    ['ga_no_truncate', 'before truncate', 'ga_voucher_lines', 'ga_no_truncate'],
    ['ga_no_truncate', 'before truncate', 'ga_audit_log', 'ga_no_truncate'],
  ]) {
    assert.match(sql, new RegExp(`\\btrigger ${name}\\s+${words(timing)}\\s+on (?:public\\.)?${table}\\s[^;]*?execute function (?:public\\.)?${fn}\\(\\);`, 'i'),
      `${name} ${timing} on ${table}`);
  }
  assert.equal(sql.match(/deferrable initially deferred/gi)?.length, 2);
  // Only on the way INTO posted, so marking a posted voucher reversed never re-checks it (spec §7.2).
  assert.match(sql, /ga_voucher_post_check_ins after insert on ga_vouchers\s+deferrable initially deferred for each row when \(new\.status = 'posted'\)\s/i);
  assert.match(sql, /ga_voucher_post_check_upd after update on ga_vouchers\s+deferrable initially deferred for each row when \(new\.status = 'posted' and old\.status <> 'posted'\)\s/i);
});

test('the hard stops replay cleanly: CREATE OR REPLACE for every function and plain trigger, a guard for each constraint trigger', () => {
  // PostgreSQL has no CREATE OR REPLACE CONSTRAINT TRIGGER, and DROP TRIGGER is refused above (Ruling R14).
  assert.doesNotMatch(sql, /create\s+or\s+replace\s+constraint\s+trigger/i);
  const triggers = [...sql.matchAll(/\bcreate\s+(or\s+replace\s+)?(constraint\s+)?trigger\s+(\w+)/gi)];
  assert.equal(triggers.length, 10, 'the eight hard stops and the two realtime templates');
  for (const [, orReplace, constraint, name] of triggers) {
    if (!constraint) { assert.ok(orReplace, `${name} is created with CREATE OR REPLACE`); continue; }
    assert.match(sql, new RegExp(`if not exists \\(select 1 from (?:pg_catalog\\.)?pg_trigger\\s+where tgname = '${name}' `
      + `and tgrelid = 'public\\.ga_vouchers'::(?:pg_catalog\\.)?regclass\\) then\\s+create constraint trigger ${name}\\b`, 'i'),
    `${name} is created only when it is not there yet`);
  }
  const functions = [...sql.matchAll(/\bcreate\s+(or\s+replace\s+)?function\s+(?:public\.)?(\w+)\s*\(/gi)];
  assert.deepEqual(functions.map(m => m[2]).sort(), HARD_STOP_FUNCTIONS);
  assert.ok(functions.every(m => m[1]), 'every function is CREATE OR REPLACE');
});

test('every hard stop raises SQLSTATE P0001 with its GA_ code in DETAIL, and the codes are the thirteen the app maps', () => {
  const raises = sql.match(/\braise\s+exception\b/gi) ?? [];
  const shaped = [...sql.matchAll(/\braise exception using\s+message = [\s\S]*?,\s+detail = '(GA_[A-Z_]+)',\s+errcode = 'P0001';/gi)];
  assert.ok(raises.length >= HARD_STOP_CODES.length, `non-vacuous: ${raises.length} raises`);
  assert.equal(shaped.length, raises.length, 'every RAISE reads: message, then detail = a GA_ code, then errcode P0001');
  assert.deepEqual([...new Set(shaped.map(m => m[1]))].sort(), [...HARD_STOP_CODES].sort());
});

test('the hard stops come after the tables and before the realtime block, and each function names its tables with their schema', () => {
  const at = text => { const i = sql.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('CREATE TABLE IF NOT EXISTS ga_import_bills') < at('create or replace function ga_voucher_guard()'));
  assert.ok(at('create or replace trigger ga_no_truncate before truncate on ga_audit_log') < at('-- Realtime:'));
  // Each function runs with an empty search_path. A table named there without `public.` would fail only when
  // the branch naming it runs, so no test that misses the branch would notice.
  for (const name of HARD_STOP_FUNCTIONS) {
    const body = sql.match(new RegExp(`create or replace function ${name}\\(\\)([\\s\\S]*?)\\n\\$\\$;`))?.[1] ?? '';
    assert.match(body, /^\s*returns trigger\s+language plpgsql\s+set search_path = ''\s+as \$\$/, name);
    assert.doesNotMatch(body, /\b(?:from|join|update|into|table)\s+(?!public\.)ga_\w+/i, `${name} names a table without public.`);
  }
});
