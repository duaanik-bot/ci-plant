// Receivables: what customers owe, and what they paid (design 2026-11-20 §8.2). Route: /general-accounting/receivables (and its
// tabs, ?tab= or /receivables/<tab> when the shell routes receivables/*). Props: { me, book, can, setBook, reloadMe }, as every page
// of the shell is given.
//
// Invoices · Receipts · Open items · Ageing · Statements · Interest · Payment performance, over the customers' bills: sales invoices,
// credit and debit notes and receipts (each made on its form and posted through the normal submit and approval), the bills they
// raise and settle, aging by due date with the buckets a person sets, the overdue list, statements, reminders and balance
// confirmations, interest on overdue bills, and the credit-limit warning on every sale. The frame is ArapWorkspace's.
import ArapWorkspace from '../../components/general-accounting/arap/ArapWorkspace.jsx';

export default function Receivables({ book, can }) {
  return <ArapWorkspace book={book} can={can} side="receivable" />;
}
