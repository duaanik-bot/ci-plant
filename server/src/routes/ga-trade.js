// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md): the book's trade masters, the item lookup the pickers read, and GA's own sales
// orders. The logic is server/src/ga-trade-masters.js. Mounted in app.js after the HSN/SAC directory's router, behind requireAuth and
// moduleGate like every other.
//
//   GET  /general-accounting/trade/settings?book=                 view     the item defaults, overrides, posting rules, follows-goods ledgers
//   PUT  /general-accounting/trade/item-defaults                  ledger   the HSN/SAC, unit and UQC of a kind of ERP item (blank removes it)
//   PUT  /general-accounting/trade/item-overrides                 ledger   the same for one ERP item
//   POST /general-accounting/trade/ledger-rules                   ledger   an item posting rule: purpose × supply × rate → ledger
//   PUT  /general-accounting/trade/ledger-rules/:id               ledger   change or switch one off
//   PUT  /general-accounting/trade/follows-goods                  ledger   mark a charge ledger "GST follows the goods", or unmark it
//   GET  /general-accounting/trade/addresses?book=&ledger=        view     a party ledger's addresses (and a first one from the ERP)
//   POST /general-accounting/trade/addresses                      ledger   add an address to a party ledger
//   PUT  /general-accounting/trade/addresses/:id                  ledger   change one
//   GET  /general-accounting/trade/items?book=&party=&side=&scope=&q=&limit=   view   the ERP items a picker offers, each with what it fills
//   GET  /general-accounting/sales-orders?book=&party=&status=     view     the book's sales orders, with their shown status
//   GET  /general-accounting/sales-orders/pending-lines?book=&party=   view the lines a party's invoice can bill, earliest due first
//   GET  /general-accounting/sales-orders/:id                      view     one order, its lines and what is pending on each
//   POST /general-accounting/sales-orders                          enter    make one (the customer's PO number; a duplicate asks to confirm)
//   PUT  /general-accounting/sales-orders/:id                      enter    amend an open one
//   POST /general-accounting/sales-orders/:id/close                enter    close a line short, or the whole order, with a reason
//   POST /general-accounting/sales-orders/:id/reopen               enter    undo it, with a reason
//   POST /general-accounting/sales-orders/:id/cancel               enter    cancel one nothing has billed, with a reason
// The logic of the orders is server/src/ga-sales-orders.js. pending-lines is declared before :id.
//
// Its routes keep the module's rules: each is written  r.<verb>('/general-accounting/…'  at column 0 with its handler inline
// (mint-routes-join-once.test.js reads them that way), asks gaRequire(req, cap, bookId) BEFORE it opens a transaction, does its work in
// tx((qc, oc) => …), audits every write, and ends
//   catch (e) { next(gaMapDbError(e)); }
// Every route refuses a grant limited to some departments (gaRequire's default). Nothing here mints a number, so none of these routes is in
// client/src/lib/writeOnce.js MINTING_POSTS.
import { Router } from 'express';
import { q, tx } from '../db.js';
import { gaRequire } from '../ga-access.js';
import { gaError, gaMapDbError } from '../ga-errors.js';
import { gaIdOf } from '../ga-masters.js';
import {
  gaCreateLedgerRule, gaCreatePartyAddress, gaPartyAddresses, gaSaveItemDefault, gaSaveItemOverride, gaSetFollowsGoods, gaTradeSettings,
  gaTradeItems, gaUpdateLedgerRule, gaUpdatePartyAddress,
} from '../ga-trade-masters.js';
import {
  gaCancelOrder, gaCloseOrder, gaCreateOrder, gaOrderList, gaOrderView, gaPendingLines, gaReopenOrder, gaUpdateOrder,
} from '../ga-sales-orders.js';

const r = Router();

// The JSON object a write was sent. An array or a bare value is not one.
function gaTradeBody(req) {
  const body = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaError(400, 'GA_BAD_INPUT', 'Send the details as a JSON object.');
  return body;
}
function gaBodyBook(body) {
  const id = gaIdOf(body.book_id);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book_id' });
  return id;
}
function gaQueryBook(query) {
  const id = gaIdOf(query.book);
  if (id == null) throw gaError(400, 'GA_BAD_INPUT', 'Say which book this is for.', { field: 'book' });
  return id;
}
// The book a row of a table belongs to, or a 404.
async function gaBookOfRow(table, id) {
  const rowId = gaIdOf(id);
  const row = rowId == null ? null : (await q(`SELECT book_id FROM ${table} WHERE id = $1`, [rowId]))[0];
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  return row.book_id;
}
const gaActor = (req, grant) => ({ id: req.user.id, name: req.user.name, roles: grant.roles });

r.get('/general-accounting/trade/settings', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaTradeSettings(q, bookId));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/trade/item-defaults', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaSaveItemDefault(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/trade/item-overrides', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaSaveItemOverride(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/trade/ledger-rules', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaCreateLedgerRule(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/trade/ledger-rules/:id', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', await gaBookOfRow('ga_item_ledger_rules', req.params.id));
    res.json(await tx((qc, oc) => gaUpdateLedgerRule(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/trade/follows-goods', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaSetFollowsGoods(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/trade/addresses', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPartyAddresses(q, bookId, req.query.ledger));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/trade/addresses', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaCreatePartyAddress(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/trade/addresses/:id', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'ledger', await gaBookOfRow('ga_party_addresses', req.params.id));
    res.json(await tx((qc, oc) => gaUpdatePartyAddress(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/trade/items', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    const limit = gaIdOf(req.query.limit);
    res.json(await gaTradeItems(q, bookId, {
      partyLedgerId: req.query.party ?? null, side: req.query.side ?? 'sales', scope: req.query.scope ?? 'party',
      q: typeof req.query.q === 'string' ? req.query.q : '', ...(limit == null ? {} : { limit }),
    }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/sales-orders', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaOrderList(q, bookId, { partyLedgerId: req.query.party ?? null, status: typeof req.query.status === 'string' ? req.query.status : null }));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/sales-orders/pending-lines', async (req, res, next) => {
  try {
    const bookId = gaQueryBook(req.query);
    await gaRequire(req, 'view', bookId);
    res.json(await gaPendingLines(q, bookId, req.query.party));
  } catch (e) { next(gaMapDbError(e)); }
});

r.get('/general-accounting/sales-orders/:id', async (req, res, next) => {
  try {
    const bookId = await gaBookOfRow('ga_sales_orders', req.params.id);
    await gaRequire(req, 'view', bookId);
    res.json(await gaOrderView(q, bookId, req.params.id));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/sales-orders', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'enter', gaBodyBook(body));
    res.json(await tx((qc, oc) => gaCreateOrder(qc, oc, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.put('/general-accounting/sales-orders/:id', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'enter', await gaBookOfRow('ga_sales_orders', req.params.id));
    res.json(await tx((qc, oc) => gaUpdateOrder(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/sales-orders/:id/close', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'enter', await gaBookOfRow('ga_sales_orders', req.params.id));
    res.json(await tx((qc, oc) => gaCloseOrder(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/sales-orders/:id/reopen', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'enter', await gaBookOfRow('ga_sales_orders', req.params.id));
    res.json(await tx((qc, oc) => gaReopenOrder(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

r.post('/general-accounting/sales-orders/:id/cancel', async (req, res, next) => {
  try {
    const body = gaTradeBody(req);
    const grant = await gaRequire(req, 'enter', await gaBookOfRow('ga_sales_orders', req.params.id));
    res.json(await tx((qc, oc) => gaCancelOrder(qc, oc, req.params.id, body, gaActor(req, grant))));
  } catch (e) { next(gaMapDbError(e)); }
});

export default r;
