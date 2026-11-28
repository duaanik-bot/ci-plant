// General Accounting — the GST portal link: the book's mode, the logins per GSTIN and the request log (design
// docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 1), and the GST returns through it (plan Task 2,
// ga-gst-returns.js). The link's own router; the IRN and e-way bill flows that build on it add their routes here, under
// /general-accounting/books/:bookId/gst-link/. Mounted in app.js after the General Accounting routers, behind requireAuth and moduleGate.
//
//   GET   …/gst-link                                 the link: its mode, the provider and its variables (names only), the logins
//   PUT   …/gst-link/mode                            { mode, confirm }: off, test, sandbox or live (live with the typed confirmation)
//   POST  …/gst-link/otp                             { gstin, username }: ask the GST portal for an OTP
//   POST  …/gst-link/otp/verify                      { gstin, username, otp, idempotency_key }: log in with it
//   POST  …/gst-link/logins                          { gstin, system: irp | ewb, username, password, idempotency_key }: the API user
//   POST  …/gst-link/logins/:loginId/disconnect      take a login away, its secrets wiped
//   GET   …/gst-link/requests?page=                  the request log, newest first
// The returns (a :period is a month, YYYY-MM; a GET reads the log and the books and calls no provider):
//   GET   …/gst-link/gstr1/:period                   GSTR-1's link state: the last send of this mode, its status as last seen, whether
//                                                    the books changed since, the EVC OTP asked, the filing, the compliance item
//   POST  …/gst-link/gstr1/:period/send              { idempotency_key }: send it (what changed since the last send)
//   POST  …/gst-link/gstr1/:period/status            the last send's processing status, from the portal
//   POST  …/gst-link/gstr1/:period/evc-otp           { pan, idempotency_key? }: the EVC OTP, to the authorised signatory
//   POST  …/gst-link/gstr1/:period/file              { evc_otp, idempotency_key, file_as_sent? }: file what was sent
//   GET / POST  …/gst-link/gstr3b/:period[/send|/status|/evc-otp|/file]   the same for GSTR-3B, and
//   POST  …/gst-link/gstr3b/:period/liability        the set-off state on the portal
//   POST  …/gst-link/gstr3b/:period/test-set-off     test mode only: the stand-in's set-off (audited; no provider call), then the liability
//   POST  …/gst-link/gstr2b/:period/pull             { idempotency_key }: pull GSTR-2B into the 2B import
//   POST  …/gst-link/ims/pull                        { from, to }: IMS's inward documents, shown
//   POST  …/gst-link/ims/push                        { idempotency_key }: the IMS actions recorded here and not yet sent
// A send of GSTR-1 or GSTR-3B takes force: true (Send again, the whole return). IRNs and e-way bills (ga-gst-docs.js), a voucher's by its
// id in the book (the path's, never the body's):
//   GET   …/gst-link/vouchers/:voucherId/docs        its IRNs and e-way bills in each mode, what is missing to make one, the windows
//   POST  …/gst-link/vouchers/:voucherId/irn         { idempotency_key, details? }: get the IRN
//   POST  …/vouchers/:voucherId/irn/cancel           { reason_code, remark, idempotency_key } · …/irn/fetch { idempotency_key? }: the IRP's copy
//   POST  …/vouchers/:voucherId/ewb                  { transport, details?, idempotency_key }: generate the e-way bill
//   POST  …/vouchers/:voucherId/ewb/extend           { remaining_km, reason_code, remark, from_place, idempotency_key }
//   POST  …/vouchers/:voucherId/ewb/cancel           { reason_code, remark, idempotency_key }
//   POST  …/vouchers/:voucherId/ewb/vehicle          { vehicle_no, from_place, reason_code, remark, idempotency_key }
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it reads anything, and ends
//   catch (e) { next(gaMapDbError(e)); }
// Who may (client/src/lib/general-accounting/caps.js): viewing the link, and a return's link state, is `view`; connecting a login is
// `compliance` (the OTP goes to the authorised signatory's registered mobile, and that is the control); disconnecting is `compliance`, or
// `admin` for any login; the mode is `admin`; sending, filing, the test set-off, pulling and pushing returns are `compliance`; a voucher's
// IRNs and e-way bills are read with `view` and made, cancelled, fetched, extended and changed with `enter`. Every route refuses a grant
// limited to some departments (gaRequire's default): the link is the whole book's.
//
// A call that reaches a provider (the OTP, its verification, an API user's login, every returns call) is NEVER made inside a transaction
// here: the link's functions read through the pool, call the provider with no transaction open, then record it in one of their own
// (ga-gst-link.js gaLinkCall). Only two writes run in a route's tx(), neither with a provider call: the mode, and the test set-off (the
// liability is read again after it, outside). None of these routes mints a number of General Accounting's (an ARN, a reference, an IRN, an
// e-way bill number is the government's), so none is in client/src/lib/writeOnce.js MINTING_POSTS: a double click on a send, a filing, a
// push or an IRN or e-way bill action is answered by its idempotency key, which those routes refuse to go without.
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaCan } from '../ga-rules.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaBodyOf } from '../ga-compliance.js';
import {
  gaConnectPortalUser, gaDisconnectLogin, gaLinkRequests, gaLinkView, gaRequestGstOtp, gaSetLinkMode, gaVerifyGstOtp,
} from '../ga-gst-link.js';
import {
  gaGstr1File, gaGstr1LinkView, gaGstr1Send, gaGstr1Status, gaGstr2bPull, gaGstr3bFile, gaGstr3bLiability, gaGstr3bLinkView, gaGstr3bSend, gaGstr3bStatus,
  gaGstr3bTestSetOff, gaImsPull, gaImsPush, gaReturnEvcOtp,
} from '../ga-gst-returns.js';
import {
  gaEwbCancel, gaEwbExtend, gaEwbGenerate, gaEwbUpdateVehicle, gaGstDocsView, gaIrnCancel, gaIrnGenerate, gaIrnGet,
} from '../ga-gst-docs.js';

const r = Router();

// The book a path names. A book id is a whole number or the path names nothing at all.
function gaPathBook(req) {
  const id = gaIdOf(req.params.bookId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}
const gaActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

r.get('/general-accounting/books/:bookId/gst-link', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'view', bookId);
    res.json(await gaLinkView(q, bookId, grant));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/books/:bookId/gst-link/mode', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'admin', bookId);
    const body = gaBodyOf(req.body);
    res.json(await tx((qc, oc) => gaSetLinkMode(qc, oc, bookId, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/otp', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaRequestGstOtp(bookId, gaBodyOf(req.body), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/otp/verify', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaVerifyGstOtp(bookId, gaBodyOf(req.body), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/logins', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaConnectPortalUser(bookId, gaBodyOf(req.body), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// Compliance disconnects; an admin, who may hold no compliance, removes any login. gaRequire asks one capability at a time, so it is
// asked for view and the roles it answers say which door was used.
r.post('/general-accounting/books/:bookId/gst-link/logins/:loginId/disconnect', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'view', bookId);
    if (!gaCan(grant.roles, 'compliance') && !gaCan(grant.roles, 'admin')) throw gaError(403, 'GA_FORBIDDEN');
    const loginId = gaIdOf(req.params.loginId);
    if (loginId == null) throw gaError(404, 'GA_NOT_FOUND');
    res.json(await gaDisconnectLogin(bookId, loginId, gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/gst-link/requests', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaLinkRequests(q, bookId, { page: req.query.page }));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The returns (ga-gst-returns.js) ─────────────────────────────────────────────────────────────────────────────────
// What a return's POST is sent, with the month its path names (never the body's).
const gaReturnBody = req => ({ ...gaBodyOf(req.body ?? {}), period: req.params.period });

r.get('/general-accounting/books/:bookId/gst-link/gstr1/:period', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr1LinkView(q, bookId, { period: req.params.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr1/:period/send', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr1Send(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr1/:period/status', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr1Status(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr1/:period/evc-otp', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaReturnEvcOtp(bookId, { ...gaReturnBody(req), form: 'GSTR1' }, gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr1/:period/file', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr1File(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/gst-link/gstr3b/:period', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstr3bLinkView(q, bookId, { period: req.params.period }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/send', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr3bSend(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/status', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr3bStatus(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/liability', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr3bLiability(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/evc-otp', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaReturnEvcOtp(bookId, { ...gaReturnBody(req), form: 'GSTR3B' }, gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/file', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr3bFile(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// Test mode's stand-in for the set-off the person makes on the GST portal: the stand-in's set-off and its audit row in this transaction (no
// provider call; refused GA_TEST_APART in any other mode), then the liability read again through the link, in test mode, as the answer.
r.post('/general-accounting/books/:bookId/gst-link/gstr3b/:period/test-set-off', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    const actor = gaActor(req, grant);
    const marked = await tx((qc, oc) => gaGstr3bTestSetOff(qc, oc, bookId, gaReturnBody(req), actor));
    res.json({ ...(await gaGstr3bLiability(bookId, gaReturnBody(req), actor, { mode: 'test' })), set_off: marked });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/gstr2b/:period/pull', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaGstr2bPull(bookId, gaReturnBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/ims/pull', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaImsPull(bookId, gaBodyOf(req.body ?? {}), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/ims/push', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json(await gaImsPush(bookId, gaBodyOf(req.body ?? {}), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── IRNs and e-way bills (ga-gst-docs.js) ───────────────────────────────────────────────────────────────────────────
// What an IRN or e-way bill action is sent, with the voucher its path names (never the body's).
const gaDocBody = req => ({ ...gaBodyOf(req.body ?? {}), voucher_id: req.params.voucherId });

r.get('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/docs', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGstDocsView(q, bookId, req.params.voucherId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaIrnGenerate(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn/cancel', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaIrnCancel(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn/fetch', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaIrnGet(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaEwbGenerate(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/extend', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaEwbExtend(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/cancel', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaEwbCancel(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/vehicle', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await gaEwbUpdateVehicle(bookId, gaDocBody(req), gaActor(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
