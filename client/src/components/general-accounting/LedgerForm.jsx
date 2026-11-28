// LedgerForm: adding a ledger, or editing one (spec §6.4, §8.1). Props:
//   { book, groups, ledger, groupId, isAdmin, onClose, onSaved, onFailed }
//
// ledger null is a new one (groupId, when given, is the group it was added from). The accountant (capability `ledger`) adds a ledger
// and changes its name, code, Tally name and notes; the admin alone changes where an existing ledger sits, whether it is switched
// on, whether hand-typed vouchers may use it ("system-only" is manual_entry off), and which customer or vendor it stands for. What
// the login cannot change is SHOWN as text, not offered and then refused (gaLedgerFields says which is which). A built-in ledger
// (Cash, Profit & Loss A/c) can be neither moved nor switched off, for anyone.
//
// POST /general-accounting/ledgers · PUT /general-accounting/ledgers/:id. An admin's edit sends the whole form; anyone else's sends only the text they may
// change (gaLedgerEditBody, final review M-7). The server compares only the fields it is given, so an admin's change made while the
// form was open is neither refused nor undone, and nothing is read again at save time.
//
// The party link is picked from the ERP's own customers or vendors (GET /customers, GET /vendors), which are read only once a kind is
// chosen. A party that has since been switched off stays on offer when it is the one linked (a former customer can have a balance).
// A ledger keeps the name it had in Tally, so its name and its party's may differ: that is said, and never refused.
//
// The save button hands back the promise of the write, so the shared Button holds it to one press; a refusal leaves the form open with
// what was typed, and the server's sentence under the field it names (useFormWrite).
//
// The ledger master (design 2026-11-20 §6.1, master design row B1, the Planning slice): GSTIN, PAN, state, GST registration, TDS rule,
// tax role, credit days and limit, MSME and Udyam, tags, report line, cash-flow class and default dimensions are LedgerMasterFields',
// which reads the ledger's master itself when the form opens. setup.js' two bodies carry the master's CHANGED fields (their `master`,
// planning.js gaMasterBody): nothing of the master is sent until it has been read, and a form sent back unchanged sends none of it, so
// a save never undoes a field someone else set meanwhile. The master's fields are the accountant's, like the name. A ledger may also stand
// for an employee (an HR person, GA_PARTY_KINDS), which, like any party link, is the admin's. The form is long, so it opens as a right
// drawer (master design §8 item 3).
//
// A saved party ledger also keeps its addresses here (own invoicing, plan 2026-11-23 Task 21: trade/PartyAddresses), each saved on its own,
// apart from this form's Save; a ledger linked to an ERP customer or vendor with none is offered the ERP's details as a first, unsaved one.
import { useMemo, useRef, useState } from 'react';
import { api } from '../../api.js';
import { Button, Checkbox, Field, Input, Select, Textarea, useToast } from '../ui.jsx';
import { FieldError, ReadOnlyFact } from './SetupParts.jsx';
import { LoadNotice } from './ReportParts.jsx';
import { groupOptions, renderGroupOption } from './GroupForm.jsx';
import useFormWrite from './useFormWrite.js';
import useParties from './useParties.js';
import Drawer from './shell/Drawer.jsx';
import EmployeePicker from './planning/EmployeePicker.jsx';
import LedgerMasterFields from './planning/LedgerMasterFields.jsx';
import PartyAddresses from './trade/PartyAddresses.jsx';
import {
  GA_PARTY_KINDS, gaGroupChoices, gaLedgerCreateBody, gaLedgerEditBody, gaLedgerFields, gaLedgerFormOf, gaPartyOptions, gaPartyText,
} from '../../lib/general-accounting/setup.js';

// The party kinds the form offers: no link, a customer, a vendor or an employee (setup.js, design §6.1).
const PARTY_KINDS = GA_PARTY_KINDS;

export default function LedgerForm({ book, groups, ledger = null, groupId = null, isAdmin, onClose, onSaved, onFailed }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [form, setForm] = useState(() => gaLedgerFormOf(ledger, { group_id: groupId }));
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const fields = gaLedgerFields(ledger, { isAdmin });
  const parties = useParties(fields.party ? form.party_type : '');
  // The master as the form holds it, and as it opened (for an existing ledger, once LedgerMasterFields has read it).
  const [master, setMaster] = useState(null);
  const masterStart = useRef(null);

  const groupChoices = useMemo(() => groupOptions(gaGroupChoices(groups)), [groups]);
  const partyOptions = useMemo(() => gaPartyOptions(form.party_type, parties.list, ledger), [form.party_type, parties.list, ledger]);
  const kindLabel = PARTY_KINDS.find(k => k.key === form.party_type)?.label ?? '';
  const isParty = Boolean((groups ?? []).find(g => g.id === form.group_id)?.is_party) || form.party_type !== '' || Boolean(ledger?.is_party);

  // The master as setup.js' bodies take it: as it stands and as it opened (a new ledger's opened as nothing). Until LedgerMasterFields has
  // read it, nothing of it is sent. A field that cannot be read stops the save under itself (useFormWrite).
  const masterOf = () => (master ? { form: master, start: ledger ? masterStart.current : null } : null);

  const linkMissing = fields.party && form.party_type !== '' && form.party_id === '';
  const ready = form.name.trim() !== '' && form.group_id != null && form.group_id !== '' && !linkMissing;

  const save = async () => {
    const done = await attempt(
      async () => {
        if (!ledger) return api.post('/general-accounting/ledgers', gaLedgerCreateBody(form, book.id, masterOf()));
        return api.put(`/general-accounting/ledgers/${ledger.id}`, gaLedgerEditBody(form, { isAdmin, master: masterOf() }));
      },
      { onFail: onFailed });
    if (!done) return;
    toast.success(ledger ? 'Ledger saved' : 'Ledger added');
    await onSaved();
  };

  return (
    <Drawer open width="lg" onClose={onClose} title={ledger ? `Alter ${ledger.name}` : 'Create a ledger'}
      subtitle={ledger ? `${book.name} · ${ledger.group_name ?? ''}` : book.name}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>{ledger ? 'Save' : 'Add ledger'}</Button>
      </>}>
      <div className="space-y-3">
        {ledger?.is_system && (
          <p className="rounded-xl bg-[#1D1D1F]/[0.04] px-3 py-2 text-sm text-slate-600">
            This ledger is built in. It can be renamed, but it can't be moved or switched off.
          </p>
        )}
        {ledger?.name_differs && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
            This ledger is called “{ledger.name}”, but its {ledger.party_type} is called “{ledger.party_name}” in the ERP. That is allowed: a ledger keeps the name it had in Tally.
          </p>
        )}

        <Field label="Name" required>
          <Input autoFocus value={form.name} maxLength={255} onChange={e => set({ name: e.target.value })} />
          <FieldError>{problems.name}</FieldError>
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Code">
            <Input value={form.code} maxLength={50} onChange={e => set({ code: e.target.value })} />
            <FieldError>{problems.code}</FieldError>
          </Field>
          <Field label="Tally name" hint="What Tally calls it, if that is different. The parallel run matches on it.">
            <Input value={form.tally_name} maxLength={255} onChange={e => set({ tally_name: e.target.value })} />
            <FieldError>{problems.tally_name}</FieldError>
          </Field>
        </div>

        {fields.group ? (
          <Field label="Group" required>
            <Select options={groupChoices} value={form.group_id ?? ''} placeholder="Choose a group…" renderOption={renderGroupOption}
              onChange={e => set({ group_id: e.target.value === '' ? null : Number(e.target.value) })} />
            <FieldError>{problems.group_id}</FieldError>
          </Field>
        ) : null}

        {fields.party && (
          <div>
            <span className="mb-1 block text-xs font-medium leading-snug text-slate-600">Linked to an ERP customer or vendor</span>
            <div className="flex flex-wrap items-center gap-2">
              <div role="radiogroup" aria-label="Linked to" className="inline-flex rounded-full border border-white/60 bg-[#1D1D1F]/[0.05] p-0.5">
                {PARTY_KINDS.map(kind => (
                  <button key={kind.key || 'none'} type="button" role="radio" aria-checked={form.party_type === kind.key}
                    onClick={() => { if (form.party_type !== kind.key) set({ party_type: kind.key, party_id: '' }); }}
                    className={`rounded-full px-3 py-1 text-xs font-semibold transition touch:min-h-[36px] ${form.party_type === kind.key
                      ? 'bg-white text-[#1D1D1F] shadow-[0_1px_4px_rgba(29,29,31,0.12)]' : 'text-[#6E6E73] hover:text-[#1D1D1F]'}`}>
                    {kind.label}
                  </button>
                ))}
              </div>
              {form.party_type === 'employee' && (
                <EmployeePicker bookId={book.id} value={form.party_id} onChange={id => set({ party_id: id })} />
              )}
              {form.party_type !== '' && form.party_type !== 'employee' && (
                <div className="min-w-[14rem] flex-1">
                  <Select options={partyOptions} value={form.party_id} disabled={parties.list == null}
                    placeholder={parties.list == null ? `Loading ${kindLabel.toLowerCase()}s…` : `Choose a ${kindLabel.toLowerCase()}…`}
                    renderOption={item => (
                      <span className="flex min-w-0 items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate font-medium">{item.label}</span>
                        <span className="shrink-0 text-[11px] font-normal text-slate-400">{item.hint}</span>
                      </span>
                    )}
                    onChange={e => set({ party_id: e.target.value === '' ? '' : Number(e.target.value) })} />
                </div>
              )}
            </div>
            <LoadNotice failed={parties.failed} shown={false} what={`the ${kindLabel.toLowerCase()}s, so none can be picked`} onRetry={parties.retry} />
            <FieldError>{problems.party_id || problems.party_type}</FieldError>
          </div>
        )}

        <Field label="Notes">
          <Textarea value={form.notes} maxLength={2000} onChange={e => set({ notes: e.target.value })} />
          <FieldError>{problems.notes}</FieldError>
        </Field>

        <LedgerMasterFields book={book} ledger={ledger} isParty={isParty} value={master} problems={problems}
          onChange={patch => setMaster(m => ({ ...m, ...patch }))}
          onLoaded={start => { masterStart.current = start; setMaster(start); }} />

        {ledger?.is_party ? <PartyAddresses book={book} ledger={ledger} />
          : isParty ? <p className="text-xs text-slate-500">A party&apos;s addresses are added here once the ledger is saved as a party&apos;s.</p> : null}

        {fields.active && (
          <div className="space-y-2">
            <Checkbox label="Active: it can be used in vouchers" checked={form.active} onChange={e => set({ active: e.target.checked })} />
            <FieldError>{problems.active}</FieldError>
          </div>
        )}
        {fields.systemOnly && (
          <div className="space-y-2">
            <Checkbox label="System-only: hand-typed vouchers can't use it" checked={!form.manual_entry} onChange={e => set({ manual_entry: !e.target.checked })} />
            <FieldError>{problems.manual_entry}</FieldError>
          </div>
        )}

        <FieldError>{problems.form}</FieldError>

        {ledger && (!fields.group || !fields.party || !fields.active || !fields.systemOnly) && (
          <div className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-3">
            <div className="mb-2 text-xs font-semibold text-slate-500">{isAdmin ? "Built in, so these can't be changed" : 'Only an Admin can change these'}</div>
            <div className="grid gap-3 sm:grid-cols-2">
              {!fields.group && <ReadOnlyFact label="Group">{ledger.group_name}</ReadOnlyFact>}
              {!fields.party && <ReadOnlyFact label="Linked to">{gaPartyText(ledger)}</ReadOnlyFact>}
              {!fields.active && <ReadOnlyFact label="Status">{ledger.active ? 'Active' : 'Switched off'}</ReadOnlyFact>}
              {!fields.systemOnly && <ReadOnlyFact label="System-only">{ledger.manual_entry ? 'No' : 'Yes'}</ReadOnlyFact>}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
