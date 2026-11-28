// General Accounting — Cash and banking: bank and cash accounts, their books, transfers, statement imports, matching and reconciliation,
// cheque books and the cheque register, post-dated cheques, deposit slips, bulk payments, payment advice and cash counts.
// The router of the S5 slice (design 2026-11-20 §8.5; master design §4), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other; the statement uploads live under
// /general-accounting/bank-statements, which app.js lets carry a 25 MB body.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-banking.js and ga-banking-cheques.js, audits every
// write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// The book is always the book of the row the request names (an account, a statement, a line, a cheque…), found through the pool before
// the transaction, and handed to the write: a body never steers a write into a book the route did not authorise. No route here posts
// or mints a number (a voucher made here is a draft, submitted by the normal /vouchers/:id/submit), so none is in MINTING_POSTS.
// Every route refuses a grant limited to some departments (gaRequire's default): banking is the whole book's.
//
// Capabilities (caps.js): view to read; ledger for an account's details, its layouts, cheque books and beneficiaries (masters); import
// for statements; reconcile for matching, clearing by hand, reconciliations and cash counts; enter for what makes or moves an entry:
// transfers, vouchers from statement lines, cheques, slips and payment files.
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import {
  gaBankBook, gaBankRowBook, gaCheckStatement, gaClearEntries, gaCompleteRecon, gaConfirmExactMatches, gaConfirmMatch, gaCreateBankAccount,
  gaCreateTransfer, gaDiscardStatement, gaDraftFromLines, gaIgnoreLine, gaImportStatement, gaListBankAccounts, gaListRecons, gaListStatements,
  gaListTransfers, gaMatchSetBook, gaMatchingView, gaReconView, gaReconciliation, gaRestoreLine, gaStatementView, gaUndoClearance, gaUndoMatch,
  gaUpdateBankAccount,
} from '../ga-banking.js';
import {
  gaBatchView, gaCancelPaymentBatch, gaCancelSlip, gaChequePrinted, gaChequeView, gaCloseChequeBook, gaCreateChequeBook, gaCreatePaymentBatch,
  gaCreateSlip, gaDepositSlip, gaListBatches, gaListBeneficiaries, gaListCashCounts, gaListChequeBooks, gaListCheques, gaListSlips,
  gaMakePdcVoucher, gaPayableList, gaPaymentAdvice, gaRecordCashCount, gaRecordCheque, gaSaveBeneficiary, gaSaveChequeLayout, gaSavePaymentLayout,
  gaSetChequeStatus, gaSlipCashContra, gaSlipView, gaSpoilLeaf,
} from '../ga-banking-cheques.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not a form.
function gaBodyOf(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}

// The book a request names (?book= or body.book_id): a 400 when it names none; whether the caller may act on it is gaRequire's.
function gaBookOf(value, field = 'book') {
  const bookId = gaIdOf(value);
  if (bookId == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field });
  return bookId;
}

// The account a request names (?account= or body.bank_account_id), and its book: a 400 when it names none. An account that is not there
// has no book, which gaRequire refuses as it refuses another book's.
async function gaAccountBook(value, field) {
  const { id, bookId } = await gaBankRowBook('account', value);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which bank or cash account.', { field });
  return { id, bookId };
}

// A row named in the path, and its book: an id that cannot be a row is a 404.
async function gaRowBook(kind, value) {
  const found = await gaBankRowBook(kind, value);
  if (found.id == null) throw gaError(404, 'GA_NOT_FOUND');
  return found;
}

// Who is acting, with the roles of the grant gaRequire just answered.
const gaActorOf = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

// ── Accounts ─────────────────────────────────────────────────────────────────────────────────────────────────────

// The book's bank and cash accounts with their balances (?as_on), the bank and cash ledgers not registered yet, and the bank feed's
// state (never connected in this build: statements are uploaded).
r.get('/general-accounting/banking/accounts', async (req, res, next) => {
  try {
    const bookId = gaBookOf(req.query.book);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListBankAccounts(bookId, { asOn: req.query.as_on || undefined }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Register a bank or cash ledger as an account (or make the ledger with it). The chart of accounts' right: ledger.
r.post('/general-accounting/banking/accounts', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookOf(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ account: await tx((qc, oc) => gaCreateBankAccount(qc, oc, { ...body, book_id: bookId }, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// An account's details: bank, branch, the last four digits, IFSC, holder and float limit, notes, switched on or off.
r.put('/general-accounting/banking/accounts/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('account', req.params.id);
    const grant = await gaRequire(req, 'ledger', bookId);
    const body = gaBodyOf(req);
    res.json({ account: await tx((qc, oc) => gaUpdateBankAccount(qc, oc, id, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// An account's cheque print layout (body: { layout }, null for the CTS-2010 default).
r.put('/general-accounting/banking/accounts/:id/cheque-layout', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('account', req.params.id);
    const grant = await gaRequire(req, 'ledger', bookId);
    const body = gaBodyOf(req);
    res.json({ account: await tx((qc, oc) => gaSaveChequeLayout(qc, oc, id, body.layout ?? null, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// An account's bank's bulk-payment layout (body: { layout }, null for the generic one).
r.put('/general-accounting/banking/accounts/:id/payment-layout', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('account', req.params.id);
    const grant = await gaRequire(req, 'ledger', bookId);
    const body = gaBodyOf(req);
    res.json({ account: await tx((qc, oc) => gaSavePaymentLayout(qc, oc, id, body.layout ?? null, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The cash book and the bank book ──────────────────────────────────────────────────────────────────────────────

// An account's book, ?account&from&to: the opening, every posted entry with its running balance and how it stands with the bank, the
// closing, and the vouchers on it not posted yet.
r.get('/general-accounting/banking/book', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaBankBook(id, { from: req.query.from || null, to: req.query.to || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Transfers ────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/banking/transfers', async (req, res, next) => {
  try {
    const bookId = gaBookOf(req.query.book);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListTransfers(bookId, { from: req.query.from || null, to: req.query.to || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

// A transfer between two accounts of the book: a contra draft, posted by the normal path. The answer is { voucher, warnings }.
r.post('/general-accounting/banking/transfers', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookOf(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaCreateTransfer(qc, oc, { ...body, book_id: bookId }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Statements ───────────────────────────────────────────────────────────────────────────────────────────────────

// An account's statements, newest first (?account).
r.get('/general-accounting/bank-statements', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListStatements(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/bank-statements/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('statement', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaStatementView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// What an upload would do, written nowhere: new rows, rows already imported (refused), the same file seen before, overlapping statements.
r.post('/general-accounting/bank-statements/check', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    await gaRequire(req, 'import', bookId);
    res.json(await gaCheckStatement({ ...body, book_id: bookId, bank_account_id: id }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Import a statement read in the browser (its lines, the file's hash, the column mapping, kept for the account).
r.post('/general-accounting/bank-statements', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'import', bookId);
    res.json(await tx((qc, oc) => gaImportStatement(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Discard a statement imported by mistake (body: { reason }): its lines come out, unless any was ever matched.
r.post('/general-accounting/bank-statements/:id/discard', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('statement', req.params.id);
    const grant = await gaRequire(req, 'import', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaDiscardStatement(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Matching ─────────────────────────────────────────────────────────────────────────────────────────────────────

// The open statement lines and book entries of an account, the suggestions, and (?from&to) the matches and clearances of the period.
r.get('/general-accounting/banking/matching', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaMatchingView(id, { from: req.query.from || null, to: req.query.to || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Confirm one match (F8; body: { bank_account_id, bank_line_ids, entries, method }).
r.post('/general-accounting/banking/matches', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaConfirmMatch(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Confirm every exact suggestion of an account (body: { bank_account_id }), worked out again under the account's lock.
r.post('/general-accounting/banking/matches/exact', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaConfirmExactMatches(qc, oc, { book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Undo a match set (Alt+F8; body: { reason }). The set is named by its key.
r.post('/general-accounting/banking/matches/:key/undo', async (req, res, next) => {
  try {
    const { key, bookId } = await gaMatchSetBook(req.params.key);
    if (!key) throw gaError(404, 'GA_NOT_FOUND');
    const grant = await gaRequire(req, 'reconcile', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaUndoMatch(qc, oc, key, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Set a statement line aside (body: { reason }, required).
r.post('/general-accounting/banking/lines/:id/ignore', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('line', req.params.id);
    const grant = await gaRequire(req, 'reconcile', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaIgnoreLine(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Bring a set-aside line back into the matching.
r.post('/general-accounting/banking/lines/:id/restore', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('line', req.params.id);
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaRestoreLine(qc, oc, id, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A draft voucher from open statement lines (F7 one each, Alt+F7 one for them all; body: { bank_account_id, bank_line_ids, ledger_id,
// mode, narration, dims, client_key }). Entering vouchers is `enter`; the draft is submitted by the normal path.
r.post('/general-accounting/banking/lines/draft', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaDraftFromLines(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Clear book entries by hand with their bank dates (Alt+R; body: { bank_account_id, entries: [{ voucher_id, line_no, bank_on }], reason }).
r.post('/general-accounting/banking/clearances', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaClearEntries(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/clearances/:id/undo', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('clearance', req.params.id);
    const grant = await gaRequire(req, 'reconcile', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaUndoClearance(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Reconciliation ───────────────────────────────────────────────────────────────────────────────────────────────

// The reconciliation of an account as on a day (?account&as_on&statement_balance_paise): worked out, written nowhere.
r.get('/general-accounting/banking/reconciliation', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    const typed = req.query.statement_balance_paise;
    const balance = typed == null || typed === '' ? null : (/^-?\d{1,15}$/.test(String(typed)) ? Number(typed) : NaN);
    if (Number.isNaN(balance)) throw gaError(400, 'GA_BAD_AMOUNT', "The statement's balance is a whole number of paise.", { field: 'statement_balance_paise' });
    res.json(await gaReconciliation(q, id, { as_on: req.query.as_on || null, statement_balance_paise: balance }));
  } catch (e) { next(gaMapDbError(e)); }
});

// An account's completed reconciliations (?account).
r.get('/general-accounting/banking/reconciliations', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListRecons(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// One completed reconciliation, its snapshot, and whether it still holds.
r.get('/general-accounting/banking/reconciliations/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('recon', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaReconView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Complete a reconciliation (body: { bank_account_id, as_on, statement_balance_paise, notes, accept_difference, client_key }).
r.post('/general-accounting/banking/reconciliations', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaCompleteRecon(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Cheque books and the cheque register ─────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/banking/cheque-books', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListChequeBooks(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// A cheque book for an account (Alt+B; body: { bank_account_id, first_no, last_no, digits, received_on, notes }).
r.post('/general-accounting/banking/cheque-books', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ cheque_book: await tx((qc, oc) => gaCreateChequeBook(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/cheque-books/:id/close', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('cheque_book', req.params.id);
    const grant = await gaRequire(req, 'ledger', bookId);
    const body = gaBodyOf(req);
    res.json({ cheque_book: await tx((qc, oc) => gaCloseChequeBook(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The book's cheques (?book&account&direction&status&from&to), with the post-dated ones due and coming, and those past validity.
r.get('/general-accounting/banking/cheques', async (req, res, next) => {
  try {
    const bookId = gaBookOf(req.query.book);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListCheques(bookId, {
      account: req.query.account || null, direction: req.query.direction || null, status: req.query.status || null,
      from: req.query.from || null, to: req.query.to || null,
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/banking/cheques/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('cheque', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json({ cheque: await gaChequeView(id) });
  } catch (e) { next(gaMapDbError(e)); }
});

// Record a cheque (issued for a payment, received for a receipt, or post-dated with the voucher it becomes).
r.post('/general-accounting/banking/cheques', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaRecordCheque(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A leaf spoilt before it was written (body: { bank_account_id, cheque_no, reason }).
r.post('/general-accounting/banking/cheques/spoil', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaSpoilLeaf(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A cheque's status (Alt+S; body: { status: cancelled | bounced | stale, reason, on }).
r.post('/general-accounting/banking/cheques/:id/status', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('cheque', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaSetChequeStatus(qc, oc, id, { status: body.status, reason: body.reason, on: body.on }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A cheque printed: counted and audited.
r.post('/general-accounting/banking/cheques/:id/printed', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('cheque', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaChequePrinted(qc, oc, id, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// The draft voucher of a post-dated cheque whose day has come (refused before it; body: { client_key }).
r.post('/general-accounting/banking/cheques/:id/voucher', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('cheque', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaMakePdcVoucher(qc, oc, id, { client_key: body.client_key }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Deposit slips ────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/banking/deposit-slips', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListSlips(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/banking/deposit-slips/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('slip', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaSlipView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/deposit-slips', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaCreateSlip(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/deposit-slips/:id/deposit', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('slip', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaDepositSlip(qc, oc, id, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/deposit-slips/:id/cancel', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('slip', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaCancelSlip(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// The cash on a slip, drafted as a contra from its cash ledger (body: { cash_ledger_id, client_key }).
r.post('/general-accounting/banking/deposit-slips/:id/cash-contra', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('slip', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaSlipCashContra(qc, oc, id, { cash_ledger_id: body.cash_ledger_id, client_key: body.client_key }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Beneficiaries, bulk payments and the payment advice ──────────────────────────────────────────────────────────

r.get('/general-accounting/banking/beneficiaries', async (req, res, next) => {
  try {
    const bookId = gaBookOf(req.query.book);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListBeneficiaries(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// A payee's beneficiary details, made or changed (one record per party ledger).
r.post('/general-accounting/banking/beneficiaries', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const bookId = gaBookOf(body.book_id, 'book_id');
    const grant = await gaRequire(req, 'ledger', bookId);
    res.json({ beneficiary: await tx((qc, oc) => gaSaveBeneficiary(qc, oc, { ...body, book_id: bookId }, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// The posted payments of an account a bulk file can carry (?account&from&to), with the account's layout.
r.get('/general-accounting/banking/payables', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaPayableList(id, { from: req.query.from || null, to: req.query.to || null }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/banking/payment-batches', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListBatches(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// One payment file, with the file as it was made.
r.get('/general-accounting/banking/payment-batches/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('batch', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaBatchView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// A bulk-payment file (X, "export the instructions"; body: { bank_account_id, voucher_ids, value_on, notes, client_key }).
r.post('/general-accounting/banking/payment-batches', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'enter', bookId);
    res.json(await tx((qc, oc) => gaCreatePaymentBatch(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/banking/payment-batches/:id/cancel', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('batch', req.params.id);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaCancelPaymentBatch(qc, oc, id, { reason: body.reason }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

// What a posted payment's payee is told (the advice's print and its wa.me / mailto links are drawn by the screen).
r.get('/general-accounting/banking/payment-advice/:id', async (req, res, next) => {
  try {
    const { id, bookId } = await gaRowBook('voucher', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPaymentAdvice(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Cash counts ──────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/banking/cash-counts', async (req, res, next) => {
  try {
    const { id, bookId } = await gaAccountBook(req.query.account, 'account');
    await gaRequire(req, 'view', bookId);
    res.json(await gaListCashCounts(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// A quick count of a cash float (body: { bank_account_id, counted_on, denominations, notes, client_key }).
r.post('/general-accounting/banking/cash-counts', async (req, res, next) => {
  try {
    const body = gaBodyOf(req);
    const { id, bookId } = await gaAccountBook(body.bank_account_id, 'bank_account_id');
    const grant = await gaRequire(req, 'reconcile', bookId);
    res.json(await tx((qc, oc) => gaRecordCashCount(qc, oc, { ...body, book_id: bookId, bank_account_id: id }, gaActorOf(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
