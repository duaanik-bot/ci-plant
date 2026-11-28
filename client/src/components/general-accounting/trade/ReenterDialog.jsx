// ReenterDialog: Cancel and re-enter a posted invoice or note made on a bill form (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-
// design.md §8.12; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22). Props:
//
//   <ReenterDialog voucherId={id} number={its number} onDone={answer => …} onClose={() => …} />
//
// POST /general-accounting/arap/entries/:id/reenter { date, reason }: the entry is reversed (the reversal waits for approval as any would),
// and a draft copy of its form and rows is made, to correct and post. An active IRN or e-way bill answers GA_DOC_ACTIVE with each one's
// window: within it, cancel the IRN (or the e-way bill) first, from the entry's GST documents; past it, the portal keeps it, and a credit or
// debit note is the right correction — Go ahead anyway re-enters all the same (confirm_portal: true), with the warning on the answer.
import { useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { dayOf } from '../../../lib/dayOf.js';

const when = iso => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export default function ReenterDialog({ voucherId, number, onDone, onClose }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [date, setDate] = useState(dayOf(new Date()));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(null);     // GA_DOC_ACTIVE's facts: { message, einvoice, ewaybill }
  const go = async (confirmPortal = false) => {
    setBusy(true);
    try {
      const answer = await api.post(`/general-accounting/arap/entries/${voucherId}/reenter`,
        { date, reason: reason.trim(), ...(confirmPortal ? { confirm_portal: true } : {}) });
      for (const w of answer.warnings ?? []) toast.info(w.message);
      toast.success(`${number ?? 'The entry'} reversed; its copy is a draft to correct`);
      onDone(answer);
    } catch (e) {
      if (e?.data?.code === 'GA_DOC_ACTIVE') setActive({ message: e.message, einvoice: e.data.einvoice ?? null, ewaybill: e.data.ewaybill ?? null });
      else noAnswer(e);
    } finally { setBusy(false); }
  };
  const docs = active ? [['IRN', active.einvoice], ['E-way bill', active.ewaybill]].filter(([, d]) => d) : [];
  const canCancel = docs.some(([, d]) => d.can_cancel);
  return (
    <Modal open onClose={busy ? () => {} : onClose} title={`Cancel and re-enter ${number ?? ''}`.trim()}
      subtitle="It is reversed, and a draft copy is made to correct and post."
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
        {active && !canCancel
          ? <Button variant="danger" onClick={() => go(true)} disabled={busy || !reason.trim()}>Go ahead anyway</Button>
          : <Button variant="danger" onClick={() => go(false)} disabled={busy || !reason.trim() || (active && canCancel)}>{busy ? 'Working…' : 'Cancel and re-enter'}</Button>}</div>}>
      <div className="grid gap-3">
        <Field label="Date of the reversal" required><Input type="date" value={date} onChange={e => setDate(e.target.value)} /></Field>
        <Field label="Why?" required><Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} placeholder="Wrong rate, wrong party…" /></Field>
        {active && (
          <div className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <p>{active.message}</p>
            {docs.map(([label, d]) => (
              <p key={label} className="mt-1">{label}{d.mode && d.mode !== 'live' ? ' (TEST)' : ''}: {d.can_cancel
                ? `cancel it first, from this entry's GST documents (until ${when(d.cancel_until)}).`
                : 'past its 24 hours, so the portal keeps it.'}</p>
            ))}
            {!canCancel && <p className="mt-1 font-semibold">A credit or debit note is the right correction now. Go ahead anyway only if the portal's copy will be dealt with there.</p>}
          </div>
        )}
      </div>
    </Modal>
  );
}
