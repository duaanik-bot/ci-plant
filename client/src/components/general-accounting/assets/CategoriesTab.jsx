// CategoriesTab: the book's depreciation policy, a kind of asset at a time (S10): its method and rate or life, its salvage, the ledgers its
// entries go to and its income-tax block. A category's terms are what a NEW asset of it starts with; an asset already registered keeps the
// terms it was given. One job: set the policy. Alt+C creates one, a row alters it (both in a modal). The policy is the business's own
// choice: "Policy: confirm with CA". Props: { book, can, version, onChanged() }
import { useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_ASSET_METHOD_LABELS, gaMethodText } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty } from '../../../lib/general-accounting/reports.js';
import { GA_ASSET_BLOCKS } from './AssetForm.jsx';
import useAssetsRead from './useAssetsRead.js';
import { PolicyNote, gaAssetExport, gaWalkKey } from './AssetParts.jsx';

function CategoryForm({ book, category, onClose, onDone }) {
  const toast = useToast();
  const box = useRef(null);
  const { ledgers } = useBookLedgers(book.id);
  const c = category ?? {};
  const [f, setF] = useState({
    code: c.code ?? '', name: c.name ?? '', method: c.method ?? 'slm', rate: c.rate ?? '', life_months: c.life_months ?? '', salvage_pct: c.salvage_pct ?? '0',
    asset_ledger_id: c.asset_ledger_id ?? null, accum_ledger_id: c.accum_ledger_id ?? null, expense_ledger_id: c.expense_ledger_id ?? null,
    gain_ledger_id: c.gain_ledger_id ?? null, loss_ledger_id: c.loss_ledger_id ?? null, it_block_key: c.it_block_key ?? '', active: c.active ?? true, notes: c.notes ?? '',
  });
  const [problem, setProblem] = useState('');
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }));
  const save = async () => {
    setProblem('');
    const body = { ...f, rate: f.method === 'wdv' ? String(f.rate) : null, life_months: f.life_months === '' ? null : Number(f.life_months), it_block_key: f.it_block_key || null };
    try {
      const answer = category
        ? await api.put(`/general-accounting/assets/categories/${category.id}`, body)
        : await api.post('/general-accounting/assets/categories', { ...body, book_id: book.id });
      toast?.success(`${answer.category.code} saved`);
      for (const w of answer.category.warnings ?? []) toast?.info(w.message);
      onDone();
    } catch (e) { setProblem(e?.message || 'It could not be saved.'); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Asset category' });
  const field = { 'data-ga-field': '' };
  const picker = (key, label, hint) => (
    <Field label={label} hint={hint}><LedgerPicker bookId={book.id} ledgers={ledgers} value={f[key]} onChange={id => set(key, id)} /></Field>
  );
  return (
    <Modal open wide onClose={onClose} title={category ? `Alter ${category.code}` : 'A new asset category'}
      footer={<><Button variant="secondary" onClick={onClose}><Kbd>Esc</Kbd> Quit</Button><Button onClick={save}><Kbd>Ctrl+A</Kbd> Accept</Button></>}>
      <div ref={box} onKeyDown={e => gaWalkKey(e, box.current)} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Code" required><Input value={f.code} onChange={e => set('code', e.target.value.toUpperCase())} placeholder="PM" autoFocus {...field} /></Field>
          <Field label="Name" required className="sm:col-span-3"><Input value={f.name} onChange={e => set('name', e.target.value)} placeholder="Plant & machinery" {...field} /></Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Method" className="sm:col-span-2"><Select value={f.method} onChange={e => set('method', e.target.value)} {...field}
            options={[{ value: 'slm', label: GA_ASSET_METHOD_LABELS.slm }, { value: 'wdv', label: GA_ASSET_METHOD_LABELS.wdv }]} /></Field>
          {f.method === 'wdv'
            ? <Field label="Rate (% a year)" required><Input inputMode="decimal" value={f.rate} onChange={e => set('rate', e.target.value)} className="text-right" {...field} /></Field>
            : <Field label="Useful life (months)" required><Input inputMode="numeric" value={f.life_months} onChange={e => set('life_months', e.target.value.replace(/[^0-9]/g, ''))} className="text-right" {...field} /></Field>}
          <Field label="Salvage (% of cost)"><Input inputMode="decimal" value={f.salvage_pct} onChange={e => set('salvage_pct', e.target.value)} className="text-right" {...field} /></Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {picker('asset_ledger_id', 'Cost goes to', 'A Fixed Assets ledger')}
          {picker('accum_ledger_id', 'Accumulated depreciation to', 'Leave empty to credit the cost ledger itself (Tally\'s net way)')}
          {picker('expense_ledger_id', 'Depreciation charged to', 'An Indirect Expenses ledger')}
          {picker('gain_ledger_id', 'Profit on disposal to', 'An Indirect Incomes ledger')}
          {picker('loss_ledger_id', 'Loss on disposal to')}
          <Field label="Income-tax block"><Select value={f.it_block_key} onChange={e => set('it_block_key', e.target.value)} {...field}
            options={[{ value: '', label: 'None' }, ...GA_ASSET_BLOCKS.filter(([key]) => key).map(([value, label]) => ({ value, label }))]} /></Field>
        </div>
        <Field label="Notes"><Textarea value={f.notes} onChange={e => set('notes', e.target.value)} /></Field>
        {category && <Checkbox label="Takes new assets" checked={f.active} onChange={e => set('active', e.target.checked)} />}
        <PolicyNote />
        {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
      </div>
    </Modal>
  );
}

export default function CategoriesTab({ book, can, version, onChanged }) {
  const { data, failed, reload } = useAssetsRead(`/general-accounting/assets/categories?book=${book.id}`, version);
  const [editing, setEditing] = useState(undefined);   // undefined: closed; null: new; a category: alter
  const may = can('ledger');
  useGaHotkeys([{ key: 'Alt+C', label: 'New category', run: () => setEditing(null), when: () => may && !gaOverlayOpen(), rail: true }], { scope: 'Asset categories', enabled: editing === undefined });
  const columns = [
    { key: 'code', label: 'Code', card: 'title', render: c => <span className="font-semibold">{c.code}</span> },
    { key: 'name', label: 'Category' },
    { key: 'method', label: 'Policy', render: c => gaMethodText(c), export: c => gaMethodText(c) },
    { key: 'salvage_pct', label: 'Salvage', align: 'right', render: c => `${c.salvage_pct}%` },
    { key: 'asset_ledger_name', label: 'Cost to' },
    { key: 'accum_ledger_name', label: 'Accumulated to', render: c => c.accum_ledger_name ?? 'the cost ledger (net)' },
    { key: 'expense_ledger_name', label: 'Charged to' },
    { key: 'it_block_key', label: 'Income-tax block', render: c => c.it_block_key ?? '—' },
    { key: 'asset_count', label: 'Assets', align: 'right' },
    { key: 'active', label: 'New assets', render: c => (c.active ? 'Yes' : 'Switched off'), export: c => (c.active ? 'Yes' : 'No') },
  ];
  return (
    <div>
      <div className="no-print mb-3 flex items-center gap-2">
        {may && <Button size="sm" onClick={() => setEditing(null)}>New category <Kbd>Alt+C</Kbd></Button>}
        <PolicyNote />
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the categories" onRetry={reload} />
      <DataTable rows={data?.categories ?? []} columns={columns} onRowClick={c => (may ? setEditing(c) : null)}
        empty={gaReportEmpty({ known: Boolean(data), failed, none: 'No category yet. A category says how a kind of asset is depreciated and where its entries go.' })}
        {...gaAssetExport(book, 'categories', { name: 'Fixed asset categories (book policy)', subtitle: book.name })} />
      {editing !== undefined && (
        <CategoryForm book={book} category={editing} onClose={() => setEditing(undefined)} onDone={() => { setEditing(undefined); reload(); onChanged?.(); }} />
      )}
    </div>
  );
}
