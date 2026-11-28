// DetailsPanel: a document's references and its dispatch, inside More details (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-
// design.md §8.7; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 19). Props:
//
//   <DetailsPanel value={state.details} onChange={patch => …} ordersLinked={lines bill orders} />
//
// The buyer's order number and date (left out when the lines bill orders: the orders say it), other references and the payment terms; the
// dispatch: the dispatch document, the transporter and their ID, the mode, the vehicle and its type, the LR/RR number and date, the
// distance and the destination, and the delivery terms. The print, the e-invoice and the e-way bill read them.
import { Field, Input, Select } from '../../ui.jsx';

const TEXTS = Object.freeze([
  ['other_references', 'Other references'], ['payment_terms', 'Payment terms'], ['dispatch_doc_no', 'Dispatch document no.'],
  ['dispatched_through', 'Dispatched through (transporter)'], ['transporter_id', "Transporter's GSTIN or ID"], ['vehicle_no', 'Vehicle no.'],
  ['lr_no', 'LR/RR no.'], ['destination', 'Destination'], ['delivery_terms', 'Terms of delivery'],
]);
const MODES = Object.freeze([{ value: '', label: '—' }, { value: 'road', label: 'Road' }, { value: 'rail', label: 'Rail' }, { value: 'air', label: 'Air' }, { value: 'ship', label: 'Ship' }]);
const VEHICLES = Object.freeze([{ value: '', label: '—' }, { value: 'regular', label: 'Regular' }, { value: 'odc', label: 'Over-dimensional (ODC)' }]);

export default function DetailsPanel({ value, onChange, ordersLinked = false }) {
  const d = value ?? {};
  const text = key => d[key] ?? '';
  const field = ([key, label]) => (
    <Field key={key} label={label}><Input value={text(key)} onChange={e => onChange({ [key]: e.target.value })} /></Field>
  );
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-3">
      {!ordersLinked && (
        <>
          <Field label="Buyer's order no."><Input value={text('buyer_order_no')} onChange={e => onChange({ buyer_order_no: e.target.value })} /></Field>
          <Field label="Buyer's order date"><Input type="date" value={text('buyer_order_date')} onChange={e => onChange({ buyer_order_date: e.target.value })} /></Field>
        </>
      )}
      {TEXTS.slice(0, 2).map(field)}
      <div className="sm:col-span-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400">Dispatch</div>
      {TEXTS.slice(2, 5).map(field)}
      <Field label="Mode"><Select options={MODES} value={text('transport_mode')} onChange={e => onChange({ transport_mode: e.target.value })} /></Field>
      {field(TEXTS[5])}
      <Field label="Vehicle type"><Select options={VEHICLES} value={text('vehicle_type')} onChange={e => onChange({ vehicle_type: e.target.value })} /></Field>
      {field(TEXTS[6])}
      <Field label="LR/RR date"><Input type="date" value={text('lr_date')} onChange={e => onChange({ lr_date: e.target.value })} /></Field>
      <Field label="Distance (km)"><Input inputMode="numeric" value={d.distance_km ?? ''} onChange={e => onChange({ distance_km: e.target.value })} /></Field>
      {TEXTS.slice(7).map(field)}
    </div>
  );
}
