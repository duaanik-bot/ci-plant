// DisposalsTab: the sales and discards of a period (S10), each with its book value, its profit or loss and its journal (a link). A void one
// (its journal discarded or reversed) stays on the list, marked. Recording one starts from the asset (its drawer: Alt+S).
// Props: { book, version, onOpenVoucher(id), onOpenAsset(id) }
import { useState } from 'react';
import { DataTable, Field, Input } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_DISPOSAL_KIND_LABELS, gaAssetDay, gaSpanText } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { EntryStatus, LinkButton, Money, gaAssetExport } from './AssetParts.jsx';

export default function DisposalsTab({ book, version, onOpenVoucher, onOpenAsset }) {
  const { from, to } = useGaPeriod();
  const [period, setPeriod] = useState({ from, to });
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(period.from) && /^\d{4}-\d{2}-\d{2}$/.test(period.to) && period.from <= period.to;
  const { data, failed, reload } = useAssetsRead(ok ? `/general-accounting/assets/disposals?${new URLSearchParams({ book: String(book.id), ...period })}` : null, version);
  const columns = [
    { key: 'disposal_date', label: 'Date', render: d => gaAssetDay(d.disposal_date), export: d => d.disposal_date },
    { key: 'code', label: 'Asset', card: 'title', render: d => <LinkButton onClick={() => onOpenAsset(d.asset_id)}>{d.code}</LinkButton>, export: d => `${d.code} ${d.name}` },
    { key: 'name', label: 'Name' },
    { key: 'kind', label: 'What happened', render: d => GA_DISPOSAL_KIND_LABELS[d.kind], export: d => GA_DISPOSAL_KIND_LABELS[d.kind] },
    { key: 'proceeds_paise', label: 'Brought in', align: 'right', render: d => <Money paise={d.proceeds_paise} />, export: d => gaFormatINR(d.proceeds_paise) },
    { key: 'cost_paise', label: 'Cost', align: 'right', render: d => <Money paise={d.cost_paise} />, export: d => gaFormatINR(d.cost_paise) },
    { key: 'accum_paise', label: 'Depreciation', align: 'right', render: d => <Money paise={d.accum_paise} />, export: d => gaFormatINR(d.accum_paise) },
    { key: 'nbv_paise', label: 'Book value', align: 'right', render: d => <Money paise={d.nbv_paise} />, export: d => gaFormatINR(d.nbv_paise) },
    { key: 'gain_loss_paise', label: 'Profit (loss)', align: 'right', card: 'metric', render: d => <Money paise={d.gain_loss_paise} />, export: d => gaFormatINR(d.gain_loss_paise) },
    { key: 'number', label: 'Journal', render: d => <LinkButton onClick={() => onOpenVoucher(d.voucher_id)}>{d.number ?? 'Draft'}</LinkButton>, export: d => d.number ?? 'Draft' },
    { key: 'status', label: 'Status', card: 'status', render: d => <EntryStatus status={d.status} />, export: d => d.status },
  ];
  return (
    <div>
      <Letterhead book={book} title="Fixed asset disposals" subtitle={ok ? gaSpanText(period.from, period.to) : ''} />
      <div className="no-print mb-3 flex flex-wrap items-end gap-2">
        <Field label="From" className="w-40"><Input type="date" value={period.from} onChange={e => setPeriod(p => ({ ...p, from: e.target.value }))} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={period.to} onChange={e => setPeriod(p => ({ ...p, to: e.target.value }))} /></Field>
        <p className="pb-2 text-xs text-slate-500">To record one, open the asset and press Alt+S (Sell or discard).</p>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the disposals" onRetry={reload} />
      <DataTable rows={data?.disposals ?? []} columns={columns} onRowClick={d => onOpenAsset(d.asset_id)} searchable
        rowClass={d => (['discarded', 'reversed'].includes(d.status) ? 'opacity-60' : '')}
        empty={gaReportEmpty({ known: Boolean(data), failed, none: 'No asset was sold or discarded in the period.', blocked: !ok && 'Choose a period that ends after it starts.' })}
        {...gaAssetExport(book, 'disposals', { name: 'Fixed asset disposals', subtitle: `${book.name} · ${ok ? gaSpanText(period.from, period.to) : ''}` })} />
    </div>
  );
}
