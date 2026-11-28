// GstDocsPanel: a posted invoice's or note's IRN and e-way bill, in its entry drawer (design docs/superpowers/specs/2026-11-21-ga-own-
// invoicing-design.md §8.13; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22). Props:
//
//   <GstDocsPanel book={book} voucherId={id} canEnter={the login holds `enter`} onChanged={() => …} />
//
// GET /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/docs: the link's mode (each document of a test mode says TEST), whether
// the voucher can have an IRN and an e-way bill and why not — a voucher imported from Tally has Tally's (GA_GST_DOC_IMPORTED's sentence) —
// the active one of each and what the books leave missing. The writes, each with a fresh idempotency key:
//   Get IRN        POST …/irn, no details; GA_GST_DOC_MISSING (the books lack something the IRP needs) opens a small form — the buyer's
//                  address, place and PIN, each line's quantity and UQC — and asks again with them as `details`
//   Cancel IRN     within its 24 hours: a reason (1–4) and a remark, POST …/irn/cancel
//   E-way bill     a form prefilled from the document's details (mode, distance, vehicle, transporter, LR) → POST …/ewb
//   Change vehicle POST …/ewb/vehicle: the new vehicle, where from, a reason and a remark
// With the link off nothing can be sent, and it says so. The GST link keeps every request and audits it.
import { useEffect, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { ArapSection, ToneChip } from '../arap/ArapParts.jsx';

const optionsOf = (choices, blank = null) => [...(blank ? [{ value: '', label: blank }] : []),
  ...Object.entries(choices ?? {}).map(([value, label]) => ({ value, label: `${value} · ${label}` }))];
const MODE_CODE = Object.freeze({ road: '1', rail: '2', air: '3', ship: '4' });
// The GST link's refusals api.js leaves to its screens to say (HANDLED_BY): this panel says each itself, as the link's own screens do.
const SAID_HERE = Object.freeze(['GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_NOT_KEPT', 'GA_LINK_BUSY', 'GA_GSP_REFUSED', 'GA_GST_DOC_MISSING']);
const when = iso => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export default function GstDocsPanel({ book, voucherId, canEnter, onChanged }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const base = `/general-accounting/books/${book.id}/gst-link/vouchers/${voucherId}`;
  const [docs, setDocs] = useState(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState(null);    // { kind: 'missing' | 'cancel' | 'ewb' | 'vehicle', … }
  const load = () => api.get(`${base}/docs`).then(a => { setDocs(a); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { load(); }, [base]);   // eslint-disable-line react-hooks/exhaustive-deps
  const done = async message => { toast.success(message); setDialog(null); await load(); onChanged?.(); };
  const send = async (url, body, message, { onMissing } = {}) => {
    setBusy(true);
    try {
      const out = await api.post(url, { ...body, idempotency_key: gaNewSaveKey() });
      for (const w of out.warnings ?? []) toast.info(typeof w === 'string' ? w : w.message);
      await done(message);
    } catch (e) {
      const code = e?.data?.code;
      if (code === 'GA_GST_DOC_MISSING' && onMissing) onMissing(e);
      else if (SAID_HERE.includes(code)) toast.error(e.message);
      else noAnswer(e);
    } finally { setBusy(false); }
  };

  if (failed) return <ArapSection title="GST documents"><p className="text-xs text-slate-500">The IRN and e-way bill could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={load}>Retry</button></p></ArapSection>;
  if (!docs) return <ArapSection title="GST documents"><p className="text-xs text-slate-400">Reading the IRN and e-way bill…</p></ArapSection>;
  const irn = docs.einvoice;
  const ewb = docs.ewaybill;
  const linked = docs.linked === true;
  const may = canEnter && linked && !busy;
  const d = docs.document?.details ?? {};

  // Get IRN: no details first; what the books lack is asked for, then sent with the request.
  const getIrn = details => send(`${base}/irn`, details ? { details } : {}, 'IRN received', {
    onMissing: e => setDialog({ kind: 'missing', message: e.message, missing: e.data?.missing ?? [],
      buyer: { address: [d.bill_to?.line1, d.bill_to?.line2].filter(Boolean).join(', '), place: d.bill_to?.place ?? '', pin: d.bill_to?.pin ?? '' },
      items: (irn.items ?? []).map(it => ({ sl_no: it.sl_no, description: it.description, qty: '', unit: it.uqc ?? '' })) }),
  });

  return (
    <ArapSection title="GST documents" aside={<ToneChip tone={docs.live ? 'good' : linked ? 'warn' : 'neutral'}>{docs.mode_label}</ToneChip>}>
      {!linked && <p className="mb-2 text-xs text-slate-500">The GST link is off, so nothing is sent from here: Compliance › GST link turns it on.</p>}
      <div className="grid gap-3 text-xs">
        <div>
          <div className="font-semibold text-slate-600">E-invoice (IRN)</div>
          {!irn.can_have ? <p className="text-slate-500">{irn.why_not}</p> : irn.active ? (
            <div className="mt-1 space-y-0.5">
              <div className="break-all">IRN <b>{irn.active.irn}</b>{irn.active.test ? ' · TEST' : ''}</div>
              <div>Ack {irn.active.ack_no ?? '—'} · {irn.active.ack_date ?? ''}</div>
              {irn.active.can_cancel
                ? <Button size="sm" variant="secondary" disabled={!may} onClick={() => setDialog({ kind: 'cancel', reason: '', remark: '' })}>Cancel IRN (until {when(irn.active.cancel_until)})</Button>
                : <p className="text-slate-500">Past its 24 hours: the IRP keeps it. A credit or debit note corrects it.</p>}
            </div>
          ) : (
            <div className="mt-1 space-y-1">
              {irn.to_fill?.length > 0 && <p className="text-amber-700">The books lack: {irn.to_fill.join('; ')}. It is asked for when you get the IRN.</p>}
              <Button size="sm" disabled={!may} onClick={() => getIrn(null)}>{busy ? 'Asking…' : 'Get IRN'}</Button>
            </div>
          )}
        </div>
        <div>
          <div className="font-semibold text-slate-600">E-way bill</div>
          {!ewb.can_have ? <p className="text-slate-500">{ewb.why_not}</p> : ewb.active ? (
            <div className="mt-1 space-y-0.5">
              <div>No. <b>{ewb.active.ewb_no}</b>{ewb.active.test ? ' · TEST' : ''} · valid up to {ewb.active.valid_upto ?? '—'}{ewb.active.state === 'expired' ? ' (expired)' : ''}</div>
              {ewb.active.transport?.vehicle_no && <div>Vehicle {ewb.active.transport.vehicle_no}</div>}
              <Button size="sm" variant="secondary" disabled={!may} onClick={() => setDialog({ kind: 'vehicle', vehicle_no: '', from_place: '', reason: '1', remark: '' })}>Change vehicle</Button>
            </div>
          ) : (
            <Button size="sm" className="mt-1" disabled={!may} onClick={() => setDialog({
              kind: 'ewb', mode: MODE_CODE[d.transport_mode] ?? '1', distance_km: d.distance_km == null ? '' : String(d.distance_km), vehicle_no: d.vehicle_no ?? '',
              transporter_id: d.transporter_id ?? '', transporter_name: d.dispatched_through ?? '', doc_no: d.lr_no ?? '', doc_date: d.lr_date ?? '',
            })}>Make the e-way bill</Button>
          )}
        </div>
      </div>

      {dialog?.kind === 'missing' && (
        <Modal open onClose={() => setDialog(null)} title="What the IRP needs" subtitle={dialog.message} size="lg"
          footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
            <Button disabled={busy} onClick={() => getIrn({
              buyer: Object.fromEntries(Object.entries(dialog.buyer).filter(([, v]) => String(v).trim())),
              items: dialog.items.map(it => ({ ...(String(it.qty).trim() ? { qty: Number(it.qty) } : {}), ...(it.unit.trim() ? { unit: it.unit.trim().toUpperCase() } : {}) })),
            })}>{busy ? 'Asking…' : 'Get IRN with these'}</Button></div>}>
          <div className="grid gap-3">
            <ul className="list-disc pl-5 text-xs text-amber-800">{dialog.missing.map((m, i) => <li key={i}>{m}</li>)}</ul>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Buyer's address" className="sm:col-span-3"><Input value={dialog.buyer.address} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, buyer: { ...s.buyer, address: v } })); }} /></Field>
              <Field label="Place"><Input value={dialog.buyer.place} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, buyer: { ...s.buyer, place: v } })); }} /></Field>
              <Field label="PIN"><Input inputMode="numeric" value={dialog.buyer.pin} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, buyer: { ...s.buyer, pin: v } })); }} /></Field>
            </div>
            {dialog.items.map((it, i) => (
              <div key={it.sl_no} className="grid items-end gap-2 sm:grid-cols-6">
                <div className="truncate text-xs sm:col-span-4">{it.sl_no}. {it.description}</div>
                <Field label="Qty"><Input inputMode="decimal" value={it.qty} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, items: s.items.map((x, j) => (j === i ? { ...x, qty: v } : x)) })); }} /></Field>
                <Field label="UQC"><Input value={it.unit} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, items: s.items.map((x, j) => (j === i ? { ...x, unit: v } : x)) })); }} /></Field>
              </div>
            ))}
          </div>
        </Modal>
      )}
      {dialog?.kind === 'cancel' && (
        <Modal open onClose={() => setDialog(null)} title="Cancel the IRN" subtitle="The IRP takes a cancellation within 24 hours of the IRN."
          footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setDialog(null)}>Close</Button>
            <Button variant="danger" disabled={busy || !dialog.reason || !dialog.remark.trim()}
              onClick={() => send(`${base}/irn/cancel`, { reason_code: Number(dialog.reason), remark: dialog.remark.trim() }, 'IRN cancelled')}>Cancel the IRN</Button></div>}>
          <div className="grid gap-3">
            <Field label="Reason" required><Select options={optionsOf(docs.choices?.irn_cancel, 'Choose…')} value={dialog.reason} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, reason: v })); }} /></Field>
            <Field label="Remark" required><Textarea maxLength={100} value={dialog.remark} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, remark: v })); }} /></Field>
          </div>
        </Modal>
      )}
      {dialog?.kind === 'ewb' && (
        <Modal open onClose={() => setDialog(null)} title="Make the e-way bill" subtitle="From the invoice's dispatch details; change what the movement needs."
          footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
            <Button disabled={busy || !dialog.distance_km} onClick={() => send(`${base}/ewb`, { transport: {
              mode: dialog.mode, distance_km: Number(dialog.distance_km), vehicle_no: dialog.vehicle_no.trim() || null, transporter_id: dialog.transporter_id.trim() || null,
              transporter_name: dialog.transporter_name.trim() || null, doc_no: dialog.doc_no.trim() || null, doc_date: dialog.doc_date || null,
            } }, 'E-way bill made')}>{busy ? 'Asking…' : 'Make it'}</Button></div>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Mode"><Select options={optionsOf(docs.choices?.transport_modes)} value={dialog.mode} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, mode: v })); }} /></Field>
            <Field label="Distance (km)" required><Input inputMode="numeric" value={dialog.distance_km} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, distance_km: v })); }} /></Field>
            <Field label="Vehicle no."><Input value={dialog.vehicle_no} onChange={e => { const v = e.target.value.toUpperCase(); setDialog(s => ({ ...s, vehicle_no: v })); }} /></Field>
            <Field label="Transporter's GSTIN or ID"><Input value={dialog.transporter_id} onChange={e => { const v = e.target.value.toUpperCase(); setDialog(s => ({ ...s, transporter_id: v })); }} /></Field>
            <Field label="Transporter's name"><Input value={dialog.transporter_name} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, transporter_name: v })); }} /></Field>
            <Field label="LR/RR no."><Input value={dialog.doc_no} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, doc_no: v })); }} /></Field>
            <Field label="LR/RR date"><Input type="date" value={dialog.doc_date} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, doc_date: v })); }} /></Field>
          </div>
        </Modal>
      )}
      {dialog?.kind === 'vehicle' && (
        <Modal open onClose={() => setDialog(null)} title="Change the vehicle" subtitle={`E-way bill ${ewb.active?.ewb_no ?? ''}`}
          footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
            <Button disabled={busy || !dialog.vehicle_no.trim() || !dialog.from_place.trim() || !dialog.remark.trim()} onClick={() => send(`${base}/ewb/vehicle`, {
              vehicle_no: dialog.vehicle_no.trim(), from_place: dialog.from_place.trim(), reason_code: Number(dialog.reason), remark: dialog.remark.trim(),
            }, 'Vehicle changed on the e-way bill')}>{busy ? 'Asking…' : 'Change it'}</Button></div>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="New vehicle no." required><Input value={dialog.vehicle_no} onChange={e => { const v = e.target.value.toUpperCase(); setDialog(s => ({ ...s, vehicle_no: v })); }} /></Field>
            <Field label="From (place)" required><Input value={dialog.from_place} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, from_place: v })); }} /></Field>
            <Field label="Reason"><Select options={optionsOf(docs.choices?.ewb_vehicle)} value={dialog.reason} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, reason: v })); }} /></Field>
            <Field label="Remark" required><Input value={dialog.remark} onChange={e => { const v = e.target.value; setDialog(s => ({ ...s, remark: v })); }} /></Field>
          </div>
        </Modal>
      )}
    </ArapSection>
  );
}
