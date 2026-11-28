// General Accounting — ERP source: vendor payments (design 2026-11-20 §8.4; master §4 rows A "AP: … partial payments", B54).
//
// Every payment the ERP records to a vendor (vendor_payments: CI-PAY-…) becomes ONE payment voucher, in the book whose rule posts
// vendor payments (a payment names no billing entity; one book only):
//
//   Dr  the vendor's ledger            the amount   (bill ref = the purchase bill it names, if any)
//   Cr  the bank or cash ledger        the amount   (by the payment's mode)
//
// Its allocation plan settles the bill it names: Pick the GA bill raised by that purchase bill's posted voucher (its source link),
// else an open bill of the vendor's referenced by the vendor's bill number or ours; with neither, Auto. The book's payment approval
// rule applies to it like any payment (above the limit, an Approver), unless a 'post' rule posts it within its auto limit.

import {
  gaIntBalanced, gaIntBillFor, gaIntCr, gaIntDr, gaIntFingerprint, gaIntMappedLedger, gaIntPaise, gaIntPartyLedger, gaIntWindow,
} from './common.js';
import { GA_INT_PAY_MODES } from './customer-receipts.js';

const MODE_WORD = { neft: 'NEFT', rtgs: 'RTGS', upi: 'UPI', cheque: 'cheque', cash: 'cash' };

export const gaSourceVendorPayments = Object.freeze({
  type: 'purchase.payment',
  label: 'Vendor payments',
  module: 'Procurement',
  voucher_type: 'payment',
  identity: 'id',
  entity: false,
  needs_confirmation: false,
  valuation: null,
  about: 'Every payment the ERP records to a vendor becomes a payment voucher: the vendor debited, the bank (or cash) credited, and the '
    + 'bill it names settled in the bill-wise ledger.',
  fields: Object.freeze([
    { key: 'create_parties', kind: 'bool', label: 'Make a ledger for a vendor who has none', hint: 'Under Sundry Creditors, linked to the ERP vendor' },
    { key: 'bank_ledger', kind: 'ledger', label: 'Bank (NEFT, RTGS, UPI, cheque)', required: true, bank_cash: true, hint: 'A ledger under Bank Accounts' },
    { key: 'cash_ledger', kind: 'ledger', label: 'Cash', required: 'when_used', bank_cash: true, hint: 'A ledger under Cash-in-Hand' },
    { key: 'mode_ledgers', kind: 'ledger_map', label: 'A different ledger for a mode', keys: GA_INT_PAY_MODES, bank_cash: true, hint: 'Optional' },
  ]),

  async load(ctx, window) {
    const [where, params] = gaIntWindow(window, { col: 'p.id', day: 'p.paid_on' });
    const rows = await ctx.read(
      `SELECT p.id, p.payment_number, p.vendor_id, p.purchase_bill_id, p.amount, p.mode, p.reference, p.paid_on,
              v.name AS vendor_name, b.bill_number, b.vendor_bill_no
         FROM vendor_payments p JOIN vendors v ON v.id = p.vendor_id LEFT JOIN purchase_bills b ON b.id = p.purchase_bill_id
        WHERE ${where} ORDER BY p.paid_on, p.id`, params);
    return rows.map(gaVendorPaymentDoc);
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Payment ${d.payment_number}`;
    const party = await gaIntPartyLedger(ctx, { party_type: 'vendor', party_id: d.vendor_id, name: d.vendor_name });
    const bank = d.mode === 'cash'
      ? gaIntMappedLedger(ctx, 'mode_ledgers', 'cash', 'cash_ledger', 'cash payments')
      : gaIntMappedLedger(ctx, 'mode_ledgers', d.mode, 'bank_ledger', `${MODE_WORD[d.mode] ?? d.mode} payments`);
    const billRef = d.vendor_bill_no || d.bill_number || null;
    const lines = gaIntBalanced([
      gaIntCr(bank, d.amount_paise, { narration: `${MODE_WORD[d.mode] ?? d.mode}${d.reference ? ` ${d.reference}` : ''}` }),
      gaIntDr(party, d.amount_paise, billRef ? { bill_ref: billRef, narration: `Against ${billRef}` } : {}),
    ], what);
    const bill = d.purchase_bill_id == null ? null
      : await gaIntBillFor(ctx, { ledger_id: party, source_type: 'purchase.bill', source_id: d.purchase_bill_id, refs: [d.vendor_bill_no, d.bill_number] });
    return {
      voucher_type: 'payment', voucher_date: d.paid_on, reference: d.payment_number, party_ledger_id: party || null,
      narration: `Payment ${d.payment_number} to ${d.vendor_name} by ${MODE_WORD[d.mode] ?? d.mode}${d.reference ? ` (ref ${d.reference})` : ''}`
        + `${billRef ? ` against ${billRef}` : ''} — from the ERP`,
      lines, taxes: [],
      allocation_plan: bill ? { mode: 'pick', bills: [{ bill_id: bill, amount_paise: d.amount_paise }] } : { mode: 'auto' },
    };
  },
});

// One vendor payment as the engine reads it. PURE.
export function gaVendorPaymentDoc(r) {
  const amount = gaIntPaise(r.amount);
  return {
    source_id: String(r.id), date: r.paid_on, amount_paise: amount, party: r.vendor_name, doc_ref: r.payment_number, doc_url: '/accounts',
    summary: `${MODE_WORD[r.mode] ?? r.mode}${r.bill_number ? ` · against ${r.vendor_bill_no || r.bill_number}` : ' · on account'}`,
    gone: null, skip: amount <= 0 ? 'Nothing to post: the payment is for ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['purchase.payment', r.payment_number, r.paid_on, r.vendor_id, r.purchase_bill_id ?? null, amount, r.mode, r.reference ?? '']),
    data: {
      id: r.id, payment_number: r.payment_number, vendor_id: r.vendor_id, vendor_name: r.vendor_name, purchase_bill_id: r.purchase_bill_id,
      bill_number: r.bill_number, vendor_bill_no: r.vendor_bill_no, amount_paise: amount, mode: r.mode, reference: r.reference, paid_on: r.paid_on,
    },
  };
}
