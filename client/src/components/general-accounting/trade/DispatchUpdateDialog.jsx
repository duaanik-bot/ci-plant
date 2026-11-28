// DispatchUpdateDialog: a posted invoice's dispatch details changed after posting (design docs/superpowers/specs/2026-11-21-ga-own-
// invoicing-design.md §8.12; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22). Props:
//
//   <DispatchUpdateDialog voucherId={id} details={view.rows.effective} docActive={an IRN or e-way bill is active} onDone={answer => …}
//     onClose={() => …} />
//
// POST /general-accounting/arap/entries/:id/dispatch-update { changes, reason }: the transport (transporter, its ID, vehicle and its type,
// LR/RR number and date, destination, distance) at any time; the bill-to's and ship-to's lines, place and PIN only while no IRN or e-way
// bill is active (those fields are shut here then, and the server says GA_DOC_ACTIVE if one was made meanwhile). Only what changed is sent,
// with the reason; the form stays as posted and the update is kept on top of it, audited. A GSTIN, the state, the place of supply, a line,
// an amount or the tax never change after posting: cancel and re-enter the invoice for those.
import { useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { GA_ADDRESS_UPDATE_FIELDS, GA_TRANSPORT_FIELDS } from '../../../lib/general-accounting/trade.js';

const LABEL = Object.freeze({
  dispatched_through: 'Dispatched through (transporter)', transporter_id: "Transporter's GSTIN or ID", vehicle_no: 'Vehicle no.', vehicle_type: 'Vehicle type',
  lr_no: 'LR/RR no.', lr_date: 'LR/RR date', destination: 'Destination', distance_km: 'Distance (km)',
  line1: 'Line 1', line2: 'Line 2', place: 'Place', pin: 'PIN',
});
const VEHICLES = [{ value: '', label: '—' }, { value: 'regular', label: 'Regular' }, { value: 'odc', label: 'Over-dimensional (ODC)' }];
const textOf = v => (v == null ? '' : String(v));

export default function DispatchUpdateDialog({ voucherId, details, docActive = false, onDone, onClose }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const d = details ?? {};
  const start = {
    ...Object.fromEntries(GA_TRANSPORT_FIELDS.map(k => [k, textOf(d[k])])),
    bill_to: Object.fromEntries(GA_ADDRESS_UPDATE_FIELDS.map(k => [k, textOf(d.bill_to?.[k])])),
    ship_to: d.ship_to ? Object.fromEntries(GA_ADDRESS_UPDATE_FIELDS.map(k => [k, textOf(d.ship_to?.[k])])) : null,
  };
  const [f, setF] = useState(start);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(null);
  const changes = {};
  for (const k of GA_TRANSPORT_FIELDS) if (f[k] !== start[k]) changes[k] = f[k].trim() === '' ? null : (k === 'distance_km' ? Number(f[k]) : f[k].trim());
  for (const side of ['bill_to', 'ship_to']) {
    if (!f[side]) continue;
    const c = Object.fromEntries(GA_ADDRESS_UPDATE_FIELDS.filter(k => f[side][k] !== start[side][k]).map(k => [k, f[side][k].trim() === '' ? null : f[side][k].trim()]));
    if (Object.keys(c).length) changes[side] = c;
  }
  const any = Object.keys(changes).length > 0;
  const go = async () => {
    setBusy(true);
    setRefused(null);
    try {
      const answer = await api.post(`/general-accounting/arap/entries/${voucherId}/dispatch-update`, { changes, reason: reason.trim() });
      toast.success('Dispatch details updated');
      onDone(answer);
    } catch (e) {
      if (e?.data?.code === 'GA_DOC_ACTIVE') setRefused(e.message);
      else noAnswer(e);
    } finally { setBusy(false); }
  };
  const input = (key, value, set, { disabled = false, type = 'text' } = {}) => (
    <Field key={key} label={LABEL[key]}>
      {key === 'vehicle_type' ? <Select options={VEHICLES} value={value} onChange={e => set(e.target.value)} disabled={disabled} />
        : <Input type={type} value={value} disabled={disabled} inputMode={key === 'distance_km' || key === 'pin' ? 'numeric' : undefined}
          onChange={e => set(key === 'vehicle_no' || key === 'transporter_id' ? e.target.value.toUpperCase() : e.target.value)} />}
    </Field>
  );
  return (
    <Modal open onClose={busy ? () => {} : onClose} title="Update dispatch details" size="lg"
      subtitle="The invoice stays as posted; the update is kept on top of it, with your reason."
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={go} disabled={busy || !any || !reason.trim()}>{busy ? 'Saving…' : 'Save the update'}</Button></div>}>
      <div className="grid gap-4">
        <div className="grid gap-3 sm:grid-cols-3">
          {GA_TRANSPORT_FIELDS.map(k => input(k, f[k], v => setF(s => ({ ...s, [k]: v })), { type: k === 'lr_date' ? 'date' : 'text' }))}
        </div>
        {['bill_to', 'ship_to'].filter(side => f[side]).map(side => (
          <div key={side}>
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{side === 'bill_to' ? 'Bill to' : 'Ship to'}</div>
            <div className="grid gap-3 sm:grid-cols-4">
              {GA_ADDRESS_UPDATE_FIELDS.map(k => input(`${k}`, f[side][k], v => setF(s => ({ ...s, [side]: { ...s[side], [k]: v } })), { disabled: docActive }))}
            </div>
          </div>
        ))}
        {docActive && <p className="text-xs text-amber-700">An IRN or e-way bill is active on this invoice: its addresses stay as sent. Cancel them first to change an address.</p>}
        {refused && <p className="text-xs text-red-700">{refused}</p>}
        <Field label="Why?" required><Textarea value={reason} onChange={e => setReason(e.target.value)} placeholder="The truck was changed at the border, the LR came late…" /></Field>
      </div>
    </Modal>
  );
}
