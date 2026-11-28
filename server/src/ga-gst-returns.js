// General Accounting — the GST returns through the GST portal link (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 2): GSTR-1 and GSTR-3B sent to the portal, their processing status, the EVC OTP and the filing; GSTR-2B pulled into the 2B
// import; IMS pulled, and the actions recorded here pushed. ga-gst-link.js is the link core, and every call here goes through its
// gaLinkCall — gaReturnCall below is the one way to it — so the provider is called with no transaction open, and then one transaction
// records the request, what the flow keeps of the answer (its keep step, handed that transaction's qc and oc and nothing else) and the
// audit row.
//
//   What was sent  a period's last send is the latest ACCEPTED gstr1Save (gstr3bSave) request for the period in the book's mode: what each
//                  mode sent is kept apart, so test's history is never live's. A GSTR-1 send keeps with its request the documents and tables
//                  it sent (`payload`), the whole return as the books then held it (`state`), its counts, and the moment the books were read
//                  for it (`books_at`, GSTR-1A's cut after a filing the GSP confirmed). The first send of a period carries all of it; a
//                  re-send carries what changed since (gaGstr1Delta): the documents added or changed, every document sent before and no
//                  longer in the books flagged 'D' (the portal deletes it), and the tables reported whole that moved. Nothing changed:
//                  nothing is sent. GSTR-3B goes whole, and only when it changed (a save on the portal undoes its set-off). Send again
//                  (`force: true`) sends the whole return whatever changed — GSTR-1 as a first send would, with a D only for what the books
//                  no longer hold — for when the portal no longer holds what was sent (the stand-in restarted, a hand edit there).
//   Test set-off   in test mode only, the stand-in's set-off of GSTR-3B (gaGstr3bTestSetOff, in the route's transaction, audited: no
//                  provider call, nothing in the request log), so a test 3B with tax payable can be filed.
//   Filing         the EVC OTP goes to the authorised signatory, by the PAN given with the request (General Accounting keeps none); the
//                  return is then filed with it — only one sent in this mode (GA_GST_NOT_SENT), and, should the books have changed since the
//                  send, only when the person says to file what was sent (GA_GST_CHANGED otherwise: warn, don't refuse). GSTR-1 is filed
//                  against the portal's own summary of what it holds; GSTR-3B only once the portal shows its liability set off
//                  (GA_GST_SETOFF_PENDING: the set-off and the payment stay on the portal in this build). In live the period's compliance
//                  item becomes filed_confirmed by the GSP with the ARN (ga_compliance_filed_guard asks for the configured connector live
//                  makes); in test and sandbox nothing is touched, and the answer says "Test filing — nothing filed".
//   GSTR-2B        a pull is brought in through gaImport2b: live as origin 'portal', superseding as a file does; test and sandbox as
//                  'portal_test' (file name "GST portal (test)"), which never supersedes, never feeds the match, and is listed apart.
//   IMS            a pull is shown, with what General Accounting recorded of each document, and nothing is stored but the request; a push
//                  sends the recorded actions not yet sent, and only a live one marks them sent (pushed_at, pushed_request_id).
//   Test apart     the books' inward documents reach a provider only in test mode — the stand-in builds its 2B and IMS from them —
//                  decided inside the run; the request keeps only the period or the days asked.
//   Keys           a send, a filing and a push carry an idempotency key (refused without one), and the same key answers what the first
//                  did. Should a keep step fail after the system said yes (GA_NOT_KEPT), the same key keeps it from what the system
//                  answered then, once (gaLinkCall's rekeep); the system is not asked again.
//
// A GET reads the request log, the compliance item and the books, and never calls a provider: the status and the liability are refreshed
// by a POST. Nothing here opens a transaction of its own (the test set-off takes its route's). gaReturnCall, the key and the mode helpers
// are exported for ga-gst-docs.js (IRNs and e-way bills), which calls the link the same way.
import { q } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError, gaMapDbError } from './ga-errors.js';
import { gaActorOf, gaBad, gaBodyOf, gaTaxProfileView } from './ga-compliance.js';
import { gaGstPeriod, gaGstr1Data, gaGstr3bData, gaImport2b, gaInwardBooks, gaRange } from './ga-compliance-gst.js';
import { GA_LINK_MODE_INFO, gaIdempotencyKey, gaLinkCall, gaLinkModeOf } from './ga-gst-link.js';
import { GA_STANDIN_OTP, gaStandinSetOff } from './ga-gsp/standin.js';
import { gaPanProblem, gaTaxId } from './ga-tax-in.js';
import { plantDateStr } from './plant-calendar.js';
import {
  gaAddDays, gaCalendarItems, gaDocKey, gaFiledText, gaGstr1Json, gaGstr3bJson, gaPeriodOf, gaRead2b,
} from '../../client/src/lib/general-accounting/compliance.js';

export const GA_RETURN_FORMS = Object.freeze({
  GSTR1: Object.freeze({ form: 'GSTR1', label: 'GSTR-1', kind: 'GSTR-1', save: 'gstr1Save' }),
  GSTR3B: Object.freeze({ form: 'GSTR3B', label: 'GSTR-3B', kind: 'GSTR-3B', save: 'gstr3bSave' }),
});
export const GA_TEST_FILING = 'Test filing — nothing filed';
const IMS_PUSH_MAX = 1000;
const rupees = paise => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── What a re-send carries (pure) ───────────────────────────────────────────────────────────────────────────────────

// The GSTR-1 tables kept document by document, as the portal (and the stand-in, ga-gsp/standin.js) keeps them: a document is known by its
// table, its group (the buyer's GSTIN, the place of supply, the export type) and its number. The other tables are reported whole.
const DOC_TABLES = Object.freeze({
  b2b: { group: 'ctin', list: 'inv', no: 'inum' },
  b2cl: { group: 'pos', list: 'inv', no: 'inum' },
  exp: { group: 'exp_typ', list: 'inv', no: 'inum' },
  cdnr: { group: 'ctin', list: 'nt', no: 'nt_num' },
  cdnur: { group: null, list: null, no: 'nt_num' },
});
const WHOLE_TABLES = Object.freeze(['b2cs', 'at', 'txpd', 'hsn', 'doc_issue', 'nil']);
const word = v => String(v ?? '').trim().toUpperCase();
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
function docsOfReturn(json) {
  const out = new Map();
  for (const [table, t] of Object.entries(DOC_TABLES)) {
    for (const g of Array.isArray(json?.[table]) ? json[table] : []) {
      for (const doc of t.list ? (Array.isArray(g?.[t.list]) ? g[t.list] : []) : [g]) {
        const group = t.group ? g?.[t.group] ?? null : null;
        out.set(`${table}|${word(group)}|${word(doc?.[t.no])}`, { table, group, doc });
      }
    }
  }
  return out;
}

// What a send of GSTR-1 carries, from the return last sent for the period in this mode (`sent`, its whole state; null: nothing sent yet)
// and the books' return now (`books`, gaGstr1Json without its note): { payload, counts }. Nothing sent: all of it. Otherwise the documents
// added or changed (whole), each document sent and no longer in the books as it was sent with flag 'D', and the tables reported whole
// that differ — with the GSTIN and the period always. counts { first, unchanged, documents (in the books now), added, changed, deleted,
// tables (the whole ones carried) }; unchanged: nothing to send.
//   whole   a send forced again (Send again, the whole return: the portal no longer holds what was sent — the stand-in restarted, or a
//           hand edit there): the whole return, as a first send would carry it, and a D only for each document sent before and no longer
//           in the books — never unchanged. counts.forced; added, changed and deleted are still counted against the last send.
export function gaGstr1Delta(sent, books, { whole = false } = {}) {
  if (!sent) {
    const tables = WHOLE_TABLES.filter(t => books[t] !== undefined);
    const documents = docsOfReturn(books).size;
    return { payload: books, counts: { first: true, unchanged: false, documents, added: documents, changed: 0, deleted: 0, tables } };
  }
  const now = docsOfReturn(books);
  const before = docsOfReturn(sent);
  if (whole) return gaGstr1Whole(books, now, before);
  const groups = new Map();
  const put = (e, doc) => {
    if (!groups.has(e.table)) groups.set(e.table, new Map());
    const g = groups.get(e.table);
    const k = word(e.group);
    if (!g.has(k)) g.set(k, { group: e.group, docs: [] });
    g.get(k).docs.push(doc);
  };
  let added = 0;
  let changed = 0;
  let deleted = 0;
  for (const [key, e] of now) {
    const was = before.get(key);
    if (!was) { added += 1; put(e, e.doc); } else if (stable(was.doc) !== stable(e.doc)) { changed += 1; put(e, e.doc); }
  }
  for (const [key, e] of before) if (!now.has(key)) { deleted += 1; put(e, { ...e.doc, flag: 'D' }); }
  const payload = { gstin: books.gstin, fp: books.fp };
  for (const [table, t] of Object.entries(DOC_TABLES)) {
    const g = groups.get(table);
    if (!g) continue;
    payload[table] = t.list ? [...g.values()].map(x => ({ [t.group]: x.group, [t.list]: x.docs })) : [...g.values()].flatMap(x => x.docs);
  }
  const tables = WHOLE_TABLES.filter(t => books[t] !== undefined && stable(books[t]) !== stable(sent[t]));
  for (const t of tables) payload[t] = books[t];
  const unchanged = added + changed + deleted === 0 && tables.length === 0;
  return { payload, counts: { first: false, unchanged, documents: now.size, added, changed, deleted, tables } };
}

// The whole return sent again (gaGstr1Delta's `whole`): the books' return as it is, each document of the last send that the books no longer
// hold added to its table and group with flag 'D'. The books' return itself is left as it was: it is kept as the send's state.
function gaGstr1Whole(books, now, before) {
  let added = 0;
  let changed = 0;
  for (const [key, e] of now) {
    const was = before.get(key);
    if (!was) added += 1; else if (stable(was.doc) !== stable(e.doc)) changed += 1;
  }
  const gone = [...before].filter(([key]) => !now.has(key)).map(([, e]) => e);
  const payload = { ...books };
  for (const [table, t] of Object.entries(DOC_TABLES)) {
    const dels = gone.filter(e => e.table === table);
    if (!dels.length) continue;
    const list = (Array.isArray(books[table]) ? books[table] : []).map(g => (t.list ? { ...g, [t.list]: [...(Array.isArray(g?.[t.list]) ? g[t.list] : [])] } : g));
    for (const e of dels) {
      const doc = { ...e.doc, flag: 'D' };
      if (!t.list) { list.push(doc); continue; }
      let g = list.find(x => word(x?.[t.group]) === word(e.group));
      if (!g) { g = { [t.group]: e.group, [t.list]: [] }; list.push(g); }
      g[t.list].push(doc);
    }
    payload[table] = list;
  }
  const tables = WHOLE_TABLES.filter(t => books[t] !== undefined);
  return { payload, counts: { first: false, forced: true, unchanged: false, documents: now.size, added, changed, deleted: gone.length, tables } };
}

// The tables in which the books' GSTR-3B differs from the one last sent (null: nothing sent, so all of them).
const GSTR3B_PARTS = Object.freeze([
  ['3.1(a)', j => j?.sup_details?.osup_det], ['3.1(b)', j => j?.sup_details?.osup_zero], ['3.1(c)', j => j?.sup_details?.osup_nil_exmp],
  ['3.1(d)', j => j?.sup_details?.isup_rev], ['3.1(e)', j => j?.sup_details?.osup_nongst], ['3.2', j => j?.inter_sup],
  ['4A', j => j?.itc_elg?.itc_avl], ['4B', j => j?.itc_elg?.itc_rev], ['4C', j => j?.itc_elg?.itc_net], ['4D', j => j?.itc_elg?.itc_inelg],
]);
export function gaGstr3bChanges(sent, books) {
  if (!sent) return GSTR3B_PARTS.map(([label]) => label);
  const parts = GSTR3B_PARTS.filter(([, of]) => stable(of(sent)) !== stable(of(books))).map(([label]) => label);
  if (!parts.length && stable(sent) !== stable(books)) parts.push('other');
  return parts;
}

// ── Small pieces ────────────────────────────────────────────────────────────────────────────────────────────────────

const formSubject = (form, periodKey) => `${GA_RETURN_FORMS[form].label} ${periodKey}`;
const periodOut = period => ({ key: period.key, label: period.label, from: period.from, to: period.to });

// A return's period: a month in this build (monthly filing; QRMP waits for the owner's answer), written YYYY-MM.
function gaReturnPeriod(value) {
  const period = gaGstPeriod(value);
  if (period.kind !== 'month') throw gaBad('A return is sent and filed for a month in this build: say it like 2027-01.', 'period');
  return period;
}
function gaFormOf(value) {
  if (value !== 'GSTR1' && value !== 'GSTR3B') throw gaBad('The return is GSTR1 or GSTR3B.', 'form');
  return value;
}
// A send, a filing and a push carry their idempotency key: the same key is answered with what the first did. (ga-gst-docs.js asks it of
// every IRN and e-way bill action too.)
export function gaNeedKey(value) {
  if (value == null || value === '') {
    throw gaBad('Send an idempotency key with every send, filing and push: the same key is answered with what the first did, so a double click never sends twice.',
      'idempotency_key');
  }
  return gaIdempotencyKey(value);
}
// A send forced again, whole (Send again): true, or not asked (false). Anything else is refused, so a mistyped flag never sends the whole return.
function gaForceOf(value) {
  if (value == null || value === false) return false;
  if (value !== true) throw gaBad('Send again whole with force: true, or leave force out.', 'force');
  return true;
}
function gaEvcOtp(value) {
  const otp = typeof value === 'string' ? value.trim() : '';
  if (!/^[0-9]{6}$/.test(otp)) throw gaBad('The EVC OTP is the six digits sent to the authorised signatory.', 'evc_otp');
  return otp;
}
// The authorised signatory's PAN, for the EVC OTP. General Accounting keeps none (the tax profile's PAN is the business's own), so it is
// given with the request.
function gaSignatoryPan(value) {
  const pan = gaTaxId(value);
  if (!pan) throw gaBad('Give the PAN of the authorised signatory the EVC OTP goes to: General Accounting keeps none.', 'pan');
  const problem = gaPanProblem(pan);
  if (problem) throw gaBad(problem, 'pan');
  return pan;
}
export async function gaReturnMode(bookId) {
  const mode = await gaLinkModeOf(q, bookId);
  if (mode === 'off') throw gaError(409, 'GA_LINK_OFF');
  return mode;
}
export const gaKeyUsed = async (bookId, key) => (await q('SELECT 1 AS used FROM ga_gst_requests WHERE book_id = $1 AND idempotency_key = $2', [bookId, key])).length > 0;

const SEND_COLS = 'id, mode, reference, payload, summary, made_by, created_at, finished_at';
async function gaLastSend(rd, bookId, form, periodKey, mode) {
  return (await rd(`SELECT ${SEND_COLS} FROM ga_gst_requests
                     WHERE book_id = $1 AND system = 'gst' AND operation = $2 AND subject = $3 AND mode = $4 AND status = 'accepted'
                     ORDER BY id DESC LIMIT 1`, [bookId, GA_RETURN_FORMS[form].save, periodKey, mode]))[0] ?? null;
}
const gaSentOf = row => (row ? {
  request_id: row.id, reference: row.reference ?? null, at: row.finished_at ?? row.created_at, by: row.made_by ?? null, mode: row.mode, test: row.mode !== 'live',
  counts: row.payload?.counts ?? null,
  answer: row.summary ? { saved: row.summary.saved ?? null, deleted: row.summary.deleted ?? null, not_found: row.summary.not_found ?? null } : null,
} : null);
const gaChangesOf = c => ({ added: c.added ?? 0, changed: c.changed ?? 0, deleted: c.deleted ?? 0, tables: c.tables ?? [] });
const gaStatusOf = s => ({ reference: s?.reference ?? null, status: s?.status ?? null, status_text: s?.status_text ?? null });
const gaLiabilityOf = s => ({
  saved: typeof s?.saved === 'boolean' ? s.saved : null, payable_paise: Number.isSafeInteger(s?.payable_paise) ? s.payable_paise : null,
  set_off: s?.set_off === true, pending: s?.pending === true,
});
const gaOtpSummary = r => ({ sent: r?.sent === true, to: typeof r?.to === 'string' ? r.to : null, valid_minutes: Number.isInteger(r?.valid_minutes) ? r.valid_minutes : null });

function gaNotSent(form, period, mode) {
  return gaError(409, 'GA_GST_NOT_SENT',
    `${GA_RETURN_FORMS[form].label} for ${period.label} has not been sent to the GST portal${mode === 'live' ? '' : ` in ${mode} mode`} yet. Send it first: General Accounting files only what it has sent.`,
    { form, period: period.key, mode });
}
function gaChanged(form, period, last, changes) {
  const said = form === 'GSTR1'
    ? `${changes.added} added, ${changes.changed} changed, ${changes.deleted} gone${changes.tables.length ? `; ${changes.tables.join(', ')} moved` : ''}`
    : `in ${changes.tables.join(', ')}`;
  return gaError(409, 'GA_GST_CHANGED',
    `The books have changed since ${GA_RETURN_FORMS[form].label} for ${period.label} was sent to the GST portal (${said}). Send it again, or file what was sent.`,
    { form, period: period.key, changes, sent: gaSentOf(last) });
}

const ITEM_COLS = `id, book_id, kind, period_key, title, due_on, status, filed_reference, filed_on, filed_recorded_by, confirmed_by_integration, confirmed_at`;
const gaItemOfPeriod = async (rd, bookId, kind, periodKey) => (await rd(`SELECT ${ITEM_COLS} FROM ga_compliance_items WHERE book_id = $1 AND kind = $2 AND period_key = $3`,
  [bookId, kind, periodKey]))[0] ?? null;
const gaItemOut = item => (item ? {
  id: item.id, kind: item.kind, period_key: item.period_key, title: item.title, due_on: item.due_on, status: item.status, filed_reference: item.filed_reference ?? null,
  filed_on: item.filed_on ?? null, filed_recorded_by: item.filed_recorded_by ?? null, confirmed_by_integration: item.confirmed_by_integration ?? null,
  confirmed_at: item.confirmed_at ?? null, filed_text: gaFiledText(item),
} : null);

// The books' GSTR-1 for a period, as it would be sent (gaGstr1Json without the file's note), and its GSTR-3B (gaGstr3bJson).
async function gaGstr1Books(rd, bookId, period) {
  const data = await gaGstr1Data(rd, bookId, { period: period.key });
  const { format_note, ...json } = gaGstr1Json({ gstin: data.gstin, periodKey: period.key, sections: data.sections });
  return { data, json };
}
async function gaGstr3bBooks(rd, bookId, period, { today } = {}) {
  const data = await gaGstr3bData(rd, bookId, { period: period.key, ...(today ? { today } : {}) });
  const gstin = (await gaTaxProfileView(rd, bookId)).effective.gstin ?? null;
  return { data, json: gaGstr3bJson({ gstin, periodKey: period.key, working: data }) };
}
// The moment the books are about to be read for a send, on the database's clock, which stamps the vouchers' postings.
const gaBooksAt = async () => (await q('SELECT clock_timestamp()::text AS at'))[0].at;
// The books' inward documents between two days, for the stand-in to build its 2B and IMS from (test mode only: see the runs).
const gaPurchasesFor = (bookId, from, to) => gaInwardBooks(q, bookId, { from, to });

// ── The one way to the link ─────────────────────────────────────────────────────────────────────────────────────────

// Every call of this module goes through here, so each is made as gaLinkCall makes it: refused while the link is off or its provider not
// ready, the key claimed first, the provider called with no transaction open, then one transaction for the request, the keep step and the
// audit row. `mode` is the mode the call was prepared for (the last send of that mode, the books against it): refused, GA_LINK_MODE_CHANGED,
// if the book is in another by the time it goes. `keep` is the flow's keep step, run in that transaction and again on a replay of a request
// the system accepted and General Accounting could not keep; should it fail, the refusal says so (GA_NOT_KEPT, with the request) and the
// same key keeps it. `keepRefused` is what a flow keeps of a refusal, in the transaction that logs it (the IRP's duplicate, which names
// the IRN it already has: ga-gst-docs.js); the refusal is thrown after it all the same. ga-gst-docs.js calls the link through here too.
export async function gaReturnCall(bookId, spec, actor, run, { mode, keep = null, keepRefused = null, summarize = null, referenceOf = null, env, now } = {}) {
  let keeping = false;
  const step = keep ? async (qc, oc, done) => { keeping = true; return keep(qc, oc, done); } : null;
  const opts = { expectMode: mode, ...(env ? { env } : {}), ...(now ? { now } : {}), ...(summarize ? { summarize } : {}), ...(referenceOf ? { referenceOf } : {}),
    ...(step ? { record: step, rekeep: step } : {}), ...(keepRefused ? { refused: keepRefused } : {}) };
  try {
    return await gaLinkCall(bookId, spec, actor, run, opts);
  } catch (e) {
    if (keeping && spec.idempotencyKey) {
      const row = (await q('SELECT id, status, error_code FROM ga_gst_requests WHERE book_id = $1 AND idempotency_key = $2', [bookId, spec.idempotencyKey]))[0];
      if (row?.status === 'accepted' && row.error_code === 'GA_NOT_KEPT') {
        const cause = gaMapDbError(e);
        throw gaError(409, 'GA_NOT_KEPT', null, { request_id: row.id, cause_code: cause.body?.code ?? null, cause: cause.message });
      }
    }
    throw e;
  }
}

// ── The keep steps: on the transaction they are handed, and doing nothing a second time ────────────────────────────

// A live filing kept: the period's compliance item filed_confirmed by the GSP, with the ARN, the day it was filed and who filed it.
// An item not there yet is made from the calendar's own (the active rule and the tax profile); one the calendar would not make is a
// refusal, so the filing stays not kept and the same key keeps it once the calendar has its item.
async function gaKeepFiling(qc, oc, { bookId, form, periodKey, arn, filedAt, requestId, actor }) {
  const by = gaActorOf(actor);
  const f = GA_RETURN_FORMS[form];
  if (typeof arn !== 'string' || arn === '') {
    throw gaError(502, 'GA_GSP_FAILED', `The GST portal said ${f.label} for ${periodKey} was filed but gave no ARN, so General Accounting marked nothing.`);
  }
  const day = plantDateStr(typeof filedAt === 'string' && !Number.isNaN(Date.parse(filedAt)) ? new Date(filedAt) : new Date());
  const before = await oc(`SELECT ${ITEM_COLS} FROM ga_compliance_items WHERE book_id = $1 AND kind = $2 AND period_key = $3 FOR UPDATE`, [bookId, f.kind, periodKey]);
  if (before?.status === 'filed_confirmed' && before.filed_reference === arn) return { item: before, kept: false };
  let after;
  if (before) {
    after = await oc(
      `UPDATE ga_compliance_items SET status = 'filed_confirmed', confirmed_by_integration = 'gsp', confirmed_at = now(), filed_reference = $2, filed_on = $3,
              filed_recorded_by_id = $4, filed_recorded_by = $5
        WHERE id = $1 RETURNING ${ITEM_COLS}`, [before.id, arn, day, by.id, by.name]);
  } else {
    const due = await gaCalendarItemOf(qc, bookId, f.kind, periodKey);
    if (!due) {
      throw gaError(404, 'GA_NOT_FOUND', `There is no compliance item for ${f.label} of ${periodKey} to mark filed, and the calendar would make none (no active rule, or the `
        + 'filing frequency is To confirm). Set them in Compliance, then send the same filing again with the same key.');
    }
    after = await oc(
      `INSERT INTO ga_compliance_items (book_id, rule_key, rule_id, kind, period_key, title, due_on, status, filed_reference, filed_on, filed_recorded_by_id,
                                        filed_recorded_by, confirmed_by_integration, confirmed_at, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'filed_confirmed', $8, $9, $10, $11, 'gsp', now(), $10, $11) RETURNING ${ITEM_COLS}`,
      [bookId, due.rule_key, due.rule_id, f.kind, periodKey, due.title, due.due_on, arn, day, by.id, by.name]);
  }
  await gaAudit(qc, {
    bookId, entity: 'compliance_item', entityId: after.id, action: 'confirm_filed', userId: by.id, userName: by.name, source: 'integration',
    reason: `Filed on the GST portal through the GST link: ARN ${arn}`, before, after: { ...after, request_id: requestId },
  });
  return { item: after, kept: true };
}
async function gaCalendarItemOf(qc, bookId, kind, periodKey) {
  const view = await gaTaxProfileView(qc, bookId);
  const rules = await qc(`SELECT id, rule_key, version, params, effective_from, effective_to, status FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
  const p = gaPeriodOf(periodKey);
  const profile = { gstin: view.effective.gstin, state_code: view.effective.state_code, gst_filing: view.effective.gst_filing, tds_deductor: view.effective.tds_deductor };
  return gaCalendarItems({ rules, profile, from: p.from, to: gaAddDays(p.to, 400) }).items.find(i => i.kind === kind && i.period_key === periodKey) ?? null;
}

// A 2B pull kept: brought in through gaImport2b, live as the portal's, test and sandbox as a test import kept apart. Kept once: an import
// of this request already there is the answer.
const IMPORT_COLS = 'id, period_key, file_name, line_count, status, origin, request_id, created_at';
async function gaKeep2bPull(qc, oc, { bookId, periodKey, request, result, mode, actor }) {
  const was = await oc(`SELECT ${IMPORT_COLS} FROM ga_gstr2b_imports WHERE book_id = $1 AND request_id = $2`, [bookId, request.id]);
  if (was) return { import: was, superseded: [], problems: [], warnings: [], kept: false };
  if (!result || typeof result !== 'object' || !(result.data?.docdata || result.docdata)) {
    throw gaError(502, 'GA_GSP_FAILED', `The GST portal answered GSTR-2B for ${periodKey} without its documents (data.docdata), so nothing was brought in.`);
  }
  const read = gaRead2b(result);
  const origin = mode === 'live' ? 'portal' : 'portal_test';
  const notes = read.problems.length
    ? `Not brought in: ${read.problems.slice(0, 5).join(' ')}${read.problems.length > 5 ? ` And ${read.problems.length - 5} more.` : ''}`.slice(0, 1000) : null;
  const done = await gaImport2b(qc, oc, bookId, {
    period_key: periodKey, source_format: 'json', file_name: origin === 'portal' ? 'GST portal' : 'GST portal (test)', lines: read.lines, notes,
  }, actor, { origin, requestId: request.id });
  return { ...done, problems: read.problems, kept: true };
}

// A live IMS push kept: each action sent marked sent by the request — unless it was recorded again since it was read for the push (then
// the decision sent is not the one recorded, and the next push sends it), or a later push marked it already. Each marking audited.
async function gaKeepImsPush(qc, oc, { bookId, request, actor }) {
  const by = gaActorOf(actor);
  const sent = (await oc('SELECT payload FROM ga_gst_requests WHERE id = $1 AND book_id = $2', [request.id, bookId]))?.payload?.actions ?? [];
  const marks = sent.filter(a => Number.isSafeInteger(a?.id) && typeof a.recorded_stamp === 'string').map(a => ({ id: a.id, recorded_at: a.recorded_stamp }));
  if (!marks.length) return { marked: 0 };
  const before = await qc('SELECT id, pushed_at, pushed_request_id FROM ga_ims_actions WHERE book_id = $1 AND id = ANY($2::int[]) ORDER BY id FOR UPDATE',
    [bookId, marks.map(m => m.id)]);
  const rows = await qc(
    `UPDATE ga_ims_actions a SET pushed_at = now(), pushed_request_id = $2
       FROM jsonb_to_recordset($3::jsonb) AS x(id int, recorded_at timestamptz)
      WHERE a.book_id = $1 AND a.id = x.id AND a.recorded_at = x.recorded_at AND (a.pushed_request_id IS NULL OR a.pushed_request_id < $2)
      RETURNING a.id, a.supplier_gstin, a.doc_type, a.doc_no, a.action, a.pushed_at, a.pushed_request_id`, [bookId, request.id, JSON.stringify(marks)]);
  for (const r of rows) {
    const was = before.find(b => b.id === r.id) ?? null;
    await gaAudit(qc, {
      bookId, entity: 'ims_action', entityId: r.id, action: 'push', userId: by.id, userName: by.name, source: 'integration',
      reason: `Sent to the GST portal's IMS: ${r.action}`, before: was ? { pushed_at: was.pushed_at, pushed_request_id: was.pushed_request_id } : null,
      after: { action: r.action, pushed_at: r.pushed_at, pushed_request_id: r.pushed_request_id, label: `${r.doc_no} of ${r.supplier_gstin}` },
    });
  }
  return { marked: rows.length };
}

// ── A return's link state (no provider call) ────────────────────────────────────────────────────────────────────────

// What the screen shows of a return for a month: the book's mode (TEST unless live), the last send of this mode (reference, when, by whom,
// its counts and what the portal said of it), its processing status as last seen, whether the books have changed since it
// (changed_since_send, and how), the EVC OTP last asked for, the filing (ARN, when, TEST, and — a live filing General Accounting could not
// keep — the key that keeps it), GSTR-3B's liability as last seen, and the compliance item. Off: the mode and the item only.
export const gaGstr1LinkView = (rd, bookId, body, opts) => gaReturnLinkView(rd, 'GSTR1', bookId, body, opts);
export const gaGstr3bLinkView = (rd, bookId, body, opts) => gaReturnLinkView(rd, 'GSTR3B', bookId, body, opts);
async function gaReturnLinkView(rd, form, bookId, { period } = {}, { today } = {}) {
  const per = gaReturnPeriod(period);
  const f = GA_RETURN_FORMS[form];
  const mode = await gaLinkModeOf(rd, bookId);
  const item = await gaItemOfPeriod(rd, bookId, f.kind, per.key);
  const out = {
    form, form_label: f.label, period: periodOut(per), mode, mode_label: GA_LINK_MODE_INFO[mode].label, linked: mode !== 'off',
    test: mode === 'test' || mode === 'sandbox', live: mode === 'live', sent: null, status: null, changed_since_send: null, changes: null,
    ...(form === 'GSTR3B' ? { liability: null } : {}), evc_otp_asked: null, filing: null, item: gaItemOut(item),
  };
  if (mode === 'off') return out;
  const last = await gaLastSend(rd, bookId, form, per.key, mode);
  if (last) {
    out.sent = gaSentOf(last);
    const st = (await rd(`SELECT id, summary, finished_at FROM ga_gst_requests WHERE book_id = $1 AND system = 'gst' AND operation = 'returnStatus' AND mode = $2
                           AND status = 'accepted' AND reference = $3 ORDER BY id DESC LIMIT 1`, [bookId, mode, last.reference]))[0];
    out.status = st ? { ...gaStatusOf(st.summary), checked_at: st.finished_at, request_id: st.id } : null;
    if (form === 'GSTR1') {
      const counts = gaGstr1Delta(last.payload?.state ?? null, (await gaGstr1Books(rd, bookId, per)).json).counts;
      out.changed_since_send = !counts.unchanged;
      out.changes = gaChangesOf(counts);
    } else {
      const tables = gaGstr3bChanges(last.payload?.payload ?? null, (await gaGstr3bBooks(rd, bookId, per, { today })).json);
      out.changed_since_send = tables.length > 0;
      out.changes = gaChangesOf({ tables });
      const l = (await rd(`SELECT id, summary, finished_at FROM ga_gst_requests WHERE book_id = $1 AND system = 'gst' AND operation = 'liabilityStatus' AND subject = $2
                            AND mode = $3 AND status = 'accepted' AND id > $4 ORDER BY id DESC LIMIT 1`, [bookId, per.key, mode, last.id]))[0];
      out.liability = l ? { ...gaLiabilityOf(l.summary), checked_at: l.finished_at, request_id: l.id } : null;
    }
  }
  const asked = (await rd(`SELECT id, summary, finished_at FROM ga_gst_requests WHERE book_id = $1 AND system = 'gst' AND operation = 'requestEvcOtp' AND subject = $2
                            AND mode = $3 AND status = 'accepted' ORDER BY id DESC LIMIT 1`, [bookId, formSubject(form, per.key), mode]))[0];
  out.evc_otp_asked = asked ? { asked_at: asked.finished_at, valid_minutes: asked.summary?.valid_minutes ?? null, request_id: asked.id } : null;
  const filed = (await rd(`SELECT id, reference, summary, error_code, idempotency_key, made_by, finished_at FROM ga_gst_requests WHERE book_id = $1 AND system = 'gst'
                            AND operation = 'fileReturn' AND subject = $2 AND mode = $3 AND status = 'accepted' ORDER BY id DESC LIMIT 1`,
  [bookId, formSubject(form, per.key), mode]))[0];
  if (filed) {
    const marked = mode !== 'live' || (item?.status === 'filed_confirmed' && item.filed_reference === filed.reference);
    const notKept = filed.error_code === 'GA_NOT_KEPT' && !marked;
    out.filing = {
      arn: filed.reference ?? null, filed_at: filed.summary?.filed_at ?? filed.finished_at, request_id: filed.id, by: filed.made_by ?? null, mode, test: mode !== 'live',
      message: mode === 'live' ? `${f.label} for ${per.label} is filed: ARN ${filed.reference}.` : GA_TEST_FILING, not_kept: notKept,
      retry_key: notKept ? filed.idempotency_key : null,
    };
  }
  return out;
}

// ── GSTR-1 and GSTR-3B: send, status, EVC OTP, file ───────────────────────────────────────────────────────────────

const gaSendRun = (p, ctx, input) => p.gstr1Save(ctx, { period: input.period, payload: input.payload });
const gaSend3bRun = (p, ctx, input) => p.gstr3bSave(ctx, { period: input.period, payload: input.payload });
const gaFileRun = (p, ctx, input) => p.fileReturn(ctx, { form: input.form, period: input.period, summary: input.summary ?? null, evc_otp: input.evc_otp });

async function gaSendAnswer(form, period, done, extra = {}) {
  const counts = extra.counts ?? (await q(`SELECT payload->'counts' AS counts FROM ga_gst_requests WHERE id = $1`, [done.request.id]))[0]?.counts ?? null;
  const r = done.result ?? {};
  return {
    form, form_label: GA_RETURN_FORMS[form].label, period: periodOut(period), mode: done.request.mode, test: done.request.test, request: done.request, unchanged: false,
    counts, answer: { reference: done.request.reference ?? null, saved: r.saved ?? null, deleted: r.deleted ?? null, not_found: r.not_found ?? null },
    ...(extra.problems ? { problems: extra.problems } : {}), ...(done.replayed ? { replayed: true } : {}),
  };
}
const gaUnchanged = (form, period, mode, last, counts, extra = {}) => ({
  form, form_label: GA_RETURN_FORMS[form].label, period: periodOut(period), mode, test: mode !== 'live', request: null, unchanged: true, counts, last_sent: gaSentOf(last),
  message: `Nothing has changed since ${GA_RETURN_FORMS[form].label} for ${period.label} was sent (${last.reference}), so nothing was sent.`, ...extra,
});

// Send GSTR-1 for a month: the whole of it the first time in this mode, what changed since the last send afterwards, nothing when nothing
// changed — or, with `force: true` (Send again, the whole return), the whole of it again, with a D only for what the books no longer hold
// (the portal no longer holds what was sent: the stand-in restarted, or a hand edit there), logged and keyed as any send. Answers { form,
// period, mode, test, request, unchanged, counts, answer, problems } (unchanged: { request: null, last_sent }).
export async function gaGstr1Send(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const period = gaReturnPeriod(b.period);
  const force = gaForceOf(b.force);
  const mode = await gaReturnMode(bookId);
  const spec = { system: 'gst', operation: 'gstr1Save', subject: period.key, idempotencyKey: key };
  if (await gaKeyUsed(bookId, key)) return gaSendAnswer('GSTR1', period, await gaReturnCall(bookId, spec, actor, gaSendRun, { ...opts, mode }));
  const booksAt = await gaBooksAt();
  const { data, json } = await gaGstr1Books(q, bookId, period);
  const last = await gaLastSend(q, bookId, 'GSTR1', period.key, mode);
  const { payload, counts } = gaGstr1Delta(last?.payload?.state ?? null, json, { whole: force });
  if (counts.unchanged) return gaUnchanged('GSTR1', period, mode, last, counts, { problems: data.sections.problems });
  const done = await gaReturnCall(bookId, { ...spec, input: { period: period.key, payload, state: json, counts, books_at: booksAt } }, actor, gaSendRun, { ...opts, mode });
  return gaSendAnswer('GSTR1', period, done, { counts, problems: data.sections.problems });
}

// Send GSTR-3B for a month, whole, when it differs from the one last sent in this mode (or none was) — or, with `force: true` (Send again,
// the whole return), whatever it is: a save on the portal undoes a set-off, which is why an unchanged return is not sent unasked.
export async function gaGstr3bSend(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const period = gaReturnPeriod(b.period);
  const force = gaForceOf(b.force);
  const mode = await gaReturnMode(bookId);
  const spec = { system: 'gst', operation: 'gstr3bSave', subject: period.key, idempotencyKey: key };
  if (await gaKeyUsed(bookId, key)) return gaSendAnswer('GSTR3B', period, await gaReturnCall(bookId, spec, actor, gaSend3bRun, { ...opts, mode }));
  const booksAt = await gaBooksAt();
  const { json } = await gaGstr3bBooks(q, bookId, period, opts);
  const last = await gaLastSend(q, bookId, 'GSTR3B', period.key, mode);
  const tables = gaGstr3bChanges(last?.payload?.payload ?? null, json);
  const counts = { first: !last, unchanged: !force && Boolean(last) && tables.length === 0, tables, ...(force && last ? { forced: true } : {}) };
  if (counts.unchanged) return gaUnchanged('GSTR3B', period, mode, last, counts);
  const done = await gaReturnCall(bookId, { ...spec, input: { period: period.key, payload: json, counts, books_at: booksAt } }, actor, gaSend3bRun, { ...opts, mode });
  return gaSendAnswer('GSTR3B', period, done, { counts });
}

// The last send's processing status on the portal (returnStatus), kept with its request as the status last seen.
export const gaGstr1Status = (bookId, body, actor, opts) => gaSendStatus('GSTR1', bookId, body, actor, opts);
export const gaGstr3bStatus = (bookId, body, actor, opts) => gaSendStatus('GSTR3B', bookId, body, actor, opts);
async function gaSendStatus(form, bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body ?? {});
  const period = gaReturnPeriod(b.period);
  const mode = await gaReturnMode(bookId);
  const last = await gaLastSend(q, bookId, form, period.key, mode);
  if (!last) throw gaNotSent(form, period, mode);
  const done = await gaReturnCall(bookId, {
    system: 'gst', operation: 'returnStatus', subject: formSubject(form, period.key), input: { form, period: period.key, reference: last.reference },
  }, actor, (p, ctx, input) => p.returnStatus(ctx, { reference: input.reference }), { ...opts, mode });
  return {
    form, form_label: GA_RETURN_FORMS[form].label, period: periodOut(period), mode, test: done.request.test, request: done.request,
    status: gaStatusOf(done.result), sent: gaSentOf(last),
  };
}

// GSTR-3B's liability on the portal (liabilityStatus): whether tax is payable and not set off yet. Kept as the liability last seen.
const gaLiabilityCall = (bookId, period, actor, mode, opts) => gaReturnCall(bookId, {
  system: 'gst', operation: 'liabilityStatus', subject: period.key, input: { period: period.key },
}, actor, (p, ctx, input) => p.liabilityStatus(ctx, { period: input.period }), { ...opts, mode });
// `opts.mode`: the mode the caller read it for (the test set-off's, test), refused GA_LINK_MODE_CHANGED in another; else the book's.
export async function gaGstr3bLiability(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body ?? {});
  const period = gaReturnPeriod(b.period);
  const mode = opts.mode ?? await gaReturnMode(bookId);
  const done = await gaLiabilityCall(bookId, period, actor, mode, opts);
  return {
    form: 'GSTR3B', form_label: 'GSTR-3B', period: periodOut(period), mode, test: done.request.test, request: done.request, liability: gaLiabilityOf(done.result),
  };
}

// Test mode's stand-in for what the person does on the GST portal before GSTR-3B files: set off the liability and pay the tax (plan Task 4,
// found in the screens' walk — the stand-in's set-off was reachable from the tests alone, so in the preview a 3B with tax payable could never
// be filed). In test mode only: any other mode is refused GA_TEST_APART and nothing is done. It does what the portal's set-off would (the
// stand-in's gaStandinSetOff, for the book's GSTIN and the month), audited, in the route's transaction: no call of the provider interface,
// nothing in the request log. The route then reads the liability again through the link (gaGstr3bLiability, test mode), which is its answer.
// Refused, nothing done, while GSTR-3B has not been sent in test mode, or while the stand-in holds nothing for the month (it forgets what was
// saved when the server restarts: Send again, the whole return, first). The audit row goes first, so a refusal rolls it back with the rest.
export async function gaGstr3bTestSetOff(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body ?? {});
  const period = gaReturnPeriod(b.period);
  const mode = await gaLinkModeOf(qc, bookId);
  if (mode !== 'test') {
    throw gaError(409, 'GA_TEST_APART', `Marking GSTR-3B set off here is for test mode only: ${mode === 'off' ? 'the GST link is off'
      : `in ${mode} mode the liability is set off and the tax paid on the GST portal itself`}. Nothing was done.`, { mode });
  }
  const last = await gaLastSend(qc, bookId, 'GSTR3B', period.key, mode);
  if (!last) throw gaNotSent('GSTR3B', period, mode);
  const gstin = (await gaTaxProfileView(qc, bookId)).effective.gstin ?? null;
  const gsp = await oc(`SELECT id FROM ga_connectors WHERE book_id = $1 AND code = 'gsp'`, [bookId]);
  await gaAudit(qc, {
    bookId, entity: 'gst_link', entityId: gsp?.id ?? null, action: 'test_set_off', userId: by.id, userName: by.name,
    reason: `TEST — GSTR-3B for ${period.label} marked set off on the local stand-in, as the GST portal's set-off would be. Nothing was paid or filed.`,
    after: { form: 'GSTR3B', period: period.key, gstin, mode, sent_request_id: last.id, label: `GSTR-3B ${period.key} set off (test)` },
  });
  if (!gstin || !gaStandinSetOff(gstin, period.key)) {
    throw gaError(409, 'GA_GST_NOT_SENT', `The local stand-in holds no GSTR-3B for ${period.label}: it forgets what was saved when the server restarts. Send it again `
      + '(the whole return), then mark it set off.', { form: 'GSTR3B', period: period.key, mode });
  }
  return { set_off: true, test: true, by: by.name, message: `TEST — GSTR-3B for ${period.label} is marked set off on the local stand-in. Nothing was paid.` };
}

// Ask for the EVC OTP a filing takes: to the authorised signatory, by their PAN (in test mode the stand-in's fixed OTP, said in the answer).
// The PAN goes to the provider and nowhere else: it reaches the call by closure, never through `input`, which the request log keeps for
// good — the screen tells the person General Accounting keeps none.
export async function gaReturnEvcOtp(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const form = gaFormOf(b.form);
  const period = gaReturnPeriod(b.period);
  const key = gaIdempotencyKey(b.idempotency_key);
  const pan = gaSignatoryPan(b.pan);
  const mode = await gaReturnMode(bookId);
  const done = await gaReturnCall(bookId, {
    system: 'gst', operation: 'requestEvcOtp', subject: formSubject(form, period.key), idempotencyKey: key, input: { form, period: period.key },
  }, actor, (p, ctx, input) => p.requestEvcOtp(ctx, { form: input.form, period: input.period, pan }), { ...opts, mode, summarize: gaOtpSummary });
  return {
    form, form_label: GA_RETURN_FORMS[form].label, period: periodOut(period), mode: done.request.mode, test: done.request.test, request: done.request, sent: true,
    to: done.result?.to ?? null, valid_minutes: done.result?.valid_minutes ?? null, test_otp: done.request.mode === 'test' ? GA_STANDIN_OTP : null,
    ...(done.replayed ? { replayed: true } : {}),
  };
}

const gaFilingKeep = (bookId, form, period, actor) => (qc, oc, { request, result, mode }) => (mode === 'live'
  ? gaKeepFiling(qc, oc, { bookId, form, periodKey: period.key, arn: request.reference ?? result?.arn ?? null, filedAt: result?.filed_at ?? null, requestId: request.id, actor })
  : null);
async function gaFileAnswer(bookId, form, period, done, extra = {}) {
  const f = GA_RETURN_FORMS[form];
  const live = done.request.mode === 'live';
  const item = done.recorded?.item !== undefined ? done.recorded.item : await gaItemOfPeriod(q, bookId, f.kind, period.key);
  const arn = done.request.reference ?? done.result?.arn ?? null;
  return {
    form, form_label: f.label, period: periodOut(period), mode: done.request.mode, test: done.request.test, request: done.request, arn,
    filed_at: done.result?.filed_at ?? null, filed: live, message: live ? `${f.label} for ${period.label} is filed: ARN ${arn}.` : GA_TEST_FILING,
    item: gaItemOut(item), ...extra, ...(done.replayed ? { replayed: true } : {}),
  };
}

// File GSTR-1 for a month with the EVC OTP: what was last sent in this mode (refused if nothing was; refused if the books changed since,
// unless file_as_sent), against the portal's own summary of what it holds. Live: the compliance item confirmed with the ARN. A key used
// before answers its filing, and keeps one the system made and General Accounting could not keep.
export async function gaGstr1File(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const period = gaReturnPeriod(b.period);
  const mode = await gaReturnMode(bookId);
  const spec = { system: 'gst', operation: 'fileReturn', subject: formSubject('GSTR1', period.key), idempotencyKey: key };
  const how = { ...opts, mode, keep: gaFilingKeep(bookId, 'GSTR1', period, actor), referenceOf: r => r?.arn ?? null };
  if (await gaKeyUsed(bookId, key)) return gaFileAnswer(bookId, 'GSTR1', period, await gaReturnCall(bookId, spec, actor, gaFileRun, how));
  const otp = gaEvcOtp(b.evc_otp);
  const last = await gaLastSend(q, bookId, 'GSTR1', period.key, mode);
  if (!last) throw gaNotSent('GSTR1', period, mode);
  const counts = gaGstr1Delta(last.payload?.state ?? null, (await gaGstr1Books(q, bookId, period)).json).counts;
  const changes = counts.unchanged ? null : gaChangesOf(counts);
  if (changes && b.file_as_sent !== true) throw gaChanged('GSTR1', period, last, changes);
  const summary = await gaReturnCall(bookId, { system: 'gst', operation: 'gstr1Summary', subject: period.key, input: { period: period.key } }, actor,
    (p, ctx, input) => p.gstr1Summary(ctx, { period: input.period }), { ...opts, mode });
  const done = await gaReturnCall(bookId, { ...spec, input: { form: 'GSTR1', period: period.key, summary: summary.result, evc_otp: otp } }, actor, gaFileRun, how);
  return gaFileAnswer(bookId, 'GSTR1', period, done, changes ? { filed_as_sent: true, changes } : {});
}

// File GSTR-3B for a month with the EVC OTP: what was last sent in this mode (the same refusals as GSTR-1's), and only once the portal
// shows its liability set off (asked first: GA_GST_SETOFF_PENDING while it is not).
export async function gaGstr3bFile(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const period = gaReturnPeriod(b.period);
  const mode = await gaReturnMode(bookId);
  const spec = { system: 'gst', operation: 'fileReturn', subject: formSubject('GSTR3B', period.key), idempotencyKey: key };
  const how = { ...opts, mode, keep: gaFilingKeep(bookId, 'GSTR3B', period, actor), referenceOf: r => r?.arn ?? null };
  if (await gaKeyUsed(bookId, key)) return gaFileAnswer(bookId, 'GSTR3B', period, await gaReturnCall(bookId, spec, actor, gaFileRun, how));
  const otp = gaEvcOtp(b.evc_otp);
  const last = await gaLastSend(q, bookId, 'GSTR3B', period.key, mode);
  if (!last) throw gaNotSent('GSTR3B', period, mode);
  const tables = gaGstr3bChanges(last.payload?.payload ?? null, (await gaGstr3bBooks(q, bookId, period, opts)).json);
  const changes = tables.length ? gaChangesOf({ tables }) : null;
  if (changes && b.file_as_sent !== true) throw gaChanged('GSTR3B', period, last, changes);
  const owed = await gaLiabilityCall(bookId, period, actor, mode, opts);
  const liability = gaLiabilityOf(owed.result);
  if (liability.pending) {
    const amount = liability.payable_paise == null ? 'tax payable' : `${rupees(liability.payable_paise)} of tax payable`;
    throw gaError(409, 'GA_GST_SETOFF_PENDING',
      `GSTR-3B for ${period.label} shows ${amount} that is not set off yet. Set off the liability and pay the tax on the GST portal first, then file GSTR-3B here.`,
      { form: 'GSTR3B', period: period.key, payable_paise: liability.payable_paise, request_id: owed.request.id });
  }
  const done = await gaReturnCall(bookId, { ...spec, input: { form: 'GSTR3B', period: period.key, summary: null, evc_otp: otp } }, actor, gaFileRun, how);
  return gaFileAnswer(bookId, 'GSTR3B', period, done, changes ? { filed_as_sent: true, changes } : {});
}

// ── GSTR-2B ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// Pull GSTR-2B for a month into the 2B import: live the portal's (superseding), test and sandbox a test import kept apart. The stand-in
// builds its 2B from the books' inward documents, handed to it in test mode alone; the request keeps the month asked and the answer.
export async function gaGstr2bPull(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const period = gaReturnPeriod(b.period);
  const mode = await gaReturnMode(bookId);
  const keep = (qc, oc, { request, result, mode: m }) => gaKeep2bPull(qc, oc, { bookId, periodKey: period.key, request, result, mode: m, actor });
  const done = await gaReturnCall(bookId, { system: 'gst', operation: 'gstr2bGet', subject: period.key, idempotencyKey: key, input: { period: period.key } }, actor,
    async (p, ctx, input) => p.gstr2bGet(ctx, { period: input.period, ...(ctx.mode === 'test' ? { purchases: await gaPurchasesFor(bookId, period.from, period.to) } : {}) }),
    { ...opts, mode, keep });
  const kept = done.recorded ?? {
    import: (await q(`SELECT ${IMPORT_COLS} FROM ga_gstr2b_imports WHERE book_id = $1 AND request_id = $2`, [bookId, done.request.id]))[0] ?? null,
    superseded: [], problems: [], warnings: [],
  };
  return {
    form: 'GSTR2B', period: periodOut(period), mode: done.request.mode, test: done.request.test, request: done.request, import: kept.import,
    superseded: kept.superseded ?? [], problems: kept.problems ?? [], warnings: kept.warnings ?? [],
    differences: Array.isArray(done.result?.differences) ? done.result.differences : [], ...(done.replayed ? { replayed: true } : {}),
  };
}

// ── IMS ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const IMS_COLS = `id, supplier_gstin, doc_type, doc_key, doc_no, doc_date, action, itc_reduction, reason, recorded_by, recorded_at, pushed_at, pushed_request_id`;

// Pull the inward documents of IMS between two days: shown with what General Accounting recorded of each; nothing is stored but the
// request. The stand-in builds them from the books' inward documents, handed to it in test mode alone.
export async function gaImsPull(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const { from, to } = gaRange(b.from, b.to);
  const mode = await gaReturnMode(bookId);
  const done = await gaReturnCall(bookId, { system: 'gst', operation: 'imsGet', subject: `${from} to ${to}`, input: { from, to } }, actor,
    async (p, ctx, input) => p.imsGet(ctx, {
      filters: { from: input.from, to: input.to }, ...(ctx.mode === 'test' ? { purchases: await gaPurchasesFor(bookId, input.from, input.to) } : {}),
    }), { ...opts, mode });
  const recorded = new Map((await q(`SELECT ${IMS_COLS} FROM ga_ims_actions WHERE book_id = $1`, [bookId])).map(a => [`${a.supplier_gstin}|${a.doc_type}|${a.doc_key}`, a]));
  const documents = (Array.isArray(done.result?.documents) ? done.result.documents : []).map(d => {
    const a = recorded.get(`${gaTaxId(d?.supplier_gstin)}|${d?.doc_type}|${gaDocKey(d?.doc_no)}`) ?? null;
    return {
      ...d, recorded: a ? {
        id: a.id, action: a.action, reason: a.reason ?? null, recorded_by: a.recorded_by ?? null, recorded_at: a.recorded_at, pushed_at: a.pushed_at ?? null,
        waiting: a.pushed_request_id == null || (a.pushed_at != null && new Date(a.recorded_at) > new Date(a.pushed_at)),
      } : null,
    };
  });
  return { mode: done.request.mode, test: done.request.test, request: done.request, from, to, documents };
}

const gaImsRun = (p, ctx, input) => p.imsSave(ctx, { actions: input.actions.map(({ id, recorded_stamp, ...a }) => a) });
async function gaPushAnswer(bookId, done) {
  const live = done.request.mode === 'live';
  const sent = (await q(`SELECT jsonb_array_length(payload->'actions') AS n FROM ga_gst_requests WHERE id = $1`, [done.request.id]))[0]?.n ?? 0;
  const marked = done.recorded?.marked ?? (live
    ? (await q('SELECT COUNT(*)::int AS n FROM ga_ims_actions WHERE book_id = $1 AND pushed_request_id = $2', [bookId, done.request.id]))[0].n : 0);
  return {
    mode: done.request.mode, test: done.request.test, request: done.request, nothing_to_send: false, sent, marked,
    message: live ? `${sent} IMS ${sent === 1 ? 'action' : 'actions'} sent to the GST portal.` : `TEST — ${sent} IMS ${sent === 1 ? 'action' : 'actions'} sent; none is marked sent.`,
    ...(done.replayed ? { replayed: true } : {}),
  };
}

// Push the IMS actions recorded here and not yet sent (never sent live, or recorded again since), a thousand at most a push. Only a live
// push marks them sent; a test or sandbox one marks nothing, so the next push sends them again.
export async function gaImsPush(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body ?? {});
  const key = gaNeedKey(b.idempotency_key);
  const mode = await gaReturnMode(bookId);
  const spec = { system: 'gst', operation: 'imsSave', subject: null, idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, { request, mode: m }) => (m === 'live' ? gaKeepImsPush(qc, oc, { bookId, request, actor }) : null) };
  if (await gaKeyUsed(bookId, key)) return gaPushAnswer(bookId, await gaReturnCall(bookId, spec, actor, gaImsRun, how));
  const actions = await q(
    `SELECT id, supplier_gstin, doc_type, doc_no, doc_date, action, itc_reduction, recorded_at::text AS recorded_stamp FROM ga_ims_actions
      WHERE book_id = $1 AND (pushed_request_id IS NULL OR recorded_at > pushed_at) ORDER BY id LIMIT ${IMS_PUSH_MAX}`, [bookId]);
  if (!actions.length) {
    return { mode, test: mode !== 'live', request: null, nothing_to_send: true, sent: 0, marked: 0, message: 'No IMS action recorded here is waiting to be sent.' };
  }
  const done = await gaReturnCall(bookId, { ...spec, input: { actions } }, actor, gaImsRun, how);
  return gaPushAnswer(bookId, done);
}
