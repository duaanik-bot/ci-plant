// General Accounting — Reports, overview and exports: the financial statements, the overview, the audit pack and the book export.
// The router of the S6 slice (design 2026-11-20 §8.6), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-reports-ext*.js, audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// None of them mints a number: the closing-stock entry makes a DRAFT (gaCreateTaxedDraft), which is numbered only when it posts
// through the voucher routes. So none belongs in client/src/lib/writeOnce.js MINTING_POSTS.
//
//   Reads (view):  the profit and loss account, the balance sheet, the cash flow, the general ledger, the registers, the ratios, the
//                  columnar reports, the tax-audit exceptions, the cash-flow projection, the letterhead, a statement mapping, the
//                  closing-stock entries; the pending sales orders, the item-wise sales and purchase registers and the items waiting for
//                  the ERP (ga-trade-reports.js, own invoicing); the Overview and a login's saved views (both take a grant limited to some departments,
//                  design §7: the Overview answers within its scope, and a view is the login's own).
//   Writes:        saved views and Overview tiles (view: the login's own); a statement mapping (ledger) and its confirmation
//                  (approve); a closing-stock entry and its journal draft (enter).
//   Exports:       a report as CSV or Excel, a print or PDF recorded, the audit pack (audit) and the whole book as JSON (audit) —
//                  each only for a grant whose can_export allows it, each audited (action 'export') before the file goes out.
import { Router } from 'express';
import { tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import {
  gaBalanceSheet, gaCashFlow, gaColumnar, gaGeneralLedger, gaProfitLoss, gaRatios, gaRegister,
} from '../ga-reports-ext.js';
import { gaCashProjection, gaDimensionList, gaLetterhead, gaOverview, gaTaxAuditExceptions } from '../ga-reports-ext-desk.js';
import { gaItemRegisterReport, gaPendingOrdersReport, gaWaitingItemsReport } from '../ga-trade-reports.js';
import {
  gaClosingStockList, gaConfirmMapping, gaDeleteView, gaDraftClosingStock, gaListViews, gaMappingView, gaSaveMapping, gaSaveTiles,
  gaSaveView, gaUpdateView, gaViewBookOf,
} from '../ga-reports-ext-store.js';
import {
  GA_AUDIT_FORMATS, GA_EXPORT_REPORTS, gaAuditExport, gaAuditPack, gaBookExport, gaExportHistory, gaExportReport,
} from '../ga-reports-ext-export.js';

const r = Router();

// The book a read names, ?book=<id>. None, or one that cannot be a book, is a 400; whether the caller may read it is gaRequire's.
function gaQueryBook(query) {
  const bookId = gaIdOf(query.book);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this report is for.', { field: 'book' });
  return bookId;
}

// The JSON object a write was sent, and the book it names.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}
function gaBodyBook(body) {
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book_id' });
  return bookId;
}

const gaActorOf = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant?.roles ?? [] });

// An export is the grant's can_export flag (design §7), on top of the capability the route asks.
function gaMayExport(grant) {
  if (grant?.can_export !== true) throw gaError(403, 'GA_FORBIDDEN', "This login's access to these books doesn't include exporting. Ask the MD.");
}

// A file, sent as a download that no cache keeps.
function gaSendFile(res, file) {
  res.set('Content-Type', file.mime);
  res.set('Content-Disposition', `attachment; filename="${file.name.replace(/[^\x20-\x7e]|"/g, '_')}"`);
  res.set('Cache-Control', 'no-store');
  res.set('X-GA-Rows', String(file.rows ?? ''));
  res.send(file.body);
}

// ── The statements and reports ───────────────────────────────────────────────────────────────────────────────────

// The profit and loss account, ?from&to, ?format=tally|schedule3|icai_noncorp, ?compare=previous_period|previous_year, ?dim=<d>:<v>.
r.get('/general-accounting/reports/profit-loss', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaProfitLoss(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The balance sheet as at ?to, ?format, ?compare, ?dim. The current year's profit is carried to reserves.
r.get('/general-accounting/reports/balance-sheet', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaBalanceSheet(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The cash flow statement, ?from&to, ?method=direct|indirect, ?suggest=1 to use the groups' suggested classes.
r.get('/general-accounting/reports/cash-flow', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaCashFlow(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The general ledger: every ledger with its opening, entries and closing, ?from&to.
r.get('/general-accounting/reports/general-ledger', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaGeneralLedger(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

// A register: ?kind=day-book|sales|purchase|journal|credit-note|debit-note|receipt|payment|contra, ?from&to, ?type (day book only).
r.get('/general-accounting/reports/register', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaRegister(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The ratios of ?from&to, with the balance-sheet lines of ?template (the book's statement mapping).
r.get('/general-accounting/reports/ratios', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaRatios(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// Periods side by side: ?report=profit-loss|balance-sheet|trial-balance, ?cols=FROM:TO,… or ?mode=monthly&from&to, ?format, ?dim.
r.get('/general-accounting/reports/columnar', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaColumnar(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The tax-audit exception reports of ?from&to, each driven by an active IN.ITAUDIT.* rule ("rule not active" when there is none).
r.get('/general-accounting/reports/exceptions', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaTaxAuditExceptions(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The open sales orders' lines still to bill, as on ?as_on (today by default): ?party (a ledger id), ?item (<source>:<id>), ?overdue=1.
r.get('/general-accounting/reports/pending-orders', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPendingOrdersReport(bookId, {
      party: req.query.party, item: req.query.item, overdue: req.query.overdue === '1' || req.query.overdue === 'true', asOn: req.query.as_on,
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The item-wise register of ?side=sales|purchase from ?from to ?to, ?by=line|item|party|month.
r.get('/general-accounting/reports/item-register', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaItemRegisterReport(bookId, { side: req.query.side, from: req.query.from, to: req.query.to, by: req.query.by }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The lines waiting for their item in the ERP, from ?from to ?to, drafts included.
r.get('/general-accounting/reports/waiting-items', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaWaitingItemsReport(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The cash-flow projection from ?from (today by default), ?bucket=week|month, ?periods.
r.get('/general-accounting/reports/cash-projection', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaCashProjection(bookId, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// The letterhead of a printed page: the book's name, address, GSTIN and PAN. No figures, so a grant limited to some departments,
// which prints its Overview, may read it.
r.get('/general-accounting/reports/letterhead', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaLetterhead(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// The book's dimensions and their values, for a report's filter.
r.get('/general-accounting/reports/dimensions', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaDimensionList(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// The Overview as on ?on (the plant's today by default). A grant limited to some departments sees the figures of its lines only,
// and none of the whole-book tiles.
r.get('/general-accounting/overview', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaOverview(bookId, grant, req.user.id, { on: req.query.on }));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Saved views and the Overview's tiles (the login's own) ───────────────────────────────────────────────────────

r.get('/general-accounting/saved-views', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaListViews(bookId, req.user.id, req.query.report));
  } catch (e) { next(gaMapDbError(e)); }
});

// Save a view (body: { book_id, report, name, params, is_default }): a new one, or this login's view of that name replaced.
r.post('/general-accounting/saved-views', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json({ view: await tx((qc, oc) => gaSaveView(qc, oc, body, gaActorOf(req, grant), { bookId })) });
  } catch (e) { next(gaMapDbError(e)); }
});

// Rename a view, change its settings or make it the default (body: { name, params, is_default }). Another login's view is a 404.
r.put('/general-accounting/saved-views/:id', async (req, res, next) => {
  try {
    const bookId = await gaViewBookOf(req.params.id);
    if (bookId == null) throw gaError(404, 'GA_NOT_FOUND');
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    const body = gaBodyOf(req);
    res.json({ view: await tx((qc, oc) => gaUpdateView(qc, oc, req.params.id, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.delete('/general-accounting/saved-views/:id', async (req, res, next) => {
  try {
    const bookId = await gaViewBookOf(req.params.id);
    if (bookId == null) throw gaError(404, 'GA_NOT_FOUND');
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    await tx((qc, oc) => gaDeleteView(qc, oc, req.params.id, gaActorOf(req, grant)));
    res.json({ ok: true });
  } catch (e) { next(gaMapDbError(e)); }
});

// The Overview's tiles in the login's order (body: { book_id, tiles: [keys] }).
r.put('/general-accounting/overview/tiles', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json({ view: await tx((qc, oc) => gaSaveTiles(qc, oc, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Statement mappings ───────────────────────────────────────────────────────────────────────────────────────────

// A template's mapping for the book, ?template=schedule3|icai_noncorp: every group and ledger with its line and why, and who confirmed it.
r.get('/general-accounting/reports/mapping', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaMappingView(bookId, req.query.template));
  } catch (e) { next(gaMapDbError(e)); }
});

// Move groups and ledgers to other lines (body: { book_id, template, overrides }): the accountant's, like the chart of accounts. A change
// unconfirms the mapping.
r.put('/general-accounting/reports/mapping', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'ledger', bookId);
    await tx((qc, oc) => gaSaveMapping(qc, oc, body, gaActorOf(req, grant)));
    res.json(await gaMappingView(bookId, body.template));
  } catch (e) { next(gaMapDbError(e)); }
});

// Confirm the mapping as it stands (body: { book_id, template, note }): an Approver's, with a note of who it was reviewed with.
r.post('/general-accounting/reports/mapping/confirm', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'approve', bookId);
    await tx((qc, oc) => gaConfirmMapping(qc, oc, body, gaActorOf(req, grant)));
    res.json(await gaMappingView(bookId, body.template));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Closing stock ────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/closing-stock', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaClosingStockList(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// Enter the closing stock as at a day (body: { book_id, as_on, amount_paise, stock_ledger_id, change_ledger_id, basis, notes,
// client_key }): recorded, and the journal that brings the stock ledger to it drafted. The draft is submitted from its voucher.
r.post('/general-accounting/closing-stock', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaDraftClosingStock(qc, oc, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Exports ──────────────────────────────────────────────────────────────────────────────────────────────────────

// A report as a file (body: { book_id, report, format: csv|xlsx, params: the report's query }). Audited before it is sent.
r.post('/general-accounting/exports/report', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'view', bookId);
    gaMayExport(grant);
    gaSendFile(res, await gaExportReport(bookId, { report: body.report, format: body.format, params: body.params ?? {} }, gaActorOf(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// A report printed or saved as PDF by the browser, recorded (body: { book_id, report, format: print|pdf, params }). The Overview may
// be printed by a grant limited to some departments: what it prints is its own scope.
r.post('/general-accounting/exports/audit', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const report = typeof body.report === 'string' ? body.report : '';
    if (report !== 'overview' && !Object.prototype.hasOwnProperty.call(GA_EXPORT_REPORTS, report)) {
      throw gaError(400, 'GA_BAD_INPUT', 'Say which report was printed.', { field: 'report' });
    }
    if (!GA_AUDIT_FORMATS.includes(body.format)) throw gaError(400, 'GA_BAD_INPUT', 'format is print or pdf.', { field: 'format' });
    const grant = await gaRequire(req, 'view', bookId, { scoped: report === 'overview' ? 'allow' : 'refuse' });
    gaMayExport(grant);
    const params = body.params !== null && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    await gaAuditExport({ bookId, actor: gaActorOf(req, grant), report, format: body.format, params, rows: Number.isSafeInteger(body.rows) ? body.rows : null });
    res.json({ ok: true });
  } catch (e) { next(gaMapDbError(e)); }
});

// The audit pack of a period (body: { book_id, from, to }): one workbook for the auditor.
r.post('/general-accounting/exports/audit-pack', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'audit', bookId);
    gaMayExport(grant);
    gaSendFile(res, await gaAuditPack(bookId, { from: body.from, to: body.to }, gaActorOf(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// The whole book as JSON (body: { book_id, include_files }): every ga_* row of the book, in one snapshot.
r.post('/general-accounting/exports/book', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'audit', bookId);
    gaMayExport(grant);
    gaSendFile(res, await gaBookExport(bookId, { include_files: body.include_files === true }, gaActorOf(req, grant)));
  } catch (e) { next(gaMapDbError(e)); }
});

// The book's exports, newest first: who took what, when.
r.get('/general-accounting/exports/history', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'audit', bookId);
    res.json(await gaExportHistory(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
