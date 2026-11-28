// TaxTab: income-tax depreciation by block (S10; Income-tax Act, 2025 s.33 and s.41(1)(c); Income-tax Rules, 2026 rule 25 and Appendix I).
// A report for the return, never a journal. One job: the block schedule of a tax year — opening WDV, additions used 180 days or more and
// less, sale moneys, depreciation at the rate and at half the rate, closing WDV — rolled forward from each block's opening. The rates are
// rules of the registry: proposed here (with their official sources) and in force only once a second person reviews them in Compliance →
// Rules; a block without a reviewed rule shows its facts and no depreciation. Openings (the WDV from the last return) are typed here.
// Props: { book, can, version, onOpenAsset(id), onChanged() }
import { useMemo, useRef, useState } from 'react';
import { ExternalLink, Plus, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, Input, Select, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import Letterhead from '../reports/Letterhead.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFyOf } from '../../../lib/general-accounting/fy.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaAssetDay, gaRateText, gaTaxYearsAround } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty, gaUnsorted } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { GA_ASSET_BLOCKS } from './AssetForm.jsx';
import { Money, Warnings, gaAssetExport, gaPaiseText, gaTypedPaise, gaWalkKey } from './AssetParts.jsx';

const money = key => ({ align: 'right', render: r => (r[key] == null ? <span className="text-amber-700">Rule not reviewed</span> : <Money paise={r[key]} blankNil />),
  export: r => (r[key] == null ? 'Rule not reviewed' : gaFormatINR(r[key])) });

function OpeningForm({ book, opening, year, onClose, onDone }) {
  const toast = useToast();
  const box = useRef(null);
  const [f, setF] = useState({ block_key: opening?.block_key ?? 'IN.ITDEP.BLOCK.PLANT', tax_year: opening ? gaFyOf(opening.tax_year_start).label : year,
    wdv: opening ? gaPaiseText(opening.opening_wdv_paise) : '', note: opening?.source_note ?? '' });
  const [problem, setProblem] = useState('');
  const save = async () => {
    const paise = gaTypedPaise(f.wdv);
    if (paise == null || Number.isNaN(paise)) { setProblem('Give the written-down value in rupees, with at most two decimals.'); return; }
    try {
      await api.put('/general-accounting/assets/tax/openings', { book_id: book.id, block_key: f.block_key, tax_year: f.tax_year, opening_wdv_paise: paise, source_note: f.note || null });
      toast?.success('Opening saved');
      onDone();
    } catch (e) { setProblem(e?.message || 'It could not be saved.'); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Block opening' });
  const field = { 'data-ga-field': '' };
  return (
    <Modal open onClose={onClose} title="A block's opening written-down value"
      footer={<><Button variant="secondary" onClick={onClose}><Kbd>Esc</Kbd> Quit</Button><Button onClick={save}><Kbd>Ctrl+A</Kbd> Accept</Button></>}>
      <div ref={box} onKeyDown={e => gaWalkKey(e, box.current)} className="space-y-3">
        <p className="text-sm text-slate-600">The block's WDV at the start of the tax year, from the last return (or the tax audit report). Assets bought before then are inside it.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Block"><Select value={f.block_key} onChange={e => setF(p => ({ ...p, block_key: e.target.value }))} {...field}
            options={GA_ASSET_BLOCKS.filter(([key]) => key).map(([value, label]) => ({ value, label }))} /></Field>
          <Field label="As at the start of tax year"><Select value={f.tax_year} onChange={e => setF(p => ({ ...p, tax_year: e.target.value }))} {...field}
            options={gaTaxYearsAround(`${year.slice(0, 4)}-04-01`).map(y => ({ value: y.label, label: `${y.label} (1 Apr ${y.start.slice(0, 4)})` }))} /></Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Opening WDV (₹)" required><Input inputMode="decimal" value={f.wdv} onChange={e => setF(p => ({ ...p, wdv: e.target.value }))} autoFocus className="text-right tabular-nums" {...field} /></Field>
          <Field label="Where it comes from"><Input value={f.note} onChange={e => setF(p => ({ ...p, note: e.target.value }))} placeholder="Return for 2025-26" {...field} /></Field>
        </div>
        {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
      </div>
    </Modal>
  );
}

export default function TaxTab({ book, can, version, onChanged }) {
  const toast = useToast();
  const { date } = useGaPeriod();
  const years = useMemo(() => gaTaxYearsAround(date), [date]);
  const [year, setYear] = useState(gaFyOf(date).label);
  const [dialog, setDialog] = useState(null);
  const { data, failed, reload } = useAssetsRead(`/general-accounting/assets/tax/schedule?${new URLSearchParams({ book: String(book.id), year })}`, version);
  const openings = useAssetsRead(`/general-accounting/assets/tax/openings?book=${book.id}`, version);
  const rows = (data?.blocks ?? []).map(b => ({ ...b, ...(b.row ?? {}), title: b.title, block_key: b.block_key }));
  const shown = rows.filter(b => b.row);
  const propose = async () => {
    const answer = await api.post('/general-accounting/assets/tax/rules/propose', { book_id: book.id });
    toast?.success(answer.proposed.length ? `${answer.proposed.length} rules proposed: a second person reviews them in Compliance → Rules.` : 'Every income-tax depreciation rule is in the registry already.');
    reload();
  };
  const remove = async () => {
    await api.del(`/general-accounting/assets/tax/openings/${dialog.opening.id}`);
    toast?.success('Opening deleted');
    setDialog(null);
    openings.reload();
    reload();
  };
  useGaHotkeys([
    { key: 'Alt+C', label: 'Set an opening', run: () => setDialog({ kind: 'opening', opening: null }), when: () => can('compliance') && !gaOverlayOpen(), rail: true },
  ], { scope: 'Income-tax depreciation', enabled: !dialog });

  const columns = gaUnsorted([
    { key: 'title', label: 'Block', card: 'title', render: b => (
      <span><span className="font-semibold">{b.title}</span>{(b.title !== b.block_key || b.rate_e4) && <span className="block text-[11px] text-slate-400">{b.title !== b.block_key ? b.block_key : ''}{b.rate_e4 ? `${b.title !== b.block_key ? ' · ' : ''}${gaRateText(b.rate_e4)}%` : ''}</span>}</span>),
      export: b => `${b.title} (${b.block_key}${b.rate_e4 ? `, ${gaRateText(b.rate_e4)}%` : ''})` },
    { key: 'opening_paise', label: 'Opening WDV', align: 'right', render: b => <Money paise={b.opening_paise} />, export: b => gaFormatINR(b.opening_paise) },
    { key: 'additions_full_paise', label: 'Added: 180 days or more', align: 'right', render: b => <Money paise={b.additions_full_paise} blankNil />, export: b => gaFormatINR(b.additions_full_paise) },
    { key: 'additions_short_paise', label: 'Added: under 180 days', align: 'right', render: b => <Money paise={b.additions_short_paise} blankNil />, export: b => gaFormatINR(b.additions_short_paise) },
    { key: 'additions_unused_paise', label: 'Added, not yet used', align: 'right', render: b => <Money paise={b.additions_unused_paise} blankNil />, export: b => gaFormatINR(b.additions_unused_paise) },
    { key: 'moneys_counted_paise', label: 'Sale moneys', align: 'right', render: b => <Money paise={b.moneys_counted_paise} blankNil />, export: b => gaFormatINR(b.moneys_counted_paise) },
    { key: 'wdv_before_paise', label: 'WDV before depreciation', align: 'right', render: b => <Money paise={b.wdv_before_paise} />, export: b => gaFormatINR(b.wdv_before_paise) },
    { key: 'dep_full_paise', label: 'At the rate', ...money('dep_full_paise') },
    { key: 'dep_short_paise', label: 'At half the rate', ...money('dep_short_paise') },
    { key: 'depreciation_paise', label: 'Depreciation', ...money('depreciation_paise') },
    { key: 'closing_paise', label: 'Closing WDV', ...money('closing_paise') },
  ]);
  const ruleColumns = gaUnsorted([
    { key: 'rule_key', label: 'Rule', render: r => <span><span className="font-semibold">{r.rule_key}</span> <span className="text-[11px] text-slate-400">v{r.version}</span></span>, export: r => `${r.rule_key} v${r.version}` },
    { key: 'title', label: 'What it says', render: r => <span className="text-xs">{r.title}{r.params?.rate != null && r.rule_key.startsWith('IN.ITDEP.BLOCK.') ? ` · ${r.params.rate}%` : ''}</span> },
    { key: 'status', label: 'Status', render: r => (
      <span className={`text-xs font-semibold ${r.status === 'active' ? 'text-emerald-700' : r.status === 'proposed' ? 'text-amber-700' : 'text-slate-500'}`}>
        {r.status === 'active' ? `In force (reviewed by ${r.reviewed_by})` : r.status === 'proposed' ? 'Proposed: waiting for a review' : r.status}
      </span>), export: r => r.status },
    { key: 'confidence', label: 'Confidence', render: r => (r.confidence === 'verified' ? 'Verified: official source' : 'Confirm with the CA') },
    { key: 'source_url', label: 'Source', render: r => (r.source_url ? (
      <a href={r.source_url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-xs font-semibold text-[#0064D2] hover:underline">
        {r.source_title ?? 'Source'} <ExternalLink size={11} /></a>) : '—'), export: r => r.source_url ?? '' },
  ]);
  const openingColumns = gaUnsorted([
    { key: 'block_key', label: 'Block' },
    { key: 'tax_year_start', label: 'As at', render: o => gaAssetDay(o.tax_year_start), export: o => o.tax_year_start },
    { key: 'opening_wdv_paise', label: 'Opening WDV', align: 'right', render: o => <Money paise={o.opening_wdv_paise} />, export: o => gaFormatINR(o.opening_wdv_paise) },
    { key: 'source_note', label: 'From', render: o => o.source_note || '—' },
    { key: 'updated_by', label: 'Typed by' },
    { key: '_delete', label: '', render: o => (can('compliance') ? (
      <button type="button" aria-label="Delete the opening" onClick={e => { e.stopPropagation(); setDialog({ kind: 'delete', opening: o }); }}
        className="rounded-full p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"><Trash2 size={14} /></button>) : null) },
  ]);

  return (
    <div>
      <Letterhead book={book} title="Depreciation by block (Income-tax Act, 2025)" subtitle={`Tax year ${year}`} />
      <div className="no-print mb-3 flex flex-wrap items-end gap-2">
        <Field label="Tax year" className="w-44"><Select value={year} onChange={e => setYear(e.target.value)} options={years.map(y => ({ value: y.label, label: y.label }))} /></Field>
        {can('compliance') && <Button size="sm" variant="secondary" onClick={() => setDialog({ kind: 'opening', opening: null })}><Plus size={14} /> Set an opening <Kbd>Alt+C</Kbd></Button>}
        {can('rule_propose') && <Button size="sm" variant="secondary" onClick={propose}>Propose the depreciation rules</Button>}
        <Link to="/general-accounting/compliance/rules" className="pb-1.5 text-xs font-semibold text-[#0064D2] hover:underline">Review them in Compliance → Rules</Link>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the block schedule" onRetry={reload} />
      {data?.unassigned?.length > 0 && <Warnings items={[`No income-tax block for ${data.unassigned.join(', ')}: give their categories (or them) a block.`]} />}
      <Warnings title="Not worked out yet" items={rows.filter(b => b.note).map(b => `${b.title}: ${b.note}`)} />
      <DataTable rows={shown} columns={columns} getRowId={b => b.block_key} serialNumber={false}
        empty={gaReportEmpty({ known: Boolean(data), failed, none: 'No block yet: register an asset with a block, or set an opening.' })}
        {...gaAssetExport(book, 'tax_schedule', { name: `Depreciation by block, tax year ${year}`, subtitle: `${book.name} · Income-tax Act, 2025 s.33`,
          meta: ['A report for the return, prepared by General Accounting: never posted. Confirm with the CA before filing.'] })} />
      {shown.some(b => b.additions?.length || b.sales?.length) && (
        <details className="mt-3 rounded-xl border border-[#1D1D1F]/[0.08] px-3 py-2">
          <summary className="cursor-pointer text-xs font-semibold text-slate-600">The additions and sales behind it</summary>
          <ul className="mt-2 space-y-1 text-xs">
            {shown.flatMap(b => [
              ...(b.additions ?? []).map(a => <li key={`${b.block_key}-a-${a.code}`}>{b.title}: {a.code} added, <Money paise={a.cost_paise} />, used {a.days_used} days in the year ({a.kind === 'full' ? 'full rate' : a.kind === 'short' ? 'half the rate' : 'not used: no depreciation'})</li>),
              ...(b.sales ?? []).map(sale => <li key={`${b.block_key}-s-${sale.code}`}>{b.title}: {sale.code} sold or discarded, <Money paise={sale.proceeds_paise} />{sale.pending ? ' (its journal is not posted yet)' : ''}</li>),
              ...(b.excess_paise ? [<li key={`${b.block_key}-x`} className="text-amber-700">{b.title}: sale moneys above the block, <Money paise={b.excess_paise} /> (a gain outside depreciation: confirm with the CA)</li>] : []),
              ...(b.ceased ? [<li key={`${b.block_key}-c`} className="text-amber-700">{b.title}: no asset left; <Money paise={b.ceased_left_paise} /> of value is not carried on (confirm with the CA)</li>] : []),
            ])}
          </ul>
        </details>
      )}
      <ul className="mt-3 list-disc space-y-0.5 pl-5 text-xs text-slate-500">{(data?.notes ?? []).map(n => <li key={n}>{n}</li>)}</ul>
      <h3 className="mb-2 mt-6 text-sm font-bold">The rules it reads</h3>
      <DataTable rows={data?.rules ?? []} columns={ruleColumns} getRowId={r => r.id} serialNumber={false}
        empty={gaReportEmpty({ known: Boolean(data), failed, none: 'None in the registry yet: "Propose the depreciation rules" puts them there for review.' })} />
      <h3 className="mb-2 mt-6 text-sm font-bold">Block openings</h3>
      <DataTable rows={openings.data?.openings ?? []} columns={openingColumns} getRowId={o => o.id} serialNumber={false}
        onRowClick={o => (can('compliance') ? setDialog({ kind: 'opening', opening: o }) : null)}
        empty={gaReportEmpty({ known: Boolean(openings.data), failed: openings.failed, none: 'No opening typed: each block starts in the year of its first asset, at nil.' })} />
      {dialog?.kind === 'opening' && (
        <OpeningForm book={book} opening={dialog.opening} year={year} onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); openings.reload(); reload(); onChanged?.(); }} />
      )}
      <ConfirmDialog open={dialog?.kind === 'delete'} onClose={() => setDialog(null)} onConfirm={remove} danger confirmLabel="Delete"
        title="Delete this opening?" message="The block then starts in the year of its first asset, at nil. The change is kept in the audit log." />
    </div>
  );
}
