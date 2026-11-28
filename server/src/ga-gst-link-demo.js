// General Accounting — the GST portal link's demo in the local preview (plan Task 5 of docs/superpowers/plans/2026-11-21-ga-gst-portal-link.md;
// the design's "Demo (local preview)"): the demo's CI book in test mode, its GSTIN connected through the local stand-in, one GSTR-1 sent and
// not filed, one test IRN — so every screen of the link has something to show. ga-dev.mjs runs it at every boot of the preview, after the
// seeds that make the books it reads (ga-pg-gst-link-demo.test.js proves it); nothing else calls it.
//
// Each step is done once in the book's life, through the link's own functions, and never undoes what a person did since:
//   1. Test mode, as the MD (an admin): only if the link's mode was never set (no mode_set_at on the gsp connector). A book a person has
//      switched since (off, or anything else) is left as it is, and nothing below is done unless the book is in test mode.
//   2. The GST portal login, as the accountant: the OTP asked for and given (the stand-in's GA_STANDIN_OTP), username demo_ci_user — only
//      if the book never had a GST portal login in test mode.
//   3. The IRP's API user, as the accountant: username demo_ci_user and an invented password the stand-in takes (a test-mode login keeps
//      no password, and the request log strips it) — only if the book never had an IRP login in test mode. The test IRN goes out on it.
//   4. One GSTR-1 sent, not filed: the latest month before today's that has a B2B invoice in GSTR-1, keyed demo-gstr1-<YYYY-MM> — only if
//      no GSTR-1 was ever sent for that month in test mode and the demo never sent one (for any month: a boot in a later month sends no
//      second), and only while the GST portal login is connected.
//   5. One test IRN: on that month's first B2B sales invoice (by its day, then its number) whose number as issued the IRP takes and that
//      needs nothing the demo cannot give, keyed demo-irn-<voucher id>, with `details` for what the books do not hold — the buyer's
//      address, place and PIN, each line's quantity and unit, all invented — only if that voucher never had an e-invoice in test mode and
//      the demo never asked for an IRN (for any voucher), and only while the IRP login is connected.
// A step that cannot be done is skipped, with why, and the others go on. Answers what it did, for ga-dev's log line: { mode, made, login,
// irp_login, gstr1, irn, skipped, note }, the note a short line ("test mode · GST portal connected · … · test IRN on DCC/26-27/0005", or
// "already there").
//
// No transaction is open around a call to the stand-in: the link's functions open their own and call it with none open (production's pool
// has one client, the test harness's too). The one transaction here is the mode's, which calls nothing outside the database (gaSetLinkMode
// takes its route's transaction, as the route gives it). So this is called as it is, never inside a tx(): ga-dev's registry says tx: false.
import { q, tx } from './db.js';
import { plantDateStr } from './plant-calendar.js';
import { gaGstr1Data } from './ga-compliance-gst.js';
import { gaConnectPortalUser, gaLinkView, gaRequestGstOtp, gaSetLinkMode, gaVerifyGstOtp } from './ga-gst-link.js';
import { gaGstr1Send } from './ga-gst-returns.js';
import { gaGstDocsView, gaIrnGenerate, gaIrpDocNoProblem } from './ga-gst-docs.js';
import { GA_STANDIN_OTP } from './ga-gsp/standin.js';

// What the demo types, every value of it invented.
export const GA_LINK_DEMO = Object.freeze({
  username: 'demo_ci_user',
  irp_password: 'fictional-demo-irp',     // the stand-in takes any of eight characters or more; a test-mode login keeps none
  buyer: Object.freeze({ address: 'Plot 7, Demo Industrial Area (Demo)', place: 'Demo Town', pin: '174103' }),
  unit_price_paise: 350,                  // a line's quantity is its value at ₹3.50 a carton
  gstr1_key: 'demo-gstr1-',               // + the month, YYYY-MM
  irn_key: 'demo-irn-',                   // + the voucher's id
});

const MODE_SAID = Object.freeze({ off: 'off', sandbox: 'in sandbox mode', live: 'live' });
// What the IRP's JSON lists as missing that a request's `details` fills (lib compliance.js gaIrpJson's words); anything else it lists — an
// item's HSN, the seller's address, a buyer with no GSTIN, a number the IRP will not take — the demo cannot give.
const BUYER_GAPS = new Set(['Buyer address', 'Buyer place', 'Buyer PIN code']);
const QTY_GAP = /^Quantity and unit price of each item\b/;
const fillable = gap => BUYER_GAPS.has(gap) || QTY_GAP.test(gap);

const monthBefore = key => {
  const [y, m] = key.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};
const byDayThenNumber = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || String(a.doc_no).localeCompare(String(b.doc_no)) || a.voucher_id - b.voucher_id;

// The latest month before today's, back to the month the books begin, that has a B2B invoice in GSTR-1: { period, b2b }, or null.
async function gaDemoMonth(bookId, today, booksBegin) {
  const first = typeof booksBegin === 'string' ? booksBegin.slice(0, 7) : '';
  for (let m = monthBefore(today.slice(0, 7)); first && m >= first; m = monthBefore(m)) {
    const b2b = (await gaGstr1Data(q, bookId, { period: m })).sections.b2b;
    if (b2b.length) return { period: m, b2b };
  }
  return null;
}

// The month's invoice for the test IRN: the first B2B sales invoice whose number as issued the IRP takes and that can have an IRN with what
// the demo gives, with the `details` that fill what the books do not hold and whether it had an e-invoice in test mode already; or why
// there is none. A request's quantities come for every line or none (gaDocDetailsOf), so where a line lacks one each line gets one.
async function gaDemoInvoice(bookId, month, today) {
  for (const d of [...month.b2b].sort(byDayThenNumber)) {
    if (gaIrpDocNoProblem(d.doc_no)) continue;
    const e = (await gaGstDocsView(q, bookId, d.voucher_id, { today })).einvoice;
    if (!e.can_have || !e.to_fill.every(fillable)) continue;
    const buyer = e.to_fill.some(g => BUYER_GAPS.has(g)) ? { ...GA_LINK_DEMO.buyer } : null;
    const items = e.to_fill.some(g => QTY_GAP.test(g))
      ? e.items.map(it => ({ qty: Math.max(1, Math.round(it.taxable_value_paise / GA_LINK_DEMO.unit_price_paise)), unit: /^[A-Z]{3}$/.test(it.uqc ?? '') ? it.uqc : 'NOS' }))
      : null;
    const details = buyer || items ? { ...(buyer ? { buyer } : {}), ...(items ? { items } : {}) } : null;
    return { voucher_id: d.voucher_id, doc_no: d.doc_no, had: e.history.length > 0, details };
  }
  return { voucher_id: null, why: `none of ${month.period}'s B2B invoices has a number the IRP takes and only what the demo can fill missing` };
}

// The demo, in the book `bookId` (ga-dev's CI). actors { md, acct } (or { admin | owner, accountant }), each { id, name, roles }; today, the
// plant's day (YYYY-MM-DD). Called with no transaction open.
export async function gaSeedGstLinkDemo({ bookId, actors = {}, today = plantDateStr() } = {}) {
  const md = actors.md ?? actors.admin ?? actors.owner;
  const acct = actors.acct ?? actors.accountant;
  if (!md || !acct) throw new Error('gaSeedGstLinkDemo needs actors { md, acct }, each { id, name, roles }');
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(today))) throw new Error(`gaSeedGstLinkDemo: today is a day written YYYY-MM-DD, not ${today}`);
  const grant = { roles: Array.isArray(md.roles) ? md.roles : [] };
  const out = { mode: null, made: [], login: null, irp_login: null, gstr1: null, irn: null, skipped: [], note: '' };
  const said = [];
  const answer = () => ({ ...out, note: [...(said.length ? said : ['already there']), ...out.skipped].join(' · ') });
  const step = async (what, fn) => { try { await fn(); } catch (e) { out.skipped.push(`${what}: ${e?.message ?? e}`); } };

  // 1. The mode: test, once, unless a person has set it since.
  let view = await gaLinkView(q, bookId, grant);
  if (!view.mode_set_at) {
    await tx((qc, oc) => gaSetLinkMode(qc, oc, bookId, { mode: 'test' }, md));
    out.made.push('mode');
    said.push('test mode');
    view = await gaLinkView(q, bookId, grant);
  }
  out.mode = view.mode;
  if (view.mode !== 'test') return { ...out, note: `the GST link is ${MODE_SAID[view.mode] ?? view.mode}: left as it is` };
  if (!view.gstin) {
    out.skipped.push('nothing connected: the book has no GSTIN yet (Compliance › Tax profile)');
    return answer();
  }

  // 2 and 3. The logins, each once in test mode.
  const hadLogin = async system => (await q(`SELECT 1 AS had FROM ga_gst_logins WHERE book_id = $1 AND system = $2 AND mode = 'test' LIMIT 1`, [bookId, system])).length > 0;
  if (!(await hadLogin('gst'))) {
    await step('GST portal not connected', async () => {
      await gaRequestGstOtp(bookId, { username: GA_LINK_DEMO.username }, acct);
      out.login = (await gaVerifyGstOtp(bookId, { username: GA_LINK_DEMO.username, otp: GA_STANDIN_OTP }, acct)).login;
      out.made.push('gst_login');
      said.push('GST portal connected');
    });
  }
  if (!(await hadLogin('irp'))) {
    await step('IRP not connected', async () => {
      out.irp_login = (await gaConnectPortalUser(bookId, { system: 'irp', username: GA_LINK_DEMO.username, password: GA_LINK_DEMO.irp_password }, acct)).login;
      out.made.push('irp_login');
      said.push('IRP connected');
    });
  }
  const logins = (await gaLinkView(q, bookId, grant)).logins;

  // 4 and 5. The GSTR-1 and the IRN, each once: the demo's own keys say whether it did either before, for any month or voucher.
  const demoAsked = async (system, operation, prefix) => (await q(
    `SELECT 1 AS asked FROM ga_gst_requests WHERE book_id = $1 AND mode = 'test' AND system = $2 AND operation = $3 AND idempotency_key LIKE $4 LIMIT 1`,
    [bookId, system, operation, `${prefix}%`])).length > 0;
  const gstr1Due = !(await demoAsked('gst', 'gstr1Save', GA_LINK_DEMO.gstr1_key));
  const irnDue = !(await demoAsked('irp', 'irnGenerate', GA_LINK_DEMO.irn_key));
  if (!gstr1Due && !irnDue) return answer();
  const month = await gaDemoMonth(bookId, today, view.book?.books_begin);
  if (!month) {
    out.skipped.push(`no GSTR-1 sent and no test IRN: no month before ${today.slice(0, 7)} has a B2B invoice`);
    return answer();
  }
  // A GSTR-1 of the month a person sent in test mode, or a test e-invoice a person got for the invoice, is there to show already: left as it is.
  const sentBefore = async period => (await q(`SELECT 1 AS sent FROM ga_gst_requests WHERE book_id = $1 AND mode = 'test' AND system = 'gst'
                                                 AND operation = 'gstr1Save' AND subject = $2 LIMIT 1`, [bookId, period])).length > 0;
  if (gstr1Due && !(await sentBefore(month.period))) {
    if (logins.gst?.state !== 'connected') out.skipped.push('no GSTR-1 sent: the GST portal is not connected in test mode');
    else {
      await step(`GSTR-1 ${month.period} not sent`, async () => {
        const sent = await gaGstr1Send(bookId, { period: month.period, idempotency_key: `${GA_LINK_DEMO.gstr1_key}${month.period}` }, acct);
        out.gstr1 = { period: month.period, reference: sent.request?.reference ?? null, request_id: sent.request?.id ?? null, counts: sent.counts ?? null };
        out.made.push('gstr1');
        said.push(`GSTR-1 ${month.period} sent (not filed)`);
      });
    }
  }
  if (irnDue) {
    const pick = await gaDemoInvoice(bookId, month, today);
    if (!pick.voucher_id) out.skipped.push(`no test IRN: ${pick.why}`);
    else if (!pick.had) {
      if (logins.irp?.state !== 'connected') out.skipped.push('no test IRN: the IRP is not connected in test mode');
      else {
        await step(`no test IRN on ${pick.doc_no}`, async () => {
          const got = await gaIrnGenerate(bookId, { voucher_id: pick.voucher_id, idempotency_key: `${GA_LINK_DEMO.irn_key}${pick.voucher_id}`, details: pick.details },
            acct, { today });
          out.irn = { voucher_id: pick.voucher_id, doc_no: pick.doc_no, irn: got.einvoice?.irn ?? null, request_id: got.request?.id ?? null, warnings: got.warnings ?? [] };
          out.made.push('irn');
          said.push(`test IRN on ${pick.doc_no}`);
        });
      }
    }
  }
  return answer();
}
