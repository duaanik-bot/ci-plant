// COA maker — the staff's side (coa-maker.js has the why). Behind the login, on the COA Register page.
//
//   GET    /coa-maker                         the jobs (last 30 days), their invoices and COAs, no bytes; + can_*, linked
//   POST   /coa-maker/jobs                    a new job, still taking invoices ('uploading')
//   POST   /coa-maker/jobs/:id/invoices       one invoice PDF (multipart "file"), kept here and filed in Drive
//   DELETE /coa-maker/jobs/:id/invoices/:inv  take an invoice off a job that has not started
//   POST   /coa-maker/jobs/:id/start          Make COAs: queue it and start Claude
//   POST   /coa-maker/jobs/:id/retry          start Claude again for a job whose start failed or never took
//   POST   /coa-maker/jobs/:id/cancel         stop a job before it is done (the run's later writes are refused)
//   POST   /coa-maker/jobs/:id/mail           send the ready mail again (admin)
//   POST   /coa-maker/jobs/:id/archive        Move to register: file a finished job off the panel (nothing deleted)
//   POST   /coa-maker/jobs/:id/unarchive      put a filed job back on the panel
//   GET    /coa-maker?filed=1                 the filed jobs, newest filed first
//   GET    /coa-maker/jobs/:id/coas/:no/pdf   one COA (inline; ?download=1 as a download)
//   GET    /coa-maker/jobs/:id/zip            all the job's COAs as one ZIP
//   GET    /coa-maker/settings                the routine link (admin; the token only as its last four characters)
//                                             and whether the ready mail is still a test ([TEST] in its subject)
//   PUT    /coa-maker/settings                save them (admin)
//
// Who: a login with the COA Register module opens it and makes COAs. Downloading follows the register's rule — the
// "Download COA" right (admins always) — and the person who uploaded a job may always download that job's COAs.
import { Router } from 'express';
import multer from 'multer';
import { q, one } from '../db.js';
import { audit } from '../helpers.js';
import { mayViewCoa, mayDownloadCoa } from '../coa-register.js';
import { markUncacheable } from '../data-tables.js';
import { avsSettings, callDrive, linked as avsLinked } from './avs-intake.js';
import {
  COA_NO, INBOX, INVOICE_MAX_BYTES, MAX_INVOICES, cleanFileName, fireJob, invoiceProblem, jobLabel, linked, needsFire,
  mailTestMode, releaseStale, routineLink, saveMailTestMode, saveRoutineLink, sendReadyMailsSoft, sha256, tokenHint,
} from '../coa-maker.js';
import { zipFiles } from '../zip.js';
import { COA_MAIL_TO } from '../gmail.js';

const r = Router();
const MISSING = new Set(['42P01', '3F000']);
const toId = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: INVOICE_MAX_BYTES, files: 1 }, defParamCharset: 'utf8' });
const uploadOne = (req, res, next) => upload.single('file')(req, res, err => {
  if (!err) return next();
  res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The invoice is over 4 MB — is it the Tally PDF?' : err.message });
});

async function loginOf(req) {
  return one('SELECT id, name, role, active, modules, coa_download FROM users WHERE id = $1 AND active = 1', [req.user?.id]);
}
const refuse = (res, error) => res.status(403).json({ error, code: 'COA_MAKER_REFUSED' });

r.use('/coa-maker', async (req, res, next) => {
  try {
    markUncacheable();
    res.set('Cache-Control', 'no-store');
    const u = await loginOf(req);
    if (!u || !mayViewCoa(u)) return refuse(res, 'The COA Register module is not ticked for this login.');
    req.login = u;
    next();
  } catch (e) { next(e); }
});
const adminOnly = (req, res, next) => (req.login.role === 'admin' ? next() : refuse(res, 'Only an admin may change the COA maker settings.'));

async function jobOf(id) {
  const job = toId(id) ? await one('SELECT * FROM coa_jobs WHERE id = $1', [toId(id)]) : null;
  if (!job) throw Object.assign(new Error('No such COA job.'), { status: 404 });
  return job;
}
const mayDownloadJob = (u, job) => mayDownloadCoa(u) || job.queued_by === u.id;
const view = (job, invoices, coas, u) => ({
  id: job.id, label: jobLabel(job.id), status: job.status, progress: job.progress, progress_pct: job.progress_pct,
  queued_by: job.queued_by, queued_by_name: job.queued_by_name, created_at: job.created_at, queued_at: job.queued_at,
  claimed_at: job.claimed_at, finished_at: job.finished_at, fire_status: job.fire_status, fire_error: job.fire_error,
  fired_at: job.fired_at, folders: job.folders || [], summary: job.summary, error: job.error,
  mail_status: job.mail_status, mail_to: job.mail_to, mail_error: job.mail_error, mailed_at: job.mailed_at,
  archived_at: job.archived_at, archived_by: job.archived_by,
  session_url: u.role === 'admin' ? job.session_url : undefined,
  invoices, coas, can_download: mayDownloadJob(u, job),
});

r.get('/coa-maker', async (req, res, next) => {
  try {
    await releaseStale();
    const filed = String(req.query.filed ?? '') === '1';
    // the panel shows the jobs not yet moved to the register; "Filed jobs" shows the ones that were
    const jobs = filed
      ? await q(`SELECT * FROM coa_jobs WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC LIMIT 50`)
      : await q(`SELECT * FROM coa_jobs WHERE archived_at IS NULL
                   AND ((created_at > now() - interval '30 days' AND status <> 'cancelled')
                     OR (status = 'cancelled' AND created_at > now() - interval '2 days'))
                 ORDER BY id DESC LIMIT 50`);
    const nFiled = filed ? jobs.length : (await one(`SELECT count(*)::int AS n FROM coa_jobs WHERE archived_at IS NOT NULL`)).n;
    const ids = jobs.map(j => j.id);
    const invoices = ids.length ? await q(`SELECT id, job_id, file_name, size_bytes, drive_file_id, drive_error, created_at
                                             FROM coa_job_invoices WHERE job_id = ANY($1::int[]) ORDER BY id`, [ids]) : [];
    const coas = ids.length ? await q(`SELECT job_id, coa_no, file_name, invoice_no, product, size_bytes, created_at
                                         FROM coa_job_coas WHERE job_id = ANY($1::int[]) ORDER BY coa_no`, [ids]) : [];
    const cfg = await routineLink();
    res.json({
      jobs: jobs.map(j => view(j, invoices.filter(i => i.job_id === j.id), coas.filter(c => c.job_id === j.id), req.login)),
      linked: linked(cfg), is_admin: req.login.role === 'admin', me: req.login.id,
      max_invoices: MAX_INVOICES, filed, filed_count: nFiled,
    });
  } catch (e) {
    if (MISSING.has(e?.code)) return res.status(503).json({ error: 'The COA maker is not set up on this database yet (migration coa_maker).' });
    next(e);
  }
});

// A job takes its invoices first and starts only on Make COAs, so a half-finished upload never starts a run.
r.post('/coa-maker/jobs', async (req, res, next) => {
  try {
    // one open draft per person: a second press of "Add invoices" reuses it
    const open = await one(`SELECT id FROM coa_jobs WHERE status = 'uploading' AND queued_by = $1 ORDER BY id DESC LIMIT 1`, [req.login.id]);
    if (open) return res.json({ id: open.id, reused: true });
    const job = await one(`INSERT INTO coa_jobs (queued_by, queued_by_name, fire_status) VALUES ($1, $2, 'waiting') RETURNING id`,
      [req.login.id, req.login.name]);
    res.status(201).json({ id: job.id });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/invoices', uploadOne, async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.status !== 'uploading') return res.status(409).json({ error: `${jobLabel(job.id)} has started — make a new job for more invoices.` });
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    const problem = invoiceProblem(req.file);
    if (problem) return res.status(400).json({ error: problem });
    const n = await one(`SELECT count(*)::int AS n FROM coa_job_invoices WHERE job_id = $1`, [job.id]);
    if (n.n >= MAX_INVOICES) return res.status(409).json({ error: `One job takes up to ${MAX_INVOICES} invoices — make COAs for these first.` });
    const buf = req.file.buffer;
    const name = cleanFileName(req.file.originalname);
    const hash = sha256(buf);
    const twin = await one(`SELECT id, file_name FROM coa_job_invoices WHERE job_id = $1 AND sha256 = $2`, [job.id, hash]);
    if (twin) return res.status(409).json({ error: `${name} is already on this job (as ${twin.file_name}).` });
    const row = await one(`INSERT INTO coa_job_invoices (job_id, file_name, bytes, size_bytes, sha256) VALUES ($1, $2, $3, $4, $5)
                           ON CONFLICT (job_id, sha256) DO NOTHING RETURNING id`, [job.id, name, buf, buf.length, hash]);
    if (!row) return res.status(409).json({ error: `${name} is already on this job.` });
    // Into Drive through the AVS Drive link. It reaches only the AVS folder, so the run moves the invoice into the COA
    // folder itself. Without the link, or if Drive says no, the run fetches the invoice from CI Plant instead.
    let drive = null, driveError = null;
    try {
      const cfg = await avsSettings();
      if (avsLinked(cfg).drive) {
        const put = await callDrive(cfg, { op: 'put', path: `${INBOX}/${jobLabel(job.id)}`, name, mime: 'application/pdf', base64: buf.toString('base64') },
          { again: { ifExists: 'reuse' } });
        if (put?.id && Number(put.size) === buf.length) drive = put.id;
        else driveError = put?.id ? `Google Drive already has a different file named ${name}` : 'Google Drive gave no file id';
      } else driveError = 'The Drive link is not set up — the run takes the invoice from CI Plant.';
    } catch (e) {
      driveError = MISSING.has(e?.code) ? 'No Drive link on this database.' : String(e.reason || e.message).slice(0, 300);
    }
    await q(`UPDATE coa_job_invoices SET drive_file_id = $2, drive_error = $3 WHERE id = $1`, [row.id, drive, driveError]);
    res.status(201).json({ id: row.id, file_name: name, size_bytes: buf.length, in_drive: !!drive, drive_error: driveError });
  } catch (e) { next(e); }
});

r.delete('/coa-maker/jobs/:id/invoices/:inv', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.status !== 'uploading') return res.status(409).json({ error: 'The job has started; its invoices stay.' });
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    // The copy in the Drive inbox stays (nothing is deleted from Drive); the run only takes the job's own invoices.
    await q(`DELETE FROM coa_job_invoices WHERE id = $1 AND job_id = $2`, [toId(req.params.inv), job.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/start', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    const n = await one(`SELECT count(*)::int AS n FROM coa_job_invoices WHERE job_id = $1`, [job.id]);
    if (!n.n) return res.status(400).json({ error: 'Add the invoice PDFs first.' });
    const moved = await one(`UPDATE coa_jobs SET status = 'queued', queued_at = now(), progress = 'Waiting for Claude', progress_pct = 1
                              WHERE id = $1 AND status = 'uploading' RETURNING id`, [job.id]);
    if (!moved) return res.status(409).json({ error: `${jobLabel(job.id)} has already started.` });
    await audit('coa_job', job.id, 'start', `${jobLabel(job.id)}: make COAs for ${n.n} invoice${n.n === 1 ? '' : 's'}`, q, req.login.name)
      .catch(e => console.warn(`[coa-maker] audit: ${e.message}`));
    const fire = await fireJob(job.id);
    res.json({ ok: true, fire });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/retry', async (req, res, next) => {
  try {
    await releaseStale();
    const job = await jobOf(req.params.id);
    if (job.status !== 'queued') return res.status(409).json({ error: job.status === 'working' ? 'Claude is working on it now.' : 'This job is not waiting.' });
    if (!needsFire(job)) return res.status(409).json({ error: 'Claude was started a few minutes ago — give it a little longer.' });
    res.json({ ok: true, fire: await fireJob(job.id) });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/cancel', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    const out = await one(`UPDATE coa_jobs SET status = 'cancelled', finished_at = now(), cancelled_by = $2, pass_until = now(),
                                  progress = 'Cancelled'
                            WHERE id = $1 AND status IN ('uploading', 'queued', 'working') RETURNING id`, [job.id, req.login.name]);
    if (!out) return res.status(409).json({ error: 'The job has already finished.' });
    await audit('coa_job', job.id, 'cancel', `${jobLabel(job.id)} cancelled`, q, req.login.name).catch(() => {});
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/mail', adminOnly, async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.status !== 'done') return res.status(409).json({ error: 'The job is not done yet.' });
    await q(`UPDATE coa_jobs SET mail_status = 'waiting', mail_error = NULL WHERE id = $1 AND mail_status <> 'sending'`, [job.id]);
    res.json({ ok: true, mail: await sendReadyMailsSoft({ appUrl: `${req.protocol}://${req.get('host')}` }) });
  } catch (e) { next(e); }
});

// Move to register (owner, 15 Dec 2026: clear a done job off the panel so it is free for the next run). Only a job that
// has finished — done, failed or cancelled — and only by the person who uploaded it or an admin. Nothing is deleted:
// the job, its invoices, its COA PDFs and the Drive files stay; the COAs are already in coa_register.
const FINISHED = ['done', 'failed', 'cancelled'];
r.post('/coa-maker/jobs/:id/archive', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    if (!FINISHED.includes(job.status)) return res.status(409).json({ error: `${jobLabel(job.id)} is not finished yet.` });
    const out = await one(`UPDATE coa_jobs SET archived_at = now(), archived_by = $2
                            WHERE id = $1 AND archived_at IS NULL AND status = ANY($3) RETURNING id`, [job.id, req.login.name, FINISHED]);
    if (out) await audit('coa_job', job.id, 'archive', `${jobLabel(job.id)} moved to the register`, q, req.login.name).catch(() => {});
    const coas = await q('SELECT coa_no, invoice_no FROM coa_job_coas WHERE job_id = $1 ORDER BY coa_no', [job.id]);
    res.json({ ok: true, label: jobLabel(job.id), coa_nos: coas.map(c => c.coa_no),
      invoices: [...new Set(coas.map(c => c.invoice_no).filter(Boolean))] });
  } catch (e) { next(e); }
});

r.post('/coa-maker/jobs/:id/unarchive', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (job.queued_by !== req.login.id && req.login.role !== 'admin') return refuse(res, 'This job is someone else\'s.');
    const out = await one('UPDATE coa_jobs SET archived_at = NULL, archived_by = NULL WHERE id = $1 AND archived_at IS NOT NULL RETURNING id', [job.id]);
    if (out) await audit('coa_job', job.id, 'unarchive', `${jobLabel(job.id)} back on the COA maker panel`, q, req.login.name).catch(() => {});
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.get('/coa-maker/jobs/:id/coas/:no/pdf', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    const download = String(req.query.download ?? '') === '1';
    if (download && !mayDownloadJob(req.login, job)) {
      return refuse(res, 'Downloading a COA needs the “Download COA” right — ask an admin to tick it in Masters → Users.');
    }
    if (!COA_NO.test(req.params.no)) return res.status(400).json({ error: 'Not a COA number.' });
    const f = await one('SELECT file_name, bytes FROM coa_job_coas WHERE job_id = $1 AND coa_no = $2', [job.id, req.params.no]);
    if (!f) return res.status(404).json({ error: `${req.params.no} is not in ${jobLabel(job.id)}.` });
    if (download) await audit('coa_job', job.id, 'download', req.params.no, q, req.login.name).catch(() => {});
    const name = String(f.file_name).replace(/["\r\n]/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(f.bytes);
  } catch (e) { next(e); }
});

r.get('/coa-maker/jobs/:id/zip', async (req, res, next) => {
  try {
    const job = await jobOf(req.params.id);
    if (!mayDownloadJob(req.login, job)) {
      return refuse(res, 'Downloading COAs needs the “Download COA” right — ask an admin to tick it in Masters → Users.');
    }
    const files = await q('SELECT coa_no, file_name, bytes, created_at FROM coa_job_coas WHERE job_id = $1 ORDER BY coa_no', [job.id]);
    if (!files.length) return res.status(404).json({ error: `${jobLabel(job.id)} has no COAs yet.` });
    const zip = zipFiles(files.map(f => ({ name: f.file_name, bytes: f.bytes, date: new Date(f.created_at) })));
    await audit('coa_job', job.id, 'download', `ZIP of ${files.length} COAs`, q, req.login.name).catch(() => {});
    const name = `COAs_${jobLabel(job.id).replace(' ', '-')}_${files[0].coa_no}${files.length > 1 ? `_to_${files[files.length - 1].coa_no}` : ''}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(zip);
  } catch (e) { next(e); }
});

r.get('/coa-maker/settings', adminOnly, async (_req, res, next) => {
  try {
    const cfg = await routineLink();
    res.json({ linked: linked(cfg), fire_url: cfg.routine_fire_url, token_hint: tokenHint(cfg.routine_token),
      mail_to: COA_MAIL_TO, mail_test: await mailTestMode() });
  } catch (e) { next(e); }
});

r.put('/coa-maker/settings', adminOnly, async (req, res, next) => {
  try {
    const b = req.body || {};
    let cfg;
    if (b.fire_url != null || b.token != null) {
      const out = await saveRoutineLink({ fire_url: b.fire_url, token: b.token }, req.login);
      if (out.problem) return res.status(400).json({ error: out.problem });
      cfg = out.cfg;
      await audit('coa_job', null, 'settings', 'COA maker routine link saved', q, req.login.name).catch(() => {});
    } else cfg = await routineLink();
    if (typeof b.mail_test === 'boolean') {
      await saveMailTestMode(b.mail_test, req.login);
      await audit('coa_job', null, 'settings', `COA ready mail test mode ${b.mail_test ? 'on' : 'off'}`, q, req.login.name).catch(() => {});
    }
    res.json({ linked: linked(cfg), fire_url: cfg.routine_fire_url, token_hint: tokenHint(cfg.routine_token),
      mail_to: COA_MAIL_TO, mail_test: await mailTestMode() });
  } catch (e) {
    if (MISSING.has(e?.code)) return res.status(503).json({ error: 'avs.settings is not on this database.' });
    next(e);
  }
});

export default r;
