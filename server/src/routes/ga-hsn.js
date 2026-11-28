// General Accounting — GSTN's HSN/SAC list (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md §D, plan
// Task 3): looking a code up, the file in use, and bringing a new file of GSTN's in — downloaded on a press, or uploaded by hand — to be
// reviewed and applied. The logic is server/src/ga-hsn-directory.js. Mounted in app.js after the GST portal link's router, behind
// requireAuth and moduleGate like every other.
//
//   GET   /general-accounting/hsn-directory?book=&q=[&limit=]             look a code up (its official text, headings and the codes under
//                                                                         it) or words in the descriptions; the list is every book's, the
//                                                                         right is `view` on the book the request names
//   GET   /general-accounting/books/:bookId/hsn-directory                 the file in use, a file waiting for review, the counts
//   POST  /general-accounting/books/:bookId/hsn-directory/check           download GSTN's file now and check it
//   POST  /general-accounting/books/:bookId/hsn-directory/upload          { file_name, content_base64 }: the same file, downloaded by hand
//                                                                         (app.js gives this path 4 MB of JSON)
//   POST  /general-accounting/books/:bookId/hsn-directory/loads/:loadId/apply     write the file that waits into the list
//   POST  /general-accounting/books/:bookId/hsn-directory/loads/:loadId/discard   { reason? }: set it aside
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it reads anything, and ends
//   catch (e) { next(gaMapDbError(e)); }
// Who may (client/src/lib/general-accounting/caps.js): looking up and the file in use are `view`; checking, uploading, applying and
// setting aside are `compliance` on the book in the path, which the load and the audit row record as the book whose person pressed. Every
// route refuses a grant limited to some departments (gaRequire's default). The download is made with NO transaction open — on Vercel the
// pool is one client — and the transaction after it records what came. Nothing here mints a number, so none of these routes is in
// client/src/lib/writeOnce.js MINTING_POSTS: a second press of Check finds the file the first one recorded.
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaBodyOf } from '../ga-compliance.js';
import { gaHsnApply, gaHsnCheck, gaHsnDiscard, gaHsnDownload, gaHsnLookup, gaHsnStatus, gaHsnUploadOf } from '../ga-hsn-directory.js';

const r = Router();

// The book a path names. A book id is a whole number or the path names nothing at all.
function gaPathBook(req) {
  const id = gaIdOf(req.params.bookId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}
// The book a lookup is asked for, ?book=<id>.
function gaQueryBook(req) {
  const id = gaIdOf(req.query.book);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book' });
  return id;
}
// The load a path names: a whole number, or nothing there.
function gaPathLoad(req) {
  const id = gaIdOf(req.params.loadId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}
const gaActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

r.get('/general-accounting/hsn-directory', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req);
    await gaRequire(req, 'view', bookId);
    const limit = gaIdOf(req.query.limit);
    res.json(await gaHsnLookup(q, typeof req.query.q === 'string' ? req.query.q : '', limit == null ? {} : { limit }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/hsn-directory', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaHsnStatus(q, { bookId }));
  } catch (e) { next(gaMapDbError(e)); }
});

// GSTN's public file, downloaded now with no transaction open (a plain GET: nothing is sent), then checked and recorded in one.
r.post('/general-accounting/books/:bookId/hsn-directory/check', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    const file = await gaHsnDownload();
    res.json(await tx((qc, oc) => gaHsnCheck(qc, oc, { bookId, actor: gaActor(req, grant), file: { ...file, source: 'download' } })));
  } catch (e) { next(gaMapDbError(e)); }
});

// The same file, downloaded by the person from the GST portal: the way round a server that cannot reach GSTN.
r.post('/general-accounting/books/:bookId/hsn-directory/upload', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    const file = gaHsnUploadOf(gaBodyOf(req.body));
    res.json(await tx((qc, oc) => gaHsnCheck(qc, oc, { bookId, actor: gaActor(req, grant), file })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/hsn-directory/loads/:loadId/apply', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    const loadId = gaPathLoad(req);
    res.json(await tx((qc, oc) => gaHsnApply(qc, oc, { bookId, actor: gaActor(req, grant), loadId })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/hsn-directory/loads/:loadId/discard', async (req, res, next) => {
  try {
    const bookId = gaPathBook(req);
    const grant = await gaRequire(req, 'compliance', bookId);
    const loadId = gaPathLoad(req);
    const body = gaBodyOf(req.body ?? {});
    res.json(await tx((qc, oc) => gaHsnDiscard(qc, oc, { bookId, actor: gaActor(req, grant), loadId, reason: body.reason ?? null })));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
