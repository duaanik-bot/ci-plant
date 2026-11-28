// Letterhead: what every printed page of a General Accounting book wears on top (design §8.6, MASTER §4 B25): the book's name, its legal
// name, address, GSTIN and PAN, read from GET /general-accounting/reports/letterhead (the book's tax profile, else its billing entity), and
// the page's own title and period beside them. The other slices print with it too:
//
//   <Letterhead book={book} title="Statement of account" subtitle="1 Apr 2026 to 31 Mar 2027" />           on paper only (the default)
//   <Letterhead book={book} title="…" screen />                                                             on screen as well
//   <Letterhead details={letterhead} extra={['Punjab (03)']} title="Tax invoice" right={<…number, date…/>} screen />
//
//   details  a letterhead already read ({ name or legal_name, address, city, gstin, pan }), used instead of reading the book's: the
//            Receivables and payables prints carry their own (GET …/arap/letterhead, with the book's state and Udyam number)
//   extra    more lines under the name (a state, an MSME number), each as the address is printed
//   right    drawn under the title at the right: an invoice's number, its date and its place of supply, say
//
// A logo is not stored yet: the book's name stands as its wordmark. While the details load, or if they cannot, the book's name alone is
// printed, never a blank. Read once per book and kept for the page's life.
import { useEffect, useState } from 'react';
import { api } from '../../../api.js';

const held = new Map();   // book id -> the letterhead answer (or its promise)

export function useLetterhead(bookId) {
  const [info, setInfo] = useState(() => (held.get(bookId)?.then ? null : held.get(bookId) ?? null));
  useEffect(() => {
    if (bookId == null) return undefined;
    let live = true;
    const cached = held.get(bookId);
    if (cached && !cached.then) { setInfo(cached); return undefined; }
    const asked = cached ?? api.get(`/general-accounting/reports/letterhead?book=${bookId}`).then(answer => { held.set(bookId, answer); return answer; });
    if (!cached) held.set(bookId, asked);
    asked.then(answer => { if (live) setInfo(answer); }).catch(() => { held.delete(bookId); });
    return () => { live = false; };
  }, [bookId]);
  return info;
}

export default function Letterhead({ book, title, subtitle, screen = false, className = '', details = null, extra = null, right = null }) {
  const read = useLetterhead(details ? null : book?.id);
  const info = details ?? read;
  const name = info?.legal_name || info?.name || book?.name || '';
  const lines = (Array.isArray(extra) ? extra : []).filter(Boolean);
  const address = [info?.address, info?.city && !String(info?.address ?? '').includes(info.city) ? info.city : null].filter(Boolean).join(', ');
  const ids = [info?.gstin ? `GSTIN ${info.gstin}` : null, info?.pan ? `PAN ${info.pan}` : null].filter(Boolean).join(' · ');
  return (
    <header className={`${screen ? '' : 'hidden print:block'} mb-4 border-b-2 border-[#1D1D1F] pb-3 ${className}`}>
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <div className="text-xl font-extrabold tracking-[-0.02em] text-[#1D1D1F]">{name}</div>
          {info?.tagline && <div className="text-[11px] text-[#515154]">{info.tagline}</div>}
          {address && <div className="text-[11px] text-[#515154]">{address}</div>}
          {ids && <div className="text-[11px] font-medium text-[#515154]">{ids}</div>}
          {lines.map(line => <div key={line} className="text-[11px] text-[#515154]">{line}</div>)}
        </div>
        {(title || subtitle || right) && (
          <div className="shrink-0 text-right">
            {title && <div className="text-base font-bold text-[#1D1D1F]">{title}</div>}
            {subtitle && <div className="text-[11px] text-[#515154]">{subtitle}</div>}
            {right}
          </div>
        )}
      </div>
    </header>
  );
}
