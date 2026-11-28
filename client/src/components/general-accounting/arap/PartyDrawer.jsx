// PartyDrawer: a party's drawer (master design §8 item 8): its balance, its open bills, its aging, its money on account, its last
// entries, its contact, and the quick actions — receive or pay, a new invoice or bill, its statement, a reminder or a balance
// confirmation. Every bill and entry in it opens the entry's drawer. One request: GET /general-accounting/arap/party.
//
//   <PartyDrawer book={book} can={can} partyId={id} asOn={day} onClose={…} onAction={(what, partyId) => …} />
//
// `onAction` is the page's: 'receipt' | 'payment' | 'sales_invoice' | 'purchase_bill' | 'statement' | 'reminder' | 'confirmation'.
import { useEffect, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input } from '../../ui.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import Drawer from '../shell/Drawer.jsx';
import { ArapSection, DayText, EntryLink, Money, ToneChip } from './ArapParts.jsx';

export default function PartyDrawer({ book, can, partyId, asOn, onClose, onAction }) {
  const noAnswer = useNoAnswer();
  const [card, setCard] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState(false);
  const [terms, setTerms] = useState({ contact_phone: '', contact_email: '', interest_rate: '' });

  useEffect(() => {
    let live = true;
    setFailed(false);
    api.get(`/general-accounting/arap/party?${new URLSearchParams({ book: String(book.id), party: String(partyId), as_on: asOn })}`)
      .then(answer => { if (live) setCard(answer); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [book.id, partyId, asOn, attempt]);

  const p = card?.party;
  const receivable = p?.side === 'receivable';
  const overdue = (card?.bills ?? []).filter(b => b.due_date < (card?.as_on ?? asOn));
  const saveTerms = async () => {
    try {
      await api.put('/general-accounting/arap/party-terms', { book_id: book.id, ledger_id: partyId, contact_phone: terms.contact_phone || null,
        contact_email: terms.contact_email || null, interest_rate: terms.interest_rate || null });
      setEditing(false);
      setAttempt(n => n + 1);
    } catch (e) { noAnswer(e); }
  };

  const actions = p && (
    <div className="flex w-full flex-wrap gap-1.5">
      {can('enter') && <Button size="sm" onClick={() => onAction(receivable ? 'receipt' : 'payment', partyId)}>{receivable ? 'Receive' : 'Pay'}</Button>}
      {can('enter') && <Button size="sm" variant="secondary" onClick={() => onAction(receivable ? 'sales_invoice' : 'purchase_bill', partyId)}>{receivable ? 'New invoice' : 'New bill'}</Button>}
      <Button size="sm" variant="secondary" onClick={() => onAction('statement', partyId)}>Statement</Button>
      {overdue.length > 0 && <Button size="sm" variant="secondary" onClick={() => onAction('reminder', partyId)}>Reminder</Button>}
      <Button size="sm" variant="secondary" onClick={() => onAction('confirmation', partyId)}>Balance confirmation</Button>
    </div>
  );

  return (
    <Drawer open width="lg" title={p?.name ?? 'Party'} onClose={onClose} footer={actions}
      subtitle={p ? [receivable ? 'Customer' : 'Vendor', p.gstin, p.credit_days ? `${p.credit_days} days' credit` : null,
        p.msme?.is_msme ? `MSME${p.msme.category ? ` · ${p.msme.category}` : ''}` : null].filter(Boolean).join(' · ') : null}>
      {failed && !card && (
        <div className="text-sm text-red-600">Couldn't load this party. <Button size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>Retry</Button></div>
      )}
      {!card && !failed && <div className="py-10 text-center text-sm text-slate-400">Loading…</div>}
      {card && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Figure label={receivable ? 'They owe' : 'We owe'} paise={p.balance_paise} strong />
            <Figure label="Open bills" paise={p.open_paise} />
            <Figure label="On account" paise={p.on_account_paise} />
            <Figure label="Overdue" paise={overdue.reduce((s, b) => s + b.outstanding_paise, 0)} tone={overdue.length ? 'danger' : null} />
          </div>
          <p className="-mt-2 mb-3 text-[11px] text-slate-400">As on <DayText day={card.as_on} weekday />{card.waiting ? ` · ${card.waiting} entr${card.waiting === 1 ? 'y' : 'ies'} not posted yet` : ''}</p>

          <ArapSection title="Aging">
            <div className="flex overflow-hidden rounded-xl border border-slate-200/80 text-center text-[11px]">
              <Bucket label="Not due" paise={card.ageing.not_due_paise} />
              {card.ageing.labels.map((label, i) => <Bucket key={label} label={label} paise={card.ageing.buckets[i]} danger={i > 0} />)}
            </div>
          </ArapSection>

          <ArapSection title={`Open bills (${card.bills.length})`}>
            {card.bills.length ? (
              <table className="w-full text-xs">
                <tbody>
                  {card.bills.map(b => (
                    <tr key={b.id} className="border-b border-slate-100 last:border-0">
                      <td className="py-1.5 pr-2"><EntryLink id={b.voucher_id}>{b.bill_ref}</EntryLink></td>
                      <td className="py-1.5 pr-2 text-slate-500"><DayText day={b.bill_date} /></td>
                      <td className="py-1.5 pr-2">{b.days_overdue > 0 ? <ToneChip tone="danger">{b.days_overdue} days over</ToneChip> : <span className="text-slate-400">due <DayText day={b.due_date} /></span>}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums">{gaFormatINR(b.outstanding_paise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="text-xs text-slate-500">Nothing open.</p>}
          </ArapSection>

          {card.credits.length > 0 && (
            <ArapSection title="Money on account">
              {card.credits.map(c => (
                <div key={c.voucher_id} className="flex justify-between border-b border-slate-100 py-1.5 text-xs last:border-0">
                  <span><EntryLink id={c.voucher_id} number={c.number} /> <span className="text-slate-400">· <DayText day={c.voucher_date} /></span></span>
                  <Money paise={c.left_paise} className="font-semibold" />
                </div>
              ))}
            </ArapSection>
          )}

          <ArapSection title="Recent entries">
            {card.recent.map(r => (
              <div key={r.id} className="flex items-center justify-between gap-2 border-b border-slate-100 py-1.5 text-xs last:border-0">
                <span className="min-w-0 truncate"><EntryLink id={r.id} number={r.number} /> <span className="text-slate-400">· {gaTypeLabel(r.voucher_type)}{r.is_reversal ? ' (reversal)' : ''} · <DayText day={r.voucher_date} /></span>
                  {r.status !== 'posted' && <span className="ml-1"><ToneChip tone={r.status === 'draft' ? 'draft' : 'warn'}>{r.status === 'draft' ? 'Draft' : 'Waiting'}</ToneChip></span>}</span>
                <span className="shrink-0 tabular-nums">{r.debit_paise ? `${gaFormatINR(r.debit_paise)} Dr` : `${gaFormatINR(r.credit_paise)} Cr`}</span>
              </div>
            ))}
            {!card.recent.length && <p className="text-xs text-slate-500">No entries yet.</p>}
          </ArapSection>

          <ArapSection title="Contact and interest" aside={can('ledger') && !editing ? (
            <button type="button" className="text-[11px] font-semibold text-[#0064D2]" onClick={() => {
              setTerms({ contact_phone: card.terms?.contact_phone ?? '', contact_email: card.terms?.contact_email ?? '', interest_rate: card.terms?.interest_rate ?? '' });
              setEditing(true);
            }}>Edit</button>) : null}>
            {!editing ? (
              <p className="text-xs text-slate-600">
                {[card.terms?.contact_phone ? `+${card.terms.contact_phone}` : null, card.terms?.contact_email, card.terms?.interest_rate != null ? `interest ${card.terms.interest_rate}% a year` : null]
                  .filter(Boolean).join(' · ') || 'No contact or interest terms recorded (the reminder links open without a number).'}
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-3">
                <Field label="Phone (with 91)"><Input value={terms.contact_phone} onChange={e => setTerms(t => ({ ...t, contact_phone: e.target.value }))} /></Field>
                <Field label="E-mail"><Input value={terms.contact_email} onChange={e => setTerms(t => ({ ...t, contact_email: e.target.value }))} /></Field>
                <Field label="Interest % a year"><Input value={terms.interest_rate} onChange={e => setTerms(t => ({ ...t, interest_rate: e.target.value }))} /></Field>
                <div className="flex gap-2 sm:col-span-3"><Button size="sm" onClick={saveTerms}>Save</Button><Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button></div>
              </div>
            )}
          </ArapSection>
        </>
      )}
    </Drawer>
  );
}

function Figure({ label, paise, strong = false, tone = null }) {
  return (
    <div className="rounded-2xl bg-slate-50 px-3 py-2">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">{label}</div>
      <div className={`tabular-nums ${strong ? 'text-base font-extrabold text-[#1D1D1F]' : 'text-sm font-bold'} ${tone === 'danger' && paise ? 'text-red-600' : ''}`}>{gaFormatINR(paise)}</div>
    </div>
  );
}

function Bucket({ label, paise, danger = false }) {
  return (
    <div className={`flex-1 border-r border-slate-100 px-1 py-1.5 last:border-0 ${paise && danger ? 'bg-red-50/60' : ''}`}>
      <div className="text-slate-400">{label}</div>
      <div className={`font-semibold tabular-nums ${paise ? 'text-[#1D1D1F]' : 'text-slate-300'}`}>{paise ? gaFormatINR(paise) : '—'}</div>
    </div>
  );
}
