// General Accounting — ERP source: goods received (GRNs) (design 2026-11-20 §8.4; master §4 rows A "Procurement", B54).
//
// Every goods receipt note the ERP records (grns: CI-GRN-…) becomes ONE journal in the book whose rule posts GRNs (a GRN names no
// billing entity; one book only), valued at the purchase order line's rate less its discount (a GRN with no PO line: the material's
// last rate, else its standard rate; with none of them it is a problem):
//
//   Dr  Stock (inventory)                  the value     (a ledger per material category, if the rule names one)
//   Cr  Goods received, bill pending       the value     (GRN clearing: the purchase bill debits it when it comes)
//
// When it posts is the rule's: on acceptance (the default — a GRN in quarantine waits) or on receipt. A rejected GRN is `gone`: posted,
// it becomes an exception to reverse. The valuation basis needs a professional's confirmation, and the rule says so.

import { gaIntBalanced, gaIntCr, gaIntDr, gaIntFingerprint, gaIntLedger, gaIntPaise, gaIntPlantDay, gaIntProblem, gaIntWindow } from './common.js';
import { gaFormatINR } from '../../../client/src/lib/general-accounting/money.js';

export const GA_INT_MATERIAL_CATEGORIES = Object.freeze(['board', 'ink', 'foil', 'adhesive', 'laminate', 'trading', 'other']);

export const gaSourceGrnReceipts = Object.freeze({
  type: 'stock.grn',
  label: 'Goods received (GRNs)',
  module: 'Procurement',
  voucher_type: 'journal',
  identity: 'id',
  entity: false,
  needs_confirmation: true,
  valuation: "The purchase order line's rate less its discount; a GRN with no PO line takes the material's last rate, else its standard rate.",
  about: 'Every goods receipt note becomes a journal: stock debited and "goods received, bill pending" credited at the PO rate. The '
    + 'purchase bill clears it when it comes.',
  fields: Object.freeze([
    { key: 'inventory_ledger', kind: 'ledger', label: 'Stock (inventory)', required: true, hint: 'A ledger under Stock-in-Hand' },
    { key: 'inventory_by_category', kind: 'ledger_map', label: 'A stock ledger for a material category', keys: GA_INT_MATERIAL_CATEGORIES, hint: 'Optional' },
    { key: 'grni_ledger', kind: 'ledger', label: 'Goods received, bill pending', required: true, hint: 'Current Liabilities' },
    { key: 'post_on', kind: 'choice', label: 'Post a GRN when it is', options: ['accepted', 'received'], default: 'accepted',
      hint: 'Accepted: after QC releases it; received: on arrival' },
  ]),

  async load(ctx, window) {
    const day = gaIntPlantDay('g.received_at');
    const [where, params] = gaIntWindow(window, { col: 'g.id', day });
    const rows = await ctx.read(
      `SELECT g.id, g.grn_number, g.material_id, g.qty, g.status, ${day} AS day, g.po_line_id,
              m.name AS material_name, m.category, m.unit, m.std_rate, m.last_rate, pl.rate AS po_rate, pl.discount_pct, po.po_number,
              COALESCE(v.name, pv.name) AS vendor_name
         FROM grns g JOIN materials m ON m.id = g.material_id
         LEFT JOIN po_lines pl ON pl.id = g.po_line_id
         LEFT JOIN purchase_orders po ON po.id = g.purchase_order_id
         LEFT JOIN vendors v ON v.id = g.vendor_id
         LEFT JOIN vendors pv ON pv.id = po.vendor_id
        WHERE ${where} ORDER BY day, g.id`, params);
    return rows.map(r => gaGrnDoc(r, ctx.mapping?.post_on === 'received' ? 'received' : 'accepted'));
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `GRN ${d.grn_number}`;
    if (d.rate == null) {
      throw gaIntProblem(`${what} has no rate: no purchase order line, and ${d.material_name} has no last or standard rate. Set the material's `
        + 'standard rate in Masters › Materials, then run again.');
    }
    const byCategory = ctx.mapping?.inventory_by_category;
    const stock = byCategory && Number.isInteger(byCategory[d.category]) ? byCategory[d.category] : gaIntLedger(ctx, 'inventory_ledger', 'stock');
    const grni = gaIntLedger(ctx, 'grni_ledger', 'goods received, bill pending');
    const lines = gaIntBalanced([
      gaIntDr(stock, d.value_paise, { narration: `${d.qty} ${d.unit} ${d.material_name}` }),
      gaIntCr(grni, d.value_paise, { narration: d.po_number ? `${d.po_number}${d.vendor_name ? ` · ${d.vendor_name}` : ''}` : (d.vendor_name ?? null) }),
    ], what);
    return {
      voucher_type: 'journal', voucher_date: d.day, reference: d.grn_number, party_ledger_id: null,
      narration: `GRN ${d.grn_number}: ${d.qty} ${d.unit} ${d.material_name} at ${gaFormatINR(Math.round(d.rate * 100))}${d.rate_basis === 'po' ? '' : ` (${d.rate_basis} rate)`}`
        + `${d.po_number ? `, ${d.po_number}` : ''}${d.vendor_name ? `, ${d.vendor_name}` : ''} — from the ERP`,
      lines, taxes: [], allocation_plan: null,
    };
  },
});

// The rate a GRN is valued at, and where it came from: the PO line's rate less its discount, else the material's last rate, else its
// standard rate; null when none is above zero. PURE.
export function gaGrnRate(r) {
  if (r.po_rate != null && r.po_rate > 0) return { rate: r.po_rate * (1 - (Number(r.discount_pct) || 0) / 100), basis: 'po' };
  if (r.last_rate != null && r.last_rate > 0) return { rate: r.last_rate, basis: 'last' };
  if (r.std_rate != null && r.std_rate > 0) return { rate: r.std_rate, basis: 'standard' };
  return { rate: null, basis: null };
}

// One GRN as the engine reads it. `postOn` is the rule's: 'accepted' (a GRN in quarantine is skipped, waiting for QC) or 'received'.
// A rejected GRN is gone. PURE.
export function gaGrnDoc(r, postOn = 'accepted') {
  const { rate, basis } = gaGrnRate(r);
  const value = rate == null ? 0 : gaIntPaise(r.qty * rate);
  return {
    source_id: String(r.id), date: r.day, amount_paise: value, party: r.vendor_name ?? null, doc_ref: r.grn_number, doc_url: '/procurement',
    summary: `${r.qty} ${r.unit} ${r.material_name}${r.po_number ? ` · ${r.po_number}` : ' · no PO'}`,
    gone: r.status === 'rejected' ? 'rejected' : null,
    skip: r.status === 'quarantine' && postOn === 'accepted' ? 'Waiting for QC: posted once the GRN is accepted.'
      : rate != null && value === 0 ? 'Nothing to post: the GRN is valued at ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['stock.grn', r.grn_number, r.day, r.material_id, r.qty, rate == null ? null : Number(rate.toFixed(6)), basis]),
    data: {
      id: r.id, grn_number: r.grn_number, material_name: r.material_name, category: r.category, unit: r.unit, qty: r.qty, day: r.day,
      rate, rate_basis: basis, value_paise: value, po_number: r.po_number, vendor_name: r.vendor_name,
    },
  };
}
