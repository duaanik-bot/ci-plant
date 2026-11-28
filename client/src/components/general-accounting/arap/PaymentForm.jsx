// PaymentForm: a payment to a vendor, settled Agst Ref (oldest first or picked), as an Advance or On Account, with TDS where due; above the approval limit it waits for an Approver (design 2026-11-20 §8.2; master design §6 route /general-accounting/vouchers/new/payment). The form is EntryForm with this kind;
// it opens in a modal, posts through the normal submit and approval, and calls onDone({ voucher, posted }) when it saved or
// onDone(null) when it was left. `voucherId` reopens a draft; `preset` starts it on a party ({ party_ledger_id, … }).
import EntryForm from './EntryForm.jsx';

export default function PaymentForm({ book, can, onDone, voucherId = null, preset = null }) {
  return <EntryForm kind="payment" book={book} can={can} onDone={onDone} voucherId={voucherId} preset={preset} />;
}
