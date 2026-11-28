// General Accounting — Fixed assets: register, depreciation and disposal.
// The router of the S10 slice (master design rows B39–B41, docs/superpowers/specs/2026-11-20-general-accounting-MASTER-design.md), and only
// that slice adds routes to it. Mounted in app.js after the General Accounting routers, behind requireAuth and moduleGate.
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a transaction, does
// its work in tx((qc, oc) => …) with the logic in server/src/ga-assets.js, audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// None of them mints a number: a depreciation run and a disposal make DRAFT journals, which post through the voucher routes
// (submit, approve), so nothing here belongs in client/src/lib/writeOnce.js MINTING_POSTS. A double-click of a run or a
// disposal is answered by its save key (client_key) and by the source key of its journal.
//
//   view        GET   the register, a category list, one asset, additions, runs and a run, a run's or a disposal's preview,
//                     disposals, the book schedule, additions and disposals, the income-tax block schedule and its openings
//   ledger      POST / PUT  categories (the book's depreciation policy and the ledgers it posts to)
//   enter       POST / PUT / DELETE  assets, transfers, runs, disposals
//   compliance  PUT / DELETE  income-tax block openings
//   rule_propose  POST  the IN.ITDEP rules proposed to the registry (reviewed there by a second person)
//   view + export  POST  an export of a report, audited
// Every route refuses a grant limited to some departments (gaRequire's default): the register is the whole book's.
import { Router } from 'express';
import { tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import {
  gaAssetMovements, gaAssetSchedule, gaAssetView, gaAssetsRowBook, gaAuditAssetExport, gaCreateAsset, gaCreateAssetCategory, gaCreateDisposal,
  gaCreateRun, gaDeleteAsset, gaDeleteItOpening, gaItSchedule, gaListAdditions, gaListAssetCategories, gaListAssets, gaListDisposals,
  gaListItOpenings, gaListRuns, gaPreviewDisposal, gaPreviewRun, gaProposeItDepRules, gaRunView, gaSaveItOpening, gaTransferAsset,
  gaUpdateAsset, gaUpdateAssetCategory,
} from '../ga-assets.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}

// The book a write names in its body, or a read in its query (?book=<id>).
function gaBodyBook(body) {
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book_id' });
  return bookId;
}
function gaQueryBook(query) {
  const bookId = gaIdOf(query?.book);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book' });
  return bookId;
}

// Who is acting, with the roles the grant on the book gives (the voucher engine reads them).
const gaActorOf = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

// ── Categories ────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/assets/categories', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ categories: await gaListAssetCategories(bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/assets/categories', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ category: await tx((qc, oc) => gaCreateAssetCategory(qc, oc, bookId, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/assets/categories/:id(\\d+)', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'category', req.params.id, 'ledger');
    const body = gaBodyOf(req);
    res.json({ category: await tx((qc, oc) => gaUpdateAssetCategory(qc, oc, id, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The register ──────────────────────────────────────────────────────────────────────────────────────────────────

// Every asset of the book as at ?as_at (today when left out), with the register set against the ledgers.
r.get('/general-accounting/assets', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListAssets(bookId, { as_at: req.query.as_at }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/assets', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json({ asset: await tx((qc, oc) => gaCreateAsset(qc, oc, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The posted debits on fixed-asset ledgers, ?from to ?to, with what the register draws from each: the additions to register.
r.get('/general-accounting/assets/additions', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListAdditions(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/assets/:id(\\d+)', async (req, res, next) => {
  try {
    const { id } = await gaAssetsRowBook(req, 'asset', req.params.id, 'view');
    res.json(await gaAssetView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/assets/:id(\\d+)', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'asset', req.params.id, 'enter');
    const body = gaBodyOf(req);
    res.json({ asset: await tx((qc, oc) => gaUpdateAsset(qc, oc, id, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.delete('/general-accounting/assets/:id(\\d+)', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'asset', req.params.id, 'enter');
    res.json(await tx((qc, oc) => gaDeleteAsset(qc, oc, id, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A move to another location or department from a day on (body: { transfer_date, to_location, to_dims, reason }).
r.post('/general-accounting/assets/:id(\\d+)/transfers', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'asset', req.params.id, 'enter');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaTransferAsset(qc, oc, id, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Disposals ─────────────────────────────────────────────────────────────────────────────────────────────────────

// What a disposal would post (?disposal_date, ?kind, ?proceeds_paise, ?proceeds_ledger_id, ?gain_ledger_id, ?loss_ledger_id), and what
// would refuse it: a read, nothing is written.
r.get('/general-accounting/assets/:id(\\d+)/disposal-preview', async (req, res, next) => {
  try {
    const { id } = await gaAssetsRowBook(req, 'asset', req.params.id, 'view');
    res.json(await gaPreviewDisposal(id, req.query));
  } catch (e) { next(gaMapDbError(e)); }
});

// Record a sale or discard: a draft journal for its profit or loss (body: { disposal_date, kind, proceeds_paise, proceeds_ledger_id,
// gain_ledger_id, loss_ledger_id, reason, client_key }).
r.post('/general-accounting/assets/:id(\\d+)/disposals', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'asset', req.params.id, 'enter');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaCreateDisposal(qc, oc, id, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/assets/disposals', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ disposals: await gaListDisposals(bookId, { from: req.query.from, to: req.query.to }) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Book depreciation runs ────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/assets/runs', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ runs: await gaListRuns(bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

// What a run for ?from to ?to would charge: the assets, the journal, the warnings, and the run already made for the period.
r.get('/general-accounting/assets/runs/preview', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPreviewRun(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/assets/runs/:id(\\d+)', async (req, res, next) => {
  try {
    const { id } = await gaAssetsRowBook(req, 'run', req.params.id, 'view');
    res.json(await gaRunView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Make the run (body: { book_id, from, to, client_key }): one draft journal for the period, idempotent by period and by save key.
r.post('/general-accounting/assets/runs', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaCreateRun(qc, oc, body, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Reports ───────────────────────────────────────────────────────────────────────────────────────────────────────

// The book depreciation schedule, ?from to ?to: gross block, depreciation and net block per asset and per category.
r.get('/general-accounting/assets/reports/schedule', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaAssetSchedule(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Additions bought and disposals made, ?from to ?to.
r.get('/general-accounting/assets/reports/movements', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaAssetMovements(bookId, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

// An export or print of one of these reports, put on record (body: { book_id, report, format, rows }). The file is made in the browser
// from rows this login may already read; the grant's export flag decides whether it may.
r.post('/general-accounting/assets/exports/audit', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'view', bookId);
    if (grant.can_export !== true) throw gaError(403, 'GA_FORBIDDEN', "This login's grant on these books doesn't include exports. Ask the MD.");
    res.json(await tx(qc => gaAuditAssetExport(qc, { bookId, report: body.report, format: body.format, rows: body.rows, params: body.params }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Income tax ────────────────────────────────────────────────────────────────────────────────────────────────────

// The block schedule for ?year (2026-27; the current tax year when left out): a report, never a journal.
r.get('/general-accounting/assets/tax/schedule', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaItSchedule(bookId, { year: req.query.year }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/assets/tax/openings', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ openings: await gaListItOpenings(bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

// A block's written-down value as at the start of a tax year (body: { book_id, block_key, tax_year, opening_wdv_paise, source_note }).
r.put('/general-accounting/assets/tax/openings', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json({ opening: await tx((qc, oc) => gaSaveItOpening(qc, oc, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.delete('/general-accounting/assets/tax/openings/:id(\\d+)', async (req, res, next) => {
  try {
    const { id, grant } = await gaAssetsRowBook(req, 'opening', req.params.id, 'compliance');
    res.json(await tx((qc, oc) => gaDeleteItOpening(qc, oc, id, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// The income-tax depreciation rules (IN.ITDEP.*) this book does not hold yet, proposed to the registry with their sources (body:
// { book_id }). They drive nothing until a second person reviews them in Compliance → Rules.
r.post('/general-accounting/assets/tax/rules/propose', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBodyBook(body);
    const grant = await gaRequire(req, 'rule_propose', bookId);
    res.json(await tx((qc, oc) => gaProposeItDepRules(qc, oc, bookId, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
