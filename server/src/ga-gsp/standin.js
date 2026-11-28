// General Accounting — the GST link's local stand-in (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md): a provider
// that answers like the GST common portal, the IRP and the e-way bill system, on this machine, with no network. Test mode uses it, so
// every flow of the link works end to end today. Nothing it answers is real, and everything it makes says so:
//   • its sessions are 'test:<system>:<GSTIN>:<expiry>:<signature>' (six hours, as the portals' API sessions run);
//   • its references and ARNs are derived from the GSTIN, the form and the period, and an ARN starts 'TEST';
//   • its IRN is the IRP's own hash (SHA-256 over the supplier GSTIN, the financial year, the document type and number) with a TEST
//     marker mixed in, so it can never equal the real IRN of the same invoice (gaIrpIrn is the IRP's formula, for the tests);
//   • its signed invoice and signed QR are JWTs with no signature at all (alg 'none', typ 'TEST'): nothing would ever accept one;
//   • its e-way bill numbers come from a counter of its own, from 990000000001.
// It refuses as the portals do: a malformed GSTIN; no session, someone else's, another system's or an expired one; an OTP not asked for,
// wrong, or past its ten minutes; a duplicate IRN (answered with the existing one's details, as the IRP does, error 2150); an IRN or an
// e-way bill cancelled after its 24 hours, or twice; an e-way bill extended outside the 8 hours either side of its lapse; a return
// filed twice, or saved after it was filed; GSTR-3B filed while its liability is not set off. It keeps the portals' rules: GSTR-1
// merges what each save sends and deletes a document flagged 'D'; an e-way bill is valid one day per 200 km or part of it, counted
// from the day it is made and lapsing at that day's midnight (IST).
//
// Its GSTR-2B and IMS are built from the book's own posted purchases, which the caller passes in (the stand-in reads no books): as if
// the suppliers had filed them, with one or two deliberate differences (the last document unreported, the first with ₹100 more taxable
// value; with no purchases at all, one document from a supplier the books do not have), so the match always has something to act on.
//
// Deterministic: the same inputs at the same moment give the same answers (ctx.now is the moment; the tests set it). What it remembers
// — OTPs asked for, returns saved and filed, IRNs and e-way bills given — is held in memory per GSTIN for the life of the process, as
// a local stand-in may; gaStandinReset() forgets it. Where the caller holds a fact the stand-in has lost to a restart (an IRN's
// acknowledgement time, an e-way bill's moment or validity), the call may pass it, and the stand-in goes by it.
//
// Pure: no database, no network, no log.
import crypto from 'node:crypto';
import { GspError } from './interface.js';
import { gaGstinCheckChar, gaGstinProblem, gaPanProblem, gaTaxId } from '../ga-tax-in.js';
import { plantDateStr } from '../plant-calendar.js';
import { gaAddDays, gaDmy, gaDocKey, gaFyOfDay, gaIsDay, gaReadDay, gaRupees } from '../../../client/src/lib/general-accounting/compliance.js';

export const GA_STANDIN_OTP = '575757';                 // the one OTP (and EVC OTP) the stand-in sends; shown on screen in test mode
export const GA_STANDIN_SESSION_HOURS = 6;
export const GA_STANDIN_OTP_MINUTES = 10;
export const GA_STANDIN_EWB_FIRST = '990000000001';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const IST = 330 * 60000;
const SYSTEMS = Object.freeze({ gst: 'The GST portal', irp: 'The IRP', ewb: 'The e-way bill system' });
const FORMS = Object.freeze({ GSTR1: { tag: 'R1', label: 'GSTR-1' }, GSTR3B: { tag: '3B', label: 'GSTR-3B' } });
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const sha = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const refuse = (code, message, extra) => new GspError(code, message, extra);
const nowOf = ctx => (ctx?.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date());
const istStamp = at => new Date(at.getTime() + IST).toISOString().replace('T', ' ').slice(0, 19);
const lapseOf = day => new Date(`${day}T23:59:59+05:30`).getTime();
const paiseOf = value => { const n = Number(value); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
const rupeesText = paise => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clone = value => JSON.parse(JSON.stringify(value));
const b64url = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const unsigned = payload => `${b64url({ alg: 'none', typ: 'TEST' })}.${b64url(payload)}.`;
// A key with its values in one canonical order, for a checksum that does not depend on how an object was built.
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

// ── What the portals hold, per GSTIN ────────────────────────────────────────────────────────────────────────────────

const memory = new Map();
let ewbSeq = 0;
export function gaStandinReset() { memory.clear(); ewbSeq = 0; }
function held(gstin) {
  let m = memory.get(gstin);
  if (!m) {
    m = { otps: new Map(), evc: new Map(), returns: new Map(), refs: new Map(), ims: new Map(), imsSaves: 0, irns: new Map(), irnOfDoc: new Map(),
      ewbs: new Map(), ewbOfDoc: new Map() };
    memory.set(gstin, m);
  }
  return m;
}

// ── Who is asking ───────────────────────────────────────────────────────────────────────────────────────────────────

function gstinOf(ctx) {
  const gstin = gaTaxId(ctx?.gstin);
  const problem = gaGstinProblem(gstin);
  if (problem) throw refuse('GSP_BAD_GSTIN', problem);
  return gstin;
}
function usernameOf(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^\S{3,100}$/.test(name)) throw refuse('GSP_BAD_INPUT', 'A username is 3 to 100 characters, with no spaces.');
  return name;
}
const signOf = (system, gstin, username, expires) => sha(`ga-standin|${system}|${gstin}|${username}|${expires}`).slice(0, 24);
function issue(system, gstin, username, now) {
  const expires = now.getTime() + GA_STANDIN_SESSION_HOURS * HOUR;
  return { token: `test:${system}:${gstin}:${expires}:${signOf(system, gstin, username, expires)}`, expires_at: new Date(expires).toISOString() };
}
// The GSTIN of a call that needs a live session of `system`: the one the stand-in gave this GSTIN and username, unexpired.
function session(ctx, system) {
  const gstin = gstinOf(ctx);
  const token = typeof ctx?.login?.token === 'string' ? ctx.login.token : '';
  const username = typeof ctx?.login?.username === 'string' ? ctx.login.username : '';
  if (!token) throw refuse('GSP_NO_SESSION', `${SYSTEMS[system]} has no session for ${gstin}. Connect its login first.`);
  const [tag, sys, g, expires, sig] = token.split(':');
  if (tag !== 'test' || sys !== system || g !== gstin || !/^[0-9]{10,16}$/.test(expires ?? '') || sig !== signOf(system, gstin, username, expires)) {
    throw refuse('GSP_NO_SESSION', `${SYSTEMS[system]} did not give that session for ${gstin}. Connect its login again.`);
  }
  if (nowOf(ctx).getTime() >= Number(expires)) throw refuse('GSP_SESSION_EXPIRED', `${SYSTEMS[system]} session for ${gstin} has expired. Connect its login again.`);
  return gstin;
}
// An OTP asked for under `key`, within its minutes, and the one sent. Used up only when the call it was asked for succeeds.
function otpCheck(asked, now, otp, what) {
  if (asked == null) throw refuse('GSP_NO_OTP', `No ${what} has been asked for. Ask for one first.`);
  if (now.getTime() - asked > GA_STANDIN_OTP_MINUTES * 60000) {
    throw refuse('GSP_OTP_EXPIRED', `That ${what} has expired: it lasts ${GA_STANDIN_OTP_MINUTES} minutes. Ask for a new one.`);
  }
  if (String(otp ?? '') !== GA_STANDIN_OTP) throw refuse('GSP_WRONG_OTP', `That ${what} is not the one sent. Check it and try again.`);
}
const sent = { sent: true, to: "the authorised signatory's registered mobile number and e-mail", valid_minutes: GA_STANDIN_OTP_MINUTES, test_otp: GA_STANDIN_OTP };

async function requestOtp(ctx, { username } = {}) {
  const gstin = gstinOf(ctx);
  const user = usernameOf(username);
  held(gstin).otps.set(user.toLowerCase(), nowOf(ctx).getTime());
  return { ...sent };
}

async function verifyOtp(ctx, { username, otp } = {}) {
  const gstin = gstinOf(ctx);
  const user = usernameOf(username);
  const now = nowOf(ctx);
  const otps = held(gstin).otps;
  const asked = otps.get(user.toLowerCase());
  if (asked != null && now.getTime() - asked > GA_STANDIN_OTP_MINUTES * 60000) otps.delete(user.toLowerCase());
  otpCheck(asked, now, otp, 'OTP');
  otps.delete(user.toLowerCase());
  return issue('gst', gstin, user, now);
}

// The IRP's and the e-way bill system's API user: a username and password the taxpayer made on that portal for the GSP. The stand-in
// cannot know the right password, so it refuses one too short to be any (the portals ask 8 characters at least) as bad credentials.
async function authenticate(ctx, { system, username, password } = {}) {
  const gstin = gstinOf(ctx);
  if (system !== 'irp' && system !== 'ewb') throw refuse('GSP_BAD_INPUT', 'An API user logs in to the IRP or to the e-way bill system.');
  const user = usernameOf(username);
  if (typeof password !== 'string' || password.length < 8) throw refuse('GSP_BAD_CREDENTIALS', `${SYSTEMS[system]} refused that username and password for ${gstin}.`);
  return issue(system, gstin, user, nowOf(ctx));
}

// ── Returns: GSTR-1 and GSTR-3B ─────────────────────────────────────────────────────────────────────────────────────

function formOf(form) {
  const f = String(form ?? '').toUpperCase().replace(/-/g, '');
  if (!has(FORMS, f)) throw refuse('GSP_BAD_INPUT', 'A return is GSTR-1 or GSTR-3B.');
  return f;
}
function periodOf(period) {
  const m = /^([0-9]{4})-(0[1-9]|1[0-2])$/.exec(String(period ?? ''));
  if (!m) throw refuse('GSP_BAD_INPUT', 'A return period is a month, written like 2026-11.');
  return { key: m[0], year: Number(m[1]), month: Number(m[2]), fp: `${m[2]}${m[1]}`, label: `${m[2]}/${m[1]}` };
}
function returnOf(gstin, form, period) {
  const all = held(gstin).returns;
  const key = `${form}|${period}`;
  if (!all.has(key)) all.set(key, { docs: new Map(), whole: {}, payload: null, saves: 0, setOff: false, filed: null });
  return all.get(key);
}
const filedAlready = (form, p, state) => refuse('GSP_ALREADY_FILED',
  `${FORMS[form].label} for ${p.label} is filed already (ARN ${state.filed.arn}). A return is filed once: what it missed goes in a later return.`,
  { details: { ...state.filed } });

// The stand-in's ARN: TEST, the state code, the form (R1, 3B), the period (MMYYYY) and six hex characters of the three.
export function gaStandinArn(gstin, form, period) {
  const f = formOf(form);
  const p = periodOf(period);
  return `TEST${String(gstin).slice(0, 2)}${FORMS[f].tag}${p.fp}${sha(`arn|${gstin}|${f}|${p.key}`).slice(0, 6).toUpperCase()}`;
}
// A save's reference, remembered with what it did, for returnStatus.
function referenceFor(gstin, tag, p, n, what) {
  const ref = ['TEST', tag, p ? p.fp : null, sha(`ref|${gstin}|${tag}|${p ? p.fp : ''}`).slice(0, 8).toUpperCase(), String(n)].filter(Boolean).join('-');
  held(gstin).refs.set(ref, what);
  return ref;
}

// The GSTR-1 tables kept document by document (a save merges them; a document flagged 'D' is deleted), and the ones a save replaces
// whole when it carries them.
const DOC_TABLES = Object.freeze({
  b2b: { group: 'ctin', list: 'inv', no: 'inum' },
  b2cl: { group: 'pos', list: 'inv', no: 'inum' },
  exp: { group: 'exp_typ', list: 'inv', no: 'inum' },
  cdnr: { group: 'ctin', list: 'nt', no: 'nt_num' },
  cdnur: { group: null, list: null, no: 'nt_num' },
});
const WHOLE_TABLES = Object.freeze(['b2cs', 'at', 'txpd', 'hsn', 'doc_issue', 'nil']);

function mergeGstr1(state, payload) {
  const ops = [];
  for (const [table, t] of Object.entries(DOC_TABLES)) {
    const groups = payload[table] == null ? [] : payload[table];
    if (!Array.isArray(groups)) throw refuse('GSP_BAD_INPUT', `GSTR-1 table ${table} is a list.`);
    for (const g of groups) {
      const docs = t.list ? g?.[t.list] : [g];
      if (!Array.isArray(docs)) throw refuse('GSP_BAD_INPUT', `GSTR-1 table ${table} lists its documents under ${t.list}.`);
      const group = t.group ? String(g?.[t.group] ?? '').trim().toUpperCase() : '';
      for (const doc of docs) {
        const no = doc && typeof doc === 'object' ? String(doc[t.no] ?? '').trim().toUpperCase() : '';
        if (!no) throw refuse('GSP_BAD_INPUT', `A document of GSTR-1 table ${table} has no number.`);
        ops.push({ key: `${table}|${group}|${no}`, table, group, doc });
      }
    }
  }
  let saved = 0;
  let deleted = 0;
  let notFound = 0;
  for (const op of ops) {
    if (op.doc.flag === 'D') {
      if (state.docs.delete(op.key)) deleted += 1; else notFound += 1;
      continue;
    }
    const kept = clone(op.doc);
    delete kept.flag;
    state.docs.set(op.key, { table: op.table, group: op.group, doc: kept });
    saved += 1;
  }
  for (const table of WHOLE_TABLES) if (payload[table] !== undefined) state.whole[table] = clone(payload[table]);
  return { saved, deleted, not_found: notFound };
}

const rowsIn = v => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + (Array.isArray(x) ? x.length : 0), 0) : 0);
function summaryOf(state, gstin, p) {
  const sections = {};
  for (const table of Object.keys(DOC_TABLES)) sections[table] = { documents: 0, value_paise: 0, tax_paise: 0 };
  for (const { table, doc } of state.docs.values()) {
    const s = sections[table];
    s.documents += 1;
    s.value_paise += paiseOf(doc.val);
    for (const it of Array.isArray(doc.itms) ? doc.itms : []) {
      const d = it?.itm_det ?? it ?? {};            // 6A (exports) lists its items flat; the other tables under itm_det
      s.tax_paise += paiseOf(d.iamt) + paiseOf(d.camt) + paiseOf(d.samt) + paiseOf(d.csamt);
    }
  }
  for (const table of WHOLE_TABLES) sections[table] = { rows: rowsIn(state.whole[table]) };
  const docs = [...state.docs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { form: 'GSTR1', period: p.key, gstin, sections, checksum: sha(stable({ docs, whole: state.whole })), filed: Boolean(state.filed) };
}

function returnPayload(payload, gstin, p, form, periodKey) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw refuse('GSP_BAD_INPUT', `Send ${FORMS[form].label} as the portal's JSON.`);
  if (payload.gstin != null && gaTaxId(payload.gstin) !== gstin) throw refuse('GSP_BAD_INPUT', `That ${FORMS[form].label} is for ${payload.gstin}, not ${gstin}.`);
  if (payload[periodKey] != null && payload[periodKey] !== p.fp) throw refuse('GSP_BAD_INPUT', `That ${FORMS[form].label} is for the period ${payload[periodKey]}, not ${p.fp}.`);
  return payload;
}

async function gstr1Save(ctx, { period, payload } = {}) {
  const gstin = session(ctx, 'gst');
  const p = periodOf(period);
  returnPayload(payload, gstin, p, 'GSTR1', 'fp');
  const state = returnOf(gstin, 'GSTR1', p.key);
  if (state.filed) throw filedAlready('GSTR1', p, state);
  const counts = mergeGstr1(state, payload);
  state.saves += 1;
  const reference = referenceFor(gstin, 'R1', p, state.saves, { form: 'GSTR1', period: p.key, saved_at: nowOf(ctx).toISOString(), ...counts });
  return { reference, period: p.key, ...counts };
}

async function gstr1Summary(ctx, { period } = {}) {
  const gstin = session(ctx, 'gst');
  const p = periodOf(period);
  return summaryOf(returnOf(gstin, 'GSTR1', p.key), gstin, p);
}

const STATUS_FORMS = Object.freeze({ R1: 'GSTR1', '3B': 'GSTR3B', IMS: 'IMS' });
async function returnStatus(ctx, { reference } = {}) {
  const gstin = session(ctx, 'gst');
  const ref = typeof reference === 'string' ? reference.trim() : '';
  const known = held(gstin).refs.get(ref);
  if (known) return { reference: ref, status: 'P', status_text: 'Processed', ...known };
  const m = /^TEST-(R1|3B|IMS)-(?:([0-9]{2})([0-9]{4})-)?[0-9A-F]{8}-[0-9]+$/.exec(ref);
  if (!m) throw refuse('GSP_NOT_FOUND', `The GST portal has no request ${ref || '(none given)'} for ${gstin}.`);
  return {
    reference: ref, status: 'P', status_text: 'Processed', form: STATUS_FORMS[m[1]], period: m[2] ? `${m[3]}-${m[2]}` : null,
    note: 'The stand-in has restarted since this was saved: what the save held is gone.',
  };
}

async function requestEvcOtp(ctx, { form, period, pan } = {}) {
  const gstin = session(ctx, 'gst');
  const f = formOf(form);
  const p = periodOf(period);
  const problem = gaPanProblem(pan);
  if (problem) throw refuse('GSP_BAD_INPUT', problem);
  held(gstin).evc.set(`${f}|${p.key}`, nowOf(ctx).getTime());
  return { ...sent, form: f, period: p.key };
}

const HEADS = ['iamt', 'camt', 'samt', 'csamt'];
// What a saved GSTR-3B leaves to pay: the outward tax (3.1 a and b) less the net ITC (4C), never below nothing, and the reverse-charge
// tax (3.1 d), which only cash pays. A simplification of the portal's set-off order, enough to say whether a set-off is pending.
function liabilityOf(state) {
  if (!state.payload) return { saved: false, payable_paise: 0, set_off: false, pending: false };
  const sup = state.payload.sup_details ?? {};
  const sum = o => HEADS.reduce((n, h) => n + paiseOf(o?.[h]), 0);
  const payable = Math.max(0, sum(sup.osup_det) + sum(sup.osup_zero) - sum(state.payload.itc_elg?.itc_net)) + sum(sup.isup_rev);
  return { saved: true, payable_paise: payable, set_off: state.setOff, pending: payable > 0 && !state.setOff };
}

async function gstr3bSave(ctx, { period, payload } = {}) {
  const gstin = session(ctx, 'gst');
  const p = periodOf(period);
  returnPayload(payload, gstin, p, 'GSTR3B', 'ret_period');
  const state = returnOf(gstin, 'GSTR3B', p.key);
  if (state.filed) throw filedAlready('GSTR3B', p, state);
  state.payload = clone(payload);
  state.setOff = false;                      // a new save is set off afresh
  state.saves += 1;
  return { reference: referenceFor(gstin, '3B', p, state.saves, { form: 'GSTR3B', period: p.key, saved_at: nowOf(ctx).toISOString() }), period: p.key };
}

async function liabilityStatus(ctx, { period } = {}) {
  const gstin = session(ctx, 'gst');
  const p = periodOf(period);
  return { period: p.key, ...liabilityOf(returnOf(gstin, 'GSTR3B', p.key)) };
}

// What the portal's own set-off would do: the saved GSTR-3B's liability is paid and set off. On the real portal the person does that there;
// in test mode a screen asks for it (ga-gst-returns.js gaGstr3bTestSetOff, test mode only, audited — no call of the interface, nothing in
// the request log), and the tests do. False when nothing is saved for the period.
export function gaStandinSetOff(gstin, period) {
  const p = periodOf(period);
  const state = memory.get(gaTaxId(gstin))?.returns.get(`GSTR3B|${p.key}`);
  if (!state?.payload) return false;
  state.setOff = true;
  return true;
}

async function fileReturn(ctx, { form, period, summary = null, evc_otp } = {}) {
  const gstin = session(ctx, 'gst');
  const f = formOf(form);
  const p = periodOf(period);
  const state = returnOf(gstin, f, p.key);
  if (state.filed) throw filedAlready(f, p, state);
  const now = nowOf(ctx);
  const evc = held(gstin).evc;
  otpCheck(evc.get(`${f}|${p.key}`), now, evc_otp, 'EVC OTP');
  if (f === 'GSTR3B') {
    if (!state.payload) throw refuse('GSP_NOTHING_SAVED', `GSTR-3B for ${p.label} has not been saved on the portal. Send it first.`);
    const owed = liabilityOf(state);
    if (owed.pending) {
      throw refuse('GSP_SETOFF_PENDING', `GSTR-3B for ${p.label} shows ${rupeesText(owed.payable_paise)} of tax payable that is not set off yet. Pay it and set off the liability on the GST portal, then file.`,
        { details: owed });
    }
  }
  if (f === 'GSTR1' && summary && typeof summary.checksum === 'string' && summary.checksum !== summaryOf(state, gstin, p).checksum) {
    throw refuse('GSP_SUMMARY_CHANGED', `What is saved for GSTR-1 of ${p.label} has changed since that summary was taken. Take the summary again, then file.`);
  }
  evc.delete(`${f}|${p.key}`);
  state.filed = { form: f, period: p.key, arn: gaStandinArn(gstin, f, p.key), filed_at: now.toISOString() };
  return { ...state.filed };
}

// ── GSTR-2B and IMS, from the book's own purchases ──────────────────────────────────────────────────────────────────

const DOC_TYPES = ['invoice', 'credit_note', 'debit_note'];
const intOf = v => (Number.isSafeInteger(v) ? v : 0);
// The purchases a caller passed, as the documents their suppliers would have reported: those with a supplier GSTIN, in one order.
function docsOf(purchases) {
  return (Array.isArray(purchases) ? purchases : [])
    .filter(d => d && typeof d === 'object' && gaGstinProblem(d.supplier_gstin) === null && DOC_TYPES.includes(d.doc_type) && String(d.doc_no ?? '').trim())
    .map(d => ({
      supplier_gstin: gaTaxId(d.supplier_gstin), supplier_name: typeof d.supplier_name === 'string' ? d.supplier_name : null, doc_type: d.doc_type,
      doc_no: String(d.doc_no).trim(), doc_date: gaIsDay(d.doc_date) ? d.doc_date : null,
      place_of_supply: typeof d.place_of_supply === 'string' && /^[0-9]{2}$/.test(d.place_of_supply) ? d.place_of_supply : null,
      reverse_charge: d.reverse_charge === true, doc_value_paise: intOf(d.doc_value_paise), taxable_value_paise: intOf(d.taxable_value_paise),
      igst_paise: intOf(d.igst_paise), cgst_paise: intOf(d.cgst_paise), sgst_paise: intOf(d.sgst_paise), cess_paise: intOf(d.cess_paise),
    }))
    .sort((a, b) => { const x = `${a.supplier_gstin}|${a.doc_type}|${gaDocKey(a.doc_no)}`; const y = `${b.supplier_gstin}|${b.doc_type}|${gaDocKey(b.doc_no)}`; return x < y ? -1 : x > y ? 1 : 0; });
}
const amounts = d => ({
  val: gaRupees(d.doc_value_paise), pos: d.place_of_supply ?? '', rev: d.reverse_charge ? 'Y' : 'N', itcavl: 'Y', rsn: '',
  txval: gaRupees(d.taxable_value_paise), igst: gaRupees(d.igst_paise), cgst: gaRupees(d.cgst_paise), sgst: gaRupees(d.sgst_paise), cess: gaRupees(d.cess_paise),
});
function bySupplier(list, p, row) {
  const out = new Map();
  for (const d of list) {
    if (!out.has(d.supplier_gstin)) out.set(d.supplier_gstin, { ctin: d.supplier_gstin, trdnm: d.supplier_name ?? '', supprd: p.fp, docs: [] });
    out.get(d.supplier_gstin).docs.push(row(d));
  }
  return [...out.values()];
}

async function gstr2bGet(ctx, { period, purchases = [] } = {}) {
  const gstin = session(ctx, 'gst');
  const p = periodOf(period);
  const docs = docsOf(purchases);
  const reported = docs.map(d => ({ ...d }));
  const differences = [];
  if (reported.length >= 2) {
    const gone = reported.pop();
    differences.push({ kind: 'not_reported', supplier_gstin: gone.supplier_gstin, doc_no: gone.doc_no,
      why: 'Its supplier has not reported it yet (a deliberate difference of the stand-in).' });
  }
  if (reported.length >= 1) {
    const d = reported[0];
    d.taxable_value_paise += 10000;
    d.doc_value_paise += 10000;
    differences.push({ kind: 'amount_differs', supplier_gstin: d.supplier_gstin, doc_no: d.doc_no,
      why: 'Its supplier reported ₹100.00 more taxable value than the books hold (a deliberate difference of the stand-in).' });
  }
  if (docs.length === 0) {
    const first14 = `${gstin.slice(0, 2)}ZZZFT9999Z1Z`;
    const stranger = { supplier_gstin: `${first14}${gaGstinCheckChar(first14)}`, supplier_name: 'A supplier the books do not have (stand-in)', doc_type: 'invoice',
      doc_no: 'TEST/1', doc_date: `${p.key}-01`, place_of_supply: gstin.slice(0, 2), reverse_charge: false, doc_value_paise: 118000, taxable_value_paise: 100000,
      igst_paise: 0, cgst_paise: 9000, sgst_paise: 9000, cess_paise: 0 };
    reported.push(stranger);
    differences.push({ kind: 'not_in_books', supplier_gstin: stranger.supplier_gstin, doc_no: stranger.doc_no,
      why: 'A supplier reported it and the books have no such purchase (a deliberate difference of the stand-in).' });
  }
  const next = p.month === 12 ? `${p.year + 1}-01-14` : `${p.year}-${String(p.month + 1).padStart(2, '0')}-14`;
  const b2b = bySupplier(reported.filter(d => d.doc_type === 'invoice'), p, d => ({ inum: d.doc_no, typ: 'R', dt: gaDmy(d.doc_date ?? ''), ...amounts(d) }))
    .map(({ docs: inv, ...s }) => ({ ...s, inv }));
  const cdnr = bySupplier(reported.filter(d => d.doc_type !== 'invoice'), p, d => ({
    ntnum: d.doc_no, typ: d.doc_type === 'debit_note' ? 'D' : 'C', suptyp: 'R', dt: gaDmy(d.doc_date ?? ''), ...amounts(d),
  })).map(({ docs: nt, ...s }) => ({ ...s, nt }));
  return { data: { gstin, rtnprd: p.fp, gendt: gaDmy(next), version: 'TEST', docdata: { b2b, cdnr } }, test: true, differences };
}

const imsKey = d => `${d.supplier_gstin}|${d.doc_type}|${gaDocKey(d.doc_no)}`;
async function imsGet(ctx, { purchases = [], filters = {} } = {}) {
  const gstin = session(ctx, 'gst');
  const from = filters?.from ?? null;
  const to = filters?.to ?? null;
  for (const [day, what] of [[from, 'from'], [to, 'to']]) if (day != null && !gaIsDay(day)) throw refuse('GSP_BAD_INPUT', `The ${what} day is written YYYY-MM-DD.`);
  const saved = held(gstin).ims;
  const documents = docsOf(purchases)
    .filter(d => (!from || (d.doc_date && d.doc_date >= from)) && (!to || (d.doc_date && d.doc_date <= to)))
    .map(d => { const s = saved.get(imsKey(d)); return { ...d, action: s?.action ?? 'no_action', action_saved_at: s?.at ?? null }; });
  return { documents, test: true };
}

async function imsSave(ctx, { actions } = {}) {
  const gstin = session(ctx, 'gst');
  if (!Array.isArray(actions) || actions.length === 0 || actions.length > 1000) throw refuse('GSP_BAD_INPUT', 'Send the IMS actions to save: one to a thousand of them.');
  const clean = actions.map(a => {
    const supplier = gaTaxId(a?.supplier_gstin);
    if (gaGstinProblem(supplier)) throw refuse('GSP_BAD_INPUT', gaGstinProblem(supplier));
    if (!DOC_TYPES.includes(a.doc_type)) throw refuse('GSP_BAD_INPUT', 'An IMS document is an invoice, a credit note or a debit note.');
    const docNo = String(a.doc_no ?? '').trim();
    if (!docNo) throw refuse('GSP_BAD_INPUT', 'An IMS action names its document number.');
    if (!['accept', 'reject', 'pending'].includes(a.action)) throw refuse('GSP_BAD_INPUT', 'An IMS action is accept, reject or pending.');
    return { supplier_gstin: supplier, doc_type: a.doc_type, doc_no: docNo, action: a.action };
  });
  const st = held(gstin);
  const at = nowOf(ctx).toISOString();
  for (const a of clean) st.ims.set(imsKey(a), { action: a.action, at });
  st.imsSaves += 1;
  return { reference: referenceFor(gstin, 'IMS', null, st.imsSaves, { form: 'IMS', saved_at: at, saved: clean.length }), saved: clean.length };
}

// ── The IRP ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const IRN_TYPES = ['INV', 'CRN', 'DBN'];
const IRN_CANCEL = Object.freeze({ 1: 'Duplicate', 2: 'Data entry mistake', 3: 'Order cancelled', 4: 'Others' });
// The IRP's IRN: SHA-256 over the supplier's GSTIN, the financial year (2026-27), the document type (INV, CRN, DBN) and its number.
export const gaIrpIrn = (gstin, fy, docType, docNo) => sha(`${gstin}${fy}${docType}${String(docNo).toUpperCase()}`);
// The stand-in's: the same, with a TEST marker mixed in, so it is never the real IRN of the same invoice.
export const gaStandinIrn = (gstin, fy, docType, docNo) => sha(`TEST|${gstin}${fy}${docType}${String(docNo).toUpperCase()}`);
function irnOf(value) {
  const irn = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(irn)) throw refuse('GSP_BAD_INPUT', 'An IRN is 64 hexadecimal characters.');
  return irn;
}
function remarkOf(value) {
  const text = value == null ? '' : String(value).trim();
  if (text.length > 100) throw refuse('GSP_BAD_INPUT', 'A remark is 100 characters at most.');
  return text;
}
// A record the caller holds of something the stand-in has forgotten since a restart: what it was given, at the moment it says.
const recalled = (at, base, field) => (typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? { ...base, [field]: new Date(at).toISOString(), recalled: true } : null);
const publicIrn = r => ({
  irn: r.irn, ack_no: r.ack_no ?? null, ack_date: r.ack_date ?? null, ack_at: r.ack_at ?? null, status: r.status,
  signed_invoice: r.signed_invoice ?? null, signed_qr: r.signed_qr ?? null, cancelled_at: r.cancelled_at ?? null, test: true,
});

async function irnGenerate(ctx, { einvoice } = {}) {
  const gstin = session(ctx, 'irp');
  if (!einvoice || typeof einvoice !== 'object' || Array.isArray(einvoice)) throw refuse('GSP_BAD_INPUT', "Send the e-invoice as the IRP's JSON.");
  const seller = gaTaxId(einvoice.SellerDtls?.Gstin);
  if (seller !== gstin) throw refuse('GSP_BAD_INPUT', `The invoice's seller is ${seller || 'no GSTIN'}, not ${gstin}: an IRN is asked for by the seller's own login.`);
  const typ = String(einvoice.DocDtls?.Typ ?? '').toUpperCase();
  if (!IRN_TYPES.includes(typ)) throw refuse('GSP_BAD_INPUT', 'The document is an invoice (INV), a credit note (CRN) or a debit note (DBN).');
  const no = String(einvoice.DocDtls?.No ?? '').trim().toUpperCase();
  if (!/^[A-Z1-9][A-Z0-9/-]{0,15}$/.test(no)) throw refuse('GSP_BAD_INPUT', 'The document number is 1 to 16 letters, digits, / and -, and does not start with 0, / or -.');
  const day = gaReadDay(einvoice.DocDtls?.Dt);
  const now = nowOf(ctx);
  if (!day) throw refuse('GSP_BAD_INPUT', 'The document date is written DD/MM/YYYY.');
  if (day > plantDateStr(now)) throw refuse('GSP_BAD_INPUT', 'The document is dated after today.');
  const fy = gaFyOfDay(day).label;
  const st = held(gstin);
  const docKey = `${fy}|${typ}|${no}`;
  const before = st.irnOfDoc.has(docKey) ? st.irns.get(st.irnOfDoc.get(docKey)) : null;
  if (before?.status === 'ACT') {
    throw refuse('GSP_DUPLICATE_IRN', `An IRN was generated for ${typ} ${no} of ${fy} already: ${before.irn}.`, { portal_code: '2150', details: publicIrn(before) });
  }
  if (before?.status === 'CNL') {
    throw refuse('GSP_IRN_CANCELLED', `The IRN of ${typ} ${no} of ${fy} was cancelled: the IRP gives no new IRN for the same document number.`, { details: publicIrn(before) });
  }
  const irn = gaStandinIrn(gstin, fy, typ, no);
  const ackNo = `9${(BigInt(`0x${sha(`ack|${irn}`).slice(0, 15)}`) % 10n ** 14n).toString().padStart(14, '0')}`;
  const stamp = istStamp(now);
  const marker = 'TEST — the local stand-in made this: it is no e-invoice';
  const signedQr = unsigned({
    SellerGstin: gstin, BuyerGstin: einvoice.BuyerDtls?.Gstin ?? '', DocNo: no, DocTyp: typ, DocDt: einvoice.DocDtls.Dt,
    TotInvVal: einvoice.ValDtls?.TotInvVal ?? 0, ItemCnt: Array.isArray(einvoice.ItemList) ? einvoice.ItemList.length : 0,
    MainHsnCode: (Array.isArray(einvoice.ItemList) && einvoice.ItemList[0]?.HsnCd) || '', Irn: irn, IrnDt: stamp, Test: marker,
  });
  const signedInvoice = unsigned({ data: JSON.stringify({ ...einvoice, Irn: irn, AckNo: ackNo, AckDt: stamp }), Test: marker });
  const record = { irn, doc: docKey, ack_no: ackNo, ack_date: plantDateStr(now), ack_at: now.toISOString(), signed_invoice: signedInvoice, signed_qr: signedQr, status: 'ACT' };
  st.irns.set(irn, record);
  st.irnOfDoc.set(docKey, irn);
  return publicIrn(record);
}

async function irnCancel(ctx, { irn, reason_code, remark = '', ack_at = null } = {}) {
  const gstin = session(ctx, 'irp');
  const id = irnOf(irn);
  const code = String(reason_code ?? '');
  if (!has(IRN_CANCEL, code)) throw refuse('GSP_BAD_INPUT', 'The reason to cancel an IRN is 1 (duplicate), 2 (data entry mistake), 3 (order cancelled) or 4 (others).');
  const note = remarkOf(remark);
  const st = held(gstin);
  const rec = st.irns.get(id) ?? recalled(ack_at, { irn: id, status: 'ACT' }, 'ack_at');
  if (!rec) throw refuse('GSP_IRN_NOT_FOUND', `The IRP has no IRN ${id.slice(0, 12)}… for ${gstin}.`);
  if (rec.status === 'CNL') throw refuse('GSP_IRN_CANCELLED', 'That IRN is cancelled already. An IRN is cancelled once.', { details: publicIrn(rec) });
  const now = nowOf(ctx);
  if (now.getTime() - Date.parse(rec.ack_at) > DAY) {
    throw refuse('GSP_CANCEL_WINDOW', `An IRN is cancelled only within 24 hours of its acknowledgement (${istStamp(new Date(rec.ack_at))} IST). Issue a credit note instead.`);
  }
  const done = { ...rec, status: 'CNL', cancelled_at: now.toISOString(), cancel_reason: `${code} ${IRN_CANCEL[code]}${note ? `: ${note}` : ''}` };
  st.irns.set(id, done);
  return { irn: id, status: 'CNL', cancelled_at: done.cancelled_at, cancel_date: plantDateStr(now), test: true };
}

async function irnGet(ctx, { irn } = {}) {
  const gstin = session(ctx, 'irp');
  const id = irnOf(irn);
  const rec = held(gstin).irns.get(id);
  if (!rec) throw refuse('GSP_IRN_NOT_FOUND', `The IRP has no IRN ${id.slice(0, 12)}… for ${gstin}.`);
  return publicIrn(rec);
}

// ── The e-way bill system ───────────────────────────────────────────────────────────────────────────────────────────

const EWB_DOC_TYPES = ['INV', 'BIL', 'BOE', 'CHL', 'CNT', 'OTH'];
const EWB_CANCEL = Object.freeze({ 1: 'Duplicate', 2: 'Order cancelled', 3: 'Data entry mistake', 4: 'Others' });
const EWB_EXTEND = Object.freeze({ 1: 'Natural calamity', 2: 'Law and order', 4: 'Transshipment', 5: 'Accident', 99: 'Others' });
const EWB_VEHICLE = Object.freeze({ 1: 'Break down', 2: 'Transshipment', 3: 'Others', 4: 'First time' });
const VEHICLE = /^[A-Z0-9]{4,15}$/;

// The e-way bill rule: valid one day for up to 200 km, and one more day for every 200 km or part of it after; each day runs to the
// midnight after it, so a bill made on the 21st for 150 km is valid to the end of the 22nd.
export const gaEwbValidDays = km => Math.max(1, Math.ceil(km / 200));
export const gaEwbValidUpto = (day, km) => gaAddDays(day, gaEwbValidDays(km));
function kmOf(value, what) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > 4000) throw refuse('GSP_BAD_INPUT', `${what} is a whole number of kilometres, 1 to 4,000.`);
  return n;
}
function ewbNoOf(value) {
  const no = String(value ?? '').trim();
  if (!/^[0-9]{12}$/.test(no)) throw refuse('GSP_BAD_INPUT', 'An e-way bill number is twelve digits.');
  return no;
}
const publicEwb = r => ({
  ewb_no: r.ewb_no, ewb_date: r.ewb_date ?? null, ewb_at: r.ewb_at ?? null, valid_upto: r.valid_upto ?? null, valid_days: r.valid_days ?? null,
  distance_km: r.distance_km ?? null, status: r.status, vehicle_no: r.vehicle_no ?? null, transporter_id: r.transporter_id ?? null,
  trans_mode: r.trans_mode ?? null, extensions: r.extensions ?? 0, cancelled_at: r.cancelled_at ?? null, test: true,
});
const ewbNotFound = (no, gstin) => refuse('GSP_EWB_NOT_FOUND', `The e-way bill system has no e-way bill ${no} for ${gstin}.`);
const ewbCancelled = rec => refuse('GSP_EWB_CANCELLED', `E-way bill ${rec.ewb_no} is cancelled. A cancelled e-way bill is neither changed nor cancelled again.`, { details: publicEwb(rec) });

async function ewbGenerate(ctx, { ewb, last_no = null } = {}) {
  const gstin = session(ctx, 'ewb');
  if (!ewb || typeof ewb !== 'object' || Array.isArray(ewb)) throw refuse('GSP_BAD_INPUT', "Send the e-way bill as the system's JSON.");
  const from = gaTaxId(ewb.fromGstin);
  if (from !== gstin) throw refuse('GSP_BAD_INPUT', `The goods go from ${from || 'no GSTIN'}, not ${gstin}: an e-way bill is made by the supplier's own login.`);
  const docType = String(ewb.docType ?? '').toUpperCase();
  if (!EWB_DOC_TYPES.includes(docType)) {
    throw refuse('GSP_BAD_INPUT', 'The document is an invoice (INV), a bill (BIL), a bill of entry (BOE), a challan (CHL), a credit note (CNT) or another (OTH).');
  }
  const docNo = String(ewb.docNo ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9/-]{1,16}$/.test(docNo)) throw refuse('GSP_BAD_INPUT', 'The document number is 1 to 16 letters, digits, / and -.');
  const day = gaReadDay(ewb.docDate);
  const now = nowOf(ctx);
  const today = plantDateStr(now);
  if (!day) throw refuse('GSP_BAD_INPUT', 'The document date is written DD/MM/YYYY.');
  if (day > today) throw refuse('GSP_BAD_INPUT', 'The document is dated after today.');
  const km = kmOf(ewb.transDistance, 'The distance');
  const mode = String(ewb.transMode ?? '');
  if (mode && !['1', '2', '3', '4'].includes(mode)) throw refuse('GSP_BAD_INPUT', 'The mode of transport is 1 (road), 2 (rail), 3 (air) or 4 (ship).');
  const vehicle = String(ewb.vehicleNo ?? '').trim().toUpperCase();
  const transporter = String(ewb.transporterId ?? '').trim().toUpperCase();
  if (vehicle && !VEHICLE.test(vehicle)) throw refuse('GSP_BAD_INPUT', 'A vehicle number is 4 to 15 letters and digits, with no spaces.');
  if (mode === '1' && !vehicle && !transporter) throw refuse('GSP_BAD_INPUT', 'A movement by road needs the vehicle number, or the transporter who will enter it.');
  const st = held(gstin);
  const docKey = `${docType}|${docNo}|${gaFyOfDay(day).label}`;
  const before = st.ewbOfDoc.has(docKey) ? st.ewbs.get(st.ewbOfDoc.get(docKey)) : null;
  if (before && before.status !== 'CNL') {
    throw refuse('GSP_DUPLICATE_EWB', `An e-way bill was generated for ${docType} ${docNo} already: ${before.ewb_no}.`, { details: publicEwb(before) });
  }
  const floor = /^[0-9]{12}$/.test(String(last_no ?? '')) ? Number(last_no) : 0;
  ewbSeq = Math.max(ewbSeq + 1, Number(GA_STANDIN_EWB_FIRST), floor + 1);
  const record = {
    ewb_no: String(ewbSeq), ewb_date: today, ewb_at: now.toISOString(), valid_upto: gaEwbValidUpto(today, km), valid_days: gaEwbValidDays(km),
    distance_km: km, doc: docKey, status: 'ACT', vehicle_no: vehicle || null, transporter_id: transporter || null, trans_mode: mode || null, extensions: 0,
  };
  st.ewbs.set(record.ewb_no, record);
  st.ewbOfDoc.set(docKey, record.ewb_no);
  return publicEwb(record);
}

async function ewbExtend(ctx, { ewb_no, remaining_km, reason_code, remark = '', from_place = '', valid_upto = null } = {}) {
  const gstin = session(ctx, 'ewb');
  const no = ewbNoOf(ewb_no);
  const code = String(reason_code ?? '');
  if (!has(EWB_EXTEND, code)) throw refuse('GSP_BAD_INPUT', 'The reason to extend is 1 (natural calamity), 2 (law and order), 4 (transshipment), 5 (accident) or 99 (others).');
  const km = kmOf(remaining_km, 'The distance left');
  remarkOf(remark);
  if (typeof from_place !== 'string' || from_place.length > 100) throw refuse('GSP_BAD_INPUT', 'Where the goods are now is 100 characters at most.');
  const st = held(gstin);
  const rec = st.ewbs.get(no) ?? (gaIsDay(valid_upto) ? { ewb_no: no, valid_upto, status: 'ACT', extensions: 0, recalled: true } : null);
  if (!rec) throw ewbNotFound(no, gstin);
  if (rec.status === 'CNL') throw ewbCancelled(rec);
  const now = nowOf(ctx);
  const lapse = lapseOf(rec.valid_upto);
  if (now.getTime() < lapse - 8 * HOUR || now.getTime() > lapse + 8 * HOUR) {
    throw refuse('GSP_EXTEND_WINDOW', `An e-way bill is extended only from 8 hours before it lapses to 8 hours after. This one lapses at the end of ${rec.valid_upto} (IST).`);
  }
  const today = plantDateStr(now);
  const done = { ...rec, valid_upto: gaEwbValidUpto(today, km), valid_days: gaEwbValidDays(km), extensions: (rec.extensions ?? 0) + 1, extended_at: now.toISOString() };
  st.ewbs.set(no, done);
  return { ewb_no: no, valid_upto: done.valid_upto, valid_days: done.valid_days, extensions: done.extensions, extended_at: done.extended_at, test: true };
}

async function ewbCancel(ctx, { ewb_no, reason_code, remark = '', ewb_at = null } = {}) {
  const gstin = session(ctx, 'ewb');
  const no = ewbNoOf(ewb_no);
  const code = String(reason_code ?? '');
  if (!has(EWB_CANCEL, code)) throw refuse('GSP_BAD_INPUT', 'The reason to cancel an e-way bill is 1 (duplicate), 2 (order cancelled), 3 (data entry mistake) or 4 (others).');
  const note = remarkOf(remark);
  const st = held(gstin);
  const rec = st.ewbs.get(no) ?? recalled(ewb_at, { ewb_no: no, status: 'ACT' }, 'ewb_at');
  if (!rec) throw ewbNotFound(no, gstin);
  if (rec.status === 'CNL') throw ewbCancelled(rec);
  const now = nowOf(ctx);
  if (now.getTime() - Date.parse(rec.ewb_at) > DAY) {
    throw refuse('GSP_CANCEL_WINDOW', `An e-way bill is cancelled only within 24 hours of being made (${istStamp(new Date(rec.ewb_at))} IST).`);
  }
  const done = { ...rec, status: 'CNL', cancelled_at: now.toISOString(), cancel_reason: `${code} ${EWB_CANCEL[code]}${note ? `: ${note}` : ''}` };
  st.ewbs.set(no, done);
  return { ewb_no: no, status: 'CNL', cancelled_at: done.cancelled_at, test: true };
}

async function ewbUpdateVehicle(ctx, { ewb_no, vehicle_no, from_place = '', reason_code, remark = '', valid_upto = null } = {}) {
  const gstin = session(ctx, 'ewb');
  const no = ewbNoOf(ewb_no);
  const vehicle = String(vehicle_no ?? '').trim().toUpperCase();
  if (!VEHICLE.test(vehicle)) throw refuse('GSP_BAD_INPUT', 'A vehicle number is 4 to 15 letters and digits, with no spaces.');
  const code = String(reason_code ?? '');
  if (!has(EWB_VEHICLE, code)) throw refuse('GSP_BAD_INPUT', 'The reason for the vehicle is 1 (break down), 2 (transshipment), 3 (others) or 4 (first time).');
  remarkOf(remark);
  if (typeof from_place !== 'string' || from_place.length > 100) throw refuse('GSP_BAD_INPUT', 'Where the goods are now is 100 characters at most.');
  const st = held(gstin);
  const rec = st.ewbs.get(no) ?? (gaIsDay(valid_upto) ? { ewb_no: no, valid_upto, status: 'ACT', extensions: 0, recalled: true } : null);
  if (!rec) throw ewbNotFound(no, gstin);
  if (rec.status === 'CNL') throw ewbCancelled(rec);
  const now = nowOf(ctx);
  if (rec.valid_upto && now.getTime() > lapseOf(rec.valid_upto)) {
    throw refuse('GSP_EWB_EXPIRED', `E-way bill ${no} lapsed at the end of ${rec.valid_upto} (IST). Extend it first.`);
  }
  const done = { ...rec, vehicle_no: vehicle, vehicle_updated_at: now.toISOString() };
  st.ewbs.set(no, done);
  return { ewb_no: no, vehicle_no: vehicle, updated_at: done.vehicle_updated_at, valid_upto: done.valid_upto ?? null, test: true };
}

// ── The provider ────────────────────────────────────────────────────────────────────────────────────────────────────

export const standin = Object.freeze({
  name: 'standin', label: 'Local stand-in (test mode)',
  requestOtp, verifyOtp, authenticate,
  gstr1Save, gstr1Summary, returnStatus, requestEvcOtp, fileReturn, gstr3bSave, liabilityStatus,
  gstr2bGet, imsGet, imsSave,
  irnGenerate, irnCancel, irnGet,
  ewbGenerate, ewbExtend, ewbCancel, ewbUpdateVehicle,
});
