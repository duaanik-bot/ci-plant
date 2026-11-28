// General Accounting — Assisted entry and migration: the document inbox, and the Tally and spreadsheet migration.
// The router of the S7b slice (design 2026-11-20 §8.8), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-intake.js and ga-migration.js, audits every write,
// and ends
//   catch (e) { next(gaMapDbError(e)); }
// Every path is under /general-accounting/intake/… or /general-accounting/migration/…, the families app.js gives 25 MB of JSON (a
// document travels as base64; a year's Day Book as parsed rows). No route takes a grant limited to some departments (gaRequire's
// default): the inbox and the migration are the whole book's.
//
//   Inbox                                                                           capability
//   GET    /general-accounting/intake/documents?book=&view=&kind=&q=                 view
//   POST   /general-accounting/intake/documents                                      collaborate (upload)
//   GET    /general-accounting/intake/documents/:id                                  view
//   GET    /general-accounting/intake/documents/:id/file                             view
//   GET    /general-accounting/intake/documents/:id/duplicates?party_gstin=…         view
//   PUT    /general-accounting/intake/documents/:id/extraction                       enter
//   POST   /general-accounting/intake/documents/:id/preview                          view (writes nothing: the draft as it would be)
//   POST   /general-accounting/intake/documents/:id/draft                            enter (a draft: it mints nothing)
//   POST   /general-accounting/intake/documents/:id/reject | /restore                enter
//   Migration
//   GET    /general-accounting/migration/imports?book=                               view
//   POST   /general-accounting/migration/imports                                     import
//   GET    /general-accounting/migration/imports/:id                                 view
//   GET    /general-accounting/migration/imports/:id/rows/:rowId                     view
//   PUT    /general-accounting/migration/imports/:id/mapping                         import
//   POST   /general-accounting/migration/imports/:id/check                           import
//   POST   /general-accounting/migration/imports/:id/commit                          import (+ approve for vouchers: it posts; MINTS)
//   POST   /general-accounting/migration/imports/:id/openings                        import
//   POST   /general-accounting/migration/imports/:id/discard                         import
//   GET    /general-accounting/migration/maps?book=                                  view
//   DELETE /general-accounting/migration/maps/:id                                    import
//   GET    /general-accounting/migration/items?book=&show=                           view   (Migration › Items: Tally's stock items, their choices)
//   PUT    /general-accounting/migration/items/choice                                import
//   POST   /general-accounting/migration/items/confirm                               import
//   GET    /general-accounting/migration/additions?book=&download=                   view   (the ERP additions list, R19)
//   POST   /general-accounting/migration/additions/results                           import (the ERP-side loader's result file)
//   PUT    /general-accounting/migration/parties/choice                              import (a Tally party's link, add, ledger lines or none)
// The commit posts vouchers, so it is a minting route: it belongs in client/src/lib/writeOnce.js MINTING_POSTS (a wiring request).
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaCan } from '../ga-rules.js';
import {
  gaIntakeDocumentOf, gaIntakeDuplicates, gaIntakeFile, gaIntakeList, gaIntakeMakeDraft, gaIntakePreview, gaIntakeReject, gaIntakeRestore,
  gaIntakeSaveExtraction, gaIntakeUpload, gaIntakeView,
} from '../ga-intake.js';
import {
  GA_MIG_COMMIT, gaMigCommitDone, gaMigCommitRow, gaMigCreateImport, gaMigDiscard, gaMigFailRow, gaMigForgetMap, gaMigImportOf,
  gaMigList, gaMigMapBookOf, gaMigMaps, gaMigPendingRows, gaMigRevalidate, gaMigRowView, gaMigSaveMapping, gaMigSendOpenings, gaMigView,
} from '../ga-migration.js';
import {
  gaMigAdditions, gaMigConfirmConfident, gaMigItemsView, gaMigSaveItemChoice, gaMigSavePartyChoice, gaMigTakeAdditionResults,
} from '../ga-mig-items.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBody(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}
const gaBookIn = (value, field) => {
  const id = gaIdOf(value);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field });
  return id;
};
const gaActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

// ── The inbox ────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/intake/documents', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaIntakeList(bookId, { view: req.query.view || 'review', kind: req.query.kind || null, search: req.query.q || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/intake/documents', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'collaborate', bookId);
    res.json(await tx((qc, oc) => gaIntakeUpload(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/intake/documents/:id', async (req, res, next) => {
  try {
    const { id } = await gaIntakeDocumentOf(req, req.params.id, 'view');
    res.json(await gaIntakeView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/intake/documents/:id/file', async (req, res, next) => {
  try {
    const { id } = await gaIntakeDocumentOf(req, req.params.id, 'view');
    const file = await gaIntakeFile(id);
    res.setHeader('Content-Type', file.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.file_name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(file.content);
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/intake/documents/:id/duplicates', async (req, res, next) => {
  try {
    const { id } = await gaIntakeDocumentOf(req, req.params.id, 'view');
    const doc = (await q('SELECT id, book_id, sha256, extracted, voucher_id FROM ga_documents WHERE id = $1', [id]))[0];
    const n = v => (v == null || v === '' ? undefined : v);
    const paise = v => (v == null || v === '' ? undefined : (/^[0-9]{1,15}$/.test(String(v)) ? Number(v) : undefined));
    res.json({ duplicates: await gaIntakeDuplicates(q, doc, {
      party_gstin: n(req.query.party_gstin), invoice_no: n(req.query.invoice_no), total_paise: paise(req.query.total_paise),
      invoice_date: n(req.query.invoice_date), party_ledger_id: req.query.party_ledger_id ? gaIdOf(req.query.party_ledger_id) ?? undefined : undefined,
    }) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/intake/documents/:id/extraction', async (req, res, next) => {
  try {
    const { id, grant } = await gaIntakeDocumentOf(req, req.params.id, 'enter');
    const body = gaBody(req);
    res.json({ document: await tx((qc, oc) => gaIntakeSaveExtraction(qc, oc, id, body, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The draft as the reviewed values would make it, and their duplicates: nothing is written.
r.post('/general-accounting/intake/documents/:id/preview', async (req, res, next) => {
  try {
    const { id } = await gaIntakeDocumentOf(req, req.params.id, 'view');
    res.json(await gaIntakePreview(id, gaBody(req)));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/intake/documents/:id/draft', async (req, res, next) => {
  try {
    const { id, grant } = await gaIntakeDocumentOf(req, req.params.id, 'enter');
    const body = gaBody(req);
    res.json(await tx((qc, oc) => gaIntakeMakeDraft(qc, oc, id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/intake/documents/:id/reject', async (req, res, next) => {
  try {
    const { id, grant } = await gaIntakeDocumentOf(req, req.params.id, 'enter');
    const body = gaBody(req);
    res.json({ document: await tx((qc, oc) => gaIntakeReject(qc, oc, id, body.reason, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/intake/documents/:id/restore', async (req, res, next) => {
  try {
    const { id, grant } = await gaIntakeDocumentOf(req, req.params.id, 'enter');
    res.json({ document: await tx((qc, oc) => gaIntakeRestore(qc, oc, id, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Migration ────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/migration/imports', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaMigList(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// An upload of parsed rows (lib tally-xml.js gaTallyUploadBody, intake/sheet.js gaSheetUploadBody): staged and checked, answered as
// the import's view.
r.post('/general-accounting/migration/imports', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'import', bookId);
    const id = await tx((qc, oc) => gaMigCreateImport(qc, oc, body, gaActor(req, grant)));
    res.json(await gaMigView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/migration/imports/:id', async (req, res, next) => {
  try {
    const { id } = await gaMigImportOf(req.params.id, req);
    res.json(await gaMigView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/migration/imports/:id/rows/:rowId', async (req, res, next) => {
  try {
    const { id } = await gaMigImportOf(req.params.id, req);
    res.json(await gaMigRowView(id, req.params.rowId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/migration/imports/:id/mapping', async (req, res, next) => {
  try {
    const { id, bookId } = await gaMigImportOf(req.params.id, req);
    const grant = await gaRequire(req, 'import', bookId);
    const body = gaBody(req);
    await tx((qc, oc) => gaMigSaveMapping(qc, oc, id, body, gaActor(req, grant)));
    res.json(await gaMigView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/migration/imports/:id/check', async (req, res, next) => {
  try {
    const { id, bookId } = await gaMigImportOf(req.params.id, req);
    const grant = await gaRequire(req, 'import', bookId);
    await tx((qc, oc) => gaMigRevalidate(qc, oc, id, gaActor(req, grant)));
    res.json(await gaMigView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Commit the next rows of an import (body: { limit }, at most GA_MIG_COMMIT.batch): each row in its own transaction, so a refusal
// marks that row and the rest go on; the batch stops after GA_MIG_COMMIT.ms and the browser asks again while `remaining` is above
// zero. A vouchers import posts, so it needs an Approver as well as the right to import; a refusal of a right stops the batch.
r.post('/general-accounting/migration/imports/:id/commit', async (req, res, next) => {
  try {
    const { id, bookId, imp } = await gaMigImportOf(req.params.id, req);
    const grant = await gaRequire(req, 'import', bookId);
    if (imp.purpose === 'vouchers' && !gaCan(grant.roles, 'approve')) {
      throw gaError(403, 'GA_FORBIDDEN', 'Committing vouchers posts them, so it needs an Approver of these books who may also import. Ask the MD.');
    }
    if (imp.status === 'discarded') throw gaError(409, 'GA_BAD_INPUT', 'This import was discarded. Upload the file again.');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, GA_MIG_COMMIT.batch) : GA_MIG_COMMIT.batch;
    const actor = gaActor(req, grant);
    const started = Date.now();
    let committed = 0;
    let failed = 0;
    const results = [];
    for (const rowId of await gaMigPendingRows(q, imp, limit)) {
      if (Date.now() - started > GA_MIG_COMMIT.ms) break;
      try {
        const out = await tx((qc, oc) => gaMigCommitRow(qc, oc, id, rowId, actor));
        if (out.status === 'imported' || out.status === 'duplicate') committed += 1; else failed += 1;
        results.push(out);
      } catch (e) {
        const refusal = gaMapDbError(e);
        if (refusal.status === 403) throw refusal;
        if (refusal.status >= 500) console.error('[ga migration] row', rowId, e);
        await tx((qc, oc) => gaMigFailRow(qc, oc, id, rowId, refusal));
        failed += 1;
        results.push({ row_id: rowId, status: 'error', message: refusal.message });
      }
    }
    const done = await tx((qc, oc) => gaMigCommitDone(qc, oc, id, actor, { committed, failed }));
    res.json({ committed, failed, remaining: done.status_counts.ok, results, ...done });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/migration/imports/:id/openings', async (req, res, next) => {
  try {
    const { id, bookId } = await gaMigImportOf(req.params.id, req);
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigSendOpenings(qc, oc, id, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/migration/imports/:id/discard', async (req, res, next) => {
  try {
    const { id, bookId } = await gaMigImportOf(req.params.id, req);
    const grant = await gaRequire(req, 'import', bookId);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    res.json({ import: await tx((qc, oc) => gaMigDiscard(qc, oc, id, body.reason, gaActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/migration/maps', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaMigMaps(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.delete('/general-accounting/migration/maps/:id', async (req, res, next) => {
  try {
    const bookId = await gaMigMapBookOf(req.params.id);
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigForgetMap(qc, oc, gaIdOf(req.params.id), gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Tally's stock items: Migration › Items and the ERP additions list (design 2026-11-27 §8.5, §8.6) ──────────────────────────

r.get('/general-accounting/migration/items', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    res.json(await gaMigItemsView(q, bookId, { show: req.query.show === 'all' ? 'all' : 'used' }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/migration/items/choice', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigSaveItemChoice(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/migration/items/confirm', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigConfirmConfident(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/migration/parties/choice', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigSavePartyChoice(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/migration/additions', async (req, res, next) => {
  try {
    const bookId = gaBookIn(req.query.book, 'book');
    await gaRequire(req, 'view', bookId);
    const list = await gaMigAdditions(q, bookId);
    if (req.query.download === '1') {
      const code = (await q('SELECT code FROM ga_books WHERE id = $1', [bookId]))[0]?.code ?? String(bookId);
      res.setHeader('Content-Disposition', `attachment; filename="erp-additions-${String(code).replace(/[^A-Za-z0-9_-]/g, '')}.json"`);
      res.setHeader('Cache-Control', 'private, no-store');
    }
    res.json(list);
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/migration/additions/results', async (req, res, next) => {
  try {
    const body = gaBody(req);
    const bookId = gaBookIn(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaMigTakeAdditionResults(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
