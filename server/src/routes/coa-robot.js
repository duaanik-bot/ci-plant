// COA maker — the cloud run's way in (coa-maker.js has the why). Not a login: the one-time pass the run was started
// with (header x-coa-job-token), good for its own job only and for PASS_HOURS. Mounted before requireAuth (app.js).
//
//   POST /api/coa-robot/jobs/:id/claim               queued → working: the job's brief (its invoices, where they are)
//   GET  /api/coa-robot/jobs/:id/invoices/:inv       an invoice PDF as uploaded (when it is not in Drive)
//   POST /api/coa-robot/jobs/:id/progress            { progress, pct } — the words under the bar and how far
//   POST /api/coa-robot/jobs/:id/coas                one finished COA PDF (multipart "file" + coa_no, invoice_no, product,
//                                                    drive_file_id)
//   POST /api/coa-robot/jobs/:id/done                { ok: true, folders: [{ invoice, url }], summary }
//                                                    or { ok: false, error }
//
// The run writes nothing else here. A cancelled job refuses every write (409), so a run that keeps going after Cancel
// changes nothing in CI Plant. The COA register itself the run writes as the skill says (Supabase), not through here.
import { Router } from 'express';
import multer from 'multer';
import { q, one } from '../db.js';
import { audit } from '../helpers.js';
import { markUncacheable } from '../data-tables.js';
import {
  COA_MAX_BYTES, COA_NO, RUNNER, cleanFileName, fireNext, isPdf, jobLabel, jobOfPass, nextProgress, sendReadyMailsSoft, sha256,
} from '../coa-maker.js';

const r = Router();
const MISSING = new Set(['42P01', '3F000']);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: COA_MAX_BYTES, files: 1 }, defParamCharset: 'utf8' });
const uploadOne = (req, res, next) => upload.single('file')(req, res, err => {
  if (!err) return next();
  res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'A COA PDF is never over 2 MB.' : err.message });
});
const clean = (v, n = 200) => (v == null ? null : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) || null);
const DRIVE_ID = /^[A-Za-z0-9_-]{10,100}$/;

r.use('/coa-robot/jobs/:id', async (req, res, next) => {
  try {
    markUncacheable();
    res.set('Cache-Control', 'no-store');
    const jobId = await jobOfPass(req.get('x-coa-job-token'));
    if (!jobId || String(jobId) !== String(req.params.id)) {
      return res.status(401).json({ error: 'This pass is wrong or has run out, or is for another job — CI Plant starts a new run on Retry.' });
    }
    req.job = await one('SELECT * FROM coa_jobs WHERE id = $1', [jobId]);
    if (req.job.status === 'cancelled') return res.status(409).json({ error: `${jobLabel(jobId)} was cancelled in CI Plant — stop.`, cancelled: true });
    next();
  } catch (e) {
    if (MISSING.has(e?.code)) return res.status(404).json({ error: 'The COA maker is not set up on this database.' });
    next(e);
  }
});
const seen = id => q(`UPDATE coa_jobs SET last_seen_at = now() WHERE id = $1`, [id]);

r.post('/coa-robot/jobs/:id/claim', async (req, res, next) => {
  try {
    const job = req.job;
    if (job.status === 'done' || job.status === 'failed') return res.status(409).json({ error: `${jobLabel(job.id)} is already ${job.status}.` });
    if (job.status === 'uploading') return res.status(409).json({ error: `${jobLabel(job.id)} has not been started.` });
    // a run started again (Retry) takes over the job; the earlier pass no longer opens it
    await q(`UPDATE coa_jobs SET status = 'working', claimed_at = COALESCE(claimed_at, now()), claimed_by = $2, last_seen_at = now(),
                    progress = 'Claude has the invoices', progress_pct = GREATEST(progress_pct, 5), fire_error = NULL
              WHERE id = $1`, [job.id, RUNNER]);
    const invoices = await q(`SELECT id, file_name, size_bytes, sha256, drive_file_id FROM coa_job_invoices WHERE job_id = $1 ORDER BY id`, [job.id]);
    const coas = await q(`SELECT coa_no, file_name FROM coa_job_coas WHERE job_id = $1 ORDER BY coa_no`, [job.id]);
    res.json({
      job: { id: job.id, label: jobLabel(job.id), uploaded_by: job.queued_by_name, queued_at: job.queued_at },
      invoices: invoices.map(i => ({ ...i, fetch: `/api/coa-robot/jobs/${job.id}/invoices/${i.id}` })),
      // a retried run sees what the run before it already handed in
      coas_already_filed: coas,
    });
  } catch (e) { next(e); }
});

r.get('/coa-robot/jobs/:id/invoices/:inv', async (req, res, next) => {
  try {
    const f = await one('SELECT file_name, bytes FROM coa_job_invoices WHERE id = $1 AND job_id = $2', [Number(req.params.inv) || 0, req.job.id]);
    if (!f) return res.status(404).json({ error: 'No such invoice on this job.' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${String(f.file_name).replace(/["\r\n]/g, '')}"`);
    res.end(f.bytes);
  } catch (e) { next(e); }
});

r.post('/coa-robot/jobs/:id/progress', async (req, res, next) => {
  try {
    if (req.job.status !== 'working') return res.status(409).json({ error: 'Claim the job first.' });
    const p = nextProgress(req.job, req.body || {});
    await q(`UPDATE coa_jobs SET progress = $2, progress_pct = $3, last_seen_at = now() WHERE id = $1 AND status = 'working'`,
      [req.job.id, p.progress, p.progress_pct]);
    res.json({ ok: true, ...p });
  } catch (e) { next(e); }
});

r.post('/coa-robot/jobs/:id/coas', uploadOne, async (req, res, next) => {
  try {
    if (req.job.status !== 'working') return res.status(409).json({ error: 'Claim the job first.' });
    const coaNo = clean(req.body?.coa_no, 20);
    if (!COA_NO.test(coaNo || '')) return res.status(400).json({ error: 'coa_no must be like CI-COA-0201.' });
    const buf = req.file?.buffer;
    if (!isPdf(buf)) return res.status(400).json({ error: 'file must be the COA PDF.' });
    if (!buf.includes(Buffer.from(coaNo)) && !/\/Filter/.test(buf.toString('latin1'))) {
      return res.status(400).json({ error: `The PDF does not carry ${coaNo}.` });
    }
    const driveId = clean(req.body?.drive_file_id, 100);
    const name = cleanFileName(req.file.originalname, `${coaNo}.pdf`);
    const row = await one(`
      INSERT INTO coa_job_coas (job_id, coa_no, file_name, invoice_no, product, bytes, size_bytes, sha256, drive_file_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (job_id, coa_no) DO UPDATE SET file_name = EXCLUDED.file_name, invoice_no = EXCLUDED.invoice_no,
        product = EXCLUDED.product, bytes = EXCLUDED.bytes, size_bytes = EXCLUDED.size_bytes, sha256 = EXCLUDED.sha256,
        drive_file_id = EXCLUDED.drive_file_id, created_at = now()
      RETURNING coa_no, size_bytes, sha256`,
    [req.job.id, coaNo, name, clean(req.body?.invoice_no, 40), clean(req.body?.product), buf, buf.length, sha256(buf),
      driveId && DRIVE_ID.test(driveId) ? driveId : null]);
    await seen(req.job.id);
    res.status(201).json(row);
  } catch (e) { next(e); }
});

r.post('/coa-robot/jobs/:id/done', async (req, res, next) => {
  try {
    const job = req.job;
    if (job.status !== 'working') return res.status(409).json({ error: `${jobLabel(job.id)} is ${job.status}, not being worked.` });
    const ok = req.body?.ok === true;
    const n = await one(`SELECT count(*)::int AS n FROM coa_job_coas WHERE job_id = $1`, [job.id]);
    if (ok && !n.n) return res.status(400).json({ error: 'No COA PDF has been handed in for this job — post each COA first, or report ok: false.' });
    const folders = (Array.isArray(req.body?.folders) ? req.body.folders : []).slice(0, 40)
      .map(f => ({ invoice: clean(f?.invoice, 60), url: clean(f?.url, 300) }))
      .filter(f => /^https:\/\/drive\.google\.com\//.test(f.url || ''));
    const summary = clean(req.body?.summary, 2000);
    const error = ok ? null : clean(req.body?.error, 1000) || 'Claude could not make the COAs.';
    await q(`UPDATE coa_jobs SET status = $2, finished_at = now(), last_seen_at = now(), folders = $3, summary = $4, error = $5,
                    progress = $6, progress_pct = CASE WHEN $2 = 'done' THEN 100 ELSE progress_pct END,
                    mail_status = CASE WHEN $2 = 'done' THEN 'waiting' ELSE mail_status END, pass_until = now()
              WHERE id = $1 AND status = 'working'`,
    [job.id, ok ? 'done' : 'failed', JSON.stringify(folders), summary, error, ok ? `Done — ${n.n} COA${n.n === 1 ? '' : 's'}` : 'Stopped']);
    await audit('coa_job', job.id, ok ? 'done' : 'failed', ok ? `${jobLabel(job.id)}: ${n.n} COAs` : `${jobLabel(job.id)}: ${error}`, q, RUNNER)
      .catch(() => {});
    // the next job in line, then the ready mail — neither may fail the run's report
    await fireNext().catch(e => console.warn(`[coa-maker] next job: ${e.message}`));
    const mail = ok ? await sendReadyMailsSoft() : null;
    res.json({ ok: true, status: ok ? 'done' : 'failed', coas: n.n, mail });
  } catch (e) { next(e); }
});

export default r;
