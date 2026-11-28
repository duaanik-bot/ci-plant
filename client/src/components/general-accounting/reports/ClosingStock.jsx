// ClosingStock: the Reports page's Closing Stock tab (MASTER §4 B12). Props: { book, can, change, onVoucher, drillTo, version, onChanged, today }
//
// GET /general-accounting/closing-stock?book; POST /general-accounting/closing-stock. A person enters the closing stock as at a day (its value
// and how it was valued); the app drafts the journal that brings the stock ledger (under Stock-in-Hand) to that value, against the ledger
// that takes the change in stock (an income or expense ledger: Changes in Inventories). The journal is a draft: it opens in its voucher, to
// be submitted and approved like any entry. The days entered are listed with what the books show for them now, so an entry a later posting
// has overtaken (a correction of an earlier month) is seen, and one more entry brings it back into line. Valuation from the ERP's stock is
// wave 2: the value here is a person's, and its basis is said beside it.
import { useEffect, useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { Button, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import { api } from '../../../api.js';
import ReportFrame from './ReportFrame.jsx';
import { gaScreenFree } from './reportKit.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR, gaFromPaise, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import { gaLedgerPath, gaPeriodStart } from '../../../lib/general-accounting/reports.js';

const STATUS = { draft: 'Draft — submit it', submitted: 'Waiting for approval', posted: 'Posted', reversed: 'Reversed', discarded: 'Discarded' };

export default function ClosingStock({ book, can, onVoucher, drillTo, version, onChanged, today }) {
  const toast = useToast();
  const { data, failed, reload } = useReport(`/general-accounting/closing-stock?book=${book.id}`, version);
  const mayEnter = can('enter');
  const [form, setForm] = useState({ as_on: today, amount: '', stock: '', change: '', basis: 'Physical count, at cost or net realisable value whichever is lower', notes: '' });
  const [key, setKey] = useState(() => gaNewSaveKey());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!data) return;
    setForm(f => ({
      ...f,
      stock: f.stock || String(data.defaults?.stock_ledger_id ?? data.ledgers.stock[0]?.id ?? ''),
      change: f.change || String(data.defaults?.change_ledger_id ?? data.ledgers.change.find(l => l.suggested)?.id ?? ''),
    }));
  }, [data]);
  const set = field => e => setForm(f => ({ ...f, [field]: e.target.value }));
  const amountProblem = useMemo(() => { try { gaToPaiseTyped(form.amount); return ''; } catch (e) { return form.amount ? e.message : ''; } }, [form.amount]);

  const save = async (override = null) => {
    const body = override ?? form;
    let amount;
    try { amount = gaToPaiseTyped(body.amount); } catch (e) { toast?.error(e.message); return; }
    if (busy) return;
    setBusy(true);
    try {
      const answer = await api.post('/general-accounting/closing-stock', {
        book_id: book.id, as_on: body.as_on, amount_paise: amount, stock_ledger_id: Number(body.stock), change_ledger_id: Number(body.change),
        basis: body.basis || null, notes: body.notes || null, client_key: key,
      });
      setKey(gaNewSaveKey());
      toast?.success(answer.needed ? 'Closing-stock journal drafted: submit it from its voucher.' : 'The books already show this value: no journal was needed.');
      setForm(f => ({ ...f, amount: '' }));
      await reload();
      onChanged?.();
      if (answer.voucher?.id) onVoucher(answer.voucher.id);
    } catch { /* api.js has said why */ } finally { setBusy(false); }
  };
  useGaHotkeysForForm(mayEnter, () => save());

  return (
    <ReportFrame book={book} tab="closing-stock" title="Closing Stock" periodText="Entered as at a day, posted by a journal" drillTo={drillTo}
      loading={!data} failed={failed} onRetry={reload} notes={data?.notes ?? []}>
      {data && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_1fr]">
          {mayEnter && (
            <form className="ci-form-panel space-y-3" onSubmit={e => { e.preventDefault(); save(); }}>
              <div className="ci-form-panel-title"><span>Enter closing stock</span></div>
              {data.ledgers.stock.length === 0 && <p className="text-sm text-amber-800">This book has no ledger under Stock-in-Hand yet. Add one (Closing Stock) in Setup › Chart of Accounts.</p>}
              <Field label="As at" required><Input type="date" value={form.as_on} onChange={set('as_on')} /></Field>
              <Field label="Value" required hint={amountProblem || 'In rupees, as counted and valued'}><Input inputMode="decimal" value={form.amount} onChange={set('amount')} placeholder="0.00" /></Field>
              <Field label="Stock ledger (under Stock-in-Hand)" required>
                <Select value={form.stock} onChange={set('stock')}>{data.ledgers.stock.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</Select>
              </Field>
              <Field label="The change in stock goes to" required>
                <Select value={form.change} onChange={set('change')}>
                  <option value="">Choose a ledger…</option>
                  {data.ledgers.change.map(l => <option key={l.id} value={l.id}>{l.name} · {l.group_name}</option>)}
                </Select>
              </Field>
              <Field label="How it was valued"><Input value={form.basis} maxLength={500} onChange={set('basis')} /></Field>
              <Field label="Notes"><Textarea value={form.notes} maxLength={500} onChange={set('notes')} /></Field>
              <Button type="submit" disabled={busy || !gaIsValidDate(form.as_on) || !form.amount || Boolean(amountProblem) || !form.stock || !form.change}>
                {busy ? 'Drafting…' : 'Draft the journal'} <span className="text-[11px] opacity-70">Ctrl+A</span>
              </Button>
            </form>
          )}
          <div className="space-y-3">
            <div className="ci-data-panel overflow-x-auto">
              <table className="w-full border-collapse text-sm tabular-nums">
                <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">Days entered</caption>
                <thead>
                  <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                    <th className="px-3 py-2">As at</th><th className="px-3 py-2">Stock ledger</th><th className="px-3 py-2 text-right">Entered</th>
                    <th className="px-3 py-2 text-right">In the books now</th><th className="px-3 py-2 text-right">Difference</th><th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {data.days.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-[#86868B]">No closing stock entered yet.</td></tr>}
                  {data.days.map(d => (
                    <tr key={`${d.as_on}-${d.stock_ledger_id}`} className="border-t border-[#1D1D1F]/[0.04]">
                      <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(d.as_on)}</td>
                      <td className="px-3 py-1.5"><button type="button" className="hover:text-brand-600 hover:underline" onClick={() => drillTo(gaLedgerPath(d.stock_ledger_id, gaPeriodStart(d.as_on, book.books_begin), d.as_on), 'Closing Stock')}>{d.stock_ledger_name}</button></td>
                      <td className="px-3 py-1.5 text-right">{gaFormatINR(d.entered_paise)}</td>
                      <td className="px-3 py-1.5 text-right">{gaFormatINR(d.in_books_paise)}</td>
                      <td className={`px-3 py-1.5 text-right font-semibold ${d.difference_paise ? 'text-amber-700' : 'text-emerald-700'}`}>{d.difference_paise ? gaFormatINR(d.difference_paise) : 'In line'}</td>
                      <td className="px-3 py-1.5 text-right">
                        {d.difference_paise !== 0 && !d.pending && mayEnter && (
                          <Button size="sm" variant="secondary" disabled={busy}
                            onClick={() => save({ ...form, as_on: d.as_on, amount: gaFromPaise(d.entered_paise), stock: String(d.stock_ledger_id) })}>Bring into line</Button>
                        )}
                        {d.pending && <span className="text-xs text-[#86868B]">journal on its way</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="ci-data-panel overflow-x-auto">
              <table className="w-full border-collapse text-sm tabular-nums">
                <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">Entries</caption>
                <thead>
                  <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                    <th className="px-3 py-2">As at</th><th className="px-3 py-2 text-right">Value</th><th className="px-3 py-2 text-right">Books then</th>
                    <th className="px-3 py-2 text-right">Journal</th><th className="px-3 py-2">Voucher</th><th className="px-3 py-2">Basis</th><th className="px-3 py-2">By</th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.map(e => (
                    <tr key={e.id} className="border-t border-[#1D1D1F]/[0.04]">
                      <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(e.as_on)}</td>
                      <td className="px-3 py-1.5 text-right">{gaFormatINR(e.amount_paise)}</td>
                      <td className="px-3 py-1.5 text-right">{gaFormatINR(e.book_balance_paise)}</td>
                      <td className="px-3 py-1.5 text-right">{e.adjustment_paise ? gaFormatINR(e.adjustment_paise) : '—'}</td>
                      <td className="px-3 py-1.5">
                        {e.voucher_id ? <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => onVoucher(e.voucher_id)}>{e.voucher_number ?? `Draft ${e.voucher_id}`}</button> : <span className="text-[#86868B]">none needed</span>}
                        {e.voucher_status && <span className="ml-1 text-[11px] text-[#86868B]">{STATUS[e.voucher_status] ?? e.voucher_status}</span>}
                      </td>
                      <td className="max-w-[14rem] truncate px-3 py-1.5 text-xs" title={e.basis ?? ''}>{e.basis}</td>
                      <td className="px-3 py-1.5 text-xs">{e.created_by}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </ReportFrame>
  );
}

// Ctrl+A accepts the form, as Tally's accept, while the screen is free.
function useGaHotkeysForForm(enabled, run) {
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Draft the closing-stock journal', run, inInputs: true, when: () => enabled && gaScreenFree() }], { scope: 'Closing Stock' });
}
