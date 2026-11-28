// EntryDrawer: an entry's drawer (master design §8 item 8): its lines, its tax rows, the bills it raised and what still owes on them,
// the allocations it made or took (each undone with a reason, or its money allocated again), who made, approved and posted it, and
// what may be done with it now — edit a draft on its form, submit, approve or reject, print an invoice, open it in Vouchers. A posted
// invoice or note also shows its IRN and e-way bill (trade/GstDocsPanel: get, cancel, make, change the vehicle), and a posted entry made on a
// bill form can have its dispatch details updated (trade/DispatchUpdateDialog) or be cancelled and re-entered (trade/ReenterDialog), the
// re-entry's draft opening on its form (own invoicing, plan 2026-11-23 Task 22).
// Two reads: GET /general-accounting/arap/entries/:id (the form, the bills, the allocations) and GET /general-accounting/vouchers/:id
// (what this login may do, and the history).
//
//   <EntryDrawer book={book} can={can} voucherId={id} onClose={…} onEdit={(kind, id) => …} onPrint={id => …} onChanged={…} />
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmt } from '../../../api.js';
import { Button, Field, Input, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { ReasonDialog, VoucherStatus } from '../VoucherDetail.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaFormatINR, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaArapKindOf } from '../../../lib/general-accounting/arap.js';
import Drawer from '../shell/Drawer.jsx';
import { ArapSection, DayText, EntryLink, Money, PartyLink, ToneChip } from './ArapParts.jsx';
import GstDocsPanel from '../trade/GstDocsPanel.jsx';
import DispatchUpdateDialog from '../trade/DispatchUpdateDialog.jsx';
import ReenterDialog from '../trade/ReenterDialog.jsx';

const GST_DOC_TYPES = Object.freeze(['sales', 'credit_note', 'debit_note']);

export default function EntryDrawer({ book, can, voucherId, onClose, onEdit, onPrint, onChanged }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [view, setView] = useState(null);
  const [detail, setDetail] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [undoing, setUndoing] = useState(null);
  const [rejecting, setRejecting] = useState(false);
  const [allocating, setAllocating] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [reentering, setReentering] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    Promise.all([api.get(`/general-accounting/arap/entries/${voucherId}`), api.get(`/general-accounting/vouchers/${voucherId}`)])
      .then(([entry, voucher]) => { if (live) { setView(entry); setDetail(voucher); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [voucherId, attempt]);
  const reload = () => { setAttempt(n => n + 1); onChanged?.(); };

  const v = view?.voucher;
  const may = detail?.can ?? {};
  const kind = view?.form?.kind ?? null;
  const act = async (path, done) => {
    try { const out = await api.post(`/general-accounting/vouchers/${voucherId}/${path}`); toast.success(done(out.voucher)); reload(); } catch (e) { noAnswer(e); }
  };
  const undo = async reason => {
    try {
      await api.post(`/general-accounting/allocations/${undoing.id}/undo`, { reason });
      toast.success('Allocation undone: the bill owes it again, and the money is on account');
      setUndoing(null);
      reload();
    } catch (e) { noAnswer(e); throw e; }
  };
  const reject = async reason => {
    try { await api.post(`/general-accounting/vouchers/${voucherId}/reject`, { reason }); toast.success('Sent back to its maker'); setRejecting(false); reload(); } catch (e) { noAnswer(e); throw e; }
  };

  // The money of a posted receipt or payment that is not set against any bill.
  const made = (view?.allocations ?? []).filter(a => a.voucher_id === voucherId && a.status === 'active');
  const settles = kind ? !gaArapKindOf(kind)?.raises : false;
  const partyLine = view?.lines?.find(l => l.ledger_id === v?.party_ledger_id);
  const partyMoney = partyLine ? (partyLine.debit_paise || partyLine.credit_paise) : 0;
  const onAccount = v?.status === 'posted' && !v?.reversed_by_id && settles ? Math.max(partyMoney - made.reduce((s, a) => s + a.amount_paise, 0), 0) : 0;
  // A posted entry that stands (not reversed, not a reversal): its GST documents, its dispatch update, its re-entry.
  const standing = v?.status === 'posted' && !v?.reversed_by_id && !v?.reversal_of_id;
  const canUpdate = standing && can('enter') && v?.voucher_type === 'sales' && view?.rows?.details != null;
  const canReenter = standing && can('enter') && kind != null && view?.form?.own !== false;

  const footer = v && (
    <div className="flex w-full flex-wrap gap-1.5">
      {may.edit && kind && view.form?.own !== false && <Button size="sm" variant="secondary" onClick={() => onEdit(kind, voucherId)}>Edit</Button>}
      {may.edit && kind && view.form?.own === false && <Button size="sm" variant="secondary" onClick={() => onEdit(kind, voucherId)}>Correct the re-entry</Button>}
      {may.submit && <Button size="sm" onClick={() => act('submit', out => (out.status === 'posted' ? `Posted ${out.number}` : 'Sent for approval'))}>Submit</Button>}
      {may.approve && <Button size="sm" variant="success" onClick={() => act('approve', out => `Approved and posted ${out.number}`)}>Approve</Button>}
      {may.reject && <Button size="sm" variant="danger" onClick={() => setRejecting(true)}>Reject</Button>}
      {onAccount > 0 && can('enter') && <Button size="sm" variant="secondary" onClick={() => setAllocating(true)}>Allocate {gaFormatINR(onAccount)}</Button>}
      {['sales', 'credit_note', 'debit_note'].includes(v.voucher_type) && kind && <Button size="sm" variant="secondary" onClick={() => onPrint(voucherId)}>Print</Button>}
      {canUpdate && <Button size="sm" variant="secondary" onClick={() => setUpdating(true)}>Update dispatch details</Button>}
      {canReenter && <Button size="sm" variant="secondary" onClick={() => setReentering(true)}>Cancel and re-enter</Button>}
      <Link to={`/general-accounting/vouchers?voucher=${voucherId}`}><Button size="sm" variant="ghost">Open in Vouchers</Button></Link>
    </div>
  );

  return (
    <Drawer open width="lg" onClose={onClose} footer={footer}
      title={v ? `${gaTypeLabel(v.voucher_type)} ${v.number ?? '(not numbered yet)'}` : 'Entry'}
      subtitle={v ? <span className="flex flex-wrap items-center gap-2"><DayText day={v.voucher_date} weekday />{view.party && <PartyLink id={view.party.id} name={view.party.name} />}
        {detail && <VoucherStatus voucher={detail.voucher} />}</span> : null}>
      {failed && !view && <div className="text-sm text-red-600">Couldn't load this entry. <Button size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>Retry</Button></div>}
      {!view && !failed && <div className="py-10 text-center text-sm text-slate-400">Loading…</div>}
      {view && (
        <>
          {v.last_reject_reason && v.status === 'draft' && <p className="mb-3 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">Sent back: {v.last_reject_reason}</p>}
          {v.narration && <p className="mb-3 whitespace-pre-wrap text-sm text-slate-600">{v.narration}</p>}
          <ArapSection title="Lines">
            <table className="w-full text-xs">
              <tbody>
                {view.lines.map(l => (
                  <tr key={l.line_no} className="border-b border-slate-100 last:border-0">
                    <td className="py-1.5 pr-2"><div className="font-medium text-[#1D1D1F]">{l.ledger_name}</div>
                      {(l.narration || l.bill_ref) && <div className="text-[10.5px] text-slate-400">{[l.narration,
                        // a purchase bill's party line already reads "Bill <its number> of <date>": the bill is said once
                        l.bill_ref && !String(l.narration ?? '').startsWith(`Bill ${l.bill_ref}`) ? `Bill ${l.bill_ref}` : null].filter(Boolean).join(' · ')}</div>}</td>
                    <td className="py-1.5 pr-2 text-right tabular-nums">{l.debit_paise ? gaFormatINR(l.debit_paise) : ''}</td>
                    <td className="py-1.5 text-right tabular-nums">{l.credit_paise ? gaFormatINR(l.credit_paise) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ArapSection>
          {view.taxes.length > 0 && (
            <ArapSection title="Tax">
              {view.taxes.map((t, i) => (
                <div key={i} className="flex justify-between gap-2 border-b border-slate-100 py-1 text-xs last:border-0">
                  <span className="min-w-0 truncate">{t.tax_kind.toUpperCase()} {t.hsn_sac ?? t.section_code ?? ''} {t.rate != null ? `${t.rate}%` : ''} on <Money paise={t.taxable_value_paise} />
                    {t.reverse_charge ? ' · reverse charge' : ''}{t.itc_eligibility && t.itc_eligibility !== 'not_applicable' ? ` · credit ${t.itc_eligibility}` : ''}</span>
                  <span className="shrink-0 tabular-nums">{t.tax_kind === 'gst' ? gaFormatINR(t.cgst_paise + t.sgst_paise + t.igst_paise) : gaFormatINR(t.withheld_paise)}</span>
                </div>
              ))}
            </ArapSection>
          )}
          {view.bills.length > 0 && (
            <ArapSection title="Bills it raised">
              {view.bills.map(b => (
                <div key={b.id} className="flex items-center justify-between gap-2 border-b border-slate-100 py-1.5 text-xs last:border-0">
                  <span><span className="font-semibold">{b.bill_ref}</span> <span className="text-slate-400">· due <DayText day={b.due_date} /></span></span>
                  <span className="flex items-center gap-2"><Money paise={b.amount_paise} />
                    <ToneChip tone={b.status === 'settled' ? 'good' : b.status === 'cancelled' ? 'neutral' : 'info'}>
                      {b.status === 'open' ? `owes ${gaFormatINR(b.owed_paise)}` : b.status}</ToneChip></span>
                </div>
              ))}
            </ArapSection>
          )}
          {view.allocations.length > 0 && (
            <ArapSection title="Allocations">
              {view.allocations.map(a => (
                <div key={a.id} className="flex items-center justify-between gap-2 border-b border-slate-100 py-1.5 text-xs last:border-0">
                  <span className="min-w-0">
                    {a.voucher_id === voucherId ? <>To bill <b>{a.bill_ref}</b></> : <>From <EntryLink id={a.voucher_id} number={a.voucher_number} /></>}
                    <span className="text-slate-400"> · {a.method}{a.status === 'undone' ? ` · undone by ${a.undone_by}${a.undo_reason ? `: ${a.undo_reason}` : ''}` : ''}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <Money paise={a.amount_paise} className={a.status === 'undone' ? 'text-slate-300 line-through' : 'font-semibold'} />
                    {a.status === 'active' && can('enter') && <button type="button" className="text-[11px] font-semibold text-[#0064D2]" onClick={() => setUndoing(a)}>Undo</button>}
                  </span>
                </div>
              ))}
            </ArapSection>
          )}
          {onAccount > 0 && <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">{gaFormatINR(onAccount)} of this entry is on account, set against no bill.</p>}
          {standing && GST_DOC_TYPES.includes(v.voucher_type) && <GstDocsPanel book={book} voucherId={voucherId} canEnter={can('enter')} onChanged={reload} />}
          {detail?.history?.length > 0 && (
            <ArapSection title="History">
              {detail.history.map(hrow => (
                <div key={hrow.id} className="flex justify-between gap-2 py-0.5 text-[11px] text-slate-500">
                  <span>{hrow.action} · {hrow.user_name}{hrow.reason ? ` — ${hrow.reason}` : ''}</span><span>{fmt.dt(hrow.at)}</span>
                </div>
              ))}
            </ArapSection>
          )}
        </>
      )}
      {undoing && (
        <ReasonDialog title="Undo this allocation" confirmLabel="Undo" label="Why?" onClose={() => setUndoing(null)} onSubmit={undo}
          intro={`${gaFormatINR(undoing.amount_paise)} against ${undoing.bill_ref} comes off: the bill owes it again and the money is on account, to allocate anew.`} />
      )}
      {rejecting && (
        <ReasonDialog title="Reject this entry" confirmLabel="Reject" label="Why is it being rejected?" onClose={() => setRejecting(false)} onSubmit={reject}
          intro="It goes back to its maker as a draft, with your reason." />
      )}
      {updating && (
        <DispatchUpdateDialog voucherId={voucherId} details={view.rows?.effective} docActive={Boolean(view.einvoice || view.ewaybill)}
          onClose={() => setUpdating(false)} onDone={() => { setUpdating(false); reload(); }} />
      )}
      {reentering && (
        <ReenterDialog voucherId={voucherId} number={v.number} onClose={() => setReentering(false)}
          onDone={answer => { setReentering(false); reload(); if (answer?.replacement?.id) onEdit(kind, answer.replacement.id); }} />
      )}
      {allocating && <AllocateDialog book={book} voucherId={voucherId} partyId={v.party_ledger_id} money={onAccount} onClose={() => setAllocating(false)} onDone={() => { setAllocating(false); reload(); }} />}
    </Drawer>
  );
}

// Allocate a posted entry's money on account to the party's open bills (POST /general-accounting/allocations): Auto, the oldest
// first, or the bills picked with an amount against each. Never refused for too much: the server trims, and says what it did.
export function AllocateDialog({ book, voucherId, partyId, money, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [bills, setBills] = useState(null);
  const [mode, setMode] = useState('auto');
  const [picks, setPicks] = useState({});
  // The bills open NOW, whatever their dates: the very set the allocation works on (not a position as on a day).
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/arap/context?${new URLSearchParams({ book: String(book.id), party: String(partyId) })}`)
      .then(ctx => { if (live) setBills(ctx.party?.open_bills ?? []); }).catch(() => { if (live) setBills([]); });
    return () => { live = false; };
  }, [book.id, partyId]);
  const go = async () => {
    const list = Object.entries(picks).map(([id, text]) => { try { return { bill_id: Number(id), amount_paise: gaToPaiseTyped(text) }; } catch { return null; } })
      .filter(p => p && p.amount_paise > 0);
    try {
      const out = await api.post('/general-accounting/allocations', { book_id: book.id, voucher_id: voucherId, mode, ...(mode === 'pick' ? { bills: list } : {}) });
      const done = out.allocations.reduce((s, a) => s + a.amount_paise, 0);
      toast.success(done ? `${gaFormatINR(done)} allocated` : 'Nothing was allocated');
      for (const w of out.warnings) toast.info(w.message);
      onDone();
    } catch (e) { noAnswer(e); }
  };
  return (
    <Modal open onClose={onClose} title={`Allocate ${gaFormatINR(money)} on account`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={mode === 'pick' && !Object.values(picks).some(Boolean)}>Allocate</Button></>}>
      <div className="mb-3 flex gap-1.5">
        {[['auto', 'Oldest bills first'], ['pick', 'The bills I pick']].map(([key, label]) => (
          <button key={key} type="button" onClick={() => setMode(key)} className={`rounded-full px-3 py-1 text-xs font-semibold ${mode === key ? 'bg-[#0A84FF] text-white' : 'bg-slate-100 text-slate-600'}`}>{label}</button>
        ))}
      </div>
      {bills == null ? <p className="text-sm text-slate-400">Loading the open bills…</p> : !bills.length ? <p className="text-sm text-slate-500">This party has no open bills: the money stays on account.</p> : (
        <div className="rounded-2xl border border-slate-200/80">
          {bills.map(b => (
            <div key={b.id} className="flex items-center gap-3 border-b border-slate-100 px-3 py-1.5 text-sm last:border-0">
              <span className="w-40 truncate font-semibold">{b.bill_ref}</span>
              <span className="flex-1 text-right text-xs text-slate-500">owes <Money paise={b.outstanding_paise} /></span>
              {mode === 'pick' && (
                <Field label="" className="w-36"><Input className="text-right" inputMode="decimal" value={picks[b.id] ?? ''} placeholder="0.00"
                  onChange={e => setPicks(p => ({ ...p, [b.id]: e.target.value }))} /></Field>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
