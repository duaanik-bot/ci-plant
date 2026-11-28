import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { gaAllocationPlanOf, gaCleanLines, gaCleanTaxes } from './ga-vouchers.js';
import { gaIsScoped, gaScopeOf } from './ga-access.js';
import { GA_AUDIT_SOURCES } from './ga-audit.js';
import { GA_SENTENCES, gaMapDbError } from './ga-errors.js';
import { gaAfterPost, gaAfterReverse } from './ga-post-hooks.js';
import { GA_TAX_AREAS } from './ga-tax-rules.js';
import { GA_STAKEHOLDER_GRANTS, GA_STAKEHOLDER_USERS, GA_TEST_GRANTS, GA_TEST_USERS } from './ga-pg-harness.js';
import { MINTING_POSTS, mintsNumber } from '../../client/src/lib/writeOnce.js';
import { GA_EXT_TABLES } from '../../client/src/lib/general-accounting/tables.js';
import { GA_BASE, GA_NAV, GA_ROUTES, gaNavKey, gaNavPath, gaRouteOf } from '../../client/src/lib/general-accounting/nav.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

// The Foundation of the complete General Accounting module (design 2026-11-20 §8.0), held without a database: the extensions
// migration and the slices' stub migrations, the eight slice routers and their mounting, the 25 MB ceiling of the file routes,
// the cleaning of lines, tax rows and allocation plans, a grant's scope, the post hooks' signatures and where the posting calls
// them, the client shell (the in-module bar, its routes, the page stubs, the record panel, reverse and re-enter), and the
// stakeholder logins. What needs a database is ga-pg-foundation.test.js (GA_PG=1).

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const client = rel => read(`../../client/src/${rel}`);
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
const EXT_FILE = '20261120130000_ga_extensions.sql';
const ext = readFileSync(new URL(EXT_FILE, MIGRATIONS), 'utf8');
// The slices' migrations (design 2026-11-20 §6, §9; master design §4 adds S8's and S10's), in the order db.js replays them.
const SLICES = ['20261120131000_ga_planning.sql', '20261120132000_ga_arap.sql', '20261120133000_ga_compliance.sql',
  '20261120134000_ga_integrations.sql', '20261120135000_ga_banking.sql', '20261120136000_ga_reports.sql', '20261120137000_ga_collab.sql',
  '20261120138000_ga_intake.sql', '20261120139000_ga_core.sql', '20261120139500_ga_assets.sql',
  // the GST portal link (design 2026-11-21), and GSTN's HSN/SAC list (design 2026-11-21 §D)
  '20261121120000_ga_gst_link.sql', '20261121130000_ga_hsn_directory.sql',
  // GA's own invoicing (design 2026-11-21 own invoicing, plan 2026-11-23)
  '20261123120000_ga_trade.sql',
  // Tally's items, invoice lines and Sales Orders through the import (design and plan 2026-11-27)
  '20261127120000_ga_tally_items.sql'];
// The slices' routers, in the order app.js mounts them (S9's shell router sits between S8's and S10's; the GST portal link's comes next, and the
// HSN/SAC directory's last).
const ROUTERS = ['ga-planning', 'ga-arap', 'ga-compliance', 'ga-integrations', 'ga-banking', 'ga-reports-ext', 'ga-collab', 'ga-intake',
  'ga-core', 'ga-shell', 'ga-assets', 'ga-gst-link', 'ga-hsn', 'ga-trade'];
const ROUTER_NAMES = ['gaPlanning', 'gaArap', 'gaCompliance', 'gaIntegrations', 'gaBanking', 'gaReportsExt', 'gaCollab', 'gaIntake', 'gaCore', 'gaShell', 'gaAssets',
  'gaGstLink', 'gaHsn', 'gaTrade'];
const refusal = (status, code, field) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body.code, code, e.message);
  if (field !== undefined) assert.equal(e.body.field, field, e.message);
  return true;
};

// ── The migrations ─────────────────────────────────────────────────────────────────────────────────────────────────

test('the extensions migration: standard header, short lock, idempotent DDL, no DROP TRIGGER, nothing applied anywhere but here', () => {
  assert.match(ext, /^-- /);
  assert.match(ext, /set local lock_timeout = '1s';/);
  assert.match(ext, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(ext, /NOT applied to any remote database/);
  assert.doesNotMatch(ext, /drop trigger/i);
  assert.doesNotMatch(ext, /drop table/i);
  assert.doesNotMatch(ext, /CREATE TABLE (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(ext, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(ext, /ADD COLUMN (?!IF NOT EXISTS)/i);
  assert.doesNotMatch(ext, /DROP CONSTRAINT (?!IF EXISTS)/i);
  assert.doesNotMatch(ext, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i, 'the migration loads and changes no data');
});

test('the three widened CHECKs are dropped and added again under the names PostgreSQL gave the core\'s inline ones', () => {
  const swap = (table, name) => new RegExp(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name},\\s+ADD CONSTRAINT ${name} CHECK \\(`);
  assert.match(ext, swap('ga_access', 'ga_access_roles_check'));
  assert.match(ext, swap('ga_ledgers', 'ga_ledgers_party_type_check'));
  assert.match(ext, swap('ga_imports', 'ga_imports_purpose_check'));
  const roles = /ADD CONSTRAINT ga_access_roles_check CHECK \(cardinality\(roles\) > 0 AND roles <@ ARRAY\[([^\]]+)\]::text\[\]\)/.exec(ext);
  assert.ok(roles, 'the roles CHECK');
  assert.deepEqual([...roles[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]),
    ['viewer', 'accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head', 'auditor', 'advisor']);
  assert.match(ext, /CHECK \(party_type IN \('customer', 'vendor', 'employee'\)\)/);
  assert.match(ext, /CHECK \(purpose IN \('opening', 'parallel_tb', 'masters', 'vouchers'\)\)/);
  // the audit log's source takes exactly what gaAudit takes
  const sources = /ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'ui'\s+CHECK \(source IN \(([^)]+)\)\)/.exec(ext);
  assert.ok(sources, 'ga_audit_log.source');
  assert.deepEqual([...sources[1].matchAll(/'([a-z]+)'/g)].map(m => m[1]), [...GA_AUDIT_SOURCES]);
});

test('every new table: RLS on, both API roles revoked, the guarded realtime ping; and nothing outside General Accounting is touched', () => {
  const created = [...ext.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.equal(created.length, 29);
  assert.deepEqual([...created].sort(), [...GA_EXT_TABLES].sort());
  for (const t of created) assert.match(ext, new RegExp(`alter table ${t} enable row level security;`), `${t} RLS`);
  const revokes = [...ext.matchAll(/revoke all on table ([\s\S]*?) from (anon|authenticated);/g)];
  assert.deepEqual(revokes.map(m => m[2]), ['anon', 'authenticated']);
  for (const [, list] of revokes) assert.deepEqual(list.split(',').map(s => s.trim()).sort(), [...created].sort());
  const loops = [...ext.matchAll(/foreach\s+\w+\s+in\s+array\s+array\[([^\]]*)\]\s+loop\b([\s\S]*?)\bend\s+loop/gi)];
  assert.equal(loops.length, 1, 'one realtime loop');
  assert.match(loops[0][2], /ci_erp_realtime_ping/);
  assert.deepEqual([...loops[0][1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), [...created].sort());
  assert.match(ext, /to_regprocedure\('public\.ci_erp_realtime_ping\(\)'\) is null/);
  // isolation: everything it alters, references, indexes or triggers on is a ga_ table
  const targets = [
    ...[...ext.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...ext.matchAll(/REFERENCES (?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...ext.matchAll(/INDEX IF NOT EXISTS \w+\s+ON (?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...ext.matchAll(/\b(?:BEFORE|AFTER)\s+[A-Z ,]+?\s+ON (?!public\.%I\b)(?:public\.)?(\w+)/gi)].map(m => m[1]),
  ];
  assert.ok(targets.length >= 100, `non-vacuous: only ${targets.length} targets found`);
  assert.deepEqual(targets.filter(t => !t.startsWith('ga_')), []);
});

test('the money, the dates and the composite keys follow the core\'s conventions', () => {
  // every NUMERIC(18,2) column refuses NaN, which is greater than every number and so passes `> 0`
  const money = [...ext.matchAll(/\n\s+(\w+) NUMERIC\(18,2\)([^\n]*)/g)];
  assert.ok(money.length >= 20, `non-vacuous: ${money.length} money columns`);
  for (const [, col, rest] of money) assert.match(rest, new RegExp(`${col} <> 'NaN'::numeric`), col);
  // every date-like column is TEXT with the YYYY-MM-DD CHECK (a TEXT[] such as required_on is a list, not a date)
  const dates = [...ext.matchAll(/\n\s+(\w+_(?:date|on|from|to)) TEXT(?!\[)([^\n]*)/g)];
  assert.ok(dates.length >= 18, `non-vacuous: ${dates.length} date columns`);
  for (const [, col, rest] of dates) assert.match(rest, /\^\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}\$/, col);
  // the rows that must stay in their parent's book point at the parent's (id, book_id)
  for (const [name, def] of [
    ['ga_voucher_taxes_voucher_book_fk', 'FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)'],
    ['ga_bills_ledger_book_fk', 'FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)'],
    ['ga_bank_accounts_ledger_book_fk', 'FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)'],
    ['ga_dimension_values_dimension_book_fk', 'FOREIGN KEY (dimension_id, book_id) REFERENCES ga_dimensions (id, book_id)'],
    ['ga_links_document_book_fk', 'FOREIGN KEY (document_id, book_id) REFERENCES ga_documents (id, book_id)'],
  ]) assert.ok(ext.includes(`CONSTRAINT ${name} ${def}`), name);
  // the rules of §6.2 that are CHECKs: an active rule was reviewed, "filed_confirmed" only by an integration
  assert.match(ext, /CONSTRAINT ga_tax_rules_active_reviewed CHECK \(status <> 'active' OR reviewed_by_id IS NOT NULL\)/);
  assert.match(ext, /CONSTRAINT ga_compliance_items_confirmed_by_integration CHECK \(status <> 'filed_confirmed' OR confirmed_by_integration IS NOT NULL\)/);
  assert.match(ext, /CREATE UNIQUE INDEX IF NOT EXISTS ga_vouchers_one_live_source_key ON ga_vouchers \(book_id, source_type, source_key\)\s+WHERE source_key IS NOT NULL AND status IN \('submitted', 'posted'\) AND reversed_by_id IS NULL AND reversal_of_id IS NULL;/);
  assert.match(ext, /ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS replaces_voucher_id INTEGER REFERENCES ga_vouchers\(id\);/);
  assert.match(ext, /CREATE INDEX IF NOT EXISTS idx_ga_voucher_lines_dims ON ga_voucher_lines USING gin \(dims\);/);
});

test('the two new hard stops: shaped like the core\'s, and every code they raise has a sentence the app maps to a 409', () => {
  for (const name of ['ga_voucher_tax_guard', 'ga_comment_guard']) {
    const body = ext.match(new RegExp(`create or replace function ${name}\\(\\)([\\s\\S]*?)\\n\\$\\$;`))?.[1] ?? '';
    assert.match(body, /^\s*returns trigger\s+language plpgsql\s+set search_path = ''\s+as \$\$/, name);
    assert.doesNotMatch(body, /\b(?:from|join|update|into|table)\s+(?!public\.)ga_\w+/i, `${name} names a table without public.`);
  }
  assert.match(ext, /create or replace trigger ga_voucher_tax_guard before insert or update or delete on ga_voucher_taxes\s+for each row execute function ga_voucher_tax_guard\(\);/);
  assert.match(ext, /create or replace trigger ga_comment_guard before update or delete on ga_comments\s+for each row execute function ga_comment_guard\(\);/);
  for (const table of ['ga_voucher_taxes', 'ga_comments']) {
    assert.match(ext, new RegExp(`create or replace trigger ga_no_truncate before truncate on ${table}\\s+for each statement execute function ga_no_truncate\\(\\);`), table);
  }
  const raises = ext.match(/\braise\s+exception\b/gi) ?? [];
  const shaped = [...ext.matchAll(/\braise exception using\s+message = [\s\S]*?,\s+detail = '(GA_[A-Z_]+)',\s+errcode = 'P0001';/gi)];
  assert.equal(raises.length, 2);
  assert.equal(shaped.length, raises.length);
  for (const code of new Set(shaped.map(m => m[1]))) {
    assert.ok(Object.hasOwn(GA_SENTENCES, code), `${code} has a sentence`);
    const e = gaMapDbError(Object.assign(new Error('x'), { code: 'P0001', detail: code }));
    assert.deepEqual([e.status, e.body.code, e.message], [409, code, GA_SENTENCES[code]]);
  }
  // the Foundation's composite keys and unique indexes are mapped by name too
  for (const fk of ['ga_voucher_taxes_voucher_book_fk', 'ga_bills_ledger_book_fk', 'ga_bank_accounts_ledger_book_fk',
    'ga_dimension_values_dimension_book_fk', 'ga_links_document_book_fk']) {
    const e = gaMapDbError(Object.assign(new Error('x'), { code: '23503', constraint: fk, detail: 'Key (x)=(1) is not present in table "y".' }));
    assert.deepEqual([e.status, e.body.code], [409, 'GA_WRONG_BOOK'], fk);
  }
  assert.equal(gaMapDbError(Object.assign(new Error('x'), { code: '23505', constraint: 'ga_vouchers_one_live_source_key' })).body.code, 'GA_SOURCE_POSTED');
});

test('the slice migrations: each its slice\'s, never applied anywhere but here, idempotent, replayed by db.js right after the extensions in name order', () => {
  const files = readdirSync(MIGRATIONS);
  for (const file of SLICES) {
    assert.ok(files.includes(file), file);
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    assert.match(sql, /^-- GENERAL ACCOUNTING — /, `${file}: the standard header`);
    assert.match(sql, /NOT applied to any remote database/, `${file}: says it is the local preview's`);
    // a replay at every boot is a no-op: what it makes, it makes only if it is not there, and it never drops or empties a table
    const code = sql.replace(/--[^\n]*/g, '');
    for (const m of code.matchAll(/\bcreate\s+(?:unique\s+)?(table|index)\s+(?!if\s+not\s+exists)\S+/gi)) assert.fail(`${file}: ${m[0]} without IF NOT EXISTS`);
    for (const m of code.matchAll(/\badd\s+column\s+(?!if\s+not\s+exists)\S+/gi)) assert.fail(`${file}: ${m[0]} without IF NOT EXISTS`);
    assert.doesNotMatch(code, /^\s*(drop\s+table|truncate)\b/im, `${file}: drops and empties nothing`);
  }
  assert.deepEqual([...SLICES].sort(), SLICES, 'their names sort in the order the design lists them');
  assert.ok(EXT_FILE < SLICES[0]);
  // db.js replays the extensions and then every slice migration, in that order (and the tables they make are known to data-tables.js)
  const db = noComments(read('./db.js'));
  assert.deepEqual([...db.matchAll(/gaMigrationSql\('(202611\d+_ga_[a-z_]+\.sql)'\)/g)].map(m => m[1]), [EXT_FILE, ...SLICES]);
  const init = db.slice(db.indexOf('export async function init()'), db.indexOf('async function initErpSchema()'));
  assert.ok(init.indexOf(`gaMigrationSql('${SLICES[SLICES.length - 1]}')`) < init.lastIndexOf('await readCatalogue();'), 'the catalogue is read again after the last');
});

// ── The routers ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the slice routers: each its slice\'s Express Router, every route under /general-accounting/, mounted right after the module\'s own, in order', async () => {
  for (const name of ROUTERS) {
    const text = read(`./routes/${name}.js`);
    assert.match(text, /^\/\/ General Accounting — /, name);
    assert.match(text, /^const r = Router\(\);$/m, name);
    assert.match(text, /^export default r;$/m, name);
    const { default: router } = await import(`./routes/${name}.js`);
    assert.ok(Array.isArray(router.stack), `${name} is a Router`);
    assert.ok(router.stack.length > 0, `${name} serves its slice's routes`);
    for (const layer of router.stack) assert.match(layer.route?.path ?? '', /^\/general-accounting\//, `${name}: ${layer.route?.path}`);
  }
  const app = read('./app.js').replace(/^[ \t]*\/\/.*$/gm, '');
  ROUTER_NAMES.forEach((name, i) => assert.match(app, new RegExp(`^import ${name} from '\\./routes/${ROUTERS[i]}\\.js';$`, 'm'), name));
  const mounts = ["app.use('/api', general_accounting);", ...ROUTER_NAMES.map(name => `app.use('/api', ${name});`), 'app.use((err, _req, res, _next) => {'];
  const at = mounts.map(m => { assert.ok(app.includes(m), m); return app.indexOf(m); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'the module\'s router, the slices\' in order, then the error handler');
  // and as Express was handed them: the slices' routers straight after the one that answers /general-accounting/me
  const { default: built } = await import('./app.js');
  const stack = built._router.stack;
  const core = stack.findIndex(layer => layer.name === 'router' && layer.handle.stack.some(l => l.route?.path === '/general-accounting/me'));
  assert.ok(core > 0);
  const after = stack.slice(core + 1, core + 1 + ROUTERS.length);
  assert.ok(after.every(layer => layer.name === 'router' && layer.handle.stack.every(l => /^\/general-accounting\//.test(l.route?.path ?? ''))),
    `the ${ROUTERS.length} slice routers follow it`);
});

test('the file routes of the slices take 25 MB of JSON; every other General Accounting route keeps the standard ceiling', async () => {
  const { default: app } = await import('./app.js');
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, size) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ blob: 'x'.repeat(size) }) }).then(r => r.status);
    const MB = 1024 * 1024;
    // a body the parser takes goes on to the login check (401, no token); one it refuses is a 413 before it
    for (const path of ['/api/general-accounting/documents', '/api/general-accounting/documents/12/extract', '/api/general-accounting/intake',
      '/api/general-accounting/bank-statements/import', '/api/general-accounting/migration/tally']) {
      assert.equal(await post(path, 2 * MB), 401, `${path} takes 2 MB`);
    }
    assert.equal(await post('/api/general-accounting/documents', 24 * MB), 401, '24 MB is under the ceiling');
    assert.equal(await post('/api/general-accounting/documents', 26 * MB), 413, '26 MB is over it');
    for (const path of ['/api/general-accounting/vouchers', '/api/general-accounting/documentsX', '/api/general-accounting/my-documents',
      '/api/general-accounting/imports/4/build-opening']) {
      assert.equal(await post(path, 2 * MB), 413, `${path} keeps its own ceiling`);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('reverse and re-enter is a minting POST the client joins on a double-click, and matches its own URL only', () => {
  assert.ok(MINTING_POSTS.includes('/general-accounting/vouchers/:id/reverse-replace'));
  assert.equal(mintsNumber('/general-accounting/vouchers/12/reverse-replace'), true);
  assert.equal(mintsNumber('/general-accounting/vouchers/12/reverse-replace/x'), false);
  const routes = read('./routes/general-accounting.js');
  const block = routes.slice(routes.indexOf("r.post('/general-accounting/vouchers/:id/reverse-replace'"));
  assert.ok(block.length > 200, 'non-vacuous: the route is where this pin looks for it');
  const route = block.slice(0, block.indexOf('\n});\n') + 4);
  const steps = ['gaVoucherBookOf(req)', "gaRequire(req, 'enter', bookId)", 'tx((qc, oc) => gaReverseReplace(qc, oc, id, actor,', '} catch (e) { next(gaMapDbError(e)); }'];
  const at = steps.map(step => { assert.ok(route.includes(step), step); return route.indexOf(step); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'seen, allowed, then the transaction');
  // the vouchers list and one voucher take a scoped grant; nothing else in the router does
  assert.equal((noComments(routes).match(/scoped: 'allow'/g) || []).length, 2);
  assert.match(routes, /gaListVouchers\(req, \{ scoped: 'allow' \}\)/);
  assert.match(routes, /gaVoucherView\(req\.params\.id, req, \{ scoped: 'allow' \}\)/);
});

// ── Lines, tax rows, allocation plans ──────────────────────────────────────────────────────────────────────────────

test('gaCleanLines: a line\'s dims are { dimension id: value id }, kept with the ids written plainly; anything else is a 400', () => {
  const line = extra => ({ ledger_id: 1, debit_paise: 100, ...extra });
  assert.deepEqual(gaCleanLines([line({ dims: { 4: 17, 9: '23' } })]).lines[0].dims, { 4: 17, 9: 23 });
  assert.deepEqual(gaCleanLines([line({ dims: { 4: 17 } })]).lines[0].dims, { 4: 17 });
  for (const none of [undefined, null, {}]) assert.deepEqual(gaCleanLines([line({ dims: none })]).lines[0].dims, {}, String(none));
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [String(i + 1), i + 1]));
  assert.equal(Object.keys(gaCleanLines([line({ dims: many })]).lines[0].dims).length, 20, 'twenty dimensions on a line');
  for (const bad of [[17], 'x', 7, true, { dept: 3 }, { '07': 3 }, { 4: 0 }, { 4: -1 }, { 4: 1.5 }, { 4: 'abc' }, { 4: null }, { 0: 3 },
    { 4: [3] }, { 4: { id: 3 } }, { [String(2 ** 31)]: 1 }, { ...many, 21: 1 }]) {
    assert.throws(() => gaCleanLines([line({}), line({ dims: bad })]), refusal(400, 'GA_BAD_INPUT', 'lines[1].dims'), JSON.stringify(bad));
  }
});

test('gaCleanTaxes: the table\'s fields with money in paise, a typed rate, a real GSTIN and PAN, a line of the voucher', () => {
  const first14 = '03AAAPZ1234C1Z';
  const gstin = first14 + gaGstinCheckChar(first14);
  const [row] = gaCleanTaxes([{
    line_no: 2, tax_kind: 'gst', direction: 'outward', rule_id: 7, rule_key: ' IN.GST.RATE.4819 ', hsn_sac: '481910', taxable_value_paise: 100000,
    rate: 5, cgst_paise: 2500, sgst_paise: 2500, place_of_supply: '03', supply_type: 'b2b', party_gstin: gstin.toLowerCase(),
  }], 3);
  assert.deepEqual(row, {
    line_no: 2, tax_kind: 'gst', direction: 'outward', rule_id: 7, rule_key: 'IN.GST.RATE.4819', section_code: null, hsn_sac: '481910',
    description: null, taxable_value: 100000, cgst: 2500, sgst: 2500, igst: 0, cess: 0, withheld: 0, rate: '5.0000', place_of_supply: '03',
    supply_type: 'b2b', party_gstin: gstin, party_pan: null, deductee_kind: null, reverse_charge: false, itc_eligibility: 'not_applicable',
  });
  const [tds] = gaCleanTaxes([{ tax_kind: 'tds', direction: 'payable', section_code: '393(1) 6(i)', taxable_value_paise: 5000000, rate: '2',
    withheld_paise: 100000, party_pan: 'aaapz1234c', deductee_kind: 'individual_huf' }], 2);
  assert.deepEqual([tds.line_no, tds.withheld, tds.rate, tds.party_pan, tds.deductee_kind], [null, 100000, '2.0000', 'AAAPZ1234C', 'individual_huf']);
  assert.deepEqual(gaCleanTaxes(undefined, 2), []);
  assert.deepEqual(gaCleanTaxes(null, 2), []);
  const ok = { tax_kind: 'gst', direction: 'inward' };
  for (const [bad, field] of [
    [{ ...ok, tax_kind: 'vat' }, 'taxes[0].tax_kind'], [{ direction: 'inward' }, 'taxes[0].tax_kind'], [{ tax_kind: 'gst' }, 'taxes[0].direction'],
    [{ ...ok, line_no: 3 }, 'taxes[0].line_no'], [{ ...ok, line_no: 0 }, 'taxes[0].line_no'], [{ ...ok, line_no: '1' }, 'taxes[0].line_no'],
    [{ ...ok, rate: '18.12345' }, 'taxes[0].rate'], [{ ...ok, place_of_supply: '3' }, 'taxes[0].place_of_supply'],
    [{ ...ok, party_gstin: `${first14}0` }, 'taxes[0].party_gstin'], [{ ...ok, party_pan: 'AAAPZ1234' }, 'taxes[0].party_pan'],
    [{ ...ok, supply_type: 'retail' }, 'taxes[0].supply_type'], [{ ...ok, deductee_kind: 'trust' }, 'taxes[0].deductee_kind'],
    [{ ...ok, itc_eligibility: 'maybe' }, 'taxes[0].itc_eligibility'], [{ ...ok, reverse_charge: 'yes' }, 'taxes[0].reverse_charge'],
    [{ ...ok, rule_id: 'seven' }, 'taxes[0].rule_id'], [{ ...ok, hsn_sac: 'x'.repeat(21) }, 'taxes[0].hsn_sac'],
  ]) assert.throws(() => gaCleanTaxes([bad], 2), refusal(400, 'GA_BAD_INPUT', field), JSON.stringify(bad));
  for (const money of ['taxable_value_paise', 'cgst_paise', 'withheld_paise']) {
    for (const v of [-1, 1.5, '100', NaN]) assert.throws(() => gaCleanTaxes([{ ...ok, [money]: v }], 2), refusal(400, 'GA_BAD_AMOUNT', `taxes[0].${money}`), `${money} ${v}`);
  }
  assert.throws(() => gaCleanTaxes('rows', 2), refusal(400, 'GA_BAD_INPUT', 'taxes'));
  assert.throws(() => gaCleanTaxes(Array(201).fill(ok), 2), refusal(400, 'GA_BAD_INPUT', 'taxes'));
});

test('gaAllocationPlanOf: none, auto, or the bills picked once each with whole paise', () => {
  assert.equal(gaAllocationPlanOf(undefined), null);
  assert.equal(gaAllocationPlanOf(null), null);
  assert.deepEqual(gaAllocationPlanOf({ mode: 'auto', bills: [1] }), { mode: 'auto' });
  assert.deepEqual(gaAllocationPlanOf({ mode: 'pick', bills: [{ bill_id: 4, amount_paise: 500 }, { bill_id: '7', amount_paise: 1 }] }),
    { mode: 'pick', bills: [{ bill_id: 4, amount_paise: 500 }, { bill_id: 7, amount_paise: 1 }] });
  for (const bad of [{}, { mode: 'oldest' }, { mode: 'pick' }, { mode: 'pick', bills: [] }, { mode: 'pick', bills: [{ bill_id: 0, amount_paise: 1 }] },
    { mode: 'pick', bills: [{ bill_id: 4, amount_paise: 1 }, { bill_id: 4, amount_paise: 2 }] }, [], 'auto']) {
    assert.throws(() => gaAllocationPlanOf(bad), refusal(400, 'GA_BAD_INPUT', 'allocation_plan'), JSON.stringify(bad));
  }
  for (const amount of [0, -5, 1.5, '5']) {
    assert.throws(() => gaAllocationPlanOf({ mode: 'pick', bills: [{ bill_id: 4, amount_paise: amount }] }), refusal(400, 'GA_BAD_AMOUNT', 'allocation_plan'));
  }
});

// ── Who may: a grant's scope ───────────────────────────────────────────────────────────────────────────────────────

test('gaScopeOf: no values is no limit; values are ids, once each, in order; a scope that cannot be read stays a limit', () => {
  for (const none of [{}, null, undefined, { dimension_values: [] }, { dimension_values: null }, { other: 1 }]) {
    assert.deepEqual(gaScopeOf(none), {}, JSON.stringify(none));
    assert.equal(gaIsScoped({ scope: gaScopeOf(none) }), false, JSON.stringify(none));
  }
  assert.deepEqual(gaScopeOf({ dimension_values: [9, '3', 3, 12] }), { dimension_values: [3, 9, 12] });
  assert.equal(gaIsScoped({ scope: gaScopeOf({ dimension_values: [3] }) }), true);
  // fail closed: an unreadable list keeps what it can read, and a list of nothing readable limits to nothing
  assert.deepEqual(gaScopeOf({ dimension_values: [3, 'x', -1, 1.5, null] }), { dimension_values: [3] });
  for (const odd of [{ dimension_values: ['x'] }, { dimension_values: 'all' }, { dimension_values: 7 }, { dimension_values: { 3: true } }]) {
    const scope = gaScopeOf(odd);
    assert.deepEqual(scope, { dimension_values: [] }, JSON.stringify(odd));
    assert.equal(gaIsScoped({ scope }), true, `${JSON.stringify(odd)} is still a limit`);
  }
  assert.ok(Object.isFrozen(gaScopeOf({ dimension_values: [3] })) && Object.isFrozen(gaScopeOf({ dimension_values: [3] }).dimension_values));
});

test('ga-access: an expired grant is not read, a scoped one is refused unless the route allows it, and approvers are whoever holds approve', () => {
  const access = noComments(read('./ga-access.js'));
  assert.match(access, /WHERE user_id = \$1 AND \(expires_on IS NULL OR expires_on >= \$2\)`, \[id, plantDateStr\(\)\]/);
  assert.match(access, /export async function gaRequire\(req, cap, bookId, \{ scoped = 'refuse' \} = \{\}\)/);
  assert.match(access, /if \(gaIsScoped\(grant\) && !takesScoped\) throw gaError\(403, 'GA_FORBIDDEN', GA_SCOPED_REFUSAL\);/);
  assert.match(access, /a\.roles && \$2::text\[\]/, 'approve is held by approver and owner');
  assert.match(access, /gaRolesWith\('approve'\), plantDateStr\(\)\]/);
});

// ── The post hooks ─────────────────────────────────────────────────────────────────────────────────────────────────

test('the post hooks: the Foundation\'s signatures, filled by the receivables slice and, on a reversal, the integrations slice too', async () => {
  assert.equal(gaAfterPost.length, 5);
  assert.equal(gaAfterReverse.length, 5);
  assert.equal(await gaAfterPost(), undefined, 'handed nothing, it does nothing');
  assert.equal(await gaAfterReverse(), undefined);
  const hooks = noComments(read('./ga-post-hooks.js'));
  assert.match(hooks, /^export async function gaAfterPost\(qc, oc, voucher, lines, actor\) \{\n {2}if \(voucher == null [^\n]*return;\n {2}await gaArapOnPost\(qc, oc, voucher, lines, actor\);\n\}$/m);
  assert.match(hooks, new RegExp(['^export async function gaAfterReverse\\(qc, oc, originalId, reversal, actor\\) \\{',
    ' {2}if \\(originalId == null \\|\\| reversal == null\\) return;',
    ' {2}await gaArapOnReverse\\(qc, oc, originalId, reversal, actor\\);',
    " {2}const \\{ gaIntAfterReverse \\} = await import\\('\\./ga-integrations\\.js'\\);",
    ' {2}await gaIntAfterReverse\\(qc, oc, originalId, reversal\\);',
    '\\}$'].join('\\n'), 'm'), 'the ERP document\'s link of the entry reversed is settled in the same transaction');
});

test('gaPostLocked calls a hook in its own transaction once the voucher is posted and logged: a reversal gaAfterReverse, anything else gaAfterPost', () => {
  const source = noComments(read('./ga-vouchers.js'));
  const head = source.search(/^export async function gaPostLocked\(/m);
  const body = source.slice(head, source.indexOf('\n}\n', head));
  const at = {
    posted: body.search(/SET status = 'posted'/),
    marked: body.search(/SET reversed_by_id = \$1/),
    logged: body.search(/action: 'post'/),
    reverse: body.search(/if \(v\.reversal_of_id != null\) await gaAfterReverse\(qc, oc, v\.reversal_of_id, posted, actor\);/),
    post: body.search(/else await gaAfterPost\(qc, oc, posted, lines, actor\);/),
    returned: body.search(/return posted;/),
  };
  for (const [step, i] of Object.entries(at)) assert.ok(i >= 0, step);
  assert.ok(at.posted < at.marked && at.marked < at.logged && at.logged < at.reverse && at.reverse < at.post && at.post < at.returned);
  assert.match(source, /^import \{ gaAfterPost, gaAfterReverse \} from '\.\/ga-post-hooks\.js';$/m);
});

// ── The client shell ───────────────────────────────────────────────────────────────────────────────────────────────

// The bar and the shell's routes moved to the S9 slice with the master design (2026-11-20 §6): the Gateway is the module's own page and the
// Overview moved to /general-accounting/overview. These pins follow that contract; ga-shell.test.js holds the rest of it.
test('the in-module bar: the Gateway and the pages of the design, in its order, each with a route of the shell\'s contract', () => {
  assert.deepEqual(GA_NAV.map(i => i.label), ['Gateway', 'Overview', 'Vouchers', 'Receivables', 'Payables', 'Banking', 'Reports', 'Compliance',
    'Assets', 'Planning', 'Inbox', 'Integrations', 'Migration', 'My work', 'Setup']);
  for (const item of GA_NAV) assert.ok(gaRouteOf(gaNavPath(item.key)), `${item.label} has a route`);
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.match(shell, /\{GA_ROUTES\.map\(route => \(route\.path === ''/, 'the shell draws one route per entry of the contract');
  assert.equal(gaNavPath('gateway'), GA_BASE);
  assert.equal(gaNavPath('overview'), '/general-accounting/overview');
  assert.equal(gaNavPath('my-work'), '/general-accounting/my-work');
  assert.equal(gaNavPath('nonsense'), null);
  for (const [path, key] of [['/general-accounting', 'gateway'], ['/general-accounting/', 'gateway'], ['/general-accounting/overview', 'overview'],
    ['/general-accounting/vouchers', 'vouchers'], ['/general-accounting/vouchers/12/print', 'vouchers'], ['/general-accounting/reports/ledger', 'reports'],
    ['/general-accounting/setup/access', 'setup'], ['/general-accounting/setup/data-export', 'setup'], ['/general-accounting/my-work', 'my-work'],
    ['/general-accounting/banking', 'banking'], ['/general-accounting/assets/register', 'assets']]) {
    assert.equal(gaNavKey(path), key, path);
  }
  for (const outside of ['/finance', '/general-accountingx', '/general-accounting/nowhere', '', null]) assert.equal(gaNavKey(outside), null, String(outside));
});

test('GaNav: the slim row, moved by react-router, hidden on paper, and drawn by the shell over every page', () => {
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  assert.match(nav, /import \{ useLocation, useNavigate \} from 'react-router-dom';/);
  assert.match(nav, /<nav aria-label="General Accounting" className="no-print/);
  assert.match(nav, /if \(to && to !== current\) navigate\(to\);/, 'a press on the page on show goes nowhere');
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  // the bar is the screen stack's (shell/GaScreens.jsx): the shell draws the stack after the book switch, and the stack draws the bar
  // first, then the progress line, then the screens
  const screens = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  assert.ok(shell.indexOf('<GaScreens key={book.id}') > shell.indexOf('<BookSwitch'), 'the stack comes after the book switch');
  const drawn = ['<GaNav path={gaBarPath(list)} />', '<SwitchLine', '<Screen key={item.id}'].map(t => screens.indexOf(t));
  assert.ok(drawn.every(i => i >= 0), JSON.stringify(drawn));
  assert.deepEqual(drawn, [...drawn].sort((a, b) => a - b), 'drawn between the book switch and the pages');
  assert.ok(!/<GaNav\b/.test(shell), 'the shell no longer draws the bar itself');
  // a link made before the Vouchers page moved lands on it, with its query
  assert.match(shell, /if \(\/\[\?&\]\(voucher\|tab\)=\/\.test\(search\)\) return <Navigate to=\{`\/general-accounting\/vouchers\$\{search\}`\} replace \/>;/);
  assert.match(shell, /if \(route\.path === ''\) return <Home Page=\{Page\} \{\.\.\.props\} \/>;/, 'the module\'s own page is the Gateway, through Home');
  assert.match(shell, /<Route key="index" index element=\{screenOf\(route, props\)\} \/>/);
  const at = path => GA_ROUTES.findIndex(r => r.path === path);
  assert.ok(at('setup/data-export') >= 0 && at('setup/data-export') < at('setup/*'), 'Data export is routed ahead of Setup');
  assert.equal(GA_ROUTES.find(r => r.path === 'setup/data-export').page, 'DataExport');
});

// Every page the Foundation once drew as a stub (PageStub, "what it will hold") is its slice's screen now: a default export taking the
// shell's props, and no stub left on any page.
test('every page of the route contract is its slice\'s screen: a default export of the shell\'s props, and no page is a stub any more', () => {
  for (const page of ['Overview', 'Receivables', 'Payables', 'Banking', 'Compliance', 'Planning', 'Inbox', 'Integrations', 'Migration', 'MyWork', 'DataExport',
    'Assets', 'Consolidation']) {
    const text = noComments(client(`pages/general-accounting/${page}.jsx`));
    assert.match(text, new RegExp(`^export default function ${page}\\(\\{[^}]*\\bbook\\b[^}]*\\}\\) \\{`, 'm'), `${page}: a default export given the book`);
    assert.doesNotMatch(text, /<PageStub\b|PageStub\.jsx/, `${page} is no stub`);
  }
  const pages = readdirSync(new URL('../../client/src/pages/general-accounting/', import.meta.url)).filter(f => f.endsWith('.jsx'));
  for (const f of pages) assert.doesNotMatch(noComments(client(`pages/general-accounting/${f}`)), /<PageStub\b/, f);
});

test('RecordPanel: { book, entity, entityId }, drawn in VoucherDetail for the voucher in its own book', () => {
  const panel = noComments(client('components/general-accounting/RecordPanel.jsx'));
  assert.match(panel, /^export default function RecordPanel\(\{ book, entity, entityId \}\) \{/m);
  assert.doesNotMatch(panel, /\bapi\b|fetch\(/, 'a stub asks for nothing');
  const detail = noComments(client('components/general-accounting/VoucherDetail.jsx'));
  assert.match(detail, /import RecordPanel from '\.\/RecordPanel\.jsx';/);
  assert.match(detail, /<RecordPanel book=\{own \?\? book\} entity="voucher" entityId=\{v\.id\} \/>/);
});

test('VoucherDetail: Reverse and re-enter is offered by the view\'s can, asks its date and reason in the reverse dialog, and says the trail both ways', () => {
  const detail = noComments(client('components/general-accounting/VoucherDetail.jsx'));
  assert.match(detail, /\{can\.reverse_replace && <Button [^>]*onClick=\{\(\) => setDialog\('reverse-replace'\)\}[^>]*>[\s\S]*?Reverse and re-enter<\/Button>\}/);
  assert.match(detail, /function ReverseDialog\(\{ voucher, replace = false, onClose, onDone, onFailed \}\)/);
  assert.match(detail, /api\.post\(`\/general-accounting\/vouchers\/\$\{voucher\.id\}\/\$\{replace \? 'reverse-replace' : 'reverse'\}`, \{ date, reason: reason\.trim\(\) \}\)/);
  assert.match(detail, /\{dialog === 'reverse-replace' && <ReverseDialog replace voucher=\{v\} onClose=\{\(\) => setDialog\(null\)\} onDone=\{reentered\} onFailed=\{load\} \/>\}/);
  assert.match(detail, /onOpen\?\.\(replacement\.id\)/, 'the copy opens, to be corrected and submitted');
  assert.match(detail, /\{v\.replaces && \(/);
  assert.match(detail, /onOpen\?\.\(v\.replaces\.id\)/);
  assert.match(detail, /\{v\.replaced_by && \(/);
  assert.match(detail, /onOpen\?\.\(v\.replaced_by\.id\)/);
  // the history's words are the activity log's (setup.js), the re-entry's among them
  assert.match(detail, /const ACTION_LABEL = action => gaActionLabel\('voucher', action\);/);
  assert.match(noComments(client('lib/general-accounting/setup.js')), /reenter: 'Reversed and re-entered'/);
});

test('every link to the Vouchers page names it: /general-accounting/vouchers, never the module\'s own page with a voucher in the query', () => {
  const files = [];
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(new URL(`${e.name}/`, dir));
      else if (/\.jsx?$/.test(e.name)) files.push(new URL(e.name, dir));
    }
  };
  walk(new URL('../../client/src/', import.meta.url));
  walk(new URL('./', import.meta.url));
  const offenders = files.filter(f => !/\.test\.js$/.test(f.pathname))
    .filter(f => /['"`]\/general-accounting\?/.test(noComments(readFileSync(f, 'utf8'))))
    .map(f => f.pathname.split('/').slice(-3).join('/'));
  assert.deepEqual(offenders, []);
  assert.match(read('./ga-vouchers.js'), /link: `\/general-accounting\/vouchers\?tab=approvals&voucher=\$\{v\.id\}`/);
});

test('the sidebar is the module\'s doors (the Gateway and the dashboard first), and the tablet rail has a short word for each', () => {
  const layout = client('components/AppLayout.jsx');
  const group = layout.slice(layout.indexOf("group: 'General Accounting'"), layout.indexOf("group: 'Admin'"));
  assert.deepEqual([...group.matchAll(/label: '([^']+)', to: '([^']+)'/g)].map(m => [m[1], m[2]]), [
    ['GA Gateway', '/general-accounting'], ['GA Overview', '/general-accounting/overview'], ['GA Vouchers', '/general-accounting/vouchers'],
    ['GA Reports', '/general-accounting/reports'], ['GA Setup', '/general-accounting/setup'],
  ]);
  assert.match(group, /label: 'GA Gateway', to: '\/general-accounting', end: true/);
  for (const [path, word] of [['/general-accounting', 'GA Home'], ['/general-accounting/overview', 'GA Dash'], ['/general-accounting/vouchers', 'GA Vchrs'],
    ['/general-accounting/reports', 'GA Rpts'], ['/general-accounting/setup', 'GA Setup']]) {
    assert.ok(layout.includes(`'${path}': '${word}'`), path);
    assert.ok(word.length <= 9, `${word} fits a rail slot`);
  }
});

// ── The stakeholder logins ─────────────────────────────────────────────────────────────────────────────────────────

test('ga-dev.mjs: a demo login for every stakeholder, with invented @ga.dev addresses and the roles of design §8.0 item 10', () => {
  const dev = read('../ga-dev.mjs');
  const login = (key, email) => assert.match(dev, new RegExp(`^ {2}${key}: +\\{ email: '${email.replace('.', '\\.')}'`, 'm'), key);
  for (const [key, email] of [['md', 'md@ga.dev'], ['acct', 'acct@ga.dev'], ['staff', 'staff@ga.dev'], ['depthead', 'depthead@ga.dev'],
    ['auditor', 'auditor@ga.dev'], ['ca', 'ca@ga.dev'], ['plant', 'plant@ga.dev']]) login(key, email);
  const grant = (key, roles, extra = '') => assert.match(dev,
    new RegExp(`\\{ email: LOGINS\\.${key}\\.email, +roles: \\[${roles.map(r => `'${r}'`).join(', ')}\\], +books: \\['CI', 'DP'\\]${extra} \\}`), key);
  grant('md', ['owner', 'approver', 'admin']);
  grant('acct', ['accountant']);
  grant('staff', ['finance_staff']);
  grant('depthead', ['department_head']);
  grant('auditor', ['auditor']);
  grant('ca', ['advisor'], ", title: 'External CA'");
  assert.doesNotMatch(dev, /LOGINS\.plant\.email, +roles/, 'plant holds no grant');
  assert.doesNotMatch(dev, /@(?!ga\.dev)[a-z0-9-]+\.[a-z]{2,}/i, 'no address but an invented @ga.dev one');
});

test('the harness: the six logins as they were, and the three stakeholders only for a boot that asks for them', () => {
  assert.deepEqual(Object.keys(GA_TEST_USERS), ['md', 'acct', 'appr2', 'viewer', 'dpOnly', 'plant']);
  assert.equal(GA_TEST_GRANTS.length, 5);
  assert.deepEqual(Object.keys(GA_STAKEHOLDER_USERS), ['staff', 'auditor', 'ca']);
  assert.deepEqual(GA_STAKEHOLDER_GRANTS.map(g => [g.email, g.roles, g.books, g.title ?? null]), [
    ['staff@ga.test', ['finance_staff'], ['CI'], null], ['auditor@ga.test', ['auditor'], ['CI'], null], ['ca@ga.test', ['advisor'], ['CI'], 'External CA'],
  ]);
  const harness = read('./ga-pg-harness.js');
  // booksBegin (the Tally items tests, plan 2026-11-27 Task 1): a boot may ask for another first day of the books; without it, gaSetupBooks's own
  assert.match(harness, /export async function gaBootPg\(label, \{ setup = true, stakeholders = false, booksBegin = null \} = \{\}\)/);
  assert.match(harness, /const grants = stakeholders \? \[\.\.\.GA_TEST_GRANTS, \.\.\.GA_STAKEHOLDER_GRANTS\] : GA_TEST_GRANTS;/);
  assert.match(harness, /gaSetupBooks\(qc, oc, booksBegin \? \{ grants, booksBegin \} : \{ grants \}\)/);
});

test('the tax rule areas the DB helper takes are the table\'s, and it reads active rules only', () => {
  const areas = /area TEXT NOT NULL CHECK \(area IN \(([^)]+)\)\)/.exec(ext);
  assert.deepEqual([...areas[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]), [...GA_TAX_AREAS]);
  assert.match(read('./ga-tax-rules.js'), /WHERE book_id = \$1 AND status = 'active'/);
});
