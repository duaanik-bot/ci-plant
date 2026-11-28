// PageStub: what a General Accounting page that is not built yet draws (design 2026-11-20 §8.0 item 9): its title over the book it
// is for, and in one panel what the page will hold and which slice of the design builds it. It shows no figures and no rows,
// because there are none yet: nothing on it can be mistaken for the books. The slice replaces its page's file when it builds it.
//
//   <PageStub book={book} title="Receivables" subtitle="what customers owe" slice="Receivables and payables" section="S2, design §8.2"
//             holds={['…', '…']} />
import { PageHeader } from '../ui.jsx';

export default function PageStub({ book, title, subtitle, slice, section, holds }) {
  return (
    <div>
      <PageHeader title={title} subtitle={`${book.name} · ${subtitle}`} />
      <div className="ci-form-panel max-w-3xl">
        <div className="ci-form-panel-title"><span>Coming in General Accounting</span></div>
        <p className="text-sm text-slate-600">This page will hold:</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[#1D1D1F]">
          {holds.map(line => <li key={line}>{line}</li>)}
        </ul>
        <p className="mt-3 text-xs text-slate-500">
          Built by the {slice} part of General Accounting ({section}). Nothing is shown here until then.
        </p>
      </div>
    </div>
  );
}
