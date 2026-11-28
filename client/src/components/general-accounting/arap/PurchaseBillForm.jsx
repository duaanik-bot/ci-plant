// PurchaseBillForm: a purchase bill: the vendor's bill number and date, input tax credit, reverse charge and TDS (design 2026-11-20 §8.2; master design §6 route /general-accounting/vouchers/new/purchase). The form is EntryForm with this kind;
// it opens in a modal, posts through the normal submit and approval, and calls onDone({ voucher, posted }) when it saved or
// onDone(null) when it was left. `voucherId` reopens a draft; `preset` starts it on a party ({ party_ledger_id, … }).
import EntryForm from './EntryForm.jsx';

export default function PurchaseBillForm({ book, can, onDone, voucherId = null, preset = null }) {
  return <EntryForm kind="purchase_bill" book={book} can={can} onDone={onDone} voucherId={voucherId} preset={preset} />;
}
