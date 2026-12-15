// COA maker — the rules that need no database: the ZIP, what an upload must be, the progress bar, the fire text, the
// ready mail, and the wiring (the run's routes before the login, the staff's behind it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, uniqueNames, zipFiles } from './zip.js';
import {
  COA_NO, cleanFileName, fireText, invoiceProblem, jobLabel, needsFire, nextProgress, passHash, readyMail, REFIRE_AFTER_MIN,
} from './coa-maker.js';

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('zipFiles makes a ZIP that unzip reads back byte for byte, with clashing names kept apart', () => {
  const a = Buffer.from('%PDF-1.4 first COA %%EOF');
  const b = Buffer.from('%PDF-1.4 second COA %%EOF');
  const zip = zipFiles([
    { name: '2_COA-0201_INV-0650_Zilargyn.pdf', bytes: a, date: new Date(2026, 11, 15, 10, 30) },
    { name: '2_COA-0201_INV-0650_Zilargyn.pdf', bytes: b },
    { name: 'INV/0650:bad.pdf', bytes: b },
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'coa-zip-'));
  try {
    writeFileSync(join(dir, 'x.zip'), zip);
    let listing;
    try { listing = execFileSync('unzip', ['-l', join(dir, 'x.zip')], { encoding: 'utf8' }); } catch { return; } // no unzip here
    assert.match(listing, /2_COA-0201_INV-0650_Zilargyn\.pdf/);
    assert.match(listing, /2_COA-0201_INV-0650_Zilargyn \(2\)\.pdf/);
    assert.match(listing, /3 files/);
    execFileSync('unzip', ['-qq', '-o', join(dir, 'x.zip'), '-d', join(dir, 'out')]);
    assert.deepEqual(readFileSync(join(dir, 'out', '2_COA-0201_INV-0650_Zilargyn.pdf')), a);
    assert.deepEqual(readFileSync(join(dir, 'out', '2_COA-0201_INV-0650_Zilargyn (2).pdf')), b);
    assert.deepEqual(readFileSync(join(dir, 'out', 'INV_0650_bad.pdf')), b);
    execFileSync('unzip', ['-tqq', join(dir, 'x.zip')]); // CRCs check out
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uniqueNames numbers a repeated name, case-blind', () => {
  assert.deepEqual(uniqueNames(['a.pdf', 'A.pdf', 'b', 'b']), ['a.pdf', 'A (2).pdf', 'b', 'b (2)']);
});

test('an invoice must be a PDF of sensible size', () => {
  const pdf = Buffer.from('%PDF-1.7\n...');
  assert.equal(invoiceProblem({ buffer: pdf, originalname: 'Sales_CI_26-27_0650.pdf' }), null);
  assert.match(invoiceProblem({ buffer: Buffer.from('PK\u0003\u0004 zip'), originalname: 'x.zip' }), /not a PDF/);
  assert.match(invoiceProblem({ buffer: Buffer.alloc(0) }), /No file/);
  assert.match(invoiceProblem(null), /No file/);
});

test('file names keep what the person chose, minus what Drive or a ZIP cannot hold', () => {
  assert.equal(cleanFileName('Sales_CI_26-27_0650.pdf'), 'Sales_CI_26-27_0650.pdf');
  assert.equal(cleanFileName('Sales CI/26-27/0650'), 'Sales CI_26-27_0650.pdf');
  assert.equal(cleanFileName('a\r\nb"c.PDF'), 'a__b_c.PDF');
  assert.equal(cleanFileName(''), 'invoice.pdf');
  assert.equal(cleanFileName(null, 'CI-COA-0201.pdf'), 'CI-COA-0201.pdf');
});

test('COA numbers are the register\'s own form', () => {
  for (const ok of ['CI-COA-0201', 'CI-COA-12345']) assert.match(ok, COA_NO);
  for (const bad of ['CI-COA-01', 'COA-0201', 'CI-COA-0201; drop', '../CI-COA-0201']) assert.doesNotMatch(bad, COA_NO);
});

test('the progress bar never goes backwards and waits at 99 until the job is done', () => {
  const job = { progress: 'Reading the invoices', progress_pct: 40 };
  assert.deepEqual(nextProgress(job, { progress: 'Looking up the ERP', pct: 55 }), { progress: 'Looking up the ERP', progress_pct: 55 });
  assert.deepEqual(nextProgress(job, { progress: 'late word', pct: 10 }), { progress: 'late word', progress_pct: 40 });
  assert.equal(nextProgress(job, { pct: 100 }).progress_pct, 99);
  assert.equal(nextProgress(job, { pct: 'abc' }).progress_pct, 40);
  assert.equal(nextProgress(job, {}).progress, 'Reading the invoices');
  assert.equal(nextProgress(job, { progress: 'x'.repeat(500) }).progress.length, 200);
});

test('the fire text carries only the job and its pass, which the job keeps as a hash', () => {
  const t = fireText({ id: 12 }, 'p'.repeat(32), 3);
  assert.match(t, /^CI Plant COA maker: Job 0012 — 3 Tally invoices/);
  assert.match(t, /^JOB=12$/m);
  assert.match(t, /^CI_JOB_TOKEN=p{32}$/m);
  assert.equal(passHash('abc'), passHash('abc'));
  assert.notEqual(passHash('abc'), 'abc');
  assert.equal(jobLabel(7), 'Job 0007');
});

test('a queued job is started again only when its start failed, waits its turn, or was never claimed', () => {
  const now = Date.parse('2026-12-15T10:00:00Z');
  const ago = m => new Date(now - m * 60e3).toISOString();
  assert.equal(needsFire({ status: 'queued', fire_status: 'failed' }, now), true);
  assert.equal(needsFire({ status: 'queued', fire_status: 'turn' }, now), true);
  assert.equal(needsFire({ status: 'queued', fire_status: 'cloud', fired_at: ago(2) }, now), false);
  assert.equal(needsFire({ status: 'queued', fire_status: 'cloud', fired_at: ago(REFIRE_AFTER_MIN + 1) }, now), true);
  assert.equal(needsFire({ status: 'working', fire_status: 'cloud' }, now), false);
  assert.equal(needsFire(null, now), false);
});

test('the ready mail lists the COAs, links only Google Drive folders, and escapes what it shows', () => {
  const job = { id: 3, queued_by_name: 'Rohit <QC>', folders: [
    { invoice: 'CI/26-27/0650', url: 'https://drive.google.com/drive/folders/abc123' },
    { invoice: 'evil', url: 'https://evil.test/x' },
    { invoice: 'js', url: 'javascript:alert(1)' },
  ] };
  const coas = [
    { coa_no: 'CI-COA-0201', invoice_no: 'CI/26-27/0650', product: 'Zilargyn <Z5>' },
    { coa_no: 'CI-COA-0202', invoice_no: 'CI/26-27/0650', product: 'Acebrobid' },
  ];
  const m = readyMail(job, coas, 'https://motionci.in');
  // test mode is the default: the subject starts [TEST] and the mail says so first (owner: "so that my team may not get confused")
  assert.equal(m.subject, '[TEST] COAs ready — 2 COAs for CI/26-27/0650 (Job 0003)');
  assert.match(m.text, /^TEST — /);
  assert.match(m.html, /TEST — this mail comes from the new COA maker/);
  assert.match(m.text, /Dear Finance team,/);
  assert.match(m.text, /invoices Rohit <QC> uploaded/);
  const live = readyMail(job, coas, 'https://motionci.in', { test: false });
  assert.equal(live.subject, 'COAs ready — 2 COAs for CI/26-27/0650 (Job 0003)');
  assert.doesNotMatch(live.text + live.html, /TEST/);
  assert.match(m.text, /CI-COA-0201 to CI-COA-0202/);
  assert.match(m.text, /https:\/\/drive\.google\.com\/drive\/folders\/abc123/);
  assert.doesNotMatch(m.text + m.html, /evil\.test|javascript:/);
  assert.match(m.html, /Rohit &lt;QC&gt;/);
  assert.match(m.html, /Zilargyn &lt;Z5&gt;/);
  assert.match(m.text, /https:\/\/motionci\.in\/coa-register/);
});

test('the run\'s routes sit before the login, the staff\'s behind it', () => {
  const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  const auth = app.indexOf("app.use('/api', requireAuth)");
  assert.ok(app.indexOf("app.use('/api', coaRobot)") > 0 && app.indexOf("app.use('/api', coaRobot)") < auth, 'coa-robot before requireAuth');
  assert.ok(app.indexOf("app.use('/api', coaMaker)") > auth, 'coa-maker behind requireAuth');
  const robot = readFileSync(new URL('./routes/coa-robot.js', import.meta.url), 'utf8');
  assert.match(robot, /jobOfPass\(req\.get\('x-coa-job-token'\)\)/, 'the run comes in with its pass');
  assert.match(robot, /String\(jobId\) !== String\(req\.params\.id\)/, 'a pass opens its own job only');
  assert.doesNotMatch(robot, /keyOk|robot_key/, 'the run never holds the AVS robot key');
  assert.doesNotMatch(robot, /(?<!DO )\b(INSERT INTO|UPDATE|DELETE FROM)\s+(?!coa_jobs\b|coa_job_coas\b)\w+/i, 'the run writes only its job and its COAs');
});
