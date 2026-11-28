// RecurringForm: a recurring entry, made or altered (design 2026-11-20 §8.1; master design row B31): its name and voucher type, its lines
// (ledger, debit or credit, a line narration, the line's dimensions, which start from the ledger's defaults), its narration and reference
// (which may say {month}, {date} and {year}: filled in for each run), and its schedule — how often, on which day of the month (31 is
// always the last day), from when, until when — and whether each run makes a draft or submits it. The days it will run on next are shown
// as the schedule is typed (planning.js gaScheduleDates). A long form, so a right drawer (master design §8 item 3).
//
//   <RecurringForm book={book} recurring={null | row} onClose={…} onSaved={…} />
//
// POST /general-accounting/books/:id/recurring · PUT /general-accounting/recurring/:id. The server checks the template as the voucher it
// will make: balanced, its type's shape, no bill details, ledgers that take typed entries; the dimensions a line lacks come back as
// warnings and are said here, never a refusal. Keys: Ctrl+A accepts, Esc closes.
import { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select, useToast } from '../../ui.jsx';
import { FieldError } from '../SetupParts.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import useFormWrite from '../useFormWrite.js';
import Drawer from '../shell/Drawer.jsx';
import DimsPicker from './DimsPicker.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import useVoucherAids from './useVoucherAids.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaAmountText, gaDateText, gaParseAmountText, gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import {
  GA_FREQUENCIES, GA_RECURRING_TYPES, GA_RUN_MODES, gaDimsAsked, gaDimsForApi, gaRunText, gaScheduleDates, gaWithDefaultDims,
} from '../../../lib/general-accounting/planning.js';

let seed = 0;
const lineOf = (l = {}) => ({
  key: ++seed, ledger_id: l.ledger_id ?? null, debit: gaAmountText(l.debit_paise ?? 0), credit: gaAmountText(l.credit_paise ?? 0),
  narration: l.narration ?? '', dims: gaDimsForApi(l.dims),
});
const keepListEsc = e => { if (e.key === 'Escape' && document.querySelector('[data-ci-overlay].glass')) e.stopPropagation(); };

export default function RecurringForm({ book, recurring = null, onClose, onSaved }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const { ledgers } = useBookLedgers(book.id);
  const aids = useVoucherAids(book.id, {});
  const [form, setForm] = useState(() => ({
    name: recurring?.name ?? '', voucher_type: recurring?.voucher_type ?? 'journal',
    narration: recurring?.template?.narration ?? '', reference: recurring?.template?.reference ?? '',
    frequency: recurring?.frequency ?? 'monthly', day_of_month: String(recurring?.day_of_month ?? 1),
    start_on: recurring?.start_on ?? '', end_on: recurring?.end_on ?? '', run_mode: recurring?.run_mode ?? 'draft',
  }));
  const [lines, setLines] = useState(() => {
    const have = (recurring?.template?.lines ?? []).map(lineOf);
    while (have.length < 2) have.push(lineOf());
    return have;
  });
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const editLine = (key, patch) => setLines(ls => ls.map(l => (l.key === key ? { ...l, ...patch } : l)));

  const parsed = lines.map(l => ({ ...l, d: gaParseAmountText(l.debit), c: gaParseAmountText(l.credit) }));
  const debits = parsed.reduce((s, l) => s + l.d.paise, 0);
  const credits = parsed.reduce((s, l) => s + l.c.paise, 0);
  const day = Number(form.day_of_month);
  const schedule = { frequency: form.frequency, day_of_month: Number.isInteger(day) ? day : 0, start_on: form.start_on, end_on: form.end_on || null };
  const upcoming = useMemo(() => gaScheduleDates(schedule, { from: recurring?.next_run_on ?? null, max: 3 }),
    [form.frequency, form.day_of_month, form.start_on, form.end_on, recurring?.next_run_on]); // eslint-disable-line react-hooks/exhaustive-deps
  const ready = form.name.trim() !== '' && form.start_on !== '' && debits > 0 && debits === credits && !parsed.some(l => l.d.error || l.c.error);

  const save = async () => {
    const body = {
      name: form.name, voucher_type: form.voucher_type, frequency: form.frequency, day_of_month: day, start_on: form.start_on,
      end_on: form.end_on || null, run_mode: form.run_mode,
      template: {
        narration: form.narration, reference: form.reference,
        lines: parsed.filter(l => l.ledger_id != null || l.d.paise || l.c.paise)
          .map(l => ({ ledger_id: l.ledger_id, debit_paise: l.d.paise, credit_paise: l.c.paise, narration: l.narration || null, dims: gaDimsForApi(l.dims) })),
      },
    };
    if (recurring) delete body.voucher_type;
    let answer = null;
    const ok = await attempt(async () => {
      answer = recurring ? await api.put(`/general-accounting/recurring/${recurring.id}`, body) : await api.post(`/general-accounting/books/${book.id}/recurring`, body);
    });
    if (!ok) return;
    toast.success(recurring ? 'Recurring entry saved' : `${answer.recurring.name} set up: next run ${gaDateText(answer.recurring.next_run_on)}`);
    // What its lines lack (a department, say) is said, and never stops it: every run would carry the same gap.
    if (answer.warnings?.length) toast.info?.(`${answer.warnings[0].message}${answer.warnings.length > 1 ? ` (and ${answer.warnings.length - 1} more)` : ''}`);
    await onSaved(answer.recurring);
  };

  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready, run: () => { save(); } },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay].glass'), run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'Recurring entry' });

  const pick = (key, id) => {
    const defaults = id == null ? null : aids.masters.get(id)?.default_dims;
    setLines(ls => ls.map(l => (l.key === key ? { ...l, ledger_id: id, dims: gaWithDefaultDims(l.dims, defaults, aids.dimensions) } : l)));
  };
  const typeOptions = GA_RECURRING_TYPES.map(t => ({ value: t, label: gaTypeLabel(t) }));

  return (
    <Drawer open width="xl" onClose={onClose} title={recurring ? `Alter ${recurring.name}` : 'A new recurring entry'}
      subtitle={`${book.name} · each run makes its ${gaTypeLabel(form.voucher_type).toLowerCase()} through the normal approval`}
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>{recurring ? 'Save' : 'Set it up'}</Button>
      </>}>
      <div className="space-y-4" onKeyDown={keepListEsc}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <Field label="Name" required>
            <Input autoFocus value={form.name} maxLength={100} placeholder="Office rent" onChange={e => set({ name: e.target.value })} />
            <FieldError>{problems.name}</FieldError>
          </Field>
          <Field label="Voucher">
            {recurring ? <p className="pt-2 text-sm font-semibold">{gaTypeLabel(form.voucher_type)}</p>
              : <Select options={typeOptions} value={form.voucher_type} onChange={e => set({ voucher_type: e.target.value || 'journal' })} />}
          </Field>
        </div>

        <div>
          <div className="mb-1 grid grid-cols-[minmax(0,1fr)_8rem_8rem_2rem] gap-2 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">
            <span>Particulars</span><span className="text-right">Debit ₹</span><span className="text-right">Credit ₹</span><span />
          </div>
          <div className="divide-y divide-[#1D1D1F]/[0.06]">
            {parsed.map((l, i) => {
              const nature = l.ledger_id != null ? aids.masters.get(l.ledger_id)?.nature : null;
              const asked = nature ? new Set(gaDimsAsked(aids.dimensions, nature).map(d => d.id)) : null;
              return (
                <div key={l.key} className="py-2">
                  <div className="grid grid-cols-[minmax(0,1fr)_8rem_8rem_2rem] items-start gap-2">
                    <LedgerPicker bookId={book.id} ledgers={ledgers} manualOnly value={l.ledger_id} aria-label={`Line ${i + 1} ledger`} onChange={id => pick(l.key, id)} />
                    {['debit', 'credit'].map(side => (
                      <div key={side}>
                        <Input value={l[side]} inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} ${side}`}
                          className={`text-right tabular-nums ${l[side === 'debit' ? 'd' : 'c'].error ? '!border-red-400 !ring-2 !ring-red-200' : ''}`}
                          onChange={e => editLine(l.key, side === 'debit' ? { debit: e.target.value, ...(e.target.value ? { credit: '' } : {}) } : { credit: e.target.value, ...(e.target.value ? { debit: '' } : {}) })} />
                        {l[side === 'debit' ? 'd' : 'c'].error && <span className="block text-[10px] text-red-600">{l[side === 'debit' ? 'd' : 'c'].error}</span>}
                      </div>
                    ))}
                    <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 2} onClick={() => setLines(ls => ls.filter(x => x.key !== l.key))}
                      className="mt-1.5 flex h-7 w-7 items-center justify-center rounded-full text-[#86868B] hover:bg-red-50 hover:text-red-600 disabled:opacity-30"><X size={14} /></button>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2">
                    <div className="min-w-[12rem] flex-1">
                      <Input value={l.narration} placeholder="Line narration (optional)" className="!h-9 text-xs" onChange={e => editLine(l.key, { narration: e.target.value })} />
                    </div>
                    <DimsPicker dimensions={aids.dimensions} dims={l.dims} asked={asked} lineKey={l.key} label={String(i + 1)} onChange={dims => editLine(l.key, { dims })} />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-sm">
            <Button size="sm" variant="ghost" onClick={() => setLines(ls => [...ls, lineOf()])}><Plus size={14} /> Add line</Button>
            <span className={`font-semibold tabular-nums ${debits === credits ? 'text-emerald-600' : 'text-red-600'}`}>
              Dr {gaFormatINR(debits)} · Cr {gaFormatINR(credits)}{debits !== credits ? ` · difference ${gaFormatINR(Math.abs(debits - credits))}` : ''}
            </span>
          </div>
          <FieldError>{problems.lines || problems.template}</FieldError>
        </div>

        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
          <Field label="Narration" hint="{month}, {date} and {year} are filled in for each run">
            <Input value={form.narration} maxLength={2000} placeholder="Office rent for {month}" onChange={e => set({ narration: e.target.value })} />
            {form.narration && upcoming[0] && <span className="mt-0.5 block text-[11px] text-slate-500">First run reads: {gaRunText(form.narration, upcoming[0])}</span>}
            <FieldError>{problems.narration}</FieldError>
          </Field>
          <Field label="Reference">
            <Input value={form.reference} maxLength={255} onChange={e => set({ reference: e.target.value })} />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Recurs">
            <Select options={GA_FREQUENCIES.map(f => ({ value: f.key, label: f.label }))} value={form.frequency} onChange={e => set({ frequency: e.target.value || 'monthly' })} />
            <FieldError>{problems.frequency}</FieldError>
          </Field>
          <Field label="On day" hint="31 is the month's last day">
            <Input value={form.day_of_month} inputMode="numeric" className="w-24" onChange={e => set({ day_of_month: e.target.value })} />
            <FieldError>{problems.day_of_month}</FieldError>
          </Field>
          <Field label="Each run">
            <Select options={GA_RUN_MODES.map(m => ({ value: m.key, label: m.label, hint: m.note }))} value={form.run_mode} onChange={e => set({ run_mode: e.target.value || 'draft' })} />
          </Field>
          <Field label="From" required>
            <Input type="date" value={form.start_on} onChange={e => set({ start_on: e.target.value })} />
            <FieldError>{problems.start_on}</FieldError>
          </Field>
          <Field label="Until" hint="Blank: until switched off">
            <Input type="date" value={form.end_on} min={form.start_on} onChange={e => set({ end_on: e.target.value })} />
            <FieldError>{problems.end_on}</FieldError>
          </Field>
          <div className="text-xs text-slate-600">
            <span className="mb-1 block font-medium">Next runs</span>
            {upcoming.length ? upcoming.map(d => <span key={d} className="block tabular-nums">{gaDateText(d)}</span>) : <span className="text-slate-400">—</span>}
          </div>
        </div>
        <FieldError>{problems.form}</FieldError>
      </div>
    </Drawer>
  );
}
