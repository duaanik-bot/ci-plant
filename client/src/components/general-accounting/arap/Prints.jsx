// What Receivables and payables put on paper (master design rows B45, B62, C2, C6): an invoice or note made in General Accounting (its
// own file now, TaxInvoicePrint.jsx, in Tally's GST layout); a party's statement of account; a payment reminder and a balance confirmation letter. Each is a sheet under
// a no-print toolbar (Back, Print, and for a letter the WhatsApp and e-mail links), as VoucherPrint is: the browser prints the
// sheet alone, and its "Save as PDF" makes the PDF. The links open the person's own WhatsApp or mail with the text filled in;
// General Accounting sends nothing.
//
// Each sheet wears the module's shared letterhead (reports/Letterhead.jsx) with this slice's own details of the book (GET …/arap/letterhead:
// its name, address, GSTIN, PAN, state and Udyam number), the sheet's title, and its own particulars at the right.
import { useEffect, useState } from 'react';
import { ArrowLeft, Mail, MessageCircle, Printer } from 'lucide-react';
import { api } from '../../../api.js';
import { Button } from '../../ui.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaArapConfirmationText, gaArapMailto, gaArapReminderText, gaArapWaLink } from '../../../lib/general-accounting/arap.js';

// What this slice's letterhead adds under the book's name: its state (with the code) and its MSME (Udyam) number.
const extraLines = l => [
  l?.state ? `${l.state}${l.state_code ? ` (${l.state_code})` : ''}` : null,
  l?.udyam_number ? `MSME (Udyam) ${l.udyam_number}${l.msme_category ? ` · ${l.msme_category}` : ''}` : null,
];

function Toolbar({ onBack, children }) {
  return (
    <div className="no-print mb-4 flex flex-wrap justify-between gap-2">
      <Button variant="secondary" onClick={onBack}><ArrowLeft size={14} /> Back</Button>
      <div className="flex flex-wrap gap-2">{children}<Button onClick={() => window.print()}><Printer size={14} /> Print</Button></div>
    </div>
  );
}

const Sheet = ({ children }) => (
  <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-card print:border-0 print:p-0 print:shadow-none">{children}</div>
);

// ── An invoice or a note ──────────────────────────────────────────────────────────────────
// The printed tax invoice in Tally's standard GST layout, three copies (own invoicing, plan 2026-11-23 Task 22): TaxInvoicePrint.jsx.
export { default as InvoicePrint } from './TaxInvoicePrint.jsx';

// ── A statement of account ────────────────────────────────────────────────────────────────

export function StatementPrint({ book, statement, onBack }) {
  const [letterhead, setLetterhead] = useState(null);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/arap/letterhead?book=${book.id}`).then(a => { if (live) setLetterhead(a.letterhead); }).catch(() => {});
    return () => { live = false; };
  }, [book.id]);
  const s = statement;
  return (
    <div className="mx-auto max-w-4xl">
      <Toolbar onBack={onBack} />
      <Sheet>
        <Letterhead screen details={letterhead ?? { name: book.name }} extra={extraLines(letterhead)} title="Statement of account" right={
          <div className="mt-1 text-xs text-gray-600">{s.from ? `${gaDateText(s.from)} to ` : 'To '}{gaDateText(s.to)}</div>} />
        <div className="mt-3 text-sm"><b>{s.ledger.name}</b>{s.ledger.gstin ? <span className="text-xs text-gray-500"> · GSTIN {s.ledger.gstin}</span> : null}</div>
        <table className="mt-3 w-full text-xs">
          <thead className="table-header-group">
            <tr className="bg-ink-900 text-left text-[10.5px] font-bold uppercase tracking-wide text-white">
              <th className="px-2 py-1.5">Date</th><th className="px-2 py-1.5">Number</th><th className="px-2 py-1.5">Particulars</th>
              <th className="px-2 py-1.5 text-right">Debit</th><th className="px-2 py-1.5 text-right">Credit</th><th className="px-2 py-1.5 text-right">Balance</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-gray-100"><td className="px-2 py-1.5" colSpan={5}>Opening balance</td><td className="px-2 py-1.5 text-right tabular-nums">{gaFormatINR(s.opening_paise, { drcr: true })}</td></tr>
            {s.entries.map((e, i) => (
              <tr key={i} className="border-b border-gray-100 align-top">
                <td className="px-2 py-1.5 whitespace-nowrap">{gaDateText(e.voucher_date)}</td>
                <td className="px-2 py-1.5 whitespace-nowrap">{e.number}</td>
                <td className="px-2 py-1.5">{gaTypeLabel(e.voucher_type)}{e.bill_ref ? ` · ${e.bill_ref}` : ''}{e.against.length ? ` · against ${e.against.map(a => a.bill_ref).join(', ')}` : ''}{e.narration ? <div className="text-[10.5px] text-gray-500">{e.narration}</div> : null}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{e.debit_paise ? gaFormatINR(e.debit_paise) : ''}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{e.credit_paise ? gaFormatINR(e.credit_paise) : ''}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{gaFormatINR(e.balance_paise, { drcr: true })}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-ink-900 font-extrabold"><td className="px-2 py-1.5" colSpan={5}>Closing balance</td><td className="px-2 py-1.5 text-right tabular-nums">{gaFormatINR(s.closing_paise, { drcr: true })}</td></tr>
          </tbody>
        </table>
        {s.open_bills.length > 0 && (
          <div className="mt-4 print:break-inside-avoid">
            <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-gray-400">Open bills as on {gaDateText(s.to)}</div>
            <table className="w-full text-xs">
              <tbody>
                {s.open_bills.map(b => (
                  <tr key={b.id} className="border-b border-gray-100">
                    <td className="px-2 py-1">{b.bill_ref}</td><td className="px-2 py-1">{gaDateText(b.bill_date)}</td><td className="px-2 py-1">due {gaDateText(b.due_date)}</td>
                    <td className="px-2 py-1 text-right">{b.days_overdue ? `${b.days_overdue} days overdue` : ''}</td><td className="px-2 py-1 text-right tabular-nums">{gaFormatINR(b.outstanding_paise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {s.on_account_paise > 0 && <p className="mt-1 text-xs text-gray-600">Money on account (advances and unallocated): {gaFormatINR(s.on_account_paise)}</p>}
          </div>
        )}
      </Sheet>
    </div>
  );
}

// ── A reminder, or a balance confirmation ─────────────────────────────────────────────────

export function LetterPrint({ book, partyId, kind, asOn, onBack }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/arap/letter?${new URLSearchParams({ book: String(book.id), party: String(partyId), kind, as_on: asOn })}`)
      .then(a => { if (live) setData(a); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [book.id, partyId, kind, asOn]);
  if (failed) return <div className="py-16 text-center text-sm text-red-600">Couldn't load the letter. <Button size="sm" variant="secondary" onClick={onBack}>Back</Button></div>;
  if (!data) return <div className="py-16 text-center text-sm text-slate-400">Loading…</div>;
  const from = data.letterhead?.name ?? book.name;
  const text = kind === 'reminder'
    ? gaArapReminderText({ party: data.party.name, from, asOn: data.as_on, bills: data.overdue_bills, total_paise: data.overdue_paise, side: data.party.side })
    : gaArapConfirmationText({ party: data.party.name, from, asOn: data.as_on, balance_paise: data.balance_paise });
  const paragraphs = text.body.split('\n\n');
  return (
    <div className="mx-auto max-w-3xl">
      <Toolbar onBack={onBack}>
        <a href={gaArapWaLink(data.party.phone, `${text.subject}\n\n${text.body}`)} target="_blank" rel="noreferrer noopener">
          <Button variant="secondary"><MessageCircle size={14} /> WhatsApp{data.party.phone ? '' : ' (pick the chat)'}</Button>
        </a>
        <a href={gaArapMailto(data.party.email, text.subject, text.body)}><Button variant="secondary"><Mail size={14} /> E-mail</Button></a>
      </Toolbar>
      <p className="no-print mb-3 text-xs text-slate-500">The links open your own WhatsApp or mail with the letter typed in. Nothing is sent until you send it there.</p>
      <Sheet>
        <Letterhead screen details={data.letterhead ?? { name: book.name }} extra={extraLines(data.letterhead)} title={kind === 'reminder' ? 'Payment reminder' : 'Balance confirmation'} right={<div className="mt-1 text-xs text-gray-600">{gaDateText(data.as_on)}</div>} />
        <div className="mt-4 space-y-3 text-sm leading-relaxed text-gray-800">
          <p className="font-semibold">{text.subject}</p>
          {paragraphs.map((para, i) => <p key={i} className="whitespace-pre-wrap">{para}</p>)}
        </div>
        {kind === 'confirmation' && (
          <div className="mt-10 grid grid-cols-2 gap-8 text-center text-xs text-gray-500 print:break-inside-avoid">
            <div className="border-t border-gray-300 pt-2">For {from}</div>
            <div className="border-t border-gray-300 pt-2">Confirmed — for {data.party.name}<br />(signature, seal and date)</div>
          </div>
        )}
      </Sheet>
    </div>
  );
}
