// AddressPicker: a document's bill-to, ship-to or supplier address (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.5;
// plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 19). Props:
//
//   <AddressPicker bookId={book.id} ledgerId={party.id} addresses={ctx.party.addresses} value={state.bill_to} states={ctx.states}
//     label="Bill to" onChange={address => …} onAdded={address => …} />
//
// One of the party's addresses is picked and COPIED onto the document: its lines, place, PIN, state and GSTIN can be changed there for this
// document only, and the party's address stays as it is. Alt+C, with the keyboard in the picker, adds an address to the party on the spot
// (POST /general-accounting/trade/addresses) and picks it. `onAdded` lets the form list it at once, before its context is read again.
import { useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Checkbox, Field, Input, Select } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';

// An address of the party as a document carries it: its fields copied, its id kept so the document says which one it came from.
export const gaAddressCopy = a => (a ? {
  address_id: a.id ?? a.address_id ?? null, name: a.print_name ?? a.name ?? '', line1: a.line1 ?? '', line2: a.line2 ?? '', place: a.place ?? '', pin: a.pin ?? '',
  state_code: a.state_code ?? '', gstin: a.gstin ?? '',
} : null);
const BLANK = { label: '', print_name: '', line1: '', line2: '', place: '', pin: '', state_code: '', gstin: '', default_billing: false, default_shipping: false };
const stateOptionsOf = states => [{ value: '', label: '—' }, ...Object.keys(states ?? {}).sort().map(c => ({ value: c, label: `${c} · ${states[c]}` }))];

// An address on a document, its fields typed in place: lines, place, PIN, state and (`gstin`) its GSTIN. The dispatch-from of a sale, which
// is no party's address, is kept with these alone.
export function AddressFields({ value, states = {}, onChange, gstin = true }) {
  const a = value ?? gaAddressCopy({});
  const set = patch => onChange?.({ ...a, ...patch });
  const stateOptions = useMemo(() => stateOptionsOf(states), [states]);
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-6">
      <Input aria-label="Address line 1" className="sm:col-span-3" value={a.line1} onChange={e => set({ line1: e.target.value })} placeholder="Address line 1" />
      <Input aria-label="Address line 2" className="sm:col-span-3" value={a.line2} onChange={e => set({ line2: e.target.value })} placeholder="Line 2" />
      <Input aria-label="Place" className="sm:col-span-2" value={a.place} onChange={e => set({ place: e.target.value })} placeholder="Place" />
      <Input aria-label="PIN" className="sm:col-span-1" value={a.pin} inputMode="numeric" onChange={e => set({ pin: e.target.value })} placeholder="PIN" />
      <div className="sm:col-span-3"><Select aria-label="State" options={stateOptions} value={a.state_code ?? ''} onChange={e => set({ state_code: e.target.value })} /></div>
      {gstin && <Input aria-label="GSTIN" className="sm:col-span-3" value={a.gstin} onChange={e => set({ gstin: e.target.value.toUpperCase() })} placeholder="GSTIN (blank: the party's)" />}
      <p className="self-center text-[11px] text-slate-400 sm:col-span-3">Changed here for this document only.</p>
    </div>
  );
}

export default function AddressPicker({ bookId, ledgerId, addresses = [], value = null, states = {}, label = 'Address', onChange, onAdded, disabled = false }) {
  const noAnswer = useNoAnswer();
  const wrap = useRef(null);
  const [adding, setAdding] = useState(null);
  const [busy, setBusy] = useState(false);
  useGaHotkeys([{
    key: 'Alt+C', label: 'Add an address', inInputs: true, run: () => setAdding({ ...BLANK }),
    when: () => !disabled && ledgerId != null && adding == null && Boolean(wrap.current?.contains(document.activeElement)),
  }], { scope: 'Address picker' });
  const options = useMemo(() => [{ value: '', label: '—' }, ...addresses.map(a => ({
    value: String(a.id), label: `${a.label}${a.place ? ` · ${a.place}` : ''}${a.default_billing ? ' (billing)' : a.default_shipping ? ' (shipping)' : ''}`,
    search: [a.label, a.print_name, a.line1, a.place, a.pin, a.gstin].filter(Boolean).join(' '),
  }))], [addresses]);
  const stateOptions = useMemo(() => stateOptionsOf(states), [states]);
  const pick = e => {
    const a = addresses.find(x => String(x.id) === e.target.value);
    onChange?.(a ? gaAddressCopy(a) : null);
  };
  const save = async () => {
    setBusy(true);
    try {
      const { address } = await api.post('/general-accounting/trade/addresses', { book_id: bookId, ledger_id: ledgerId, ...adding });
      onAdded?.(address);
      onChange?.(gaAddressCopy(address));
      setAdding(null);
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const a = value;
  return (
    <div ref={wrap} className="rounded-2xl border border-slate-200/80 px-3 py-2">
      <div className="flex items-end gap-2">
        <Field label={`${label} (Alt+C: a new one)`} className="flex-1">
          <Select options={options} value={a?.address_id != null ? String(a.address_id) : ''} onChange={pick} disabled={disabled || ledgerId == null} data-af="address"
            placeholder={ledgerId == null ? 'Choose the party first' : addresses.length ? 'Choose an address…' : 'No address yet: Alt+C adds one'} />
        </Field>
      </div>
      {a && <AddressFields value={a} states={states} onChange={onChange} />}
      {adding && (
        <Modal open onClose={() => setAdding(null)} title={`A new address — ${label}`}
          footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
            <Button onClick={save} disabled={busy || !adding.label.trim()}>{busy ? 'Saving…' : 'Add the address'}</Button></div>}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Label"><Input autoFocus value={adding.label} onChange={e => setAdding(s => ({ ...s, label: e.target.value }))} placeholder="Head office, Plant 2…" /></Field>
            <Field label="Name printed"><Input value={adding.print_name} onChange={e => setAdding(s => ({ ...s, print_name: e.target.value }))} /></Field>
            <Field label="Line 1"><Input value={adding.line1} onChange={e => setAdding(s => ({ ...s, line1: e.target.value }))} /></Field>
            <Field label="Line 2"><Input value={adding.line2} onChange={e => setAdding(s => ({ ...s, line2: e.target.value }))} /></Field>
            <Field label="Place"><Input value={adding.place} onChange={e => setAdding(s => ({ ...s, place: e.target.value }))} /></Field>
            <Field label="PIN"><Input value={adding.pin} inputMode="numeric" onChange={e => setAdding(s => ({ ...s, pin: e.target.value }))} /></Field>
            <Field label="State"><Select options={stateOptions} value={adding.state_code} onChange={e => setAdding(s => ({ ...s, state_code: e.target.value }))} /></Field>
            <Field label="GSTIN (blank: the ledger's, in its state)"><Input value={adding.gstin} onChange={e => setAdding(s => ({ ...s, gstin: e.target.value.toUpperCase() }))} /></Field>
            <Checkbox label="The billing address" checked={adding.default_billing} onChange={e => setAdding(s => ({ ...s, default_billing: e.target.checked }))} />
            <Checkbox label="The shipping address" checked={adding.default_shipping} onChange={e => setAdding(s => ({ ...s, default_shipping: e.target.checked }))} />
          </div>
        </Modal>
      )}
    </div>
  );
}
