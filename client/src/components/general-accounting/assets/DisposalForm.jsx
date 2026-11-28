// DisposalForm: record a sale, discard or loss of a fixed asset (S10), in a modal. Props: { book, asset, category, onClose, onDone(answer) }.
// As it is typed the server works the disposal out (GET …/disposal-preview, nothing written): the depreciation no run has charged up to
// the day before it leaves, the book value then, the profit or loss against what it brings in, and the draft journal's lines — a receipt
// when the money comes into a bank or cash ledger, a journal otherwise. Accept makes that DRAFT; it goes into the books by the normal
// submit and approval. GST on the sale of a used asset is invoiced apart (Receivables): pick a sale clearing ledger here then.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Select, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import LedgerPicker from '../LedgerPicker.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { GA_DISPOSAL_KIND_LABELS, gaAssetDay, gaAssetMoney } from '../../../lib/general-accounting/assets.js';
import { gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaTypedPaise, gaWalkKey } from './AssetParts.jsx';

export default function DisposalForm({ book, asset, category, onClose, onDone }) {
  const toast = useToast();
  const { date } = useGaPeriod();
  const box = useRef(null);
  const [f, setF] = useState({ kind: 'sale', disposal_date: date, proceeds: '', proceeds_ledger_id: null, gain_ledger_id: category?.gain_ledger_id ?? null,
    loss_ledger_id: category?.loss_ledger_id ?? null, reason: '' });
  const [plan, setPlan] = useState(null);
  const [problem, setProblem] = useState('');
  const key = useMemo(() => gaNewSaveKey(), []);
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }));
  const proceeds = gaTypedPaise(f.proceeds);
  const query = useMemo(() => {
    if (Number.isNaN(proceeds) || !/^\d{4}-\d{2}-\d{2}$/.test(f.disposal_date)) return null;
    const p = new URLSearchParams({ disposal_date: f.disposal_date, kind: f.kind, proceeds_paise: String(proceeds ?? 0) });
    for (const k of ['proceeds_ledger_id', 'gain_ledger_id', 'loss_ledger_id']) if (f[k]) p.set(k, String(f[k]));
    return p.toString();
  }, [f, proceeds]);
  useEffect(() => {
    if (!query) { setPlan(null); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      api.get(`/general-accounting/assets/${asset.id}/disposal-preview?${query}`)
        .then(answer => { if (live) setPlan(answer); })
        .catch(() => { if (live) setPlan(null); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [asset.id, query]);

  const save = async () => {
    setProblem('');
    if (Number.isNaN(proceeds)) { setProblem('What it brings in is in rupees, with at most two decimals.'); return; }
    try {
      const answer = await api.post(`/general-accounting/assets/${asset.id}/disposals`, {
        kind: f.kind, disposal_date: f.disposal_date, proceeds_paise: proceeds ?? 0, proceeds_ledger_id: f.proceeds_ledger_id,
        gain_ledger_id: f.gain_ledger_id, loss_ledger_id: f.loss_ledger_id, reason: f.reason || null, client_key: key,
      });
      toast?.success(`${asset.code}: the ${answer.voucher?.voucher_type === 'receipt' ? 'receipt' : 'journal'} is drafted. Submit it to post it.`);
      onDone?.(answer);
    } catch (e) { setProblem(e?.message || 'The disposal could not be recorded.'); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Disposal' });
  const field = { 'data-ga-field': '' };
  const gain = plan?.gain_loss_paise ?? 0;
  return (
    <Modal open wide onClose={onClose} title={`Sell or discard ${asset.code}`}
      footer={<>
        <Button variant="secondary" onClick={onClose}><Kbd>Esc</Kbd> Quit</Button>
        <Button onClick={save} disabled={Boolean(plan?.problem)}><Kbd>Ctrl+A</Kbd> Draft the {plan?.voucher_type === 'receipt' ? 'receipt' : 'journal'}</Button>
      </>}>
      <div ref={box} onKeyDown={e => gaWalkKey(e, box.current)} className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="What happened">
              <Select value={f.kind} onChange={e => set('kind', e.target.value)} {...field}
                options={Object.entries(GA_DISPOSAL_KIND_LABELS).map(([value, label]) => ({ value, label }))} />
            </Field>
            <Field label="Leaves the business on" required hint="Depreciation runs to the day before">
              <Input type="date" value={f.disposal_date} onChange={e => set('disposal_date', e.target.value)} autoFocus {...field} />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="It brings in (₹)" hint="Sale money, insurance or scrap value"><Input inputMode="decimal" value={f.proceeds} onChange={e => set('proceeds', e.target.value)} className="text-right tabular-nums" {...field} /></Field>
            <Field label="The money goes to" hint="Bank or cash makes a receipt">
              <LedgerPicker bookId={book.id} value={f.proceeds_ledger_id} onChange={id => set('proceeds_ledger_id', id)} placeholder="A bank, the buyer, or a clearing ledger" />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Profit on disposal to"><LedgerPicker bookId={book.id} value={f.gain_ledger_id} onChange={id => set('gain_ledger_id', id)} /></Field>
            <Field label="Loss on disposal to"><LedgerPicker bookId={book.id} value={f.loss_ledger_id} onChange={id => set('loss_ledger_id', id)} /></Field>
          </div>
          <Field label="Note"><Input value={f.reason} onChange={e => set('reason', e.target.value)} placeholder="Sold to a dealer" {...field} /></Field>
          <p className="text-xs text-slate-500">GST on the sale of a used asset is invoiced apart, from Receivables: then the money goes to a sale clearing ledger here. Confirm the GST treatment with the CA.</p>
          {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
        </div>
        <div className="rounded-2xl bg-[#1D1D1F]/[0.03] p-3">
          <div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">The {plan?.voucher_type === 'receipt' ? 'receipt' : 'journal'} it drafts</div>
          {!plan && <p className="mt-2 text-sm text-slate-500">Working it out…</p>}
          {plan && (
            <>
              <dl className="mt-2 grid grid-cols-2 gap-2 text-sm">
                <div><dt className="text-xs text-slate-500">Cost</dt><dd className="font-semibold tabular-nums">{gaAssetMoney(plan.cost_paise)}</dd></div>
                <div><dt className="text-xs text-slate-500">Depreciation in the books</dt><dd className="font-semibold tabular-nums">{gaAssetMoney(plan.booked_paise)}</dd></div>
                <div><dt className="text-xs text-slate-500">Not yet charged, to {gaAssetDay(f.disposal_date)}</dt><dd className="font-semibold tabular-nums">{gaAssetMoney(plan.catch_up_paise)}</dd></div>
                <div><dt className="text-xs text-slate-500">Book value</dt><dd className="font-semibold tabular-nums">{gaAssetMoney(plan.nbv_paise)}</dd></div>
                <div className="col-span-2"><dt className="text-xs text-slate-500">{gain >= 0 ? 'Profit' : 'Loss'} on disposal</dt>
                  <dd className={`text-lg font-extrabold tabular-nums ${gain < 0 ? 'text-red-600' : 'text-emerald-700'}`}>{gaAssetMoney(Math.abs(gain))}</dd></div>
              </dl>
              {plan.problem ? <p className="mt-3 text-sm font-medium text-red-600">{plan.problem}</p> : (
                <table className="mt-3 w-full text-xs">
                  <thead><tr className="text-left text-[10px] uppercase tracking-wide text-slate-400"><th className="py-1">Ledger</th><th className="py-1 text-right">Dr</th><th className="py-1 text-right">Cr</th></tr></thead>
                  <tbody>
                    {plan.lines.map(l => (
                      <tr key={`${l.ledger_id}-${l.debit_paise}-${l.credit_paise}`} className="border-t border-[#1D1D1F]/[0.06]">
                        <td className="py-1 pr-2">{l.ledger_name ?? `#${l.ledger_id}`}</td>
                        <td className="py-1 text-right tabular-nums">{l.debit_paise ? gaAssetMoney(l.debit_paise) : ''}</td>
                        <td className="py-1 text-right tabular-nums">{l.credit_paise ? gaAssetMoney(l.credit_paise) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
