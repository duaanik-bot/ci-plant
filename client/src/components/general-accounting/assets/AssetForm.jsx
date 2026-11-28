// AssetForm: create or alter a fixed asset (S10), in a modal (master §8.7: modals for create and alter). Props:
//   { book, categories, dimensions, asset (to alter, or null), prefill (from an addition: { source_voucher_id, source_line_no, cost_paise,
//     purchase_date, vendor_ledger_id, category_id, dims, label }), locked (its depreciation terms are fixed: a run used them), onClose,
//     onDone(asset) }
// The terms start from the category (method, rate or life, salvage as a percentage of the cost) and can be changed for the asset. While
// it is typed, the policy's figures for it show beside the form: this financial year's depreciation and a full year's, computed by the
// same arithmetic the server books (lib/general-accounting/assets.js). Keys: Enter walks, Ctrl+A accepts, Esc closes (asking first
// when something typed would be lost).
import { useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import LedgerPicker from '../LedgerPicker.jsx';
import DimsPicker from '../planning/DimsPicker.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFyOf, gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import {
  GA_ASSET_METHOD_LABELS, gaAccumAt, gaAddDays, gaAddMonths, gaAssetDay, gaAssetMoney, gaDepFor, gaRateE4Of, gaTermsOf, gaTermsProblem,
} from '../../../lib/general-accounting/assets.js';
import { PolicyNote, gaPaiseText, gaTypedPaise, gaWalkKey } from './AssetParts.jsx';

const BLOCKS = [
  ['', "The category's block"], ['IN.ITDEP.BLOCK.PLANT', 'Machinery and plant (15%)'], ['IN.ITDEP.BLOCK.COMPUTERS', 'Computers and software (40%)'],
  ['IN.ITDEP.BLOCK.FURNITURE', 'Furniture and fittings (10%)'], ['IN.ITDEP.BLOCK.BUILDING', 'Buildings, not residential (10%)'],
  ['IN.ITDEP.BLOCK.BUILDING_RES', 'Buildings, residential (5%)'], ['IN.ITDEP.BLOCK.BUILDING_TEMP', 'Temporary structures (40%)'],
  ['IN.ITDEP.BLOCK.MOTOR_CAR', 'Motor cars, not on hire (15%)'], ['IN.ITDEP.BLOCK.INTANGIBLES', 'Know-how, patents, licences (25%)'],
  ['IN.ITDEP.BLOCK.ENERGY', 'Pollution-control, energy-saving, solar (40%)'],
];
export const GA_ASSET_BLOCKS = BLOCKS;

// A percentage (ten-thousandths of a percent) of an amount in paise, half up, exactly as the server works the salvage out.
function gaShareOf(paise, e4) {
  const num = BigInt(paise) * BigInt(e4);
  const den = BigInt(1000000);
  const whole = num / den;
  return Number((num % den) * BigInt(2) >= den ? whole + BigInt(1) : whole);
}

function startFrom(asset, prefill, categories) {
  const a = asset ?? {};
  const p = prefill ?? {};
  const category = categories?.find(c => c.id === (a.category_id ?? p.category_id)) ?? null;
  return {
    category_id: a.category_id ?? p.category_id ?? '',
    code: a.code ?? '', name: a.name ?? '', serial_no: a.serial_no ?? '', location: a.location ?? '', dims: a.dims ?? p.dims ?? {},
    vendor_ledger_id: a.vendor_ledger_id ?? p.vendor_ledger_id ?? null, vendor_name: a.vendor_name ?? '',
    purchase_date: a.purchase_date ?? p.purchase_date ?? '', put_to_use_date: a.put_to_use_date ?? '',
    cost: a.cost_paise != null ? gaPaiseText(a.cost_paise) : p.cost_paise != null ? gaPaiseText(p.cost_paise) : '',
    salvage: a.salvage_paise != null ? gaPaiseText(a.salvage_paise) : '',
    method: a.method ?? category?.method ?? 'slm', rate: a.rate ?? category?.rate ?? '', life_months: a.life_months ?? category?.life_months ?? '',
    opening: a.opening_accum_paise ? gaPaiseText(a.opening_accum_paise) : '', dep_charged_to: a.dep_charged_to ?? '',
    it_block_key: a.it_block_key ?? '', it_cost: a.it_cost_paise != null ? gaPaiseText(a.it_cost_paise) : '', notes: a.notes ?? '',
    salvage_touched: a.salvage_paise != null,
  };
}

export default function AssetForm({ book, categories, dimensions, asset = null, prefill = null, locked = false, onClose, onDone }) {
  const toast = useToast();
  const { date: today } = useGaPeriod();
  const box = useRef(null);
  const first = useMemo(() => startFrom(asset, prefill, categories), [asset, prefill, categories]);
  const [f, setF] = useState(first);
  const [problem, setProblem] = useState('');
  const [asking, setAsking] = useState(false);
  const dirty = JSON.stringify(f) !== JSON.stringify(first);
  const category = categories?.find(c => c.id === Number(f.category_id)) ?? null;
  const set = (key, value) => setF(prev => {
    const next = { ...prev, [key]: value };
    if (key === 'category_id') {
      const c = categories?.find(x => x.id === Number(value));
      if (c && !asset) Object.assign(next, { method: c.method, rate: c.rate ?? '', life_months: c.life_months ?? '' });
    }
    if (key === 'salvage') next.salvage_touched = true;
    return next;
  });

  // The salvage defaults to the category's percentage of the cost while nobody has typed one.
  const costPaise = gaTypedPaise(f.cost);
  const salvageE4 = gaRateE4Of(category?.salvage_pct) ?? 0;
  const salvagePaise = f.salvage_touched ? gaTypedPaise(f.salvage) : Number.isSafeInteger(costPaise) && costPaise > 0 ? gaShareOf(costPaise, salvageE4) : 0;
  const terms = {
    cost_paise: costPaise, salvage_paise: salvagePaise ?? 0, method: f.method, rate: f.rate, life_months: f.life_months === '' ? null : Number(f.life_months),
    purchase_date: f.purchase_date, put_to_use_date: f.put_to_use_date || null, opening_accum_paise: gaTypedPaise(f.opening) ?? 0,
    dep_charged_to: f.dep_charged_to || null,
  };
  const termsProblem = costPaise == null ? '' : gaTermsProblem(terms);
  const preview = useMemo(() => {
    if (termsProblem || !Number.isFinite(costPaise) || !terms.put_to_use_date) return null;
    const t = gaTermsOf(terms);
    const fy = gaFyOf(gaIsValidDate(today) ? today : terms.put_to_use_date);
    const year = gaDepFor(t, fy.start, fy.end);
    const useFy = gaFyOf(terms.put_to_use_date);
    const nextFy = gaFyOf(gaAddDays(useFy.end, 1));
    const full = gaDepFor(t, nextFy.start, nextFy.end);
    const lifeEnd = terms.method === 'slm' && terms.life_months ? gaAddDays(gaAddMonths(terms.put_to_use_date, terms.life_months), -1) : null;
    return { fy, year, nextFy, full, lifeEnd, accumToday: gaAccumAt(t, today) };
  }, [termsProblem, costPaise, JSON.stringify(terms), today]); // eslint-disable-line react-hooks/exhaustive-deps

  const body = () => {
    const out = {
      category_id: Number(f.category_id) || null, code: f.code.trim() || null, name: f.name, serial_no: f.serial_no || null, location: f.location || null,
      dims: f.dims, vendor_ledger_id: f.vendor_ledger_id || null, vendor_name: f.vendor_name || null,
      purchase_date: f.purchase_date || null, put_to_use_date: f.put_to_use_date || null, cost_paise: costPaise,
      salvage_paise: f.salvage_touched ? salvagePaise : null, method: f.method, rate: f.method === 'wdv' ? String(f.rate) : null,
      life_months: f.life_months === '' ? null : Number(f.life_months), opening_accum_paise: gaTypedPaise(f.opening) ?? 0,
      dep_charged_to: f.dep_charged_to || null, it_block_key: f.it_block_key || null, it_cost_paise: gaTypedPaise(f.it_cost), notes: f.notes || null,
    };
    if (!asset && prefill?.source_voucher_id) Object.assign(out, { source_voucher_id: prefill.source_voucher_id, source_line_no: prefill.source_line_no });
    if (asset && out.salvage_paise == null) out.salvage_paise = asset.salvage_paise;
    return out;
  };

  const save = async () => {
    setProblem('');
    if (Number.isNaN(costPaise) || Number.isNaN(gaTypedPaise(f.opening)) || Number.isNaN(gaTypedPaise(f.it_cost)) || (f.salvage_touched && Number.isNaN(salvagePaise))) {
      setProblem('An amount is in rupees, with at most two decimals (commas grouping the thousands are fine).');
      return;
    }
    try {
      const answer = asset
        ? await api.put(`/general-accounting/assets/${asset.id}`, body())
        : await api.post('/general-accounting/assets', { ...body(), book_id: book.id });
      const saved = answer.asset;
      toast?.success(asset ? `${saved.code} saved` : `${saved.code} registered`);
      for (const w of saved.warnings ?? []) toast?.info(w.message);
      onDone?.(saved);
    } catch (e) {
      setProblem(e?.message || 'It could not be saved.');
    }
  };
  const quit = () => (dirty ? setAsking(true) : onClose());

  useGaHotkeys([
    { key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true, bar: true },
    { key: 'Esc', label: 'Quit', run: quit, inInputs: true, bar: true, when: () => dirty && !asking },
  ], { scope: 'Fixed asset form' });

  const field = { 'data-ga-field': '' };
  const termsOff = locked;
  return (
    <Modal open wide onClose={quit} title={asset ? `Alter ${asset.code}` : 'Register a fixed asset'}
      footer={<>
        <Button variant="secondary" onClick={quit}><Kbd>Esc</Kbd> Quit</Button>
        <Button onClick={save}><Kbd>Ctrl+A</Kbd> Accept</Button>
      </>}>
      <div ref={box} onKeyDown={e => gaWalkKey(e, box.current)} className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="space-y-4">
          {prefill?.label && (
            <p className="rounded-xl bg-[#E1EFFF]/60 px-3 py-2 text-xs font-medium text-[#0064D2]">From {prefill.label}</p>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Category" required className="sm:col-span-2">
              <Select value={f.category_id} disabled={termsOff} onChange={e => set('category_id', e.target.value)} placeholder="Choose a category…" {...field}
                options={(categories ?? []).filter(c => c.active || c.id === Number(f.category_id)).map(c => ({ value: c.id, label: `${c.code} · ${c.name}`, search: `${c.code} ${c.name}` }))} />
            </Field>
            <Field label="Code" hint={asset ? undefined : 'Left blank: the category’s next, like PM-001'}>
              <Input value={f.code} onChange={e => set('code', e.target.value.toUpperCase())} placeholder={category ? `${category.code}-…` : ''} {...field} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Name" required className="sm:col-span-2"><Input value={f.name} onChange={e => set('name', e.target.value)} autoFocus {...field} /></Field>
            <Field label="Serial no."><Input value={f.serial_no} onChange={e => set('serial_no', e.target.value)} {...field} /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Location" hint={locked && asset ? 'Moves by a transfer now' : undefined}>
              <Input value={f.location} disabled={termsOff} onChange={e => set('location', e.target.value)} placeholder="Press hall" {...field} />
            </Field>
            <Field label="Department">
              <div className="flex flex-wrap gap-2">
                <DimsPicker dimensions={dimensions} dims={f.dims} disabled={termsOff} compact={false} lineKey="asset" label="asset" onChange={next => set('dims', next)} />
                {!(dimensions ?? []).length && <span className="py-2 text-xs text-slate-400">No dimensions in this book yet (Planning).</span>}
              </div>
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Vendor ledger"><LedgerPicker bookId={book.id} value={f.vendor_ledger_id} onChange={id => set('vendor_ledger_id', id)} placeholder="Optional" /></Field>
            <Field label="Or the vendor's name"><Input value={f.vendor_name} onChange={e => set('vendor_name', e.target.value)} {...field} /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Bought on" required><Input type="date" value={f.purchase_date} disabled={termsOff} onChange={e => set('purchase_date', e.target.value)} {...field} /></Field>
            <Field label="Put to use on" hint="Blank: not in use yet"><Input type="date" value={f.put_to_use_date} disabled={termsOff} onChange={e => set('put_to_use_date', e.target.value)} {...field} /></Field>
            <Field label="Cost (₹)" required><Input inputMode="decimal" value={f.cost} disabled={termsOff} onChange={e => set('cost', e.target.value)} className="text-right tabular-nums" {...field} /></Field>
            <Field label="Salvage (₹)" hint={f.salvage_touched ? undefined : `${category?.salvage_pct ?? 0}% of the cost`}>
              <Input inputMode="decimal" value={f.salvage_touched ? f.salvage : gaPaiseText(salvagePaise)} disabled={termsOff} onChange={e => set('salvage', e.target.value)} className="text-right tabular-nums" {...field} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Method">
              <Select value={f.method} disabled={termsOff} onChange={e => set('method', e.target.value)} {...field}
                options={[{ value: 'slm', label: GA_ASSET_METHOD_LABELS.slm }, { value: 'wdv', label: GA_ASSET_METHOD_LABELS.wdv }]} />
            </Field>
            {f.method === 'wdv' ? (
              <Field label="Rate (% a year)" required><Input inputMode="decimal" value={f.rate} disabled={termsOff} onChange={e => set('rate', e.target.value)} className="text-right" {...field} /></Field>
            ) : <div />}
            <Field label={f.method === 'slm' ? 'Useful life (months)' : 'Useful life (months, for the record)'} required={f.method === 'slm'}>
              <Input inputMode="numeric" value={f.life_months} disabled={termsOff} onChange={e => set('life_months', e.target.value.replace(/[^0-9]/g, ''))} className="text-right" {...field} />
            </Field>
          </div>
          <details className="rounded-xl border border-[#1D1D1F]/[0.08] px-3 py-2" open={Boolean(f.opening || f.dep_charged_to)}>
            <summary className="cursor-pointer text-xs font-semibold text-slate-600">Brought over from Tally: depreciation already charged</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <Field label="Accumulated depreciation (₹)"><Input inputMode="decimal" value={f.opening} disabled={termsOff} onChange={e => set('opening', e.target.value)} className="text-right tabular-nums" {...field} /></Field>
              <Field label="Charged up to"><Input type="date" value={f.dep_charged_to} disabled={termsOff} onChange={e => set('dep_charged_to', e.target.value)} {...field} /></Field>
            </div>
          </details>
          <details className="rounded-xl border border-[#1D1D1F]/[0.08] px-3 py-2" open={Boolean(f.it_block_key || f.it_cost)}>
            <summary className="cursor-pointer text-xs font-semibold text-slate-600">Income tax</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <Field label="Block"><Select value={f.it_block_key} onChange={e => set('it_block_key', e.target.value)} options={BLOCKS.map(([value, label]) => ({ value, label }))} {...field} /></Field>
              <Field label="Actual cost for income tax (₹)" hint="Blank: the cost"><Input inputMode="decimal" value={f.it_cost} onChange={e => set('it_cost', e.target.value)} className="text-right tabular-nums" {...field} /></Field>
            </div>
          </details>
          <Field label="Notes"><Textarea value={f.notes} onChange={e => set('notes', e.target.value)} /></Field>
          {locked && <p className="text-xs text-amber-700">A depreciation run or a disposal has used this asset's terms, so they are fixed: reverse or discard those journals to change them.</p>}
          {(problem || termsProblem) && <p className="text-sm font-medium text-red-600">{problem || termsProblem}</p>}
        </div>
        <aside className="h-fit rounded-2xl bg-[#1D1D1F]/[0.03] p-3 text-sm">
          <div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">By the book policy</div>
          {preview ? (
            <dl className="mt-2 space-y-2">
              <div><dt className="text-xs text-slate-500">This year ({preview.fy.label})</dt><dd className="font-bold tabular-nums">{gaAssetMoney(preview.year)}</dd></div>
              <div><dt className="text-xs text-slate-500">{preview.nextFy.label}, its first full year</dt><dd className="font-bold tabular-nums">{gaAssetMoney(preview.full)}</dd></div>
              <div><dt className="text-xs text-slate-500">Accumulated as at {gaAssetDay(today)}</dt><dd className="font-semibold tabular-nums">{gaAssetMoney(preview.accumToday)}</dd></div>
              {preview.lifeEnd && <div><dt className="text-xs text-slate-500">Life ends</dt><dd className="font-semibold">{gaAssetDay(preview.lifeEnd)}</dd></div>}
            </dl>
          ) : <p className="mt-2 text-xs text-slate-500">Give the cost, the terms and the day it was put to use to see its depreciation.</p>}
          <PolicyNote className="mt-3" />
        </aside>
      </div>
      <ConfirmDialog open={asking} onClose={() => setAsking(false)} onConfirm={() => { setAsking(false); onClose(); }}
        title="Leave without saving?" message="What was typed in this form will be lost." confirmLabel="Leave" danger />
    </Modal>
  );
}
