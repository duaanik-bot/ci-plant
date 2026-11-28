// The Banking page's print views (design 2026-11-20 §8.5; master design §4 rows B14, B44, B60, C5): the page with ?print= draws one sheet and
// a toolbar (Back, Print) that does not print. Each sheet but the cheque wears the book's letterhead (S6's shared Letterhead).
//
//   ?print=brs&as_on=&statement_balance_paise=   the BRS as it stands now          ?print=brs&recon=<id>   a completed one, as it stood
//   ?print=cheque&cheque=<id>                    a cheque on its account's layout (each print counted: POST …/cheques/:id/printed)
//   ?print=cheque-test                           the account's layout with sample words, on plain paper, to hold over a blank leaf
//   ?print=slip&slip=<id>                        a paying-in slip
//   ?print=advice&voucher=<id>                   a payment advice, with its message as a WhatsApp and an e-mail link the person sends
import { useEffect } from 'react';
import { ArrowLeft, Mail, MessageCircle, Printer } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, useToast } from '../../ui.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaAmountWords, gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaAccountLabel, gaAdviceText, gaChequePrintFields, gaMailtoLink, gaWhatsAppLink } from '../../../lib/general-accounting/banking.js';
import { BrsLines } from './ReconciliationTab.jsx';
import { ReadNotice, Skeleton, useBankRead } from './parts.jsx';

function PrintFrame({ title, onBack, onPrint, children, extra = null }) {
  useEffect(() => {
    const previous = document.title;
    document.title = title;
    return () => { document.title = previous; };
  }, [title]);
  return (
    <div>
      <div className="no-print mb-4 flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={onBack}><ArrowLeft size={14} /> Back</Button>
        <Button onClick={onPrint ?? (() => window.print())}><Printer size={14} /> Print</Button>
        {extra}
      </div>
      <div className="print-fit mx-auto max-w-4xl rounded-2xl bg-white p-6 shadow-sm print:rounded-none print:p-0 print:shadow-none">{children}</div>
    </div>
  );
}

export function BankPrint({ kind, params, book, accounts, account, onBack }) {
  if (kind === 'brs') return <BrsPrint book={book} accounts={accounts} account={account} params={params} onBack={onBack} />;
  if (kind === 'cheque' || kind === 'cheque-test') return <ChequePrint test={kind === 'cheque-test'} accounts={accounts} account={account} params={params} onBack={onBack} />;
  if (kind === 'slip') return <SlipPrint book={book} params={params} onBack={onBack} />;
  if (kind === 'advice') return <AdvicePrint book={book} params={params} onBack={onBack} />;
  return <div className="py-10 text-center text-sm text-[#6E6E73]">Nothing to print here. <button type="button" className="font-semibold text-[#007AFF]" onClick={onBack}>Back</button></div>;
}

function BrsPrint({ book, accounts, account, params, onBack }) {
  const recon = params.get('recon');
  const typed = params.get('statement_balance_paise');
  const live = useBankRead(recon ? null : `/general-accounting/banking/reconciliation?${new URLSearchParams({ account: String(account ?? ''), as_on: params.get('as_on') ?? '',
    ...(typed ? { statement_balance_paise: typed } : {}) })}`);
  const done = useBankRead(recon ? `/general-accounting/banking/reconciliations/${recon}` : null);
  const data = recon ? (done.data ? { as_on: done.data.recon.as_on, ...done.data.snapshot, completed: done.data.recon } : null) : live.data;
  const a = accounts?.find(x => x.id === (done.data?.recon.bank_account_id ?? account));
  const failed = recon ? done.failed : live.failed;
  if (!data) return failed ? <ReadNotice failed shown={false} what="the reconciliation" onRetry={recon ? done.reload : live.reload} /> : <Skeleton rows={6} />;
  const f = data.figures;
  const row = (r, cells) => <tr key={r} className="border-b border-slate-200">{cells.map((c, i) => <td key={i} className={`py-1 pr-2 ${i >= cells.length - 2 ? 'text-right tabular-nums' : ''}`}>{c}</td>)}</tr>;
  return (
    <PrintFrame title={`BRS ${a ? gaAccountLabel(a) : ''} ${data.as_on}`} onBack={onBack}>
      <Letterhead book={book} screen title="Bank reconciliation statement" subtitle={`${a ? gaAccountLabel(a) : ''} · as on ${gaDateText(data.as_on)}`} />
      {data.completed && <p className="mb-2 text-xs text-[#515154]">Completed by {data.completed.completed_by} on {String(data.completed.completed_at).slice(0, 10)}{data.completed.notes ? ` · ${data.completed.notes}` : ''}</p>}
      <BrsLines f={f} />
      <h4 className="mb-1 mt-4 text-sm font-bold">In the books, not yet passed by the bank</h4>
      <table className="w-full text-xs"><tbody>{(data.uncleared ?? []).map(e => row(`${e.voucher_id}:${e.line_no}`, [gaDateText(e.voucher_date), e.number, e.party_name ?? e.against ?? '', e.cheque_no ?? '',
        e.debit_paise ? gaFormatINR(e.debit_paise) : '', e.credit_paise ? gaFormatINR(e.credit_paise) : '']))}</tbody></table>
      {!(data.uncleared ?? []).length && <p className="text-xs text-[#6E6E73]">None.</p>}
      <h4 className="mb-1 mt-4 text-sm font-bold">On the statement, not yet in the books</h4>
      <table className="w-full text-xs"><tbody>{(data.bank_only ?? []).map(l => row(l.id, [gaDateText(l.txn_date), l.description ?? '', l.reference ?? '', '',
        l.deposit_paise ? gaFormatINR(l.deposit_paise) : '', l.withdrawal_paise ? gaFormatINR(l.withdrawal_paise) : '']))}</tbody></table>
      {!(data.bank_only ?? []).length && <p className="text-xs text-[#6E6E73]">None.</p>}
      {(data.ignored ?? []).length > 0 && (
        <>
          <h4 className="mb-1 mt-4 text-sm font-bold">Set aside (listed, not counted)</h4>
          <table className="w-full text-xs"><tbody>{data.ignored.map(l => row(l.id, [gaDateText(l.txn_date), l.description ?? '', l.ignore_reason ?? '', '',
            l.deposit_paise ? gaFormatINR(l.deposit_paise) : '', l.withdrawal_paise ? gaFormatINR(l.withdrawal_paise) : '']))}</tbody></table>
        </>
      )}
      <div className="mt-10 grid grid-cols-2 gap-10 text-xs text-[#515154]"><div className="border-t border-slate-400 pt-1">Prepared by</div><div className="border-t border-slate-400 pt-1">Checked by</div></div>
    </PrintFrame>
  );
}

// A cheque, placed in millimetres on its leaf. On screen the leaf is outlined; on paper nothing prints but the words. The page is the
// leaf's own size while it prints.
export function ChequeSheet({ fields, layout, screen = false }) {
  return (
    <div className={`relative overflow-hidden bg-white ${screen ? 'rounded-md border border-dashed border-slate-300' : ''}`}
      style={{ width: `${layout.width_mm}mm`, height: `${layout.height_mm}mm`, fontSize: `${layout.font_pt}pt`, fontFamily: 'Inter, Arial, sans-serif' }}>
      {fields.map(f => (f.key === 'date' ? (
        <div key={f.key} className="absolute flex" style={{ left: `${f.x}mm`, top: `${f.y}mm` }}>
          {f.text.split('').map((d, i) => <span key={i} className="inline-block text-center font-semibold tracking-normal" style={{ width: `${f.box_mm}mm` }}>{d}</span>)}
        </div>
      ) : f.key === 'ac_payee' ? (
        <div key={f.key} className="absolute -rotate-[18deg] border-y border-[#1D1D1F] px-1 text-[0.8em] font-bold uppercase" style={{ left: `${f.x}mm`, top: `${f.y}mm` }}>{f.text}</div>
      ) : (
        <div key={f.key} className="absolute whitespace-nowrap font-semibold" style={{ left: `${f.x}mm`, top: `${f.y}mm` }}>{f.text}</div>
      )))}
    </div>
  );
}

function ChequePrint({ test, accounts, account, params, onBack }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const id = params.get('cheque');
  const { data, failed, reload } = useBankRead(!test && id ? `/general-accounting/banking/cheques/${id}` : null);
  const cheque = data?.cheque;
  const a = accounts?.find(x => x.id === (cheque?.bank_account_id ?? account));
  if (!test && !cheque) return failed ? <ReadNotice failed shown={false} what="the cheque" onRetry={reload} /> : <Skeleton />;
  if (!a) return <Skeleton />;
  const sample = { amount_paise: 12345650, dated_on: new Date().toISOString().slice(0, 10), party_name: 'TEST PRINT — NOT A CHEQUE' };
  const { fields, layout, fits } = gaChequePrintFields(test ? sample : { amount_paise: cheque.amount_paise, dated_on: cheque.dated_on, party_name: cheque.party_name }, a.cheque_layout);
  const print = async () => {
    if (!test) {
      try { await api.post(`/general-accounting/banking/cheques/${cheque.id}/printed`, {}); } catch (e) { noAnswer(e); return; }
    }
    window.print();
    if (!test) { toast.success(`Cheque ${cheque.cheque_no} printed`); reload(); }
  };
  return (
    <div>
      <style>{`@media print { @page { size: ${layout.width_mm}mm ${layout.height_mm}mm; margin: 0; } }`}</style>
      <div className="no-print mb-4 flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={onBack}><ArrowLeft size={14} /> Back</Button>
        <Button onClick={print}><Printer size={14} /> {test ? 'Print the test' : `Print cheque ${cheque.cheque_no}`}</Button>
        {!test && cheque.printed_count > 0 && <span className="text-xs font-medium text-amber-700">Printed {cheque.printed_count} time{cheque.printed_count === 1 ? '' : 's'} already, last by {cheque.last_printed_by}.</span>}
        {!fits && <span className="text-xs font-medium text-red-600">The amount in words does not fit on two lines: adjust the layout.</span>}
        <span className="text-xs text-[#6E6E73]">{gaAmountWords(test ? sample.amount_paise : cheque.amount_paise)}</span>
      </div>
      <ChequeSheet fields={fields} layout={layout} screen={false} />
    </div>
  );
}

function SlipPrint({ book, params, onBack }) {
  const { data, failed, reload } = useBankRead(params.get('slip') ? `/general-accounting/banking/deposit-slips/${params.get('slip')}` : null);
  if (!data) return failed ? <ReadNotice failed shown={false} what="the slip" onRetry={reload} /> : <Skeleton />;
  const s = data.slip;
  const notes = s.cash_notes ?? {};
  return (
    <PrintFrame title={`Paying-in slip ${s.slip_ref ?? s.id}`} onBack={onBack}>
      <Letterhead book={book} screen title="Paying-in slip" subtitle={`${gaAccountLabel({ name: s.account_name, account_last4: s.account_last4 })} · ${gaDateText(s.slip_on)}`} />
      <p className="mb-3 text-sm">{[s.bank_name, s.branch].filter(Boolean).join(', ')}{s.slip_ref ? ` · slip ${s.slip_ref}` : ''}</p>
      <table className="w-full text-sm">
        <thead><tr className="border-b-2 border-[#1D1D1F] text-left text-xs"><th className="py-1">Cheque no.</th><th>Dated</th><th>Drawn on</th><th>From</th><th className="text-right">Amount</th></tr></thead>
        <tbody>{data.cheques.map(c => (
          <tr key={c.id} className="border-b border-slate-200"><td className="py-1 font-mono">{c.cheque_no}</td><td>{gaDateText(c.dated_on)}</td><td>{c.drawn_on ?? ''}</td><td>{c.party_name ?? ''}</td>
            <td className="text-right tabular-nums">{gaFormatINR(c.amount_paise)}</td></tr>))}</tbody>
      </table>
      {s.cash_amount_paise > 0 && (
        <div className="mt-3 text-sm"><b>Cash</b> {Object.entries(notes).filter(([, v]) => v).map(([k, v]) => (k === 'other_paise' ? `coins ${gaFormatINR(v)}` : `₹${k} × ${v}`)).join(' · ')}
          <span className="float-right tabular-nums">{gaFormatINR(s.cash_amount_paise)}</span></div>
      )}
      <div className="mt-3 border-t-2 border-[#1D1D1F] pt-2 text-right text-base font-bold tabular-nums">Total {gaFormatINR(s.total_paise)}</div>
      <p className="text-right text-xs">{gaAmountWords(s.total_paise)}</p>
      <div className="mt-10 grid grid-cols-2 gap-10 text-xs text-[#515154]"><div className="border-t border-slate-400 pt-1">Deposited by</div><div className="border-t border-slate-400 pt-1">Bank's stamp</div></div>
    </PrintFrame>
  );
}

function AdvicePrint({ book, params, onBack }) {
  const { data, failed, reload } = useBankRead(params.get('voucher') ? `/general-accounting/banking/payment-advice/${params.get('voucher')}` : null);
  if (!data) return failed ? <ReadNotice failed shown={false} what="the advice" onRetry={reload} /> : <Skeleton />;
  const text = gaAdviceText({ book_name: data.book_name, payee: data.payee, amount_paise: data.amount_paise, paid_on: data.paid_on, mode: data.mode,
    instrument: data.instrument, number: data.voucher.number, bills: data.bills });
  const subject = `Payment advice ${data.voucher.number} — ${data.book_name}`;
  return (
    <PrintFrame title={subject} onBack={onBack} extra={<>
      <a href={gaWhatsAppLink(data.contact?.phone, text)} target="_blank" rel="noreferrer"><Button variant="secondary"><MessageCircle size={14} /> WhatsApp</Button></a>
      <a href={gaMailtoLink(data.contact?.email, subject, text)}><Button variant="secondary"><Mail size={14} /> E-mail</Button></a>
      <span className="text-xs text-[#6E6E73]">These open WhatsApp or your mail program with the advice written in; you send it. General Accounting sends nothing.</span>
    </>}>
      <Letterhead book={book} screen title="Payment advice" subtitle={`${data.voucher.number} · ${gaDateText(data.paid_on)}`} />
      <p className="text-sm">To <b>{data.payee}</b></p>
      <p className="mt-3 text-sm">We have paid you <b className="tabular-nums">{gaFormatINR(data.amount_paise)}</b> ({gaAmountWords(data.amount_paise)}) on {gaDateText(data.paid_on)}
        {data.mode ? ` by ${data.mode}` : ''}{data.instrument ? `, ${data.instrument}` : ''}{data.bank_reference?.reference ? ` (bank reference ${data.bank_reference.reference})` : ''}.</p>
      {data.bills.length > 0 && (
        <table className="mt-3 w-full text-sm">
          <thead><tr className="border-b-2 border-[#1D1D1F] text-left text-xs"><th className="py-1">Your bill</th><th>Dated</th><th className="text-right">Settled</th></tr></thead>
          <tbody>{data.bills.map((b, i) => <tr key={i} className="border-b border-slate-200"><td className="py-1">{b.ref}</td><td>{gaDateText(b.bill_date)}</td><td className="text-right tabular-nums">{gaFormatINR(b.amount_paise)}</td></tr>)}</tbody>
        </table>
      )}
      {data.voucher.narration && <p className="mt-3 text-sm text-[#515154]">{data.voucher.narration}</p>}
      <p className="mt-8 text-sm">For {data.book_name}</p>
    </PrintFrame>
  );
}
