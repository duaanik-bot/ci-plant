// General Accounting — Shell: the Gateway's Attention strip and the global search (master design 2026-11-20 §3, §5, §6; S9).
// The router of the S9 slice, and only that slice adds routes to it. Mounted in app.js after the General Accounting routers, behind
// requireAuth and moduleGate.
//
//   GET /general-accounting/books/:bookId/attention?on=YYYY-MM-DD   what needs this login in the book, as on a day (the Gateway's
//                                                                   current date, F2; today at the plant when none is given)
//   GET /general-accounting/search?book=&q=&limit=                  ledgers and parties, vouchers, bills and documents that match
//   GET /general-accounting/books/:bookId/gateway-charts?on=&from=  the Gateway's charts: sales, purchases, profit and cash and bank
//                                                                   by month, and both ageings (ga-gateway.js)
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it touches anything, and ends
//   catch (e) { next(gaMapDbError(e)); }
// All three routes only read, so, like the module's other read routes, they read through the pool and not inside a transaction: a plain
// read is what lets the response say which tables it was built from (data-tables.js), so the browser's copy holds until one of them
// changes. The logic is in server/src/ga-search.js and ga-gateway.js. None writes, so none is audited, and none mints a number (nothing
// for client/src/lib/writeOnce.js MINTING_POSTS).
//
// All three take a grant limited to some departments (gaRequire's { scoped: 'allow' }, design §7) and answer within its scope: a
// department head's Gateway shows its own drafts and tasks and the vouchers of its departments, and its search finds only those
// vouchers and the bills and documents tied to them (ga-search.js says how).
import { Router } from 'express';
import { q } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaGatewayCharts, gaGatewayRange } from '../ga-gateway.js';
import { gaAttention, gaAttentionDay, gaSearch, gaSearchLimit, gaSearchTerms } from '../ga-search.js';

const r = Router();

// The book a path names. A book id is a whole number or the path names nothing at all.
function gaBookParam(req) {
  const id = gaIdOf(req.params.bookId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}

// The Gateway's strip. `on` is read before the grant is asked for, so a malformed date is a 400 whoever asks.
r.get('/general-accounting/books/:bookId/attention', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const on = gaAttentionDay(req.query.on);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaAttention(q, { bookId, grant, userId: req.user.id, on }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Alt+F, and the records half of Alt+G / Ctrl+G. The search text and the limit are read first, then the grant on the book named.
r.get('/general-accounting/search', async (req, res, next) => {
  try {
    const bookId = gaIdOf(req.query.book);
    if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'book must be a book id.', { field: 'book' });
    gaSearchTerms(req.query.q);
    gaSearchLimit(req.query.limit);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaSearch(q, { bookId, grant, text: req.query.q, limit: req.query.limit }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The Gateway's charts. The days are read before the grant is asked for, so a malformed one is a 400 whoever asks; a grant limited to
// some departments is answered { available: false } (the charts cover the whole book), never refused.
r.get('/general-accounting/books/:bookId/gateway-charts', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const range = gaGatewayRange({ on: req.query.on, from: req.query.from });
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaGatewayCharts(bookId, grant, { on: range.on, from: range.from }));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
