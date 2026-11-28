// DebitNoteForm: a debit note (design 2026-11-20 §8.2; master design §6 route /general-accounting/vouchers/new/debit_note). Tally's Debit
// Note is the one to a vendor (a purchase return or a rate difference, against its bill), and that is what this opens on; `side`
// 'receivable' makes it a debit note to a customer instead (raising what the customer owes, against an invoice or on its own).
// The form is EntryForm; onDone({ voucher, posted }) when it saved, onDone(null) when it was left.
import EntryForm from './EntryForm.jsx';

export default function DebitNoteForm({ book, can, onDone, voucherId = null, preset = null, side = 'payable' }) {
  return <EntryForm kind={side === 'receivable' ? 'debit_note' : 'vendor_debit_note'} book={book} can={can} onDone={onDone} voucherId={voucherId} preset={preset} />;
}
