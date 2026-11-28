// SalesInvoiceForm: a sales invoice with GST (CGST and SGST, or IGST), TCS where a rule applies, and a round-off (design 2026-11-20 §8.2; master design §6 route /general-accounting/vouchers/new/sales). The form is EntryForm with this kind;
// it opens in a modal, posts through the normal submit and approval, and calls onDone({ voucher, posted }) when it saved or
// onDone(null) when it was left. `voucherId` reopens a draft; `preset` starts it on a party ({ party_ledger_id, … }).
import EntryForm from './EntryForm.jsx';

export default function SalesInvoiceForm({ book, can, onDone, voucherId = null, preset = null }) {
  return <EntryForm kind="sales_invoice" book={book} can={can} onDone={onDone} voucherId={voucherId} preset={preset} />;
}
