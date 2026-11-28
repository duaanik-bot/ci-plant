// The printed tax invoice, as a model (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.14; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22): what arap/TaxInvoicePrint.jsx draws on each A4 page, in Tally's standard
// GST layout, from the entry's view (GET /general-accounting/arap/entries/:id): the frozen form's rows with the latest dispatch update on
// top (`rows.effective`), its tax rows, the voucher's lines, the letterhead (with the bank details as printed), the active IRN and e-way
// bill, the orders its lines bill, and a note's original invoice.
//
//   gaInvoicePrintModel(view, { copy }) -> { title, copy_label, draft, cancelled, number, date, irn, seller, boxes, consignee, buyer, place_of_supply,
//     reverse_charge, items, totals, hsn_summary, words, tax_words, pan, bank, terms, declaration, signatory }
//
// `copy` is one of GA_INVOICE_COPIES. A voucher not posted prints "DRAFT: not a tax invoice" and no number; a reversed one says it is
// cancelled. Money stays in paise for the page to write; quantities and rates are text as printed. Pure ESM, no React, no DOM:
// server/src/ga-invoice-print.test.js imports it by relative path.
import { gaAmountWords, gaDateText } from './voucher.js';

export const GA_INVOICE_COPIES = Object.freeze(['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER']);
export const GA_INVOICE_DRAFT = 'DRAFT: not a tax invoice';
const TITLES = Object.freeze({ sales: 'TAX INVOICE', credit_note: 'CREDIT NOTE', debit_note: 'DEBIT NOTE' });
// Tally's own words where the book has typed none.
const DECLARATION = 'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.';

const text = v => (v == null ? '' : String(v).trim());
const day = v => (v ? gaDateText(v) : '');
const sum = (rows, key) => rows.reduce((s, r) => s + (Number(r?.[key]) || 0), 0);
const qtyText = q => (q == null || q === '' ? '' : String(Number(q)));
const rateText = r => {
  if (r == null || r === '') return '';
  const n = Number(r);
  return Number.isInteger(Math.round(n * 10000) / 100) ? n.toFixed(2) : String(n);
};

// An address as the page prints it: the name, its lines, the GSTIN and the state with its code.
function partyBlock(address, states, fallback = null) {
  const a = address ?? fallback ?? {};
  const code = text(a.state_code);
  return {
    name: text(a.name) || text(fallback?.name),
    lines: [text(a.line1), text(a.line2), [text(a.place), text(a.pin)].filter(Boolean).join(' - ')].filter(Boolean),
    gstin: text(a.gstin) || null,
    state: code ? `${states?.[code] ?? 'State'} (${code})` : null,
  };
}

export function gaInvoicePrintModel(view, { copy } = {}) {
  if (!GA_INVOICE_COPIES.includes(copy)) throw new Error(`gaInvoicePrintModel: copy is one of ${GA_INVOICE_COPIES.join(', ')}, not ${JSON.stringify(copy)}`);
  const v = view?.voucher ?? {};
  const lh = view?.letterhead ?? {};
  const states = view?.states ?? {};
  const d = view?.rows?.effective ?? {};
  const note = v.voucher_type === 'credit_note' || v.voucher_type === 'debit_note';
  const posted = v.status === 'posted';
  const number = posted ? text(v.number) || null : null;
  const gst = (view?.taxes ?? []).filter(t => t.tax_kind === 'gst');
  const tcs = sum((view?.taxes ?? []).filter(t => t.tax_kind === 'tcs'), 'withheld_paise');
  const ledgerName = new Map((view?.lines ?? []).map(l => [l.ledger_id, l.ledger_name]));

  // The lines: the form's rows as posted; an entry with none (made before rows were kept) prints its form's lines.
  const rows = view?.rows?.lines?.length ? view.rows.lines : null;
  const items = rows
    ? rows.map((r, i) => {
      const name = text(r.item_name) || text(r.description) || text(ledgerName.get(r.ledger_id));
      return {
        sl: i + 1, name: [name, text(r.party_item_code)].filter(Boolean).join(' · '),
        sub: [r.item_name ? text(r.description) : '', text(r.packages)].filter(Boolean).join(' · '),
        hsn_sac: text(r.hsn_sac), qty: qtyText(r.qty), unit: text(r.unit), rate: rateText(r.rate), amount_paise: Number(r.taxable_paise) || 0,
      };
    })
    : (view?.form?.form?.lines ?? []).map((l, i) => ({
      sl: i + 1, name: text(l.description) || text(ledgerName.get(l.ledger_id)), sub: '', hsn_sac: text(l.hsn_sac), qty: qtyText(l.qty), unit: text(l.unit),
      rate: rateText(l.rate), amount_paise: Number(gst[i]?.taxable_value_paise ?? l.amount_paise) || 0,
    }));

  // The totals: the party's line is what the invoice is for; what is left after the lines, the taxes and TCS is the round off.
  const partyLine = (view?.lines ?? []).find(l => l.ledger_id === v.party_ledger_id);
  const total = partyLine ? (Number(partyLine.debit_paise) || Number(partyLine.credit_paise) || 0) : Number(v.total_paise) || 0;
  const taxable = rows ? sum(items, 'amount_paise') : sum(gst, 'taxable_value_paise');
  const tax = { igst: sum(gst, 'igst_paise'), cgst: sum(gst, 'cgst_paise'), sgst: sum(gst, 'sgst_paise'), cess: sum(gst, 'cess_paise') };
  const taxTotal = tax.igst + tax.cgst + tax.sgst + tax.cess;
  const units = [...new Set(items.filter(i => i.qty !== '').map(i => i.unit))];
  const totals = {
    taxable_paise: taxable, igst_paise: tax.igst, cgst_paise: tax.cgst, sgst_paise: tax.sgst, cess_paise: tax.cess, tcs_paise: tcs,
    round_paise: total - taxable - taxTotal - tcs, total_paise: total,
    qty: units.length === 1 && units[0] ? `${qtyText(sum(items.filter(i => i.qty !== ''), 'qty'))} ${units[0]}` : '',
  };

  // The HSN/SAC summary: by code and rate, integrated tax, or central and state.
  const pos = text(gst[0]?.place_of_supply);
  const interstate = tax.igst > 0 || (tax.cgst === 0 && tax.sgst === 0 && pos !== '' && pos !== text(lh.state_code));
  const groups = new Map();
  for (const t of gst) {
    const key = `${text(t.hsn_sac)}|${t.rate ?? ''}`;
    const g = groups.get(key) ?? { hsn_sac: text(t.hsn_sac), rate: t.rate == null ? null : Number(t.rate), taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
    for (const k of ['taxable_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise']) g[k] += Number(t[k === 'taxable_paise' ? 'taxable_value_paise' : k]) || 0;
    groups.set(key, g);
  }
  const summaryRows = [...groups.values()].map(g => ({ ...g, tax_paise: g.igst_paise + g.cgst_paise + g.sgst_paise + g.cess_paise }));
  const hsn_summary = {
    interstate, rows: summaryRows,
    total: { taxable_paise: sum(summaryRows, 'taxable_paise'), igst_paise: tax.igst, cgst_paise: tax.cgst, sgst_paise: tax.sgst, cess_paise: tax.cess, tax_paise: taxTotal },
  };

  // The boxes at the right of the head, two to a row, as Tally's layout places them.
  const orders = Array.isArray(view?.orders) && view.orders.length ? view.orders : null;
  const ewb = view?.ewaybill ?? null;
  const lr = [text(d.lr_no), d.lr_date ? `dt. ${day(d.lr_date)}` : ''].filter(Boolean).join(' ');
  const b = (label, value) => ({ label, value: text(value) });
  const boxes = [
    [b(note ? 'Note No.' : 'Invoice No.', number), b('Dated', day(v.voucher_date))],
    ...(note ? [[b('Original Invoice No.', view?.against_doc?.number), b('Dated', day(view?.against_doc?.date))]] : []),
    [b('e-Way Bill No.', ewb ? `${ewb.ewb_no}${ewb.test ? ' (TEST)' : ''}` : ''), b('Mode/Terms of Payment', d.payment_terms)],
    [b("Buyer's Order No.", orders ? orders.map(o => o.order_no).join('\n') : d.buyer_order_no),
      b('Dated', orders ? orders.map(o => day(o.order_date)).join('\n') : day(d.buyer_order_date))],
    [b('Dispatch Doc No.', d.dispatch_doc_no), b('Other References', d.other_references)],
    [b('Dispatched through', d.dispatched_through), b('Destination', d.destination)],
    [b('LR/RR No. & date', lr), b('Motor Vehicle No.', d.vehicle_no)],
    [b('Terms of Delivery', d.delivery_terms)],
  ];

  // the buyer's GSTIN is the one its tax rows carried (the bill-to's own, else the ledger's: final review I7), so a B2B invoice never prints
  // without the GSTIN GSTR-1 and the IRN were given
  const billed = partyBlock(d.bill_to, states, view?.party ?? null);
  const buyer = { ...billed, gstin: text(gst.find(t => t.party_gstin)?.party_gstin) || billed.gstin };
  const bank = text(lh.bank_details_printed) || (lh.bank
    ? [[lh.bank.bank_name, lh.bank.branch].filter(Boolean).join(', '), [lh.bank.ifsc ? `IFSC ${lh.bank.ifsc}` : '', lh.bank.account_last4 ? `A/c ending ${lh.bank.account_last4}` : '']
      .filter(Boolean).join(' · ')].filter(Boolean).join('\n')
    : '') || null;
  const einv = view?.einvoice ?? null;
  return {
    title: TITLES[v.voucher_type] ?? 'TAX INVOICE', copy_label: copy, draft: posted ? null : GA_INVOICE_DRAFT,
    cancelled: posted && v.reversed_by_id != null ? `CANCELLED${v.reversed_by_number ? `: reversed by ${v.reversed_by_number}` : ''}` : null,
    number, date: day(v.voucher_date),
    irn: einv ? { irn: text(einv.irn), ack_no: text(einv.ack_no), ack_date: day(einv.ack_date), qr: einv.signed_qr ?? null, test: einv.test === true } : null,
    seller: { name: text(lh.name), lines: [text(lh.address), text(lh.city)].filter(Boolean), gstin: text(lh.gstin) || null,
      state: lh.state_code ? `${text(lh.state) || states[lh.state_code] || 'State'} (${lh.state_code})` : null },
    boxes, buyer, consignee: d.ship_to ? partyBlock(d.ship_to, states) : buyer,
    place_of_supply: pos ? `${states[pos] ?? 'State'} (${pos})` : null, reverse_charge: gst.some(t => t.reverse_charge),
    items, totals, hsn_summary, words: gaAmountWords(total), tax_words: gaAmountWords(taxTotal), pan: text(lh.pan) || null, bank,
    terms: text(lh.terms) || null, declaration: text(lh.declaration) || DECLARATION, signatory: [`for ${text(lh.name)}`, 'Authorised Signatory'],
  };
}
