// General Accounting — Integrations and automation: the ERP sources, posting rules, previews and runs.
// The router of the S4 slice (design 2026-11-20 §8.4), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-integrations.js, audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// A route that mints a number is listed in client/src/lib/writeOnce.js MINTING_POSTS at integration (a wiring request): here
// that is the run (POST …/integrations/run, which can post vouchers) and the reversal of a link (POST …/links/:id/reverse).
//
//   GET  /general-accounting/integrations/sources?book=                  view       the sources, their rules, counts and last runs
//   GET  /general-accounting/integrations/rule?book=&source_type=        view       one source's rule editor (rule, versions, problems)
//   PUT  /general-accounting/integrations/rules                          integrate  make or change a rule (post mode, auto limit and a
//                                                                                    confirmed valuation: an Admin's too)
//   GET  /general-accounting/integrations/dimensions?book=               view       the dimensions a rule may tag its lines with
//   POST /general-accounting/integrations/preview                        integrate  a dry run (writes one integration-run row)
//   POST /general-accounting/integrations/run                            integrate  a run, or a retry of the documents named
//   GET  /general-accounting/integrations/links?book=&…                  view       the document register, or its exceptions
//   POST /general-accounting/integrations/links/:id/reverse              integrate + enter   reverse a changed or deleted document's entry
//   POST /general-accounting/integrations/links/:id/accept               integrate  keep the entry as it is (with a reason)
//   POST /general-accounting/integrations/links/:id/ignore               integrate  don't post a failed or waiting document (reason)
//   POST /general-accounting/integrations/links/:id/discard              integrate  discard the draft of a changed or deleted document
//   GET  /general-accounting/integrations/runs?book=&source_type=&kind=  view       runs and previews
//   GET  /general-accounting/integrations/runs/:id                       view       one run, document by document
//   GET  /general-accounting/integrations/summary?book=                  view       exception counts, for the Overview and the Gateway
//   GET  /general-accounting/vouchers/:id/source                         view (scoped)   the ERP document behind a voucher
// Every route refuses a grant limited to some departments (gaRequire's default), but the last, which answers for a voucher the
// scoped login may see (a line tagged with one of its values), as the voucher view does.
import { Router } from 'express';
import { one, tx } from '../db.js';
import { gaIsScoped, gaRequire, gaSeenBookOf } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaCan } from '../ga-rules.js';
import {
  gaIntAcceptLink, gaIntDimensions, gaIntDiscardLink, gaIntIgnoreLink, gaIntLinkBookOf, gaIntLinks, gaIntPreview, gaIntReverseLink,
  gaIntRuleView, gaIntRun, gaIntRunBookOf, gaIntRuns, gaIntRunView, gaIntSaveRule, gaIntSources, gaIntSummary, gaIntVoucherSource,
} from '../ga-integrations.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}
// The book a write names in its body, or a request names in its query (?book=).
function gaBookIn(value, field) {
  const bookId = gaIdOf(value);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field });
  return bookId;
}
const gaActorOf = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

// The book of a link or a run a path names, and the caller's grant on it; a row that is not there is a 404.
async function gaRowGrant(req, which, cap) {
  const found = which === 'link' ? await gaIntLinkBookOf(req.params.id) : await gaIntRunBookOf(req.params.id);
  if (!found) throw gaError(404, 'GA_NOT_FOUND');
  return { id: found.id, bookId: found.bookId, grant: await gaRequire(req, cap, found.bookId) };
}

r.get('/general-accounting/integrations/sources', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntSources(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/integrations/rule', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntRuleView(bookId, req.query.source_type));
  } catch (e) { next(gaMapDbError(e)); }
});

// Make or change a book's rule for a source (body: { book_id, source_type, version, name, enabled, mode, auto_limit_paise, post_from,
// default_dims, mapping, notes, reason, confirm_valuation }). Integrate is enough for the mapping; the post mode, its auto limit and a
// confirmed valuation are an Admin's too (ga-integrations.js gaIntSaveRule says which).
r.put('/general-accounting/integrations/rules', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'integrate', bookId);
    const isAdmin = gaCan(grant.roles, 'admin');
    res.json(await tx((qc, oc) => gaIntSaveRule(qc, oc, body, gaActorOf(req, grant), { isAdmin })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/integrations/dimensions', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntDimensions(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// A dry run (body: { book_id, source_type, from, to }): every document of the period and what a run would do with it. It writes one
// integration-run row (kind 'preview') and nothing else.
r.post('/general-accounting/integrations/preview', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'integrate', bookId);
    res.json(await gaIntPreview({ bookId, sourceType: body.source_type, from: body.from, to: body.to, actor: gaActorOf(req, grant) }));
  } catch (e) { next(gaMapDbError(e)); }
});

// A run (body: { book_id, source_type, from, to } for the period, or source_ids: [...] for the documents named: a retry, a review pick,
// "post it again"). Each document is its own transaction; the run can post, and so mint, which is why it is a MINTING_POSTS route.
r.post('/general-accounting/integrations/run', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'integrate', bookId);
    res.json(await gaIntRun({
      bookId, sourceType: body.source_type, from: body.from, to: body.to, sourceIds: body.source_ids ?? null, actor: gaActorOf(req, grant),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The document register (?book, ?source_type, ?status, ?q), or only the open exceptions (?exceptions=1), each with what this login may do.
r.get('/general-accounting/integrations/links', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    const grant = await gaRequire(req, 'view', bookId);
    res.json(await gaIntLinks(bookId, {
      sourceType: req.query.source_type || null, status: req.query.status || null, exceptions: ['1', 'true'].includes(req.query.exceptions),
      search: req.query.q ?? null, roles: grant.roles, userId: req.user.id,
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Reverse the entry of a document changed or deleted at the ERP (body: { reason, date }): the normal reversal, under the book's
// reversal rule. It can post, and so mint (MINTING_POSTS).
r.post('/general-accounting/integrations/links/:id/reverse', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'link', 'integrate');
    if (!gaCan(grant.roles, 'enter')) throw gaError(403, 'GA_FORBIDDEN', 'Reversing an entry needs the right to enter vouchers in this book.');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaIntReverseLink(qc, oc, id, gaActorOf(req, grant), { reason: body.reason, date: body.date })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/integrations/links/:id/accept', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'link', 'integrate');
    const body = gaBodyOf(req);
    res.json({ link: await tx((qc, oc) => gaIntAcceptLink(qc, oc, id, gaActorOf(req, grant), { reason: body.reason })) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/integrations/links/:id/ignore', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'link', 'integrate');
    const body = gaBodyOf(req);
    res.json({ link: await tx((qc, oc) => gaIntIgnoreLink(qc, oc, id, gaActorOf(req, grant), { reason: body.reason })) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/integrations/links/:id/discard', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'link', 'integrate');
    const isAdmin = gaCan(grant.roles, 'admin');
    res.json({ link: await tx((qc, oc) => gaIntDiscardLink(qc, oc, id, gaActorOf(req, grant), { isAdmin })) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/integrations/runs', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntRuns(bookId, { sourceType: req.query.source_type || null, kind: req.query.kind || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/integrations/runs/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'run', 'view');
    res.json(await gaIntRunView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/integrations/summary', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntSummary(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// The ERP document a voucher was posted from (S6's drill-through, master §8.8): { source_type, source_id, label, url, module, doc_ref,
// link }. A voucher the caller cannot see is a 404, as the voucher view answers; a grant limited to some departments sees one of its
// own (a line tagged with one of its values).
r.get('/general-accounting/vouchers/:id/source', async (req, res, next) => {
  try {
    const id = gaIdOf(req.params.id);
    const bookId = await gaSeenBookOf('voucher', id, req, { scoped: 'allow' });
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    if (gaIsScoped(grant)) {
      const seen = await one(
        `SELECT EXISTS (SELECT 1 FROM ga_voucher_lines l CROSS JOIN LATERAL jsonb_each_text(l.dims) d
                         WHERE l.voucher_id = $1 AND d.value = ANY($2::text[])) AS seen`, [id, grant.scope.dimension_values.map(String)]);
      if (!seen.seen) throw gaError(404, 'GA_NOT_FOUND');
    }
    const voucher = await one('SELECT id, book_id, source_type, source_id, source_key, reversal_of_id FROM ga_vouchers WHERE id = $1', [id]);
    res.json(await gaIntVoucherSource(voucher));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
