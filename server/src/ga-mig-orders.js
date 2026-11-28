// General Accounting — Tally's Sales Orders through the import (design docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md
// §8.7; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 10, rulings R6, R7, R14, R15, R20, R26): the 'orders'
// purpose of the Migration pipeline (ga-migration.js) — the Sales Order entries grouped into one order per party and order number, staged
// in ga_import_orders, checked, and made as GA sales orders with GA's own order rules (ga-sales-orders.js gaMakeOrder), Tally's
// pre-closures carried.
//
//   group      R6: the order number is each line's BATCHALLOCATIONS.LIST/ORDERNO, so one GA order per party and ORDERNO; its source key is
//              the party's Tally name and the number, as matching reads them. The entries' GUIDs and the lines make its fingerprint (R15).
//   check      the party ledger must be in the books and a customer's; a line needs an ERP item (R20) — through the item map, the copy's
//              unchecked choices counting only where GA_MIG_UNCHECKED=use (R1); found again by its source key it is a duplicate, said
//              "changed in Tally since it was imported" when its fingerprint differs (R15); an order a GA order not from Tally already holds
//              (the party and the number) is never made (R14).
//   commit     gaMakeOrder with the source pair, then each pre-closed line closed as Tally closed it (R7), audited with source 'import'.
//
// It imports nothing of ga-migration.js, which calls into it, and reads its imports only inside functions (ga-sales-orders.js imports
// ga-trade-masters.js, which imports ga-migration.js: a value read at this file's top level could be read before it exists). The party
// ledger is found by the resolver ga-migration.js hands in (its gaLedgerByName), so an order's party is a voucher's party.
import { createHash } from 'node:crypto';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaNormName } from './ga-import.js';
import { gaMigItemChoicesOf, gaMigItemKeysOf, gaMigItemTarget, gaMigUseUnchecked } from './ga-mig-items.js';
import { gaArapPartySides } from './ga-post-hooks.js';
import { gaMakeOrder, gaOrderFiguresOf } from './ga-sales-orders.js';
import { GA_IMPORT_SOURCES } from '../../client/src/lib/general-accounting/compliance.js';

const GA_ORDER_LINES_MAX = 200;        // what gaMakeOrder takes (ga-sales-orders.js LINES_MAX)
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const problem = (level, code, message, extra = {}) => ({ level, code, message, ...extra });
const cut = (s, max) => (typeof s === 'string' && s ? s.slice(0, max) : null);
const gaWho = actor => {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('An orders import write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
};
// An order number as GA's own duplicate check compares it (gaOrderDuplicate: lower(btrim()), GA keeping it spaced once).
const gaOrderNoKey = no => (typeof no === 'string' ? no.replace(/\s+/g, ' ').trim().toLowerCase() : '');

// ── Grouping (PURE) ──────────────────────────────────────────────────────────────────────────

// The GST rate an item line carries: its IGST, else its CGST and SGST together; null when Tally gives none.
const gaRateOfLine = gst => {
  if (gst?.igst != null) return gst.igst;
  return gst?.cgst != null && gst?.sgst != null ? gst.cgst + gst.sgst : null;
};

// An order's fingerprint (R15): SHA-256 of its entries' GUIDs and its lines — item, quantity, rate, due date and pre-closure. Nothing else
// (a narration, a reference) changes it.
export function gaMigOrderFingerprint(group) {
  const lines = (group?.lines ?? []).map(l => [gaNormName(l.item_name), l.qty_e3 ?? null, l.rate == null ? null : Math.round(Number(l.rate) * 10000),
    l.due_date ?? null, l.preclosure ? [l.preclosure.qty_e3, l.preclosure.date, l.preclosure.reason] : null]);
  const text = JSON.stringify({ entries: (group?.entries ?? []).map(e => e.guid ?? ''), lines });
  return createHash('sha256').update(text).digest('hex');
}

// The Sales Order entries (the cleaned rows of an 'orders' upload, each source_key its GUID) as orders (R6): [{ source_key, party_name,
// order_no, order_date, due_date, our_ref, narration, entries, lines, fingerprint }], in the order their first entries come.
//   entries   [{ guid, number, date, problems? }]: each entry with a line of the order; `problems` what the reader said of it, when anything
//   lines     [{ item_name, descriptions, qty_e3, unit, rate, amount_paise, hsn, gst_rate, due_date, preclosure, entry_guid }], in entry date
//             then line order; due_date as the reader counted it from the entry's date (gaTallyDueText); preclosure { qty_e3, date,
//             reason } | null (R7)
//   order_date the earliest entry's date; due_date the earliest line's due date; our_ref the first Tally reference given; narration the
//             entries' narrations, each once, a line apiece
// A cancelled, optional or deleted entry is no order, nor is one without a date it can be read on; a line names its order by its own
// order number, and a line without one belongs to no order.
export function gaMigOrderGroups(vouchers) {
  const entries = (Array.isArray(vouchers) ? vouchers : [])
    .map((v, at) => ({ v, at }))
    .filter(({ v }) => v && !v.cancelled && !v.optional && !v.deleted && typeof v.date === 'string' && v.date)
    .sort((a, b) => (a.v.date < b.v.date ? -1 : a.v.date > b.v.date ? 1 : a.at - b.at));
  const groups = new Map();
  for (const { v } of entries) {
    const said = [...(v.file_problems ?? []), ...(v.file_notes ?? [])].filter(s => typeof s === 'string' && s);
    (Array.isArray(v.inventory) ? v.inventory : []).forEach(e => {
      const no = typeof e?.order?.no === 'string' ? e.order.no.trim() : '';
      if (!no) return;
      const key = `${gaNormName(v.party_name)}|${gaNormName(no)}`.slice(0, 200);
      if (!groups.has(key)) {
        groups.set(key, { source_key: key, party_name: v.party_name ?? '', order_no: no, order_date: v.date, due_date: null, our_ref: null,
          narrations: [], entries: [], lines: [] });
      }
      const g = groups.get(key);
      if (!g.entries.some(x => x.guid === v.source_key)) {
        g.entries.push({ guid: v.source_key ?? '', number: v.number ?? '', date: v.date, ...(said.length ? { problems: said } : {}) });
        if (g.our_ref == null && v.reference) g.our_ref = cut(v.reference, 100);
        if (v.narration && !g.narrations.includes(v.narration)) g.narrations.push(v.narration);
      }
      const amount = Number.isInteger(e.amount_line) ? v.lines?.[e.amount_line] : null;
      const pre = e.order.preclosure_qty_e3 > 0
        ? { qty_e3: e.order.preclosure_qty_e3, date: e.order.preclosure_date ?? null, reason: e.order.closure_reason ?? null } : null;
      g.lines.push({
        item_name: e.item_name ?? '', descriptions: Array.isArray(e.descriptions) ? e.descriptions : [], qty_e3: e.qty_e3 ?? null, unit: e.unit ?? null,
        rate: e.rate ?? null, amount_paise: amount ? Math.abs((amount.debit_paise ?? 0) - (amount.credit_paise ?? 0)) : null, hsn: e.hsn ?? null,
        gst_rate: gaRateOfLine(e.gst), due_date: e.order.due_date ?? null, preclosure: pre, entry_guid: v.source_key ?? '',
      });
    });
  }
  return [...groups.values()].map(({ narrations, ...g }) => {
    const due = g.lines.map(l => l.due_date).filter(Boolean).sort()[0] ?? null;
    const out = { ...g, due_date: due, narration: cut(narrations.join('\n'), 2000) };
    return { ...out, fingerprint: gaMigOrderFingerprint(out) };
  });
}

// ── Staging and reading ──────────────────────────────────────────────────────────────────────

const GA_ORDER_ROW_COLS = `id, row_no, source_key, party_name, order_no, order_date, due_date, our_ref, narration, fingerprint, entries, lines, status, problems,
  order_id`;
const gaOrderRowOf = r => ({ ...r, entries: Array.isArray(r.entries) ? r.entries : [], lines: Array.isArray(r.lines) ? r.lines : [],
  problems: Array.isArray(r.problems) ? r.problems : [] });

// An orders import's staged rows, in the file's order.
export async function gaMigOrderRows(rd, importId) {
  return (await rd(`SELECT ${GA_ORDER_ROW_COLS} FROM ga_import_orders WHERE import_id = $1 ORDER BY row_no`, [importId])).map(gaOrderRowOf);
}
export async function gaMigOrderRow(rd, importId, rowId, { lock = false } = {}) {
  const r = (await rd(`SELECT ${GA_ORDER_ROW_COLS} FROM ga_import_orders WHERE id = $1 AND import_id = $2${lock ? ' FOR UPDATE' : ''}`, [rowId, importId]))[0];
  return r ? gaOrderRowOf(r) : null;
}

// Stage an orders upload (gaMigCreateImport, purpose 'orders'): its Sales Order entries grouped (gaMigOrderGroups), one ga_import_orders
// row per order, in one statement. The rows are made by the import's uploader. Answers { orders, lines }.
export async function gaMigOrderStage(qc, oc, imp, vouchers) {
  const groups = gaMigOrderGroups(vouchers);
  if (!groups.length) return { orders: 0, lines: 0 };
  const col = f => groups.map(f);
  await qc(
    `INSERT INTO ga_import_orders (book_id, import_id, row_no, source_key, party_name, order_no, order_date, due_date, our_ref, narration, fingerprint,
                                   entries, lines, created_by_id, created_by)
     SELECT $1, $2, u.n::int, u.source_key, NULLIF(u.party, ''), u.order_no, u.order_date, u.due_date, u.our_ref, u.narration, u.fingerprint,
            u.entries::jsonb, u.lines::jsonb, $3, $4
       FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[])
            WITH ORDINALITY AS u(source_key, party, order_no, order_date, due_date, our_ref, narration, fingerprint, entries, lines, n)`,
    [imp.book_id, imp.id, Number.isSafeInteger(imp.summary?.uploaded_by_id) ? imp.summary.uploaded_by_id : null, imp.uploaded_by ?? null,
      col(g => g.source_key), col(g => cut(g.party_name, 200) ?? ''), col(g => g.order_no), col(g => g.order_date), col(g => g.due_date),
      col(g => g.our_ref), col(g => g.narration), col(g => g.fingerprint), col(g => JSON.stringify(g.entries)), col(g => JSON.stringify(g.lines))]);
  return { orders: groups.length, lines: groups.reduce((n, g) => n + g.lines.length, 0) };
}

// ── Checks ───────────────────────────────────────────────────────────────────────────────────

// What the checks of these rows read (gaMigCheckOrder's ctx). `ledgerOf(name)` finds a Tally party ledger in the book ({ id, name } or
// null: ga-migration.js hands its gaLedgerByName in); `skips` the person's left-out rows ({ rowId: 'skip' }).
//   sideOf(ledgerId)        'receivable', 'payable' or null (gaArapPartySides)
//   itemTarget(item name)   what the item map gives a Tally item: { source, id }, 'ledger_lines' or null (gaMigItemTarget, R1, R28)
//   bySource(source key)    the book's order (not cancelled) made from that Tally order: { id, order_no, fingerprint } or null
//   held(ledgerId, no)      a GA order not from Tally (not cancelled) holding that party and number: { id, order_no, order_date } or null
export async function gaMigOrderContext(rd, bookId, rows, { ledgerOf = () => null, skips = {} } = {}) {
  const partyIds = [...new Set((rows ?? []).map(r => ledgerOf(r.party_name)?.id).filter(Number.isSafeInteger))];
  const sides = partyIds.length ? await gaArapPartySides(rd, bookId, partyIds) : new Map();
  const keys = await gaMigItemKeysOf(rd, bookId);
  const choices = await gaMigItemChoicesOf(rd, bookId, 'item');
  const useUnchecked = gaMigUseUnchecked();
  const orders = await rd(
    `SELECT id, party_ledger_id, order_no, order_date, source_type, source_key, source_fingerprint FROM ga_sales_orders
      WHERE book_id = $1 AND status <> 'cancelled' ORDER BY id`, [bookId]);
  const bySource = new Map();
  const held = new Map();
  for (const o of orders) {
    if (o.source_type === 'tally' && o.source_key && !bySource.has(o.source_key)) bySource.set(o.source_key, o);
    const k = `${o.party_ledger_id}|${gaOrderNoKey(o.order_no)}`;
    if (o.source_type !== 'tally' && !held.has(k)) held.set(k, o);
  }
  return {
    ledgerOf,
    sideOf: id => sides.get(id) ?? null,
    itemTarget: name => gaMigItemTarget(choices.get(keys.get(gaNormName(name)) ?? `name:${gaNormName(name)}`) ?? null, { useUnchecked }),
    bySource: key => {
      const o = bySource.get(key);
      return o ? { id: o.id, order_no: o.order_no, fingerprint: o.source_fingerprint } : null;
    },
    held: (ledgerId, no) => {
      const o = held.get(`${ledgerId}|${gaOrderNoKey(no)}`);
      return o ? { id: o.id, order_no: o.order_no, order_date: o.order_date } : null;
    },
    skips,
  };
}

// An HSN or SAC as GA keeps one (2 to 8 digits), or null.
const gaHsnOf = hsn => {
  const digits = typeof hsn === 'string' ? hsn.replace(/[\s.]/g, '') : '';
  return /^[0-9]{2,8}$/.test(digits) ? digits : null;
};
// The lines a row can make, by their place in the row: those whose item the map gives an ERP item and that have a quantity, each with its
// target.
const gaTakenLines = (row, ctx) => (row.lines ?? []).map((l, at) => ({ l, at, target: l.item_name ? ctx.itemTarget?.(l.item_name) ?? null : null }))
  .filter(x => x.target && x.target !== 'ledger_lines' && x.l.qty_e3 > 0);

// A staged order checked (PURE): { status, problems, order_id? }. In this order: left out by the person (skipped); found again by its source
// key — the same fingerprint DUP_IMPORTED, another ORDER_CHANGED (R15), both duplicates naming the order; the party not in the books, or
// not a customer's ledger (PARTY_UNMAPPED); the party's number held by a GA order not from Tally (ORDER_HELD, R14: never made, the order
// named on the problem); then the lines: one whose item is undecided or kept as ledger lines is left out (ORDER_LINE_NO_ITEM, R20), one with
// no quantity too (ORDER_LINE_NO_QTY), and a Tally HSN that isn't one gives way to the item's (ORDER_LINE_HSN); no line left is
// ORDER_NO_LINES, more than 200 ORDER_TOO_MANY_LINES. What the reader said of an entry comes first, as warnings (FILE).
export function gaMigCheckOrder(row, ctx = {}) {
  const problems = (row.entries ?? []).flatMap(e => (e.problems ?? []).map(m => problem('warning', 'FILE', m)));
  if (has(ctx.skips, String(row.id))) return { status: 'skipped', problems: [problem('info', 'ROW_SKIPPED', 'Left out by you.')] };
  const found = ctx.bySource?.(row.source_key) ?? null;
  if (found) {
    if (found.fingerprint === row.fingerprint) {
      return { status: 'duplicate', problems: [...problems, problem('info', 'DUP_IMPORTED', `Already in the books: order ${found.order_no}.`)], order_id: found.id };
    }
    return { status: 'duplicate', order_id: found.id, problems: [...problems, problem('warning', 'ORDER_CHANGED',
      `Order ${found.order_no} was changed in Tally since it was imported: nothing is changed here. If the change stands, make it on the order in GA.`)] };
  }
  const ledger = ctx.ledgerOf?.(row.party_name) ?? null;
  if (!ledger) {
    return { status: 'error', problems: [...problems, problem('error', 'PARTY_UNMAPPED',
      `${row.party_name || 'Its party'} isn't one of the book's ledgers: import the masters first.`)] };
  }
  if (ctx.sideOf?.(ledger.id) !== 'receivable') {
    return { status: 'error', problems: [...problems, problem('error', 'PARTY_UNMAPPED', `${ledger.name} isn't a customer's ledger: a sales order is a customer's.`)] };
  }
  const held = ctx.held?.(ledger.id, row.order_no) ?? null;
  if (held) {
    return { status: 'duplicate', problems: [...problems, problem('warning', 'ORDER_HELD',
      `${ledger.name} already has order ${held.order_no} of ${held.order_date}, made in GA: Tally's order isn't made, and its invoice lines get no link to it.`,
      { order_id: held.id })] };
  }
  const taken = new Set(gaTakenLines(row, ctx).map(x => x.at));
  (row.lines ?? []).forEach((l, i) => {
    const what = `Line ${i + 1} (${l.item_name || 'no stock item'})`;
    if (taken.has(i)) {
      if (l.hsn && !gaHsnOf(l.hsn)) problems.push(problem('warning', 'ORDER_LINE_HSN', `${what}: Tally's HSN ${l.hsn} isn't 2 to 8 digits, so the item's own is used.`));
      return;
    }
    const target = l.item_name ? ctx.itemTarget?.(l.item_name) ?? null : null;
    if (target && target !== 'ledger_lines') {
      problems.push(problem('warning', 'ORDER_LINE_NO_QTY', `${what} has no quantity, so the line is left out.`));
    } else {
      problems.push(problem('warning', 'ORDER_LINE_NO_ITEM', target === 'ledger_lines'
        ? `${what} is kept as ledger lines on Migration › Items, and an order line is an item, so the line is left out.`
        : `${what}: its item isn't decided on Migration › Items, so the line is left out.`));
    }
  });
  if (!taken.size) {
    problems.push(problem('error', 'ORDER_NO_LINES', 'No line of this order can come in: decide its items on Migration › Items, then check again.'));
  } else if (taken.size > GA_ORDER_LINES_MAX) {
    problems.push(problem('error', 'ORDER_TOO_MANY_LINES', `It has ${taken.size} lines; an order takes ${GA_ORDER_LINES_MAX} at most.`));
  }
  return { status: problems.some(p => p.level === 'error') ? 'error' : 'ok', problems };
}

// ── An invoice line's order line (R8) ────────────────────────────────────────────────────────

// The order line an imported invoice's item line bills (R8): the order is Tally's of this party and the line's order number (an order made
// from the Orders import: an own order holding the number, R14, is never billed by Tally's lines); within it, the first line of the same
// ERP item with something pending — less what this entry's earlier lines took (`taken`: Map order line id → thousandths) — in line order,
// else the first line of the same item. null for no order number ("Not Applicable"), no such order, or no line of that item.
export async function gaMigOrderLineFor(rd, bookId, partyLedgerId, orderNo, target, taken = new Map()) {
  const no = gaNormName(orderNo);
  if (!no || no === 'not applicable' || partyLedgerId == null || !target?.source || !Number.isSafeInteger(target.id)) return null;
  const order = (await rd(
    `SELECT id, order_no FROM ga_sales_orders WHERE book_id = $1 AND party_ledger_id = $2 AND source_type = 'tally' AND status <> 'cancelled' ORDER BY id`,
    [bookId, partyLedgerId])).find(o => gaNormName(o.order_no) === no);
  if (!order) return null;
  const same = (await rd('SELECT id, item_source, item_id FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY line_no', [order.id]))
    .filter(l => l.item_source === target.source && l.item_id === target.id);
  if (!same.length) return null;
  const figures = await gaOrderFiguresOf(rd, same.map(l => l.id));
  return (same.find(l => (figures.get(l.id)?.pending_e3 ?? 0) - (taken.get(l.id) ?? 0) > 0) ?? same[0]).id;
}

// ── Reconciliation (plan Task 15) ────────────────────────────────────────────────────────────

// Pending by order line, Tally's against the books', over these imports (an orders import's and the vouchers imports'): { lines, ties }, only
// the lines that differ listed, each { order_no, line_no, item (Tally's name), file, books }, every figure a quantity { ordered, closed,
// billed, pending }.
//   file   ordered and closed (Tally's pre-closure) as staged; billed summed from the staged sales of the party naming the order and the
//          item (each entry once, cancelled and optional ones left out), in line order onto the order's lines of that item — a sale that came
//          in as a voucher (it fell back) counted as closed, as the books closed its lines short
//   books  the order line's ordered and closed, and what imported invoices bill of it (an own invoice since is the book's own business)
export async function gaMigOrderReconciliation(rd, bookId, importIds) {
  const ids = [...new Set((importIds ?? []).filter(Number.isSafeInteger))];
  if (!ids.length) return { lines: [], ties: true };
  const staged = await rd(
    `SELECT source_key, party_name, order_no, lines, order_id FROM ga_import_orders WHERE book_id = $1 AND import_id = ANY($2::int[]) AND order_id IS NOT NULL
      ORDER BY import_id, row_no`, [bookId, ids]);
  const orders = [...new Map(staged.map(o => [o.order_id, o])).values()];
  if (!orders.length) return { lines: [], ties: true };
  const typeOf = new Map((await rd(`SELECT source_key, target_type FROM ga_import_maps WHERE book_id = $1 AND kind = 'voucher_type'`, [bookId]))
    .map(m => [m.source_key, m.target_type]));
  const rows = await rd(
    `SELECT r.source_key, r.party_name, r.tally_type, r.inventory, r.came_as, r.status, r.problems, r.voucher_id, v.voucher_type FROM ga_import_vouchers r
       LEFT JOIN ga_vouchers v ON v.id = r.voucher_id WHERE r.book_id = $1 AND r.import_id = ANY($2::int[]) ORDER BY r.import_id, r.row_no`, [bookId, ids]);
  const sales = new Map();
  for (const r of rows) {
    const facts = (Array.isArray(r.problems) ? r.problems : []).find(p => p?.code === 'FILE_FACTS')?.facts ?? {};
    if (facts.cancelled || facts.optional) continue;
    if ((r.voucher_type ?? typeOf.get(gaNormName(r.tally_type))) !== 'sales') continue;
    const was = sales.get(r.source_key);
    if (!was || (was.status !== 'imported' && r.status === 'imported')) sales.set(r.source_key, r);
  }
  const keys = await gaMigItemKeysOf(rd, bookId);
  const choices = await gaMigItemChoicesOf(rd, bookId, 'item');
  const useUnchecked = gaMigUseUnchecked();
  const targetOf = name => gaMigItemTarget(choices.get(keys.get(gaNormName(name)) ?? `name:${gaNormName(name)}`) ?? null, { useUnchecked });
  const same = (t, l) => t && t !== 'ledger_lines' && t.source === l.item_source && t.id === l.item_id;
  // an entry that came through the form names its order line on its posted line (its line number the entry's place + 1)
  const formIds = [...new Set([...sales.values()].filter(r => r.came_as === 'form' && r.voucher_id).map(r => r.voucher_id))];
  const linked = new Map();
  for (const a of formIds.length ? await rd('SELECT voucher_id, line_no, order_line_id FROM ga_arap_lines WHERE voucher_id = ANY($1::int[]) AND order_line_id IS NOT NULL',
    [formIds]) : []) linked.set(`${a.voucher_id}|${a.line_no}`, a.order_line_id);
  const out = [];
  for (const o of orders) {
    const lines = await rd('SELECT id, line_no, item_source, item_id FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY line_no', [o.order_id]);
    const free = [...lines];
    const pairs = [];
    for (const l of Array.isArray(o.lines) ? o.lines : []) {
      const t = l.item_name ? targetOf(l.item_name) : null;
      // the line it made (kept by the commit), else the first free line of its item as the map says now
      const at = l.order_line_id != null ? free.findIndex(g => g.id === l.order_line_id) : free.findIndex(g => same(t, g));
      if (at < 0) continue;
      const line = free.splice(at, 1)[0];
      const ordered = l.qty_e3 ?? 0;
      pairs.push({ line, item: l.item_name, target: t, preclosed: Boolean(l.preclosure), file: { ordered, closed: Math.min(l.preclosure?.qty_e3 ?? 0, ordered), billed: 0 } });
    }
    if (!pairs.length) continue;
    const party = gaNormName(o.party_name);
    const no = gaNormName(o.order_no);
    for (const r of sales.values()) {
      if (gaNormName(r.party_name) !== party) continue;
      for (const [k, e] of (Array.isArray(r.inventory) ? r.inventory : []).entries()) {
        if (gaNormName(e.order?.no) !== no || !e.item_name) continue;
        const exact = r.came_as === 'form' ? linked.get(`${r.voucher_id}|${k + 1}`) ?? null : null;
        const t = exact == null ? targetOf(e.item_name) : null;
        const mine = exact != null ? pairs.filter(p => p.line.id === exact) : pairs.filter(p => same(t, p.line));
        if (!mine.length) continue;
        const p = mine.find(x => x.file.ordered - x.file.closed - x.file.billed > 0) ?? mine[0];
        if (r.came_as === 'voucher') p.file.closed = Math.min(p.file.closed + (e.qty_e3 ?? 0), p.file.ordered);
        else p.file.billed += e.qty_e3 ?? 0;
        // R7: the invoice line's own pre-closure of the order line, unless the order entry pre-closed it (never both)
        if (e.order?.preclosure_qty_e3 > 0 && !p.preclosed) p.file.closed = Math.min(p.file.closed + e.order.preclosure_qty_e3, p.file.ordered);
      }
    }
    const figures = await gaOrderFiguresOf(rd, pairs.map(p => p.line.id));
    const billed = new Map((await rd(
      `SELECT al.order_line_id AS id, ROUND(SUM(al.qty) * 1000)::float8 AS billed_e3 FROM ga_arap_lines al JOIN ga_vouchers v ON v.id = al.voucher_id
        WHERE al.order_line_id = ANY($1::int[]) AND v.voucher_type = 'sales' AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
          AND v.source_type = ANY($2::text[]) GROUP BY al.order_line_id`, [pairs.map(p => p.line.id), GA_IMPORT_SOURCES])).map(r => [r.id, Number(r.billed_e3)]));
    const q3 = e3 => e3 / 1000;
    for (const p of pairs) {
      const f = figures.get(p.line.id) ?? {};
      const file = { ordered: p.file.ordered, closed: p.file.closed, billed: p.file.billed };
      const books = { ordered: f.ordered_e3 ?? 0, closed: Math.min(f.closed_e3 ?? 0, f.ordered_e3 ?? 0), billed: billed.get(p.line.id) ?? 0 };
      for (const side of [file, books]) side.pending = Math.max(0, side.ordered - side.closed - side.billed);
      if (['ordered', 'closed', 'billed', 'pending'].some(k => file[k] !== books[k])) {
        out.push({ order_no: o.order_no, line_no: p.line.line_no, item: p.item,
          file: Object.fromEntries(Object.entries(file).map(([k, v]) => [k, q3(v)])), books: Object.fromEntries(Object.entries(books).map(([k, v]) => [k, q3(v)])) });
      }
    }
  }
  return { lines: out, ties: out.length === 0 };
}

// ── Commit ───────────────────────────────────────────────────────────────────────────────────

// A quantity in thousandths as an order line's text: 10000000 → '10000', 2500 → '2.5'.
const gaQtyText = e3 => {
  const whole = Math.floor(e3 / 1000);
  const part = e3 % 1000;
  return part ? `${whole}.${String(part).padStart(3, '0').replace(/0+$/, '')}` : String(whole);
};

// Commit one orders row (gaMigCommitRow, purpose 'orders'): checked again (anything changed since it was staged is said on the row, and
// nothing is made), then made by gaMakeOrder — the party's ledger, the lines the item map gives an ERP item, Tally's line text, quantity,
// unit, rate, HSN and due date, and the source pair — and each line Tally pre-closed is closed as Tally closed it (R7): closed_qty its
// pre-closure (never above the line), "Closed in Tally on <date>: <reason>", by the committing user, at the pre-closure date; each audited
// 'sales_order' 'close' { line_id, from: 'tally' }, source 'import'. The row becomes imported, with its order. `ledgerOf` as for the checks.
// Answers { row_id, status, order_id? }.
export async function gaMigCommitOrder(qc, oc, imp, rowId, actor, { ledgerOf = () => null } = {}) {
  const by = gaWho(actor);
  const row = await gaMigOrderRow(qc, imp.id, rowId, { lock: true });
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  if (row.status !== 'ok') return { row_id: row.id, status: row.status };
  const ctx = await gaMigOrderContext(qc, imp.book_id, [row], { ledgerOf, skips: imp.summary?.mapping?.rows ?? {} });
  const checked = gaMigCheckOrder(row, ctx);
  if (checked.status !== 'ok') {
    await qc('UPDATE ga_import_orders SET status = $2, problems = $3::jsonb, order_id = $4 WHERE id = $1',
      [row.id, checked.status, JSON.stringify(checked.problems), checked.order_id ?? null]);
    return { row_id: row.id, status: checked.status };
  }
  const ledger = ctx.ledgerOf(row.party_name);
  const taken = gaTakenLines(row, ctx);
  const { order } = await gaMakeOrder(qc, oc, {
    book_id: imp.book_id, party_ledger_id: ledger.id, order_no: row.order_no, order_date: row.order_date, our_ref: row.our_ref, due_date: row.due_date,
    narration: row.narration,
    lines: taken.map(({ l, target }) => ({
      item: { source: target.source, id: target.id }, description: cut(l.descriptions.join('\n'), 500), qty: gaQtyText(l.qty_e3), unit: l.unit,
      rate: l.rate ?? '0', hsn_sac: gaHsnOf(l.hsn), due_date: l.due_date,
    })),
  }, actor, { source: { type: 'tally', key: row.source_key, entries: row.entries.map(({ guid, number, date }) => ({ guid, number, date })),
    fingerprint: row.fingerprint } });
  for (const [i, { l }] of taken.entries()) {
    if (!l.preclosure) continue;
    const line = order.lines[i];
    const closed = Math.min(l.preclosure.qty_e3, Math.round(Number(line.qty) * 1000));
    const reason = `Closed in Tally${l.preclosure.date ? ` on ${l.preclosure.date}` : ''}${l.preclosure.reason ? `: ${l.preclosure.reason}` : ''}`;
    await qc(`UPDATE ga_sales_order_lines SET closed_qty = $2::numeric, closed_reason = $3, closed_by_id = $4, closed_by = $5,
                     closed_at = COALESCE($6::date::timestamptz, now()) WHERE id = $1`, [line.id, closed / 1000, reason, by.id, by.name, l.preclosure.date]);
    await gaAudit(qc, { bookId: imp.book_id, entity: 'sales_order', entityId: order.order.id, action: 'close', userId: by.id, userName: by.name, reason,
      source: 'import', after: { line_id: line.id, from: 'tally' } });
  }
  // each staged line keeps the order line it made, so the reconciliation pairs them exactly, whatever the item map says later
  const kept = row.lines.map(l => ({ ...l }));
  for (const [i, { at }] of taken.entries()) if (order.lines[i]) kept[at].order_line_id = order.lines[i].id;
  await qc(`UPDATE ga_import_orders SET status = 'imported', order_id = $2, problems = $3::jsonb, lines = $4::jsonb WHERE id = $1`,
    [row.id, order.order.id, JSON.stringify(checked.problems), JSON.stringify(kept)]);
  return { row_id: row.id, status: 'imported', order_id: order.order.id };
}
