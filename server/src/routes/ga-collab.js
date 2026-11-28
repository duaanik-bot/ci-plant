// General Accounting — Collaboration and access: comments, tasks, documents and history on any record, My work, the comment threads
// of a book, and the department values Setup › Access can limit a grant to. The router of the S7a slice (design 2026-11-20 §8.7), and
// only that slice adds routes to it. It is mounted in app.js right after the General Accounting router, behind requireAuth and
// moduleGate like every other. (A grant itself is given, changed and revoked by the core router's /general-accounting/access, whose
// writes are ga-admin.js's, which this slice owns.)
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler
// inline (mint-routes-join-once.test.js reads them that way), finds what it acts on and asks gaRequire who may BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-collab.js, audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// None of them mints a number, so none is in client/src/lib/writeOnce.js MINTING_POSTS.
//
// Who may: a record's routes first find the record and whether the caller may see it (gaRecordOf: its book's view, and for a grant
// limited to some departments, the record within them; anything else is the 404 of a record that is not there), then ask gaRequire
// for the capability on the record's book with { scoped: 'allow' } (the record has already been held to the scope):
//   read the panel, the history, a version                view
//   comment, download                                     collaborate (every role: the outside reviewers too)
//   upload, attach, take off                              collaborate, and not a reviewer (collab.js gaCollabCan: the auditor and the
//                                                         advisor comment and download and change nothing)
//   give a task                                           assign
//   mark a task done, cancel it                           view, and the task's own rule (collab.js gaTaskCan)
// My work and the threads take every book the caller views, a limited grant within its departments; the scope choices are for an
// admin of a book, the books it administers.
import { Router } from 'express';
import { tx } from '../db.js';
import { gaBookIdsFor, gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf, gaOptionalText } from '../ga-masters.js';
import {
  gaAddComment, gaAuditDownload, gaCloseTask, gaCreateTask, gaDocumentContent, gaHistoryCompare, gaLinkDocument, gaLinkOf,
  gaListDocuments, gaMyWork, gaRecordHistory, gaRecordOf, gaRecordOut, gaRecordPanel, gaScopeChoices, gaTaskBookOf, gaThreads,
  gaUnlinkDocument, gaUploadDocument,
} from '../ga-collab.js';
import { gaCollabCan, gaDocPreview } from '../../../client/src/lib/general-accounting/collab.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  }
  return body;
}

// Who is acting, as the audit log wants it.
const gaActorOf = req => ({ id: req.user.id, name: req.user.name });

// The book a list names, ?book=<id>: a 400 when it names none; whether the caller may read it is gaRequire's to say, next.
function gaQueryBook(query, what) {
  const bookId = gaIdOf(query.book);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', `Say which book ${what} are for.`, { field: 'book' });
  return bookId;
}

// A record's book, asked for a capability beyond view, for a grant already held to the record (gaRecordOf). Upload, attach and take
// off are the collaborators' who are not the outside reviewers.
async function gaRecordRight(req, record, cap, { change = false } = {}) {
  const grant = await gaRequire(req, cap, record.bookId, { scoped: 'allow' });
  if (change && !gaCollabCan(grant.roles).upload) {
    throw gaError(403, 'GA_FORBIDDEN', 'An outside reviewer reads, comments and downloads, and changes nothing in these books.');
  }
  return grant;
}

// A file name for a Content-Disposition header: the plain-ASCII fallback, and the name as it is (RFC 5987) for every browser since.
function gaDisposition(kind, fileName) {
  const plain = String(fileName || 'document').replace(/[^\x20-\x7e]/g, '_').replace(/["\\;\r\n]/g, '_');
  return `${kind}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(String(fileName || 'document'))}`;
}

// ── A record's panel ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The record's comments, tasks and documents, what this login may do on it, and who a task can be given to.
r.get('/general-accounting/records/:entity/:id', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, req.params.entity, req.params.id);
    res.json(await gaRecordPanel(record, req));
  } catch (e) { next(gaMapDbError(e)); }
});

// A comment on the record (body: { body }). Comments are append-only: a comment is corrected by another.
r.post('/general-accounting/records/:entity/:id/comments', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, req.params.entity, req.params.id);
    await gaRecordRight(req, record, 'collaborate');
    const body = gaBodyOf(req);
    res.json({ comment: await tx((qc, oc) => gaAddComment(qc, oc, record, body, gaActorOf(req))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The record's history: its own audit rows, oldest first, approvals among them, without the records (each is opened below).
r.get('/general-accounting/records/:entity/:id/history', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, req.params.entity, req.params.id);
    res.json(await gaRecordHistory(record));
  } catch (e) { next(gaMapDbError(e)); }
});

// One version of the record compared, field by field: before and after the change, or (?against=<history row>) beside another version.
r.get('/general-accounting/records/:entity/:id/history/:auditId', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, req.params.entity, req.params.id);
    res.json(await gaHistoryCompare(record, req.params.auditId, req.query.against));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Tasks ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// Give a task (body: { title, details, assignee_id, due_on } and either { entity, entity_id }, the record it is about, or { book_id }
// alone). The person it is for is told. The answer is { task, warnings }.
r.post('/general-accounting/tasks', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    let record = null;
    let bookId;
    if (body.entity != null || body.entity_id != null) {
      record = await gaRecordOf(req, body.entity, body.entity_id);
      bookId = record.bookId;
    } else {
      bookId = gaIdOf(body.book_id);
      if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book the task is for, or the record it is about.', { field: 'book_id' });
    }
    await gaRequire(req, 'assign', bookId, { scoped: 'allow' });
    res.json(await tx((qc, oc) => gaCreateTask(qc, oc, { bookId, record }, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Mark a task done (body: { note }, optional).
r.post('/general-accounting/tasks/:id/done', async (req, res, next) => {
  try {
    const { id, grant, scoped } = await gaTaskBookOf(req, req.params.id);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const task = await tx((qc, oc) => gaCloseTask(qc, oc, id, { status: 'done', note: body.note }, gaActorOf(req), { roles: grant.roles, scoped }));
    res.json({ task });
  } catch (e) { next(gaMapDbError(e)); }
});

// Cancel a task (body: { reason }, required: it goes to the person the task was for).
r.post('/general-accounting/tasks/:id/cancel', async (req, res, next) => {
  try {
    const { id, grant, scoped } = await gaTaskBookOf(req, req.params.id);
    const body = gaBodyOf(req);
    const task = await tx((qc, oc) => gaCloseTask(qc, oc, id, { status: 'cancelled', note: body.reason }, gaActorOf(req), { roles: grant.roles, scoped }));
    res.json({ task });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Documents ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The book's documents, newest first, each with the records it is attached to (?book=<id>; ?q= narrows by file name).
r.get('/general-accounting/documents', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query, 'the documents');
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    const search = gaOptionalText(req.query.q, 'q', 100);
    res.json(await gaListDocuments(req, bookId, grant, { search }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Upload a file and attach it to a record (body: { entity, entity_id, file_name, kind, notes, content_base64 }: at most 15 MB, sent as
// base64 in JSON; app.js gives this path 25 MB). The same file already in the book is attached instead of kept twice.
r.post('/general-accounting/documents', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const record = await gaRecordOf(req, body.entity, body.entity_id);
    await gaRecordRight(req, record, 'collaborate', { change: true });
    res.json(await tx((qc, oc) => gaUploadDocument(qc, oc, record, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// One document: what it is and the records it is attached to (those the caller may open).
r.get('/general-accounting/documents/:id', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, 'document', req.params.id);
    const listed = await gaListDocuments(req, record.bookId, record.grant, { search: null, only: record.id });
    const document = listed.documents.find(d => d.id === record.id) ?? null;
    if (!document) throw gaError(404, 'GA_NOT_FOUND');
    res.json({ record: gaRecordOut(record), document });
  } catch (e) { next(gaMapDbError(e)); }
});

// The file itself. A PDF or a picture is sent to be shown in the page; anything else, and any ?download=1, as an attachment, and a
// download is logged (document / download). nosniff and a sandbox: the browser never second-guesses a file into something that runs.
r.get('/general-accounting/documents/:id/content', async (req, res, next) => {
  try {
    const record = await gaRecordOf(req, 'document', req.params.id);
    await gaRecordRight(req, record, 'collaborate');
    const file = await gaDocumentContent(record.id);
    const download = ['1', 'true'].includes(req.query.download) || !gaDocPreview(file.mime);
    if (download) await tx(qc => gaAuditDownload(qc, record, gaActorOf(req)));
    res.set('Content-Type', file.mime || 'application/octet-stream')
      .set('X-Content-Type-Options', 'nosniff')
      .set('Content-Security-Policy', "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox")
      .set('Cache-Control', 'private, no-store')
      .set('Content-Disposition', gaDisposition(download ? 'attachment' : 'inline', file.file_name))
      .send(file.content);
  } catch (e) { next(gaMapDbError(e)); }
});

// Attach a document already in the books to a record of its book (body: { entity, entity_id }).
r.post('/general-accounting/documents/:id/links', async (req, res, next) => {
  try {
    const document = await gaRecordOf(req, 'document', req.params.id);
    const body = gaBodyOf(req);
    const record = await gaRecordOf(req, body.entity, body.entity_id);
    if (record.bookId !== document.bookId) throw gaError(409, 'GA_WRONG_BOOK', 'That document belongs to a different book: a document is attached to records of its own book.');
    await gaRecordRight(req, record, 'collaborate', { change: true });
    res.json(await tx((qc, oc) => gaLinkDocument(qc, oc, record, document.id, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Take a document off a record (body: { reason }, required). Never from a posted voucher; the document stays in the books.
r.delete('/general-accounting/documents/:id/links/:linkId', async (req, res, next) => {
  try {
    await gaRecordOf(req, 'document', req.params.id);
    const link = await gaLinkOf(req.params.id, req.params.linkId);
    const record = await gaRecordOf(req, link.entity, link.entity_id);
    const grant = await gaRecordRight(req, record, 'collaborate', { change: true });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    res.json(await tx((qc, oc) => gaUnlinkDocument(qc, oc, link.id, body, gaActorOf(req), { roles: grant.roles, scoped: record.scoped })));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── My work, and the threads of a book ─────────────────────────────────────────────────────────────────────────────────────

// What is waiting for the caller, across its books: tasks, approvals, drafts sent back, compliance items, comments on its records.
r.get('/general-accounting/my-work', async (req, res, next) => {
  try {
    res.json(await gaMyWork(req));
  } catch (e) { next(gaMapDbError(e)); }
});

// The comment threads of a book, the newest first (?book=<id>).
r.get('/general-accounting/threads', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query, 'the comment threads');
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaThreads(req, bookId, grant));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Setup › Access ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The dimensions and their values on the books the caller administers: what a grant's "Limited to" can name. A login that
// administers no book is refused, as the access list refuses it.
r.get('/general-accounting/access/scope-choices', async (req, res, next) => {
  try {
    const bookIds = await gaBookIdsFor(req, 'admin');
    if (bookIds.length === 0) throw gaError(403, 'GA_FORBIDDEN');
    res.json(await gaScopeChoices(bookIds));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
