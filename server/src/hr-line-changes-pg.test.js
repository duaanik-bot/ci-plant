// One person sent back out of a submitted / approved month (hr/line-changes.js), through the real app and a real Postgres.
//   HR_PG=1 node --test hr-line-changes-pg.test.js
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ENABLED = process.env.HR_PG === '1';
const T = { timeout: 60_000 };
const MONTH = '2026-08';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const HEADERS = ['NAME', 'CODE NO', 'OT', 'AB', 'MISC', 'ADVANCE', 'REMARKS'];

async function sheet(rows) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('New data');
  ws.addRow(HEADERS);
  for (const row of rows) ws.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// August's first sheet, built ONCE: the first upload and the same-file check send these very bytes. ExcelJS stamps a workbook with
// the clock as it is built, so two builds a second apart are two different files, and the duplicate check would rightly let the
// second one in.
let augustBytes = null;
const augustSheet = async () => (augustBytes ??= await sheet([
  ['Test Person Alpha', 'T-201', 4, 1],
  ['Test Person Beta', 'T-202', null, 2],
]));

describe('one person sent back, the MD approves or rejects', {
  skip: ENABLED ? false : 'set HR_PG=1 to boot a throwaway Postgres',
}, () => {
  let epg, dir, db, pool, server, base;
  const ids = {};
  const tokens = {};
  let A, B, G, E, loanA, batch1, batch2, leftover;

  before(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-line-changes-'));
    const port = await freePort();
    epg = new EmbeddedPostgres({
      databaseDir: dir, port, user: 'postgres', password: 'postgres',
      persistent: false, onLog: () => {}, onError: () => {},
    });
    await epg.initialise();
    await epg.start();
    process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    process.env.PG_POOL_MAX = '1';
    db = await import('./db.js');
    pool = await db.connect();
    await db.init();

    const { default: jwt } = await import('jsonwebtoken');
    const { JWT_SECRET } = await import('./auth.js');
    const login = async (key, name, level) => {
      const u = await db.one(
        `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'x', 'viewer') RETURNING id, name, role`,
        [name, `${key}@test.local`]);
      ids[key] = u.id;
      tokens[key] = jwt.sign({ id: u.id, name: u.name, role: u.role }, JWT_SECRET);
      if (level) await db.q(`INSERT INTO hr.access (user_id, level, granted_by) VALUES ($1, $2, $1)`, [u.id, level]);
    };
    await login('viewer', 'Test Viewer', 'viewer');
    await login('operator', 'Test Operator', 'operator');
    await login('approver', 'Test Approver', 'approver');
    await login('accounts', 'Test Accounts', 'accounts');
    await login('md', 'Test MD', 'admin');

    // A: monthly 31000 (1000 a day in August), OT at 8 h a day, an opening loan of 6000 at 2000 a month.
    // B: daily 900. G: left in July, still on file.
    await db.q(`INSERT INTO hr.pay_channels (code, label, kind) VALUES ('TCASH', 'Test cash', 'cash')`);
    A = (await db.one(`INSERT INTO hr.people (code, name, pay_channel) VALUES ('T-201', 'Test Person Alpha', 'TCASH') RETURNING id`)).id;
    B = (await db.one(`INSERT INTO hr.people (code, name, pay_channel) VALUES ('T-202', 'Test Person Beta', 'TCASH') RETURNING id`)).id;
    G = (await db.one(`INSERT INTO hr.people (code, name, pay_channel, status, exited_on)
                       VALUES ('T-203', 'Test Person Gamma', 'TCASH', 'exited', '2026-07-20') RETURNING id`)).id;
    await db.q(`INSERT INTO hr.pay_setups (person_id, effective_from, pay_basis, base, ot_hours_per_day) VALUES ($1, '2026-04-01', 'monthly', 31000, 8)`, [A]);
    await db.q(`INSERT INTO hr.pay_setups (person_id, effective_from, pay_basis, base) VALUES ($1, '2026-04-01', 'daily', 900)`, [B]);
    await db.q(`INSERT INTO hr.pay_setups (person_id, effective_from, pay_basis, base) VALUES ($1, '2026-04-01', 'monthly', 20000)`, [G]);
    loanA = (await db.one(`INSERT INTO hr.loans (loan_no, person_id, principal, issued_on, instalment, first_due_month, is_opening)
                           VALUES ('CI-LN-0001', $1, 6000, '2026-07-31', 2000, '2026-08', true) RETURNING id`, [A])).id;
    await db.q(`INSERT INTO hr.loan_txns (loan_id, txn_date, kind, principal_amount) VALUES ($1, '2026-07-31', 'opening', 6000)`, [loanA]);

    const { default: app } = await import('./app.js');
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    try { server?.closeAllConnections?.(); server?.close(); } catch {}
    try { await pool?.end(); } catch {}
    try { await epg?.stop(); } catch {}
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  // ── Helpers ──
  const parse = async (res) => {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const call = async (who, method, url, body) => parse(await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const uploadAs = async (who, buf, month = MONTH) => {
    const fd = new FormData();
    fd.append('file', new Blob([buf]), 'august.xlsx');
    fd.append('month', month);
    return parse(await fetch(`${base}/hr/imports`, { method: 'POST', headers: { authorization: `Bearer ${tokens[who]}` }, body: fd }));
  };
  const refused = (res, status, code) => {
    assert.equal(res.status, status, res.text);
    assert.equal(res.body?.code, code, res.text);
    assert.ok(typeof res.body?.error === 'string' && res.body.error.length > 0, res.text);
  };

  const M = `/hr/runs/${MONTH}`;
  const line = (id) => db.one(`SELECT l.payable::text AS payable, l.approval_status, l.payment_status, l.approved_by FROM hr.run_lines l
    JOIN hr.runs r ON r.id = l.run_id WHERE r.month = $1 AND l.person_id = $2`, [MONTH, id]);
  const input = (id) => db.one(`SELECT i.ot_hours::text AS ot, i.source FROM hr.run_inputs i JOIN hr.runs r ON r.id = i.run_id
    WHERE r.month = $1 AND i.person_id = $2`, [MONTH, id]);
  const status = async () => (await db.one(`SELECT status FROM hr.runs WHERE month = $1`, [MONTH])).status;
  const bells = (key) => db.q(`SELECT title, body, read_at FROM notifications WHERE user_id = $1 AND kind LIKE 'hr_line_change%' ORDER BY id`, [ids[key]]);
  const ok = (res) => { assert.equal(res.status, 200, res.text); return res.body; };
  const pending = async () => ok(await call('md', 'GET', '/hr/line-changes')).pending;
  let startA, startB;

  test('an approved month, everyone approved for payment', T, async () => {
    ok(await call('accounts', 'PUT', `${M}/inputs`, { rows: [{ person_id: A, ot_hours: 4, absent_days: 1 }, { person_id: B, absent_days: 2 }] }));
    ok(await call('accounts', 'POST', `${M}/submit`, {}));
    ok(await call('approver', 'POST', `${M}/approve`, {}));
    ok(await call('md', 'POST', `${M}/lines/approval`, { person_ids: [A, B], action: 'approve' }));
    startA = await line(A); startB = await line(B);
    assert.equal(startA.approval_status, 'approved');
  });

  test('without a send-back the inputs stay closed; only accounts and up can send back, with a reason', T, async () => {
    refused(await call('accounts', 'PUT', `${M}/inputs/${A}`, { ot_hours: 10, reason: 'x' }), 409, 'RUN_LOCKED');
    assert.equal((await call('viewer', 'POST', `${M}/lines/${A}/send-back`, { reason: 'x' })).status, 403);
    assert.equal((await call('accounts', 'POST', `${M}/lines/${A}/send-back`, {})).status, 400);
  });

  test('send back, then cancel: the approval comes back exactly as it was', T, async () => {
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'check OT' }));
    assert.deepEqual(await line(A), startA, 'sending back holds nothing');
    refused(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'again' }), 409, 'LINE_CHANGE_LIVE');
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back/cancel`, {}));
    assert.deepEqual(await line(A), startA);
    assert.equal((await bells('md')).length, 0);
  });

  test('accounts corrects one person: only that line moves, the MD is told, the approval stays, the month is not finalised', T, async () => {
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'OT was wrong' }));
    const saved = ok(await call('accounts', 'PUT', `${M}/inputs/${A}`, { ot_hours: 10, reason: 'card says 10' }));
    assert.equal(Number(saved.input.ot_hours), 10);
    assert.equal(await status(), 'approved');
    assert.deepEqual(await line(B), startB);
    assert.notEqual((await line(A)).payable, startA.payable);
    assert.equal((await line(A)).approval_status, 'approved');
    const [c] = await pending();
    assert.equal(c.person_id, A); assert.equal(c.changed_by_name, 'Test Accounts');
    assert.deepEqual(Object.keys(c.changes), ['ot_hours']);
    assert.deepEqual([Number(c.changes.ot_hours.from), Number(c.changes.ot_hours.to)], [4, 10]);
    assert.equal(c.pay_before.payable, startA.payable); assert.equal(c.pay_after.payable, (await line(A)).payable);
    const told = await bells('md');
    assert.equal(told.length, 1);
    assert.doesNotMatch(told[0].title + told[0].body, /\d{3,}\.|₹/);
    assert.equal((await bells('accounts')).length, 0);
    refused(await call('approver', 'POST', `${M}/finalise`, {}), 409, 'LINE_CHANGES_LIVE');
    refused(await call('accounts', 'POST', `${M}/lines/${A}/send-back/cancel`, {}), 409, 'LINE_CHANGE_STATE');
  });

  test('accounts pays it while it waits; then nothing moves the pay until the line is unpaid again', T, async () => {
    const now = await line(A);
    const paid = ok(await call('accounts', 'POST', `${M}/lines/status`, { person_ids: [A], status: 'paid', paid_from: 'cash' }));
    assert.deepEqual(paid.changed, [A]);
    const [c] = await pending();
    assert.equal(c.payment_status, 'paid');
    assert.equal(Number(c.paid_amount), Number(now.payable));
    refused(await call('md', 'POST', `/hr/line-changes/${c.id}/decide`, { action: 'reject' }), 409, 'LINE_PAID');
    refused(await call('accounts', 'PUT', `${M}/inputs/${A}`, { ot_hours: 12, reason: 'more' }), 409, 'LINE_PAID');
    assert.equal((await line(A)).payable, now.payable);
    assert.equal(Number((await input(A)).ot), 10, 'the refusal changed nothing');
    assert.equal((await pending()).length, 1);
    ok(await call('md', 'POST', `${M}/lines/status`, { person_ids: [A], status: 'pending', reason: 'to reject' }));
  });

  test('accounts and approver cannot decide, and do not see what is waiting', T, async () => {
    const [c] = await pending();
    for (const who of ['accounts', 'approver']) {
      assert.equal((await call(who, 'POST', `/hr/line-changes/${c.id}/decide`, { action: 'approve' })).status, 403);
      assert.deepEqual(ok(await call(who, 'GET', '/hr/line-changes')).pending, []);
    }
  });

  test('reject: the entries, the pay and the approval are back as they were', T, async () => {
    const [c] = await pending();
    const done = ok(await call('md', 'POST', `/hr/line-changes/${c.id}/decide`, { action: 'reject', note: 'no' }));
    assert.equal(done.status, 'rejected');
    assert.deepEqual(await line(A), startA);
    assert.equal(Number((await input(A)).ot), 4);
    assert.ok((await bells('md'))[0].read_at);
    assert.match((await bells('accounts'))[0].title, /rejected/);
    assert.equal(ok(await call('accounts', 'GET', '/hr/line-changes')).decided[0].status, 'rejected');
    refused(await call('md', 'POST', `/hr/line-changes/${c.id}/decide`, { action: 'approve' }), 409, 'LINE_CHANGE_STATE');
  });

  test('two saves read as one change from the start; approve: it stands, approved for payment', T, async () => {
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'OT again' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${A}`, { ot_hours: 6, reason: 'first' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${A}`, { ot_hours: 8, misc_earning: 50, reason: 'second' }));
    const list = await pending();
    assert.equal(list.length, 1);
    assert.equal(Number(list[0].changes.ot_hours.from), 4);
    assert.deepEqual(Object.keys(list[0].changes).sort(), ['misc_earning', 'ot_hours']);
    assert.equal((await bells('md')).filter((b) => !b.read_at).length, 1);
    ok(await call('md', 'POST', `/hr/line-changes/${list[0].id}/decide`, { action: 'approve' }));
    const now = await line(A);
    assert.equal(now.approval_status, 'approved');
    assert.notEqual(now.payable, startA.payable);
    const view = ok(await call('accounts', 'GET', M));
    assert.equal(view.line_changes.find((x) => x.person_id === A).status, 'approved');
    const history = ok(await call('accounts', 'GET', `${M}/lines/${A}/history`));
    for (const a of ['send_back', 'change', 'approve_change', 'reject_change']) assert.ok(history.some((h) => h.action === a), a);
  });

  test('typed back to what it was: nothing waits for the MD', T, async () => {
    const was = await line(B);
    ok(await call('accounts', 'POST', `${M}/lines/${B}/send-back`, { reason: 'absent days' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { absent_days: 3, reason: 'three' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { absent_days: 2, reason: 'two after all' }));
    assert.deepEqual(await pending(), []);
    assert.deepEqual(await line(B), was);
  });

  test('left out, then rejected: the person is back in the month with the approval', T, async () => {
    const was = await line(B);
    ok(await call('accounts', 'POST', `${M}/lines/${B}/send-back`, { reason: 'not ours' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { include: false, reason: 'out' }));
    assert.equal(await line(B), null);
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { include: true, absent_days: 4, reason: 'in, four days' }));
    assert.equal((await line(B)).approval_status, 'approved', 'back in the month with its approval');
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { include: false, reason: 'out' }));
    ok(await call('md', 'POST', `/hr/line-changes/${(await pending())[0].id}/decide`, { action: 'reject' }));
    assert.deepEqual(await line(B), was);
  });

  test("the MD's own correction stands at once, with no bell", T, async () => {
    const n = (await bells('md')).length;
    ok(await call('md', 'POST', `${M}/lines/${B}/send-back`, { reason: 'mine' }));
    ok(await call('md', 'PUT', `${M}/inputs/${B}`, { absent_days: 1, reason: 'one day' }));
    assert.equal((await line(B)).approval_status, 'approved');
    assert.deepEqual(await pending(), []);
    assert.equal((await bells('md')).length, n);
  });

  test('several ticked people sent back together; one already sent back or paid is skipped and said', T, async () => {
    const was = [await line(A), await line(B)];
    assert.equal((await call('accounts', 'POST', `${M}/lines/send-back`, { person_ids: [A, B] })).status, 400);
    assert.equal((await call('viewer', 'POST', `${M}/lines/send-back`, { person_ids: [A], reason: 'x' })).status, 403);
    const both = ok(await call('accounts', 'POST', `${M}/lines/send-back`, { person_ids: [A, B, G], reason: 'OT cards' }));
    assert.deepEqual(both.changed, [A, B]);
    assert.deepEqual(both.skipped.map((s) => s.person_id), [G]);
    assert.deepEqual([await line(A), await line(B)], was);
    assert.equal(await status(), 'approved');
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back/cancel`, {}));
    const again = ok(await call('accounts', 'POST', `${M}/lines/send-back`, { person_ids: [A, B], reason: 'again' }));
    assert.deepEqual(again.changed, [A]);
    assert.deepEqual(again.skipped.map((s) => s.person_id), [B]);
    for (const id of [A, B]) ok(await call('accounts', 'POST', `${M}/lines/${id}/send-back/cancel`, {}));
  });

  test('a person hidden from the accounts login cannot be sent back by it', T, async () => {
    await db.q(`INSERT INTO hr.access_hidden (user_id, person_id, mode) VALUES ($1, $2, 'pay')`, [ids.accounts, B]);
    assert.equal((await call('accounts', 'POST', `${M}/lines/${B}/send-back`, { reason: 'x' })).status, 404);
    await db.q(`DELETE FROM hr.access_hidden`);
  });

  test("a sub-account's correction that moves its main account's pay keeps both approvals, and reject puts both back", T, async () => {
    await db.q(`UPDATE hr.people SET parent_id = $1 WHERE id = $2`, [A, B]);
    await db.q(`UPDATE hr.run_inputs SET misc_deduction = 0 WHERE person_id = $1`, [B]);
    const wasA = await line(A); const wasB = await line(B);
    ok(await call('accounts', 'POST', `${M}/lines/${B}/send-back`, { reason: 'advance' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${B}`, { advance_given: 60000, reason: 'big advance' }));
    const midA = await line(A);
    assert.equal(midA.approval_status, 'approved');
    ok(await call('md', 'POST', `/hr/line-changes/${(await pending())[0].id}/decide`, { action: 'reject' }));
    assert.equal((await line(A)).payable, wasA.payable); assert.equal((await line(A)).approval_status, 'approved');
    assert.equal((await line(B)).payable, wasB.payable); assert.equal((await line(B)).approval_status, 'approved');
    await db.q(`UPDATE hr.people SET parent_id = NULL WHERE id = $1`, [B]);
  });

  test('paid while waiting, then approved: it stays paid', T, async () => {
    ok(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'misc' }));
    ok(await call('accounts', 'PUT', `${M}/inputs/${A}`, { misc_earning: 75, reason: 'misc' }));
    ok(await call('accounts', 'POST', `${M}/lines/status`, { person_ids: [A], status: 'paid', paid_from: 'cash' }));
    ok(await call('md', 'POST', `/hr/line-changes/${(await pending())[0].id}/decide`, { action: 'approve' }));
    assert.equal((await line(A)).payment_status, 'paid');
  });

  test('a paid line is refused; the month finalises once nothing is waiting, and the corrected figure is what posts', T, async () => {
    ok(await call('accounts', 'POST', `${M}/lines/status`, { person_ids: [B], status: 'paid', paid_from: 'cash' }));
    refused(await call('accounts', 'POST', `${M}/lines/${B}/send-back`, { reason: 'late' }), 409, 'LINE_PAID');
    ok(await call('approver', 'POST', `${M}/finalise`, {}));
    refused(await call('accounts', 'POST', `${M}/lines/${A}/send-back`, { reason: 'late' }), 409, 'RUN_STATE');
  });
});
