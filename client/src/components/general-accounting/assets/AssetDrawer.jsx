// AssetDrawer: one fixed asset in the right drawer (S10; master §8.7 drawers for details, §8.8 every record linked). Props:
//   { book, can, id, categories, dimensions, version, onClose, onChanged, onOpenVoucher(id), onOpenAsset(id) }
// What it holds: its figures (cost, what the books hold, book value, what the policy has accumulated), its terms, where it came from (the
// voucher, a link), where it is and every move, every run that charged it and every disposal (their journals are links), the policy's
// schedule a year to a row, and the record panel (comments, tasks, documents, history). Its keys are on screen: Ctrl+Enter alter,
// Alt+T move, Alt+S sell or discard, Alt+D delete (an asset with no history), Ctrl+O related.
import { useState } from 'react';
import { ArrowRightLeft, CircleDollarSign, Pencil, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, useToast } from '../../ui.jsx';
import RecordPanel from '../RecordPanel.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import RelatedDrawer, { useGaRelated } from '../shell/RelatedDrawer.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import {
  GA_DISPOSAL_KIND_LABELS, gaAssetDay, gaLifeText, gaMethodText, gaSpanText,
} from '../../../lib/general-accounting/assets.js';
import AssetForm from './AssetForm.jsx';
import DisposalForm from './DisposalForm.jsx';
import TransferForm from './TransferForm.jsx';
import useAssetsRead from './useAssetsRead.js';
import { AssetStatus, EntryStatus, LinkButton, Money, PolicyNote } from './AssetParts.jsx';

function Figure({ label, children, hint }) {
  return (
    <div className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-2">
      <div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">{label}</div>
      <div className="mt-0.5 text-base font-extrabold tabular-nums text-[#1D1D1F]">{children}</div>
      {hint && <div className="text-[11px] text-[#6E6E73]">{hint}</div>}
    </div>
  );
}

function Section({ title, children, empty }) {
  return (
    <section className="mt-5">
      <h4 className="mb-1.5 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">{title}</h4>
      {children === false || children == null || children === '' ? <p className="text-sm text-slate-400">{empty}</p> : children}
    </section>
  );
}

export default function AssetDrawer({ book, can, id, categories, dimensions, version = 0, onClose, onChanged, onOpenVoucher }) {
  const toast = useToast();
  const { data: view, failed, reload } = useAssetsRead(id ? `/general-accounting/assets/${id}` : null, version);
  const [dialog, setDialog] = useState(null);   // 'alter' | 'transfer' | 'dispose' | 'delete'
  const related = useGaRelated();
  const a = view?.asset;
  const liveRuns = (view?.runs ?? []).filter(r => ['draft', 'waiting', 'posted'].includes(r.status));
  const liveDisposal = (view?.disposals ?? []).find(d => ['draft', 'waiting', 'posted'].includes(d.status)) ?? null;
  const used = Boolean(liveRuns.length || liveDisposal);
  const history = Boolean((view?.runs ?? []).length || (view?.disposals ?? []).length || (view?.transfers ?? []).length || (view?.parts ?? []).length);
  const may = can('enter');
  const done = () => { setDialog(null); reload(); onChanged?.(); };

  const keys = [
    { key: 'Ctrl+Enter', label: 'Alter', run: () => setDialog('alter'), when: () => may && Boolean(a), bar: true, inInputs: true },
    { key: 'Alt+T', label: 'Move', run: () => setDialog('transfer'), when: () => may && Boolean(a) && !liveDisposal, bar: true },
    { key: 'Alt+S', label: 'Sell or discard', run: () => setDialog('dispose'), when: () => may && Boolean(a) && !liveDisposal, bar: true },
    { key: 'Alt+D', label: 'Delete', run: () => setDialog('delete'), when: () => may && Boolean(a) && !history, bar: true },
    { ...related.binding, bar: true },
  ];
  useGaHotkeys(keys, { scope: 'Fixed asset', enabled: Boolean(id) && !dialog && !related.open });

  const category = categories?.find(c => c.id === a?.category_id) ?? view?.category ?? null;
  const groups = a ? [
    { label: 'Reports', items: [
      category && { label: `Ledger: ${category.asset_ledger_name}`, hint: 'the cost', to: `reports/ledger?ledger=${category.asset_ledger_id}` },
      category?.accum_ledger_id && { label: `Ledger: ${category.accum_ledger_name}`, hint: 'accumulated depreciation', to: `reports/ledger?ledger=${category.accum_ledger_id}` },
      category && { label: `Ledger: ${category.expense_ledger_name}`, hint: 'the charge', to: `reports/ledger?ledger=${category.expense_ledger_id}` },
      { label: 'Depreciation schedule (book)', to: 'assets/schedule' },
      { label: 'Income-tax block schedule', to: 'assets/tax' },
    ].filter(Boolean) },
    { label: 'Records', items: [
      view.source && { label: `Came from ${view.source.number}`, hint: gaAssetDay(view.source.voucher_date), onOpen: () => onOpenVoucher(view.source.id) },
      ...(view.runs ?? []).filter(r => r.voucher_id).map(r => ({ label: `Run ${gaSpanText(r.period_from, r.period_to)}`, hint: r.number ?? r.status, onOpen: () => onOpenVoucher(r.voucher_id) })),
      ...(view.disposals ?? []).map(d => ({ label: `${GA_DISPOSAL_KIND_LABELS[d.kind]} ${gaAssetDay(d.disposal_date)}`, hint: d.number ?? d.status, onOpen: () => onOpenVoucher(d.voucher_id) })),
    ].filter(Boolean) },
  ] : [];

  const remove = async () => {
    await api.del(`/general-accounting/assets/${a.id}`);
    toast?.success(`${a.code} deleted`);
    onChanged?.();
    onClose();
  };

  return (
    <>
      <Drawer open={Boolean(id)} onClose={onClose} width="xl"
        title={a ? `${a.code} · ${a.name}` : 'Fixed asset'}
        subtitle={a ? `${view.category?.name ?? ''} · ${gaMethodText(a)}` : failed ? 'It could not be loaded.' : 'Loading…'}
        actions={a ? <AssetStatus status={view.status} /> : null}
        footer={a ? <KeyBar bindings={keys} sticky={false} /> : null}>
        {failed && !a && <Button variant="secondary" onClick={reload}>Retry</Button>}
        {a && (
          <div>
            <div className="grid gap-2 sm:grid-cols-4">
              <Figure label="Cost"><Money paise={a.cost_paise} /></Figure>
              <Figure label="Depreciation in the books" hint="charged before the register and posted runs"><Money paise={view.booked_paise} /></Figure>
              <Figure label="Book value"><Money paise={view.status === 'disposed' ? 0 : a.cost_paise - view.booked_paise} /></Figure>
              <Figure label="By the policy, today" hint="what it should have accumulated"><Money paise={view.policy_today_paise} /></Figure>
            </div>
            <PolicyNote className="mt-2" />

            <Section title="Terms">
              <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Bought</dt><dd>{gaAssetDay(a.purchase_date)}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Put to use</dt><dd>{a.put_to_use_date ? gaAssetDay(a.put_to_use_date) : 'Not yet'}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Method</dt><dd>{gaMethodText(a)}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Salvage</dt><dd><Money paise={a.salvage_paise} /></dd></div>
                {a.method === 'wdv' && a.life_months && <div className="flex justify-between gap-3"><dt className="text-slate-500">Useful life</dt><dd>{gaLifeText(a.life_months)}</dd></div>}
                {a.opening_accum_paise > 0 && (
                  <div className="flex justify-between gap-3 sm:col-span-2"><dt className="text-slate-500">Charged before the register</dt>
                    <dd><Money paise={a.opening_accum_paise} /> to {gaAssetDay(a.dep_charged_to)}</dd></div>
                )}
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Income-tax block</dt><dd className="text-right">{a.it_block_key ?? view.category?.it_block_key ?? '—'}</dd></div>
                {a.it_cost_paise != null && <div className="flex justify-between gap-3"><dt className="text-slate-500">Cost for income tax</dt><dd><Money paise={a.it_cost_paise} /></dd></div>}
                {a.serial_no && <div className="flex justify-between gap-3"><dt className="text-slate-500">Serial</dt><dd>{a.serial_no}</dd></div>}
                <div className="flex justify-between gap-3"><dt className="text-slate-500">Vendor</dt><dd className="text-right">{view.vendor?.name ?? a.vendor_name ?? '—'}</dd></div>
              </dl>
              {used && <p className="mt-2 text-xs text-amber-700">Its depreciation terms are fixed now: a run or a disposal used them.</p>}
            </Section>

            <Section title="Came from" empty="Typed into the register (no voucher named): an asset brought over from Tally, say.">
              {view.source && (
                <p className="text-sm">
                  Line {a.source_line_no} of <LinkButton onClick={() => onOpenVoucher(view.source.id)}>{view.source.number}</LinkButton>, {gaAssetDay(view.source.voucher_date)}:
                  {' '}{view.source.ledger_name} <Money paise={view.source.debit_paise} />
                </p>
              )}
            </Section>

            <Section title="Where it is">
              <p className="text-sm">{a.location || 'No location'}{Object.keys(a.dims ?? {}).length ? ` · ${dimensions.dimsText(a.dims)}` : ''}</p>
              {view.transfers.length > 0 && (
                <ul className="mt-1.5 space-y-1 text-sm">
                  {view.transfers.map(t => (
                    <li key={t.id} className="flex flex-wrap gap-x-2 text-slate-600">
                      <span className="font-semibold text-[#1D1D1F]">{gaAssetDay(t.transfer_date)}</span>
                      <span>{t.from_location || '—'}{Object.keys(t.from_dims ?? {}).length ? ` (${dimensions.dimsText(t.from_dims)})` : ''} → {t.to_location || '—'}{Object.keys(t.to_dims ?? {}).length ? ` (${dimensions.dimsText(t.to_dims)})` : ''}</span>
                      <span className="text-slate-400">{t.reason} · {t.created_by}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Depreciation runs" empty="No run has charged it yet.">
              {view.runs.length > 0 && (
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-[10px] uppercase tracking-wide text-slate-400"><th className="py-1">Period</th><th>Journal</th><th>Status</th><th className="text-right">Days</th><th className="text-right">Charged</th></tr></thead>
                  <tbody>{view.runs.map(r => (
                    <tr key={r.run_id} className="border-t border-[#1D1D1F]/[0.06]">
                      <td className="py-1.5">{gaSpanText(r.period_from, r.period_to)}</td>
                      <td><LinkButton onClick={() => onOpenVoucher(r.voucher_id)}>{r.number ?? 'Draft'}</LinkButton></td>
                      <td><EntryStatus status={r.status} /></td>
                      <td className="text-right tabular-nums">{r.days}</td>
                      <td className="text-right"><Money paise={r.amount_paise} /></td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
            </Section>

            {view.disposals.length > 0 && (
              <Section title="Disposal">
                <ul className="space-y-1.5 text-sm">
                  {view.disposals.map(d => (
                    <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <EntryStatus status={d.status} />
                      <span className="font-semibold">{GA_DISPOSAL_KIND_LABELS[d.kind]} on {gaAssetDay(d.disposal_date)}</span>
                      <span>for <Money paise={d.proceeds_paise} /></span>
                      <span className={d.gain_loss_paise < 0 ? 'text-red-600' : 'text-emerald-700'}>{d.gain_loss_paise < 0 ? 'loss' : 'profit'} <Money paise={Math.abs(d.gain_loss_paise)} /></span>
                      <LinkButton onClick={() => onOpenVoucher(d.voucher_id)}>{d.number ?? 'the draft'}</LinkButton>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section title="The policy's schedule" empty="Not in use yet: nothing to depreciate.">
              {view.schedule.length > 0 && (
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-[10px] uppercase tracking-wide text-slate-400"><th className="py-1">Year</th><th className="text-right">Days</th><th className="text-right">Opening</th><th className="text-right">Depreciation</th><th className="text-right">Closing</th></tr></thead>
                  <tbody>{view.schedule.map(r => (
                    <tr key={r.year} className="border-t border-[#1D1D1F]/[0.06]">
                      <td className="py-1.5">{r.year}</td><td className="text-right tabular-nums">{r.days}</td>
                      <td className="text-right"><Money paise={r.opening_paise} /></td><td className="text-right"><Money paise={r.depreciation_paise} /></td>
                      <td className="text-right"><Money paise={r.closing_paise} /></td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
            </Section>

            {view.parts.length > 0 && (
              <Section title="Additions to it">
                <ul className="text-sm">{view.parts.map(p => <li key={p.id}>{p.code} · {p.name} · <Money paise={p.cost_paise} /></li>)}</ul>
              </Section>
            )}

            <div className="mt-5"><RecordPanel book={book} entity="asset" entityId={a.id} /></div>
            {may && (
              <div className="mt-4 flex flex-wrap gap-2 sm:hidden">
                <Button size="sm" variant="secondary" onClick={() => setDialog('alter')}><Pencil size={14} /> Alter</Button>
                {!liveDisposal && <Button size="sm" variant="secondary" onClick={() => setDialog('transfer')}><ArrowRightLeft size={14} /> Move</Button>}
                {!liveDisposal && <Button size="sm" variant="secondary" onClick={() => setDialog('dispose')}><CircleDollarSign size={14} /> Sell or discard</Button>}
                {!history && <Button size="sm" variant="danger" onClick={() => setDialog('delete')}><Trash2 size={14} /> Delete</Button>}
              </div>
            )}
          </div>
        )}
      </Drawer>
      <RelatedDrawer open={related.open} onClose={related.hide} title={a ? `Related to ${a.code}` : 'Related'} groups={groups} />
      {dialog === 'alter' && a && (
        <AssetForm book={book} categories={categories} dimensions={dimensions.dimensions} asset={a} locked={used} onClose={() => setDialog(null)} onDone={done} />
      )}
      {dialog === 'transfer' && a && <TransferForm asset={a} dimensions={dimensions.dimensions} onClose={() => setDialog(null)} onDone={done} />}
      {dialog === 'dispose' && a && (
        <DisposalForm book={book} asset={a} category={category} onClose={() => setDialog(null)}
          onDone={answer => { done(); if (answer?.voucher?.id) onOpenVoucher(answer.voucher.id); }} />
      )}
      <ConfirmDialog open={dialog === 'delete'} onClose={() => setDialog(null)} onConfirm={remove} danger confirmLabel="Delete"
        title={a ? `Delete ${a.code}?` : 'Delete?'} message="It leaves the register. Its record stays in the audit log." />
    </>
  );
}
