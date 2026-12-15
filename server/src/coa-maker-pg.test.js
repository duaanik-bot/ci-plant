import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// The COA maker through the REAL app against a real Postgres: a person uploads invoices and presses Make COAs, CI Plant
// fires the routine (a fake Anthropic answers), the run claims the job with its pass, reports progress, hands in its
// COAs and finishes; the person downloads them one by one and as a ZIP. Invented names throughout.
//
// Opt-in: boots its OWN throwaway Postgres in a temp dir on a free port, PG_POOL_MAX=1.
//
//   COA_MAKER_PG=1 node --test src/coa-maker-pg.test.js

const ENABLED = process.env.COA_MAKER_PG === '1';
const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_coamakertest01/fire';

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const pdf = text => Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj << /Title (COA ${text}) >> endobj\n%%EOF\n`);

describe('COA maker — through the real app', {
  skip: ENABLED ? false : 'set COA_MAKER_PG=1 to boot a throwaway Postgres',
}, () => {
  let epg, dir, db, server, base, realFetch;
  const tokens = {};
  const ids = {};
  const fires = [];

  before(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coa-maker-pg-'));
    const port = await freePort();
    epg = new EmbeddedPostgres({ databaseDir: dir, port, user: 'postgres', password: 'postgres', persistent: false, onLog: () => {}, onError: () => {} });
    await epg.initialise();
    await epg.start();
    process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    process.env.PG_POOL_MAX = '1';
    db = await import('./db.js');
    await db.connect();
    await db.init();
    const { seedIfEmpty } = await import('./seed.js');
    await seedIfEmpty();
    // AVS lives only on production; here, just the settings table the routine link is kept in.
    await db.q(`CREATE SCHEMA IF NOT EXISTS avs`);
    await db.q(`CREATE TABLE IF NOT EXISTS avs.settings (key text PRIMARY KEY, value text, note text)`);

    const { default: jwt } = await import('jsonwebtoken');
    const { JWT_SECRET: secret } = await import('./auth.js');
    const mk = async (key, role, modules, coaDownload = 0) => {
      const u = await db.one(`INSERT INTO users (name, email, password_hash, role, modules, coa_download) VALUES ($1, $2, 'x', $3, $4, $5)
                              RETURNING id, name, role`, [`Coa ${key}`, `coa-${key}@test.local`, role, modules && JSON.stringify(modules), coaDownload]);
      ids[key] = u.id;
      tokens[key] = jwt.sign({ id: u.id, name: u.name, role: u.role }, secret);
    };
    await mk('admin', 'admin', null);
    await mk('qc', 'qc', ['coa_register']);
    await mk('viewer', 'qc', ['coa_register']);
    await mk('plain', 'dispatch', ['dispatch']);

    // the routine's API trigger: answered here, every other call goes through
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).startsWith('https://api.anthropic.com/')) {
        fires.push({ url: String(url), auth: opts.headers?.Authorization, text: JSON.parse(opts.body).text });
        return new Response(JSON.stringify({ claude_code_session_url: `https://claude.ai/code/session_${fires.length}` }), { status: 200 });
      }
      return realFetch(url, opts);
    };

    const { default: app } = await import('./app.js');
    server = await new Promise(res => { const s = app.listen(0, () => res(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    if (realFetch) globalThis.fetch = realFetch;
    server?.close();
    try { await (await db?.connect())?.end(); } catch {}
    try { await epg?.stop(); } catch {}
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = async (who, method, p, body) => {
    const headers = { Authorization: `Bearer ${tokens[who]}` };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + p, { method, headers, body: payload });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), type };
  };
  const robot = async (pass, method, p, body) => {
    const headers = { 'x-coa-job-token': pass };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + p, { method, headers, body: payload });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const file = (bytes, name) => { const f = new FormData(); f.append('file', new Blob([bytes], { type: 'application/pdf' }), name); return f; };
  const passOf = text => text.match(/^CI_JOB_TOKEN=(.+)$/m)?.[1];

  let job1, job2, pass1;
  const inv1 = pdf('Sales_CI_26-27_0650');

  test('only a login with the COA Register module reaches the COA maker', async () => {
    assert.equal((await call('plain', 'GET', '/coa-maker')).status, 403);
    const r = await call('qc', 'GET', '/coa-maker');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.jobs, []);
    assert.equal(r.body.linked, false);
  });

  test('a job takes invoice PDFs only, once each', async () => {
    const created = await call('qc', 'POST', '/coa-maker/jobs');
    assert.equal(created.status, 201);
    job1 = created.body.id;
    assert.equal((await call('qc', 'POST', '/coa-maker/jobs')).body.id, job1, 'an open job is reused');
    const notPdf = await call('qc', 'POST', `/coa-maker/jobs/${job1}/invoices`, file(Buffer.from('hello'), 'x.txt'));
    assert.equal(notPdf.status, 400);
    const ok = await call('qc', 'POST', `/coa-maker/jobs/${job1}/invoices`, file(inv1, 'Sales_CI_26-27_0650.pdf'));
    assert.equal(ok.status, 201);
    assert.equal(ok.body.in_drive, false, 'no Drive link here: the run fetches it from CI Plant');
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${job1}/invoices`, file(inv1, 'again.pdf'))).status, 409);
    assert.equal((await call('viewer', 'POST', `/coa-maker/jobs/${job1}/invoices`, file(pdf('other'), 'o.pdf'))).status, 403,
      'not someone else\'s job');
  });

  test('Make COAs before the routine is linked queues the job and says so', async () => {
    const r = await call('qc', 'POST', `/coa-maker/jobs/${job1}/start`);
    assert.equal(r.status, 200);
    assert.equal(r.body.fire.status, 'not_linked');
    const row = await db.one('SELECT status, fire_status FROM coa_jobs WHERE id = $1', [job1]);
    assert.deepEqual(row, { status: 'queued', fire_status: 'not_linked' });
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${job1}/start`)).status, 409, 'started once');
  });

  test('only an admin links the routine; the token never comes back whole; another routine\'s link is refused', async () => {
    assert.equal((await call('qc', 'PUT', '/coa-maker/settings', { fire_url: FIRE_URL, token: 'sk-ant-oat01-test' })).status, 403);
    await db.q(`INSERT INTO avs.settings (key, value) VALUES ('routine_fire_url', 'https://api.anthropic.com/v1/claude_code/routines/trig_avscheck000/fire')`);
    const clash = await call('admin', 'PUT', '/coa-maker/settings', { fire_url: 'https://api.anthropic.com/v1/claude_code/routines/trig_avscheck000/fire', token: 'x'.repeat(40) });
    assert.equal(clash.status, 400);
    const r = await call('admin', 'PUT', '/coa-maker/settings', { fire_url: FIRE_URL, token: `sk-ant-oat01-${'a'.repeat(40)}wxyz` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.linked, true);
    assert.equal(r.body.token_hint, '…wxyz');
    assert.ok(!JSON.stringify((await call('admin', 'GET', '/coa-maker/settings')).body).includes('aaaa'));
    // the ready mail: to the finance mailbox, in test mode until an admin turns it off
    const st = (await call('admin', 'GET', '/coa-maker/settings')).body;
    assert.equal(st.mail_to, 'finance.colourimpressions@gmail.com');
    assert.equal(st.mail_test, true, 'test mode is on until someone turns it off');
    assert.equal((await call('qc', 'PUT', '/coa-maker/settings', { mail_test: false })).status, 403);
    const off = await call('admin', 'PUT', '/coa-maker/settings', { mail_test: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.mail_test, false);
    assert.equal(off.body.linked, true, 'turning test mode off leaves the routine link alone');
    assert.equal((await call('admin', 'PUT', '/coa-maker/settings', { mail_test: true })).body.mail_test, true);
  });

  test('Retry starts the routine with a one-time pass for the job', async () => {
    const r = await call('qc', 'POST', `/coa-maker/jobs/${job1}/retry`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fire.status, 'fired');
    assert.equal(fires.length, 1);
    assert.match(fires[0].text, new RegExp(`^JOB=${job1}$`, 'm'));
    assert.match(fires[0].auth, /^Bearer sk-ant-oat01-/);
    pass1 = passOf(fires[0].text);
    assert.ok(pass1?.length >= 20);
    const row = await db.one('SELECT fire_status, pass_sha256 FROM coa_jobs WHERE id = $1', [job1]);
    assert.equal(row.fire_status, 'cloud');
    assert.notEqual(row.pass_sha256, pass1, 'only its hash is kept');
  });

  test('a second job waits its turn while the first holds it', async () => {
    job2 = (await call('qc', 'POST', '/coa-maker/jobs')).body.id;
    assert.notEqual(job2, job1);
    await call('qc', 'POST', `/coa-maker/jobs/${job2}/invoices`, file(pdf('Sales_CI_26-27_0651'), 'Sales_CI_26-27_0651.pdf'));
    const r = await call('qc', 'POST', `/coa-maker/jobs/${job2}/start`);
    assert.equal(r.body.fire.status, 'turn');
    assert.equal(fires.length, 1, 'not fired');
  });

  test('the run\'s pass opens its own job only', async () => {
    assert.equal((await robot('wrong-pass-wrong-pass-0000', 'POST', `/coa-robot/jobs/${job1}/claim`)).status, 401);
    assert.equal((await robot(pass1, 'POST', `/coa-robot/jobs/${job2}/claim`)).status, 401);
    assert.equal((await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/progress`, { progress: 'x', pct: 10 })).status, 409, 'claim first');
  });

  test('the run claims, fetches the invoice, moves the bar, hands in COAs and finishes', async () => {
    const claim = await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/claim`);
    assert.equal(claim.status, 200);
    assert.equal(claim.body.invoices.length, 1);
    const inv = await robot(pass1, 'GET', claim.body.invoices[0].fetch.replace('/api', ''));
    assert.deepEqual(inv.body, inv1);
    const p = await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/progress`, { progress: 'Building the COA PDFs', pct: 60 });
    assert.deepEqual([p.body.progress, p.body.progress_pct], ['Building the COA PDFs', 60]);
    const back = await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/progress`, { progress: 'late', pct: 20 });
    assert.equal(back.body.progress_pct, 60, 'never backwards');

    const bad = new FormData();
    bad.append('coa_no', 'COA-1');
    bad.append('file', new Blob([pdf('CI-COA-0201')]), 'x.pdf');
    assert.equal((await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/coas`, bad)).status, 400);
    for (const [no, product] of [['CI-COA-0201', 'Zilargyn Z5'], ['CI-COA-0202', 'Acebrobid']]) {
      const f = new FormData();
      f.append('coa_no', no);
      f.append('invoice_no', 'CI/26-27/0650');
      f.append('product', product);
      f.append('drive_file_id', '1AbCdEfGhIjKlMnOpQrStUv');
      f.append('file', new Blob([pdf(no)]), `2_COA-${no.slice(-4)}_INV-0650_${product.replace(/ /g, '-')}.pdf`);
      const r = await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/coas`, f);
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    const done = await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/done`, {
      ok: true, summary: '1 invoice, 2 COAs',
      folders: [{ invoice: 'CI/26-27/0650', url: 'https://drive.google.com/drive/folders/1xyzFolder' }, { invoice: 'bad', url: 'https://evil.test/' }],
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const row = await db.one('SELECT status, progress_pct, folders, mail_status FROM coa_jobs WHERE id = $1', [job1]);
    assert.equal(row.status, 'done');
    assert.equal(row.progress_pct, 100);
    assert.deepEqual(row.folders, [{ invoice: 'CI/26-27/0650', url: 'https://drive.google.com/drive/folders/1xyzFolder' }]);
    assert.equal(row.mail_status, 'waiting', 'the ready mail waits for the Gmail link (none in tests)');
    assert.equal((await robot(pass1, 'POST', `/coa-robot/jobs/${job1}/claim`)).status, 401, 'the pass ends with the job');
  });

  test('the job in line is started when the one before it finishes', async () => {
    assert.equal(fires.length, 2);
    assert.match(fires[1].text, new RegExp(`^JOB=${job2}$`, 'm'));
  });

  test('the uploader downloads one COA and all of them as a ZIP; others need the Download COA right', async () => {
    const list = await call('qc', 'GET', '/coa-maker');
    const j = list.body.jobs.find(x => x.id === job1);
    assert.deepEqual(j.coas.map(c => c.coa_no), ['CI-COA-0201', 'CI-COA-0202']);
    assert.equal(j.can_download, true);
    const one = await call('qc', 'GET', `/coa-maker/jobs/${job1}/coas/CI-COA-0201/pdf?download=1`);
    assert.equal(one.status, 200);
    assert.deepEqual(one.body, pdf('CI-COA-0201'));
    const zip = await call('qc', 'GET', `/coa-maker/jobs/${job1}/zip`);
    assert.equal(zip.status, 200);
    assert.equal(zip.type, 'application/zip');
    assert.equal(zip.body.subarray(0, 4).toString('hex'), '504b0304');
    assert.ok(zip.body.includes(Buffer.from('2_COA-0202_INV-0650_Acebrobid.pdf')));
    assert.equal((await call('viewer', 'GET', `/coa-maker/jobs/${job1}/zip`)).status, 403);
    assert.equal((await call('viewer', 'GET', `/coa-maker/jobs/${job1}/coas/CI-COA-0201/pdf`)).status, 200, 'viewing is the module tick');
    assert.equal((await call('admin', 'GET', `/coa-maker/jobs/${job1}/zip`)).status, 200);
  });

  test('a cancelled job refuses the run\'s later writes', async () => {
    const pass2 = passOf(fires[1].text);
    assert.equal((await robot(pass2, 'POST', `/coa-robot/jobs/${job2}/claim`)).status, 200);
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${job2}/cancel`)).status, 200);
    assert.equal((await robot(pass2, 'POST', `/coa-robot/jobs/${job2}/progress`, { progress: 'x', pct: 50 })).status, 401, 'pass closed by Cancel');
    const row = await db.one('SELECT status FROM coa_jobs WHERE id = $1', [job2]);
    assert.equal(row.status, 'cancelled');
  });
  test('Move to register files a finished job off the panel, deletes nothing, and Back to panel undoes it', async () => {
    // not finished yet → refused; someone else's → refused
    const fresh = (await call('qc', 'POST', '/coa-maker/jobs')).body.id;
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${fresh}/archive`)).status, 409, 'an unfinished job stays');
    assert.equal((await call('viewer', 'POST', `/coa-maker/jobs/${job1}/archive`)).status, 403, 'only the uploader or an admin');

    const before = await db.one('SELECT (SELECT count(*) FROM coa_job_coas WHERE job_id = $1)::int AS coas, (SELECT count(*) FROM coa_job_invoices WHERE job_id = $1)::int AS invs', [job1]);
    const r = await call('qc', 'POST', `/coa-maker/jobs/${job1}/archive`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.coa_nos, ['CI-COA-0201', 'CI-COA-0202']);
    assert.deepEqual(r.body.invoices, ['CI/26-27/0650'], 'the page searches the register for these');
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${job1}/archive`)).status, 200, 'filing twice is harmless');

    const panel = (await call('qc', 'GET', '/coa-maker')).body;
    assert.ok(!panel.jobs.some(j => j.id === job1), 'off the panel');
    assert.equal(panel.filed_count, 1);
    const filedList = (await call('qc', 'GET', '/coa-maker?filed=1')).body;
    assert.deepEqual(filedList.jobs.map(j => j.id), [job1]);
    assert.equal(filedList.jobs[0].archived_by, 'Coa qc');
    assert.ok(filedList.jobs[0].archived_at);

    const after = await db.one('SELECT status, (SELECT count(*) FROM coa_job_coas WHERE job_id = $1)::int AS coas, (SELECT count(*) FROM coa_job_invoices WHERE job_id = $1)::int AS invs FROM coa_jobs WHERE id = $1', [job1]);
    assert.equal(after.status, 'done', 'the job row stays as it was');
    assert.equal(after.coas, before.coas);
    assert.equal(after.invs, before.invs);
    assert.equal((await call('qc', 'GET', `/coa-maker/jobs/${job1}/zip`)).status, 200, 'a filed job still downloads');

    // a new run is never blocked by an old one: invoices go on the open job as before
    const ok = await call('qc', 'POST', `/coa-maker/jobs/${fresh}/invoices`, file(pdf('new invoice'), 'Sales_CI_26-27_0700.pdf'));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));

    // a cancelled job is dismissed the same way
    assert.equal((await call('qc', 'POST', `/coa-maker/jobs/${job2}/archive`)).status, 200);

    // Back to panel
    assert.equal((await call('viewer', 'POST', `/coa-maker/jobs/${job1}/unarchive`)).status, 403);
    assert.equal((await call('admin', 'POST', `/coa-maker/jobs/${job1}/unarchive`)).status, 200);
    const again = (await call('qc', 'GET', '/coa-maker')).body;
    assert.ok(again.jobs.some(j => j.id === job1 && !j.archived_at), 'back on the panel');
    assert.equal(again.filed_count, 1, 'only the dismissed cancelled job is still filed');
  });
});
