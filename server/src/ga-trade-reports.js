// General Accounting — its own invoicing's reports (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.15; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 17), read from the bill forms' rows and the sales orders:
//
//   gaPendingOrdersReport  the open sales orders' lines with something still to bill: ordered, billed, on drafts, closed short, pending,
//                          its value at the order's rate, when it is due and how many days late, by when they fall due
//   gaItemRegisterReport   the item-wise register of posted, unreversed sales invoices (side 'sales') or purchase bills (side 'purchase',
//                          their expense lines too): line by line, or by item, party or month, with the tax heads of each line's GST row
//   gaWaitingItemsReport   the lines flagged "not in the ERP yet" (erp_missing), drafts included, for someone to make the item there
//
// Reads only, through the pool; nothing is written. The routes are routes/ga-reports-ext.js's, and each exports through
// ga-reports-ext-export.js GA_EXPORT_REPORTS (pending_orders, item_register, waiting_items).
import { q } from './db.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { gaOrderFiguresOf } from './ga-sales-orders.js';
import { plantDateStr } from './plant-calendar.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_ITEM_SOURCES } from '../../client/src/lib/general-accounting/trade.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const DAY = 86400000;
const dayOf = (value, field, what) => {
  if (typeof value !== 'string' || !gaIsValidDate(value)) throw gaBad(`${what} is a date written YYYY-MM-DD.`, field);
  return value;
};
const rangeOf = (from, to) => {
  const f = dayOf(from, 'from', 'The first day');
  const t = dayOf(to, 'to', 'The last day');
  if (t < f) throw gaError(400, 'GA_BAD_DATE', 'The period ends before it starts.', { field: 'to' });
  return { from: f, to: t };
};
const num = v => (v == null ? null : Number(v));
// A quantity in thousandths of a unit, and a rate per unit kept to four decimals, make a value in whole paise.
const e3Of = qty => (qty == null ? null : Math.round(Number(qty) * 1000));
const e4Of = rate => (rate == null ? 0 : Math.round(Number(rate) * 10000));

// ── Pending sales orders ──────────────────────────────────────────────────────────────────────────────────────────

// { party (a ledger id), item ('<source>:<id>'), overdue (only lines past due on asOn), asOn (YYYY-MM-DD, today by default) } →
// { as_on, rows, totals: { lines, pending_value_paise } }. An open order's line is listed while something on it is still to bill.
export async function gaPendingOrdersReport(bookId, { party = null, item = null, overdue = false, asOn = null } = {}) {
  const day = asOn == null || asOn === '' ? plantDateStr() : dayOf(asOn, 'as_on', 'The day');
  let partyId = null;
  if (party != null && party !== '') {
    partyId = gaIdOf(party);
    if (partyId == null) throw gaBad('The party is a ledger id.', 'party');
  }
  let source = null;
  let itemId = null;
  if (item != null && item !== '') {
    const m = /^([a-z]+):([0-9]+)$/.exec(String(item));
    if (!m || !GA_ITEM_SOURCES.includes(m[1])) throw gaBad(`The item is written <source>:<id>, the source one of ${GA_ITEM_SOURCES.join(', ')}.`, 'item');
    [source, itemId] = [m[1], Number(m[2])];
  }
  const lines = await q(
    `SELECT ol.id AS line_id, ol.order_id, ol.line_no, ol.item_source, ol.item_id, ol.item_code, ol.item_name, ol.unit, ol.rate,
            COALESCE(ol.due_date, o.due_date, o.order_date) AS due_date, o.order_no, o.order_date, o.party_ledger_id, pl.name AS party_name
       FROM ga_sales_order_lines ol JOIN ga_sales_orders o ON o.id = ol.order_id LEFT JOIN ga_ledgers pl ON pl.id = o.party_ledger_id
      WHERE o.book_id = $1 AND o.status = 'open' AND ($2::int IS NULL OR o.party_ledger_id = $2::int)
        AND ($3::text IS NULL OR (ol.item_source = $3::text AND ol.item_id = $4::int))`, [bookId, partyId, source, itemId]);
  const figures = await gaOrderFiguresOf(q, lines.map(l => l.line_id));
  const rows = lines.map(l => {
    const f = figures.get(l.line_id) ?? {};
    const late = Math.max(0, Math.round((Date.parse(day) - Date.parse(l.due_date)) / DAY));
    return {
      order_id: l.order_id, order_no: l.order_no, order_date: l.order_date, party_ledger_id: l.party_ledger_id, party_name: l.party_name, line_id: l.line_id,
      line_no: l.line_no, item_source: l.item_source, item_id: l.item_id, item_name: l.item_name, item_code: l.item_code, unit: l.unit,
      ordered_e3: f.ordered_e3 ?? 0, billed_e3: f.billed_e3 ?? 0, drafts_e3: f.drafts_e3 ?? 0, closed_e3: f.closed_e3 ?? 0, pending_e3: f.pending_e3 ?? 0,
      rate: num(l.rate), pending_value_paise: Math.round(((f.pending_e3 ?? 0) * e4Of(l.rate)) / 100000), due_date: l.due_date, days_overdue: late,
    };
  }).filter(r => r.pending_e3 > 0 && (!overdue || r.days_overdue > 0))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.order_no.localeCompare(b.order_no) || a.line_no - b.line_no);
  return { as_on: day, rows, totals: { lines: rows.length, pending_value_paise: rows.reduce((s, r) => s + r.pending_value_paise, 0) } };
}

// ── The item-wise registers ───────────────────────────────────────────────────────────────────────────────────────

const HEADS = ['taxable_paise', 'cgst_paise', 'sgst_paise', 'igst_paise', 'cess_paise', 'total_paise'];
const GA_REGISTER_BY = Object.freeze(['line', 'item', 'party', 'month']);

// { side: 'sales' | 'purchase', from, to, by: 'line' | 'item' | 'party' | 'month' } → { side, from, to, by, rows, totals }. A line: its
// date, its number (a sales invoice's voucher number, a purchase bill's the supplier's), the party, the item (or the ledger line's
// description and ledger), its quantity, unit and rate, its taxable value and tax heads, and its total. Grouped, each group's figures
// summed, its quantity only where its lines share a unit.
export async function gaItemRegisterReport(bookId, { side, from, to, by = 'line' } = {}) {
  if (side !== 'sales' && side !== 'purchase') throw gaBad('The register is of sales (sales) or purchases (purchase).', 'side');
  const group = by == null || by === '' ? 'line' : by;
  if (!GA_REGISTER_BY.includes(group)) throw gaBad(`The register is by ${GA_REGISTER_BY.join(', ')}.`, 'by');
  const range = rangeOf(from, to);
  const found = await q(
    `SELECT al.voucher_id, al.line_no, al.kind, al.item_source, al.item_id, al.item_code, al.item_name, al.description, al.qty, al.unit, al.rate,
            al.taxable, al.ledger_id, l.name AS ledger_name, v.voucher_date, v.number, v.reference, v.party_ledger_id, pl.name AS party_name,
            f.form->>'bill_ref' AS bill_ref,
            COALESCE(t.cgst, 0) AS cgst, COALESCE(t.sgst, 0) AS sgst, COALESCE(t.igst, 0) AS igst, COALESCE(t.cess, 0) AS cess
       FROM ga_arap_lines al
       JOIN ga_vouchers v ON v.id = al.voucher_id
       JOIN ga_arap_forms f ON f.id = al.form_id
       LEFT JOIN ga_ledgers l ON l.id = al.ledger_id
       LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id
       LEFT JOIN LATERAL (SELECT SUM(x.cgst) AS cgst, SUM(x.sgst) AS sgst, SUM(x.igst) AS igst, SUM(x.cess) AS cess FROM ga_voucher_taxes x
                           WHERE x.voucher_id = v.id AND x.line_no = al.voucher_line_no AND x.tax_kind = 'gst') t ON true
      WHERE al.book_id = $1 AND f.kind = $2 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND v.voucher_date >= $3 AND v.voucher_date <= $4
      ORDER BY v.voucher_date, v.number, al.line_no`, [bookId, side === 'sales' ? 'sales_invoice' : 'purchase_bill', range.from, range.to]);
  const lines = found.map(r => {
    const heads = { taxable_paise: gaToPaise(r.taxable), cgst_paise: gaToPaise(r.cgst), sgst_paise: gaToPaise(r.sgst), igst_paise: gaToPaise(r.igst), cess_paise: gaToPaise(r.cess) };
    return {
      voucher_id: r.voucher_id, line_no: r.line_no, date: r.voucher_date, voucher_number: r.number,
      number: side === 'sales' ? r.number : (r.reference || r.bill_ref || r.number), party_ledger_id: r.party_ledger_id, party_name: r.party_name,
      kind: r.kind, item_source: r.item_source, item_id: r.item_id, item_code: r.item_code, item_name: r.item_name, description: r.description,
      ledger_id: r.ledger_id, ledger_name: r.ledger_name, name: r.item_name || r.description || r.ledger_name,
      qty: num(r.qty), unit: r.unit ?? null, rate: num(r.rate), ...heads,
      total_paise: heads.taxable_paise + heads.cgst_paise + heads.sgst_paise + heads.igst_paise + heads.cess_paise,
    };
  });
  const totals = { lines: lines.length, ...Object.fromEntries(HEADS.map(h => [h, lines.reduce((s, l) => s + l[h], 0)])) };
  if (group === 'line') return { side, ...range, by: group, rows: lines, totals };
  const keyOf = {
    item: l => (l.item_source ? [`item:${l.item_source}:${l.item_id}`, l.item_name] : [`ledger:${l.ledger_id}`, l.ledger_name]),
    party: l => [`party:${l.party_ledger_id}`, l.party_name],
    month: l => [l.date.slice(0, 7), l.date.slice(0, 7)],
  }[group];
  const groups = new Map();
  for (const l of lines) {
    const [key, label] = keyOf(l);
    if (!groups.has(key)) groups.set(key, { key, label, units: new Set(), qty_e3: 0, lines: 0, ...Object.fromEntries(HEADS.map(h => [h, 0])) });
    const g = groups.get(key);
    g.units.add(l.unit ?? '');
    g.qty_e3 += e3Of(l.qty) ?? 0;
    g.lines += 1;
    for (const h of HEADS) g[h] += l[h];
  }
  const rows = [...groups.values()].map(({ units, ...g }) => {
    const one = units.size === 1 ? [...units][0] : null;
    return { ...g, unit: one || null, qty_e3: one ? g.qty_e3 : null };
  }).sort((a, b) => String(a.label ?? '').localeCompare(String(b.label ?? '')));
  return { side, ...range, by: group, rows, totals };
}

// ── Waiting for the ERP ───────────────────────────────────────────────────────────────────────────────────────────

// { from, to } → { from, to, rows }: every line flagged "not in the ERP yet" on an entry of the period that is not discarded or reversed,
// drafts included, with its entry's number (none for a draft) and status, so the item can be made in the ERP and the line keyed to it.
export async function gaWaitingItemsReport(bookId, { from, to } = {}) {
  const range = rangeOf(from, to);
  const found = await q(
    `SELECT al.voucher_id, al.line_no, al.description, al.hsn_sac, al.qty, al.unit, al.rate, al.taxable, l.name AS ledger_name,
            v.voucher_date, v.number, v.status, f.kind, pl.name AS party_name
       FROM ga_arap_lines al
       JOIN ga_vouchers v ON v.id = al.voucher_id
       JOIN ga_arap_forms f ON f.id = al.form_id
       LEFT JOIN ga_ledgers l ON l.id = al.ledger_id
       LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id
      WHERE al.book_id = $1 AND al.erp_missing AND v.status <> 'discarded' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND v.voucher_date >= $2 AND v.voucher_date <= $3
      ORDER BY v.voucher_date, v.id, al.line_no`, [bookId, range.from, range.to]);
  return {
    ...range,
    rows: found.map(r => ({
      voucher_id: r.voucher_id, line_no: r.line_no, date: r.voucher_date, number: r.number ?? null, status: r.status, kind: r.kind, party_name: r.party_name,
      description: r.description, ledger_name: r.ledger_name, hsn_sac: r.hsn_sac, qty: num(r.qty), unit: r.unit ?? null, rate: num(r.rate),
      taxable_paise: gaToPaise(r.taxable),
    })),
  };
}
