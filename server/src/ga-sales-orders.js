// General Accounting — its own sales orders (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.6, §8.18; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 8, 9). The work behind the sales-order routes of routes/ga-trade.js.
//
// An order never posts: it is in no balance, report or return. Its number is the customer's PO number, typed; the same number twice for one
// party asks to confirm. Its lines are ERP items, stamped as the ERP holds them at the save. What is pending on a line is computed, never
// stored: ordered − billed − closed short, where billed is the quantity on the lines of posted, unreversed sales invoices that name it
// (GA_ORDER_FIGURES_SQL); what drafts bill shows apart. Warn, don't refuse: over-billing, a cut below what is billed, closing a line drafts
// bill — each a warning. An order edit locks the order row, then its lines in id order; a posting locks the lines it bills in the same order
// (gaTradeOnPost), so the two take turns. Every create, change, close, reopen and cancel appends its audit row in the route's transaction.
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaRateText } from './ga-tax.js';
import { gaActiveRules } from './ga-tax-rules.js';
import { gaBillDate } from './ga-vouchers.js';
import { gaArapPartySides } from './ga-post-hooks.js';
import { gaArapGstRuleFor } from './ga-arap-build.js';
import { gaCleanHsn, gaCleanUnit, gaCleanUqc, gaErpItemsByKeys, gaTradeFillFacts } from './ga-trade-masters.js';
import { gaArapLineValue, gaArapQtyE3, gaArapUnitRateE4 } from '../../client/src/lib/general-accounting/arap.js';
import { GA_ITEM_SOURCES, gaItemKey, gaItemTaxFill, gaOrderLineFigures, gaOrderStatusOf } from '../../client/src/lib/general-accounting/trade.js';
import { gaFromPaise } from '../../client/src/lib/general-accounting/money.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LINES_MAX = 200;

function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A sales order write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}
function gaBody(input) {
  if (!isObject(input)) throw gaBad('Send the details as a JSON object.');
  return input;
}
function gaReason(value) {
  const reason = gaOptionalText(value, 'reason', 500);
  if (!reason) throw gaBad('Say why.', 'reason');
  return reason;
}

// ── What is pending ───────────────────────────────────────────────────────────────────────────

// Per order line ($1 the ids): what was ordered, closed short, billed (the rows of posted, unreversed sales invoices naming it) and on drafts
// (draft or submitted sales invoices, $2 one voucher left out: the one being saved), all in thousandths of a unit.
export const GA_ORDER_FIGURES_SQL = `
  SELECT ol.id, ol.order_id,
         ROUND(ol.qty * 1000)::float8 AS ordered_e3, ROUND(ol.closed_qty * 1000)::float8 AS closed_e3,
         ROUND(COALESCE((SELECT SUM(al.qty) FROM ga_arap_lines al JOIN ga_vouchers v ON v.id = al.voucher_id
                          WHERE al.order_line_id = ol.id AND v.voucher_type = 'sales' AND v.status = 'posted'
                            AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL), 0) * 1000)::float8 AS billed_e3,
         ROUND(COALESCE((SELECT SUM(al.qty) FROM ga_arap_lines al JOIN ga_vouchers v ON v.id = al.voucher_id
                          WHERE al.order_line_id = ol.id AND v.voucher_type = 'sales' AND v.status IN ('draft', 'submitted')
                            AND v.id <> COALESCE($2::int, 0)), 0) * 1000)::float8 AS drafts_e3
    FROM ga_sales_order_lines ol WHERE ol.id = ANY($1::int[])`;

// Map line id → { ordered_e3, billed_e3, drafts_e3, closed_e3, open_e3, pending_e3, over_e3 }.
export async function gaOrderFiguresOf(rd, lineIds, exceptVoucherId = null) {
  if (!lineIds.length) return new Map();
  const rows = await rd(GA_ORDER_FIGURES_SQL, [lineIds, exceptVoucherId]);
  return new Map(rows.map(r => {
    const f = { ordered_e3: Number(r.ordered_e3), billed_e3: Number(r.billed_e3), drafts_e3: Number(r.drafts_e3), closed_e3: Number(r.closed_e3) };
    return [r.id, { ...f, ...gaOrderLineFigures(f) }];
  }));
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────

const ORDER_COLS = `o.id, o.book_id, o.party_ledger_id, l.name AS party_name, o.order_no, o.order_date, o.our_ref, o.due_date, o.payment_terms, o.narration,
  o.status, o.status_reason, o.status_by, o.status_at, o.created_by, o.created_at, o.updated_by, o.updated_at`;
const LINE_COLS = `id, book_id, order_id, line_no, item_source, item_id, item_code, item_name, party_item_code, description, qty, unit, uqc, rate, amount,
  hsn_sac, gst_rate, due_date, closed_qty, closed_reason, closed_by, closed_at`;

// One order with its lines and their figures (GET /general-accounting/sales-orders/:id): { order, lines, shown_status }.
export async function gaOrderView(rd, bookId, id) {
  const orderId = gaIdOf(id);
  const order = orderId == null ? null
    : (await rd(`SELECT ${ORDER_COLS} FROM ga_sales_orders o JOIN ga_ledgers l ON l.id = o.party_ledger_id WHERE o.id = $1`, [orderId]))[0];
  if (!order || order.book_id !== bookId) throw gaError(404, 'GA_NOT_FOUND');
  const lines = await rd(`SELECT ${LINE_COLS} FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY line_no`, [orderId]);
  const figures = await gaOrderFiguresOf(rd, lines.map(l => l.id));
  const out = lines.map(l => ({ ...l, ...figures.get(l.id) }));
  return { order, lines: out, shown_status: gaOrderStatusOf(order, out) };
}

// The book's orders (GET /general-accounting/sales-orders?book&party&status): newest first, each with its shown status and its figures summed
// (quantities in thousandths; the ordered and the pending value in paise). `status` filters by the shown status.
export async function gaOrderList(rd, bookId, { partyLedgerId = null, status = null } = {}) {
  const party = partyLedgerId == null || partyLedgerId === '' ? null : gaIdOf(partyLedgerId);
  const orders = await rd(
    `SELECT ${ORDER_COLS} FROM ga_sales_orders o JOIN ga_ledgers l ON l.id = o.party_ledger_id
      WHERE o.book_id = $1 AND ($2::int IS NULL OR o.party_ledger_id = $2) ORDER BY o.order_date DESC, o.id DESC LIMIT 1000`, [bookId, party]);
  const lines = orders.length ? await rd('SELECT id, order_id, qty, rate FROM ga_sales_order_lines WHERE order_id = ANY($1::int[])', [orders.map(o => o.id)]) : [];
  const figures = await gaOrderFiguresOf(rd, lines.map(l => l.id));
  const byOrder = new Map(orders.map(o => [o.id, []]));
  for (const l of lines) byOrder.get(l.order_id).push({ ...l, ...figures.get(l.id) });
  const out = orders.map(o => {
    const ls = byOrder.get(o.id);
    const value = e3Of => ls.reduce((sum, l) => sum + Math.round((e3Of(l) / 1000) * Number(l.rate) * 100), 0);
    return {
      ...o, shown_status: gaOrderStatusOf(o, ls), lines: ls.length,
      ordered_e3: ls.reduce((s, l) => s + l.ordered_e3, 0), pending_e3: ls.reduce((s, l) => s + l.pending_e3, 0),
      ordered_value_paise: value(l => l.ordered_e3), pending_value_paise: value(l => l.pending_e3),
    };
  });
  return { orders: status ? out.filter(o => o.shown_status === status) : out };
}

// The lines a party's invoice can bill (GET /general-accounting/sales-orders/pending-lines?book&party): of its open orders, the lines with
// something pending, earliest due first (the line's due date, else the order's, else its date), each with its order's number and date.
export async function gaPendingLines(rd, bookId, partyLedgerId) {
  const party = gaIdOf(partyLedgerId);
  if (party == null) throw gaBad('Say which party.', 'party');
  const rows = await rd(
    `SELECT ol.id AS line_id, ol.order_id, ol.line_no, ol.item_source, ol.item_id, ol.item_code, ol.item_name, ol.party_item_code, ol.description,
            ol.unit, ol.uqc, ol.hsn_sac, ol.rate, ol.gst_rate, COALESCE(ol.due_date, o.due_date, o.order_date) AS due_date, o.order_no, o.order_date
       FROM ga_sales_order_lines ol JOIN ga_sales_orders o ON o.id = ol.order_id
      WHERE o.book_id = $1 AND o.party_ledger_id = $2 AND o.status = 'open'`, [bookId, party]);
  const figures = await gaOrderFiguresOf(rd, rows.map(r => r.line_id));
  const lines = rows.map(r => ({ ...r, ...figures.get(r.line_id) })).filter(r => r.pending_e3 > 0)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.order_no.localeCompare(b.order_no) || a.line_no - b.line_no);
  return { lines };
}

// ── Cleaning ──────────────────────────────────────────────────────────────────────────────────

// A customer-side party ledger of the book, or a 400 at party_ledger_id.
async function gaOrderPartyOf(rd, bookId, ledgerId) {
  const id = gaIdOf(ledgerId);
  const l = id == null ? null : (await rd('SELECT id, book_id, name, active FROM ga_ledgers WHERE id = $1', [id]))[0];
  if (!l || l.book_id !== bookId) throw gaBad("That party isn't one of this book's ledgers.", 'party_ledger_id');
  if ((await gaArapPartySides(rd, bookId, [id])).get(id) !== 'receivable') throw gaBad(`${l.name} isn't a customer's ledger: a sales order is a customer's.`, 'party_ledger_id');
  return l;
}

// The header, in one spelling; `was` is the order an edit starts from (what is not sent stays).
function gaOrderHead(raw, was = null) {
  const pick = key => (has(raw, key) ? raw[key] : was?.[key]);
  const no = gaOptionalText(pick('order_no'), 'order_no', 60);
  if (!no) throw gaBad("Give the order number: the customer's PO number.", 'order_no');
  const date = gaBillDate(pick('order_date'), 'order_date', 'The order date');
  if (!date) throw gaBad('Give the order date.', 'order_date');
  return {
    order_no: no.replace(/\s+/g, ' '), order_date: date, our_ref: gaOptionalText(pick('our_ref'), 'our_ref', 100),
    due_date: gaBillDate(pick('due_date'), 'due_date', 'The due date'), payment_terms: gaOptionalText(pick('payment_terms'), 'payment_terms', 200),
    narration: gaOptionalText(pick('narration'), 'narration', 2000),
  };
}

// The lines, each an ERP item stamped as the ERP holds it now, its HSN, unit and UQC filled from the item's (§8.3) when blank, the GST rate the
// rule gives on the order date (shown only), its amount, and its due date (the header's when blank).
async function gaOrderLines(rd, bookId, raw, head) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > LINES_MAX) throw gaBad(`An order has 1 to ${LINES_MAX} lines.`, 'lines');
  const parsed = raw.map((l, i) => {
    const at = `lines[${i}]`;
    if (!isObject(l)) throw gaBad(`Line ${i + 1} must be an object.`, at);
    const source = l.item?.source;
    const itemId = gaIdOf(l.item?.id);
    if (!GA_ITEM_SOURCES.includes(source) || itemId == null) throw gaBad(`Line ${i + 1}: choose the item.`, `${at}.item`);
    const qtyText = typeof l.qty === 'number' ? String(l.qty) : typeof l.qty === 'string' ? l.qty.trim() : '';
    if (!(gaArapQtyE3(qtyText) > 0)) throw gaBad(`Line ${i + 1}: give the quantity ordered.`, `${at}.qty`);
    const rateText = l.rate == null || l.rate === '' ? '0' : String(l.rate).trim();
    if (gaArapUnitRateE4(rateText) == null) throw gaBad(`Line ${i + 1}: the rate is rupees with at most four decimals.`, `${at}.rate`);
    return {
      id: gaIdOf(l.id), source, item_id: itemId, qty: qtyText, rate: rateText, description: gaOptionalText(l.description, `${at}.description`, 500),
      unit: gaCleanUnit(l.unit, `${at}.unit`), uqc: gaCleanUqc(l.uqc, `${at}.uqc`), hsn_sac: gaCleanHsn(l.hsn_sac, `${at}.hsn_sac`),
      due_date: gaBillDate(l.due_date, `${at}.due_date`, `Line ${i + 1}'s due date`),
    };
  });
  const items = await gaErpItemsByKeys(rd, parsed.map(p => ({ source: p.source, id: p.item_id })));
  const facts = await gaTradeFillFacts(rd, bookId);
  const rules = (await gaActiveRules(rd, bookId, { date: head.order_date })).filter(r => r.area === 'gst_rate');
  return parsed.map((p, i) => {
    const key = gaItemKey(p.source, p.item_id);
    const erp = items.get(key);
    if (!erp) throw gaBad(`Line ${i + 1}: that item isn't one of the ERP's.`, `lines[${i}].item`);
    const fill = gaItemTaxFill({ item: erp, override: facts.overrides.get(key) ?? null, defaults: facts.defaults, hsnUqc: facts.hsnUqc });
    const hsn = p.hsn_sac ?? fill.hsn_sac;
    const found = hsn ? gaArapGstRuleFor(rules, hsn, head.order_date) : null;
    return {
      ...p, item_code: erp.code ?? null, item_name: erp.name, party_item_code: erp.party_item_code ?? null, hsn_sac: hsn,
      unit: p.unit ?? fill.unit, uqc: p.uqc ?? fill.uqc, gst_rate: found ? gaRateText(found.rate_e4) : null,
      amount: gaFromPaise(gaArapLineValue(p.qty, p.rate) ?? 0), due_date: p.due_date ?? head.due_date ?? null,
    };
  });
}

// Another open or closed order of the party with the same number (capitals and small alike), or null. `sourceType` passes over the orders
// of that source (an import's orders are found again by their source key instead).
async function gaOrderDuplicate(rd, bookId, partyId, orderNo, exceptId = null, sourceType = null) {
  return (await rd(
    `SELECT id, order_no, order_date FROM ga_sales_orders WHERE book_id = $1 AND party_ledger_id = $2 AND lower(btrim(order_no)) = lower(btrim($3))
        AND status <> 'cancelled' AND id <> COALESCE($4::int, 0) AND ($5::text IS NULL OR source_type IS DISTINCT FROM $5::text) ORDER BY id LIMIT 1`,
    [bookId, partyId, orderNo, exceptId, sourceType]))[0] ?? null;
}

// What the audit trail keeps of an order: its header and its lines.
const gaOrderAudit = view => ({
  order: view.order, shown_status: view.shown_status,
  lines: view.lines.map(l => ({ id: l.id, line_no: l.line_no, item_source: l.item_source, item_id: l.item_id, item_name: l.item_name, qty: l.qty, rate: l.rate,
    unit: l.unit, uqc: l.uqc, hsn_sac: l.hsn_sac, due_date: l.due_date, closed_qty: l.closed_qty })),
});
const INSERT_LINE = `INSERT INTO ga_sales_order_lines (book_id, order_id, line_no, item_source, item_id, item_code, item_name, party_item_code, description, qty, unit, uqc,
  rate, amount, hsn_sac, gst_rate, due_date, created_by_id, created_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric, $11, $12, $13::numeric, $14::numeric, $15, $16::numeric, $17, $18, $19)`;
const lineArgs = (bookId, orderId, lineNo, l, by) => [bookId, orderId, lineNo, l.source, l.item_id, l.item_code, l.item_name, l.party_item_code, l.description,
  l.qty, l.unit, l.uqc, l.rate, l.amount, l.hsn_sac, l.gst_rate, l.due_date, by.id, by.name];

// ── Writing ───────────────────────────────────────────────────────────────────────────────────

// Make an order (POST /general-accounting/sales-orders): { book_id, party_ledger_id, order_no, order_date, our_ref, due_date, payment_terms,
// narration, lines: [{ item, description, qty, unit, uqc, rate, hsn_sac, due_date }], confirm_duplicate }. Answers { order, warnings }.
export async function gaCreateOrder(qc, oc, input, actor) {
  return gaMakeOrder(qc, oc, input, actor, { confirmDuplicate: input?.confirm_duplicate === true });
}

// The order itself, as gaCreateOrder makes it, with the same checks; the migration's orders import (ga-mig-orders.js) makes its orders
// here too. `source` ({ type, key, entries, fingerprint }: Tally's order, say) writes the order's four source columns, and its duplicate
// check passes over the orders of the same source, which are found again by their source key instead. `confirmDuplicate` saves an order
// whose party already has that number, with a warning. Answers { order, warnings }.
export async function gaMakeOrder(qc, oc, input, actor, { source = null, confirmDuplicate = false } = {}) {
  const by = gaWho(actor);
  const body = gaBody(input);
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const party = await gaOrderPartyOf(qc, bookId, body.party_ledger_id);
  const head = gaOrderHead(body);
  const lines = await gaOrderLines(qc, bookId, body.lines, head);
  const warnings = [];
  const dup = await gaOrderDuplicate(qc, bookId, party.id, head.order_no, null, source?.type ?? null);
  if (dup) {
    if (confirmDuplicate !== true) {
      throw gaError(409, 'GA_ORDER_DUPLICATE', `${party.name} already has order ${dup.order_no} of ${dup.order_date}. Is this the same order twice? Confirm to save it anyway.`,
        { order_id: dup.id });
    }
    warnings.push({ kind: 'order_duplicate', message: `${party.name} has another order numbered ${dup.order_no} (of ${dup.order_date}): saved as you confirmed.` });
  }
  const made = await oc(
    `INSERT INTO ga_sales_orders (book_id, party_ledger_id, order_no, order_date, our_ref, due_date, payment_terms, narration, created_by_id, created_by,
                                  source_type, source_key, source_entries, source_fingerprint)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14) RETURNING id`,
    [bookId, party.id, head.order_no, head.order_date, head.our_ref, head.due_date, head.payment_terms, head.narration, by.id, by.name,
      source?.type ?? null, source?.key ?? null, source ? JSON.stringify(source.entries ?? []) : null, source?.fingerprint ?? null]);
  for (const [i, l] of lines.entries()) await qc(INSERT_LINE, lineArgs(bookId, made.id, i + 1, l, by));
  const view = await gaOrderView(qc, bookId, made.id);
  await gaAudit(qc, { bookId, entity: 'sales_order', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: gaOrderAudit(view),
    ...(source ? { source: 'import' } : {}) });
  return { order: view, warnings };
}

// The order row and its lines, locked in the order an edit and a posting both take them: the order, then its lines by id.
async function gaLockOrder(qc, oc, orderId) {
  const order = await oc('SELECT * FROM ga_sales_orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!order) throw gaError(404, 'GA_NOT_FOUND');
  const lines = await qc('SELECT * FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY id FOR UPDATE', [orderId]);
  return { order, lines };
}
const notOpen = order => gaError(409, 'GA_ORDER_NOT_OPEN', `Order ${order.order_no} is ${order.status}: ${order.status === 'closed' ? 'reopen it first' : 'a cancelled order stays cancelled'}.`);

// Amend an open order (PUT /general-accounting/sales-orders/:id): its header, and its lines when `lines` is sent (each existing one by its
// `id`, a new one without). A line left out that invoices name stays, its remainder closed short (§8.6); one only drafts name is refused,
// for those drafts point at it. A quantity cut below what is billed warns. Answers { order, warnings }.
export async function gaUpdateOrder(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const orderId = gaIdOf(id);
  if (orderId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaBody(input);
  const { order, lines: was } = await gaLockOrder(qc, oc, orderId);
  if (order.status !== 'open') throw notOpen(order);
  if (has(body, 'party_ledger_id') && gaIdOf(body.party_ledger_id) !== order.party_ledger_id) {
    throw gaBad("An order's party doesn't change: cancel it and make one for the other party.", 'party_ledger_id');
  }
  const before = await gaOrderView(qc, order.book_id, orderId);
  const head = gaOrderHead(body, order);
  const warnings = [];
  if (head.order_no.toLowerCase() !== order.order_no.toLowerCase()) {
    const dup = await gaOrderDuplicate(qc, order.book_id, order.party_ledger_id, head.order_no, orderId);
    if (dup && body.confirm_duplicate !== true) {
      throw gaError(409, 'GA_ORDER_DUPLICATE', `This party already has order ${dup.order_no} of ${dup.order_date}. Confirm to number this one the same.`, { order_id: dup.id });
    }
    if (dup) warnings.push({ kind: 'order_duplicate', message: `This party has another order numbered ${dup.order_no}: saved as you confirmed.` });
  }
  await qc(`UPDATE ga_sales_orders SET order_no = $2, order_date = $3, our_ref = $4, due_date = $5, payment_terms = $6, narration = $7,
                   updated_by_id = $8, updated_by = $9, updated_at = now() WHERE id = $1`,
  [orderId, head.order_no, head.order_date, head.our_ref, head.due_date, head.payment_terms, head.narration, by.id, by.name]);
  if (has(body, 'lines')) {
    const lines = await gaOrderLines(qc, order.book_id, body.lines, head);
    const mine = new Map(was.map(l => [l.id, l]));
    for (const l of lines) if (l.id != null && !mine.has(l.id)) throw gaBad(`Line ${l.id} isn't one of this order's.`, 'lines');
    const figures = await gaOrderFiguresOf(qc, was.map(l => l.id));
    const sent = new Set(lines.filter(l => l.id != null).map(l => l.id));
    for (const old of was.filter(l => !sent.has(l.id))) {
      const uses = await qc(
        `SELECT v.id, v.status FROM ga_arap_lines al JOIN ga_vouchers v ON v.id = al.voucher_id WHERE al.order_line_id = $1 ORDER BY v.id`, [old.id]);
      const drafts = uses.filter(u => u.status === 'draft' || u.status === 'submitted');
      if (drafts.length) {
        throw gaError(409, 'GA_ORDER_LINE_ON_DRAFTS', `Line ${old.line_no} (${old.item_name}) is on ${plural(drafts.length, 'invoice not yet posted', 'invoices not yet posted')}: take it off ${drafts.length === 1 ? 'that' : 'those'} first, or close the line short.`,
          { field: 'lines', drafts: drafts.map(d => d.id) });
      }
      if (uses.length) {
        // invoices name it: it stays, and what is left of it is closed short
        await qc(`UPDATE ga_sales_order_lines SET closed_qty = GREATEST(qty - $2::numeric, 0), closed_reason = 'Removed from the order', closed_by_id = $3,
                         closed_by = $4, closed_at = now() WHERE id = $1`, [old.id, (figures.get(old.id)?.billed_e3 ?? 0) / 1000, by.id, by.name]);
        warnings.push({ kind: 'order_line_kept', message: `Line ${old.line_no} (${old.item_name}) is on invoices already, so it stays on the order, closed short.`, line_id: old.id });
      } else {
        await qc('DELETE FROM ga_sales_order_lines WHERE id = $1', [old.id]);
      }
    }
    let next = Math.max(0, ...was.map(l => l.line_no));
    for (const l of lines) {
      if (l.id == null) { next += 1; await qc(INSERT_LINE, lineArgs(order.book_id, orderId, next, l, by)); continue; }
      const billed = figures.get(l.id)?.billed_e3 ?? 0;
      if (gaArapQtyE3(l.qty) < billed) {
        warnings.push({ kind: 'order_cut_below_billed', message: `Line ${mine.get(l.id).line_no}: ${l.qty} is below the ${billed / 1000} billed already.`, line_id: l.id });
      }
      await qc(`UPDATE ga_sales_order_lines SET item_source = $2, item_id = $3, item_code = $4, item_name = $5, party_item_code = $6, description = $7,
                       qty = $8::numeric, unit = $9, uqc = $10, rate = $11::numeric, amount = $12::numeric, hsn_sac = $13, gst_rate = $14::numeric, due_date = $15,
                       updated_by_id = $16, updated_by = $17, updated_at = now() WHERE id = $1`,
      [l.id, l.source, l.item_id, l.item_code, l.item_name, l.party_item_code, l.description, l.qty, l.unit, l.uqc, l.rate, l.amount, l.hsn_sac, l.gst_rate,
        l.due_date, by.id, by.name]);
    }
  }
  const after = await gaOrderView(qc, order.book_id, orderId);
  await gaAudit(qc, { bookId: order.book_id, entity: 'sales_order', entityId: orderId, action: 'edit', userId: by.id, userName: by.name,
    before: gaOrderAudit(before), after: gaOrderAudit(after) });
  return { order: after, warnings };
}

// Close a line short, or the whole order (POST /general-accounting/sales-orders/:id/close): { line_id?, reason }. What is left of a line after
// what is billed is closed; drafts billing a closed line warn. Answers { order, warnings }.
export async function gaCloseOrder(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const orderId = gaIdOf(id);
  if (orderId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaBody(input ?? {});
  const reason = gaReason(body.reason);
  const lineId = body.line_id == null ? null : gaIdOf(body.line_id);
  const { order, lines } = await gaLockOrder(qc, oc, orderId);
  if (order.status !== 'open') throw notOpen(order);
  // The whole order closes the lines still open; a line closed before (short on its own, or removed from the order) keeps its own close and
  // reason, so the order's reopen can undo the order's close alone (final review I5).
  const targets = lineId == null ? lines.filter(l => l.closed_at == null) : lines.filter(l => l.id === lineId);
  if (lineId != null && !targets.length) throw gaBad("That line isn't one of this order's.", 'line_id');
  const figures = await gaOrderFiguresOf(qc, targets.map(l => l.id));
  const warnings = [];
  for (const l of targets) {
    const f = figures.get(l.id);
    await qc(`UPDATE ga_sales_order_lines SET closed_qty = GREATEST(qty - $2::numeric, 0), closed_reason = $3, closed_by_id = $4, closed_by = $5, closed_at = now()
               WHERE id = $1`, [l.id, f.billed_e3 / 1000, reason, by.id, by.name]);
    if (f.drafts_e3 > 0) warnings.push({ kind: 'drafts_on_closed', message: `Line ${l.line_no} (${l.item_name}) is closed with ${f.drafts_e3 / 1000} on invoices not yet posted.`, line_id: l.id });
  }
  if (lineId == null) {
    await qc(`UPDATE ga_sales_orders SET status = 'closed', status_reason = $2, status_by_id = $3, status_by = $4, status_at = now() WHERE id = $1`,
      [orderId, reason, by.id, by.name]);
  }
  await gaAudit(qc, { bookId: order.book_id, entity: 'sales_order', entityId: orderId, action: 'close', userId: by.id, userName: by.name, reason,
    after: { line_id: lineId, lines: targets.map(l => l.id) } });
  return { order: await gaOrderView(qc, order.book_id, orderId), warnings };
}

// Undo a close (POST /general-accounting/sales-orders/:id/reopen): { line_id?, reason }. A line's closed quantity goes back to nothing; the
// whole order reopens with the lines its own close closed (a line closed on its own before stays closed). A cancelled order stays
// cancelled. Answers { order, warnings }.
export async function gaReopenOrder(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const orderId = gaIdOf(id);
  if (orderId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaBody(input ?? {});
  const reason = gaReason(body.reason);
  const lineId = body.line_id == null ? null : gaIdOf(body.line_id);
  const { order, lines } = await gaLockOrder(qc, oc, orderId);
  if (order.status === 'cancelled' || (lineId != null && order.status !== 'open')) throw notOpen(order);
  // The whole order reopens the lines its close closed — closed in that close's transaction, so at its very moment (now() is the
  // transaction's) — and a line closed on its own before stays closed (final review I5). An open order's reopen undoes nothing of its lines.
  const closedWith = order.status === 'closed' && order.status_at != null ? new Date(order.status_at).getTime() : null;
  const targets = lineId == null
    ? lines.filter(l => closedWith != null && l.closed_at != null && new Date(l.closed_at).getTime() === closedWith)
    : lines.filter(l => l.id === lineId);
  if (lineId != null && !targets.length) throw gaBad("That line isn't one of this order's.", 'line_id');
  for (const l of targets) {
    await qc('UPDATE ga_sales_order_lines SET closed_qty = 0, closed_reason = NULL, closed_by_id = NULL, closed_by = NULL, closed_at = NULL WHERE id = $1', [l.id]);
  }
  if (lineId == null) {
    await qc(`UPDATE ga_sales_orders SET status = 'open', status_reason = $2, status_by_id = $3, status_by = $4, status_at = now() WHERE id = $1`,
      [orderId, reason, by.id, by.name]);
  }
  await gaAudit(qc, { bookId: order.book_id, entity: 'sales_order', entityId: orderId, action: 'reopen', userId: by.id, userName: by.name, reason,
    after: { line_id: lineId, lines: targets.map(l => l.id) } });
  return { order: await gaOrderView(qc, order.book_id, orderId), warnings: [] };
}

// Cancel an order nothing has billed (POST /general-accounting/sales-orders/:id/cancel): { reason }. One with billing is refused, and the
// screen offers to close it short instead. Drafts that name it warn: their next save refuses the line. Answers { order, warnings }.
export async function gaCancelOrder(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const orderId = gaIdOf(id);
  if (orderId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaBody(input ?? {});
  const reason = gaReason(body.reason);
  const { order, lines } = await gaLockOrder(qc, oc, orderId);
  if (order.status === 'cancelled') throw notOpen(order);
  const figures = await gaOrderFiguresOf(qc, lines.map(l => l.id));
  const billed = lines.filter(l => figures.get(l.id).billed_e3 > 0);
  if (billed.length) {
    throw gaError(409, 'GA_ORDER_BILLED', `Order ${order.order_no} is billed already on ${plural(billed.length, 'line')}: close it short instead.`);
  }
  const warnings = lines.some(l => figures.get(l.id).drafts_e3 > 0)
    ? [{ kind: 'drafts_on_cancelled', message: `Invoices not yet posted bill this order: they will be refused the order's lines when saved again.` }] : [];
  await qc(`UPDATE ga_sales_orders SET status = 'cancelled', status_reason = $2, status_by_id = $3, status_by = $4, status_at = now() WHERE id = $1`,
    [orderId, reason, by.id, by.name]);
  await gaAudit(qc, { bookId: order.book_id, entity: 'sales_order', entityId: orderId, action: 'cancel', userId: by.id, userName: by.name, reason,
    before: { status: order.status }, after: { status: 'cancelled' } });
  return { order: await gaOrderView(qc, order.book_id, orderId), warnings };
}

// A sales invoice just posted (ga-post-hooks.js gaArapOnPost, in the posting's transaction): the order lines its rows bill are locked, in
// id order — an order edit locks the same lines, so the two take turns, and two postings of one line cannot both miss each other — and
// their figures read again, now counting this posting. A line whose order is cancelled refuses the posting, as it refuses a save (final
// review I1: a draft saved before the cancel, then submitted or approved, would otherwise bill a cancelled order; a cancel waits for these
// line locks, so the two cannot cross). Every line billed over warns `order_over_posted`. Answers the warnings.
export async function gaTradeOnPost(qc, oc, voucher) {
  if (voucher?.voucher_type !== 'sales') return [];
  const ids = (await qc('SELECT DISTINCT order_line_id FROM ga_arap_lines WHERE voucher_id = $1 AND order_line_id IS NOT NULL', [voucher.id]))
    .map(r => r.order_line_id);
  if (!ids.length) return [];
  const locked = await qc('SELECT id, line_no, item_name, order_id FROM ga_sales_order_lines WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [ids]);
  const cancelled = await qc(`SELECT order_no FROM ga_sales_orders WHERE id = ANY($1::int[]) AND status = 'cancelled' ORDER BY id`,
    [[...new Set(locked.map(l => l.order_id))]]);
  if (cancelled.length) {
    throw gaError(409, 'GA_ORDER_NOT_OPEN', `Order ${cancelled.map(o => o.order_no).join(', ')} is cancelled: this invoice still bills ${cancelled.length === 1 ? 'its line' : 'their lines'}. Edit the invoice to take ${cancelled.length === 1 ? 'that line' : 'those lines'} off the order, then post it.`);
  }
  const figures = await gaOrderFiguresOf(qc, locked.map(l => l.id));
  return locked.filter(l => figures.get(l.id).over_e3 > 0).map(l => ({
    kind: 'order_over_posted', line_id: l.id,
    message: `Line ${l.line_no} of its order (${l.item_name}) is now billed ${figures.get(l.id).over_e3 / 1000} over what was ordered.`,
  }));
}
