// General Accounting — the GST portal link on a real database (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 1). Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-gst-link.test.js
//
// One boot for the file, in order: the migration (its tables, keys and checks, RLS, the API roles revoked, the request log kept as it
// happened, test kept apart from real); the link off, then in test mode; a GST portal login by OTP (a wrong OTP refused and logged);
// IRP and e-way bill logins (no password kept in test mode; sealed at rest in sandbox; nothing kept or sent without the key);
// gaLinkCall itself (outside any transaction, a repeated key answered with the first result, a key in flight, refused and failed
// calls, an expired session); live (refused without the variables or the typed confirmation, the connectors configured, a call with a
// variable gone refused and nothing recorded as sent); disconnecting; the request log; the connectors page; who may; and, last, that
// no secret is anywhere it must not be.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h, L, S, P, E, AC;
let CI, DP;
let ACT;
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const BOOK_GSTIN = gstinOf('03', 'AAZPD0001Q');             // invented, as every identity here
const H = 3600000;
const KEY = crypto.randomBytes(32).toString('hex');         // made for this run, never a real key
const IRP_PASSWORD = 'Fictional#IrpPass2026';
const EWB_PASSWORD = 'Fictional#EwbPass2026';
const FAKE_ENV = {
  GA_GSP_PROVIDER: 'fakegsp', GA_GSP_BASE_URL: 'https://gsp.sandbox.invalid/fictional-base-9931',
  GA_GSP_API_KEY: 'fictional-api-key-7712', GA_GSP_API_SECRET: 'fictional-api-secret-5520',
};
const FAKE_TOKEN = 'fictional-provider-session-3141';
const fakeCalls = [];
const answers = [];                                          // every answer the API gave: scanned for secrets at the end
const call = async (method, url, body, who) => { const r = await h.call(method, url, body, who); answers.push(r.body); return r; };
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); return r.body; };
const tx = fn => h.db.tx(fn);
const count = async (sql, params = []) => (await h.db.one(sql, params)).n;
const requests = () => count('SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1', [CI]);
const link = who => call('GET', `/general-accounting/books/${CI}/gst-link`, null, who);
const setMode = (mode, who = 'md', confirm) => call('PUT', `/general-accounting/books/${CI}/gst-link/mode`, confirm === undefined ? { mode } : { mode, confirm }, who);
const setEnv = vars => { for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
const clearEnv = () => setEnv(Object.fromEntries(['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'].map(k => [k, null])));
// A transaction that always rolls back, and the refusal it raised, as a route would pass it on.
const ROLLBACK = new Error('rolled back on purpose');
async function refusedBy(write) {
  let raw;
  try { await tx(async (qc, oc) => { await write(qc, oc); throw ROLLBACK; }); } catch (e) { raw = e; }
  assert.notEqual(raw, ROLLBACK, 'the write went through: nothing refused it');
  return { raw, mapped: E.gaMapDbError(raw) };
}
// A write that must go through, in a transaction that rolls back all the same, so nothing it tries is left behind.
async function allowedThenRolledBack(write) {
  let raw;
  try { await tx(async (qc, oc) => { await write(qc, oc); throw ROLLBACK; }); } catch (e) { raw = e; }
  assert.equal(raw, ROLLBACK, `the write was refused: ${raw?.message}`);
}
const requestRow = (qc, extra = {}) => qc(`INSERT INTO ga_gst_requests (book_id, gstin, system, operation, mode, provider, status, finished_at, error_code)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [CI, BOOK_GSTIN, extra.system ?? 'gst', extra.operation ?? 'imsSave', extra.mode ?? 'test',
  extra.provider ?? 'standin', extra.status ?? 'accepted', extra.status === 'sent' ? null : new Date(), extra.status === 'rejected' ? 'GSP_X' : null]).then(r => r[0].id);

before(async () => {
  if (!ON) return;
  clearEnv();
  h = await gaBootPg('gst-link', { stakeholders: true });
  L = await import('./ga-gst-link.js');
  S = await import('./ga-gsp/standin.js');
  P = await import('./ga-gsp/index.js');
  E = await import('./ga-errors.js');
  AC = await import('./ga-access.js');
  S.gaStandinReset();
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  ok(await call('PUT', `/general-accounting/books/${CI}/tax-profile`, { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly' }, 'acct'), 'profile');
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  const roles = async key => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, CI]))?.roles ?? [];
  ACT = {};
  for (const key of ['md', 'acct', 'viewer', 'ca']) ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles: await roles(key) };
  // A provider for the sandbox and live tests: every call answers, and is counted. Registered only in this process, for this file.
  const fake = { name: 'fakegsp', label: 'A fake GSP (tests)' };
  for (const m of P.GA_GSP_METHODS) {
    fake[m] = async () => {
      fakeCalls.push(m);
      if (m === 'verifyOtp' || m === 'authenticate') return { token: `${FAKE_TOKEN}-${m}`, expires_at: new Date(Date.now() + 6 * H).toISOString() };
      if (m === 'requestOtp') return { sent: true };
      return { reference: 'FAKE-REF-1' };
    };
  }
  P.gaGspRegister('fakegsp', fake, { label: 'A fake GSP (tests)', env: ['GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET'] });
});

after(async () => {
  clearEnv();
  try { P?.gaGspForget('fakegsp'); } catch {}
  await h?.close();
});

// ── The migration ───────────────────────────────────────────────────────────────────────────────────────────────────

test('the migration: four tables with their keys and checks, RLS on with no policies, the API roles revoked once they exist, and a replay changes nothing', gate, async () => {
  const tables = ['ga_gst_requests', 'ga_gst_logins', 'ga_einvoices', 'ga_ewaybills'];
  const rls = await h.db.q(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[]) ORDER BY relname`, [tables]);
  assert.deepEqual(rls.map(r => [r.relname, r.relrowsecurity]), [...tables].sort().map(t => [t, true]));
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM pg_policies WHERE tablename = ANY($1::text[])`, [tables]), 0, 'no policies: nothing reads them but the server');
  const cols = async t => (await h.db.q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [t])).map(r => r.column_name);
  for (const c of ['book_id', 'gstin', 'system', 'mode', 'username', 'secret_enc', 'token_enc', 'token_expires_at', 'status', 'connected_by_id', 'connected_by',
    'connected_at', 'disconnected_by_id', 'disconnected_by', 'disconnected_at', 'created_by_id', 'created_by', 'created_at', 'request_id']) {
    assert.ok((await cols('ga_gst_logins')).includes(c), `ga_gst_logins.${c}`);
  }
  for (const c of ['gstin', 'system', 'operation', 'subject', 'mode', 'provider', 'idempotency_key', 'status', 'reference', 'summary', 'error', 'error_code',
    'made_by_id', 'made_by', 'created_at', 'finished_at', 'payload']) assert.ok((await cols('ga_gst_requests')).includes(c), `ga_gst_requests.${c}`);
  for (const c of ['voucher_id', 'mode', 'irn', 'ack_no', 'ack_date', 'signed_qr', 'signed_invoice', 'status', 'cancel_reason', 'cancelled_at', 'request_id']) {
    assert.ok((await cols('ga_einvoices')).includes(c), `ga_einvoices.${c}`);
  }
  for (const c of ['voucher_id', 'mode', 'ewb_no', 'ewb_date', 'valid_upto', 'transport', 'status', 'cancel_reason', 'cancelled_at', 'request_id']) {
    assert.ok((await cols('ga_ewaybills')).includes(c), `ga_ewaybills.${c}`);
  }
  assert.ok((await cols('ga_ims_actions')).includes('pushed_at') && (await cols('ga_ims_actions')).includes('pushed_request_id'));
  assert.ok((await cols('ga_gstr2b_imports')).includes('origin'));
  assert.equal((await h.db.one(`SELECT column_default FROM information_schema.columns WHERE table_name = 'ga_gstr2b_imports' AND column_name = 'origin'`)).column_default, "'file'::text");

  // The API roles: a local database has neither, so make them, hand them everything, and let init() replay the migration
  for (const role of ['anon', 'authenticated']) {
    await h.db.q(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
    await h.db.q(`GRANT ALL ON ${tables.join(', ')} TO ${role}`);
  }
  const shape = () => h.db.q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid::regclass::text = ANY($1::text[]) ORDER BY 1`, [tables]);
  const before = await shape();
  await h.db.init();
  for (const role of ['anon', 'authenticated']) {
    for (const t of tables) {
      for (const right of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        assert.equal((await h.db.one(`SELECT has_table_privilege($1, $2, $3) AS ok`, [role, t, right])).ok, false, `${role} ${right} ${t}`);
      }
    }
  }
  assert.deepEqual(await shape(), before, 'the replay changed no constraint');
});

test('the request log is kept as it happened: an answer is written once, a row is never deleted, the table never emptied', gate, async () => {
  const { mapped } = await refusedBy(async qc => { const id = await requestRow(qc); await qc(`UPDATE ga_gst_requests SET reference = 'X' WHERE id = $1`, [id]); });
  assert.deepEqual([mapped.status, mapped.body.code], [409, 'GA_REQUEST_LOGGED']);
  assert.equal(mapped.message, E.GA_SENTENCES.GA_REQUEST_LOGGED);
  assert.equal((await refusedBy(async qc => { const id = await requestRow(qc); await qc('DELETE FROM ga_gst_requests WHERE id = $1', [id]); })).mapped.body.code, 'GA_REQUEST_LOGGED');
  // a 'sent' row is answered once, and nothing else of it changes
  const answered = await refusedBy(async (qc, oc) => {
    const id = await requestRow(qc, { status: 'sent' });
    await qc(`UPDATE ga_gst_requests SET status = 'accepted', reference = 'R', finished_at = now() WHERE id = $1`, [id]);      // its answer: allowed
    assert.equal((await oc('SELECT status FROM ga_gst_requests WHERE id = $1', [id])).status, 'accepted');
    await qc(`UPDATE ga_gst_requests SET status = 'failed', error_code = 'GSP_X' WHERE id = $1`, [id]);                        // a second answer: refused
  });
  assert.equal(answered.mapped.body.code, 'GA_REQUEST_LOGGED');
  const sentChanged = await refusedBy(async qc => { const id = await requestRow(qc, { status: 'sent' }); await qc(`UPDATE ga_gst_requests SET status = 'accepted', finished_at = now(), operation = 'gstr1Save' WHERE id = $1`, [id]); });
  assert.equal(sentChanged.mapped.body.code, 'GA_REQUEST_LOGGED', 'what was asked is never rewritten with the answer');
  assert.equal((await refusedBy(qc => qc('TRUNCATE ga_gst_requests CASCADE'))).mapped.body.code, 'GA_NO_TRUNCATE');
  // the shape: an answer has its moment, a refusal its code
  const shapeOf = async extra => (await refusedBy(qc => qc(`INSERT INTO ga_gst_requests (book_id, gstin, system, operation, mode, provider, status, finished_at, error_code)
    VALUES ($1, $2, 'gst', 'gstr1Save', 'test', 'standin', $3, $4, $5)`, [CI, BOOK_GSTIN, extra.status, extra.finished_at, extra.error_code]))).raw.constraint;
  assert.equal(await shapeOf({ status: 'accepted', finished_at: null, error_code: null }), 'ga_gst_requests_finished');
  assert.equal(await shapeOf({ status: 'sent', finished_at: new Date(), error_code: null }), 'ga_gst_requests_finished');
  assert.equal(await shapeOf({ status: 'rejected', finished_at: new Date(), error_code: null }), 'ga_gst_requests_refusal_coded');
});

test('test is kept apart from real: a row\'s mode is its request\'s, and only an accepted live push marks an IMS action sent', gate, async () => {
  const voucher = (oc) => oc(`INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date) VALUES ($1, 'sales', '2027-01-10') RETURNING id`, [CI]).then(v => v.id);
  const irn = 'b'.repeat(64);
  const crossed = await refusedBy(async (qc, oc) => {
    const req = await requestRow(qc, { system: 'irp', operation: 'irnGenerate', mode: 'test' });
    await qc(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, request_id) VALUES ($1, $2, 'live', $3, $4)`, [CI, await voucher(oc), irn, req]);
  });
  assert.equal(crossed.raw.constraint, 'ga_einvoices_request_mode_fk');
  assert.deepEqual([crossed.mapped.status, crossed.mapped.body.code, crossed.mapped.message], [409, 'GA_TEST_APART', E.GA_SENTENCES.GA_TEST_APART]);
  const ewbCrossed = await refusedBy(async (qc, oc) => {
    const req = await requestRow(qc, { system: 'ewb', operation: 'ewbGenerate', mode: 'sandbox', provider: 'fakegsp' });
    await qc(`INSERT INTO ga_ewaybills (book_id, voucher_id, mode, ewb_no, request_id) VALUES ($1, $2, 'live', '990000000001', $3)`, [CI, await voucher(oc), req]);
  });
  assert.equal(ewbCrossed.mapped.body.code, 'GA_TEST_APART');
  // the slots are per mode: a test IRN and a live one may stand side by side; two of one mode may not
  const slots = await refusedBy(async (qc, oc) => {
    const v = await voucher(oc);
    const t = await requestRow(qc, { system: 'irp', operation: 'irnGenerate', mode: 'test' });
    const l = await requestRow(qc, { system: 'irp', operation: 'irnGenerate', mode: 'live', provider: 'fakegsp' });
    await qc(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, request_id) VALUES ($1, $2, 'test', $3, $4)`, [CI, v, 'c'.repeat(64), t]);
    await qc(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, request_id) VALUES ($1, $2, 'live', $3, $4)`, [CI, v, 'd'.repeat(64), l]);
    await qc(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, request_id) VALUES ($1, $2, 'test', $3, $4)`, [CI, v, 'e'.repeat(64), t]);
  });
  assert.equal(slots.raw.constraint, 'ga_einvoices_one_active');
  assert.equal(slots.mapped.body.code, 'GA_EXISTS');
  // IMS: a test push never marks an action sent; an accepted live one does
  const ims = async (qc, oc) => (await oc(`INSERT INTO ga_ims_actions (book_id, supplier_gstin, doc_type, doc_key, doc_no, action) VALUES ($1, $2, 'invoice', 'GB1', 'GB/1', 'accept') RETURNING id`,
    [CI, gstinOf('06', 'AABCG4321T')])).id;
  const testPush = await refusedBy(async (qc, oc) => {
    const a = await ims(qc, oc);
    await qc('UPDATE ga_ims_actions SET pushed_at = now(), pushed_request_id = $2 WHERE id = $1', [a, await requestRow(qc, { mode: 'test' })]);
  });
  assert.deepEqual([testPush.mapped.status, testPush.mapped.body.code], [409, 'GA_TEST_APART']);
  const refusedPush = await refusedBy(async (qc, oc) => {
    const a = await ims(qc, oc);
    await qc('UPDATE ga_ims_actions SET pushed_at = now(), pushed_request_id = $2 WHERE id = $1', [a, await requestRow(qc, { mode: 'live', provider: 'fakegsp', status: 'rejected' })]);
  });
  assert.equal(refusedPush.mapped.body.code, 'GA_TEST_APART', 'a refused push marks nothing either');
  await allowedThenRolledBack(async (qc, oc) => {
    const a = await ims(qc, oc);
    await qc('UPDATE ga_ims_actions SET pushed_at = now(), pushed_request_id = $2 WHERE id = $1', [a, await requestRow(qc, { mode: 'live', provider: 'fakegsp' })]);
    assert.ok((await oc('SELECT pushed_request_id FROM ga_ims_actions WHERE id = $1', [a])).pushed_request_id, 'an accepted live push marks it');
    // and recording the action again (gaRecordIms upserts it) leaves its push as it was
    await qc(`UPDATE ga_ims_actions SET action = 'reject', reason = 'changed (Demo)' WHERE id = $1`, [a]);
  });
});

test('a login\'s secrets are sealed or absent, as the database itself insists', gate, async () => {
  const login = async (qc, mode, cols) => {
    const req = await requestRow(qc, { system: 'irp', operation: 'authenticate', mode, provider: mode === 'test' ? 'standin' : 'fakegsp' });
    const names = Object.keys(cols);
    await qc(`INSERT INTO ga_gst_logins (book_id, gstin, system, mode, username, request_id, ${names.join(', ')})
              VALUES ($1, $2, 'irp', $3, 'demo_irp', $4, ${names.map((_, i) => `$${i + 5}`).join(', ')})`, [CI, BOOK_GSTIN, mode, req, ...Object.values(cols)]);
  };
  const sealed = L.gaSealSecret('a fictional value', { GA_GSP_TOKEN_KEY: KEY });
  for (const [mode, cols, why] of [
    ['test', { secret_enc: sealed, token_enc: 'test:irp:x' }, 'a test login keeps no password, even sealed'],
    ['test', { token_enc: sealed }, 'a test login holds only the stand-in\'s test: session'],
    ['sandbox', { secret_enc: IRP_PASSWORD, token_enc: sealed }, 'a password in plain text'],
    ['live', { secret_enc: sealed, token_enc: 'test:irp:x' }, 'a test session in live'],
    ['live', { secret_enc: sealed, token_enc: FAKE_TOKEN }, 'a session in plain text'],
  ]) {
    const { raw } = await refusedBy(qc => login(qc, mode, cols));
    assert.equal(raw.constraint, 'ga_gst_logins_sealed', why);
  }
  const { raw } = await refusedBy(qc => login(qc, 'test', { token_enc: null }));
  assert.equal(raw.constraint, 'ga_gst_logins_connected_has_session');
});

// ── Off, then test ──────────────────────────────────────────────────────────────────────────────────────────────────

test('the link starts off: only the view; sandbox and live are not offered while no provider is ready; only an admin sets the mode', gate, async () => {
  const view = ok(await link('viewer'), 'view');
  assert.deepEqual([view.mode, view.test, view.live, view.gstin], ['off', false, false, BOOK_GSTIN]);
  assert.deepEqual(view.modes.map(m => [m.mode, m.offered]), [['off', true], ['test', true], ['sandbox', false], ['live', false]]);
  assert.equal(view.provider.ready, false);
  assert.deepEqual(view.env.map(v => v.name), ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY']);
  assert.ok(view.env.every(v => v.present === false));
  assert.deepEqual(view.can, { connect: false, disconnect: false, mode: false }, 'a viewer may look, and do nothing');
  assert.equal(view.standin_otp, null, 'the test OTP is shown only in test mode');
  assert.equal(view.live_confirm, 'GO LIVE CI');
  assert.deepEqual(Object.keys(view.logins), ['gst', 'irp', 'ewb']);

  const before = await requests();
  const off = code(await call('POST', `/general-accounting/books/${CI}/gst-link/otp`, { username: 'demo_user' }, 'acct'), 409, 'GA_LINK_OFF');
  assert.equal(off.error, E.GA_SENTENCES.GA_LINK_OFF);
  assert.equal(await requests(), before, 'nothing logged: nothing was called');
  const notReady = code(await setMode('sandbox'), 409, 'GA_GSP_NOT_READY');
  assert.deepEqual(notReady.missing, ['GA_GSP_PROVIDER', 'GA_GSP_TOKEN_KEY']);
  code(await setMode('test', 'acct'), 403, 'GA_FORBIDDEN');
  code(await setMode('test', 'viewer'), 403, 'GA_FORBIDDEN');
  code(await setMode('lively'), 400, 'GA_BAD_INPUT');
  const on = ok(await setMode('test'), 'test mode');
  assert.deepEqual([on.mode, on.test, on.live, on.standin_otp], ['test', true, false, '575757']);
  assert.equal(ok(await setMode('test'), 'again').mode, 'test');
  const audit = await h.db.q(`SELECT action, user_name, before, after FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' ORDER BY id`, [CI]);
  assert.deepEqual(audit.map(a => [a.action, a.before?.mode, a.after?.mode, a.user_name]), [['mode', 'off', 'test', ACT.md.name]], 'one change, one audit row');
  const gsp = await h.db.one(`SELECT status, settings FROM ga_connectors WHERE book_id = $1 AND code = 'gsp'`, [CI]);
  assert.deepEqual([gsp.status, gsp.settings.mode], ['not_configured', 'test'], 'test mode never configures the connector a filing is confirmed by');
});

test('a GST portal login in test mode, by OTP: a wrong OTP refused and logged, the right one connects; the session is the stand-in\'s and never shown', gate, async () => {
  const path = `/general-accounting/books/${CI}/gst-link`;
  code(await call('POST', `${path}/otp`, { username: 'demo_user' }, 'md'), 403, 'GA_FORBIDDEN');      // an admin without compliance
  code(await call('POST', `${path}/otp`, { username: 'demo_user' }, 'viewer'), 403, 'GA_FORBIDDEN');
  code(await call('POST', `${path}/otp`, { username: 'demo_user', gstin: gstinOf('06', 'AABCG4321T') }, 'acct'), 400, 'GA_BAD_INPUT');
  code(await call('POST', `${path}/otp`, { username: 'has space' }, 'acct'), 400, 'GA_BAD_INPUT');
  const asked = ok(await call('POST', `${path}/otp`, { username: 'demo_user' }, 'acct'), 'otp');
  assert.deepEqual([asked.sent, asked.test_otp, asked.request.status, asked.request.mode, asked.request.test, asked.request.provider],
    [true, '575757', 'accepted', 'test', true, 'standin']);
  code(await call('POST', `${path}/otp/verify`, { username: 'demo_user', otp: '12' }, 'acct'), 400, 'GA_BAD_INPUT');
  const wrong = code(await call('POST', `${path}/otp/verify`, { username: 'demo_user', otp: '111111' }, 'acct'), 409, 'GA_GSP_REFUSED');
  assert.equal(wrong.gsp_code, 'GSP_WRONG_OTP');
  assert.equal(wrong.test, true);
  const logged = await h.db.one('SELECT status, error_code, payload FROM ga_gst_requests WHERE id = $1', [wrong.request_id]);
  assert.deepEqual([logged.status, logged.error_code], ['rejected', 'GSP_WRONG_OTP']);
  assert.deepEqual(logged.payload, { username: 'demo_user' }, 'what was sent, without the OTP');
  const made = ok(await call('POST', `${path}/otp/verify`, { username: 'demo_user', otp: '575757' }, 'acct'), 'verify');
  assert.deepEqual([made.login.system, made.login.mode, made.login.state, made.login.username, made.login.gstin], ['gst', 'test', 'connected', 'demo_user', BOOK_GSTIN]);
  assert.doesNotMatch(JSON.stringify(made), /test:gst:|"token"/);
  const row = await h.db.one('SELECT secret_enc, token_enc, token_expires_at, connected_by, request_id FROM ga_gst_logins WHERE id = $1', [made.login.id]);
  assert.equal(row.secret_enc, null);
  assert.match(row.token_enc, new RegExp(`^test:gst:${BOOK_GSTIN}:`));
  assert.ok(Math.abs(row.token_expires_at.getTime() - (Date.now() + 6 * H)) < 60000, 'six hours');
  assert.deepEqual([row.connected_by, row.request_id], [ACT.acct.name, made.request.id]);
  const view = ok(await link('viewer'), 'view');
  assert.equal(view.logins.gst.state, 'connected');
  assert.doesNotMatch(JSON.stringify(view), /test:gst:/);
  // the external CA holds compliance too
  ok(await call('POST', `${path}/otp`, { username: 'demo_user' }, 'ca'), 'the advisor may connect');
  const audit = await h.db.q(`SELECT entity, action FROM ga_audit_log WHERE book_id = $1 AND entity IN ('gst_login', 'gst_request') ORDER BY id`, [CI]);
  assert.deepEqual(audit.map(a => `${a.entity}:${a.action}`), ['gst_request:accepted', 'gst_request:rejected', 'gst_request:accepted', 'gst_login:connect', 'gst_request:accepted']);
});

test('IRP and e-way bill logins: none of a password in test mode; in sandbox sealed at rest; without the key nothing is kept, nothing is sent', gate, async () => {
  const path = `/general-accounting/books/${CI}/gst-link/logins`;
  code(await call('POST', path, { system: 'gst', username: 'demo_irp', password: IRP_PASSWORD }, 'acct'), 400, 'GA_BAD_INPUT');
  code(await call('POST', path, { system: 'irp', username: 'demo_irp', password: '' }, 'acct'), 400, 'GA_BAD_INPUT');
  const short = code(await call('POST', path, { system: 'irp', username: 'demo_irp', password: 'short' }, 'acct'), 409, 'GA_GSP_REFUSED');
  assert.equal(short.gsp_code, 'GSP_BAD_CREDENTIALS');
  const testIrp = ok(await call('POST', path, { system: 'irp', username: 'demo_irp', password: IRP_PASSWORD }, 'acct'), 'test irp');
  assert.deepEqual([testIrp.login.system, testIrp.login.mode, testIrp.login.has_password], ['irp', 'test', false]);
  const t = await h.db.one('SELECT secret_enc, token_enc FROM ga_gst_logins WHERE id = $1', [testIrp.login.id]);
  assert.equal(t.secret_enc, null, 'test mode keeps no password at all');
  assert.match(t.token_enc, /^test:irp:/);

  // A ready provider, but no key: sandbox is not offered
  setEnv(FAKE_ENV);
  const keyless = code(await setMode('sandbox'), 409, 'GA_GSP_NOT_READY');
  assert.deepEqual(keyless.missing, ['GA_GSP_TOKEN_KEY']);
  assert.equal(ok(await link('viewer'), 'view').modes.find(m => m.mode === 'sandbox').offered, false);
  setEnv({ GA_GSP_TOKEN_KEY: KEY });
  assert.equal(ok(await link('viewer'), 'view').modes.find(m => m.mode === 'sandbox').offered, true);
  const sb = ok(await setMode('sandbox'), 'sandbox');
  assert.deepEqual([sb.mode, sb.test, sb.provider.name, sb.standin_otp], ['sandbox', true, 'fakegsp', null]);
  assert.equal((await h.db.one(`SELECT status FROM ga_connectors WHERE book_id = $1 AND code = 'gsp'`, [CI])).status, 'not_configured', 'sandbox confirms nothing');

  const real = ok(await call('POST', path, { system: 'irp', username: 'demo_irp', password: IRP_PASSWORD }, 'acct'), 'sandbox irp');
  assert.deepEqual([real.login.mode, real.login.has_password, real.request.provider], ['sandbox', true, 'fakegsp']);
  const r = await h.db.one('SELECT secret_enc, token_enc FROM ga_gst_logins WHERE id = $1', [real.login.id]);
  assert.match(r.secret_enc, /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  assert.ok(!r.secret_enc.includes(IRP_PASSWORD), 'the column never holds the password');
  assert.equal(L.gaOpenSecret(r.secret_enc, { GA_GSP_TOKEN_KEY: KEY }), IRP_PASSWORD);
  assert.match(r.token_enc, /^v1\./);
  assert.equal(L.gaOpenSecret(r.token_enc, { GA_GSP_TOKEN_KEY: KEY }), `${FAKE_TOKEN}-authenticate`);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_gst_logins WHERE book_id = $1 AND system = 'irp' AND mode = 'test' AND status = 'connected'`, [CI]), 1,
    'the test-mode login is kept, labelled by its mode');
  // the key goes: nothing is kept, nothing is sent
  setEnv({ GA_GSP_TOKEN_KEY: null });
  const before = await requests();
  const calls = fakeCalls.length;
  const nokey = code(await call('POST', path, { system: 'ewb', username: 'demo_ewb', password: EWB_PASSWORD }, 'acct'), 409, 'GA_GSP_NOT_READY');
  assert.deepEqual(nokey.missing, ['GA_GSP_TOKEN_KEY']);
  assert.equal(await requests(), before, 'nothing recorded as sent');
  assert.equal(fakeCalls.length, calls, 'the provider was not called');
  setEnv({ GA_GSP_TOKEN_KEY: KEY });
  ok(await call('POST', path, { system: 'ewb', username: 'demo_ewb', password: EWB_PASSWORD }, 'acct'), 'sandbox ewb');
});

// ── gaLinkCall ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('gaLinkCall: the provider is called with no transaction open, then one records it; a repeated key answers the first; a key in flight is busy', gate, async () => {
  ok(await setMode('test'), 'back to test');
  const gstin = BOOK_GSTIN;
  let runs = 0;
  let hooked = 0;
  const save = async (p, ctx, input) => {
    runs += 1;
    // PG_POOL_MAX=1, as on Vercel: a pool query here hangs if a transaction holds the pool's one client
    const free = await Promise.race([h.db.q('SELECT 1 AS one').then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 5000))]);
    assert.equal(free, true, 'the pool is free while the provider is called');
    return p.gstr1Save(ctx, input);
  };
  const record = async (qc, oc, { request, result, mode }) => {
    hooked += 1;
    assert.equal(typeof qc, 'function');
    assert.equal((await oc('SELECT status FROM ga_gst_requests WHERE id = $1', [request.id])).status, 'accepted', 'the hook runs in the transaction that records the answer');
    return { kept: result.reference, mode };
  };
  const spec = key => ({ system: 'gst', operation: 'gstr1Save', gstin, subject: '2026-11', idempotencyKey: key, input: { period: '2026-11', payload: { gstin, fp: '112026', b2b: [] } } });
  const first = await L.gaLinkCall(CI, spec('k-first-0001'), ACT.acct, save, { record });
  assert.deepEqual([first.request.status, first.request.mode, first.request.reference, first.recorded.mode], ['accepted', 'test', first.result.reference, 'test']);
  assert.match(first.request.reference, /^TEST-R1-112026-/);
  const again = await L.gaLinkCall(CI, spec('k-first-0001'), ACT.acct, save, { record });
  assert.deepEqual([again.request.id, again.result, again.replayed, runs, hooked], [first.request.id, first.result, true, 1, 1], 'the first answer; the portal is not asked again');
  await assert.rejects(L.gaLinkCall(CI, { ...spec('k-first-0001'), operation: 'gstr3bSave' }, ACT.acct, save), e => e.body?.code === 'GA_BAD_INPUT' && e.body.field === 'idempotency_key');
  // the stored row: what was sent, what came back, who and when
  const row = await h.db.one('SELECT * FROM ga_gst_requests WHERE id = $1', [first.request.id]);
  assert.deepEqual([row.status, row.subject, row.made_by, row.provider, row.idempotency_key], ['accepted', '2026-11', ACT.acct.name, 'standin', 'k-first-0001']);
  assert.deepEqual(row.payload, spec('').input);
  assert.ok(row.finished_at instanceof Date);

  // a key in flight: the second copy is told to wait, and the first still lands
  let release;
  const gateOpen = new Promise(resolve => { release = resolve; });
  let started;
  const isStarted = new Promise(resolve => { started = resolve; });
  const slow = async (p, ctx, input) => { started(); await gateOpen; return p.gstr1Save(ctx, input); };
  const pending = L.gaLinkCall(CI, spec('k-flight-0002'), ACT.acct, slow);
  await isStarted;
  await assert.rejects(L.gaLinkCall(CI, spec('k-flight-0002'), ACT.acct, slow), e => e.status === 409 && e.body.code === 'GA_LINK_BUSY');
  assert.equal((await h.db.one(`SELECT status FROM ga_gst_requests WHERE idempotency_key = 'k-flight-0002'`)).status, 'sent', 'claimed before it left');
  release();
  assert.equal((await pending).request.status, 'accepted');
  await assert.rejects(L.gaLinkCall(CI, { ...spec('bad key!'), idempotencyKey: 'bad key!' }, ACT.acct, save), e => e.body?.code === 'GA_BAD_INPUT');
});

test('gaLinkCall: a refusal and a failure are logged as such and change nothing else; the same key gets the same refusal; an expired session is marked', gate, async () => {
  const gstin = BOOK_GSTIN;
  const loginsBefore = await h.db.q('SELECT id, status FROM ga_gst_logins WHERE book_id = $1 ORDER BY id', [CI]);
  let hooked = 0;
  const record = async () => { hooked += 1; };
  const spec = (key, operation = 'gstr1Save') => ({ system: 'gst', operation, gstin, subject: '2026-12', idempotencyKey: key, input: { period: '2026-12' } });
  const no = await L.gaLinkCall(CI, spec('k-refused-0003'), ACT.acct, async () => { throw new P.GspError('GSP_TEST_REFUSAL', 'The portal said no to this, plainly.'); }, { record })
    .then(() => null, e => e);
  assert.deepEqual([no.status, no.body.code, no.message, no.body.gsp_code], [409, 'GA_GSP_REFUSED', 'The portal said no to this, plainly.', 'GSP_TEST_REFUSAL']);
  assert.equal((await h.db.one('SELECT status FROM ga_gst_requests WHERE id = $1', [no.body.request_id])).status, 'rejected');
  let runs = 0;
  const boom = async () => { runs += 1; throw new Error('boom: a fictional stack with gsp.sandbox.invalid in it'); };
  const failed = await L.gaLinkCall(CI, spec('k-failed-0004'), ACT.acct, boom, { record }).then(() => null, e => e);
  assert.deepEqual([failed.status, failed.body.code, failed.message], [502, 'GA_GSP_FAILED', E.GA_SENTENCES.GA_GSP_FAILED]);
  const frow = await h.db.one('SELECT status, error, error_code FROM ga_gst_requests WHERE id = $1', [failed.body.request_id]);
  assert.deepEqual([frow.status, frow.error_code], ['failed', 'GSP_FAILED']);
  assert.doesNotMatch(`${frow.error} ${JSON.stringify(failed.body)} ${failed.message}`, /boom|sandbox\.invalid/, 'the exception\'s own words go nowhere');
  const twice = await L.gaLinkCall(CI, spec('k-failed-0004'), ACT.acct, boom, { record }).then(() => null, e => e);
  assert.deepEqual([twice.status, twice.body.code, twice.body.request_id, runs], [502, 'GA_GSP_FAILED', failed.body.request_id, 1], 'the same refusal; not sent again');
  const unkeyed = await L.gaLinkCall(CI, { ...spec(null, 'returnStatus'), idempotencyKey: null, input: { reference: 'x' } }, ACT.acct, boom).then(() => null, e => e);
  assert.equal(unkeyed.body.code, 'GA_GSP_FAILED');
  assert.equal((await h.db.one('SELECT status, idempotency_key FROM ga_gst_requests WHERE id = $1', [unkeyed.body.request_id])).status, 'failed', 'a read is logged too, once it is done');
  assert.equal(hooked, 0, 'nothing is recorded for a call that did not succeed');
  assert.deepEqual(await h.db.q('SELECT id, status FROM ga_gst_logins WHERE book_id = $1 ORDER BY id', [CI]), loginsBefore, 'and nothing else changed');

  // the GST portal's session lapses: the call is refused, logged, and the login marked expired
  const gst = await h.db.one(`SELECT id FROM ga_gst_logins WHERE book_id = $1 AND system = 'gst' AND mode = 'test' AND status = 'connected'`, [CI]);
  const lapsed = await L.gaLinkCall(CI, spec(null), ACT.acct, (p, ctx, input) => p.gstr1Save(ctx, input), { now: () => new Date(Date.now() + 7 * H) }).then(() => null, e => e);
  assert.equal(lapsed.body.gsp_code, 'GSP_SESSION_EXPIRED');
  assert.equal((await h.db.one('SELECT status FROM ga_gst_logins WHERE id = $1', [gst.id])).status, 'expired');
  assert.equal(ok(await link('viewer'), 'view').logins.gst.state, 'expired');
  // connecting again replaces it: the old row disconnected, its session wiped
  ok(await call('POST', `/general-accounting/books/${CI}/gst-link/otp`, { username: 'demo_user' }, 'acct'), 'otp');
  const again = ok(await call('POST', `/general-accounting/books/${CI}/gst-link/otp/verify`, { username: 'demo_user', otp: '575757', idempotency_key: 'k-verify-0005' }, 'acct'), 'verify');
  const old = await h.db.one('SELECT status, token_enc, secret_enc, disconnected_by FROM ga_gst_logins WHERE id = $1', [gst.id]);
  assert.deepEqual([old.status, old.token_enc, old.secret_enc, old.disconnected_by], ['disconnected', null, null, ACT.acct.name]);
  // the same verify twice (a double click) answers the login the first made
  const replay = ok(await call('POST', `/general-accounting/books/${CI}/gst-link/otp/verify`, { username: 'demo_user', otp: '575757', idempotency_key: 'k-verify-0005' }, 'acct'), 'replay');
  assert.deepEqual([replay.login.id, replay.request.id, replay.replayed], [again.login.id, again.request.id, true]);
});

// ── Live ────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('live: refused without the typed confirmation or with a variable missing; then the three connectors are configured, a call with a variable gone is refused plainly, and leaving live un-configures', gate, async () => {
  setEnv({ ...FAKE_ENV, GA_GSP_TOKEN_KEY: KEY });
  const confirm = ok(await link('md'), 'view').live_confirm;
  assert.equal(confirm, 'GO LIVE CI');
  assert.equal(code(await setMode('live'), 400, 'GA_BAD_INPUT').field, 'confirm');
  assert.equal(code(await setMode('live', 'md', 'go live ci'), 400, 'GA_BAD_INPUT').field, 'confirm', 'typed exactly');
  assert.equal(code(await setMode('live', 'md', 'GO LIVE DP'), 400, 'GA_BAD_INPUT').field, 'confirm', 'another book\'s phrase');
  setEnv({ GA_GSP_API_SECRET: null });
  assert.deepEqual(code(await setMode('live', 'md', confirm), 409, 'GA_GSP_NOT_READY').missing, ['GA_GSP_API_SECRET']);
  assert.equal(ok(await link('md'), 'view').mode, 'test', 'unchanged');
  setEnv({ GA_GSP_API_SECRET: FAKE_ENV.GA_GSP_API_SECRET });
  code(await setMode('live', 'acct', confirm), 403, 'GA_FORBIDDEN');
  const live = ok(await setMode('live', 'md', confirm), 'live');
  assert.deepEqual([live.mode, live.live, live.test], ['live', true, false]);
  const statuses = await h.db.q(`SELECT code, status FROM ga_connectors WHERE book_id = $1 AND code IN ('gsp', 'irp_einvoice', 'ewaybill') ORDER BY code`, [CI]);
  assert.deepEqual(statuses.map(s => [s.code, s.status]), [['ewaybill', 'configured'], ['gsp', 'configured'], ['irp_einvoice', 'configured']]);
  // a call in live goes to the provider
  const calls = fakeCalls.length;
  const sent = ok(await call('POST', `/general-accounting/books/${CI}/gst-link/otp`, { username: 'demo_user' }, 'acct'), 'live otp');
  assert.deepEqual([sent.request.mode, sent.request.test, sent.request.provider, sent.test_otp], ['live', false, 'fakegsp', null]);
  assert.equal(fakeCalls.length, calls + 1);
  // a variable goes: refused plainly, nothing sent, nothing recorded as sent
  setEnv({ GA_GSP_API_KEY: null });
  const before = await requests();
  assert.deepEqual(code(await call('POST', `/general-accounting/books/${CI}/gst-link/otp`, { username: 'demo_user' }, 'acct'), 409, 'GA_GSP_NOT_READY').missing, ['GA_GSP_API_KEY']);
  await assert.rejects(L.gaLinkCall(CI, { system: 'gst', operation: 'gstr1Save', gstin: BOOK_GSTIN, subject: '2026-11', idempotencyKey: 'k-live-0006', input: {} }, ACT.acct,
    (p, ctx, input) => p.gstr1Save(ctx, input)), e => e.body?.code === 'GA_GSP_NOT_READY');
  assert.equal(await requests(), before, 'nothing recorded');
  assert.equal(fakeCalls.length, calls + 1, 'nothing sent');
  setEnv({ GA_GSP_API_KEY: FAKE_ENV.GA_GSP_API_KEY });
  ok(await setMode('test'), 'leave live');
  const after = await h.db.q(`SELECT code, status FROM ga_connectors WHERE book_id = $1 AND code IN ('gsp', 'irp_einvoice', 'ewaybill') ORDER BY code`, [CI]);
  assert.ok(after.every(s => s.status === 'not_configured'), JSON.stringify(after));
  const modes = await h.db.q(`SELECT before, after, reason FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'mode' ORDER BY id`, [CI]);
  assert.deepEqual(modes.map(m => `${m.before.mode}>${m.after.mode}`), ['off>test', 'test>sandbox', 'sandbox>test', 'test>live', 'live>test']);
  assert.match(modes[3].reason, /typed/);
});

// ── Disconnecting ───────────────────────────────────────────────────────────────────────────────────────────────────

test('disconnect: by compliance or an admin, the secrets wiped, audited; never by a viewer; another book\'s path finds nothing', gate, async () => {
  const sandboxIrp = await h.db.one(`SELECT id FROM ga_gst_logins WHERE book_id = $1 AND system = 'irp' AND mode = 'sandbox' AND status = 'connected'`, [CI]);
  const testIrp = await h.db.one(`SELECT id FROM ga_gst_logins WHERE book_id = $1 AND system = 'irp' AND mode = 'test' AND status = 'connected'`, [CI]);
  const off = (id, who, book = CI) => call('POST', `/general-accounting/books/${book}/gst-link/logins/${id}/disconnect`, {}, who);
  code(await off(testIrp.id, 'viewer'), 403, 'GA_FORBIDDEN');
  code(await off(testIrp.id, 'md', DP), 404, 'GA_NOT_FOUND');
  code(await off('x', 'md'), 404, 'GA_NOT_FOUND');
  const byAdmin = ok(await off(sandboxIrp.id, 'md'), 'an admin removes any login');
  assert.deepEqual([byAdmin.login.state, byAdmin.changed], ['disconnected', true]);
  const gone = await h.db.one('SELECT status, secret_enc, token_enc, disconnected_by FROM ga_gst_logins WHERE id = $1', [sandboxIrp.id]);
  assert.deepEqual([gone.status, gone.secret_enc, gone.token_enc, gone.disconnected_by], ['disconnected', null, null, ACT.md.name]);
  assert.equal(ok(await off(testIrp.id, 'acct'), 'compliance disconnects').login.state, 'disconnected');
  assert.equal(ok(await off(testIrp.id, 'acct'), 'again').changed, false);
  const audit = await h.db.q(`SELECT user_name FROM ga_audit_log WHERE entity = 'gst_login' AND action = 'disconnect' AND entity_id = ANY($1::int[]) ORDER BY id`, [[sandboxIrp.id, testIrp.id]]);
  assert.deepEqual(audit.map(a => a.user_name), [ACT.md.name, ACT.acct.name], 'each once');
});

// ── The request log and the connectors page ─────────────────────────────────────────────────────────────────────────

test('the request log: newest first, a page at a time, each row labelled with its mode', gate, async () => {
  const base = `/general-accounting/books/${CI}/gst-link/requests`;
  const page = ok(await call('GET', base, null, 'viewer'), 'page 1');
  assert.equal(page.page, 1);
  assert.equal(page.total, await requests());
  assert.ok(page.requests.length > 5 && page.requests.length <= page.page_size);
  assert.deepEqual(page.requests.map(r => r.id), [...page.requests.map(r => r.id)].sort((a, b) => b - a), 'newest first');
  assert.ok(page.requests.every(r => typeof r.test === 'boolean' && r.mode && r.operation_label));
  assert.ok(page.requests.every(r => !('payload' in r) && !('summary' in r)), 'the list carries neither what was sent nor what came back');
  code(await call('GET', `${base}?page=0`, null, 'viewer'), 400, 'GA_BAD_INPUT');
  code(await call('GET', `${base}?page=x`, null, 'viewer'), 400, 'GA_BAD_INPUT');
  assert.deepEqual(ok(await call('GET', `${base}?page=999`, null, 'viewer'), 'far').requests, []);
  code(await call('GET', base, null, 'dpOnly'), 403, 'GA_FORBIDDEN');
});

test('the connectors page shows the link\'s mode and each login\'s state on the GSP, IRP and e-way bill rows', gate, async () => {
  const view = ok(await call('GET', `/general-accounting/connectors?book=${CI}`, null, 'viewer'), 'connectors');
  const row = c => view.connectors.find(x => x.code === c);
  for (const c of ['gsp', 'irp_einvoice', 'ewaybill']) {
    assert.equal(row(c).link.mode, 'test', c);
    assert.equal(row(c).status_text, L.GA_LINK_MODE_INFO.test.label, c);
  }
  assert.equal(row('gsp').link.login.state, 'connected');
  assert.equal(row('gsp').link.login.system, 'gst');
  assert.equal(row('irp_einvoice').link.login.state, 'disconnected');
  assert.equal(row('traces').status_text, 'Not connected', 'the other connectors are as they were');
  assert.equal(row('traces').link, null);
});

test('who may: another book\'s login sees nothing of this book\'s link; a grant limited to some departments is refused', gate, async () => {
  code(await link('dpOnly'), 403, 'GA_FORBIDDEN');
  code(await link('plant'), 403, 'GA_FORBIDDEN');
  await h.db.q(`UPDATE ga_access SET scope = '{"dimension_values":[1]}'::jsonb WHERE user_id = $1 AND book_id = $2`, [h.users.viewer.id, CI]);
  AC.gaForgetAccess();
  try {
    const r = await link('viewer');
    code(r, 403, 'GA_FORBIDDEN');
    assert.match(r.body.error, /limited to some departments/);
  } finally {
    await h.db.q(`UPDATE ga_access SET scope = '{}'::jsonb WHERE user_id = $1 AND book_id = $2`, [h.users.viewer.id, CI]);
    AC.gaForgetAccess();
  }
});

// ── Last: no secret anywhere it must not be ─────────────────────────────────────────────────────────────────────────

test('no secret anywhere: not in an answer, an audit row, the request log, or a column unsealed', gate, async () => {
  const testTokens = (await h.db.q(`SELECT token_enc FROM ga_gst_logins WHERE mode = 'test' AND token_enc IS NOT NULL`)).map(r => r.token_enc);
  assert.ok(testTokens.length >= 1, 'non-vacuous: a live test session is kept');
  const secrets = [IRP_PASSWORD, EWB_PASSWORD, KEY, FAKE_TOKEN, FAKE_ENV.GA_GSP_API_KEY, FAKE_ENV.GA_GSP_API_SECRET, 'fictional-base-9931', ...testTokens];
  const where = {
    answers: JSON.stringify(answers),
    audit: JSON.stringify(await h.db.q('SELECT before, after, reason FROM ga_audit_log WHERE book_id = $1', [CI])),
    requests: JSON.stringify(await h.db.q('SELECT payload, summary, error, reference, subject FROM ga_gst_requests WHERE book_id = $1', [CI])),
    connectors: JSON.stringify(await h.db.q('SELECT settings, notes FROM ga_connectors WHERE book_id = $1', [CI])),
    logins: JSON.stringify(await h.db.q(`SELECT secret_enc, token_enc FROM ga_gst_logins WHERE mode <> 'test'`)),
  };
  assert.ok(answers.length > 30, `non-vacuous: ${answers.length} answers read`);
  for (const [place, text] of Object.entries(where)) {
    for (const secret of secrets) assert.ok(!text.includes(secret), `${place} holds ${secret.slice(0, 12)}…`);
  }
  assert.doesNotMatch(where.answers, /"(token|password|secret_enc|token_enc|otp)"\s*:/, 'no secret field is ever named in an answer');
  assert.doesNotMatch(where.requests, /"(otp|password|token)"\s*:/, 'nor kept with a request');
});
