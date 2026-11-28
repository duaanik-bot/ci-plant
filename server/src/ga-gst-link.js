// General Accounting — the GST portal link (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 1): the
// book's mode, the logins per GSTIN, and the one path every call to the GST systems takes.
//
//   The mode    ga_connectors row 'gsp', settings.mode: off (the default: no link action is offered), test (the local stand-in:
//               nothing leaves the machine), sandbox (the configured GSP's sandbox), live (the real systems). One mode for the GST
//               portal, the IRP and the e-way bill system (one GSP). Live, and only live, makes the three connector rows 'configured'
//               — the condition ga_compliance_filed_guard asks before a filing becomes filed_confirmed — and leaving it makes them
//               'not_configured' again. An admin sets the mode; live takes a typed confirmation (gaLiveConfirmPhrase), and sandbox
//               and live are offered only while the provider is ready (ga-gsp/index.js gaGspReady). Every change is audited.
//   The logins  ga_gst_logins, per book, GSTIN, system and mode: the GST portal's session by OTP (gaRequestGstOtp, gaVerifyGstOtp),
//               and the IRP's and the e-way bill system's API user (gaConnectPortalUser). A password and a session are kept only
//               sealed (gaSealSecret: AES-256-GCM, a random IV, the server's GA_GSP_TOKEN_KEY — as gmail.js keeps Google's tokens
//               with GMAIL_TOKEN_KEY); a test-mode login holds only the stand-in's own 'test:' session, never a password, and needs
//               no key. The database refuses anything else (ga_gst_logins_sealed). Connecting again replaces the login it had;
//               disconnecting wipes its secrets. Only the link's GSTIN — the book's own, from its tax profile — is ever linked.
//   The calls   gaLinkCall, the one path: the provider is called OUTSIDE any transaction (production's Postgres pool has one client,
//               and a slow portal must never hold it), then ONE transaction records the request and its answer, what the operation
//               keeps of it, and the audit row. A call with an idempotency key claims it first, in a short transaction of its own (a
//               'sent' row), so the same send twice — a double click, two tabs — is answered with what the first did and never
//               reaches the portal again. A refusal is logged 'rejected', a call with no answer 'failed', and neither changes anything
//               else. ga_gst_requests rows are never deleted, and a row's answer is written once (ga_gst_request_guard). Should what the
//               operation keeps fail after the system said yes, the request is logged accepted with GA_NOT_KEPT, and a replay of its key
//               keeps it (the caller's rekeep) from what the system answered, never asking it again. A call prepared for one mode (what
//               it sends read from that mode's history) is refused in another (expectMode, GA_LINK_MODE_CHANGED).
//
// Nothing secret leaves here: not in an answer, a log line (nothing here logs), an audit row, or a column unsealed. What a call sends
// and what comes back are stripped of their secret fields (gaNonSecret) before anything is stored or answered.
//
// The functions that call a provider (gaRequestGstOtp, gaVerifyGstOtp, gaConnectPortalUser, gaLinkCall) read through the pool and
// open their own transactions: a route calls them as they are, never inside a tx(). gaSetLinkMode takes the route's transaction.
import crypto from 'node:crypto';
import { q, tx } from './db.js';
import { markUncacheable } from './data-tables.js';
import { gaAudit } from './ga-audit.js';
import { GA_SENTENCES, gaError } from './ga-errors.js';
import { gaCan } from './ga-rules.js';
import { gaIdOf } from './ga-masters.js';
import { gaActorOf, gaBad, gaBodyOf, gaTaxProfileView } from './ga-compliance.js';
import { gaTaxId } from './ga-tax-in.js';
import { GA_GSP_ENV, GspError, gaGspEnvPresent, gaGspProvider, gaGspReady, gaGspSystemsOf } from './ga-gsp/index.js';
import { GA_STANDIN_OTP } from './ga-gsp/standin.js';

export const GA_LINK_MODES = Object.freeze(['off', 'test', 'sandbox', 'live']);
export const GA_LINK_SYSTEMS = Object.freeze(['gst', 'irp', 'ewb']);
export const GA_LINK_SYSTEM_LABELS = Object.freeze({ gst: 'GST portal', irp: 'IRP (e-invoice)', ewb: 'e-way bill system' });
export const GA_LINK_MODE_INFO = Object.freeze({
  off: Object.freeze({ label: 'Off', does: 'No link action is offered. Returns are prepared here and filed on the government portal by hand, as before.' }),
  test: Object.freeze({ label: 'Test — local stand-in',
    does: 'Every link action works end to end against a stand-in on this server: nothing leaves the machine, every result is marked TEST, and no filing is ever confirmed.' }),
  sandbox: Object.freeze({ label: "Sandbox — the GSP's test system", does: "Real calls to the configured GSP's sandbox. Every result is marked TEST, and no filing is ever confirmed." }),
  live: Object.freeze({ label: 'Live',
    does: 'Real calls to the GST portal, the IRP and the e-way bill system through the configured GSP. A return filed here is confirmed by the integration.' }),
});
// What each call is called on a screen and in the activity log.
export const GA_LINK_OPERATIONS = Object.freeze({
  requestOtp: 'Ask for an OTP', verifyOtp: 'Log in with the OTP', authenticate: 'Log in the API user',
  gstr1Save: 'Send GSTR-1', gstr1Summary: 'GSTR-1 summary', returnStatus: 'Status of a send', requestEvcOtp: 'Ask for the EVC OTP', fileReturn: 'File a return',
  gstr3bSave: 'Send GSTR-3B', liabilityStatus: 'GSTR-3B liability', gstr2bGet: 'Pull GSTR-2B', imsGet: 'Pull IMS', imsSave: 'Send IMS actions',
  irnGenerate: 'Get an IRN', irnCancel: 'Cancel an IRN', irnGet: 'Fetch an IRN',
  ewbGenerate: 'Generate an e-way bill', ewbExtend: 'Extend an e-way bill', ewbCancel: 'Cancel an e-way bill', ewbUpdateVehicle: 'Change the vehicle',
});
export const GA_LINK_PAGE = 50;

// What an admin types to go live: the book's own words, so one book's confirmation never switches another.
export const gaLiveConfirmPhrase = book => `GO LIVE ${book?.code ?? ''}`.trim();

// ── Secrets ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const KEY_SHAPE = /^[0-9a-f]{64}$/i;
const SEALED = /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/;
function gaSealKey(env) {
  const key = env?.GA_GSP_TOKEN_KEY;
  if (typeof key !== 'string' || !KEY_SHAPE.test(key)) {
    throw gaError(409, 'GA_GSP_KEY', "The server's key for GST logins (GA_GSP_TOKEN_KEY, 64 hexadecimal characters) is not set, so a login cannot be kept or read. Set it, then connect the login again.");
  }
  return Buffer.from(key, 'hex');
}

// A secret (a password, a session) sealed for keeping: AES-256-GCM under GA_GSP_TOKEN_KEY with a random 12-byte IV, written
// v1.<iv>.<tag>.<body> in base64. Refused (GA_GSP_KEY) without a key.
export function gaSealSecret(text, env = process.env) {
  if (typeof text !== 'string' || text === '') throw new Error('gaSealSecret seals a non-empty text');
  const key = gaSealKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}

// A sealed secret opened. Refused (GA_GSP_KEY) without the key, with another key, and for anything tampered with or not sealed.
export function gaOpenSecret(sealed, env = process.env) {
  if (typeof sealed !== 'string' || !SEALED.test(sealed)) throw gaError(409, 'GA_GSP_KEY', 'The stored GST login cannot be read. Connect it again.');
  const key = gaSealKey(env);
  const [, iv, tag, body] = sealed.split('.');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw gaError(409, 'GA_GSP_KEY', "The stored GST login cannot be read: the server's key (GA_GSP_TOKEN_KEY) has changed since it was connected. Connect it again.");
  }
}

// A value with every secret field taken out, at any depth: what may be stored with a request, shown, or audited. The original is
// left as it was.
const SECRET_KEYS = new Set(['token', 'access_token', 'auth_token', 'authtoken', 'refresh_token', 'password', 'passwd', 'secret', 'client_secret',
  'api_secret', 'api_key', 'apikey', 'app_key', 'appkey', 'sek', 'otp', 'evc_otp']);
export function gaNonSecret(value, depth = 0) {
  if (depth > 32) return null;
  if (Array.isArray(value)) return value.map(v => gaNonSecret(v, depth + 1));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!SECRET_KEYS.has(k.toLowerCase())) out[k] = gaNonSecret(v, depth + 1);
    return out;
  }
  return value;
}

// ── Rows as they are shown ──────────────────────────────────────────────────────────────────────────────────────────

const modeOfSettings = settings => (GA_LINK_MODES.includes(settings?.mode) ? settings.mode : 'off');
const modeLabel = mode => GA_LINK_MODE_INFO[mode]?.label ?? mode;

// A login's columns that may be shown: never secret_enc nor token_enc, only whether a password is kept.
const LOGIN_COLS = `id, book_id, gstin, system, mode, username, token_expires_at, status, request_id, connected_by_id, connected_by, connected_at,
  disconnected_by_id, disconnected_by, disconnected_at, (secret_enc IS NOT NULL) AS has_password, created_at`;

// A login as a screen sees it. `state` is its status, and 'expired' for a connected one whose session has run out by `now`.
export function gaPublicLogin(row, now = new Date()) {
  if (!row) return null;
  const lapsed = row.status === 'connected' && row.token_expires_at != null && new Date(row.token_expires_at).getTime() <= now.getTime();
  return {
    id: row.id, gstin: row.gstin, system: row.system, system_label: GA_LINK_SYSTEM_LABELS[row.system] ?? row.system, mode: row.mode,
    mode_label: modeLabel(row.mode), test: row.mode !== 'live', username: row.username, state: lapsed ? 'expired' : row.status, status: row.status,
    token_expires_at: row.token_expires_at ?? null, has_password: row.has_password === true, connected_by: row.connected_by ?? null,
    connected_at: row.connected_at ?? null, disconnected_by: row.disconnected_by ?? null, disconnected_at: row.disconnected_at ?? null,
  };
}
const gaLoginAudit = row => ({
  id: row.id, gstin: row.gstin, system: row.system, mode: row.mode, username: row.username, status: row.status,
  label: `${GA_LINK_SYSTEM_LABELS[row.system] ?? row.system} login of ${row.gstin}${row.mode === 'live' ? '' : ` (${row.mode})`}`,
});

const REQ_COLS = `id, book_id, gstin, system, operation, subject, mode, provider, login_id, idempotency_key, status, reference, summary, error, error_code,
  portal_code, made_by_id, made_by, created_at, finished_at`;
const REQ_LIST_COLS = `id, book_id, gstin, system, operation, subject, mode, provider, status, reference, error, error_code, portal_code, made_by, created_at,
  finished_at`;

// A request as a screen sees it: what was asked and how it ended, labelled TEST unless live. Never what was sent or came back.
export function gaPublicRequest(row) {
  if (!row) return null;
  return {
    id: row.id, gstin: row.gstin, system: row.system, system_label: GA_LINK_SYSTEM_LABELS[row.system] ?? row.system, operation: row.operation,
    operation_label: GA_LINK_OPERATIONS[row.operation] ?? row.operation, subject: row.subject ?? null, mode: row.mode, mode_label: modeLabel(row.mode),
    test: row.mode !== 'live', provider: row.provider, status: row.status, reference: row.reference ?? null, error: row.error ?? null,
    error_code: row.error_code ?? null, portal_code: row.portal_code ?? null, made_by: row.made_by ?? null, created_at: row.created_at,
    finished_at: row.finished_at ?? null,
  };
}

// ── The book's link ─────────────────────────────────────────────────────────────────────────────────────────────────

export async function gaLinkModeOf(q, bookId) {
  const row = (await q(`SELECT settings FROM ga_connectors WHERE book_id = $1 AND code = 'gsp'`, [bookId]))[0];
  return modeOfSettings(row?.settings);
}

// The link of a book for the Connectors page: its mode and what each means (sandbox and live offered only while the provider is ready),
// the provider and the names of the variables it needs (whether each is set, never a value), what to type to go live, the stand-in's
// OTP in test mode, the book's GSTIN with its three logins in the mode it is in, the logins kept from other modes, and what the caller
// may do (from `grant`'s roles). A login's state turns on the clock, which no table change announces, so the answer is never cached.
export async function gaLinkView(q, bookId, grant, { env = process.env, now = new Date() } = {}) {
  markUncacheable();
  const profile = await gaTaxProfileView(q, bookId);
  const gsp = (await q(`SELECT id, status, settings FROM ga_connectors WHERE book_id = $1 AND code = 'gsp'`, [bookId]))[0] ?? null;
  const mode = modeOfSettings(gsp?.settings);
  const ready = gaGspReady(env);
  const gstin = profile.effective.gstin ?? null;
  const rows = await q(`SELECT DISTINCT ON (gstin, system, mode) ${LOGIN_COLS} FROM ga_gst_logins WHERE book_id = $1
                         ORDER BY gstin, system, mode, id DESC`, [bookId]);
  const logins = rows.map(r => gaPublicLogin(r, now));
  const roles = Array.isArray(grant?.roles) ? grant.roles : [];
  return {
    book: profile.book, gstin,
    gstin_needed: gstin ? null : "Set the book's GSTIN in Compliance › Tax profile first: the link works for the book's own GSTIN.",
    mode, mode_label: GA_LINK_MODE_INFO[mode].label, mode_does: GA_LINK_MODE_INFO[mode].does, test: mode === 'test' || mode === 'sandbox', live: mode === 'live',
    mode_set_by: gsp?.settings?.mode_set_by ?? null, mode_set_at: gsp?.settings?.mode_set_at ?? null,
    modes: GA_LINK_MODES.map(m => {
      const real = m === 'sandbox' || m === 'live';
      return { mode: m, label: GA_LINK_MODE_INFO[m].label, does: GA_LINK_MODE_INFO[m].does, offered: !real || ready.ready, why_not: real && !ready.ready ? ready.reason : null };
    }),
    provider: { name: ready.provider, label: ready.label, ready: ready.ready, module_ready: ready.module_ready, missing: ready.missing, reason: ready.reason },
    env: GA_GSP_ENV.map(name => ({ name, present: gaGspEnvPresent(env, name) })),
    live_confirm: gaLiveConfirmPhrase(profile.book),
    standin_otp: mode === 'test' ? GA_STANDIN_OTP : null,
    systems: GA_LINK_SYSTEMS.map(s => ({ system: s, label: GA_LINK_SYSTEM_LABELS[s], connects_by: s === 'gst' ? 'otp' : 'password' })),
    logins: Object.fromEntries(GA_LINK_SYSTEMS.map(s => [s, logins.find(l => l.gstin === gstin && l.system === s && l.mode === mode) ?? null])),
    kept: logins.filter(l => !(l.gstin === gstin && l.mode === mode)),
    can: { connect: gaCan(roles, 'compliance'), disconnect: gaCan(roles, 'compliance') || gaCan(roles, 'admin'), mode: gaCan(roles, 'admin') },
  };
}

// The link as the Connectors page's GSP, IRP and e-way bill rows show it (ga-compliance.js gaConnectorsView).
export async function gaLinkConnectorRows(q, bookId, { env = process.env, now = new Date() } = {}) {
  const view = await gaLinkView(q, bookId, null, { env, now });
  return {
    mode: view.mode, mode_label: view.mode_label, test: view.test, provider: view.provider,
    rows: { gsp: { login: view.logins.gst }, irp_einvoice: { login: view.logins.irp }, ewaybill: { login: view.logins.ewb } },
  };
}

// Set the book's mode, in the route's transaction: an admin's, audited. Sandbox and live only while the provider is ready; live only
// with gaLiveConfirmPhrase typed exactly. Live makes the GSP, IRP and e-way bill connectors 'configured'; any other mode makes them
// 'not_configured'. The same mode again changes nothing. Answers the link's view.
export async function gaSetLinkMode(qc, oc, bookId, body, actor, { env = process.env } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const mode = b.mode;
  if (!GA_LINK_MODES.includes(mode)) throw gaBad('The mode is off, test, sandbox or live.', 'mode');
  const profile = await gaTaxProfileView(qc, bookId);
  const ready = gaGspReady(env);
  if ((mode === 'sandbox' || mode === 'live') && !ready.ready) {
    throw gaError(409, 'GA_GSP_NOT_READY', `${GA_SENTENCES.GA_GSP_NOT_READY} ${ready.reason}`, { missing: ready.missing, provider: ready.provider });
  }
  const phrase = gaLiveConfirmPhrase(profile.book);
  if (mode === 'live' && (typeof b.confirm !== 'string' || b.confirm.trim() !== phrase)) throw gaBad(`To go live, type ${phrase} exactly.`, 'confirm');
  await qc(`INSERT INTO ga_connectors (book_id, code, created_by_id, created_by) VALUES ($1, 'gsp', $2, $3), ($1, 'irp_einvoice', $2, $3), ($1, 'ewaybill', $2, $3)
            ON CONFLICT (book_id, code) DO NOTHING`, [bookId, by.id, by.name]);
  const rows = await qc(`SELECT id, code, status, settings FROM ga_connectors WHERE book_id = $1 AND code IN ('gsp', 'irp_einvoice', 'ewaybill')
                          ORDER BY code FOR UPDATE`, [bookId]);
  const gsp = rows.find(r => r.code === 'gsp');
  const previous = modeOfSettings(gsp.settings);
  if (previous !== mode) {
    const status = mode === 'live' ? 'configured' : 'not_configured';
    const provider = mode === 'test' ? 'standin' : mode === 'off' ? null : ready.provider;
    const settings = { mode, provider, mode_set_by_id: by.id, mode_set_by: by.name, mode_set_at: new Date().toISOString() };
    await qc('UPDATE ga_connectors SET settings = settings || $2::jsonb, status = $3 WHERE id = $1', [gsp.id, JSON.stringify(settings), status]);
    await qc(`UPDATE ga_connectors SET settings = settings || '{"via": "gsp"}'::jsonb, status = $2 WHERE book_id = $1 AND code IN ('irp_einvoice', 'ewaybill')`,
      [bookId, status]);
    await gaAudit(qc, {
      bookId, entity: 'gst_link', entityId: gsp.id, action: 'mode', userId: by.id, userName: by.name,
      reason: mode === 'live' ? `Live, with the typed confirmation ${phrase}` : null,
      before: { mode: previous, status: gsp.status, label: `Mode: ${modeLabel(previous)}` },
      after: { mode, status, provider, label: `Mode: ${modeLabel(mode)}` },
    });
  }
  return { ...(await gaLinkView(qc, bookId, { roles: actor.roles }, { env })), changed: previous !== mode, previous };
}

// ── The one path every call takes ───────────────────────────────────────────────────────────────────────────────────

const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$/;
const SESSION_REFUSALS = new Set(['GSP_NO_SESSION', 'GSP_SESSION_EXPIRED']);
const NO_ANSWER = new Set(['GSP_NOT_READY', 'GSP_UNREACHABLE', 'GSP_TIMEOUT', 'GSP_FAILED']);
const jsonParam = value => (value == null ? null : JSON.stringify(value));

export function gaIdempotencyKey(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value)) {
    throw gaBad('An idempotency key is 8 to 100 letters, digits and . _ : -, starting with a letter or a digit.', 'idempotency_key');
  }
  return value;
}

// The GSTIN a call is for: the book's own (its tax profile's, else its billing entity's), and no other. Blank is the book's.
async function gaLinkGstin(q, bookId, value) {
  const own = (await gaTaxProfileView(q, bookId)).effective.gstin ?? null;
  if (!own) throw gaBad("This book has no GSTIN yet. Set it in Compliance › Tax profile first: the link works for the book's own GSTIN.", 'gstin');
  if (value == null || value === '') return own;
  if (gaTaxId(value) !== own) throw gaBad(`This book's GSTIN is ${own}: the link works for it alone.`, 'gstin');
  return own;
}

// The provider for the book's mode. Sandbox and live are refused plainly while the provider is not ready: nothing is sent, and
// nothing is recorded as sent.
function gaLinkProvider(mode, env) {
  if (mode === 'sandbox' || mode === 'live') {
    const ready = gaGspReady(env);
    if (!ready.ready) throw gaError(409, 'GA_GSP_NOT_READY', `${GA_SENTENCES.GA_GSP_NOT_READY} ${ready.reason}`, { missing: ready.missing, provider: ready.provider });
  }
  return gaGspProvider(mode, env);
}

// The connected login a call goes out with, opened for the provider (the session; the password only if the provider asks), or null.
async function gaLoginFor(q, bookId, { gstin, system, mode }, env) {
  const row = (await q(`SELECT ${LOGIN_COLS}, secret_enc, token_enc FROM ga_gst_logins
                         WHERE book_id = $1 AND gstin = $2 AND system = $3 AND mode = $4 AND status = 'connected'`, [bookId, gstin, system, mode]))[0];
  if (!row) return null;
  const sealedSecret = row.secret_enc;
  const token = row.token_enc == null ? null : mode === 'test' ? row.token_enc : gaOpenSecret(row.token_enc, env);
  const ctx = Object.freeze({
    id: row.id, username: row.username, token, expires_at: row.token_expires_at ? new Date(row.token_expires_at).toISOString() : null,
    secret: () => (sealedSecret ? gaOpenSecret(sealedSecret, env) : null),
  });
  return { id: row.id, ctx, public: gaPublicLogin(row) };
}

const gaPriorRequest = async (q, bookId, key) => (await q(`SELECT ${REQ_COLS} FROM ga_gst_requests WHERE book_id = $1 AND idempotency_key = $2`, [bookId, key]))[0] ?? null;

// How a request that did not succeed is refused: 409 for the system's refusal, in its words; 502 for no answer, in the module's.
function gaLinkRefusal(row) {
  const failed = row.status === 'failed';
  return gaError(failed ? 502 : 409, failed ? 'GA_GSP_FAILED' : 'GA_GSP_REFUSED', failed ? GA_SENTENCES.GA_GSP_FAILED : (row.error || GA_SENTENCES.GA_GSP_REFUSED), {
    request_id: row.id, gsp_code: row.error_code ?? null, portal_code: row.portal_code ?? null, test: row.mode !== 'live', details: row.summary?.details ?? null,
  });
}

// A key that was used before answers what its request did: the answer, the same refusal, or "still on its way". A request the system
// accepted and General Accounting could not keep (GA_NOT_KEPT, below) is kept now, when the caller says how (`rekeep`): in one
// transaction, from what the system answered then, and never by asking it again. The request row itself is never rewritten (its guard
// forbids it), so every later replay of the key runs the keep again: a keep step is written to do nothing a second time.
async function gaReplay(prior, { system, operation, gstin, subject }, rekeep = null) {
  if (prior.system !== system || prior.operation !== operation || prior.gstin !== gstin || (prior.subject ?? null) !== (subject ?? null)) {
    throw gaBad('That idempotency key was used for another request. Send a new key with a new request.', 'idempotency_key');
  }
  if (prior.status === 'sent') throw gaError(409, 'GA_LINK_BUSY', null, { request_id: prior.id });
  if (prior.status !== 'accepted') throw gaLinkRefusal(prior);
  let recorded;
  if (prior.error_code === 'GA_NOT_KEPT' && rekeep) {
    recorded = await tx(async (qc, oc) => {
      const login = prior.login_id == null ? null : await oc(`SELECT ${LOGIN_COLS} FROM ga_gst_logins WHERE id = $1 AND book_id = $2`, [prior.login_id, prior.book_id]);
      return rekeep(qc, oc, { request: prior, result: prior.summary, mode: prior.mode, login: gaPublicLogin(login) });
    });
  }
  return { request: gaPublicRequest(prior), result: prior.summary, recorded, replayed: true };
}

// What a provider's throw means for the log: the system said no ('rejected'), or nothing is known to have happened there ('failed').
// A throw that is not a GspError is a fault inside the call: its own words go nowhere (they could name a URL or a secret).
function gaGspFailure(e) {
  if (e instanceof GspError) {
    const code = typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(e.code) ? e.code : 'GSP_REFUSED';
    const message = typeof e.message === 'string' && e.message.trim() ? e.message.trim().slice(0, 1000) : GA_SENTENCES.GA_GSP_REFUSED;
    return {
      status: e.retry === true || NO_ANSWER.has(code) ? 'failed' : 'rejected', code, message,
      portal_code: e.portal_code == null ? null : String(e.portal_code).slice(0, 40), details: e.details ?? null,
    };
  }
  return { status: 'failed', code: 'GSP_FAILED', message: GA_SENTENCES.GA_GSP_FAILED, portal_code: null, details: null };
}

const gaReferenceOf = result => result?.reference ?? result?.arn ?? result?.irn ?? result?.ewb_no ?? null;
const gaRefText = value => (value == null || value === '' ? null : String(value).slice(0, 100));

async function gaRequestAudit(qc, row, by, note = null) {
  await gaAudit(qc, {
    bookId: row.book_id, entity: 'gst_request', entityId: row.id,
    action: row.status === 'rejected' ? 'rejected' : row.status === 'failed' ? 'failed' : 'accepted',
    userId: by.id, userName: by.name, source: 'integration', reason: note ?? (row.status === 'accepted' ? null : row.error),
    after: {
      status: row.status, operation: row.operation, subject: row.subject, mode: row.mode, provider: row.provider, reference: row.reference,
      error_code: row.error_code, label: `${GA_LINK_OPERATIONS[row.operation] ?? row.operation}${row.subject ? ` · ${row.subject}` : ''}${row.mode === 'live' ? '' : ` (${row.mode})`}`,
    },
  });
}

// The one path every call to the GST systems takes.
//   spec    { system: 'gst' | 'irp' | 'ewb', operation: a provider call of that system, gstin (blank: the book's), subject (a period, a
//           voucher, an e-way bill number: what the log lists it by), idempotencyKey (for a send: the same key answers what the first did),
//           input (handed to run, and kept without its secrets as what was sent) }
//   run     (provider, ctx, input) => the provider's answer — the call itself, made with no transaction open
//   opts    record(qc, oc, { request, result, mode, login }) — what the operation keeps of an accepted answer, in the transaction that
//           records it (its return comes back as `recorded`); refused(qc, oc, …) the same for a refusal; rekeep(qc, oc, { request, result,
//           mode, login }) — the same keep, run in a transaction of its own when the key replays a request the system accepted and
//           General Accounting could not keep (GA_NOT_KEPT), `result` then what was kept of the answer; summarize(result) what is kept of
//           the answer (default: all of it but its secrets); referenceOf(result); needsLogin (false for the calls that make a login);
//           expectMode, the mode the caller prepared the call for (what it sends was read for that mode: refused GA_LINK_MODE_CHANGED,
//           before anything is sent or logged, when the book is in another); env; now (a function: the moment the provider is told)
// Answers { request, result, recorded, replayed }: `result` is what was kept of the answer, the same on a replay. A refusal throws
// GA_GSP_REFUSED (409) and a call with no answer GA_GSP_FAILED (502), each after it is logged; off is GA_LINK_OFF and a provider not
// ready GA_GSP_NOT_READY, before anything is sent or logged.
export async function gaLinkCall(bookId, spec = {}, actor, run, opts = {}) {
  const { system, operation, gstin = null, subject = null, idempotencyKey = null, input = null } = spec;
  const {
    record = null, refused = null, rekeep = null, summarize = gaNonSecret, referenceOf = gaReferenceOf, needsLogin = true, expectMode = null,
    env = process.env, now = () => new Date(),
  } = opts;
  const by = gaActorOf(actor);
  if (!GA_LINK_SYSTEMS.includes(system)) throw new Error(`gaLinkCall: the system is gst, irp or ewb, not ${JSON.stringify(system)}`);
  if (!gaGspSystemsOf(operation).includes(system)) throw new Error(`gaLinkCall: ${String(operation)} is not a call of the ${system} system`);
  if (typeof run !== 'function') throw new Error('gaLinkCall: run makes the provider call');
  const what = subject == null || subject === '' ? null : String(subject).slice(0, 200);
  const key = gaIdempotencyKey(idempotencyKey);
  const asked = { system, operation, subject: what };

  // The book's mode, GSTIN and provider, read through the pool before anything else.
  const mode = await gaLinkModeOf(q, bookId);
  if (mode === 'off') throw gaError(409, 'GA_LINK_OFF');
  if (expectMode != null && mode !== expectMode) throw gaError(409, 'GA_LINK_MODE_CHANGED', null, { mode, expected: expectMode });
  const g = await gaLinkGstin(q, bookId, gstin);
  const provider = gaLinkProvider(mode, env);
  if (key) {
    const prior = await gaPriorRequest(q, bookId, key);
    if (prior) return gaReplay(prior, { ...asked, gstin: g }, rekeep);
  }
  const login = needsLogin ? await gaLoginFor(q, bookId, { gstin: g, system, mode }, env) : null;
  const payload = input == null ? null : gaNonSecret(input);

  // A key is claimed before anything leaves the machine: a 'sent' row, in a transaction of its own.
  let claimed = null;
  if (key) {
    claimed = await tx((qc, oc) => oc(
      `INSERT INTO ga_gst_requests (book_id, gstin, system, operation, subject, mode, provider, login_id, idempotency_key, status, payload,
                                    made_by_id, made_by, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'sent', $10::jsonb, $11, $12, $11, $12)
       ON CONFLICT (book_id, idempotency_key) DO NOTHING
       RETURNING ${REQ_COLS}`,
      [bookId, g, system, operation, what, mode, provider.name, login?.id ?? null, key, jsonParam(payload), by.id, by.name]));
    if (!claimed) return gaReplay(await gaPriorRequest(q, bookId, key), { ...asked, gstin: g }, rekeep);
  }

  // The call, with no transaction open.
  const ctx = Object.freeze({ mode, gstin: g, login: login?.ctx ?? null, now: now() });
  let result = null;
  let failure = null;
  try { result = await run(provider, ctx, input); } catch (e) { failure = gaGspFailure(e); }

  // One transaction: the request's answer, what the operation keeps of it, the audit row. Should what the operation keeps fail, the
  // answer is still recorded, in a transaction of its own, so the log always says what the system did; then the failure goes on.
  const outcome = failure
    ? { status: failure.status, reference: null, summary: failure.details ? { details: gaNonSecret(failure.details) } : null, error: failure.message,
      error_code: failure.code, portal_code: failure.portal_code }
    : { status: 'accepted', reference: gaRefText(referenceOf(result)), summary: summarize(result) ?? null, error: null, error_code: null, portal_code: null };
  const write = async (qc, oc, answer, hooks) => {
    const row = claimed
      ? await oc(`UPDATE ga_gst_requests SET status = $2, reference = $3, summary = $4::jsonb, error = $5, error_code = $6, portal_code = $7, finished_at = now()
                   WHERE id = $1 AND status = 'sent' RETURNING ${REQ_COLS}`,
        [claimed.id, answer.status, answer.reference, jsonParam(answer.summary), answer.error, answer.error_code, answer.portal_code])
      : await oc(`INSERT INTO ga_gst_requests (book_id, gstin, system, operation, subject, mode, provider, login_id, status, payload, reference, summary,
                                               error, error_code, portal_code, made_by_id, made_by, created_by_id, created_by, finished_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13, $14, $15, $16, $17, $16, $17, now())
                   RETURNING ${REQ_COLS}`,
        [bookId, g, system, operation, what, mode, provider.name, login?.id ?? null, answer.status, jsonParam(payload), answer.reference,
          jsonParam(answer.summary), answer.error, answer.error_code, answer.portal_code, by.id, by.name]);
    if (!row) throw new Error('gaLinkCall: the request was answered by someone else meanwhile');
    if (failure && login && SESSION_REFUSALS.has(failure.code)) {
      await qc(`UPDATE ga_gst_logins SET status = 'expired' WHERE id = $1 AND status = 'connected'`, [login.id]);
    }
    await gaRequestAudit(qc, row, by, hooks ? null : answer.error);
    let recorded;
    if (hooks) {
      const done = { request: row, result, failure, mode, login: login?.public ?? null };
      if (!failure && record) recorded = await record(qc, oc, done);
      else if (failure?.status === 'rejected' && refused) recorded = await refused(qc, oc, done);
    }
    return { row, recorded };
  };
  let kept;
  try {
    kept = await tx((qc, oc) => write(qc, oc, outcome, true));
  } catch (e) {
    const unkept = failure ? outcome : {
      ...outcome, error_code: 'GA_NOT_KEPT',
      error: 'The GST system accepted this, but General Accounting could not keep what it answered. Look at the request, then try again.',
    };
    await tx((qc, oc) => write(qc, oc, unkept, false)).catch(() => {});
    throw e;
  }
  if (failure) throw gaLinkRefusal(kept.row);
  return { request: gaPublicRequest(kept.row), result: kept.row.summary, recorded: kept.recorded, replayed: false };
}

// ── Logins ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function gaLinkUsername(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^\S{3,100}$/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw gaBad('The username is the one made on the portal: 3 to 100 characters, with no spaces.', 'username');
  }
  return name;
}
const gaSessionSummary = result => ({ expires_at: typeof result?.expires_at === 'string' ? result.expires_at : null });
const gaLoginOfRequest = async (q, bookId, requestId) => gaPublicLogin((await q(`SELECT ${LOGIN_COLS} FROM ga_gst_logins WHERE book_id = $1 AND request_id = $2`,
  [bookId, requestId]))[0] ?? null);

// What the call that made a session keeps of it, in its record transaction: the login, replacing the one it had (disconnected, its
// secrets wiped). In test mode the stand-in's own 'test:' session and no password; otherwise both sealed.
async function gaKeepLogin(qc, oc, { bookId, system, username, password }, { request, result, mode }, actor, env) {
  const by = gaActorOf(actor);
  const token = typeof result?.token === 'string' ? result.token : '';
  if (!token) throw gaError(502, 'GA_GSP_FAILED', 'The GST system said yes but gave no session, so nothing was connected. Try again.');
  if (mode === 'test' && !token.startsWith('test:')) throw new Error('gaKeepLogin: the stand-in gave a session that is not a test one');
  const tokenKept = mode === 'test' ? token : gaSealSecret(token, env);
  const secretKept = mode === 'test' || password == null ? null : gaSealSecret(password, env);
  const expires = typeof result?.expires_at === 'string' && !Number.isNaN(Date.parse(result.expires_at)) ? new Date(result.expires_at) : null;
  await qc('SELECT pg_advisory_xact_lock(764212, hashtext($1))', [`${bookId}:${request.gstin}:${system}:${mode}`]);
  const olds = await qc(`SELECT ${LOGIN_COLS} FROM ga_gst_logins WHERE book_id = $1 AND gstin = $2 AND system = $3 AND mode = $4
                           AND status IN ('connected', 'expired') ORDER BY id FOR UPDATE`, [bookId, request.gstin, system, mode]);
  for (const old of olds) {
    const gone = await oc(`UPDATE ga_gst_logins SET status = 'disconnected', secret_enc = NULL, token_enc = NULL, disconnected_by_id = $2, disconnected_by = $3,
                                  disconnected_at = now() WHERE id = $1 RETURNING ${LOGIN_COLS}`, [old.id, by.id, by.name]);
    await gaAudit(qc, {
      bookId, entity: 'gst_login', entityId: old.id, action: 'disconnect', userId: by.id, userName: by.name, reason: 'Replaced by a new connection',
      before: gaLoginAudit(old), after: gaLoginAudit(gone),
    });
  }
  const row = await oc(
    `INSERT INTO ga_gst_logins (book_id, gstin, system, mode, username, secret_enc, token_enc, token_expires_at, status, request_id, connected_by_id,
                                connected_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'connected', $9, $10, $11, $10, $11) RETURNING ${LOGIN_COLS}`,
    [bookId, request.gstin, system, mode, username, secretKept, tokenKept, expires, request.id, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'gst_login', entityId: row.id, action: 'connect', userId: by.id, userName: by.name, after: gaLoginAudit(row) });
  return gaPublicLogin(row);
}

// Ask the GST portal for an OTP for the book's GSTIN and the taxpayer's username: it goes to the authorised signatory's registered
// mobile (in test mode the stand-in's fixed OTP, said in the answer). Answers { request, sent, valid_minutes, to, test_otp }.
export async function gaRequestGstOtp(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const username = gaLinkUsername(b.username);
  const done = await gaLinkCall(bookId, { system: 'gst', operation: 'requestOtp', gstin: b.gstin, subject: username, idempotencyKey: b.idempotency_key, input: { username } },
    actor, (p, ctx, input) => p.requestOtp(ctx, input), { ...opts, needsLogin: false });
  return {
    request: done.request, sent: true, valid_minutes: done.result?.valid_minutes ?? null, to: done.result?.to ?? null,
    test_otp: done.request.mode === 'test' ? GA_STANDIN_OTP : null, ...(done.replayed ? { replayed: true } : {}),
  };
}

// Log in to the GST portal with the OTP: the session it gives is the book's GST portal login for its GSTIN in this mode, replacing the
// one it had. Answers { request, login }; never the session.
export async function gaVerifyGstOtp(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const username = gaLinkUsername(b.username);
  const otp = typeof b.otp === 'string' ? b.otp.trim() : '';
  if (!/^[0-9]{6}$/.test(otp)) throw gaBad('The OTP is the six digits sent to the authorised signatory.', 'otp');
  const env = opts.env ?? process.env;
  const done = await gaLinkCall(bookId, {
    system: 'gst', operation: 'verifyOtp', gstin: b.gstin, subject: username, idempotencyKey: b.idempotency_key, input: { username, otp },
  }, actor, (p, ctx, input) => p.verifyOtp(ctx, input), {
    ...opts, needsLogin: false, summarize: gaSessionSummary,
    record: (qc, oc, made) => gaKeepLogin(qc, oc, { bookId, system: 'gst', username, password: null }, made, actor, env),
  });
  const login = done.recorded ?? await gaLoginOfRequest(q, bookId, done.request.id);
  return { request: done.request, login, ...(done.replayed ? { replayed: true } : {}) };
}

// Connect the IRP's or the e-way bill system's API user (a username and password the taxpayer made on that portal for the GSP): the
// system is asked to log it in, and the login is kept — in sandbox and live with the password sealed, in test mode with none. Answers
// { request, login }; never the password nor the session.
export async function gaConnectPortalUser(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const system = b.system;
  if (system !== 'irp' && system !== 'ewb') {
    throw gaBad('A username and password connect the IRP (irp) or the e-way bill system (ewb). The GST portal connects by OTP.', 'system');
  }
  const username = gaLinkUsername(b.username);
  const password = b.password;
  if (typeof password !== 'string' || password === '' || password.length > 100 || /[\u0000-\u001f\u007f]/.test(password)) {
    throw gaBad("Give the API user's password (100 characters at most).", 'password');
  }
  const env = opts.env ?? process.env;
  const done = await gaLinkCall(bookId, {
    system, operation: 'authenticate', gstin: b.gstin, subject: username, idempotencyKey: b.idempotency_key, input: { system, username, password },
  }, actor, (p, ctx, input) => p.authenticate(ctx, input), {
    ...opts, needsLogin: false, summarize: gaSessionSummary,
    record: (qc, oc, made) => gaKeepLogin(qc, oc, { bookId, system, username, password }, made, actor, env),
  });
  const login = done.recorded ?? await gaLoginOfRequest(q, bookId, done.request.id);
  return { request: done.request, login, ...(done.replayed ? { replayed: true } : {}) };
}

// Disconnect a login of the book: its secrets wiped, the row kept (who connected it and who took it away), audited. A login already
// disconnected is answered as it is. The route says who may (compliance, or an admin for any login).
export async function gaDisconnectLogin(bookId, loginId, actor) {
  const by = gaActorOf(actor);
  const id = gaIdOf(loginId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return tx(async (qc, oc) => {
    const before = await oc(`SELECT ${LOGIN_COLS} FROM ga_gst_logins WHERE id = $1 AND book_id = $2 FOR UPDATE`, [id, bookId]);
    if (!before) throw gaError(404, 'GA_NOT_FOUND');
    if (before.status === 'disconnected') return { login: gaPublicLogin(before), changed: false };
    const after = await oc(`UPDATE ga_gst_logins SET status = 'disconnected', secret_enc = NULL, token_enc = NULL, disconnected_by_id = $2, disconnected_by = $3,
                                   disconnected_at = now() WHERE id = $1 RETURNING ${LOGIN_COLS}`, [id, by.id, by.name]);
    await gaAudit(qc, { bookId, entity: 'gst_login', entityId: id, action: 'disconnect', userId: by.id, userName: by.name, before: gaLoginAudit(before), after: gaLoginAudit(after) });
    return { login: gaPublicLogin(after), changed: true };
  });
}

// ── The request log ─────────────────────────────────────────────────────────────────────────────────────────────────

// The book's requests, newest first, GA_LINK_PAGE a page: { requests, page, pages, total, page_size }. Never what was sent or came back.
export async function gaLinkRequests(q, bookId, { page = 1 } = {}) {
  const n = page == null || page === '' ? 1 : gaIdOf(page);
  if (n == null) throw gaBad('The page is a whole number, from 1.', 'page');
  const total = (await q('SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1', [bookId]))[0].n;
  const rows = await q(`SELECT ${REQ_LIST_COLS} FROM ga_gst_requests WHERE book_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
    [bookId, GA_LINK_PAGE, (n - 1) * GA_LINK_PAGE]);
  return { requests: rows.map(gaPublicRequest), page: n, pages: Math.max(1, Math.ceil(total / GA_LINK_PAGE)), total, page_size: GA_LINK_PAGE };
}
