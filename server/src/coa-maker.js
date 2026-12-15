// COA maker — staff upload Tally sales invoices and press Make COAs; Claude makes the Certificates of Analysis in the
// cloud (owner, 15 Dec 2026: the staff who used to drop invoices in Drive and start Claude themselves no longer have
// Claude accounts). CI Plant takes the invoices, starts the run, shows its progress and hands the PDFs back. It never
// makes a COA: the run follows the coa-colour-impressions skill exactly, so the COAs come out as they always have.
//
//   1. Make COAs (routes/coa-maker.js) queues the job, files each invoice in Drive through the AVS Drive link
//      ("CI AVS/COA INBOX/Job 0001/"; the link reaches only the AVS folder, so the run moves them into the COA folder),
//      and fires the COA maker routine — a claude.ai scheduled task on the owner's plan — through its API trigger,
//      exactly as AVS fires its check (fireRoutine). An admin pastes the routine's URL and token into the COA maker's
//      settings; they live in avs.settings (coa_routine_fire_url / coa_routine_token) and the token never goes back
//      to a browser.
//   2. Each start carries a one-time PASS for its one job (JOB=…, CI_JOB_TOKEN=… in the fire text; the job keeps only
//      its sha256). The run talks to CI Plant through routes/coa-robot.js with it: claim, invoices, progress, the
//      finished COA PDFs, done. A pass that leaks opens that one job for PASS_HOURS, nothing more.
//   3. COA numbers run in one sequence, so only ONE job runs at a time: a job pressed while another is working waits
//      its turn (fire_status 'turn') and is fired when the one before it finishes (fireNext).
//   4. When it is done, CI Plant mails the finance mailbox from the business mailbox (mppchd) (owner, 15 Dec 2026:
//      "let the email also flow from MPP to finance.colourimpressions"; gmail.js sendToFinance) — the Drive links, and
//      a note that the PDFs are in CI Plant. While the COA maker is being tried out its subject starts "[TEST]" (owner:
//      "so that my team may not get confused"); an admin turns that off in the settings when it goes live.
import crypto from 'node:crypto';
import { q, one, tx } from './db.js';
import { fireRoutine } from './routes/avs-intake.js';
import { setupProblem } from '../../client/src/lib/avs.js';
import { accessToken, gmailConfigured, sendToFinance } from './gmail.js';

export const PASS_HOURS = 6;
export const KEYS = Object.freeze({ url: 'coa_routine_fire_url', token: 'coa_routine_token', mailTest: 'coa_mail_test' });
// A run that has said nothing for this long is taken as dead: its job may be started again, and the next job's turn comes.
export const STALE_MIN = 120;
// A start that the routine never claimed is fired again after this long, when someone opens the page or presses Retry.
export const REFIRE_AFTER_MIN = 10;
export const MAX_INVOICES = 20;
export const INVOICE_MAX_BYTES = 4 * 1024 * 1024;
export const COA_MAX_BYTES = 2 * 1024 * 1024;
export const RUNNER = 'Claude (COA maker)';
export const INBOX = 'COA INBOX';
const MISSING = new Set(['42P01', '3F000']);

export const jobLabel = id => `Job ${String(id).padStart(4, '0')}`;
export const passHash = pass => crypto.createHash('sha256').update(String(pass)).digest('hex');
export const mintPass = () => crypto.randomBytes(24).toString('base64url');
export const tokenHint = t => (t ? `…${t.slice(-4)}` : '');
export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// ── what an upload must be ──────────────────────────────────────────────────────────────────────────────────────
export const isPdf = buf => Buffer.isBuffer(buf) && buf.length > 8 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
export function invoiceProblem(file) {
  if (!file?.buffer?.length) return 'No file came through — choose the invoice PDF again.';
  if (file.buffer.length > INVOICE_MAX_BYTES) return 'The invoice is over 4 MB — is it the Tally PDF?';
  if (!isPdf(file.buffer)) return `${file.originalname || 'That file'} is not a PDF. Upload the Tally sales invoice PDF.`;
  return null;
}
// A file name kept as the person chose it, minus what a Drive or a ZIP cannot hold.
export function cleanFileName(name, fallback = 'invoice.pdf') {
  let n = String(name ?? '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!n || n === '.pdf') n = fallback;
  return /\.pdf$/i.test(n) ? n : `${n}.pdf`;
}
export const COA_NO = /^CI-COA-\d{4,6}$/;

// ── progress, as the run reports it ─────────────────────────────────────────────────────────────────────────────
// The run says where it is in words (shown under the bar) and as a percentage. The bar never goes backwards and stops
// at 99 until done, so a late word cannot make a finished job look half done.
export function nextProgress(job, { progress, pct }) {
  const words = String(progress ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || job.progress || null;
  const n = Math.round(Number(pct));
  const want = Number.isFinite(n) ? Math.min(99, Math.max(0, n)) : job.progress_pct || 0;
  return { progress: words, progress_pct: Math.max(job.progress_pct || 0, want) };
}

// ── the routine link ────────────────────────────────────────────────────────────────────────────────────────────
export async function routineLink() {
  try {
    const rows = await q('SELECT key, value FROM avs.settings WHERE key = ANY($1)', [[KEYS.url, KEYS.token]]);
    const v = Object.fromEntries(rows.map(x => [x.key, x.value || '']));
    return { routine_fire_url: v[KEYS.url] || '', routine_token: v[KEYS.token] || '' };
  } catch (e) {
    if (MISSING.has(e?.code)) return { routine_fire_url: '', routine_token: '' };
    throw e;
  }
}
export const linked = cfg => !!(cfg?.routine_fire_url && cfg?.routine_token);

// Test mode for the ready mail: ON unless an admin has turned it off ('no'). A missing setting is a test.
export async function mailTestMode() {
  try {
    const row = await one('SELECT value FROM avs.settings WHERE key = $1', [KEYS.mailTest]);
    return String(row?.value ?? '').trim().toLowerCase() !== 'no';
  } catch (e) {
    if (MISSING.has(e?.code)) return true;
    throw e;
  }
}
export async function saveMailTestMode(on, user) {
  await q(`INSERT INTO avs.settings (key, value, note) VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, note = EXCLUDED.note`,
  [KEYS.mailTest, on ? 'yes' : 'no', `set by ${user?.name || 'admin'} ${new Date().toISOString()} (COA maker mail test mode)`]);
  return mailTestMode();
}

// Save the link. An empty token keeps the one saved. Another routine's link is refused: the AVS check's or an
// enquiry desk's — each does its own work with its own prompt.
export async function saveRoutineLink({ fire_url, token: tokenIn }, user) {
  const url = fire_url == null ? null : String(fire_url).trim();
  const token = tokenIn == null ? null : String(tokenIn).trim();
  const problem = setupProblem({ routine_fire_url: url, routine_token: token });
  if (problem) return { problem: problem.replace(/The Claude link/g, 'The routine link').replace(/The Claude token/g, 'The routine token') };
  if (url) {
    const clash = await one(`SELECT key FROM avs.settings WHERE value = $1 AND key <> $2 LIMIT 1`, [url, KEYS.url]);
    if (clash) return { problem: 'That link belongs to another routine (the AVS check or the enquiry desk) — the COA maker needs a routine of its own.' };
  }
  const note = `set by ${user?.name || 'admin'} ${new Date().toISOString()} (COA maker)`;
  const put = (key, value) => q(`INSERT INTO avs.settings (key, value, note) VALUES ($1, $2, $3)
                                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, note = EXCLUDED.note`, [key, value, note]);
  if (url != null) await put(KEYS.url, url);
  if (token) await put(KEYS.token, token);
  return { cfg: await routineLink() };
}

// What the routine is told. Its saved prompt takes only JOB= and CI_JOB_TOKEN= from this (it arrives marked as data).
export function fireText(job, pass, invoiceCount) {
  return [
    `CI Plant COA maker: ${jobLabel(job.id)} — ${invoiceCount} Tally invoice${invoiceCount === 1 ? '' : 's'} to make COAs for.`,
    `JOB=${job.id}`,
    `CI_JOB_TOKEN=${pass}`,
  ].join('\n');
}

// ── one run at a time ───────────────────────────────────────────────────────────────────────────────────────────
// A job "holds the turn" while the run works it and has spoken within STALE_MIN (last_seen_at: claim, progress, a COA),
// or while its start is fresh and not yet claimed.
async function busyJob(qc = q, except = 0) {
  const [row] = await qc(`
    SELECT id FROM coa_jobs
     WHERE id <> $1 AND (
           (status = 'working' AND COALESCE(last_seen_at, claimed_at) > now() - make_interval(mins => $2))
        OR (status = 'queued' AND fire_status = 'cloud' AND fired_at > now() - make_interval(mins => $3)))
     ORDER BY id LIMIT 1`, [except, STALE_MIN, REFIRE_AFTER_MIN]);
  return row?.id ?? null;
}

// Fire the routine for a queued job — unless another job holds the turn, then it waits ('turn'). The pass is stored
// before the start: the routine can claim within seconds.
export async function fireJob(jobId) {
  const job = await one(`SELECT id, status FROM coa_jobs WHERE id = $1`, [jobId]);
  if (!job || job.status !== 'queued') return { ok: false, status: 'not_queued', error: 'This job is not waiting to start.' };
  const cfg = await routineLink();
  if (!linked(cfg)) {
    await q(`UPDATE coa_jobs SET fire_status = 'not_linked', fire_error = $2 WHERE id = $1`,
      [jobId, 'The COA maker is not linked to Claude yet — an admin pastes the routine link in the COA maker settings.']);
    return { ok: false, status: 'not_linked', error: 'The COA maker is not linked to Claude yet.' };
  }
  const busy = await busyJob(q, jobId);
  if (busy) {
    await q(`UPDATE coa_jobs SET fire_status = 'turn', fire_error = NULL WHERE id = $1`, [jobId]);
    return { ok: true, status: 'turn', waiting_for: busy };
  }
  const n = await one(`SELECT count(*)::int AS n FROM coa_job_invoices WHERE job_id = $1`, [jobId]);
  const pass = mintPass();
  await q(`UPDATE coa_jobs SET pass_sha256 = $2, pass_until = now() + make_interval(hours => $3) WHERE id = $1`, [jobId, passHash(pass), PASS_HOURS]);
  const out = await fireRoutine(cfg, fireText(job, pass, n?.n || 0));
  await q(`UPDATE coa_jobs SET fire_status = $2, fire_error = $3, fired_at = now(), session_url = COALESCE($4, session_url),
                  progress = CASE WHEN $5 THEN 'Claude is starting' ELSE progress END,
                  progress_pct = CASE WHEN $5 THEN GREATEST(progress_pct, 2) ELSE progress_pct END
            WHERE id = $1`, [jobId, out.ok ? 'cloud' : 'failed', out.ok ? null : out.error, out.session_url || null, !!out.ok]);
  return out;
}

// After a job ends: the oldest job waiting its turn (or whose start never took) is fired.
export async function fireNext() {
  const next = await one(`SELECT id FROM coa_jobs WHERE status = 'queued' AND fire_status IN ('turn', 'failed', 'waiting')
                           ORDER BY id LIMIT 1`);
  return next ? fireJob(next.id) : null;
}

// Should a queued job be started again? Never started, its start failed, it waits its turn, or the routine never
// claimed it within REFIRE_AFTER_MIN.
export function needsFire(job, now = Date.now()) {
  if (!job || job.status !== 'queued') return false;
  if (job.fire_status !== 'cloud') return true;
  const at = Date.parse(job.fired_at || '');
  return !(at > 0) || now - at > REFIRE_AFTER_MIN * 60e3;
}

// A job left 'working' by a run that died: it goes back to the queue so Retry can start it again.
export async function releaseStale() {
  await q(`UPDATE coa_jobs SET status = 'queued', fire_status = 'failed', claimed_at = NULL, claimed_by = NULL,
                  fire_error = 'The run stopped without finishing — press Retry.'
            WHERE status = 'working' AND COALESCE(last_seen_at, claimed_at) < now() - make_interval(mins => $1)`, [STALE_MIN]);
}

// The job a pass opens, or null: a job whose pass matches and has not run out.
export async function jobOfPass(pass) {
  const p = String(pass || '');
  if (p.length < 20 || p.length > 200) return null;
  const row = await one(`SELECT id FROM coa_jobs WHERE pass_sha256 = $1 AND pass_until > now()`, [passHash(p)]);
  return row?.id ?? null;
}

// ── the ready mail ──────────────────────────────────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (/^https:\/\/(drive|docs)\.google\.com\//.test(String(u || '')) ? String(u) : null);

export function readyMail(job, coas, appUrl = 'https://motionci.in', { test = true } = {}) {
  const folders = (Array.isArray(job.folders) ? job.folders : []).map(f => ({ invoice: String(f?.invoice ?? '').slice(0, 60), url: safeUrl(f?.url) }))
    .filter(f => f.url);
  const range = coas.length ? `${coas[0].coa_no}${coas.length > 1 ? ` to ${coas[coas.length - 1].coa_no}` : ''}` : '';
  const invoices = [...new Set(coas.map(c => c.invoice_no).filter(Boolean))];
  const subject = `${test ? '[TEST] ' : ''}COAs ready — ${coas.length} COA${coas.length === 1 ? '' : 's'}${invoices.length ? ` for ${invoices.join(', ')}` : ''} (${jobLabel(job.id)})`;
  const page = `${appUrl}/coa-register`;
  const who = job.queued_by_name || 'a colleague';
  const testLine = 'TEST — this mail comes from the new COA maker in CI Plant while it is being tried out. Please check the COAs before using them.';
  const text = [
    ...(test ? [testLine, ''] : []),
    'Dear Finance team,',
    '',
    `The COAs for the invoices ${who} uploaded in CI Plant (${jobLabel(job.id)}) are ready: ${coas.length} COA${coas.length === 1 ? '' : 's'}${range ? `, ${range}` : ''}.`,
    '',
    ...coas.map(c => `  ${c.coa_no}  ${c.invoice_no || ''}  ${c.product || c.file_name}`),
    '',
    ...(folders.length ? ['In Google Drive:', ...folders.map(f => `  ${f.invoice ? `${f.invoice}: ` : ''}${f.url}`), ''] : []),
    `Download them one by one or all as a ZIP in CI Plant: ${page}`,
    '',
    '— CI Plant (sent automatically)',
  ].join('\n');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1c1c1e">
${test ? `<p style="background:#fff4e5;border:1px solid #f5c26b;padding:8px;color:#8a4b00"><b>${esc(testLine)}</b></p>` : ''}
<p>Dear Finance team,</p>
<p>The COAs for the invoices ${esc(who)} uploaded in CI Plant (${esc(jobLabel(job.id))}) are ready: <b>${coas.length} COA${coas.length === 1 ? '' : 's'}</b>${range ? `, ${esc(range)}` : ''}.</p>
<table cellpadding="4" style="border-collapse:collapse;font-size:13px">${coas.map(c => `<tr><td><b>${esc(c.coa_no)}</b></td><td>${esc(c.invoice_no || '')}</td><td>${esc(c.product || c.file_name)}</td></tr>`).join('')}</table>
${folders.length ? `<p>In Google Drive:<br>${folders.map(f => `${f.invoice ? `${esc(f.invoice)}: ` : ''}<a href="${esc(f.url)}">${esc(f.url)}</a>`).join('<br>')}</p>` : ''}
<p>Download them one by one or all as a ZIP in CI Plant: <a href="${esc(page)}">${esc(page)}</a></p>
<p style="color:#6e6e73">— CI Plant (sent automatically)</p></div>`;
  return { subject, text, html };
}

const MAIL_RETRY_MIN = 10;
const MAIL_MAX_TRIES = 3;
// Send the ready mail of every done job that waits for it, once. Taken under SKIP LOCKED and marked 'sending' before
// Gmail is called, as the artwork notice does: a send that never came back is not tried again blind.
export async function sendReadyMails({ max = 5, appUrl } = {}) {
  const out = { sent: 0, failed: 0, waiting: 0 };
  await q(`UPDATE coa_jobs SET mail_status = 'gave_up', mail_error = 'The send was started but never confirmed — look in mppchd''s Sent folder.'
            WHERE mail_status = 'sending' AND mail_claimed_at < now() - interval '${MAIL_RETRY_MIN} minutes'`);
  if (!gmailConfigured()) return out;
  const link = await one(`SELECT * FROM gmail_links WHERE mailbox = 'business'`);
  if (!link) {
    await q(`UPDATE coa_jobs SET mail_error = 'The business mailbox has no Gmail connected (Enquiry desk › Settings › Connect Gmail).'
              WHERE mail_status = 'waiting'`);
    return out;
  }
  const test = await mailTestMode();
  for (let k = 0; k < max; k++) {
    const job = await tx(async (qc, oc) => {
      const row = await oc(`SELECT * FROM coa_jobs WHERE mail_status IN ('waiting', 'failed') AND status = 'done'
                              AND (mail_status = 'waiting' OR mail_claimed_at < now() - interval '${MAIL_RETRY_MIN} minutes')
                            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!row) return null;
      await qc(`UPDATE coa_jobs SET mail_status = 'sending', mail_claimed_at = now(), mail_tries = mail_tries + 1 WHERE id = $1`, [row.id]);
      return row;
    });
    if (!job) break;
    const coas = await q(`SELECT coa_no, invoice_no, product, file_name FROM coa_job_coas WHERE job_id = $1 ORDER BY coa_no`, [job.id]);
    try {
      const m = readyMail(job, coas, appUrl, { test });
      const token = await accessToken(link);
      const sent = await sendToFinance(token, { from: link.email, ...m });
      await q(`UPDATE coa_jobs SET mail_status = 'sent', mailed_at = now(), mail_message_id = $2, mail_to = $3, mail_error = NULL
                WHERE id = $1 AND mail_status = 'sending'`, [job.id, sent.message_id, sent.to.join(', ')]);
      await q(`UPDATE gmail_links SET last_used_at = now() WHERE mailbox = 'business'`).catch(() => {});
      out.sent += 1;
    } catch (e) {
      const why = String(e?.message || e).slice(0, 300);
      const state = e?.expired || e?.status === 409 ? 'waiting' : job.mail_tries + 1 >= MAIL_MAX_TRIES ? 'gave_up' : 'failed';
      await q(`UPDATE coa_jobs SET mail_status = $2, mail_error = $3, mail_tries = mail_tries - CASE WHEN $2 = 'waiting' THEN 1 ELSE 0 END
                WHERE id = $1 AND mail_status = 'sending'`, [job.id, state, why]);
      if (state === 'waiting') { out.waiting += 1; break; }
      out.failed += 1;
    }
  }
  return out;
}
export const sendReadyMailsSoft = opts => sendReadyMails(opts).catch(e => { console.warn(`[coa-maker] ready mail: ${e.message}`); return null; });
