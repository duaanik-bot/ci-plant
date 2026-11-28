// Planning › Dimensions (design 2026-11-20 §8.1): the book's dimensions — departments, branches, projects, sites, product lines, cost
// centres — and their values, a tree, each value with the login it belongs to (a department head). Props: { book, can }.
//
// GET /general-accounting/books/:id/dimensions (every dimension with its values). The dimensions are a list on the left; the one picked
// shows its values on the right, in tree order. Creating and altering are the `ledger` capability's (the chart of accounts'), in short
// modals (master design §8 items 3 and 7): POST …/dimensions, PUT /general-accounting/dimensions/:id, POST /general-accounting/dimensions/:id/values,
// PUT /general-accounting/dimension-values/:id. A dimension or a value is never deleted: it is switched off, which keeps what is already
// tagged with it and takes no new tags. A department head's grant sees only their own values, and changes nothing here.
//
// Keys: Alt+C creates a dimension (Tally's create-a-master), Alt+V adds a value to the dimension on screen; in a form Ctrl+A accepts and
// Esc closes.
import { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { Chip, FieldError } from '../SetupParts.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useFormWrite from '../useFormWrite.js';
import usePlanningRead from './usePlanningRead.js';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaUnsorted } from '../../../lib/general-accounting/reports.js';
import {
  GA_DIMENSION_KINDS, GA_NATURES, gaCodeFromName, gaDimensionKindLabel, gaNatureLabel, gaValueTree,
} from '../../../lib/general-accounting/planning.js';

// While a picker's list is open, Esc only shuts the list: the dialog under it stays (as in the voucher form).
const keepListEsc = e => { if (e.key === 'Escape' && document.querySelector('[data-ci-overlay].glass')) e.stopPropagation(); };

export default function DimensionsTab({ book, can }) {
  const read = usePlanningRead(`/general-accounting/books/${book.id}/dimensions`);
  const dimensions = read.data?.dimensions ?? null;
  const mayEdit = can('ledger') && read.data?.scoped !== true;
  const [pick, setPick] = useState(null);
  const [dimForm, setDimForm] = useState(null);       // {} to create, { dimension } to alter
  const [valueForm, setValueForm] = useState(null);   // { dimension } to add, { dimension, value } to alter
  const selected = (dimensions ?? []).find(d => d.id === pick) ?? (dimensions ?? [])[0] ?? null;
  const rows = useMemo(() => gaValueTree(selected?.values ?? []), [selected]);
  const formOpen = Boolean(dimForm || valueForm);

  const keys = [
    mayEdit && { key: 'Alt+C', label: 'Create a dimension', rail: true, when: () => !formOpen, run: () => setDimForm({}) },
    mayEdit && selected && { key: 'Alt+V', label: `Add a ${selected.name} value`, rail: true, when: () => !formOpen, run: () => setValueForm({ dimension: selected }) },
    mayEdit && selected && { key: '', label: `Alter ${selected.name}`, rail: true, run: () => setDimForm({ dimension: selected }) },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Dimensions' });

  const saved = async () => { setDimForm(null); setValueForm(null); await read.reload(); };

  const columns = gaUnsorted([
    { key: 'name', label: 'Value', card: 'title', export: r => `${'  '.repeat(r.depth)}${r.name}`,
      render: r => <span className="block break-words" style={{ paddingLeft: `${r.depth * 1.25}rem` }}>{r.name}</span> },
    { key: 'code', label: 'Code', card: 'detail', render: r => <span className="font-mono text-xs">{r.code}</span> },
    { key: 'owner_name', label: 'Belongs to', card: 'subtitle', render: r => r.owner_name || '' },
    { key: 'active', label: 'Status', card: 'detail', export: r => (r.active ? 'Active' : 'Switched off'),
      render: r => (r.active ? <Chip tone="good">Active</Chip> : <Chip tone="muted">Switched off</Chip>) },
    { key: '_actions', label: '', card: 'actions', render: r => (mayEdit
      ? <div className="flex justify-end"><Button size="sm" variant="secondary" onClick={() => setValueForm({ dimension: selected, value: r })}>Alter</Button></div> : null) },
  ]);

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_12.5rem]">
      <div className="min-w-0">
        <LoadNotice failed={read.failed} shown={Boolean(dimensions)} what="the dimensions" onRetry={read.reload} />
        {dimensions && dimensions.length === 0 && (
          <div className="ci-form-panel max-w-2xl">
            <p className="text-sm text-slate-600">
              {read.data?.scoped ? 'None of this book’s dimensions holds one of your departments.' : 'This book has no dimensions yet. A dimension tags each voucher line — the department that spent it, the project it was for — so budgets and reports can be read by it.'}
            </p>
            {mayEdit && <Button className="mt-3" onClick={() => setDimForm({})}><Plus size={14} /> Create the first dimension</Button>}
          </div>
        )}
        {dimensions && dimensions.length > 0 && (
          <div className="grid gap-4 md:grid-cols-[16rem_minmax(0,1fr)]">
            <nav className="flex flex-col gap-1.5" aria-label="Dimensions">
              {dimensions.map(d => (
                <button key={d.id} type="button" onClick={() => setPick(d.id)} aria-current={selected?.id === d.id}
                  className={`rounded-2xl border px-3 py-2.5 text-left transition ${selected?.id === d.id
                    ? 'border-[#0A84FF]/30 bg-[#E1EFFF]/70 shadow-[0_2px_10px_rgba(10,132,255,0.10)]' : 'border-[#1D1D1F]/[0.06] bg-white/60 hover:bg-white'}`}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-[#1D1D1F]">{d.name}</span>
                    <span className="font-mono text-[10px] text-slate-400">{d.code}</span>
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {gaDimensionKindLabel(d.kind)} · {d.values.length} {d.values.length === 1 ? 'value' : 'values'}
                    {d.active ? '' : ' · switched off'}
                  </span>
                </button>
              ))}
            </nav>
            {selected && (
              <section className="min-w-0">
                <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-base font-bold text-[#1D1D1F]">{selected.name}</h3>
                    <p className="text-xs text-slate-500">
                      {gaDimensionKindLabel(selected.kind)} · code {selected.code}
                      {selected.required_on.length ? ` · asked for on ${selected.required_on.map(gaNatureLabel).join(' and ').toLowerCase()} lines` : ' · asked for on no line (always optional)'}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {mayEdit && <Button size="sm" variant="secondary" onClick={() => setDimForm({ dimension: selected })}>Alter</Button>}
                    {mayEdit && <Button size="sm" onClick={() => setValueForm({ dimension: selected })}><Plus size={14} /> Add a value</Button>}
                  </div>
                </div>
                <DataTable rows={rows} columns={columns} serialNumber={false} getRowId={r => r.id}
                  rowClass={r => (r.active ? '' : 'opacity-60')}
                  empty={`${selected.name} has no values yet.${mayEdit ? ' Add the first.' : ''}`} />
              </section>
            )}
          </div>
        )}
      </div>
      <ActionRail bindings={keys} title="Dimensions" />
      {dimForm && <DimensionForm book={book} dimension={dimForm.dimension ?? null} onClose={() => setDimForm(null)} onSaved={saved} onFailed={read.reload} />}
      {valueForm && (
        <ValueForm book={book} dimension={valueForm.dimension} value={valueForm.value ?? null} onClose={() => setValueForm(null)} onSaved={saved} onFailed={read.reload} />
      )}
    </div>
  );
}

// A dimension: its name, code, kind, the natures of ledger it is asked for on, its place, whether it is switched on.
function DimensionForm({ book, dimension, onClose, onSaved, onFailed }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [form, setForm] = useState(() => ({
    name: dimension?.name ?? '', code: dimension?.code ?? '', kind: dimension?.kind ?? 'department',
    required_on: dimension?.required_on ?? [], active: dimension?.active !== false, sort: dimension?.sort ?? '',
  }));
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const ready = form.name.trim() !== '';
  const save = async () => {
    const body = { name: form.name, code: form.code.trim() === '' ? undefined : form.code, kind: form.kind, required_on: form.required_on };
    if (dimension) Object.assign(body, { active: form.active, ...(form.sort !== '' && Number.isInteger(Number(form.sort)) ? { sort: Number(form.sort) } : {}) });
    const ok = await attempt(() => (dimension ? api.put(`/general-accounting/dimensions/${dimension.id}`, body)
      : api.post(`/general-accounting/books/${book.id}/dimensions`, body)), { onFail: onFailed });
    if (!ok) return;
    toast.success(dimension ? 'Dimension saved' : 'Dimension created');
    await onSaved();
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready, run: () => { save(); } },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay].glass'), run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'Dimension' });
  const natureToggle = key => set({ required_on: form.required_on.includes(key) ? form.required_on.filter(n => n !== key) : [...form.required_on, key] });

  return (
    <Modal open onClose={onClose} title={dimension ? `Alter ${dimension.name}` : 'Create a dimension'}
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>{dimension ? 'Save' : 'Create'}</Button>
      </>}>
      <div className="space-y-3" onKeyDown={keepListEsc}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <Field label="Name" required>
            <Input autoFocus value={form.name} maxLength={100} placeholder="Department" onChange={e => set({ name: e.target.value })} />
            <FieldError>{problems.name}</FieldError>
          </Field>
          <Field label="Code" hint="Capitals, digits, _">
            <Input value={form.code} maxLength={20} className="font-mono uppercase" placeholder={form.name ? gaCodeFromName(form.name) : 'DEPT'}
              onChange={e => set({ code: e.target.value })} />
            <FieldError>{problems.code}</FieldError>
          </Field>
        </div>
        <Field label="Kind">
          <Select options={GA_DIMENSION_KINDS.map(k => ({ value: k.key, label: k.label }))} value={form.kind} onChange={e => set({ kind: e.target.value || 'custom' })} />
          <FieldError>{problems.kind}</FieldError>
        </Field>
        <div>
          <span className="mb-1 block text-xs font-medium leading-snug text-slate-600">Asked for on lines of</span>
          <div className="flex flex-wrap gap-4">
            {GA_NATURES.map(n => <Checkbox key={n.key} label={n.label} checked={form.required_on.includes(n.key)} onChange={() => natureToggle(n.key)} />)}
          </div>
          <p className="mt-1 text-[11px] text-slate-500">A line of such a ledger without it is saved all the same, with a warning: nothing is ever refused for a missing tag.</p>
          <FieldError>{problems.required_on}</FieldError>
        </div>
        {dimension && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Order" hint="Lower comes first">
              <Input value={form.sort} inputMode="numeric" onChange={e => set({ sort: e.target.value })} />
              <FieldError>{problems.sort}</FieldError>
            </Field>
            <div className="pt-6"><Checkbox label="Active: lines can be tagged with it" checked={form.active} onChange={e => set({ active: e.target.checked })} /></div>
          </div>
        )}
        <FieldError>{problems.form}</FieldError>
      </div>
    </Modal>
  );
}

// A value of a dimension: its name, code, the value it sits under, the login it belongs to, notes, whether it is switched on.
function ValueForm({ book, dimension, value, onClose, onSaved, onFailed }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [people, setPeople] = useState(null);
  const [form, setForm] = useState(() => ({
    name: value?.name ?? '', code: value?.code ?? '', parent_id: value?.parent_id ?? '', owner_user_id: value?.owner_user_id ?? '',
    notes: value?.notes ?? '', active: value?.active !== false,
  }));
  const set = patch => setForm(f => ({ ...f, ...patch }));
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${book.id}/people`).then(a => { if (live) setPeople(a.people); }).catch(() => { if (live) setPeople([]); });
    return () => { live = false; };
  }, [book.id]);
  const parents = (dimension.values ?? []).filter(v => v.id !== value?.id).map(v => ({ value: v.id, label: v.name, search: `${v.name} ${v.code}` }));
  const owners = (people ?? []).map(p => ({ value: p.user_id, label: p.name, hint: p.title || p.roles.join(', '), search: p.name }));
  const ready = form.name.trim() !== '';
  const save = async () => {
    const body = {
      name: form.name, code: form.code.trim() === '' ? undefined : form.code, parent_id: form.parent_id === '' ? null : form.parent_id,
      owner_user_id: form.owner_user_id === '' ? null : form.owner_user_id, notes: form.notes,
      ...(value ? { active: form.active } : {}),
    };
    if (value && body.code === undefined) delete body.code;
    const ok = await attempt(() => (value ? api.put(`/general-accounting/dimension-values/${value.id}`, body)
      : api.post(`/general-accounting/dimensions/${dimension.id}/values`, body)), { onFail: onFailed });
    if (!ok) return;
    toast.success(value ? `${dimension.name} saved` : `${dimension.name} added`);
    await onSaved();
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready, run: () => { save(); } },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay].glass'), run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'Dimension value' });

  return (
    <Modal open onClose={onClose} title={value ? `Alter ${value.name}` : `Add a ${dimension.name}`}
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>{value ? 'Save' : 'Add'}</Button>
      </>}>
      <div className="space-y-3" onKeyDown={keepListEsc}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <Field label="Name" required>
            <Input autoFocus value={form.name} maxLength={100} onChange={e => set({ name: e.target.value })} />
            <FieldError>{problems.name}</FieldError>
          </Field>
          <Field label="Code">
            <Input value={form.code} maxLength={30} className="font-mono uppercase" placeholder={form.name ? gaCodeFromName(form.name, 30) : ''}
              onChange={e => set({ code: e.target.value })} />
            <FieldError>{problems.code}</FieldError>
          </Field>
        </div>
        <Field label="Sits under" hint="Its parent, for a tree (Printing › Offset)">
          <Select options={parents} value={form.parent_id} placeholder="At the top" onChange={e => set({ parent_id: e.target.value === '' ? '' : Number(e.target.value) })} />
          <FieldError>{problems.parent_id}</FieldError>
        </Field>
        <Field label="Belongs to" hint="The department head who answers for it">
          <Select options={owners} value={form.owner_user_id} disabled={people == null} placeholder={people == null ? 'Loading…' : 'Nobody'}
            renderOption={item => (
              <span className="flex min-w-0 items-baseline justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{item.label}</span>
                <span className="shrink-0 text-[11px] font-normal text-slate-400">{item.hint}</span>
              </span>
            )}
            onChange={e => set({ owner_user_id: e.target.value === '' ? '' : Number(e.target.value) })} />
          <FieldError>{problems.owner_user_id}</FieldError>
        </Field>
        <Field label="Notes">
          <Textarea value={form.notes} maxLength={2000} onChange={e => set({ notes: e.target.value })} />
          <FieldError>{problems.notes}</FieldError>
        </Field>
        {value && <Checkbox label="Active: lines can be tagged with it" checked={form.active} onChange={e => set({ active: e.target.checked })} />}
        <FieldError>{problems.form}</FieldError>
      </div>
    </Modal>
  );
}
