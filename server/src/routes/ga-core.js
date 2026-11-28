// General Accounting — Core: numbering series, year-end close, feature switches and consolidation.
// The router of the S8 slice (master design rows B4, B23, C1, docs/superpowers/specs/2026-11-20-general-accounting-MASTER-design.md), and only
// that slice adds routes to it. Mounted in app.js after the General Accounting routers, behind requireAuth and moduleGate.
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a transaction, does
// its work in tx((qc, oc) => …) with the logic in server/src/ga-numbering.js, ga-features.js, ga-yearend.js, ga-consolidation.js,
// audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// None of them mints a number: a series is set here and used when a voucher posts (ga-vouchers.js gaPostLocked); the closing journals
// are drafts, submitted and approved through the vouchers' own routes. So none is in client/src/lib/writeOnce.js MINTING_POSTS.
//
//   GET  /general-accounting/books/:bookId/numbering?year            view     the year's series, type by type, with the next number
//   POST /general-accounting/numbering-series                         admin    set a series (body: book_id, year_id, voucher_type, …)
//   POST /general-accounting/numbering-series/:id/remove              admin    remove one, with a reason (back to the default)
//   GET  /general-accounting/numbering-switch?book=                   view     the switch from Tally: its date and the three series
//   PUT  /general-accounting/numbering-switch                         admin    make it: the first of a month and the three series together
//   POST /general-accounting/books/:bookId/numbering/carry            admin    carry a year's series into the next
//   GET  /general-accounting/books/:bookId/features                   view     the book's switches
//   PUT  /general-accounting/books/:bookId/features                   admin    switch some (body: { features: { key: bool } })
//   GET  /general-accounting/books/:bookId/year-end?year              view     the checklist, closing journals, proof
//   POST /general-accounting/books/:bookId/year-end/closing           enter    draft the closing journals (body: year_id, capital_ledger_id)
//   POST /general-accounting/books/:bookId/year-end/lock              approve  lock the year's months (body: year_id)
//   POST /general-accounting/books/:bookId/year-end/next-year         admin    set up the next year and carry its numbering (body: year_id)
//   GET  /general-accounting/consolidation?from&to                    view     the consolidated statements of every book the login reads
//   POST /general-accounting/consolidation/adjustments                enter    an elimination adjustment (enter on every book it names)
//   POST /general-accounting/consolidation/adjustments/:id/void       enter    void one, with a reason (enter on every book it names)
//   POST /general-accounting/consolidation/export                     view     the view as Excel or CSV (export on every book), or a print, recorded
// A grant limited to some departments (design §7) is refused by every one of them (gaRequire's default): these answer about whole books.
import { Router } from 'express';
import { one, q, tx } from '../db.js';
import { gaBookIdsFor, gaGrantsFor, gaRequire } from '../ga-access.js';
import { gaAudit } from '../ga-audit.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaCarrySeries, gaDeleteSeries, gaNumberingView, gaSaveSeries, gaSaveSwitch, gaSwitchView } from '../ga-numbering.js';
import { gaFeaturesView, gaSetFeatures } from '../ga-features.js';
import { gaDraftClosing, gaLockYear, gaOpenNextYear, gaYearEndView } from '../ga-yearend.js';
import {
  gaAdjustmentBodyBooks, gaAdjustmentBooks, gaConsolidated, gaConsolidationSheets, gaCreateAdjustment, gaVoidAdjustment,
} from '../ga-consolidation.js';
import { gaCsv, gaXlsx } from '../ga-reports-ext-export.js';

const r = Router();

// The book a path names. A book id is a whole number or the path names nothing at all.
function gaBookParam(req) {
  const id = gaIdOf(req.params.bookId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  return id;
}

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}

// Who is acting, with the roles of the grant the route resolved (gaCreateTaxedDraft and the month moves read them).
const gaActorOf = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant?.roles ?? [] });

// ── Numbering series (Setup › Numbering, master design row B4) ──────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/numbering', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaNumberingView(bookId, { year: req.query.year }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/numbering-series', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaIdOf(body.book_id);
    if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book the series is for.', { field: 'book_id' });
    const grant = await gaRequire(req, 'admin', bookId);
    res.json(await tx((qc, oc) => gaSaveSeries(qc, oc, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/numbering-switch', async (req, res, next) => {
  try {
    const bookId = gaIdOf(req.query.book);
    if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book.', { field: 'book' });
    await gaRequire(req, 'view', bookId);
    res.json(await gaSwitchView(q, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/numbering-switch', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaIdOf(body.book_id);
    if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book the switch is for.', { field: 'book_id' });
    const grant = await gaRequire(req, 'admin', bookId);
    res.json(await tx((qc, oc) => gaSaveSwitch(qc, oc, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/numbering-series/:id/remove', async (req, res, next) => {
  try {
    const id = gaIdOf(req.params.id);
    if (id == null) throw gaError(404, 'GA_NOT_FOUND');
    const row = await one('SELECT book_id FROM ga_number_series WHERE id = $1', [id]);
    const grant = await gaRequire(req, 'admin', row?.book_id);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaDeleteSeries(qc, oc, id, gaActorOf(req, grant), { reason: body.reason })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/numbering/carry', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'admin', bookId);
    const body = gaBodyOf(req);
    const fromYearId = gaIdOf(body.from_year_id);
    const toYearId = gaIdOf(body.to_year_id);
    if (fromYearId == null || toYearId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which year to carry from, and which to carry into.', { field: 'from_year_id' });
    res.json(await tx((qc, oc) => gaCarrySeries(qc, oc, { bookId, fromYearId, toYearId }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Feature switches (Setup › Features, Tally's F11; master design row C1) ──────────────────────────────────────────

r.get('/general-accounting/books/:bookId/features', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaFeaturesView(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/books/:bookId/features', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'admin', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaSetFeatures(qc, oc, bookId, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Year-end close (Setup › Year-end, master design row B23) ────────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/year-end', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaYearEndView(bookId, { year: req.query.year }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/year-end/closing', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaDraftClosing(qc, oc, { bookId, yearId: body.year_id, capitalLedgerId: body.capital_ledger_id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/year-end/lock', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'approve', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaLockYear(qc, oc, { bookId, yearId: body.year_id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/year-end/next-year', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'admin', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaOpenNextYear(qc, oc, { bookId, yearId: body.year_id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Consolidation (Reports › Consolidated, /general-accounting/consolidation; master design row C1) ─────────────────

// Every book the login may read, whole (a grant limited to some departments is not one of them). None: refused (403), as every General
// Accounting route refuses a login with no grant.
async function gaReadableBooks(req) {
  const ids = await gaBookIdsFor(req, 'view');
  if (!ids.length) throw gaError(403, 'GA_FORBIDDEN');
  return ids;
}

r.get('/general-accounting/consolidation', async (req, res, next) => {
  try {
    const ids = await gaReadableBooks(req);
    res.json(await gaConsolidated(ids, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/consolidation/adjustments', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const named = gaAdjustmentBodyBooks(body);
    let grant = null;
    for (const bookId of named) grant = await gaRequire(req, 'enter', bookId);
    res.json({ adjustment: await tx((qc, oc) => gaCreateAdjustment(qc, oc, body, gaActorOf(req, grant), { allowed: named })) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/consolidation/adjustments/:id/void', async (req, res, next) => {
  try {
    const { id, bookIds } = await gaAdjustmentBooks(req.params.id);
    let grant = null;
    for (const bookId of bookIds) grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json({ adjustment: await tx((qc, oc) => gaVoidAdjustment(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The view as a file (body: { from, to, statement: all | tb | pl | bs, format: xlsx | csv }), or a print of the screen recorded
// (format: print). Every book in it must allow its grant to export; the export is recorded in each book's log.
const GA_CONS_FORMATS = ['xlsx', 'csv', 'print'];
const GA_CONS_STATEMENTS = ['all', 'tb', 'pl', 'bs'];
r.post('/general-accounting/consolidation/export', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const format = body.format ?? 'xlsx';
    if (!GA_CONS_FORMATS.includes(format)) throw gaError(400, 'GA_BAD_INPUT', 'format is xlsx, csv or print.', { field: 'format' });
    const statement = body.statement ?? 'all';
    if (!GA_CONS_STATEMENTS.includes(statement)) throw gaError(400, 'GA_BAD_INPUT', 'statement is all, tb, pl or bs.', { field: 'statement' });
    const grants = await gaGrantsFor(req, 'view');
    if (!grants.length) throw gaError(403, 'GA_FORBIDDEN');
    const barred = grants.filter(([, g]) => g.can_export !== true);
    if (barred.length) throw gaError(403, 'GA_FORBIDDEN', "This login may not export one of the books in the consolidated view, so the view can't be exported. Ask the MD.");
    const view = await gaConsolidated(grants.map(([id]) => id), { from: body.from, to: body.to });
    const sheets = gaConsolidationSheets(view, statement);
    const rows = sheets.reduce((n, s) => n + s.rows.length, 0);
    const name = `Consolidated-${view.from}-to-${view.to}.${format === 'print' ? 'pdf' : format}`;
    await tx(async qc => {
      for (const b of view.books) {
        await gaAudit(qc, {
          bookId: b.id, entity: 'report', action: 'export', userId: req.user.id, userName: req.user.name, source: 'ui',
          after: { report: 'consolidated', format, params: { from: view.from, to: view.to, statement }, rows, file: format === 'print' ? null : name },
        });
      }
    });
    if (format === 'print') { res.json({ ok: true }); return; }
    const head = [view.label, `${view.books.map(b => `${b.code} ${b.name}`).join(' · ')}`, `${view.from} to ${view.to}`, `Exported by ${req.user.name}`];
    const file = format === 'csv' ? Buffer.from(gaCsv(sheets, head), 'utf8') : await gaXlsx(sheets, head, { creator: req.user.name });
    res.set('Content-Type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    res.set('Cache-Control', 'no-store');
    res.send(file);
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
