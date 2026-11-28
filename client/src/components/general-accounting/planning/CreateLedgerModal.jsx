// CreateLedgerModal: a ledger made on the fly from wherever one is being picked (Tally's Alt+C, master design §5): its name, the group it
// sits under, and, under a party's group, the party's GST details (GSTIN, PAN, state, registration). A short form, so a modal; it opens
// over the form it was called from (layer="nested") and hands the new ledger back, picked, to the line that asked.
//
//   <CreateLedgerModal bookId={book.id} name="Gamma Stores" onClose={…} onCreated={ledger => …} />
//
// POST /general-accounting/ledgers (the module's own route, which takes the master's fields: ga-masters.js). The answer is the ledger's
// own columns; the picker's list wants its group's name and kinds too, which this form already holds from GET …/groups, so the ledger
// handed back carries them and the line can use it at once. A refusal is said under its field, and the form stays open.
//
// Keys: Enter walks the fields, Ctrl+A accepts, Esc closes (while a picker's list is open, Esc only shuts the list).
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { FieldError } from '../SetupParts.jsx';
import { groupOptions, renderGroupOption } from '../GroupForm.jsx';
import useFormWrite from '../useFormWrite.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaGroupChoices } from '../../../lib/general-accounting/setup.js';
import {
  GA_GST_REGISTRATIONS, gaGstinText, gaMasterWarnings, gaPanOfGstinText, gaStateOfGstinText,
} from '../../../lib/general-accounting/planning.js';
import KeyBar from '../shell/KeyBar.jsx';

const listOpen = () => Boolean(document.querySelector('[data-ci-overlay].glass'));

export default function CreateLedgerModal({ bookId, name: initialName = '', groupId = null, onClose, onCreated }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [groups, setGroups] = useState(null);
  const [states, setStates] = useState([]);
  const [form, setForm] = useState({ name: initialName, group_id: groupId, gstin: '', pan: '', state_code: '', gst_registration: '' });
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const body = useRef(null);

  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${bookId}/groups`).then(a => { if (live) setGroups(a.groups); }).catch(() => { if (live) setGroups([]); });
    api.get(`/general-accounting/books/${bookId}/planning-choices`).then(a => { if (live) setStates(a.states); }).catch(() => {});
    return () => { live = false; };
  }, [bookId]);

  const choices = useMemo(() => groupOptions(gaGroupChoices(groups ?? [])), [groups]);
  const group = (groups ?? []).find(g => g.id === form.group_id) ?? null;
  const party = Boolean(group?.is_party);
  const ready = form.name.trim() !== '' && form.group_id != null;
  const warnings = party ? gaMasterWarnings(form, { isParty: true }) : [];

  // A GSTIN typed in full fills a blank PAN and state, as the server would.
  const typeGstin = text => {
    const patch = { gstin: text };
    const pan = gaPanOfGstinText(text);
    const state = gaStateOfGstinText(text);
    if (pan && !form.pan.trim()) patch.pan = pan;
    if (state && !form.state_code) patch.state_code = state;
    set(patch);
  };

  const save = async () => {
    let made = null;
    const ok = await attempt(async () => {
      const text = v => (String(v ?? '').trim() === '' ? undefined : String(v).trim());
      const answer = await api.post('/general-accounting/ledgers', {
        book_id: bookId, group_id: form.group_id, name: form.name.trim(),
        ...(party ? { gstin: text(form.gstin) && gaGstinText(form.gstin), pan: text(form.pan)?.toUpperCase(), state_code: text(form.state_code),
          gst_registration: text(form.gst_registration) } : {}),
      });
      made = answer.ledger;
    });
    if (!ok || !made) return;
    toast.success(`Ledger ${made.name} created`);
    onCreated?.({ ...made, group_name: group?.name ?? '', is_party: party, is_bank_cash: Boolean(group?.is_bank_cash) });
  };

  const keys = [
    { key: 'Ctrl+A', label: 'Accept', inInputs: true, bar: true, when: () => ready, run: () => { save(); } },
    { key: 'Esc', label: 'Quit', inInputs: true, bar: true, when: () => !listOpen(), run: () => onClose?.() },
  ];
  useGaHotkeys(keys, { scope: 'Create a ledger' });

  // Enter walks the fields; on the last one it saves.
  const onKeyDown = e => {
    if (e.key === 'Escape' && listOpen()) { e.stopPropagation(); return; }
    if (e.key !== 'Enter' || e.defaultPrevented || e.shiftKey || e.ctrlKey || e.metaKey) return;
    const fields = Array.from(body.current?.querySelectorAll('input:not([type=hidden]):not([disabled])') ?? []);
    const at = fields.indexOf(e.target);
    if (at < 0) return;
    e.preventDefault();
    if (at === fields.length - 1) { if (ready) save(); } else fields[at + 1].focus();
  };

  return (
    <Modal open layer="nested" onClose={onClose} title="Create a ledger"
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>Create ledger</Button>
      </>}>
      <div ref={body} onKeyDown={onKeyDown} className="space-y-3">
        <Field label="Name" required>
          <Input autoFocus value={form.name} maxLength={255} onChange={e => set({ name: e.target.value })} />
          <FieldError>{problems.name}</FieldError>
        </Field>
        <Field label="Under group" required>
          <Select options={choices} value={form.group_id ?? ''} disabled={groups == null}
            placeholder={groups == null ? 'Loading groups…' : 'Choose a group…'} renderOption={renderGroupOption}
            onChange={e => set({ group_id: e.target.value === '' ? null : Number(e.target.value) })} />
          <FieldError>{problems.group_id}</FieldError>
        </Field>
        {party && (
          <div className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/50 p-3">
            <div className="mb-2 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Party details</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="GSTIN">
                <Input value={form.gstin} maxLength={15} placeholder="15 characters" className="font-mono uppercase" onChange={e => typeGstin(e.target.value)} />
                <FieldError>{problems.gstin}</FieldError>
              </Field>
              <Field label="PAN" hint="Left blank, it is the GSTIN's.">
                <Input value={form.pan} maxLength={10} className="font-mono uppercase" onChange={e => set({ pan: e.target.value })} />
                <FieldError>{problems.pan}</FieldError>
              </Field>
              <Field label="State">
                <Select options={states.map(s => ({ value: s.code, label: `${s.code} · ${s.name}`, search: `${s.code} ${s.name}` }))}
                  value={form.state_code} placeholder="Choose the state…" onChange={e => set({ state_code: e.target.value })} />
                <FieldError>{problems.state_code}</FieldError>
              </Field>
              <Field label="GST registration">
                <Select options={GA_GST_REGISTRATIONS.map(r => ({ value: r.key, label: r.label }))} value={form.gst_registration}
                  placeholder="Regular, if it has a GSTIN" onChange={e => set({ gst_registration: e.target.value })} />
                <FieldError>{problems.gst_registration}</FieldError>
              </Field>
            </div>
            {warnings.map(w => <p key={w} className="mt-2 text-xs text-amber-700">{w}</p>)}
          </div>
        )}
        <FieldError>{problems.form}</FieldError>
        <p className="text-[11px] text-[#86868B]">Credit terms, MSME, tags and default dimensions are on the ledger itself: Setup → Chart of Accounts → Edit.</p>
      </div>
    </Modal>
  );
}
