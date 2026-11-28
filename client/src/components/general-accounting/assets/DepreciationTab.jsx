// DepreciationTab: book depreciation runs (S10). One job: pick the period (its month, quarter, half or year around the current date — F2
// changes that date — or any days inside one financial year), see what it charges each asset and the journal it drafts, and draft it
// (Alt+R). The draft goes into the books by the normal submit and approval; its journal opens on the voucher screen. Below: every run,
// with its journal's status. A period already run answers with its run; an overlapping one is refused, so nothing is charged twice.
// Props: { book, can, dimensions, version, onOpenVoucher(id), onOpenAsset(id), onChanged(), keys (the page's KeyBar gets the run key) }
import { useMemo, useState } from 'react';
import { Play } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, SubTabs, useToast } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { GA_RUN_FREQUENCY_LABELS, gaAssetDay, gaRunPresets, gaRunProblem, gaSpanText } from '../../../lib/general-accounting/assets.js';
import { gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaReportEmpty } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { EntryStatus, LinkButton, Money, PolicyNote, Warnings, gaAssetExport } from './AssetParts.jsx';

export default function DepreciationTab({ book, can, dimensions, version, onOpenVoucher, onOpenAsset, onChanged }) {
  const toast = useToast();
  const { date } = useGaPeriod();
  const presets = useMemo(() => gaRunPresets(date), [date]);
  const [pick, setPick] = useState('month');
  const [custom, setCustom] = useState(() => ({ from: presets[0]?.from ?? '', to: presets[0]?.to ?? '' }));
  const period = pick === 'custom' ? custom : presets.find(p => p.key === pick) ?? presets[0];
  const problem = period ? gaRunProblem(period.from, period.to) : 'Choose the period.';
  const previewUrl = !problem ? `/general-accounting/assets/runs/preview?${new URLSearchParams({ book: String(book.id), from: period.from, to: period.to })}` : null;
  const { data: plan, failed, reload } = useAssetsRead(previewUrl, version);
  const runs = useAssetsRead(`/general-accounting/assets/runs?book=${book.id}`, version);
  const [saveKey, setSaveKey] = useState(() => gaNewSaveKey());

  const mayRun = can('enter') && !problem && plan && plan.charges.length > 0 && !plan.problems.length && !plan.existing && !plan.overlaps.length;
  const run = async () => {
    if (!mayRun) return;
    const answer = await api.post('/general-accounting/assets/runs', { book_id: book.id, from: period.from, to: period.to, client_key: saveKey });
    setSaveKey(gaNewSaveKey());
    toast?.success(answer.existing ? 'That period was already run: here is its journal.' : `Depreciation drafted: ${gaFormatINR(answer.run.total_paise)}. Submit the journal to post it.`);
    for (const w of answer.warnings ?? []) toast?.info(w);
    onChanged?.();
    runs.reload();
    if (answer.run?.voucher_id) onOpenVoucher(answer.run.voucher_id);
  };
  useGaHotkeys([{ key: 'Alt+R', label: 'Run depreciation', run, when: () => Boolean(mayRun) && !gaOverlayOpen(), rail: true, bar: true }], { scope: 'Depreciation run' });

  const views = [...presets.map(p => ({ key: p.key, label: p.label })), { key: 'custom', label: 'Other days' }];
  const chargeColumns = [
    { key: 'code', label: 'Asset', card: 'title', render: c => <LinkButton onClick={() => onOpenAsset(c.asset_id)}>{c.code}</LinkButton>, export: c => c.code },
    { key: 'name', label: 'Name' },
    { key: 'category', label: 'Category' },
    { key: 'method', label: 'Method', render: c => c.method.toUpperCase() },
    { key: 'span', label: 'Days in use', align: 'right', render: c => `${c.span.days}`, export: c => c.span.days, sortValue: c => c.span.days },
    { key: 'segments', label: 'Department', render: c => <span className="text-xs">{c.segments.map(s => dimensions.dimsText(s.dims) || '—').join(' · ')}</span>,
      export: c => c.segments.map(s => dimensions.dimsText(s.dims)).join(' · ') },
    { key: 'amount_paise', label: 'Depreciation', align: 'right', card: 'metric', render: c => <Money paise={c.amount_paise} />, export: c => gaFormatINR(c.amount_paise) },
  ];
  const journalColumns = [
    { key: 'ledger_name', label: 'Ledger', sortable: false },
    { key: 'dims', label: 'Department', sortable: false, render: l => dimensions.dimsText(l.dims) || '—' },
    { key: 'debit_paise', label: 'Dr', align: 'right', sortable: false, render: l => <Money paise={l.debit_paise} blankNil /> },
    { key: 'credit_paise', label: 'Cr', align: 'right', sortable: false, render: l => <Money paise={l.credit_paise} blankNil /> },
  ];
  const runColumns = [
    { key: 'period_from', label: 'Period', card: 'title', render: r => gaSpanText(r.period_from, r.period_to), export: r => `${r.period_from} – ${r.period_to}` },
    { key: 'frequency', label: 'Kind', render: r => GA_RUN_FREQUENCY_LABELS[r.frequency] ?? r.frequency },
    { key: 'number', label: 'Journal', render: r => <LinkButton onClick={() => onOpenVoucher(r.voucher_id)}>{r.number ?? 'Draft'}</LinkButton>, export: r => r.number ?? 'Draft' },
    { key: 'status', label: 'Status', card: 'status', render: r => (
      <span className="flex flex-wrap items-center gap-1"><EntryStatus status={r.status} />{r.edited && <span className="text-[11px] font-semibold text-amber-700">edited by hand</span>}</span>),
      export: r => `${r.status}${r.edited ? ' (edited by hand)' : ''}` },
    { key: 'asset_count', label: 'Assets', align: 'right' },
    { key: 'total_paise', label: 'Total', align: 'right', card: 'metric', render: r => <Money paise={r.total_paise} />, export: r => gaFormatINR(r.total_paise) },
    { key: 'created_by', label: 'Made by' },
  ];

  return (
    <div className="grid gap-4">
      <div>
        <SubTabs views={views} active={pick} onChange={setPick} />
        {pick === 'custom' && (
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <Field label="From" className="w-40"><Input type="date" value={custom.from} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} /></Field>
            <Field label="To" className="w-40"><Input type="date" value={custom.to} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} /></Field>
          </div>
        )}
        <p className="mt-2 text-xs text-slate-500">
          The period follows the current date ({gaAssetDay(date)}; F2 changes it). A run stays inside one financial year, and its journal is dated on the period's last day.
        </p>
      </div>
      {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
      <LoadNotice failed={failed} shown={Boolean(plan)} what="the run's preview" onRetry={reload} />
      {plan && (
        <div className="ci-form-panel">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wide text-[#86868B]">Book depreciation · {gaSpanText(plan.period.from, plan.period.to)}</div>
              <div className="mt-1 text-2xl font-extrabold tabular-nums">{gaFormatINR(plan.total_paise)}</div>
              <div className="text-xs text-slate-500">{plan.charges.length} {plan.charges.length === 1 ? 'asset' : 'assets'} · one draft journal</div>
            </div>
            {can('enter') && (
              <Button onClick={run} disabled={!mayRun}><Play size={14} /> Run depreciation <span className="ml-1 rounded bg-white/25 px-1 text-[10px]">Alt+R</span></Button>
            )}
          </div>
          {plan.existing && (
            <p className="mt-3 text-sm text-[#0064D2]">This period is already run: <LinkButton onClick={() => onOpenVoucher(plan.existing.voucher_id)}>{plan.existing.number ?? 'its draft journal'}</LinkButton> ({plan.existing.status}).</p>
          )}
          {plan.overlaps.length > 0 && (
            <p className="mt-3 text-sm font-medium text-red-600">
              It overlaps the depreciation for {plan.overlaps.map(o => gaSpanText(o.from, o.to)).join(', ')}: two runs over the same days would charge it twice.
              Run the days the other run leaves out, or discard or reverse that run first.
            </p>
          )}
          {plan.problems.map(p => <p key={p} className="mt-3 text-sm font-medium text-red-600">{p}</p>)}
          <div className="mt-3"><Warnings items={plan.warnings} /></div>
          {plan.charges.length > 0 ? (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
              <DataTable rows={plan.charges} columns={chargeColumns} getRowId={c => c.asset_id} dense
                {...gaAssetExport(book, 'run', { name: 'Depreciation run (preview)', subtitle: `${book.name} · ${gaSpanText(plan.period.from, plan.period.to)}` })} />
              <div>
                <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">The journal</div>
                <DataTable rows={plan.journal} columns={journalColumns} getRowId={l => `${l.ledger_id}-${JSON.stringify(l.dims)}-${l.debit_paise}`} serialNumber={false} dense />
              </div>
            </div>
          ) : <p className="mt-2 text-sm text-slate-500">No asset was in use and depreciating in these days.</p>}
          <PolicyNote className="mt-3" />
        </div>
      )}
      <div>
        <h3 className="mb-2 text-sm font-bold text-[#1D1D1F]">Runs</h3>
        <LoadNotice failed={runs.failed} shown={Boolean(runs.data)} what="the runs" onRetry={runs.reload} />
        <DataTable rows={runs.data?.runs ?? []} columns={runColumns} onRowClick={r => onOpenVoucher(r.voucher_id)}
          empty={gaReportEmpty({ known: Boolean(runs.data), failed: runs.failed, none: 'No depreciation has been run in this book yet.' })}
          {...gaAssetExport(book, 'runs', { name: 'Depreciation runs', subtitle: book.name })} />
      </div>
    </div>
  );
}
