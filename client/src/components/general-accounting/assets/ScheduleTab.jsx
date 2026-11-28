// ScheduleTab: the fixed-asset reports for a period (S10): the book depreciation schedule (gross block, depreciation and net block, by
// category and by asset, beside what the policy says is due and what no run has charged yet) and the additions and disposals. Excel, PDF
// and print each; on paper the book's letterhead tops it. Props: { book, version, onOpenAsset(id), onOpenVoucher(id) }
import { useState } from 'react';
import { DataTable, Field, Input, KpiCard, KpiRow, SubTabs } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_DISPOSAL_KIND_LABELS, gaAssetDay, gaMethodText, gaSpanText } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty, gaUnsorted } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { EntryStatus, LinkButton, Money, PolicyNote, gaAssetExport } from './AssetParts.jsx';

const money = key => ({ align: 'right', render: r => <Money paise={r[key]} blankNil />, export: r => gaFormatINR(r[key]) });

export default function ScheduleTab({ book, version, onOpenAsset, onOpenVoucher }) {
  const { from, to } = useGaPeriod();
  const [view, setView] = useState('schedule');
  const [period, setPeriod] = useState({ from, to });
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(period.from) && /^\d{4}-\d{2}-\d{2}$/.test(period.to) && period.from <= period.to;
  const query = new URLSearchParams({ book: String(book.id), ...period });
  const schedule = useAssetsRead(ok && view === 'schedule' ? `/general-accounting/assets/reports/schedule?${query}` : null, version);
  const moves = useAssetsRead(ok && view === 'movements' ? `/general-accounting/assets/reports/movements?${query}` : null, version);
  const span = ok ? gaSpanText(period.from, period.to) : '';
  const s = schedule.data;

  const blockColumns = [
    { key: 'cost_bf_paise', label: 'Cost b/f', ...money('cost_bf_paise') },
    { key: 'additions_paise', label: 'Additions', ...money('additions_paise') },
    { key: 'disposals_paise', label: 'Disposals', ...money('disposals_paise') },
    { key: 'cost_cf_paise', label: 'Cost c/f', ...money('cost_cf_paise') },
    { key: 'dep_bf_paise', label: 'Depreciation b/f', ...money('dep_bf_paise') },
    { key: 'dep_period_paise', label: 'For the period', ...money('dep_period_paise') },
    { key: 'dep_written_back_paise', label: 'On disposals', ...money('dep_written_back_paise') },
    { key: 'dep_cf_paise', label: 'Depreciation c/f', ...money('dep_cf_paise') },
    { key: 'nbv_bf_paise', label: 'Net block b/f', ...money('nbv_bf_paise') },
    { key: 'nbv_cf_paise', label: 'Net block c/f', ...money('nbv_cf_paise') },
    { key: 'due_paise', label: 'Due by the policy', ...money('due_paise') },
    { key: 'not_run_paise', label: 'Not yet run', ...money('not_run_paise') },
  ];
  const categoryColumns = gaUnsorted([
    { key: 'category_name', label: 'Category', card: 'title', render: r => <span className="font-semibold">{r.category_name}</span>, export: r => r.category_name },
    { key: 'assets', label: 'Assets', align: 'right' },
    ...blockColumns,
  ]);
  const assetColumns = [
    { key: 'code', label: 'Asset', card: 'title', render: r => <LinkButton onClick={() => onOpenAsset(r.asset_id)}>{r.code}</LinkButton>, export: r => `${r.code} ${r.name}` },
    { key: 'category_name', label: 'Category' },
    { key: 'method', label: 'Method', render: r => gaMethodText(r), export: r => gaMethodText(r) },
    ...blockColumns,
  ];
  const additionColumns = [
    { key: 'purchase_date', label: 'Bought', render: a => gaAssetDay(a.purchase_date), export: a => a.purchase_date },
    { key: 'code', label: 'Asset', card: 'title', render: a => <LinkButton onClick={() => onOpenAsset(a.id)}>{a.code}</LinkButton>, export: a => `${a.code} ${a.name}` },
    { key: 'name', label: 'Name' },
    { key: 'category_name', label: 'Category' },
    { key: 'vendor', label: 'Vendor', render: a => a.vendor || '—' },
    { key: 'source_number', label: 'Voucher', render: a => (a.source_voucher_id ? <LinkButton onClick={() => onOpenVoucher(a.source_voucher_id)}>{a.source_number}</LinkButton> : '—'), export: a => a.source_number ?? '' },
    { key: 'put_to_use_date', label: 'In use from', render: a => (a.put_to_use_date ? gaAssetDay(a.put_to_use_date) : '—'), export: a => a.put_to_use_date ?? '' },
    { key: 'cost_paise', label: 'Cost', ...money('cost_paise') },
  ];
  const disposalColumns = [
    { key: 'disposal_date', label: 'Date', render: d => gaAssetDay(d.disposal_date), export: d => d.disposal_date },
    { key: 'code', label: 'Asset', card: 'title', render: d => <LinkButton onClick={() => onOpenAsset(d.asset_id)}>{d.code}</LinkButton>, export: d => `${d.code} ${d.name}` },
    { key: 'kind', label: 'What happened', render: d => GA_DISPOSAL_KIND_LABELS[d.kind], export: d => GA_DISPOSAL_KIND_LABELS[d.kind] },
    { key: 'proceeds_paise', label: 'Brought in', ...money('proceeds_paise') },
    { key: 'nbv_paise', label: 'Book value', ...money('nbv_paise') },
    { key: 'gain_loss_paise', label: 'Profit (loss)', align: 'right', render: d => <Money paise={d.gain_loss_paise} />, export: d => gaFormatINR(d.gain_loss_paise) },
    { key: 'status', label: 'Status', render: d => <EntryStatus status={d.status} />, export: d => d.status },
  ];

  return (
    <div>
      <Letterhead book={book} title={view === 'schedule' ? 'Fixed assets and depreciation (book)' : 'Fixed asset additions and disposals'} subtitle={span} />
      <div className="no-print mb-3 flex flex-wrap items-end gap-3">
        <SubTabs views={[{ key: 'schedule', label: 'Depreciation schedule' }, { key: 'movements', label: 'Additions and disposals' }]} active={view} onChange={setView} />
        <Field label="From" className="w-40"><Input type="date" value={period.from} onChange={e => setPeriod(p => ({ ...p, from: e.target.value }))} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={period.to} onChange={e => setPeriod(p => ({ ...p, to: e.target.value }))} /></Field>
        {!ok && <p className="pb-2 text-sm font-medium text-red-600">Choose a period that ends after it starts.</p>}
      </div>
      {view === 'schedule' && (
        <>
          <LoadNotice failed={schedule.failed} shown={Boolean(s)} what="the schedule" onRetry={schedule.reload} />
          {s && (
            <KpiRow cols={4}>
              <KpiCard compact label="Gross block c/f" value={gaFormatINR(s.totals.cost_cf_paise)} sub={`b/f ${gaFormatINR(s.totals.cost_bf_paise)}`} />
              <KpiCard compact label="Depreciation for the period" value={gaFormatINR(s.totals.dep_period_paise)} sub="posted runs and disposals" />
              <KpiCard compact label="Due by the policy" value={gaFormatINR(s.totals.due_paise)} />
              <KpiCard compact label="Not yet run" tone={s.totals.not_run_paise ? 'warn' : undefined} value={gaFormatINR(s.totals.not_run_paise)}
                sub={s.totals.pending_paise ? `${gaFormatINR(s.totals.pending_paise)} in runs not yet posted` : undefined} />
            </KpiRow>
          )}
          <h3 className="mb-2 mt-2 text-sm font-bold">By category</h3>
          <DataTable rows={s?.categories ?? []} columns={categoryColumns} getRowId={r => r.category_code} serialNumber={false}
            empty={gaReportEmpty({ known: Boolean(s), failed: schedule.failed, none: 'No asset in the register for the period.', blocked: !ok && 'Choose a period.' })}
            {...gaAssetExport(book, 'schedule', { name: 'Fixed assets and depreciation (book), by category', subtitle: `${book.name} · ${span}` })} />
          <h3 className="mb-2 mt-5 text-sm font-bold">By asset</h3>
          <DataTable rows={s?.assets ?? []} columns={assetColumns} getRowId={r => r.asset_id} searchable onRowClick={r => onOpenAsset(r.asset_id)}
            empty={gaReportEmpty({ known: Boolean(s), failed: schedule.failed, none: 'No asset in the register for the period.', blocked: !ok && 'Choose a period.' })}
            {...gaAssetExport(book, 'schedule', { name: 'Fixed assets and depreciation (book), by asset', subtitle: `${book.name} · ${span}` })} />
          <PolicyNote className="mt-3" />
        </>
      )}
      {view === 'movements' && (
        <>
          <LoadNotice failed={moves.failed} shown={Boolean(moves.data)} what="the additions and disposals" onRetry={moves.reload} />
          <h3 className="mb-2 text-sm font-bold">Additions</h3>
          <DataTable rows={moves.data?.additions ?? []} columns={additionColumns} onRowClick={a => onOpenAsset(a.id)}
            empty={gaReportEmpty({ known: Boolean(moves.data), failed: moves.failed, none: 'No asset bought in the period.', blocked: !ok && 'Choose a period.' })}
            {...gaAssetExport(book, 'movements', { name: 'Fixed asset additions', subtitle: `${book.name} · ${span}` })} />
          <h3 className="mb-2 mt-5 text-sm font-bold">Disposals</h3>
          <DataTable rows={moves.data?.disposals ?? []} columns={disposalColumns} onRowClick={d => onOpenAsset(d.asset_id)}
            empty={gaReportEmpty({ known: Boolean(moves.data), failed: moves.failed, none: 'No asset sold or discarded in the period.', blocked: !ok && 'Choose a period.' })}
            {...gaAssetExport(book, 'movements', { name: 'Fixed asset disposals', subtitle: `${book.name} · ${span}` })} />
        </>
      )}
    </div>
  );
}
