// General Accounting — ERP source: customer receipts (design 2026-11-20 §8.4; master §4 rows A "AR … receipts, allocation", B54).
//
// Every payment the ERP records from a customer (payments: CI-RCPT-…) becomes ONE receipt voucher in the book of its billing entity
// (the invoice's entity when it names one, else the customer's, else the default entity):
//
//   Dr  the bank or cash ledger            the amount   (by the payment's mode: the rule's ledger for that mode, else Bank, or Cash
//                                                       for a cash receipt)
//   Cr  the customer's ledger              the amount   (bill ref = the invoice it names, if any)
//
// Its allocation plan settles the invoice it names: Pick the GA bill raised by that invoice's own posted voucher (its source link),
// else an open bill of the customer's referenced by the invoice number; with neither, Auto (oldest first). Receivables trims a pick
// to what is still owed and keeps the rest on account (never a hard block). A receipt deleted at the ERP becomes an exception.

import {
  gaIntBalanced, gaIntBillFor, gaIntCr, gaIntDr, gaIntFingerprint, gaIntMappedLedger, gaIntPaise, gaIntPartyLedger, gaIntPlantDay,
  gaIntWindow,
} from './common.js';

const ENTITY = `COALESCE(i.billing_entity_id, c.billing_entity_id, (SELECT be.id FROM billing_entities be WHERE be.is_default = 1 ORDER BY be.id LIMIT 1))`;
export const GA_INT_PAY_MODES = Object.freeze(['neft', 'rtgs', 'upi', 'cheque', 'cash']);
const MODE_WORD = { neft: 'NEFT', rtgs: 'RTGS', upi: 'UPI', cheque: 'cheque', cash: 'cash' };

export const gaSourceCustomerReceipts = Object.freeze({
  type: 'sales.receipt',
  label: 'Customer receipts',
  module: 'Sales',
  voucher_type: 'receipt',
  identity: 'id',
  entity: true,
  needs_confirmation: false,
  valuation: null,
  about: 'Every receipt the ERP records from a customer becomes a receipt voucher: the bank (or cash) debited, the customer credited, '
    + 'and the invoice it names settled in the bill-wise ledger.',
  fields: Object.freeze([
    { key: 'create_parties', kind: 'bool', label: 'Make a ledger for a customer who has none', hint: 'Under Sundry Debtors, linked to the ERP customer' },
    { key: 'bank_ledger', kind: 'ledger', label: 'Bank (NEFT, RTGS, UPI, cheque)', required: true, bank_cash: true, hint: 'A ledger under Bank Accounts' },
    { key: 'cash_ledger', kind: 'ledger', label: 'Cash', required: 'when_used', bank_cash: true, hint: 'A ledger under Cash-in-Hand' },
    { key: 'mode_ledgers', kind: 'ledger_map', label: 'A different ledger for a mode', keys: GA_INT_PAY_MODES, bank_cash: true, hint: 'Optional' },
  ]),

  async load(ctx, window) {
    const day = gaIntPlantDay('p.received_at');
    const [where, params] = gaIntWindow(window, { col: 'p.id', day, at: 2 });
    const byIds = Array.isArray(window.ids);
    const rows = await ctx.read(
      `SELECT p.id, p.payment_number, p.customer_id, p.invoice_id, p.amount, p.mode, p.reference, ${day} AS day,
              c.name AS customer_name, i.invoice_number, ${ENTITY} AS entity_id
         FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN invoices i ON i.id = p.invoice_id
        WHERE ${where} AND ($1::int IS NULL OR ${ENTITY} = $1::int)
        ORDER BY day, p.id`, [byIds ? null : ctx.book.billing_entity_id, ...params]);
    return rows.map(r => gaCustomerReceiptDoc(r, ctx));
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Receipt ${d.payment_number}`;
    const party = await gaIntPartyLedger(ctx, { party_type: 'customer', party_id: d.customer_id, name: d.customer_name });
    const bank = d.mode === 'cash'
      ? gaIntMappedLedger(ctx, 'mode_ledgers', 'cash', 'cash_ledger', 'cash receipts')
      : gaIntMappedLedger(ctx, 'mode_ledgers', d.mode, 'bank_ledger', `${MODE_WORD[d.mode] ?? d.mode} receipts`);
    const lines = gaIntBalanced([
      gaIntDr(bank, d.amount_paise, { narration: `${MODE_WORD[d.mode] ?? d.mode}${d.reference ? ` ${d.reference}` : ''}` }),
      gaIntCr(party, d.amount_paise, d.invoice_number ? { bill_ref: d.invoice_number, narration: `Against ${d.invoice_number}` } : {}),
    ], what);
    const bill = d.invoice_id == null ? null
      : await gaIntBillFor(ctx, { ledger_id: party, source_type: 'sales.invoice', source_id: d.invoice_id, refs: [d.invoice_number] });
    return {
      voucher_type: 'receipt', voucher_date: d.day, reference: d.payment_number, party_ledger_id: party || null,
      narration: `Receipt ${d.payment_number} from ${d.customer_name} by ${MODE_WORD[d.mode] ?? d.mode}`
        + `${d.reference ? ` (ref ${d.reference})` : ''}${d.invoice_number ? ` against ${d.invoice_number}` : ''} — from the ERP`,
      lines, taxes: [],
      allocation_plan: bill ? { mode: 'pick', bills: [{ bill_id: bill, amount_paise: d.amount_paise }] } : { mode: 'auto' },
    };
  },
});

// One receipt as the engine reads it. PURE (but for ctx.book).
export function gaCustomerReceiptDoc(r, ctx) {
  const amount = gaIntPaise(r.amount);
  return {
    source_id: String(r.id), date: r.day, amount_paise: amount, party: r.customer_name, doc_ref: r.payment_number,
    doc_url: r.invoice_id != null ? `/invoices/${r.invoice_id}` : '/dispatch-invoice?tab=invoices',
    summary: `${MODE_WORD[r.mode] ?? r.mode}${r.invoice_number ? ` · against ${r.invoice_number}` : ' · on account'}`,
    gone: ctx?.book && r.entity_id !== ctx.book.billing_entity_id ? 'another_book' : null,
    skip: amount <= 0 ? 'Nothing to post: the receipt is for ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['sales.receipt', r.payment_number, r.day, r.customer_id, r.invoice_id ?? null, amount, r.mode, r.reference ?? '', r.entity_id]),
    data: {
      id: r.id, payment_number: r.payment_number, customer_id: r.customer_id, customer_name: r.customer_name, invoice_id: r.invoice_id,
      invoice_number: r.invoice_number, amount_paise: amount, mode: r.mode, reference: r.reference, day: r.day,
    },
  };
}
