import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// CI-JC-0991 through the REAL app, against a real Postgres with the app's own
// schema and demo seed: plan lock → job-card mint → finalise → cutting start
// (the store issue), each door refusing the doubled parent-sheet figure, and
// the daily scan (sheet-units-scan.js) finding a bad plan in a fixture.
//
// Opt-in, like every *-pg test: boots its OWN throwaway Postgres in a temp dir
// on a free port. CI runs it in its own job (.github/workflows/ci.yml).
//
//   SHEET_UNITS_PG=1 node --test src/sheet-units-pg.test.js

const ENABLED = process.env.SHEET_UNITS_PG === '1';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

describe('CI-JC-0991 — the doubled parent-sheet allocation, refused at every door', {
  skip: ENABLED ? false : 'set SHEET_UNITS_PG=1 to boot a throwaway Postgres',
}, () => {
  let epg, dir, db, server, base, token, customerId, boardId;

  before(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-units-'));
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
    await db.connect();
    await db.init();
    const { seedIfEmpty } = await import('./seed.js');
    await seedIfEmpty();

    const { default: jwt } = await import('jsonwebtoken');
    const { JWT_SECRET } = await import('./auth.js');
    const u = await db.one(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ('Sheet units', 'sheet-units@test.local', 'x', 'admin') RETURNING id, name, role`);
    token = jwt.sign({ id: u.id, name: u.name, role: u.role }, JWT_SECRET);

    const { default: app } = await import('./app.js');
    server = await new Promise(res => { const s = app.listen(0, () => res(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;

    customerId = (await db.one('SELECT id FROM customers ORDER BY id LIMIT 1')).id;
    // FBB · 340 GSM · 20x38 — material 128 in prod — with plenty on the shelf,
    // so no shortage gate muddies what these tests are about.
    boardId = (await db.one(
      `INSERT INTO materials (name, category, spec, unit, reorder_level, sheet_l, sheet_w, sheets_per_packet)
       VALUES ('FBB · 340 GSM · 20x38 (test)', 'board', '2038340FBB', 'sheets', 0, 20, 38, 100) RETURNING id`)).id;
    await db.q(`INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status)
                VALUES ($1, 'SU-B1', 50000, 50000, 'sheets', 'available')`, [boardId]);
  });

  after(async () => {
    server?.close();
    try { await (await db?.connect())?.end(); } catch {}
    try { await epg?.stop(); } catch {}
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await res.json(); } catch {}
    return { status: res.status, body: json };
  };

  let seq = 0;
  // SW-066 as it is today (or with the 25 Nov hole in it), a pending line of
  // 10,100 with its artwork already locked — exactly line 1389's shape.
  const fixture = async (sizes = { child_l: 17, child_w: 19 }) => {
    const n = ++seq;
    const product = (await db.one(
      `INSERT INTO products (customer_id, name, code, board_material_id, ups, wastage_pct, child_l, child_w,
                             parent_l, parent_w, colors, active)
       VALUES ($1, $2, $3, $4, 4, 0, $5, $6, 20, 38, 4, 1) RETURNING id`,
      [customerId, `B.B.C. SUSPENSION 200ML (test ${n})`, `SU-066-${n}`, boardId, sizes.child_l, sizes.child_w])).id;
    const order = (await db.one(
      `INSERT INTO orders (po_number, customer_id, po_date, delivery_date, status)
       VALUES ($1, $2, CURRENT_DATE::text, CURRENT_DATE::text, 'pending') RETURNING id`, [`SU-PO-${n}`, customerId])).id;
    const line = (await db.one(
      `INSERT INTO order_lines (order_id, product_id, qty, rate, status, artwork_customer_ok, artwork_qa_ok,
                                artwork_locked, tooling_ok)
       VALUES ($1, $2, 10100, 1, 'pending', 1, 1, 1, 1) RETURNING id`, [order, product])).id;
    return { product, line };
  };
  const lock = line => call('POST', `/order-lines/${line}/plan`, { wastage_sheets: 200, tooling_ok: true, spec: {} });
  const lineRow = id => db.one('SELECT * FROM order_lines WHERE id=$1', [id]);
  const mint = line => call('POST', `/order-lines/${line}/job-card`);

  test('the correct plan: 2,725 print sheets → 1,363 parent sheets, and the card says 2 cuts', async () => {
    const f = await fixture();
    const r = await lock(f.line);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const l = await lineRow(f.line);
    assert.equal(l.sheets_required, 2725);
    assert.equal(l.parent_sheets_required, 1363);
    const m = await mint(f.line);
    assert.equal(m.status, 200, JSON.stringify(m.body));
    const jc = await db.one('SELECT * FROM job_cards WHERE order_line_id=$1', [f.line]);
    assert.equal(jc.sheets_issued, 1363);
    assert.equal(jc.children_per_parent, 2);
    const g = await call('GET', `/job-cards/${jc.id}`);
    assert.equal(g.body.sheet_units.ok, true, JSON.stringify(g.body.sheet_units));
  });

  test('25 Nov: no child size on the master → the lock is REFUSED, not priced 1:1', async () => {
    const f = await fixture({ child_l: null, child_w: null });
    const r = await lock(f.line);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /SU-066-\d+: cannot lock this plan — the print \(child\) sheet size is not on file/);
    assert.equal(r.body.code, 'SHEET_UNSIZED');
    const l = await lineRow(f.line);
    assert.equal(l.parent_sheets_required, null, 'nothing was written');
    assert.equal(l.status, 'pending');
    // …and a draft save is refused the same way: a draft's figure prices PRs.
    const d = await call('POST', `/order-lines/${f.line}/plan`, { wastage_sheets: 200, draft: true, spec: {} });
    assert.equal(d.status, 409);
    assert.match(d.body.error, /cannot save this plan/);
  });

  test('stored parent_sheets_required = the child count (line 1389 as it is in prod) → the job card is REFUSED', async () => {
    const f = await fixture();
    assert.equal((await lock(f.line)).status, 200);
    await db.q('UPDATE order_lines SET parent_sheets_required = sheets_required WHERE id=$1', [f.line]);
    const m = await mint(f.line);
    assert.equal(m.status, 409, JSON.stringify(m.body));
    assert.equal(m.body.code, 'SHEET_UNITS');
    assert.match(m.body.error, /UNIT MISMATCH/);
    assert.match(m.body.error, /the locked plan says 2,725 parent sheets, but 2,725 print sheets at 2 cuts per parent need 1,363/);
    assert.match(m.body.error, /Re-lock the plan in Planning/);
    assert.equal(await db.one('SELECT 1 FROM job_cards WHERE order_line_id=$1', [f.line]), null, 'the mint rolled back');
    assert.notEqual((await lineRow(f.line)).status, 'in_production', 'the line did not move to in production');
    // Re-locking fixes it — the plan is re-derived from the live master.
    await db.q(`UPDATE order_lines SET status='pending' WHERE id=$1`, [f.line]);
    assert.equal((await lock(f.line)).status, 200);
    assert.equal((await lineRow(f.line)).parent_sheets_required, 1363);
    assert.equal((await mint(f.line)).status, 200);
  });

  test('the master size edited after the card was minted → finalise is REFUSED until re-lock', async () => {
    const f = await fixture();
    assert.equal((await lock(f.line)).status, 200);
    assert.equal((await mint(f.line)).status, 200);
    const jc = await db.one('SELECT id FROM job_cards WHERE order_line_id=$1', [f.line]);
    // 17×38 now: one up on a 20×38 parent — the card's 2 cuts are stale.
    await db.q('UPDATE products SET child_w = 38 WHERE id=$1', [f.product]);
    const r = await call('POST', `/job-cards/${jc.id}/finalise`);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /UNIT MISMATCH/);
    assert.match(r.body.error, /the figures use 2 cuts per parent sheet, but a 20×38" parent cuts 1 print sheets of 17×38"/);
    assert.equal((await db.one('SELECT finalised_at FROM job_cards WHERE id=$1', [jc.id])).finalised_at, null);
    // The card itself now says so — the banner the floor sees.
    const g = await call('GET', `/job-cards/${jc.id}`);
    assert.equal(g.body.sheet_units.ok, false);
    // Size restored → finalise goes through.
    await db.q('UPDATE products SET child_w = 19 WHERE id=$1', [f.product]);
    assert.equal((await call('POST', `/job-cards/${jc.id}/finalise`)).status, 200);
  });

  test('a store issue of 2,725 against a 1,363 requirement is REFUSED at cutting start without an answered alarm', async () => {
    const { cardSheetUnits, assertCardSheetUnits } = await import('./helpers.js');
    const f = await fixture();
    assert.equal((await lock(f.line)).status, 200);
    assert.equal((await mint(f.line)).status, 200);
    const jc = await db.one('SELECT id FROM job_cards WHERE order_line_id=$1', [f.line]);
    // The figure reaching the card some way round the door's own alarm.
    await db.q('UPDATE job_cards SET sheets_issued = 2725 WHERE id=$1', [jc.id]);
    const v = await cardSheetUnits(jc.id, db.q, db.one);
    assert.equal(v.ok, false);
    assert.deepEqual(v.problems.map(p => p.code), ['parents_over']);
    await assert.rejects(assertCardSheetUnits(jc.id, db.q, db.one, 'DO NOT CUT — call Planning.'),
      e => e.status === 409 && /DO NOT CUT/.test(e.message) && /1,362 parent sheets too many/.test(e.message));
    // The real cutting start refuses it too, before a single sheet is drawn.
    const cut = await db.one(`SELECT id FROM job_stages WHERE job_card_id=$1 AND stage='cutting'`, [jc.id]);
    const before = await db.one(`SELECT COALESCE(SUM(qty),0)::int AS q FROM stock_batches WHERE material_id=$1`, [boardId]);
    const start = await call('POST', `/job-stages/${cut.id}/start`, {
      operator: 'test', line_clearance: ['ok'], ack_shade: true });
    assert.equal(start.status, 409, JSON.stringify(start.body));
    assert.match(start.body.error, /UNIT MISMATCH[\s\S]*DO NOT CUT/);
    const afterQ = await db.one(`SELECT COALESCE(SUM(qty),0)::int AS q FROM stock_batches WHERE material_id=$1`, [boardId]);
    assert.equal(afterQ.q, before.q, 'no board left the store');
    // An answered over-issue alarm is a recorded decision: the issue may go.
    await db.q(`INSERT INTO audit_log (entity, entity_id, action, detail, user_name)
                VALUES ('job_card', $1, 'over_issue_confirmed', 'test', 'test')`, [jc.id]);
    assert.equal((await cardSheetUnits(jc.id, db.q, db.one)).ok, true);
    // Within the alarm's own 15% band needs no answer at all.
    await db.q(`DELETE FROM audit_log WHERE entity='job_card' AND entity_id=$1 AND action='over_issue_confirmed'`, [jc.id]);
    await db.q('UPDATE job_cards SET sheets_issued = 1500 WHERE id=$1', [jc.id]);
    assert.equal((await cardSheetUnits(jc.id, db.q, db.one)).ok, true);
  });

  test('a card minted at 1 cut (the 0991 card) is caught: cut count and area both', async () => {
    const { cardSheetUnits } = await import('./helpers.js');
    const f = await fixture();
    assert.equal((await lock(f.line)).status, 200);
    assert.equal((await mint(f.line)).status, 200);
    const jc = await db.one('SELECT id FROM job_cards WHERE order_line_id=$1', [f.line]);
    await db.q('UPDATE job_cards SET sheets_issued = 2725, children_per_parent = 1 WHERE id=$1', [jc.id]);
    await db.q('UPDATE order_lines SET parent_sheets_required = 2725 WHERE id=$1', [f.line]);
    const v = await cardSheetUnits(jc.id, db.q, db.one);
    assert.deepEqual(v.problems.map(p => p.code).sort(), ['area_high', 'cpp_stale', 'plan_stale']);
  });

  // A SHARED-layout gang already refuses an unsized child ("Layout pending").
  // A SEPARATE-layout gang locks each member on its own sizes — the door the
  // single-line CI-JC-0991 hole had a twin in.
  test('a separate-layout gang lock with one member missing its child size is REFUSED, naming the member', async () => {
    const a = await fixture();
    const b = await fixture({ child_l: null, child_w: null });
    const g = await call('POST', '/gang-runs', { line_ids: [a.line, b.line], layout_mode: 'separate' });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const gangId = g.body.id ?? g.body.gang_run_id ?? (await db.one('SELECT gang_run_id FROM order_lines WHERE id=$1', [a.line])).gang_run_id;
    const r = await call('POST', `/gang-runs/${gangId}/plan`, { wastage_sheets: 200 });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, new RegExp(`line ${b.line} \\(SU-066-\\d+\\): cannot lock this run — the print \\(child\\) sheet size is not on file`));
    assert.equal((await lineRow(a.line)).parent_sheets_required, null, 'no member was written');
    // Sized → each member is priced at 2 cuts, never 1.
    await db.q('UPDATE products SET child_l=17, child_w=19 WHERE id=$1', [b.product]);
    const ok = await call('POST', `/gang-runs/${gangId}/plan`, { wastage_sheets: 200 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    for (const id of [a.line, b.line]) {
      const l = await lineRow(id);
      assert.equal(l.parent_sheets_required, Math.ceil(l.sheets_required / 2));
    }
  });

  test('a combined run minted on child-count figures is REFUSED at the job card', async () => {
    const a = await fixture();
    // The same carton twice is a combined (merge) run.
    const b = (await db.one(`INSERT INTO order_lines (order_id, product_id, qty, rate, status, artwork_customer_ok,
                                artwork_qa_ok, artwork_locked, tooling_ok)
              SELECT order_id, product_id, 5000, 1, 'pending', 1, 1, 1, 1 FROM order_lines WHERE id=$1 RETURNING id`, [a.line])).id;
    const g = await call('POST', '/gang-runs', { line_ids: [a.line, b] });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const gangId = (await lineRow(a.line)).gang_run_id;
    assert.equal((await db.one('SELECT kind FROM gang_runs WHERE id=$1', [gangId])).kind, 'merge');
    assert.equal((await call('POST', `/gang-runs/${gangId}/plan`, { wastage_sheets: 200 })).status, 200);
    await db.q('UPDATE order_lines SET parent_sheets_required = sheets_required WHERE gang_run_id=$1', [gangId]);
    const m = await mint(a.line);
    assert.equal(m.status, 409, JSON.stringify(m.body));
    assert.match(m.body.error, /UNIT MISMATCH[\s\S]*too many/);
    assert.equal(await db.one('SELECT 1 FROM job_cards WHERE gang_run_id=$1', [gangId]), null);
  });

  test('a board mix whose rows cut fewer print sheets than the job needs fails the card check', async () => {
    const { cardSheetUnits } = await import('./helpers.js');
    const f = await fixture();
    assert.equal((await lock(f.line)).status, 200);
    assert.equal((await mint(f.line)).status, 200);
    const jc = await db.one('SELECT id FROM job_cards WHERE order_line_id=$1', [f.line]);
    await db.q(`INSERT INTO job_board_mix (order_line_id, material_id, sheets, ups, covers, role, phase)
                VALUES ($1, $2, 1000, 2, 1000, 'planned', 'plan')`, [f.line, boardId]);
    const v = await cardSheetUnits(jc.id, db.q, db.one);
    assert.equal(v.ok, false);
    assert.deepEqual(v.problems.map(p => p.code), ['mix_short']);
    await db.q(`UPDATE job_board_mix SET sheets=1363, covers=1363 WHERE order_line_id=$1`, [f.line]);
    assert.equal((await cardSheetUnits(jc.id, db.q, db.one)).ok, true);
    await db.q('DELETE FROM job_board_mix WHERE order_line_id=$1', [f.line]);
  });

  test('the daily scan finds every such plan and card, and the Planning alarm lists the ones not yet cut', async () => {
    const { scanSheetUnits } = await import('./sheet-units-scan.js');
    const out = await scanSheetUnits();
    const badLines = out.lines.filter(l => l.kind === 'mismatch').map(l => l.stored_parents);
    assert.ok(badLines.includes(2725), JSON.stringify(out.lines));
    assert.ok(out.cards.some(c => c.codes.includes('cpp_stale') && !c.cutting_done), JSON.stringify(out.cards));
    assert.ok(out.actionable > 0);
    const r = await call('GET', '/sheet-unit-alarms?fresh=1');
    assert.equal(r.status, 200);
    assert.ok(r.body.cards.length > 0 && r.body.lines.length > 0);
    // The CLI over the same fixture fails, naming them.
    const { execFileSync } = await import('node:child_process');
    let code = 0, outText = '';
    try {
      outText = execFileSync(process.execPath, [new URL('../../scripts/check-sheet-units.mjs', import.meta.url).pathname,
        '--url', process.env.DATABASE_URL], { encoding: 'utf8' });
    } catch (e) { code = e.status; outText = e.stdout; }
    assert.equal(code, 1);
    assert.match(outText, /NOT YET CUT: stop it/);
  });
});
