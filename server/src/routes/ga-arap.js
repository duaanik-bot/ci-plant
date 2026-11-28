// General Accounting — Receivables and payables: sales and purchase entries, bills, allocations, receipts, payments, aging and party statements.
// The router of the S2 slice (design 2026-11-20 §8.2), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-arap.js (the forms, the reports) and
// server/src/ga-post-hooks.js (the bills and allocations), audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// A route that mints a number is listed in client/src/lib/writeOnce.js MINTING_POSTS at integration (a wiring request). Only one of these
// does: an entry is saved as a draft here and posts through POST /general-accounting/vouchers/:id/submit, which mints; POST …/reenter
// reverses the entry, and the reversal it submits may post and mint, so it is listed.
//
//   GET  /general-accounting/arap/context              view      the facts a form is built from: state, tax ledgers, rules, parties
//   POST /general-accounting/arap/preview              view      a form built, nothing saved (the tax preview); voucher_id, the draft it edits
//   POST /general-accounting/arap/entries              enter     a form saved as a draft (gaCreateTaxedDraft)
//   PUT  /general-accounting/arap/entries/:id          enter     a draft made on a form, edited by its maker
//   GET  /general-accounting/arap/entries/:id          view      one entry with its form, bills, allocations and the letterhead
//   POST /general-accounting/arap/entries/:id/dispatch-update  enter  a posted invoice's transport, or its bill-to's or ship-to's lines,
//                                                       place and PIN, changed as an audited update (gaArapDispatchUpdate)
//   POST /general-accounting/arap/entries/:id/reenter  enter     Cancel and re-enter: reversed, and a draft copy with its own form and rows
//   GET  /general-accounting/arap/documents            view      invoices and notes, receipts, bills, payments
//   GET  /general-accounting/arap/open-items           view      open bills and money on account, by party and bill, as on a day
//   GET  /general-accounting/arap/party                view      a party's card: position, aging, last entries, terms (its drawer)
//   GET  /general-accounting/arap/ageing               view      aging with buckets a person sets
//   GET  /general-accounting/arap/overdue              view      the overdue list
//   GET  /general-accounting/arap/statement            view      a party's statement of account
//   GET  /general-accounting/arap/msme                 view      MSME payables: due within 45 days, overdue, s.43B(h) risk
//   GET  /general-accounting/arap/interest             view      interest on overdue bills
//   POST /general-accounting/arap/interest/draft       enter     the interest drafted as a debit note (receivable) or journal (payable)
//   GET  /general-accounting/arap/performance          view      payment performance: average days to pay
//   GET  /general-accounting/arap/check                view      open bills − money on account = the ledger's balance, every party
//   GET  /general-accounting/arap/letter               view      what a reminder or a balance confirmation says
//   GET  /general-accounting/arap/letterhead           view      the book's letterhead
//   GET  /general-accounting/arap/settings             view      the book's receivables/payables settings
//   PUT  /general-accounting/arap/settings             ledger    save them
//   PUT  /general-accounting/arap/party-terms          ledger    a party's interest terms and contact
//   GET  /general-accounting/arap/tds-certificates     view      lower-deduction certificates
//   POST /general-accounting/arap/tds-certificates     compliance add one
//   PUT  /general-accounting/arap/tds-certificates/:id compliance edit or switch one off
//   POST /general-accounting/allocations               enter     allocate a posted entry's money on account to bills (Auto or Pick)
//   POST /general-accounting/allocations/:id/undo      enter     undo an allocation, with a reason
// Every route takes the whole book (gaRequire's default refuses a grant limited to some departments).
import { Router } from 'express';
import { q, one, tx } from '../db.js';
import { gaRequire, gaSeenBookOf } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import {
  gaArapAgeing, gaArapCertificateList, gaArapPartyCard, gaArapCheck, gaArapCreateCertificate, gaArapCreateEntry, gaArapDocuments, gaArapEntryView,
  gaArapFormContext, gaArapInterestDraft, gaArapInterestRows, gaArapLetter, gaArapLetterhead, gaArapMsme, gaArapOpenItems, gaArapOverdue,
  gaArapPerformance, gaArapPreview, gaArapSavePartyTerms, gaArapSaveSettings, gaArapSettings, gaArapStatement, gaArapUpdateCertificate,
  gaArapReenter, gaArapUpdateEntry,
} from '../ga-arap.js';
import { gaArapDispatchUpdate } from '../ga-trade-rows.js';
import { GA_ALLOCATION_BOOK_SQL, gaArapAllocate, gaArapUndoAllocation } from '../ga-post-hooks.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaArapBody(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}
// The book a write names in its body, or a report in ?book.
function gaArapBodyBook(body) {
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book_id' });
  return bookId;
}
function gaArapQueryBook(query) {
  const bookId = gaIdOf(query.book);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book' });
  return bookId;
}
// An optional id in the query (a party, an entry): absent is none; anything else must be an id.
function gaArapQueryId(query, key, what) {
  if (query[key] === undefined || query[key] === '') return null;
  const id = gaIdOf(query[key]);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', `${what} must be an id.`, { field: key });
  return id;
}
// Who acts, with the roles of the grant gaRequire returned.
const gaArapActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

r.get('/general-accounting/arap/context', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapFormContext(bookId, {
      date: req.query.date, partyId: gaArapQueryId(req.query, 'party', 'party'), againstId: gaArapQueryId(req.query, 'against', 'against'),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/preview', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    await gaRequire(req, 'view', bookId);
    res.json({ preview: await gaArapPreview(q, bookId, body) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/entries', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapCreateEntry(qc, oc, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/arap/entries/:id', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const id = gaIdOf(req.params.id);
    const bookId = await gaSeenBookOf('voucher', id, req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapUpdateEntry(qc, oc, id, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/entries/:id', async (req, res, next) => {
  try {
    const id = gaIdOf(req.params.id);
    const bookId = await gaSeenBookOf('voucher', id, req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapEntryView(id, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/entries/:id/dispatch-update', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const id = gaIdOf(req.params.id);
    const bookId = await gaSeenBookOf('voucher', id, req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapDispatchUpdate(qc, oc, id, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/entries/:id/reenter', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const id = gaIdOf(req.params.id);
    const bookId = await gaSeenBookOf('voucher', id, req);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapReenter(qc, oc, id, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/documents', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapDocuments(bookId, { side: req.query.side, list: req.query.list, from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/open-items', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapOpenItems(bookId, { side: req.query.side, asOn: req.query.as_on, ledgerId: gaArapQueryId(req.query, 'party', 'party') }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/party', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    const party = gaArapQueryId(req.query, 'party', 'party');
    if (party == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which party.', { field: 'party' });
    res.json(await gaArapPartyCard(bookId, party, { asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/ageing', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapAgeing(bookId, {
      side: req.query.side, asOn: req.query.as_on, buckets: req.query.buckets, by: req.query.by || 'due', ledgerId: gaArapQueryId(req.query, 'party', 'party'),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/overdue', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapOverdue(bookId, { side: req.query.side, asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/statement', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    const party = gaArapQueryId(req.query, 'party', 'party');
    if (party == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which party the statement is for.', { field: 'party' });
    res.json(await gaArapStatement(bookId, party, { from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/msme', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapMsme(bookId, { asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/interest', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapInterestRows(q, bookId, {
      side: req.query.side, asOn: req.query.as_on, ledgerId: gaArapQueryId(req.query, 'party', 'party'), rate: req.query.rate ?? null,
      basis: req.query.basis ?? null, compounding: req.query.compounding ?? null, grace: req.query.grace ?? null,
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/interest/draft', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapInterestDraft(qc, oc, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/performance', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapPerformance(bookId, { side: req.query.side, from: req.query.from, to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/check', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapCheck(bookId, { asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/letter', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    const party = gaArapQueryId(req.query, 'party', 'party');
    if (party == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which party the letter is for.', { field: 'party' });
    res.json(await gaArapLetter(bookId, party, { kind: req.query.kind, asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/letterhead', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ letterhead: await gaArapLetterhead(q, bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/settings', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json({ settings: await gaArapSettings(q, bookId) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/arap/settings', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ settings: await tx((qc, oc) => gaArapSaveSettings(qc, oc, body, gaArapActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/arap/party-terms', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ terms: await tx((qc, oc) => gaArapSavePartyTerms(qc, oc, body, gaArapActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/arap/tds-certificates', async (req, res, next) => {
  try {
    const bookId = gaArapQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaArapCertificateList(bookId, { asOn: req.query.as_on }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/arap/tds-certificates', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'compliance', bookId);
    res.json({ certificate: await tx((qc, oc) => gaArapCreateCertificate(qc, oc, body, gaArapActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/arap/tds-certificates/:id', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const id = gaIdOf(req.params.id);
    if (id == null) throw gaError(404, 'GA_NOT_FOUND');
    const row = await one('SELECT book_id FROM ga_tds_certificates WHERE id = $1', [id]);
    const grant = await gaRequire(req, 'compliance', row?.book_id);
    res.json({ certificate: await tx((qc, oc) => gaArapUpdateCertificate(qc, oc, id, body, gaArapActor(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/allocations', async (req, res, next) => {
  try {
    const body = gaArapBody(req);
    const bookId = gaArapBodyBook(body);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaArapAllocate(qc, oc, body, gaArapActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/allocations/:id/undo', async (req, res, next) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const id = gaIdOf(req.params.id);
    if (id == null) throw gaError(404, 'GA_NOT_FOUND');
    const row = await one(GA_ALLOCATION_BOOK_SQL, [id]);
    const grant = await gaRequire(req, 'enter', row?.book_id);
    res.json(await tx((qc, oc) => gaArapUndoAllocation(qc, oc, id, gaArapActor(req, grant), { reason: body.reason })));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
