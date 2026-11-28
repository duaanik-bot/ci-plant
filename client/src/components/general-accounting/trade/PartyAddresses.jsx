// PartyAddresses: a party ledger's addresses, in its ledger form (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.5;
// plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 21). Props:
//
//   <PartyAddresses book={book} ledger={the saved ledger} canEdit={true} />
//
// GET /general-accounting/trade/addresses?book&ledger: the ledger's addresses (in use first), each with its own GSTIN and state, one the
// billing default and one the shipping default, and the GST state names for the picker. POST /general-accounting/trade/addresses adds one;
// PUT /general-accounting/trade/addresses/:id changes one or switches it off. A blank GSTIN takes the ledger's and a blank state the
// GSTIN's (the server's rule); marking a default takes it from the ledger's other addresses. A ledger linked to an ERP customer or vendor
// with no address yet is offered the ERP's details (`erp_suggestion`): they fill a new address's fields, unsaved, for a person to check and
// save — the ERP's record is never linked or changed. Each address saves on its own, apart from the ledger form's Save; each save is
// audited. An invoice copies the address it uses, so changing one here changes no document already made.
import { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, Field, Input, Select, useToast } from '../../ui.jsx';
import useNoAnswer from '../useNoAnswer.js';

const TEXTS = Object.freeze(['label', 'print_name', 'line1', 'line2', 'place', 'pin', 'state_code', 'gstin', 'phone', 'email']);
const BLANK = Object.freeze({ ...Object.fromEntries(TEXTS.map(k => [k, ''])), default_billing: false, default_shipping: false, active: true });
const formOf = a => ({
  ...BLANK, ...Object.fromEntries(TEXTS.map(k => [k, a?.[k] == null ? '' : String(a[k])])),
  default_billing: a?.default_billing === true, default_shipping: a?.default_shipping === true, active: a?.active !== false,
});
const bodyOf = f => ({ ...Object.fromEntries(TEXTS.map(k => [k, f[k].trim() === '' ? null : f[k].trim()])),
  default_billing: f.default_billing, default_shipping: f.default_shipping, active: f.active });

function AddressEditor({ value, states, isNew, onSave, onCancel }) {
  const [f, setF] = useState(value);
  const [busy, setBusy] = useState(false);
  const set = patch => setF(s => ({ ...s, ...patch }));
  const stateOptions = useMemo(() => [{ value: '', label: '— (from the GSTIN)' }, ...Object.keys(states ?? {}).sort().map(c => ({ value: c, label: `${c} · ${states[c]}` }))], [states]);
  const save = async () => { setBusy(true); try { await onSave(f); } finally { setBusy(false); } };
  const text = (key, label, more = {}) => (
    <Field label={label} className={more.wide ? 'sm:col-span-2' : ''}>
      <Input value={f[key]} inputMode={more.inputMode} onChange={e => set({ [key]: more.upper ? e.target.value.toUpperCase() : e.target.value })} />
    </Field>
  );
  return (
    <div className="rounded-2xl border border-[#0A84FF]/30 bg-[#0A84FF]/[0.03] px-3 py-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {text('label', 'Label (Head office, Plant 2…)')}
        {text('print_name', 'Name printed (blank: the ledger’s)')}
        {text('line1', 'Line 1', { wide: true })}
        {text('line2', 'Line 2', { wide: true })}
        {text('place', 'Place')}
        {text('pin', 'PIN', { inputMode: 'numeric' })}
        <Field label="State"><Select options={stateOptions} value={f.state_code} onChange={e => set({ state_code: e.target.value })} /></Field>
        {text('gstin', 'GSTIN (blank: the ledger’s, in its state)', { upper: true })}
        {text('phone', 'Phone', { inputMode: 'tel' })}
        {text('email', 'E-mail')}
        <Checkbox label="The billing address" checked={f.default_billing} onChange={e => set({ default_billing: e.target.checked })} />
        <Checkbox label="The shipping address" checked={f.default_shipping} onChange={e => set({ default_shipping: e.target.checked })} />
        {!isNew && <Checkbox label="In use (unticked: switched off, kept on the documents that used it)" checked={f.active} onChange={e => set({ active: e.target.checked })} />}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button size="sm" onClick={save} disabled={busy || !f.label.trim()}>{busy ? 'Saving…' : isNew ? 'Add the address' : 'Save the address'}</Button>
      </div>
    </div>
  );
}

export default function PartyAddresses({ book, ledger, canEdit = true }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [answer, setAnswer] = useState(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(null);    // { id: an address's, or null for a new one; value: the fields it starts from }
  const load = () => api.get(`/general-accounting/trade/addresses?${new URLSearchParams({ book: String(book.id), ledger: String(ledger.id) })}`)
    .then(a => { setAnswer(a); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { load(); }, [book.id, ledger.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const save = async f => {
    try {
      if (editing.id == null) await api.post('/general-accounting/trade/addresses', { book_id: book.id, ledger_id: ledger.id, ...bodyOf(f) });
      else await api.put(`/general-accounting/trade/addresses/${editing.id}`, bodyOf(f));
      toast.success(editing.id == null ? 'Address added' : 'Address saved');
      setEditing(null);
      await load();
    } catch (e) { noAnswer(e); }
  };

  const states = answer?.states ?? {};
  const addresses = answer?.addresses ?? [];
  const suggestion = answer?.erp_suggestion ?? null;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-xs font-semibold text-slate-500">Addresses</div>
        {canEdit && answer && editing == null && (
          <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
            onClick={() => setEditing({ id: null, value: formOf({ default_billing: addresses.length === 0, default_shipping: addresses.length === 0 }) })}>
            <Plus className="h-3.5 w-3.5" />Add an address
          </button>
        )}
      </div>
      {failed && <p className="text-xs text-slate-500">The addresses could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={load}>Retry</button></p>}
      {!answer && !failed && <p className="text-xs text-slate-400">Reading the addresses…</p>}
      {answer && addresses.length === 0 && editing == null && (
        <div className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-2 text-xs text-slate-600">
          No address yet. One can be added here, or from an invoice (Alt+C in its address picker).
          {canEdit && suggestion && (
            <button type="button" className="ml-2 font-semibold text-brand-600 hover:underline" onClick={() => setEditing({ id: null, value: formOf(suggestion) })}>
              Start from the ERP&apos;s details
            </button>
          )}
        </div>
      )}
      {editing && editing.id == null && <AddressEditor value={editing.value} states={states} isNew onSave={save} onCancel={() => setEditing(null)} />}
      {addresses.map(a => (editing?.id === a.id ? (
        <AddressEditor key={a.id} value={editing.value} states={states} onSave={save} onCancel={() => setEditing(null)} />
      ) : (
        <div key={a.id} className={`rounded-2xl border border-slate-200/80 px-3 py-2 text-sm ${a.active ? '' : 'opacity-60'}`}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                {a.label}
                {a.default_billing && <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10.5px] font-semibold text-blue-700">Billing</span>}
                {a.default_shipping && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">Shipping</span>}
                {!a.active && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">Switched off</span>}
              </div>
              <div className="text-xs text-slate-600">
                {[a.print_name, a.line1, a.line2, [a.place, a.pin].filter(Boolean).join(' '), a.state_code ? `${a.state_code} · ${states[a.state_code] ?? ''}` : null]
                  .filter(Boolean).join(', ')}
              </div>
              {a.gstin && <div className="text-[11px] text-slate-500">GSTIN {a.gstin}</div>}
            </div>
            {canEdit && editing == null && (
              <Button size="sm" variant="ghost" onClick={() => setEditing({ id: a.id, value: formOf(a) })}>Edit</Button>
            )}
          </div>
        </div>
      )))}
    </div>
  );
}
