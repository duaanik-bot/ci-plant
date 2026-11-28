// TaxInvoicePrint: General Accounting's printed tax invoice, credit note or debit note (design docs/superpowers/specs/2026-11-21-ga-own-
// invoicing-design.md §8.14; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22), in Tally's standard GST layout on A4
// portrait. Props: { voucherId, onBack }.
//
// GET /general-accounting/arap/entries/:id; lib/general-accounting/invoice-print.js gaInvoicePrintModel makes each page from it: the frozen
// form's rows with the latest dispatch update on top, the IRN with its ack and QR, the e-way bill, the seller, consignee and buyer, the
// lines, the tax, the HSN/SAC summary, the amounts in words, the PAN, declaration and bank details, and the signatory. One copy or all three
// (Original for Recipient, Duplicate for Transporter, Triplicate for Supplier), one page each (`.print-page-break`). The QR is drawn from the
// IRP's signed QR string; its library is loaded only when a page has one (lib/general-accounting/invoice-qr.js). The browser prints the
// pages alone, and its "Save as PDF" makes the PDF; General Accounting sends nothing.
import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Printer } from 'lucide-react';
import { api } from '../../../api.js';
import { Button } from '../../ui.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_INVOICE_COPIES, gaInvoicePrintModel } from '../../../lib/general-accounting/invoice-print.js';

const CHOICES = [[0, 'Original'], [1, 'Duplicate'], [2, 'Triplicate'], ['all', 'All three']];
const money = paise => gaFormatINR(paise).replace('₹', '');   // the amounts of the page, without the rupee sign (a negative round off keeps its minus)
const cell = 'border border-black px-1.5 py-1 align-top';

// The IRN's QR, drawn once its library has loaded; nothing while it loads or when there is none.
function InvoiceQr({ text }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let live = true;
    if (!text) { setUrl(null); return undefined; }
    import('../../../lib/general-accounting/invoice-qr.js').then(m => m.gaQrImageUrl(text)).then(u => { if (live) setUrl(u); }).catch(() => { if (live) setUrl(null); });
    return () => { live = false; };
  }, [text]);
  if (!text) return null;
  return url ? <img src={url} alt="IRN QR code" className="h-28 w-28" /> : <div className="flex h-28 w-28 items-center justify-center border border-dashed border-gray-400 text-[9px] text-gray-500">QR</div>;
}

function Party({ title, block }) {
  return (
    <div className="px-1.5 py-1">
      <div className="text-[9.5px] text-gray-600">{title}</div>
      <div className="font-bold">{block.name}</div>
      {block.lines.map((l, i) => <div key={i}>{l}</div>)}
      {block.gstin && <div>GSTIN/UIN : {block.gstin}</div>}
      {block.state && <div>State Name : {block.state}</div>}
    </div>
  );
}

function InvoicePage({ m, last }) {
  const s = m.hsn_summary;
  return (
    <div className={`mx-auto w-full max-w-[210mm] bg-white p-6 text-[10.5px] leading-snug text-black print:p-0 ${last ? '' : 'print-page-break'}`}>
      <div className="relative mb-1 text-center">
        <div className="text-base font-extrabold tracking-wide">{m.title}</div>
        <div className="absolute right-0 top-0 text-[9.5px] italic">({m.copy_label})</div>
        {m.draft && <div className="mt-0.5 text-sm font-extrabold text-red-700">{m.draft}</div>}
        {m.cancelled && <div className="mt-0.5 text-sm font-extrabold text-red-700">{m.cancelled}</div>}
      </div>
      {m.irn && (
        <div className="mb-1 flex items-start justify-between gap-3">
          <div className="min-w-0 text-[9.5px]">
            <div className="break-all">IRN : {m.irn.irn}{m.irn.test ? ' (TEST: not a real IRN)' : ''}</div>
            <div>Ack No. : {m.irn.ack_no} &nbsp; Ack Date : {m.irn.ack_date}</div>
          </div>
          <InvoiceQr text={m.irn.qr} />
        </div>
      )}
      <table className="w-full border-collapse">
        <tbody>
          <tr>
            <td className={`${cell} w-1/2 p-0`} rowSpan={m.boxes.length}>
              <Party title="Seller" block={{ ...m.seller, gstin: m.seller.gstin }} />
              <div className="border-t border-black"><Party title="Consignee (Ship to)" block={m.consignee} /></div>
              <div className="border-t border-black"><Party title="Buyer (Bill to)" block={m.buyer} /></div>
              {m.place_of_supply && <div className="border-t border-black px-1.5 py-1">Place of Supply : {m.place_of_supply}{m.reverse_charge ? ' · Reverse charge: Yes' : ''}</div>}
            </td>
            {m.boxes[0].map(b => <Box key={b.label} b={b} span={m.boxes[0].length === 1 ? 2 : 1} />)}
          </tr>
          {m.boxes.slice(1).map((row, i) => (
            <tr key={i}>{row.map(b => <Box key={`${i}:${b.label}`} b={b} span={row.length === 1 ? 2 : 1} />)}</tr>
          ))}
        </tbody>
      </table>
      <table className="w-full border-collapse">
        <thead>
          <tr className="text-center font-semibold">
            <td className={`${cell} w-8`}>Sl No.</td><td className={cell}>Description of Goods</td><td className={`${cell} w-20`}>HSN/SAC</td>
            <td className={`${cell} w-24`}>Quantity</td><td className={`${cell} w-20`}>Rate</td><td className={`${cell} w-10`}>per</td><td className={`${cell} w-28`}>Amount</td>
          </tr>
        </thead>
        <tbody>
          {m.items.map(it => (
            <tr key={it.sl}>
              <td className={`${cell} text-center`}>{it.sl}</td>
              <td className={cell}><div className="font-semibold">{it.name}</div>{it.sub && <div className="pl-3 text-[9.5px] italic">{it.sub}</div>}</td>
              <td className={cell}>{it.hsn_sac}</td>
              <td className={`${cell} text-right`}>{it.qty ? <b>{it.qty} {it.unit}</b> : ''}</td>
              <td className={`${cell} text-right`}>{it.rate}</td>
              <td className={cell}>{it.qty ? it.unit : ''}</td>
              <td className={`${cell} text-right font-semibold`}>{money(it.amount_paise)}</td>
            </tr>
          ))}
          {[['IGST', m.totals.igst_paise], ['CGST', m.totals.cgst_paise], ['SGST', m.totals.sgst_paise], ['Cess', m.totals.cess_paise], ['TCS', m.totals.tcs_paise],
            ['Round off', m.totals.round_paise]].filter(([, p]) => p).map(([label, p]) => (
            <tr key={label}><td className={cell} /><td className={`${cell} text-right font-semibold italic`}>{label}</td><td className={cell} /><td className={cell} />
              <td className={cell} /><td className={cell} /><td className={`${cell} text-right`}>{money(p)}</td></tr>
          ))}
          <tr className="font-bold">
            <td className={cell} /><td className={`${cell} text-right`}>Total</td><td className={cell} /><td className={`${cell} text-right`}>{m.totals.qty}</td>
            <td className={cell} /><td className={cell} /><td className={`${cell} text-right`}>₹ {money(m.totals.total_paise)}</td>
          </tr>
        </tbody>
      </table>
      <div className="border border-t-0 border-black px-1.5 py-1">Amount Chargeable (in words): <b>{m.words}</b></div>
      <table className="w-full border-collapse text-[9.5px]">
        <thead>
          <tr className="text-center font-semibold">
            <td className={cell} rowSpan={2}>HSN/SAC</td><td className={cell} rowSpan={2}>Taxable Value</td>
            {s.interstate ? <td className={cell} colSpan={2}>Integrated Tax</td> : <><td className={cell} colSpan={2}>Central Tax</td><td className={cell} colSpan={2}>State/UT Tax</td></>}
            <td className={cell} rowSpan={2}>Total Tax Amount</td>
          </tr>
          <tr className="text-center font-semibold">
            {(s.interstate ? ['Rate', 'Amount'] : ['Rate', 'Amount', 'Rate', 'Amount']).map((h, i) => <td key={i} className={cell}>{h}</td>)}
          </tr>
        </thead>
        <tbody>
          {s.rows.map(r => (
            <tr key={`${r.hsn_sac}|${r.rate}`} className="text-right">
              <td className={`${cell} text-left`}>{r.hsn_sac}</td><td className={cell}>{money(r.taxable_paise)}</td>
              {s.interstate ? <><td className={cell}>{r.rate ?? 0}%</td><td className={cell}>{money(r.igst_paise)}</td></>
                : <><td className={cell}>{(r.rate ?? 0) / 2}%</td><td className={cell}>{money(r.cgst_paise)}</td><td className={cell}>{(r.rate ?? 0) / 2}%</td><td className={cell}>{money(r.sgst_paise)}</td></>}
              <td className={cell}>{money(r.tax_paise)}</td>
            </tr>
          ))}
          <tr className="text-right font-bold">
            <td className={`${cell} text-left`}>Total</td><td className={cell}>{money(s.total.taxable_paise)}</td>
            {s.interstate ? <><td className={cell} /><td className={cell}>{money(s.total.igst_paise)}</td></>
              : <><td className={cell} /><td className={cell}>{money(s.total.cgst_paise)}</td><td className={cell} /><td className={cell}>{money(s.total.sgst_paise)}</td></>}
            <td className={cell}>{money(s.total.tax_paise)}</td>
          </tr>
        </tbody>
      </table>
      <div className="border border-t-0 border-black px-1.5 py-1">Tax Amount (in words) : <b>{m.tax_words}</b></div>
      <div className="grid grid-cols-2 border border-t-0 border-black">
        <div className="px-1.5 py-1">
          {m.pan && <div>Company&apos;s PAN : <b>{m.pan}</b></div>}
          {m.terms && <div className="mt-1 whitespace-pre-wrap">{m.terms}</div>}
          <div className="mt-1 text-[9.5px] underline">Declaration</div>
          <div className="whitespace-pre-wrap text-[9.5px]">{m.declaration}</div>
        </div>
        <div className="border-l border-black px-1.5 py-1">
          {m.bank && <><div className="text-[9.5px]">Company&apos;s Bank Details</div><div className="whitespace-pre-wrap font-semibold">{m.bank}</div></>}
          <div className="mt-6 text-right font-bold">{m.signatory[0]}</div>
          <div className="mt-8 text-right">{m.signatory[1]}</div>
        </div>
      </div>
      <div className="mt-1 text-center text-[9.5px]">This is a computer-generated invoice.</div>
    </div>
  );
}

function Box({ b, span }) {
  return (
    <td className={cell} colSpan={span}>
      <div className="text-[9.5px] text-gray-600">{b.label}</div>
      <div className="whitespace-pre-line font-bold">{b.value}</div>
    </td>
  );
}

export default function TaxInvoicePrint({ voucherId, onBack }) {
  const [view, setView] = useState(null);
  const [failed, setFailed] = useState(false);
  const [choice, setChoice] = useState(0);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/arap/entries/${voucherId}`).then(v => { if (live) setView(v); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [voucherId]);
  useEffect(() => {
    if (!view) return undefined;
    const previous = document.title;
    document.title = [view.voucher.number ?? 'Draft', view.letterhead?.book_name].filter(Boolean).join(' ');
    return () => { document.title = previous; };
  }, [view]);
  const copies = choice === 'all' ? GA_INVOICE_COPIES : [GA_INVOICE_COPIES[choice]];
  const models = useMemo(() => (view ? copies.map(copy => gaInvoicePrintModel(view, { copy })) : []), [view, choice]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <div className="py-16 text-center text-sm text-red-600">Couldn&apos;t load this entry. <Button size="sm" variant="secondary" onClick={onBack}>Back</Button></div>;
  if (!view) return <div className="py-16 text-center text-sm text-slate-400">Loading…</div>;
  return (
    <div className="mx-auto max-w-4xl">
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-2">
        <Button variant="secondary" onClick={onBack}><ArrowLeft size={14} /> Back</Button>
        <div className="flex flex-wrap items-center gap-2">
          {CHOICES.map(([key, label]) => (
            <button key={key} type="button" onClick={() => setChoice(key)} aria-pressed={choice === key}
              className={`rounded-full px-3 py-1 text-xs font-semibold ${choice === key ? 'bg-[#0A84FF] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{label}</button>
          ))}
          <Button onClick={() => window.print()}><Printer size={14} /> Print {choice === 'all' ? 'three copies' : 'this copy'}</Button>
        </div>
      </div>
      <div className="rounded-2xl border border-slate-200 bg-white shadow-card print:border-0 print:shadow-none">
        {models.map((m, i) => <InvoicePage key={m.copy_label} m={m} last={i === models.length - 1} />)}
      </div>
    </div>
  );
}
