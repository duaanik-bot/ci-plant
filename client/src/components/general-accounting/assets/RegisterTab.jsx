// RegisterTab: the fixed-asset register as at a day (S10): every asset with its cost, what the books hold for its depreciation, its book
// value and its state, the register set against the ledgers it posts to, and Alt+C to register an asset. One job: find an asset and open it.
// Props: { book, can, categories, dimensions, version, onOpenAsset(id), onNewAsset() }
import { useMemo, useState } from 'react';
import { Boxes, Landmark, Layers, Wallet } from 'lucide-react';
import { DataTable, Field, Input, KpiCard, KpiRow, Select } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaAssetDay, gaMethodText } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { AssetStatus, LinkButton, Money, PolicyNote, gaAssetExport, gaAssetStatusWord } from './AssetParts.jsx';

const STATES = [['', 'Every asset'], ['in_use', 'In use'], ['not_in_use', 'Not in use yet'], ['disposing', 'Disposal on its way'], ['disposed', 'Disposed of']];

export default function RegisterTab({ book, categories, dimensions, version, onOpenAsset }) {
  const { date } = useGaPeriod();
  const [asAt, setAsAt] = useState(date);
  const [state, setState] = useState('');
  const [category, setCategory] = useState('');
  const url = /^\d{4}-\d{2}-\d{2}$/.test(asAt) ? `/general-accounting/assets?${new URLSearchParams({ book: String(book.id), as_at: asAt })}` : null;
  const { data, failed, reload } = useAssetsRead(url, version);
  const rows = useMemo(() => (data?.assets ?? []).filter(a => a.in_register
    && (!state || a.status === state) && (!category || a.category_id === Number(category))), [data, state, category]);
  const held = rows.filter(a => a.status !== 'disposed');
  const sum = (list, key) => list.reduce((s, a) => s + a[key], 0);

  const columns = [
    { key: 'code', label: 'Code', card: 'title', render: a => <LinkButton onClick={() => onOpenAsset(a.id)}>{a.code}</LinkButton>, export: a => a.code },
    { key: 'name', label: 'Asset', render: a => <span className="min-w-0 break-words">{a.name}{a.parent_code ? <span className="block text-[11px] text-slate-400">added to {a.parent_code}</span> : null}</span>, export: a => a.name },
    { key: 'category_name', label: 'Category' },
    { key: 'location', label: 'Where', render: a => <span className="text-xs">{a.location || '—'}{Object.keys(a.dims ?? {}).length ? <span className="block text-slate-400">{dimensions.dimsText(a.dims)}</span> : null}</span>,
      export: a => [a.location, dimensions.dimsText(a.dims)].filter(Boolean).join(' · '), searchValue: a => dimensions.dimsText(a.dims) },
    { key: 'put_to_use_date', label: 'In use from', render: a => (a.put_to_use_date ? gaAssetDay(a.put_to_use_date) : '—'), export: a => a.put_to_use_date ?? '' },
    { key: 'method', label: 'Method', render: a => gaMethodText(a), export: a => gaMethodText(a) },
    { key: 'cost_paise', label: 'Cost', align: 'right', card: 'metric', render: a => <Money paise={a.cost_paise} />, export: a => gaFormatINR(a.cost_paise) },
    { key: 'booked_paise', label: 'Depreciation', align: 'right', card: 'metric', render: a => <Money paise={a.booked_paise} />, export: a => gaFormatINR(a.booked_paise) },
    { key: 'nbv_paise', label: 'Book value', align: 'right', card: 'metric', render: a => <Money paise={a.nbv_paise} />, export: a => gaFormatINR(a.nbv_paise) },
    { key: 'status', label: 'State', card: 'status', render: a => <AssetStatus status={a.status} />, export: a => gaAssetStatusWord(a.status) },
  ];
  const rec = data?.reconcile ?? [];
  const recColumns = [
    { key: 'ledger_name', label: 'Ledger', sortable: false },
    { key: 'role', label: 'Holds', sortable: false, render: r => ({ cost: 'Cost', accumulated: 'Accumulated depreciation', mixed: 'Cost and depreciation' }[r.role] ?? r.role) },
    { key: 'register_paise', label: 'The register says', align: 'right', sortable: false, render: r => <Money paise={r.register_paise} /> },
    { key: 'books_paise', label: 'The books say', align: 'right', sortable: false, render: r => <Money paise={r.books_paise} /> },
    { key: 'difference_paise', label: 'Difference', align: 'right', sortable: false, render: r => <Money paise={r.difference_paise} blankNil /> },
  ];

  return (
    <div>
      <Letterhead book={book} title="Fixed asset register" subtitle={`As at ${gaAssetDay(asAt)}`} />
      <div className="no-print mb-3 flex flex-wrap items-end gap-2">
        <Field label="As at" className="w-40"><Input type="date" value={asAt} onChange={e => setAsAt(e.target.value)} /></Field>
        <Field label="State" className="w-52"><Select value={state} onChange={e => setState(e.target.value)} options={STATES.map(([value, label]) => ({ value, label }))} /></Field>
        <Field label="Category" className="w-56">
          <Select value={category} onChange={e => setCategory(e.target.value)}
            options={[{ value: '', label: 'Every category' }, ...(categories ?? []).map(c => ({ value: c.id, label: `${c.code} · ${c.name}` }))]} />
        </Field>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the register" onRetry={reload} />
      {data && (
        <KpiRow cols={4}>
          <KpiCard compact icon={Boxes} label="Assets" value={held.length} sub={`${rows.length - held.length} disposed of`} />
          <KpiCard compact icon={Landmark} label="Cost held" value={gaFormatINR(sum(held, 'cost_paise'))} />
          <KpiCard compact icon={Layers} label="Depreciation in the books" value={gaFormatINR(sum(held, 'booked_paise'))}
            sub={sum(held, 'pending_paise') ? `${gaFormatINR(sum(held, 'pending_paise'))} more in runs not yet posted` : undefined} />
          <KpiCard compact icon={Wallet} label="Book value" value={gaFormatINR(sum(held, 'nbv_paise'))} />
        </KpiRow>
      )}
      <DataTable rows={rows} columns={columns} searchable searchPlaceholder="Find an asset: code, name, serial, location, vendor…" onRowClick={a => onOpenAsset(a.id)}
        empty={gaReportEmpty({ known: Boolean(data), failed, none: (data?.assets ?? []).length ? 'No asset matches these filters.' : 'No fixed asset is registered yet. Alt+C registers one.' })}
        {...gaAssetExport(book, 'register', { name: 'Fixed asset register', subtitle: `${book.name} · as at ${gaAssetDay(asAt)}` })} />
      {rec.length > 0 && (
        <div className="mt-6">
          <h3 className="mb-1 text-sm font-bold text-[#1D1D1F]">The register against the books</h3>
          <p className="mb-2 text-xs text-slate-500">
            Each ledger's posted balance (debit less credit) beside what the register holds on it. A difference is shown, never corrected: an asset
            not registered, a journal edited by hand, or an opening balance that does not match the register.
          </p>
          <DataTable rows={rec} columns={recColumns} getRowId={r => `${r.ledger_id}`} serialNumber={false}
            rowClass={r => (r.difference_paise !== 0 ? 'ci-row-alarm' : '')}
            {...gaAssetExport(book, 'register', { name: 'Fixed assets against the ledgers', subtitle: `${book.name} · as at ${gaAssetDay(asAt)}` })} />
        </div>
      )}
      <PolicyNote className="mt-3" />
    </div>
  );
}
