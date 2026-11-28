// General Accounting — ERP source: purchase bills (design 2026-11-20 §8.4; master §4 rows A "AP: bills", B54).
//
// Every vendor bill the ERP books (purchase_bills: CI-PB-…, lines in purchase_bill_lines) becomes ONE purchase voucher. A purchase bill
// names no billing entity, so it goes to the book whose rule posts purchase bills (one book only: the engine refuses a second).
//
//   Cr  the vendor's ledger            the bill total        bill ref = the vendor's bill number, dated the bill date
//   Dr  Purchases (stock lines)        the value of the lines that bring an item into stock with the bill (a trading item)
//   Dr  the value-only ledger          the lines with no item: goods that came in through a GRN (the GRN clearing ledger, when GRNs are
//                                      posted), freight, a service — which of these a line is the ERP does not say, so the rule names
//                                      one ledger for them (needs a professional's confirmation)
//   Dr  Input CGST / SGST or IGST      the bill's tax, split by where the vendor is: the same state as the book, halves (the odd paisa
//                                      to CGST); another state, IGST. A vendor with no GSTIN and no state cannot be split: a problem.
//   Dr/Cr  Round off
//
// The ERP keeps one tax figure per bill; it is spread over the bill's rates in proportion to the tax each rate gives, so the tax rows
// add up to the bill's tax to the paisa. ITC eligibility is the rule's (eligible by default, to confirm); input tax that is
// ineligible or blocked is part of the cost, as Payables does it, and the tax rows still record it for the ITC register. The vendor's
// bill number is the voucher's reference and the party line's bill ref, its date the party line's bill date (Compliance reads them).

import {
  gaIntApportion, gaIntBalanced, gaIntCr, gaIntDr, gaIntFingerprint, gaIntGstin, gaIntLedger, gaIntPaise, gaIntPartyLedger, gaIntPct,
  gaIntProblem, gaIntRateE4, gaIntRateText, gaIntSigned, gaIntSplitTax, gaIntStateCode, gaIntWindow,
} from './common.js';
import { gaTaxOn } from '../ga-tax.js';
import { gaFormatINR } from '../../../client/src/lib/general-accounting/money.js';

export const GA_INT_ITC = Object.freeze(['eligible', 'ineligible', 'blocked']);

export const gaSourcePurchaseBills = Object.freeze({
  type: 'purchase.bill',
  label: 'Purchase bills',
  module: 'Procurement',
  voucher_type: 'purchase',
  identity: 'id',
  entity: false,
  needs_confirmation: true,
  valuation: 'The value-only lines go to one ledger the rule names; input tax credit is taken as the rule says (confirm both with the CA).',
  about: 'Every vendor bill the ERP books becomes a purchase voucher: the vendor credited the bill total, purchases and input GST '
    + 'debited. A bill names no billing entity, so one book posts them.',
  fields: Object.freeze([
    { key: 'create_parties', kind: 'bool', label: 'Make a ledger for a vendor who has none', hint: 'Under Sundry Creditors, linked to the ERP vendor' },
    { key: 'stock_ledger', kind: 'ledger', label: 'Purchases (lines that bring an item into stock)', required: true, hint: 'Purchase Accounts' },
    { key: 'value_ledger', kind: 'ledger', label: 'Lines with no item (goods received on a GRN, freight, services)', required: true,
      hint: 'The GRN clearing ledger when GRNs are posted, else Purchases' },
    { key: 'input_cgst', kind: 'ledger', label: 'Input CGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'input_sgst', kind: 'ledger', label: 'Input SGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'input_igst', kind: 'ledger', label: 'Input IGST', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'round_off', kind: 'ledger', label: 'Round off', required: 'when_used', hint: 'Indirect Expenses or Indirect Incomes' },
    { key: 'itc_eligibility', kind: 'choice', label: 'Input tax credit', options: GA_INT_ITC, default: 'eligible',
      hint: 'Eligible unless the CA says otherwise' },
  ]),

  async load(ctx, window) {
    const [where, params] = gaIntWindow(window, { col: 'b.id', day: 'b.bill_date' });
    const rows = await ctx.read(
      `SELECT b.id, b.bill_number, b.vendor_id, b.vendor_bill_no, b.bill_date, b.subtotal, b.tax, b.round_off, b.total,
              v.name AS vendor_name, v.gstin AS vendor_gstin, v.state AS vendor_state, v.state_code AS vendor_state_code
         FROM purchase_bills b JOIN vendors v ON v.id = b.vendor_id
        WHERE ${where} ORDER BY b.bill_date, b.id`, params);
    if (!rows.length) return [];
    const lines = await ctx.read(
      `SELECT bill_id, amount, gst_pct, material_id, description FROM purchase_bill_lines WHERE bill_id = ANY($1::int[]) ORDER BY id`,
      [rows.map(r => r.id)]);
    const byBill = new Map(rows.map(r => [r.id, []]));
    for (const l of lines) byBill.get(l.bill_id).push(l);
    return rows.map(r => gaPurchaseBillDoc(r, byBill.get(r.id)));
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Purchase bill ${d.bill_number}`;
    const party = await gaIntPartyLedger(ctx, { party_type: 'vendor', party_id: d.vendor_id, name: d.vendor_name });
    const itc = GA_INT_ITC.includes(ctx.mapping?.itc_eligibility) ? ctx.mapping.itc_eligibility : 'eligible';
    const ledgerOf = item => (item.stock ? gaIntLedger(ctx, 'stock_ledger', 'purchases') : gaIntLedger(ctx, 'value_ledger', 'lines with no item'));
    const vendorState = gaIntStateCode({ gstin: d.vendor_gstin, state_code: d.vendor_state_code, state: d.vendor_state });
    const figures = gaPurchaseBillFigures(d, { what, ledgerOf, vendorState, bookState: ctx.bookState });
    const gstin = gaIntGstin(d.vendor_gstin);
    const ref = d.vendor_bill_no || d.bill_number;

    const lines = [gaIntCr(party, d.total_paise, { bill_ref: ref, bill_date: d.bill_date, narration: `Bill ${ref} of ${d.bill_date}` })];
    const taxes = [];
    for (const g of figures.groups) {
      const tax = g.cgst_paise + g.sgst_paise + g.igst_paise;
      const value = g.taxable_paise + (itc === 'eligible' ? 0 : tax);
      if (value <= 0) continue;
      lines.push(gaIntDr(g.ledger_id, value, { narration: `${g.stock ? 'Purchases' : 'Bill value'} at ${gaIntPct(g.rate_e4)}` }));
      if (g.rate_e4 > 0 || tax) {
        taxes.push({
          line_no: lines.length, tax_kind: 'gst', direction: 'inward', description: `${g.stock ? 'Purchases' : 'Bill value'} at ${gaIntPct(g.rate_e4)}`,
          taxable_value_paise: g.taxable_paise, rate: gaIntRateText(g.rate_e4), cgst_paise: g.cgst_paise, sgst_paise: g.sgst_paise, igst_paise: g.igst_paise,
          place_of_supply: ctx.bookState ?? null, supply_type: gstin ? 'b2b' : 'b2c', party_gstin: gstin, reverse_charge: false, itc_eligibility: itc,
        });
      }
    }
    if (itc === 'eligible') {
      if (figures.cgst_paise) lines.push(gaIntDr(gaIntLedger(ctx, 'input_cgst', `this bill's CGST (${gaFormatINR(figures.cgst_paise)})`), figures.cgst_paise, { narration: 'Input CGST' }));
      if (figures.sgst_paise) lines.push(gaIntDr(gaIntLedger(ctx, 'input_sgst', `this bill's SGST (${gaFormatINR(figures.sgst_paise)})`), figures.sgst_paise, { narration: 'Input SGST' }));
      if (figures.igst_paise) lines.push(gaIntDr(gaIntLedger(ctx, 'input_igst', `this bill's IGST (${gaFormatINR(figures.igst_paise)})`), figures.igst_paise, { narration: 'Input IGST' }));
    }
    if (figures.round_off_paise) lines.push(...gaIntSigned(gaIntLedger(ctx, 'round_off', 'the round-off'), figures.round_off_paise, { narration: 'Round off' }));
    gaIntBalanced(lines, what);
    return {
      voucher_type: 'purchase', voucher_date: d.bill_date, reference: ref, party_ledger_id: party || null,
      narration: `Purchase bill ${d.bill_number} — ${d.vendor_name}${d.vendor_bill_no ? ` bill ${d.vendor_bill_no}` : ''} of ${d.bill_date} — from the ERP`,
      lines, taxes, allocation_plan: { mode: 'auto' },
    };
  },
});

// One bill as the engine reads it. PURE.
export function gaPurchaseBillDoc(r, rawLines) {
  const items = rawLines.map(l => ({ amount_paise: gaIntPaise(l.amount), rate: l.gst_pct, stock: l.material_id != null }));
  const data = {
    id: r.id, bill_number: r.bill_number, vendor_id: r.vendor_id, vendor_name: r.vendor_name, vendor_bill_no: r.vendor_bill_no || null,
    vendor_gstin: r.vendor_gstin, vendor_state: r.vendor_state, vendor_state_code: r.vendor_state_code, bill_date: r.bill_date,
    subtotal_paise: gaIntPaise(r.subtotal), tax_paise: gaIntPaise(r.tax), round_off_paise: gaIntPaise(r.round_off), total_paise: gaIntPaise(r.total), items,
  };
  return {
    source_id: String(r.id), date: r.bill_date, amount_paise: data.total_paise, party: r.vendor_name, doc_ref: r.bill_number,
    doc_url: '/accounts', summary: `${r.vendor_bill_no ? `Vendor bill ${r.vendor_bill_no} · ` : ''}${items.length} ${items.length === 1 ? 'line' : 'lines'}`,
    gone: null, skip: data.total_paise === 0 ? 'Nothing to post: the bill comes to ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['purchase.bill', r.bill_number, r.bill_date, r.vendor_id, data.vendor_bill_no ?? '', data.subtotal_paise,
      data.tax_paise, data.round_off_paise, data.total_paise, items.map(i => [i.amount_paise, String(i.rate), i.stock]).sort()]),
    data,
  };
}

// The bill's figures: its items grouped by ledger and rate, the subtotal spread over them by value, the bill's one tax figure spread
// by the tax each rate gives and split intra / inter-state per group, the totals of each tax, and the round-off. PURE.
export function gaPurchaseBillFigures(d, { what, ledgerOf, vendorState, bookState }) {
  const groups = [];
  for (const item of d.items) {
    const rate_e4 = gaIntRateE4(item.rate, what);
    const ledger_id = ledgerOf(item);
    let g = groups.find(x => x.ledger_id === ledger_id && x.rate_e4 === rate_e4);
    if (!g) { g = { ledger_id, rate_e4, stock: item.stock, value_paise: 0 }; groups.push(g); }
    g.value_paise += item.amount_paise;
  }
  if (!groups.length && d.subtotal_paise > 0) throw gaIntProblem(`${what} has a value of ${gaFormatINR(d.subtotal_paise)} but no lines.`);
  const values = gaIntApportion(d.subtotal_paise, groups.map(g => Math.max(g.value_paise, 0)));
  const weights = groups.map((g, i) => (values[i] > 0 && g.rate_e4 > 0 ? gaTaxOn(values[i], gaIntRateText(g.rate_e4)) : 0));
  const taxes = gaIntApportion(d.tax_paise, weights.some(w => w > 0) ? weights : values);
  if (d.tax_paise > 0 && !bookState) {
    throw gaIntProblem("This book's state isn't known, so the GST can't be split: set it in Compliance › Tax profile, or on its billing entity.");
  }
  if (d.tax_paise > 0 && !vendorState) {
    throw gaIntProblem(`${d.vendor_name} has no GSTIN and no state in the ERP, so the bill's GST of ${gaFormatINR(d.tax_paise)} can't be split `
      + 'into CGST and SGST or IGST. Add the vendor\'s GSTIN or state in Masters › Vendors, then run again.');
  }
  const intra = vendorState === bookState;
  const shaped = groups.map((g, i) => ({ ...g, taxable_paise: values[i], ...gaIntSplitTax(taxes[i], intra) }));
  const sum = key => shaped.reduce((s, g) => s + g[key], 0);
  const roundOff = d.total_paise - d.subtotal_paise - d.tax_paise;
  if (Math.abs(roundOff - d.round_off_paise) > 1) {
    throw gaIntProblem(`${what} doesn't add up: ${gaFormatINR(d.subtotal_paise)} + tax ${gaFormatINR(d.tax_paise)} + round-off `
      + `${gaFormatINR(d.round_off_paise)} is not its total of ${gaFormatINR(d.total_paise)}.`);
  }
  return { groups: shaped, cgst_paise: sum('cgst_paise'), sgst_paise: sum('sgst_paise'), igst_paise: sum('igst_paise'), round_off_paise: roundOff, intra };
}
