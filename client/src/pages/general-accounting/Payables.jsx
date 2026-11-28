// Payables: what the business owes vendors, and what it paid (design 2026-11-20 §8.2). Route: /general-accounting/payables (and its
// tabs, ?tab= or /payables/<tab> when the shell routes payables/*). Props: { me, book, can, setBook, reloadMe }, as every page of
// the shell is given.
//
// Bills · Payments · Open items · Ageing · Statements · MSME · TDS certificates · Interest, over the vendors' bills: purchase bills
// with input tax credit, reverse charge and TDS (a lower-deduction certificate where one is in force), debit notes and payments (a
// payment above the approval limit waits for an Approver), the bills they raise and settle, aging, statements, MSME payables with
// the s.43B(h) risk ("Confirm with CA"), and interest. The frame is ArapWorkspace's.
import ArapWorkspace from '../../components/general-accounting/arap/ArapWorkspace.jsx';

export default function Payables({ book, can }) {
  return <ArapWorkspace book={book} can={can} side="payable" />;
}
