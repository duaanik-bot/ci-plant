// CloseShortDialog: Alt+X on a sales order — close a line short, or the whole order, with a reason (design docs/superpowers/specs/
// 2026-11-21-ga-own-invoicing-design.md §8.6; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 20). Props:
//
//   <CloseShortDialog order={view.order} lines={view.lines} lineId={a line's id, or null for the whole order} onDone={answer => …}
//     onClose={() => …} />
//
// POST /general-accounting/sales-orders/:id/close { reason, line_id? }: what is left of the line after what is billed is closed, or of every
// line and the order with them. The customer will send no more for it: the order stops offering it to an invoice (F4 From orders). A line
// still on invoices not yet posted is closed all the same, with a warning, which the answer carries ({ order, warnings }).
import { useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Select, Textarea } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';

const qtyText = e3 => String(Math.round(e3) / 1000);

export default function CloseShortDialog({ order, lines = [], lineId = null, onDone, onClose }) {
  const noAnswer = useNoAnswer();
  const pending = lines.filter(l => (l.pending_e3 ?? 0) > 0);
  const [which, setWhich] = useState(lineId == null ? '' : String(lineId));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const line = pending.find(l => String(l.id) === which) ?? null;
  const options = [
    { value: '', label: `The whole order${pending.length ? ` (${pending.length} line${pending.length === 1 ? '' : 's'} with something pending)` : ''}` },
    ...pending.map(l => ({ value: String(l.id), label: `Line ${l.line_no}: ${l.item_name} — ${qtyText(l.pending_e3)}${l.unit ? ` ${l.unit}` : ''} pending` })),
  ];
  const go = async () => {
    if (!reason.trim() || busy) return;
    setBusy(true);
    try {
      const answer = await api.post(`/general-accounting/sales-orders/${order.id}/close`, { reason: reason.trim(), ...(line ? { line_id: line.id } : {}) });
      onDone(answer);
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={busy ? () => {} : onClose} title={`Close short — order ${order.order_no}`}
      subtitle="What is left after what is billed is closed: the customer will send no more for it."
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="danger" onClick={go} disabled={!reason.trim() || busy}>{busy ? 'Closing…' : line ? `Close line ${line.line_no} short` : 'Close the order short'}</Button></div>}>
      <div className="grid gap-3">
        <Field label="What to close">
          <Select options={options} value={which} onChange={e => setWhich(e.target.value)} />
        </Field>
        {line && (line.drafts_e3 ?? 0) > 0 && (
          <p className="text-xs text-amber-700">{qtyText(line.drafts_e3)} of this line is on invoices not yet posted: they can still be posted, and the line shows as billed over.</p>
        )}
        <Field label="Why?" required>
          <Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); } }}
            placeholder="The customer cut the quantity, the job was split, the last lot was short…" />
        </Field>
      </div>
    </Modal>
  );
}
