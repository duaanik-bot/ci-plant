// General Accounting — GSTN's HSN/SAC list on a real database (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md
// §D, plan Task 3). Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-hsn-directory.test.js
//
// One boot for the file, in order: the first file checked (pending, every code to add) and applied; the same file again (up to date);
// a second file (a description changed, a code gone and kept inactive, a new code) and a third (the gone code back, another gone);
// one file waiting at a time (two presses at once, the same file again, a different one, the database's own backstop); the lookup
// (a code with its headings and the codes under it, words, an inactive code marked); who may; the audit rows; a download that fails
// and a file that is not GSTN's list, each changing nothing; and the tables' row-level security. The route scan at the end needs no
// database and runs in every `npm test`.
//
// GSTN is a fake here: global fetch is wrapped so the one address of GSTN's file answers with a workbook built in memory (invented
// descriptions), the app's own requests to 127.0.0.1 go through, and anything else fails the test. Nothing reaches the network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { gaBootPg } from './ga-pg-harness.js';
import { GA_HSN_SOURCE_URL, gaHsnCheck } from './ga-hsn-directory.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const ExcelJS = (await import('exceljs')).default;
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

let h, CI, DP;
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); return r.body; };
const count = async (sql, params = []) => (await h.db.one(sql, params)).n;

// ── The files: invented descriptions, codes shaped like GSTN's ─────────────────────────────────────────────────────

const GOODS_A = [
  ['48', 'Invented chapter of paper things (test)'],
  ['4819', 'Invented boxes and cartons (test)'],
  ['481910', 'Invented corrugated boxes (test)'],
  ['48191010', 'Invented corrugated cartons for tests'],
  ['48191090', 'Invented other corrugated things (test)'],
  ['481920', 'Invented folding cartons (test)'],
  ['4821', 'Invented printed labels (test)'],
  [30559, 'Invented code that lost its zero (test)'],
];
const SERVICES = [[99, 'Invented: every service (test)'], [9988, 'Invented manufacturing services (test)'], [998912, 'Invented printing services (test)']];
const without = (rows, c) => rows.filter(r => String(r[0]) !== c);
const renamed = (rows, c, text) => rows.map(r => (String(r[0]) === c ? [r[0], text] : r));
// B: 481920 renamed, 4821 gone, 4823 new. C: 4821 back, 48191090 gone.
const GOODS_B = [...renamed(without(GOODS_A, '4821'), '481920', 'Invented folding cartons, renamed (test)'), ['4823', 'Invented other articles of paper (test)']];
const GOODS_C = [...without(GOODS_B, '48191090'), ['4821', 'Invented printed labels (test)']];
async function workbook(goods, services = SERVICES, { sheet = 'HSN_MSTR' } = {}) {
  const wb = new ExcelJS.Workbook();
  const hsn = wb.addWorksheet(sheet);
  hsn.addRow(['HSN_CD', 'HSN_Description']);
  for (const row of goods) hsn.addRow(row);
  const sac = wb.addWorksheet('SAC_MSTR');
  sac.addRow(['SAC_CD', 'SAC_Description']);
  for (const row of services) sac.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
let FILE_A, FILE_B, FILE_C, FILE_D1, FILE_D2, FILE_D3, FILE_E1, FILE_E2, FILE_E3, FILE_F, NOT_GSTN;

// The fake GSTN: what it serves now, whether it is down, and how often it was asked.
const gstn = { file: null, fail: false, calls: 0, lastModified: 'Wed, 18 Nov 2026 13:14:25 GMT', etag: '"inv-a"' };
const realFetch = globalThis.fetch;
const check = (who = 'acct', book = () => CI) => h.call('POST', `/general-accounting/books/${book()}/hsn-directory/check`, {}, who);
const upload = (file, who = 'acct', book = () => CI) => h.call('POST', `/general-accounting/books/${book()}/hsn-directory/upload`,
  { file_name: 'HSN_SAC.xlsx', content_base64: file.toString('base64') }, who);
const apply = (id, who = 'acct') => h.call('POST', `/general-accounting/books/${CI}/hsn-directory/loads/${id}/apply`, {}, who);
const discard = (id, who = 'acct', body = {}) => h.call('POST', `/general-accounting/books/${CI}/hsn-directory/loads/${id}/discard`, body, who);
const status = (who = 'acct') => h.call('GET', `/general-accounting/books/${CI}/hsn-directory`, null, who);
const lookup = (q, who = 'acct', book = () => CI) => h.call('GET', `/general-accounting/hsn-directory?book=${book()}&q=${encodeURIComponent(q)}`, null, who);
const loadRow = id => h.db.one('SELECT * FROM ga_hsn_directory_loads WHERE id = $1', [id]);
const entry = c => h.db.one('SELECT code, kind, description, active, added_load_id, changed_load_id FROM ga_hsn_directory WHERE code = $1', [c]);
const pendingCount = () => count(`SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads WHERE status = 'pending'`);
// No file waiting: each one set aside through the API, as a person would.
async function clearWaiting() {
  for (const { id } of await h.db.q(`SELECT id FROM ga_hsn_directory_loads WHERE status = 'pending'`)) ok(await discard(id), 'set the waiting file aside');
}

// Two raw clients on the throwaway database, for checks that really overlap. The harness serves the app on ONE pool client (PG_POOL_MAX=1),
// so two requests through it never overlap; production can (two Vercel instances, one client each). Each side runs gaHsnCheck the way a
// route's tx() runs it, on a client of its own, and whether one waits for the other is asked of Postgres (pg_stat_activity), never of the
// clock — the pattern of ga-pg-race.test.js.
let c1, c2, pid2;
let ACCT, MD;                                  // actors, as a route hands them on
const clientQ = client => {
  const qc = async (text, params = []) => (await client.query(text, params)).rows;
  return { qc, oc: async (text, params = []) => (await qc(text, params))[0] ?? null };
};
// One route's transaction on a raw client: BEGIN, fn(qc, oc), COMMIT; ROLLBACK when anything throws.
async function inTx(client, fn) {
  const { qc, oc } = clientQ(client);
  await client.query('BEGIN');
  try {
    const result = await fn(qc, oc);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
}
// A transaction left open on a raw client: a request that has done everything but COMMIT. close(), in a finally, rolls back whatever a
// failed test left open.
async function opened(client) {
  const { qc, oc } = clientQ(client);
  await client.query('BEGIN');
  let live = true;
  return {
    qc, oc,
    commit: async () => { live = false; await client.query('COMMIT'); },
    close: async () => { if (live) { live = false; await client.query('ROLLBACK').catch(() => {}); } },
  };
}
// What a backend waits on once it waits for a lock ('advisory', or 'transactionid' / 'tuple' for another transaction's row or index
// entry), or null if it never does. Asked through the pool, outside any transaction.
async function lockWaitOf(pid) {
  for (let i = 0; i < 400; i++) {
    const row = await h.db.one('SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (row?.wait_event_type === 'Lock') return row.wait_event;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return null;
}

before(async () => {
  if (!ON) return;
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === GA_HSN_SOURCE_URL) {
      gstn.calls += 1;
      if (gstn.fail) throw new TypeError('fetch failed (invented: GSTN unreachable)');
      return new Response(gstn.file, { status: 200, headers: { 'last-modified': gstn.lastModified, etag: gstn.etag } });
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(href)) throw new Error(`a test reached for the network: ${href}`);
    return realFetch(url, init);
  };
  FILE_A = await workbook(GOODS_A);
  FILE_B = await workbook(GOODS_B);
  FILE_C = await workbook(GOODS_C);
  FILE_D1 = await workbook([...GOODS_C, ['4824', 'Invented first rival (test)']]);
  FILE_D2 = await workbook([...GOODS_C, ['4825', 'Invented second rival (test)']]);
  FILE_D3 = await workbook([...GOODS_C, ['4826', 'Invented third file (test)']]);
  FILE_E1 = await workbook([...GOODS_C, ['4827', 'Invented waiting file (test)']]);
  FILE_E2 = await workbook([...GOODS_C, ['4828', 'Invented newer file (test)']]);
  FILE_E3 = await workbook([...GOODS_C, ['4829', 'Invented file pressed twice (test)']]);
  FILE_F = await workbook([...GOODS_C, ['4830', 'Invented file checked from DP (test)']]);
  NOT_GSTN = await workbook(GOODS_A, SERVICES, { sheet: 'Sheet1' });
  h = await gaBootPg('hsn-directory');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  ACCT = { id: h.users.acct.id, name: 'Test Accountant' };
  MD = { id: h.users.md.id, name: 'Test MD' };
  c1 = new pg.Client({ connectionString: process.env.DATABASE_URL });
  c2 = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c1.connect();
  await c2.connect();
  pid2 = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
});

after(async () => {
  globalThis.fetch = realFetch;
  for (const client of [c1, c2]) await client?.end().catch(() => {});
  await h?.close();
});

// ── The first file ─────────────────────────────────────────────────────────────────────────────────────────────────

let LOAD_A, LOAD_B, LOAD_C;
const A_CODES = GOODS_A.length + SERVICES.length;

test('first check is pending with every code to add; apply loads them', gate, async () => {
  const empty = ok(await status(), 'status');
  assert.deepEqual([empty.current, empty.pending, empty.counts], [null, null, { goods: 0, services: 0, inactive: 0 }]);
  const none = ok(await lookup('4819'), 'lookup before any file');
  assert.deepEqual([none.file, none.exact, none.under], [null, null, []], 'no list loaded yet: the screen says so');

  gstn.file = FILE_A;
  const before = gstn.calls;
  const checked = ok(await check(), 'check');
  assert.equal(gstn.calls, before + 1, 'GSTN\'s file was downloaded once');
  assert.equal(checked.status, 'pending');
  LOAD_A = checked.load;
  assert.equal(LOAD_A.status, 'pending');
  assert.deepEqual([LOAD_A.source, LOAD_A.source_url, LOAD_A.last_modified, LOAD_A.etag], ['download', GA_HSN_SOURCE_URL, gstn.lastModified, '"inv-a"']);
  assert.equal((await loadRow(LOAD_A.id)).book_id, CI, 'the load is in the book whose person pressed');
  assert.deepEqual([LOAD_A.checked_here, LOAD_A.created_by, 'book_id' in LOAD_A], [true, 'Test Accountant', false],
    'the answer names the presser to the presser\'s own book, and never names a book (final review)');
  assert.deepEqual([LOAD_A.goods_count, LOAD_A.services_count], [GOODS_A.length, SERVICES.length]);
  assert.match(LOAD_A.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(LOAD_A.diff.counts, { added: A_CODES, added_goods: GOODS_A.length, added_services: SERVICES.length, changed: 0, gone: 0, back: 0, unchanged: 0,
    goods: GOODS_A.length, services: SERVICES.length });
  assert.ok(LOAD_A.diff.samples.added.length <= 20 && LOAD_A.diff.samples.added.length === A_CODES);
  assert.ok(LOAD_A.diff.samples.added.some(s => s.code === '030559' && s.kind === 'goods'), 'the lost zero given back');
  assert.ok(LOAD_A.diff.problems.some(p => p.includes('030559')));
  assert.equal(LOAD_A.diff.added, undefined, 'the screen gets counts and samples, not the lists');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory'), 0, 'nothing is applied before a person applies it');
  const pendingRow = await loadRow(LOAD_A.id);
  assert.equal(pendingRow.rows.length, A_CODES, 'the parsed rows wait with the load');
  assert.deepEqual(pendingRow.diff.added, ['030559', '48', '4819', '481910', '48191010', '48191090', '481920', '4821', '99', '9988', '998912'],
    'and the diff keeps the codes to add, as codes');
  const waiting = ok(await status('viewer'), 'status').pending;
  assert.equal(waiting.id, LOAD_A.id);
  assert.equal(waiting.diff.counts.added, A_CODES);

  const applied = ok(await apply(LOAD_A.id), 'apply');
  assert.equal(applied.load.status, 'applied');
  assert.deepEqual(applied.counts, { added: A_CODES, changed: 0, back: 0, gone: 0 });
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory WHERE active AND added_load_id = $1 AND changed_load_id IS NULL', [LOAD_A.id]), A_CODES);
  assert.deepEqual(await entry('998912'), { code: '998912', kind: 'services', description: 'Invented printing services (test)', active: true, added_load_id: LOAD_A.id, changed_load_id: null });
  assert.equal((await entry('030559')).description, 'Invented code that lost its zero (test)');
  const done = await loadRow(LOAD_A.id);
  assert.deepEqual([done.status, done.rows, done.decided_by], ['applied', null, 'Test Accountant'], 'the parsed rows go once applied');
  assert.ok(done.decided_at);
  assert.equal(done.diff.added.length, A_CODES, 'what it added stays on record');
  const after = ok(await status(), 'status');
  assert.equal(after.current.id, LOAD_A.id);
  assert.equal(after.pending, null);
  assert.deepEqual(after.counts, { goods: GOODS_A.length, services: SERVICES.length, inactive: 0 });
});

test('the same file again is up to date', gate, async () => {
  const loads = await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads');
  const again = ok(await check(), 'check');
  assert.equal(again.status, 'up_to_date');
  assert.equal(again.load.id, LOAD_A.id, 'the file in use');
  const uploaded = ok(await upload(FILE_A), 'upload');
  assert.equal(uploaded.status, 'up_to_date', 'the same bytes uploaded by hand are the same file');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads'), loads, 'an unchanged file records no load');
});

test('a second file: changed description updated, gone code inactive, re-appearing code active again', gate, async () => {
  gstn.file = FILE_B;
  gstn.lastModified = 'Fri, 20 Nov 2026 09:00:00 GMT';
  gstn.etag = '"inv-b"';
  const checked = ok(await check(), 'check B');
  assert.equal(checked.status, 'pending');
  LOAD_B = checked.load;
  const c = LOAD_B.diff.counts;
  assert.deepEqual([c.added, c.changed, c.gone, c.back], [1, 1, 1, 0]);
  assert.deepEqual(LOAD_B.diff.samples.changed, [{ code: '481920', from: 'Invented folding cartons (test)', to: 'Invented folding cartons, renamed (test)' }]);
  assert.deepEqual(LOAD_B.diff.samples.gone, [{ code: '4821', description: 'Invented printed labels (test)' }]);
  assert.deepEqual(LOAD_B.diff.samples.added, [{ code: '4823', kind: 'goods', description: 'Invented other articles of paper (test)' }]);
  const applied = ok(await apply(LOAD_B.id), 'apply B');
  assert.deepEqual(applied.counts, { added: 1, changed: 1, back: 0, gone: 1 });
  assert.deepEqual(await entry('481920'), { code: '481920', kind: 'goods', description: 'Invented folding cartons, renamed (test)', active: true,
    added_load_id: LOAD_A.id, changed_load_id: LOAD_B.id });
  assert.deepEqual(await entry('4821'), { code: '4821', kind: 'goods', description: 'Invented printed labels (test)', active: false,
    added_load_id: LOAD_A.id, changed_load_id: LOAD_B.id }, 'a code gone is made inactive, never deleted');
  assert.equal((await entry('4823')).added_load_id, LOAD_B.id);
  assert.equal((await entry('4819')).changed_load_id, null, 'an unchanged code is not touched');
  assert.deepEqual(ok(await status(), 'status').counts, { goods: GOODS_B.length, services: SERVICES.length, inactive: 1 });

  // the third file, uploaded by hand: the gone code back, another one gone
  const third = ok(await upload(FILE_C), 'upload C');
  assert.equal(third.status, 'pending');
  LOAD_C = third.load;
  assert.deepEqual([LOAD_C.source, LOAD_C.source_url, LOAD_C.last_modified, LOAD_C.etag], ['upload', null, null, null]);
  assert.deepEqual([LOAD_C.diff.counts.added, LOAD_C.diff.counts.changed, LOAD_C.diff.counts.gone, LOAD_C.diff.counts.back], [0, 0, 1, 1]);
  assert.deepEqual(LOAD_C.diff.samples.back, [{ code: '4821', description: 'Invented printed labels (test)' }]);
  ok(await apply(LOAD_C.id), 'apply C');
  const back = await entry('4821');
  assert.deepEqual([back.active, back.changed_load_id], [true, LOAD_C.id], 'a code back in GSTN\'s list is active again');
  assert.equal((await entry('48191090')).active, false);
  const states = await h.db.q('SELECT id, status, rows IS NULL AS no_rows FROM ga_hsn_directory_loads ORDER BY id');
  assert.deepEqual(states.map(s => [s.status, s.no_rows]), [['applied', true], ['applied', true], ['applied', true]]);
  assert.equal(ok(await status(), 'status').current.id, LOAD_C.id, 'the newest applied file is the one in use');
});

// ── One file waits at a time ───────────────────────────────────────────────────────────────────────────────────────

test('one pending load at a time', gate, async () => {
  // two different files at once: both answered, and the one checked last is the one that waits
  const [one, two] = await Promise.all([upload(FILE_D1), upload(FILE_D2)]);
  assert.deepEqual([ok(one, 'D1').status, ok(two, 'D2').status], ['pending', 'pending']);
  const rows = await h.db.q(`SELECT id, status, decided_by, decided_reason, rows IS NULL AS no_rows FROM ga_hsn_directory_loads WHERE id = ANY($1::int[]) ORDER BY id`,
    [[one.body.load.id, two.body.load.id]]);
  assert.deepEqual(rows.map(r => r.status), ['discarded', 'pending'], 'the newest file wins; nothing is refused');
  assert.deepEqual([rows[0].decided_by, rows[0].decided_reason, rows[0].no_rows], ['Test Accountant', 'A newer file was checked.', true]);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads WHERE status = 'pending'`), 1);
  const waiting = rows[1].id;

  // the same file again is the one waiting, unchanged
  const same = ok(await upload(waiting === two.body.load.id ? FILE_D2 : FILE_D1), 'the same file');
  assert.deepEqual([same.status, same.load.id], ['pending', waiting]);

  // two presses of Check at once, with the same file: one load, the same for both
  gstn.file = FILE_D3;
  gstn.etag = '"inv-d3"';
  const [p1, p2] = await Promise.all([check(), check()]);
  assert.equal(ok(p1, 'press 1').load.id, ok(p2, 'press 2').load.id);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads WHERE status = 'pending'`), 1);
  assert.equal((await loadRow(waiting)).status, 'discarded', 'the file that waited gave way to the one checked after it');

  // and the database's own backstop: a second pending row is refused whatever the code does
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory_loads (book_id, source, sha256, status, diff, rows) VALUES ($1, 'upload', $2, 'pending', '{}', '[]')`,
    [CI, 'f'.repeat(64)]), e => e.constraint === 'ga_hsn_directory_loads_one_pending');
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory_loads (book_id, source, sha256, status, diff, rows, decided_at)
    VALUES ($1, 'upload', $2, 'applied', '{}', '[]', now())`, [CI, 'e'.repeat(64)]), e => e.constraint === 'ga_hsn_directory_loads_rows_while_pending', 'rows only while it waits');
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory_loads (book_id, source, sha256, status, diff) VALUES ($1, 'upload', $2, 'discarded', '{}')`,
    [CI, 'd'.repeat(64)]), e => e.constraint === 'ga_hsn_directory_loads_decided', 'a load set aside says when');

  // a person sets it aside
  const set = ok(await discard(p1.body.load.id, 'acct', { reason: 'Invented: not needed for the test' }), 'discard');
  assert.equal(set.load.status, 'discarded');
  const gone = await loadRow(p1.body.load.id);
  assert.deepEqual([gone.status, gone.rows, gone.decided_reason], ['discarded', null, 'Invented: not needed for the test']);
  code(await apply(p1.body.load.id), 409, 'GA_CHANGED');
  code(await discard(p1.body.load.id), 409, 'GA_CHANGED');
  code(await apply(LOAD_C.id), 409, 'GA_CHANGED');
  code(await apply(999999), 404, 'GA_NOT_FOUND');
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads WHERE status = 'pending'`), 0);
  assert.equal((await entry('4826')), null, 'a file set aside changed nothing');
});

// Ruling P5a (refining P5): a check of the file in use is up to date and leaves a waiting file alone (a colleague's Check never throws away a
// reviewer's newer file); a check of the waiting file returns it; only a file that is neither sets the waiting one aside and records itself.
test('Ruling P5a: a check of the file in use leaves a waiting file alone; a failed download or a refused file changes nothing; only a third file sets it aside', gate, async () => {
  await clearWaiting();
  const waiting = ok(await upload(FILE_E1), 'a file waits').load;
  assert.equal(waiting.status, 'pending');
  // (a) the file in use, uploaded by hand and downloaded from GSTN: up to date, and the waiting file is left exactly as it was
  const byHand = ok(await upload(FILE_C), 'the file in use, uploaded');
  assert.deepEqual([byHand.status, byHand.load.id, byHand.set_aside, byHand.waiting], ['up_to_date', LOAD_C.id, null, waiting.id]);
  gstn.file = FILE_C;
  gstn.etag = '"inv-c"';
  const fromGstn = ok(await check(), 'the file in use, downloaded');
  assert.deepEqual([fromGstn.status, fromGstn.load.id, fromGstn.set_aside, fromGstn.waiting], ['up_to_date', LOAD_C.id, null, waiting.id]);
  const untouched = await loadRow(waiting.id);
  assert.deepEqual([untouched.status, untouched.decided_by, untouched.decided_at, untouched.decided_reason], ['pending', null, null, null]);
  assert.equal(untouched.rows.length, GOODS_C.length + 1 + SERVICES.length, 'its rows still wait with it');
  // (c) a download that fails, and a file that is not GSTN's list, with a file waiting: nothing changes, the waiting file included
  const loads = await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads');
  const audits = await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'hsn_directory'`);
  gstn.fail = true;
  code(await check(), 502, 'GA_HSN_DOWNLOAD_FAILED');
  gstn.fail = false;
  code(await upload(NOT_GSTN), 400, 'GA_HSN_BAD_FILE');
  assert.deepEqual(await loadRow(waiting.id), untouched, 'the waiting file, row for row as it was');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads'), loads);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'hsn_directory'`), audits);
  // (b) a third file, checked from DP by its own compliance: the waiting file set aside, by that person, with the reason; the third waits
  const third = ok(await upload(FILE_E2, 'dpOnly', () => DP), 'a third file');
  assert.deepEqual([third.status, third.set_aside, third.waiting ?? null], ['pending', waiting.id, null]);
  const gaveWay = await loadRow(waiting.id);
  assert.deepEqual([gaveWay.status, gaveWay.decided_by, gaveWay.decided_by_id, gaveWay.decided_reason, gaveWay.rows],
    ['discarded', 'Test DP Accountant', h.users.dpOnly.id, 'A newer file was checked.', null]);
  assert.ok(gaveWay.decided_at);
  assert.equal((await loadRow(third.load.id)).status, 'pending');
  assert.equal(await pendingCount(), 1);
  const said = await h.db.one(`SELECT book_id, user_name, reason FROM ga_audit_log WHERE entity = 'hsn_directory' AND action = 'discard' AND entity_id = $1`,
    [waiting.id]);
  assert.deepEqual([said.book_id, said.user_name, said.reason], [DP, 'Test DP Accountant', 'A newer file was checked.'], 'audited in the presser\'s book');
  await clearWaiting();
});

// Two checks that really overlap (two raw clients). Without gaHsnCheck's advisory lock the second check would not wait for the first: it
// would read no waiting file, and its INSERT would wait on the one-pending index and then fail (23505) instead of the newest file winning.
test('two checks of different files at once: the second waits at the advisory lock, then sets the first aside and records its own', gate, async () => {
  await clearWaiting();
  const first = await opened(c1);
  let second;
  try {
    const mine = await gaHsnCheck(first.qc, first.oc, { bookId: CI, actor: ACCT, file: { buffer: FILE_E1, source: 'upload' } });
    assert.equal(mine.status, 'pending');
    second = inTx(c2, (qc, oc) => gaHsnCheck(qc, oc, { bookId: CI, actor: MD, file: { buffer: FILE_E2, source: 'upload' } }));
    second.catch(() => {});
    assert.equal(await lockWaitOf(pid2), 'advisory', 'the second check waits at the HSN list\'s advisory lock, holding nothing');
    await first.commit();
    const theirs = await second;
    assert.deepEqual([theirs.status, theirs.set_aside], ['pending', mine.load.id]);
    const gaveWay = await loadRow(mine.load.id);
    assert.deepEqual([gaveWay.status, gaveWay.decided_by, gaveWay.decided_reason, gaveWay.rows], ['discarded', 'Test MD', 'A newer file was checked.', null]);
    assert.equal((await loadRow(theirs.load.id)).status, 'pending');
    assert.equal(await pendingCount(), 1, 'one file waits');
  } finally {
    await first.close();
    await second?.catch(() => {});
  }
  await clearWaiting();
});

test('two checks of the same file at once: the second waits at the advisory lock, then answers with the first one\'s load', gate, async () => {
  await clearWaiting();
  const first = await opened(c1);
  let second;
  try {
    const mine = await gaHsnCheck(first.qc, first.oc, { bookId: CI, actor: ACCT, file: { buffer: FILE_E3, source: 'upload' } });
    assert.equal(mine.status, 'pending');
    second = inTx(c2, (qc, oc) => gaHsnCheck(qc, oc, { bookId: CI, actor: MD, file: { buffer: FILE_E3, source: 'upload' } }));
    second.catch(() => {});
    assert.equal(await lockWaitOf(pid2), 'advisory', 'the second check waits at the HSN list\'s advisory lock, holding nothing');
    await first.commit();
    const theirs = await second;
    assert.deepEqual([theirs.status, theirs.load.id, theirs.set_aside], ['pending', mine.load.id, null], 'the same file: the first one\'s load');
    assert.equal(await pendingCount(), 1);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads WHERE sha256 = $1', [mine.load.sha256]), 1, 'one load of the file');
  } finally {
    await first.close();
    await second?.catch(() => {});
  }
  await clearWaiting();
});

// ── The lookup ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('lookup: exact code with its headings and the codes under it; words find by description; inactive marked', gate, async () => {
  const full = ok(await lookup('48191010', 'viewer'), 'lookup');
  assert.deepEqual(full.query, { code: '48191010' });
  assert.deepEqual(full.exact, { code: '48191010', kind: 'goods', description: 'Invented corrugated cartons for tests', active: true });
  assert.deepEqual(full.headings.map(r => r.code), ['48', '4819', '481910']);
  assert.equal(full.headings[1].description, 'Invented boxes and cartons (test)');
  assert.deepEqual(full.under, []);
  assert.deepEqual([full.file.source, full.file.created_at], ['upload', LOAD_C.created_at], 'the file the list comes from: the third, uploaded by hand');

  const heading = ok(await lookup('4819'), 'heading');
  assert.equal(heading.exact.code, '4819');
  assert.deepEqual(heading.headings.map(r => r.code), ['48']);
  assert.deepEqual(heading.under.map(r => [r.code, r.active]), [['481910', true], ['48191010', true], ['48191090', false], ['481920', true]],
    'the codes under it, itself left out, an inactive one marked');
  assert.equal(heading.more.under, false);

  const spaced = ok(await lookup(' 48 19 10 '), 'spaced');
  assert.deepEqual([spaced.query, spaced.exact.code, spaced.under.map(r => r.code)], [{ code: '481910' }, '481910', ['48191010', '48191090']]);
  const gone = ok(await lookup('48191090'), 'inactive');
  assert.deepEqual([gone.exact.code, gone.exact.active], ['48191090', false], 'a code no longer in GSTN\'s list is found, marked inactive');
  const unknown = ok(await lookup('48999999'), 'not in the list');
  assert.equal(unknown.exact, null, 'not in the list: the screen warns, nothing refuses');
  assert.deepEqual(unknown.headings.map(r => r.code), ['48']);
  const partial = ok(await lookup('48191'), 'typing');
  assert.deepEqual([partial.exact, partial.headings.map(r => r.code), partial.under.map(r => r.code)], [null, ['48', '4819'], ['481910', '48191010', '48191090']]);
  const limited = ok(await h.call('GET', `/general-accounting/hsn-directory?book=${CI}&q=48&limit=2`, null, 'acct'), 'limit');
  assert.deepEqual([limited.under.length, limited.more.under], [2, true]);

  const words = ok(await lookup('corrugated CARTONS'), 'words');
  assert.deepEqual(words.query, { words: ['corrugated', 'CARTONS'] });
  assert.deepEqual(words.matches.map(r => r.code), ['48191010'], 'every word, in any case');
  const one = ok(await lookup('corrugated'), 'one word');
  assert.deepEqual(one.matches.map(r => [r.code, r.active]), [['481910', true], ['48191010', true], ['48191090', false]]);
  assert.equal(one.exact, null);
  const service = ok(await lookup('printing services'), 'a service');
  assert.deepEqual(service.matches.map(r => [r.code, r.kind]), [['998912', 'services']]);
  assert.deepEqual(ok(await lookup('a%b'), 'wildcards').matches, [], 'a % is a character, not a wildcard');
  assert.deepEqual(ok(await lookup('x_y'), 'underscore').matches, []);
  const blank = ok(await lookup('4'), 'too short');
  assert.deepEqual([blank.query, blank.exact, blank.under, blank.matches], [null, null, [], []]);
  // the list is the same for every book
  assert.deepEqual(ok(await lookup('48191010', 'md', () => DP), 'DP').exact, full.exact);
});

// ── Who may ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('rights: a viewer may look up, only compliance may check, upload, apply, discard (403)', gate, async () => {
  gstn.file = FILE_D3;
  ok(await lookup('4819', 'viewer'), 'a viewer looks up');
  ok(await status('viewer'), 'a viewer sees the file in use');
  const before = gstn.calls;
  for (const who of ['viewer', 'md', 'appr2']) {      // md is the approver and admin of CI, not its compliance
    code(await check(who), 403, 'GA_FORBIDDEN');
    code(await upload(FILE_D1, who), 403, 'GA_FORBIDDEN');
    code(await apply(LOAD_C.id, who), 403, 'GA_FORBIDDEN');
    code(await discard(LOAD_C.id, who), 403, 'GA_FORBIDDEN');
  }
  assert.equal(gstn.calls, before, 'a refused Check downloads nothing');
  for (const r of [await lookup('4819', 'plant'), await status('plant'), await lookup('4819', 'dpOnly')]) code(r, 403, 'GA_FORBIDDEN');
  code(await check('dpOnly'), 403, 'GA_FORBIDDEN');
  code(await h.call('GET', '/general-accounting/hsn-directory?q=4819', null, 'acct'), 400, 'GA_BAD_INPUT');
  code(await h.call('GET', '/general-accounting/books/abc/hsn-directory', null, 'acct'), 404, 'GA_NOT_FOUND');
  code(await h.call('POST', `/general-accounting/books/${CI}/hsn-directory/loads/abc/apply`, {}, 'acct'), 404, 'GA_NOT_FOUND');
  // the list is every book's: DP's compliance checks it, and the load records DP as the book whose person pressed
  const fromDp = ok(await check('dpOnly', () => DP), 'DP checks');
  assert.equal(fromDp.status, 'pending');
  assert.equal((await loadRow(fromDp.load.id)).book_id, DP);
  ok(await h.call('POST', `/general-accounting/books/${DP}/hsn-directory/loads/${fromDp.load.id}/discard`, {}, 'dpOnly'), 'DP sets it aside');
});

// ── The audit trail ────────────────────────────────────────────────────────────────────────────────────────────────

test('every check and apply is audited', gate, async () => {
  const rows = await h.db.q(`SELECT book_id, entity_id, action, user_name, reason, after FROM ga_audit_log WHERE entity = 'hsn_directory' ORDER BY id`);
  const of = action => rows.filter(r => r.action === action);
  assert.ok(of('check').length >= 9, `checks: ${of('check').length}`);
  for (const r of of('check')) {
    assert.ok(['pending', 'up_to_date'].includes(r.after.result), JSON.stringify(r.after));
    assert.match(r.after.sha256, /^[0-9a-f]{64}$/);
    assert.ok(['download', 'upload'].includes(r.after.source));
  }
  assert.ok(of('check').some(r => r.after.result === 'up_to_date' && r.entity_id === LOAD_A.id), 'an unchanged file is audited too');
  assert.deepEqual(of('apply').map(r => r.entity_id), [LOAD_A.id, LOAD_B.id, LOAD_C.id]);
  assert.deepEqual(of('apply')[1].after.counts, { added: 1, changed: 1, back: 0, gone: 1 });
  assert.ok(of('apply').every(r => r.book_id === CI && r.user_name === 'Test Accountant'));
  const discards = of('discard');
  assert.ok(discards.some(r => r.reason === 'A newer file was checked.'), 'a file that gave way');
  assert.ok(discards.some(r => r.reason === 'Invented: not needed for the test'), 'a file a person set aside');
  assert.ok(rows.some(r => r.book_id === DP), 'the book whose person pressed');
});

// ── What fails changes nothing ─────────────────────────────────────────────────────────────────────────────────────

test('a download that fails, or a file that is not GSTN\'s list, changes nothing and says what to do', gate, async () => {
  const loads = await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads');
  const audits = await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'hsn_directory'`);
  gstn.fail = true;
  const down = code(await check(), 502, 'GA_HSN_DOWNLOAD_FAILED');
  assert.equal(down.error, "GSTN's file could not be downloaded just now. Download it from the GST portal and upload it here.");
  gstn.fail = false;
  const bad = code(await upload(NOT_GSTN), 400, 'GA_HSN_BAD_FILE');
  assert.match(bad.error, /^That file is not GSTN's HSN\/SAC list\./);
  assert.ok(bad.problems.some(p => /no sheet named HSN_MSTR/.test(p)), JSON.stringify(bad.problems));
  code(await upload(Buffer.from('Invented: not a workbook at all')), 400, 'GA_HSN_BAD_FILE');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_hsn_directory_loads'), loads);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'hsn_directory'`), audits);
});

test('the two tables: row-level security on, the directory shared (no book), every load in its book', gate, async () => {
  const tables = await h.db.q(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname IN ('ga_hsn_directory', 'ga_hsn_directory_loads') ORDER BY 1`);
  assert.deepEqual(tables.map(t => [t.relname, t.relrowsecurity]), [['ga_hsn_directory', true], ['ga_hsn_directory_loads', true]]);
  const cols = (await h.db.q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ga_hsn_directory' ORDER BY ordinal_position`))
    .map(c => c.column_name);
  assert.deepEqual(cols, ['code', 'kind', 'description', 'active', 'added_load_id', 'changed_load_id']);
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory (code, kind, description) VALUES ('9954', 'goods', 'Invented')`),
    e => e.constraint === 'ga_hsn_directory_kind_by_chapter');
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory (code, kind, description) VALUES ('481234567', 'goods', 'Invented')`), e => e.code === '23514');
  await assert.rejects(h.db.q(`INSERT INTO ga_hsn_directory (code, kind, description) VALUES ('4899', 'goods', '  ')`), e => e.code === '23514');
});

// ── Books kept apart (final review, 2026-11-21) ────────────────────────────────────────────────────────────────────
// The list is every book's, but who checked a file of it and who applied it — and why — belong to the book they did it from. Last of the
// database tests: it applies a fourth file, which the audit test above would otherwise count.

const PEOPLE = /Test Accountant|Test DP Accountant|Test MD/;
const statusOf = (who, book) => h.call('GET', `/general-accounting/books/${book}/hsn-directory`, null, who);
const FILE_KEYS = ['created_at', 'decided_at', 'last_modified', 'source', 'source_url'];

test('a load applied from one book: another book\'s viewer gets GSTN\'s file and no person, book or reason; the book\'s own viewer still sees the name', gate, async () => {
  // the file in use, LOAD_C: uploaded and applied from CI by its accountant
  const appliedAt = (await loadRow(LOAD_C.id)).decided_at.toISOString();
  for (const [who, book] of [['dpOnly', DP], ['viewer', CI]]) {
    const found = ok(await lookup('4819', who, () => book), `lookup from book ${book}`);
    assert.deepEqual(Object.keys(found.file).sort(), FILE_KEYS, 'what identifies GSTN\'s file, and nothing else');
    assert.deepEqual(found.file, { source: 'upload', source_url: null, last_modified: null, created_at: LOAD_C.created_at, decided_at: appliedAt });
    assert.doesNotMatch(JSON.stringify(found), PEOPLE, 'no person in a lookup, whatever the book');
  }
  const there = ok(await statusOf('dpOnly', DP), 'status from DP');
  assert.equal(there.current.id, LOAD_C.id);
  assert.doesNotMatch(JSON.stringify(there), PEOPLE, 'a status from another book names no person');
  assert.equal('book_id' in there.current, false, 'nor the book');
  assert.deepEqual([there.current.checked_here, there.current.created_by, there.current.decided_here, there.current.decided_by, there.current.decided_reason],
    [false, null, false, null, null]);
  const here = ok(await statusOf('viewer', CI), 'status from CI');
  assert.deepEqual([here.current.checked_here, here.current.created_by, here.current.decided_here, here.current.decided_by],
    [true, 'Test Accountant', true, 'Test Accountant'], 'the book\'s own viewer sees who');
  assert.equal('book_id' in here.current, false);
  // the file in use checked again from DP: up to date, and the answer names no one of CI either
  const again = ok(await upload(FILE_C, 'dpOnly', () => DP), 'the file in use, from DP');
  assert.equal(again.status, 'up_to_date');
  assert.doesNotMatch(JSON.stringify(again), PEOPLE);

  // checked from DP, applied from CI: each book is told its own person's name and only that
  await clearWaiting();
  const fromDp = ok(await upload(FILE_F, 'dpOnly', () => DP), 'checked from DP');
  assert.deepEqual([fromDp.status, fromDp.load.checked_here, fromDp.load.created_by], ['pending', true, 'Test DP Accountant'], 'the presser\'s own answer');
  const waitingInCi = ok(await statusOf('viewer', CI), 'CI sees the waiting file').pending;
  assert.equal(waitingInCi.id, fromDp.load.id);
  assert.deepEqual([waitingInCi.checked_here, waitingInCi.created_by], [false, null]);
  assert.doesNotMatch(JSON.stringify(waitingInCi), PEOPLE);
  assert.equal(ok(await statusOf('dpOnly', DP), 'DP').pending.created_by, 'Test DP Accountant');
  const applied = ok(await apply(fromDp.load.id), 'applied from CI');
  assert.deepEqual([applied.load.checked_here, applied.load.created_by, applied.load.decided_here, applied.load.decided_by],
    [false, null, true, 'Test Accountant'], 'the applier\'s answer: the name of the one who checked it is DP\'s');
  const inCi = ok(await statusOf('viewer', CI), 'status from CI').current;
  assert.deepEqual([inCi.id, inCi.checked_here, inCi.created_by, inCi.decided_here, inCi.decided_by], [fromDp.load.id, false, null, true, 'Test Accountant']);
  const inDp = ok(await statusOf('dpOnly', DP), 'status from DP').current;
  assert.deepEqual([inDp.checked_here, inDp.created_by, inDp.decided_here, inDp.decided_by], [true, 'Test DP Accountant', false, null]);
  assert.doesNotMatch(JSON.stringify(inDp), /Test Accountant/, 'CI\'s applier is not named to DP');
  assert.deepEqual(Object.keys(ok(await lookup('4830', 'dpOnly', () => DP), 'lookup').file).sort(), FILE_KEYS);
});

// ── The routes (no database: runs in every npm test) ───────────────────────────────────────────────────────────────

test('the routes call gaRequire before any read', () => {
  const src = read('./routes/ga-hsn.js');
  assert.match(src, /^\/\/ General Accounting — /);
  assert.match(src, /^const r = Router\(\);$/m);
  assert.match(src, /^export default r;$/m);
  const heads = [...src.matchAll(/^r\.(get|post|put|patch|delete)\('([^']+)'/gm)];
  assert.deepEqual(heads.map(m => `${m[1].toUpperCase()} ${m[2]}`), [
    'GET /general-accounting/hsn-directory',
    'GET /general-accounting/books/:bookId/hsn-directory',
    'POST /general-accounting/books/:bookId/hsn-directory/check',
    'POST /general-accounting/books/:bookId/hsn-directory/upload',
    'POST /general-accounting/books/:bookId/hsn-directory/loads/:loadId/apply',
    'POST /general-accounting/books/:bookId/hsn-directory/loads/:loadId/discard',
  ]);
  const caps = [];
  const bodies = heads.map((m, i) => noComments(src.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : src.length)));
  bodies.forEach((body, i) => {
    const route = heads[i][2];
    const asked = body.indexOf('gaRequire(req, ');
    assert.ok(asked > 0, `${route} asks who may`);
    caps.push(/gaRequire\(req, '([a-z_]+)', bookId\)/.exec(body)?.[1]);
    for (const work of ['tx(', 'gaHsnLookup(', 'gaHsnStatus(', 'gaHsnDownload(', 'gaHsnCheck(', 'gaHsnApply(', 'gaHsnDiscard(', 'gaHsnUploadOf(', 'q(', '(q']) {
      const at = body.indexOf(work);
      if (at >= 0) assert.ok(asked < at, `${route}: gaRequire before ${work}`);
    }
    assert.match(body, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}\n\}\);/, `${route} ends with gaMapDbError`);
  });
  // look up and the file in use: view (the lookup on the book the request names); every change: compliance on the book in the path
  assert.deepEqual(caps, ['view', 'view', 'compliance', 'compliance', 'compliance', 'compliance']);
  assert.match(bodies[0], /const bookId = gaQueryBook\(req\);/);
  for (const body of bodies.slice(1)) assert.match(body, /const bookId = gaPathBook\(req\);/);
  // the download is made with no transaction open, and the transaction after it records it
  const checkBody = bodies[2];
  assert.ok(checkBody.indexOf('await gaHsnDownload()') > 0 && checkBody.indexOf('await gaHsnDownload()') < checkBody.indexOf('tx('), 'download first, then the transaction');
  const code = noComments(src);
  assert.doesNotMatch(code, /tx\([^;]*gaHsnDownload/, 'never a download inside a transaction');
  assert.equal((code.match(/\btx\(/g) || []).length, 4, 'check, upload, apply and discard: one transaction each');
  assert.doesNotMatch(code, /nextNumber|gaSubmitVoucher|gaPostLocked/, 'nothing here mints a number');
  // the module behind it never reaches for the pool: every function is handed the query functions it may use
  const mod = noComments(read('./ga-hsn-directory.js'));
  assert.doesNotMatch(mod, /from '\.\/db\.js'/);
  for (const fn of ['gaHsnCheck', 'gaHsnApply', 'gaHsnDiscard']) assert.match(mod, new RegExp(`export async function ${fn}\\(qc, oc, \\{`), fn);
  for (const fn of ['gaHsnLookup', 'gaHsnStatus']) assert.match(mod, new RegExp(`export async function ${fn}\\(rd\\b`), fn);
  // registered in app.js after the GST link's router, before the error handler
  const app = read('./app.js');
  assert.match(app, /^import gaHsn from '\.\/routes\/ga-hsn\.js';$/m);
  const at = ["app.use('/api', gaGstLink);", "app.use('/api', gaHsn);", 'app.use((err, _req, res, _next) => {'].map(s => { assert.ok(app.includes(s), s); return app.indexOf(s); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});
