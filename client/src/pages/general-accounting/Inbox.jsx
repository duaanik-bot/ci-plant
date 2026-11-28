// Inbox: the document inbox of General Accounting (design 2026-11-20 §8.8; master design rows A "Assisted entry", B56, C11; route
// /general-accounting/inbox). Props: { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
//   /general-accounting/inbox                 the documents to enter (components/general-accounting/intake/InboxList.jsx)
//   /general-accounting/inbox?document=<id>   one document reviewed into a draft (intake/DocumentReview.jsx); the shell's search opens
//                                             documents here
//
// Bills, invoices and receipts are uploaded, read on this computer (pdf.js text, Tesseract OCR: "AI extraction — Not connected"), each
// field with how sure the reading is and where it came from, checked for duplicates, and made into a DRAFT purchase bill, expense bill or
// receipt by the receivables and payables slice's builder. The inbox never posts. Bank statements go to Banking.
import { useSearchParams } from 'react-router-dom';
import DocumentReview from '../../components/general-accounting/intake/DocumentReview.jsx';
import InboxList from '../../components/general-accounting/intake/InboxList.jsx';
import { gaQueryWith } from '../../lib/general-accounting/page.js';

export default function Inbox({ book, can }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('document');
  const id = raw && /^[0-9]{1,10}$/.test(raw) ? Number(raw) : null;
  const open = docId => setParams(gaQueryWith(params, { document: docId == null ? null : String(docId) }));
  if (!can('view')) return <p className="py-20 text-center text-sm text-slate-500">This login can't read these books.</p>;
  return id != null
    ? <DocumentReview key={id} book={book} can={can} id={id} onBack={() => open(null)} onOpen={open} />
    : <InboxList book={book} can={can} onOpen={open} />;
}
