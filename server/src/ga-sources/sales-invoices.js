// General Accounting — ERP source: sales invoices (design 2026-11-20 §8.4; master §4 rows A "AR: ERP invoices reused", B54).
//
// Every tax invoice the ERP raises, from a challan (kind 'dispatch', lines in invoice_lines) or straight from stock (kind 'direct',
// lines in direct_invoice_lines), becomes ONE sales voucher in the book of its billing entity (invoices.billing_entity_id, else the
// customer's entity, else the default entity: billing-entity.js resolves a document the same way):
//
//   Dr  the customer's ledger              the invoice total            bill ref = the invoice number, dated the invoice date
//   Cr  Sales (one line per GST rate)      the taxable value at that rate (direct invoices: the traded-goods ledger, if named)
//   Cr  Output CGST / SGST / IGST          the invoice's own tax, as the ERP split it by place of supply
//   Dr/Cr  Round off                       what the ERP rounded the total by
//
// The tax rows (ga_voucher_taxes) are the invoice's own figures, one per GST rate, each naming the sales line that carries its value:
// the ERP's CGST, SGST and IGST spread over the rates in proportion to the tax each rate gives (gaIntSpreadTax), so they add up to
// the invoice's tax to the paisa. HSN: a direct line's own; a challan line takes the billing entity's HSN (products carry none).
// Positive figures, as every tax row (Compliance reads the direction from the voucher type).
//
// An invoice cancelled at the ERP is `gone` ('cancelled'); one deleted is not in the answer at all; either way, posted, it becomes an
// exception with a "reverse it" action. The status open / paid is not part of the fingerprint: a payment landing changes nothing here.

import {
  gaIntApportion, gaIntBalanced, gaIntCr, gaIntDr, gaIntFingerprint, gaIntGstin, gaIntLedger, gaIntPaise, gaIntPartyLedger, gaIntPct,
  gaIntProblem, gaIntRateE4, gaIntRateGroups, gaIntRateText, gaIntSigned, gaIntSpreadTax, gaIntStateCode, gaIntWindow,
} from './common.js';
import { gaFormatINR } from '../../../client/src/lib/general-accounting/money.js';

const ENTITY = `COALESCE(i.billing_entity_id, c.billing_entity_id, (SELECT be.id FROM billing_entities be WHERE be.is_default = 1 ORDER BY be.id LIMIT 1))`;

export const gaSourceSalesInvoices = Object.freeze({
  type: 'sales.invoice',
  label: 'Sales invoices',
  module: 'Sales',
  voucher_type: 'sales',
  identity: 'id',
  entity: true,
  needs_confirmation: false,
  valuation: null,
  about: 'Every tax invoice the ERP raises — from a challan or direct (trading) — becomes a sales voucher in its billing entity\'s book: '
    + 'the customer debited the invoice total, sales and output GST credited, the round-off on its own ledger.',
  fields: Object.freeze([
    { key: 'create_parties', kind: 'bool', label: 'Make a ledger for a customer who has none', hint: 'Under Sundry Debtors, linked to the ERP customer' },
    { key: 'sales_ledger', kind: 'ledger', label: 'Sales', required: true, hint: 'A ledger under Sales Accounts' },
    { key: 'trading_sales_ledger', kind: 'ledger', label: 'Sales of traded goods (direct invoices)', hint: 'Leave empty to use Sales' },
    { key: 'output_cgst', kind: 'ledger', label: 'Output CGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'output_sgst', kind: 'ledger', label: 'Output SGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'output_igst', kind: 'ledger', label: 'Output IGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'round_off', kind: 'ledger', label: 'Round off', required: 'when_used', hint: 'Indirect Expenses or Indirect Incomes' },
  ]),

  // The book's invoices dated in the window, or the ones asked for by id (whatever their date and entity: an invoice moved to another
  // billing entity is `gone` from this book's point of view).
  async load(ctx, window) {
    const [where, params] = gaIntWindow(window, { col: 'i.id', day: 'i.invoice_date', at: 2 });
    const byIds = Array.isArray(window.ids);
    const rows = await ctx.read(
      `SELECT i.id, i.invoice_number, i.invoice_date, i.customer_id, i.subtotal, i.cgst, i.sgst, i.igst, i.round_off, i.total, i.status,
              i.kind, c.name AS customer_name, c.gstin AS customer_gstin, c.state AS customer_state, ${ENTITY} AS entity_id
         FROM invoices i JOIN customers c ON c.id = i.customer_id
        WHERE ${where} AND ($1::int IS NULL OR ${ENTITY} = $1::int)
        ORDER BY i.invoice_date, i.id`, [byIds ? null : ctx.book.billing_entity_id, ...params]);
    if (!rows.length) return [];
    const ids = rows.map(r => r.id);
    const challan = await ctx.read(
      'SELECT invoice_id, amount, COALESCE(gst_pct, 12) AS gst_pct FROM invoice_lines WHERE invoice_id = ANY($1::int[]) ORDER BY id', [ids]);
    const direct = await ctx.read(
      'SELECT invoice_id, amount, gst_pct, hsn FROM direct_invoice_lines WHERE invoice_id = ANY($1::int[]) ORDER BY id', [ids]);
    const lines = new Map(ids.map(id => [id, []]));
    for (const l of challan) lines.get(l.invoice_id).push({ amount: l.amount, gst_pct: l.gst_pct, hsn: null });
    for (const l of direct) lines.get(l.invoice_id).push({ amount: l.amount, gst_pct: l.gst_pct, hsn: l.hsn || null });
    return rows.map(r => gaSalesInvoiceDoc(r, lines.get(r.id), ctx));
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Invoice ${d.invoice_number}`;
    const party = await gaIntPartyLedger(ctx, { party_type: 'customer', party_id: d.customer_id, name: d.customer_name });
    const salesLedger = d.kind === 'direct' && Number.isInteger(ctx.mapping?.trading_sales_ledger)
      ? ctx.mapping.trading_sales_ledger : gaIntLedger(ctx, 'sales_ledger', 'sales');
    const { groups, round_off_paise } = gaSalesInvoiceFigures(d, what);
    const pos = gaIntStateCode({ gstin: d.customer_gstin, state: d.customer_state });
    const gstin = gaIntGstin(d.customer_gstin);

    const lines = [gaIntDr(party, d.total_paise, { bill_ref: d.invoice_number, bill_date: d.invoice_date, narration: `Invoice ${d.invoice_number}` })];
    const taxes = [];
    for (const g of groups) {
      if (g.taxable_paise <= 0) continue;
      lines.push(gaIntCr(salesLedger, g.taxable_paise, { narration: `Sales at ${gaIntPct(g.rate_e4)}` }));
      if (g.rate_e4 > 0 || g.cgst_paise || g.sgst_paise || g.igst_paise) {
        taxes.push({
          line_no: lines.length, tax_kind: 'gst', direction: 'outward', hsn_sac: g.hsn ?? ctx.entity?.hsn ?? null,
          description: `Sales at ${gaIntPct(g.rate_e4)}`, taxable_value_paise: g.taxable_paise, rate: gaIntRateText(g.rate_e4),
          cgst_paise: g.cgst_paise, sgst_paise: g.sgst_paise, igst_paise: g.igst_paise,
          place_of_supply: pos, supply_type: gstin ? 'b2b' : 'b2c', party_gstin: gstin,
        });
      }
    }
    if (d.cgst_paise) lines.push(gaIntCr(gaIntLedger(ctx, 'output_cgst', `this invoice's CGST (${gaFormatINR(d.cgst_paise)})`), d.cgst_paise, { narration: 'Output CGST' }));
    if (d.sgst_paise) lines.push(gaIntCr(gaIntLedger(ctx, 'output_sgst', `this invoice's SGST (${gaFormatINR(d.sgst_paise)})`), d.sgst_paise, { narration: 'Output SGST' }));
    if (d.igst_paise) lines.push(gaIntCr(gaIntLedger(ctx, 'output_igst', `this invoice's IGST (${gaFormatINR(d.igst_paise)})`), d.igst_paise, { narration: 'Output IGST' }));
    // The round-off credits what the total was rounded UP by (it is income), and debits what it was rounded down by.
    if (round_off_paise) lines.push(...gaIntSigned(gaIntLedger(ctx, 'round_off', 'the round-off'), -round_off_paise, { narration: 'Round off' }));
    gaIntBalanced(lines, what);
    return {
      voucher_type: 'sales', voucher_date: d.invoice_date, reference: d.invoice_number, party_ledger_id: party || null,
      narration: `Sales invoice ${d.invoice_number} to ${d.customer_name}${d.kind === 'direct' ? ' (direct)' : ''} — from the ERP`,
      lines, taxes, allocation_plan: { mode: 'auto' },
    };
  },
});

// One invoice as the engine reads it. PURE (but for ctx.book, which names the book's entity).
export function gaSalesInvoiceDoc(r, rawLines, ctx) {
  const items = rawLines.map(l => ({ amount_paise: gaIntPaise(l.amount), rate: l.gst_pct, hsn: l.hsn }));
  const data = {
    id: r.id, invoice_number: r.invoice_number, invoice_date: r.invoice_date, customer_id: r.customer_id, customer_name: r.customer_name,
    customer_gstin: r.customer_gstin, customer_state: r.customer_state, kind: r.kind, entity_id: r.entity_id,
    subtotal_paise: gaIntPaise(r.subtotal), cgst_paise: gaIntPaise(r.cgst), sgst_paise: gaIntPaise(r.sgst), igst_paise: gaIntPaise(r.igst),
    round_off_paise: gaIntPaise(r.round_off), total_paise: gaIntPaise(r.total), items,
  };
  const otherBook = ctx?.book && r.entity_id !== ctx.book.billing_entity_id;
  return {
    source_id: String(r.id), date: r.invoice_date, amount_paise: data.total_paise, party: r.customer_name,
    doc_ref: r.invoice_number, doc_url: `/invoices/${r.id}`,
    summary: `${r.kind === 'direct' ? 'Direct invoice' : 'Invoice'} · ${items.length} ${items.length === 1 ? 'line' : 'lines'}`,
    gone: r.status === 'cancelled' ? 'cancelled' : otherBook ? 'another_book' : null,
    skip: data.total_paise === 0 ? 'Nothing to post: the invoice comes to ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['sales.invoice', r.invoice_number, r.invoice_date, r.customer_id, r.entity_id, r.kind,
      data.subtotal_paise, data.cgst_paise, data.sgst_paise, data.igst_paise, data.round_off_paise, data.total_paise,
      items.map(i => [i.amount_paise, String(i.rate), i.hsn ?? '']).sort()]),
    data,
  };
}

// The invoice's figures for its voucher: its items by GST rate, the header's subtotal spread over them by their values (so the sales
// lines add up to the subtotal the invoice prints) and its tax spread over them by the tax each rate gives; and the round-off, the
// total less the rest. A round-off that differs from the one the invoice records by more than a paisa means the figures don't add
// up, and the invoice is a problem. PURE.
export function gaSalesInvoiceFigures(d, what) {
  const items = d.items.map(i => ({ amount_paise: i.amount_paise, rate_e4: gaIntRateE4(i.rate, what), hsn: i.hsn }));
  if (!items.length && d.subtotal_paise > 0) throw gaIntProblem(`${what} has a value of ${gaFormatINR(d.subtotal_paise)} but no lines.`);
  const groups = gaIntRateGroups(items);
  const values = gaIntApportion(d.subtotal_paise, groups.map(g => Math.max(g.taxable_paise, 0)));
  const shaped = gaIntSpreadTax(groups.map((g, i) => ({ ...g, taxable_paise: values[i] })), d);
  const tax = d.cgst_paise + d.sgst_paise + d.igst_paise;
  const roundOff = d.total_paise - d.subtotal_paise - tax;
  if (Math.abs(roundOff - d.round_off_paise) > 1) {
    throw gaIntProblem(`${what} doesn't add up: ${gaFormatINR(d.subtotal_paise)} + tax ${gaFormatINR(tax)} + round-off `
      + `${gaFormatINR(d.round_off_paise)} is not its total of ${gaFormatINR(d.total_paise)}.`);
  }
  return { groups: shaped, round_off_paise: roundOff };
}
