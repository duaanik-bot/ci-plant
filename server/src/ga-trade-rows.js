// General Accounting — its own invoicing: the rows of a receivables/payables form (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-
// design.md §8.1, §8.7, §8.12; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 7, 9, 10, 15).
//
//   gaTradeFacts     what a form's build needs beyond today's context: the ERP items its lines name, the book's item defaults, overrides,
//                    HSN UQCs and posting rules, the order lines it bills, the lines a note is against, the switch from Tally
//   gaArapWriteRows  THE writer of ga_arap_lines and ga_arap_details: from the same cleaned, stamped form the save stores, in the save's own
//                    transaction (design call 1). Nothing else writes these tables, and a trigger freezes them with the voucher.
//   gaArapRowsOf     a voucher's rows read back, with its details as they stand after its dispatch updates
//   gaArapDispatchUpdate  a posted invoice's dispatch details changed after posting, as an audited update row (design §8.12): the
//                    transport at any time, the bill-to's and ship-to's lines, place and PIN while no IRN or e-way bill is active;
//                    never a GSTIN, a state, the place of supply, a line, an amount or the tax
//
// A line's GST row is the voucher's tax row of kind 'gst' at the row's voucher_line_no: the build makes one per line.
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { gaRateE4, gaRateText } from './ga-tax.js';
import { GA_ARAP_ITEM_KINDS, GA_DETAIL_KEYS, gaCleanAddress, gaCleanDetails } from './ga-arap-build.js';
import { gaErpItemsByKeys, gaTradeFillFacts } from './ga-trade-masters.js';
import { gaOrderFiguresOf } from './ga-sales-orders.js';
import { GA_ADDRESS_UPDATE_FIELDS, GA_OWN_KINDS_OF_SOURCE, GA_TRANSPORT_FIELDS, gaDetailsEffective } from '../../client/src/lib/general-accounting/trade.js';
import { GA_IMPORT_SOURCES } from '../../client/src/lib/general-accounting/compliance.js';
import { gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';

// What gaArapBuild reads of the book for a form, beyond gaArapContext's: { items, trade: { defaults, overrides, hsnUqc, rules }, orderLines,
// againstLines, switchFrom }. `rd` is the transaction's qc for a save, the pool's q for a preview. `voucherId` is the draft being saved: its
// own rows are left out of what drafts bill of an order line.
export async function gaTradeFacts(rd, bookId, form, { voucherId = null } = {}) {
  const keys = (form?.lines ?? []).filter(l => l?.item).map(l => ({ source: l.item.source, id: l.item.id }));
  const items = keys.length ? await gaErpItemsByKeys(rd, keys) : new Map();
  const fill = await gaTradeFillFacts(rd, bookId);
  const rules = (await rd('SELECT id, purpose, supply, gst_rate, ledger_id, active FROM ga_item_ledger_rules WHERE book_id = $1 AND active ORDER BY id', [bookId]))
    .map(r => ({ ...r, gst_rate_e4: r.gst_rate == null ? null : gaRateE4(String(r.gst_rate)) }));
  const switchFrom = (await rd('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1', [bookId]))[0]?.own_invoicing_from ?? null;
  return {
    items, trade: { ...fill, rules }, orderLines: await gaOrderLinesOf(rd, bookId, form, voucherId),
    ...await gaAgainstLinesOf(rd, bookId, form, voucherId), switchFrom,
  };
}

// The lines of the invoice or bill a note is against (§8.9), each with what earlier posted notes that take away (credit notes against a sale,
// debit notes against a purchase; this voucher left out) already took of it: { againstLines: Map id → { id, voucher_id, line_no, item_name,
// description, qty_e3, taxable_paise, rate, noted_e3, noted_paise }, againstHasRows }. `againstHasRows` is false for an entry with no line rows
// (made before own invoicing, imported, or posted from the ERP), and absent when the form is against nothing.
async function gaAgainstLinesOf(rd, bookId, form, voucherId) {
  const againstId = form?.against_voucher_id ?? null;
  if (againstId == null) return { againstLines: new Map() };
  const v = (await rd('SELECT id, book_id, voucher_type FROM ga_vouchers WHERE id = $1', [againstId]))[0];
  if (!v || v.book_id !== bookId) return { againstLines: new Map(), againstHasRows: false };
  const rows = await rd('SELECT id, voucher_id, line_no, item_name, description, qty, rate, taxable FROM ga_arap_lines WHERE voucher_id = $1 ORDER BY line_no', [againstId]);
  if (!rows.length) return { againstLines: new Map(), againstHasRows: false };
  const takeBack = v.voucher_type === 'sales' ? 'credit_note' : 'debit_note';
  const noted = new Map((await rd(
    `SELECT al.against_line_id AS id, ROUND(COALESCE(SUM(al.qty), 0) * 1000)::float8 AS qty_e3, COALESCE(SUM(al.taxable), 0) AS taxable
       FROM ga_arap_lines al JOIN ga_vouchers n ON n.id = al.voucher_id
      WHERE al.against_line_id = ANY($1::int[]) AND n.voucher_type = $2 AND n.status = 'posted' AND n.reversed_by_id IS NULL AND n.reversal_of_id IS NULL
        AND n.id <> COALESCE($3::int, 0)
      GROUP BY al.against_line_id`, [rows.map(r => r.id), takeBack, voucherId])).map(r => [r.id, r]));
  return {
    againstHasRows: true,
    againstLines: new Map(rows.map(r => [r.id, {
      id: r.id, voucher_id: r.voucher_id, line_no: r.line_no, item_name: r.item_name, description: r.description,
      qty_e3: r.qty == null ? null : Math.round(Number(r.qty) * 1000), taxable_paise: gaToPaise(r.taxable), rate: r.rate == null ? null : Number(r.rate),
      noted_e3: Number(noted.get(r.id)?.qty_e3 ?? 0), noted_paise: gaToPaise(noted.get(r.id)?.taxable ?? 0),
    }])),
  };
}

// The order lines a form bills, with their order and their figures: Map id → { id, order_id, line_no, order_no, party_ledger_id,
// order_status, item_source, item_id, item_name, rate, unit, ordered_e3, billed_e3, drafts_e3, closed_e3, open_e3, pending_e3, over_e3 }.
async function gaOrderLinesOf(rd, bookId, form, voucherId) {
  const ids = [...new Set((form?.lines ?? []).map(l => l?.order_line_id).filter(id => id != null))];
  if (!ids.length) return new Map();
  const rows = await rd(
    `SELECT ol.id, ol.order_id, ol.line_no, ol.item_source, ol.item_id, ol.item_name, ol.rate, ol.unit, o.order_no, o.party_ledger_id,
            o.status AS order_status
       FROM ga_sales_order_lines ol JOIN ga_sales_orders o ON o.id = ol.order_id
      WHERE ol.id = ANY($1::int[]) AND ol.book_id = $2`, [ids, bookId]);
  const figures = await gaOrderFiguresOf(rd, rows.map(r => r.id), voucherId);
  return new Map(rows.map(r => [r.id, { ...r, rate: r.rate == null ? null : Number(r.rate), ...figures.get(r.id) }]));
}

const LINE_COLS = ['book_id', 'form_id', 'voucher_id', 'line_no', 'voucher_line_no', 'kind', 'ledger_id', 'item_source', 'item_id', 'item_code',
  'item_name', 'party_item_code', 'erp_missing', 'description', 'hsn_sac', 'qty', 'unit', 'uqc', 'rate', 'taxable', 'gst_rate', 'tax_type',
  'packages', 'order_line_id', 'against_line_id', 'itc'];
const DETAIL_COLS = ['book_id', 'form_id', 'voucher_id', 'bill_to', 'ship_to', 'supplier_address', 'dispatch_from', ...GA_DETAIL_KEYS];
const params = n => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(', ');
const json = v => (v == null ? null : JSON.stringify(v));

// Rewrite a form's rows (design call 1): its line rows, one per line of the build, and its details row. A receipt or a payment has none.
// The caller holds the save's transaction; for a posted voucher the trigger refuses (GA_POSTED_IMMUTABLE), so a posted form's rows are what
// it posted as. `copyOf`, for a re-entry (ga-arap.js gaArapReenter): the rows are the voucher's it replaces, line for line (the copy's lines
// are its lines), and its details as they stand after its dispatch updates. Answers { lines }.
export async function gaArapWriteRows(qc, { bookId, formId, voucherId, kind, form, built, copyOf = null }) {
  if (!GA_ARAP_ITEM_KINDS.includes(kind)) return { lines: 0 };
  await qc('DELETE FROM ga_arap_lines WHERE voucher_id = $1', [voucherId]);
  await qc('DELETE FROM ga_arap_details WHERE voucher_id = $1', [voucherId]);
  if (copyOf != null) {
    const from = await gaArapRowsOf(qc, copyOf);
    for (const r of from.lines) {
      const own = { book_id: bookId, form_id: formId, voucher_id: voucherId };
      await qc(`INSERT INTO ga_arap_lines (${LINE_COLS.join(', ')}) VALUES (${params(LINE_COLS.length)})`,
        LINE_COLS.map(c => (Object.prototype.hasOwnProperty.call(own, c) ? own[c] : r[c] ?? null)));
    }
    const e = from.effective;
    if (e) {
      await qc(`INSERT INTO ga_arap_details (${DETAIL_COLS.join(', ')}) VALUES (${params(DETAIL_COLS.length)})`, [
        bookId, formId, voucherId, json(e.bill_to), json(e.ship_to), json(e.supplier_address), json(e.dispatch_from), ...GA_DETAIL_KEYS.map(k => e[k] ?? null),
      ]);
    }
    return { lines: from.lines.length };
  }
  for (const it of built.items) {
    const l = form.lines[it.line - 1] ?? {};
    await qc(`INSERT INTO ga_arap_lines (${LINE_COLS.join(', ')}) VALUES (${params(LINE_COLS.length)})`, [
      bookId, formId, voucherId, it.line, it.voucher_line_no, it.kind, it.ledger_id, l.item?.source ?? null, l.item?.id ?? null,
      l.item?.code ?? null, l.item?.name ?? null, l.item?.party_code ?? null, l.erp_missing === true, l.description ?? null, l.hsn_sac ?? null,
      l.qty ?? null, l.unit ?? null, l.uqc ?? null, l.rate ?? null, gaFromPaise(it.taxable_paise), gaRateText(it.gst_rate_e4 ?? 0),
      l.tax_type ?? null, l.packages ?? null, l.order_line_id ?? null, l.against_line_id ?? null, it.itc ?? null,
    ]);
  }
  const d = form.details ?? {};
  await qc(`INSERT INTO ga_arap_details (${DETAIL_COLS.join(', ')}) VALUES (${params(DETAIL_COLS.length)})`, [
    bookId, formId, voucherId, json(form.bill_to), json(form.ship_to), json(form.supplier_address), json(form.dispatch_from),
    ...GA_DETAIL_KEYS.map(k => d[k] ?? null),
  ]);
  return { lines: built.items.length };
}

// A voucher's rows: { lines, details, updates, effective }. A line's taxable value also comes in paise; `effective` is the details with the
// dispatch updates on top, oldest first.
export async function gaArapRowsOf(rd, voucherId) {
  const lines = (await rd(`SELECT id, ${LINE_COLS.join(', ')}, created_at FROM ga_arap_lines WHERE voucher_id = $1 ORDER BY line_no`, [voucherId]))
    .map(r => ({ ...r, taxable_paise: gaToPaise(r.taxable), gst_rate: Number(r.gst_rate) }));
  const details = (await rd(`SELECT id, ${DETAIL_COLS.join(', ')}, created_at FROM ga_arap_details WHERE voucher_id = $1`, [voucherId]))[0] ?? null;
  const updates = await rd('SELECT id, changes, before, reason, source, created_by_id, created_by, created_at FROM ga_arap_detail_updates WHERE voucher_id = $1 ORDER BY id',
    [voucherId]);
  return { lines, details, updates, effective: gaDetailsEffective(details, updates) };
}

// ── Own entries next to the ERP's (design §8.18, ruling R10; plan Task 16) ──────────────────────────────────────────────

// How many of General Accounting's own entries of these kinds the book holds: forms (ga_arap_forms) whose voucher isn't discarded.
export async function gaOwnEntryCount(rd, bookId, kinds) {
  if (!kinds?.length) return 0;
  // an imported document's form (the migration's, as in Tally) is not the book's own (plan 2026-11-27-ga-tally-items-orders Task 12)
  return (await rd(
    `SELECT COUNT(*)::int AS n FROM ga_arap_forms f JOIN ga_vouchers v ON v.id = f.voucher_id
      WHERE f.book_id = $1 AND f.kind = ANY($2::text[]) AND v.status <> 'discarded'
        AND (v.source_type IS NULL OR NOT (v.source_type = ANY($3::text[])))`, [bookId, kinds, GA_IMPORT_SOURCES]))[0]?.n ?? 0;
}
// The words for an own kind: one, many, and what the same document booked twice is.
export const GA_OWN_KIND_WORDS = Object.freeze({
  sales_invoice: Object.freeze({ one: 'sales invoice', many: 'sales invoices', same: 'sale' }),
  purchase_bill: Object.freeze({ one: 'purchase bill', many: 'purchase bills', same: 'purchase' }),
});
// The ERP sources that book a kind of own entry, by GA_OWN_KINDS_OF_SOURCE.
export const gaSourcesOfKind = kind => Object.entries(GA_OWN_KINDS_OF_SOURCE).filter(([, kinds]) => kinds.includes(kind)).map(([source]) => source);

// ── After posting: the dispatch update (design §8.12; plan Task 15) ──────────────────────────────────────────────────────

// What a refusal calls a field that is never changed after posting.
const GA_FROZEN_WORDS = Object.freeze({
  gstin: 'A GSTIN', state_code: 'The state', place_of_supply: 'The place of supply', lines: 'A line', transport_mode: 'The mode of transport', name: 'The name',
  supplier_address: 'The supplier address', dispatch_from: 'The dispatch-from address', amount: 'An amount', rate: 'A rate', tax: 'The tax',
});
const gaFrozen = (key, field) => gaError(400, 'GA_BAD_INPUT',
  `${GA_FROZEN_WORDS[key] ?? `The ${String(key).replace(/_/g, ' ')}`} is never changed after posting: cancel and re-enter the invoice.`, { field });
const isObject = v => v != null && typeof v === 'object' && !Array.isArray(v);

// Change a posted invoice's dispatch details (POST /general-accounting/arap/entries/:id/dispatch-update): { changes, reason }. `changes`
// names transport fields (GA_TRANSPORT_FIELDS) at any time, and the bill-to's or ship-to's lines, place and PIN (GA_ADDRESS_UPDATE_FIELDS)
// while no IRN or e-way bill of the invoice is active in any mode (409 GA_DOC_ACTIVE); anything else is refused by name, 400. Each value is
// cleaned as the form cleans it (gaCleanDetails, gaCleanAddress). The details row is locked; the update row keeps the changed fields'
// values as they stood (`before`); the form and the details row stay as posted, and every reader takes the update on top. No period is
// checked: the books do not change. Audited ('arap_entry', 'dispatch_update'). Answers { update, details } (the details as they now stand).
export async function gaArapDispatchUpdate(qc, oc, voucherId, { changes, reason } = {}, actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A dispatch update needs to know who is acting: pass { id, name, roles }');
  const id = gaIdOf(voucherId);
  const v = id == null ? null : await oc('SELECT id, book_id, status FROM ga_vouchers WHERE id = $1', [id]);
  if (!v) throw gaError(404, 'GA_NOT_FOUND');
  if (v.status !== 'posted') throw gaError(409, 'GA_NOT_POSTED', 'A dispatch update is for a posted invoice: a draft is edited instead.');
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the dispatch details change: it is kept with the update.', { field: 'reason' });
  if (why.length > 500) throw gaError(400, 'GA_BAD_INPUT', 'The reason is 500 characters at most.', { field: 'reason' });
  if (!isObject(changes) || !Object.keys(changes).length) {
    throw gaError(400, 'GA_BAD_INPUT', 'Say what changes: the transport, or the bill-to or ship-to address.', { field: 'changes' });
  }
  for (const [k, val] of Object.entries(changes)) {
    if (k === 'bill_to' || k === 'ship_to') {
      if (!isObject(val) || !Object.keys(val).length) throw gaError(400, 'GA_BAD_INPUT', 'An address change names its lines, place or PIN.', { field: `changes.${k}` });
      for (const a of Object.keys(val)) if (!GA_ADDRESS_UPDATE_FIELDS.includes(a)) throw gaFrozen(a, `changes.${k}.${a}`);
    } else if (!GA_TRANSPORT_FIELDS.includes(k)) throw gaFrozen(k, `changes.${k}`);
  }
  const held = await oc('SELECT id FROM ga_arap_details WHERE voucher_id = $1 FOR UPDATE', [id]);
  if (!held) throw gaError(409, 'GA_BAD_INPUT', 'This entry keeps no dispatch details to update: it was made without items, or before they were kept.');
  if ('bill_to' in changes || 'ship_to' in changes) {
    const irn = await oc(`SELECT mode FROM ga_einvoices WHERE voucher_id = $1 AND status = 'active' ORDER BY id LIMIT 1`, [id]);
    const ewb = irn ? null : await oc(`SELECT mode FROM ga_ewaybills WHERE voucher_id = $1 AND status = 'active' ORDER BY id LIMIT 1`, [id]);
    const doc = irn ? { thing: 'IRN', mode: irn.mode } : ewb ? { thing: 'e-way bill', mode: ewb.mode } : null;
    if (doc) {
      throw gaError(409, 'GA_DOC_ACTIVE', `This invoice has an active ${doc.thing}${doc.mode === 'live' ? '' : ` (${doc.mode})`}, so its address can't change: `
        + `the ${doc.thing} carries it. Cancel the ${doc.thing} first, or cancel and re-enter the invoice.`);
    }
  }
  const eff = (await gaArapRowsOf(qc, id)).effective ?? {};
  const out = {};
  const before = {};
  const transport = Object.fromEntries(Object.entries(changes).filter(([k]) => GA_TRANSPORT_FIELDS.includes(k)));
  if (Object.keys(transport).length) {
    const clean = gaCleanDetails(transport, 'changes');
    for (const k of Object.keys(transport)) { out[k] = clean[k]; before[k] = eff[k] ?? null; }
  }
  for (const side of ['bill_to', 'ship_to']) {
    if (!changes[side]) continue;
    // a ship-to kept as "the bill-to" starts from the bill-to, and the update carries it whole
    const own = isObject(eff[side]) ? eff[side] : null;
    const was = own ?? (side === 'ship_to' && isObject(eff.bill_to) ? eff.bill_to : {});
    const merged = gaCleanAddress({ ...was, ...changes[side] }, `changes.${side}`);
    const keys = own ? Object.keys(changes[side]) : ['name', 'line1', 'line2', 'place', 'pin', 'state_code', 'gstin'];
    out[side] = Object.fromEntries(keys.map(k => [k, merged[k] ?? null]));
    before[side] = own ? Object.fromEntries(keys.map(k => [k, was[k] ?? null])) : null;
  }
  const update = await oc(
    `INSERT INTO ga_arap_detail_updates (book_id, voucher_id, changes, before, reason, source, created_by_id, created_by)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 'ui', $6, $7) RETURNING id, changes, before, reason, source, created_by, created_at`,
    [v.book_id, id, JSON.stringify(out), JSON.stringify(before), why, actor.id, name]);
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'arap_entry', entityId: id, action: 'dispatch_update', userId: actor.id, userName: name, reason: why, before, after: out,
  });
  return { update, details: (await gaArapRowsOf(qc, id)).effective };
}
