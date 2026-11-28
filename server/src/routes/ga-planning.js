// General Accounting — Planning: dimensions and their values, the ledger master's new fields, budgets and recurring journals.
// The router of the S1 slice (design 2026-11-20 §8.1), and only that slice adds routes to it. It is mounted in app.js
// right after the General Accounting router, behind requireAuth and moduleGate like every other.
//
// Its routes keep the module's rules (design §3, §9): each is written  r.<verb>('/general-accounting/…'  at column 0 with its
// handler inline (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a
// transaction, does its work in tx((qc, oc) => …) with the logic in server/src/ga-planning.js, audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// A route that mints a number is listed in client/src/lib/writeOnce.js MINTING_POSTS at integration (a wiring request). Three do:
// POST /general-accounting/books/:bookId/run-due and POST /general-accounting/recurring/:id/run (a run may submit and post its
// voucher, and run-due reverses the auto-reversing journals that are due), and POST /general-accounting/vouchers/:id/convert (with
// { submit: true } it submits the converted voucher).
//
// Who may (caps.js, design §7): reading is `view`; dimensions are `ledger` (the chart of accounts' capability); budgets are
// `budget`, and approving, sending back or archiving an approved one is `approve`; recurring entries, memo and auto-reversing flags
// and "Run due now" are `enter`. A grant limited to some departments (gaRequire's { scoped: 'allow' }) is taken by the dimensions
// read, the budget reads, budget against actual and its drill, and by a budget's lines; each answers within the grant's values.
// Every other route refuses such a grant (gaRequire's default).
//
// A row the path names by id (a dimension, a value, a budget, a recurring entry, a ledger) is found in its book first, through the
// pool, BEFORE the transaction; a row that is not there and a row in a book the caller holds nothing on are the same 403, as the
// module's own routes answer (gaRequireRow). A voucher is found by gaVoucherBookOf: one the caller cannot see is a 404.
import { Router } from 'express';
import { one, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import { gaVoucherBookOf } from '../ga-vouchers.js';
import {
  gaBookEmployees, gaBookPeople, gaBudgetDrill, gaBudgetView, gaBudgetVsActual, gaConvertVoucher, gaCopyActuals, gaCreateBudget,
  gaCreateDimension, gaCreateDimensionValue, gaCreateRecurring, gaLastNarration, gaLedgerBalances, gaLedgerMaster, gaLedgerMasters, gaListAutoReversals,
  gaListBudgets, gaListDimensionValues, gaListDimensions, gaListMemoVouchers, gaListRecurring, gaMoveBudget, gaPlanningBookOf,
  gaPlanningChoices, gaRecurringView, gaReviseBudget, gaRunDue, gaRunRecurring, gaScopeValues, gaSetAutoReversalHold, gaSetBudgetLines,
  gaSetVoucherPlanning, gaSkipRecurring, gaUpdateBudget, gaUpdateDimension, gaUpdateDimensionValue, gaUpdateRecurring, gaVoucherPlanning,
} from '../ga-planning.js';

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

// Who is acting, as the audit log wants it; with the login's roles on the book where a write may submit, approve or reverse.
const gaActorOf = (req, grant = null) => ({ id: req.user.id, name: req.user.name, ...(grant ? { roles: grant.roles } : {}) });

// The row a path names by id, its book, and the caller's grant there (see the header).
async function gaRowGrant(req, kind, cap, options) {
  const id = gaIdOf(req.params.id);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  const bookId = await gaPlanningBookOf(kind, id);
  const grant = await gaRequire(req, cap, bookId, options);
  return { id, bookId, grant };
}

// ── Dimensions ───────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/dimensions', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaListDimensions(bookId, { scopeValues: gaScopeValues(grant) }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/dimensions', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'ledger', bookId);
    const body = gaBodyOf(req);
    res.json({ dimension: await tx((qc, oc) => gaCreateDimension(qc, oc, bookId, body, gaActorOf(req))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/dimensions/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'dimension', 'ledger');
    const body = gaBodyOf(req);
    res.json({ dimension: await tx((qc, oc) => gaUpdateDimension(qc, oc, id, body, gaActorOf(req))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/dimensions/:id/values', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'dimension', 'view', { scoped: 'allow' });
    res.json(await gaListDimensionValues(id, { scopeValues: gaScopeValues(grant) }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/dimensions/:id/values', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'dimension', 'ledger');
    const body = gaBodyOf(req);
    res.json({ value: await tx((qc, oc) => gaCreateDimensionValue(qc, oc, id, body, gaActorOf(req))) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/dimension-values/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'dimension_value', 'ledger');
    const body = gaBodyOf(req);
    res.json({ value: await tx((qc, oc) => gaUpdateDimensionValue(qc, oc, id, body, gaActorOf(req))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// ── The ledger master ────────────────────────────────────────────────────────────────────────────────────────────
// The writes are the module's own ledger routes (POST /general-accounting/ledgers, PUT /general-accounting/ledgers/:id), which hand
// the whole body to gaCreateLedger / gaUpdateLedger, and those take the master's fields (ga-masters.js). These are the reads.

r.get('/general-accounting/books/:bookId/ledger-master', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaLedgerMasters(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/ledgers/:id/master', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'ledger', 'view');
    res.json(await gaLedgerMaster(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Every ledger's balance as at ?to (the voucher's date; today when left out): the voucher form's current balance beside a ledger.
r.get('/general-accounting/books/:bookId/ledger-balances', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaLedgerBalances(bookId, { to: req.query.to }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/planning-choices', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPlanningChoices(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// The logins with a grant on the book: whom a dimension value can belong to.
r.get('/general-accounting/books/:bookId/people', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'ledger', bookId);
    res.json(await gaBookPeople(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// HR's people (code, name, status: nothing of pay), for an employee sub-ledger, to a login HR & Payroll also lets in.
r.get('/general-accounting/books/:bookId/employees', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'ledger', bookId);
    res.json(await gaBookEmployees(req.user.id));
  } catch (e) { next(gaMapDbError(e)); }
});

// Tally's Alt+R and Ctrl+R: the narration of the last voucher with a line on ?ledger, or of the type ?type.
r.get('/general-accounting/books/:bookId/last-narration', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaLastNarration(bookId, { type: req.query.type, ledger: req.query.ledger }));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Memorandum, optional and auto-reversing vouchers ─────────────────────────────────────────────────────────────

r.get('/general-accounting/vouchers/:id/planning', async (req, res, next) => {
  try {
    const { id } = await gaVoucherBookOf(req);
    res.json(await gaVoucherPlanning(id));
  } catch (e) { next(gaMapDbError(e)); }
});

// The maker sets a draft's entry class and its auto-reverse day (body: { entry_class, auto_reverse_on }).
r.put('/general-accounting/vouchers/:id/planning', async (req, res, next) => {
  try {
    const { id, bookId } = await gaVoucherBookOf(req);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json({ planning: await tx((qc, oc) => gaSetVoucherPlanning(qc, oc, id, body, gaActorOf(req, grant))) });
  } catch (e) { next(gaMapDbError(e)); }
});

// "Convert to regular" (body: { submit }): with submit it is submitted at once, which can post and mint, so this route is in MINTING_POSTS.
r.post('/general-accounting/vouchers/:id/convert', async (req, res, next) => {
  try {
    const { id, bookId } = await gaVoucherBookOf(req);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    if (body.submit != null && typeof body.submit !== 'boolean') throw gaError(400, 'GA_BAD_INPUT', 'submit is true or false.', { field: 'submit' });
    res.json(await tx((qc, oc) => gaConvertVoucher(qc, oc, id, gaActorOf(req, grant), { submit: body.submit === true })));
  } catch (e) { next(gaMapDbError(e)); }
});

// Stop the run-due job reversing a posted journal (body: { hold: true, reason }), or let it again ({ hold: false }).
r.post('/general-accounting/vouchers/:id/auto-reversal', async (req, res, next) => {
  try {
    const { id, bookId } = await gaVoucherBookOf(req);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    if (typeof body.hold !== 'boolean') throw gaError(400, 'GA_BAD_INPUT', 'hold is true (stop it) or false (let it run).', { field: 'hold' });
    res.json({ auto_reversal: await tx((qc, oc) => gaSetAutoReversalHold(qc, oc, id, gaActorOf(req, grant), { hold: body.hold, reason: body.reason })) });
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/memo-vouchers', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListMemoVouchers(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/books/:bookId/auto-reversals', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListAutoReversals(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Recurring entries and "Run due now" ──────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/recurring', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'view', bookId);
    res.json(await gaListRecurring(bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/recurring', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaCreateRecurring(qc, oc, bookId, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/recurring/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'recurring', 'view');
    res.json(await gaRecurringView(id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/recurring/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'recurring', 'enter');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaUpdateRecurring(qc, oc, id, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Skip the next run (body: { run_on, reason }).
r.post('/general-accounting/recurring/:id/skip', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'recurring', 'enter');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaSkipRecurring(qc, oc, id, { run_on: body.run_on, reason: body.reason }, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Run one recurring entry up to { as_of } (today by default). A run may submit and post: in MINTING_POSTS.
r.post('/general-accounting/recurring/:id/run', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'recurring', 'enter');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaRunRecurring(qc, oc, id, gaActorOf(req, grant), { asOf: body.as_of })));
  } catch (e) { next(gaMapDbError(e)); }
});

// "Run due now" for the book (body: { as_of }): every recurring entry due, then every auto-reversal due. In MINTING_POSTS.
r.post('/general-accounting/books/:bookId/run-due', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'enter', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaRunDue(qc, oc, bookId, gaActorOf(req, grant), { asOf: body.as_of })));
  } catch (e) { next(gaMapDbError(e)); }
});

// ── Budgets ──────────────────────────────────────────────────────────────────────────────────────────────────────

r.get('/general-accounting/books/:bookId/budgets', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaListBudgets(bookId, { scopeValues: gaScopeValues(grant) }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/books/:bookId/budgets', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    await gaRequire(req, 'budget', bookId);
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaCreateBudget(qc, oc, bookId, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/budgets/:id', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'budget', 'view', { scoped: 'allow' });
    res.json(await gaBudgetView(id, { scopeValues: gaScopeValues(grant) }));
  } catch (e) { next(gaMapDbError(e)); }
});

// Rename a draft budget, or change its notes (body: { name, notes }).
r.put('/general-accounting/budgets/:id', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'budget', 'budget');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaUpdateBudget(qc, oc, id, body, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// A draft budget's rows, replaced (body: { rows: [{ ledger_id | group_id, dims, months: [12 paise] }] }). A department head sets only
// the rows of their departments. The answer is the budget as it now stands, read after the transaction has committed.
r.put('/general-accounting/budgets/:id/lines', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'budget', 'budget', { scoped: 'allow' });
    const body = gaBodyOf(req);
    const scopeValues = gaScopeValues(grant);
    const done = await tx((qc, oc) => gaSetBudgetLines(qc, oc, id, body, gaActorOf(req), { scopeValues }));
    res.json({ ...(await gaBudgetView(id, { scopeValues })), saved: done.saved });
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/budgets/:id/submit', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'budget', 'budget');
    res.json(await tx((qc, oc) => gaMoveBudget(qc, oc, id, 'submit', gaActorOf(req), { roles: grant.roles })));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/budgets/:id/approve', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'budget', 'approve');
    res.json(await tx((qc, oc) => gaMoveBudget(qc, oc, id, 'approve', gaActorOf(req), { roles: grant.roles })));
  } catch (e) { next(gaMapDbError(e)); }
});

// Send a submitted budget back to draft (body: { reason }).
r.post('/general-accounting/budgets/:id/reject', async (req, res, next) => {
  try {
    const { id, grant } = await gaRowGrant(req, 'budget', 'approve');
    const body = gaBodyOf(req);
    res.json(await tx((qc, oc) => gaMoveBudget(qc, oc, id, 'reject', gaActorOf(req), { roles: grant.roles, reason: body.reason })));
  } catch (e) { next(gaMapDbError(e)); }
});

// Archive a budget: an approved one is an Approver's to archive, any other its keeper's. The right is asked for the budget as it
// stands now; the move checks it again on the locked row.
r.post('/general-accounting/budgets/:id/archive', async (req, res, next) => {
  try {
    const id = gaIdOf(req.params.id);
    if (id == null) throw gaError(404, 'GA_NOT_FOUND');
    const found = await one('SELECT book_id, status FROM ga_budgets WHERE id = $1', [id]);
    const grant = await gaRequire(req, found?.status === 'approved' ? 'approve' : 'budget', found?.book_id);
    res.json(await tx((qc, oc) => gaMoveBudget(qc, oc, id, 'archive', gaActorOf(req), { roles: grant.roles })));
  } catch (e) { next(gaMapDbError(e)); }
});

// Copy a year's actuals into a draft budget (body: { from_year_id, dimension_id, natures, uplift_pct, replace }). The answer is the
// budget as it now stands, read after the transaction has committed.
r.post('/general-accounting/budgets/:id/copy-actuals', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'budget', 'budget');
    const body = gaBodyOf(req);
    const done = await tx((qc, oc) => gaCopyActuals(qc, oc, id, body, gaActorOf(req)));
    res.json({ ...(await gaBudgetView(id)), saved: done.saved, copied: done.copied });
  } catch (e) { next(gaMapDbError(e)); }
});

// Revise an approved budget into a new draft version.
r.post('/general-accounting/budgets/:id/revise', async (req, res, next) => {
  try {
    const { id } = await gaRowGrant(req, 'budget', 'budget');
    res.json(await tx((qc, oc) => gaReviseBudget(qc, oc, id, gaActorOf(req))));
  } catch (e) { next(gaMapDbError(e)); }
});

// Budget against actual: ?budget=<id>, ?value=<dimension value id> to take one department, project…, ?unbudgeted=0 to leave out the
// spending no row budgets.
r.get('/general-accounting/books/:bookId/budget-vs-actual', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaBudgetVsActual(bookId, {
      budgetId: req.query.budget, valueId: req.query.value, unbudgeted: !['0', 'false'].includes(req.query.unbudgeted), scopeValues: gaScopeValues(grant),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

// The posted lines behind one figure: ?budget, ?ledger or ?group, ?dims (JSON), ?months (1 = April, with commas), ?value.
r.get('/general-accounting/books/:bookId/budget-vs-actual/lines', async (req, res, next) => {
  try {
    const bookId = gaBookParam(req);
    const grant = await gaRequire(req, 'view', bookId, { scoped: 'allow' });
    res.json(await gaBudgetDrill(bookId, {
      budgetId: req.query.budget, ledgerId: req.query.ledger, groupId: req.query.group, dims: req.query.dims, months: req.query.months,
      valueId: req.query.value, scopeValues: gaScopeValues(grant),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
