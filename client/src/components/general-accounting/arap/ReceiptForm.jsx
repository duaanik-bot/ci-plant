// ReceiptForm: a receipt from a customer, settled Agst Ref (oldest first or picked), as an Advance or On Account, with the TDS it deducted (design 2026-11-20 §8.2; master design §6 route /general-accounting/vouchers/new/receipt). The form is EntryForm with this kind;
// it opens in a modal, posts through the normal submit and approval, and calls onDone({ voucher, posted }) when it saved or
// onDone(null) when it was left. `voucherId` reopens a draft; `preset` starts it on a party ({ party_ledger_id, … }).
import EntryForm from './EntryForm.jsx';

export default function ReceiptForm({ book, can, onDone, voucherId = null, preset = null }) {
  return <EntryForm kind="receipt" book={book} can={can} onDone={onDone} voucherId={voucherId} preset={preset} />;
}
