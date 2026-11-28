// LedgerRules: the Invoicing masters page's Item posting ledgers tab (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md
// §8.4; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 21). Props: { book, canEdit }.
//
// The ledger an item line posts to when the line names none: a rule is a purpose (sales, a sales return, a purchase, a purchase return), a
// supply (within the state, interstate, or either) and a GST rate (or any), and the most particular rule in force wins. GET
// /general-accounting/trade/settings?book (its `rules`); POST /general-accounting/trade/ledger-rules adds one, PUT …/ledger-rules/:id changes
// or switches one off — a second rule in force for the same purpose, supply and rate is refused. A rule naming the supply outranks one naming
// the rate, and one naming both outranks either (lib/general-accounting/trade.js gaLedgerRuleFor). And "GST follows the goods": a charge
// ledger (freight outward, packing) whose line takes the rate of the goods it goes with — its tick per ledger, PUT
// /general-accounting/trade/follows-goods { book_id, ledger_id, on }. Every save is audited.
import { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, Input, SearchInput, Select, useToast } from '../../ui.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { ArapSection } from '../arap/ArapParts.jsx';
import { GA_TRADE_PURPOSES } from '../../../lib/general-accounting/trade.js';

const PURPOSE = Object.freeze({ sales: 'Sales', sales_return: 'Sales return', purchase: 'Purchase', purchase_return: 'Purchase return' });
const PURPOSES = GA_TRADE_PURPOSES.map(p => ({ value: p, label: PURPOSE[p] ?? p }));
const SUPPLIES = [{ value: '', label: 'Either' }, { value: 'intra', label: 'Within the state' }, { value: 'inter', label: 'Interstate' }];
const textOf = v => (v == null ? '' : String(v));
const formOf = r => ({ purpose: r?.purpose ?? 'sales', supply: r?.supply ?? '', gst_rate: r?.gst_rate == null ? '' : String(r.gst_rate),
  ledger_id: r?.ledger_id ?? null, active: r?.active ?? true, notes: textOf(r?.notes) });
const sameRule = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function RuleRow({ rule = null, bookId, ledgers, canEdit, onSave, onCancel }) {
  const start = useMemo(() => formOf(rule), [rule]);
  const [f, setF] = useState(start);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setF(start); }, [start]);
  const set = patch => setF(s => ({ ...s, ...patch }));
  const dirty = rule == null || !sameRule(f, start);
  const save = async () => { setBusy(true); try { await onSave(f); } finally { setBusy(false); } };
  return (
    <tr className={`border-t border-[#1D1D1F]/[0.04] ${rule && !rule.active ? 'opacity-60' : ''}`}>
      <td className="px-2 py-1"><Select aria-label="Purpose" options={PURPOSES} value={f.purpose} disabled={!canEdit} onChange={e => set({ purpose: e.target.value })} /></td>
      <td className="px-2 py-1"><Select aria-label="Supply" options={SUPPLIES} value={f.supply} disabled={!canEdit} onChange={e => set({ supply: e.target.value })} /></td>
      <td className="px-2 py-1">
        <Input aria-label="GST rate" className="h-10 text-right" inputMode="decimal" placeholder="Any" value={f.gst_rate} disabled={!canEdit}
          onChange={e => set({ gst_rate: e.target.value })} />
      </td>
      <td className="min-w-[16rem] px-2 py-1">
        <LedgerPicker bookId={bookId} ledgers={ledgers} value={f.ledger_id} disabled={!canEdit} placeholder="The ledger the lines post to…" onChange={id => set({ ledger_id: id })} />
      </td>
      <td className="px-2 py-1"><Input aria-label="Notes" value={f.notes} disabled={!canEdit} onChange={e => set({ notes: e.target.value })} /></td>
      <td className="px-2 py-1">{rule && <Checkbox label="In force" checked={f.active} disabled={!canEdit} onChange={e => set({ active: e.target.checked })} />}</td>
      <td className="whitespace-nowrap px-2 py-1 text-right">
        {canEdit && (
          <span className="inline-flex gap-1">
            {onCancel && <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>}
            <Button size="sm" variant={dirty ? 'primary' : 'ghost'} disabled={!dirty || busy || f.ledger_id == null} onClick={save}>{busy ? 'Saving…' : rule ? 'Save' : 'Add'}</Button>
          </span>
        )}
      </td>
    </tr>
  );
}

export default function LedgerRules({ book, canEdit }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [settings, setSettings] = useState(null);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [ticking, setTicking] = useState(() => new Set());
  const { ledgers } = useBookLedgers(book.id);
  const load = () => api.get(`/general-accounting/trade/settings?${new URLSearchParams({ book: String(book.id) })}`)
    .then(a => { setSettings(a); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { load(); }, [book.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  // The ledgers an item line can post to: no party's, no bank's or cash; the switched-off ones only where a rule already names them.
  const itemLedgers = useMemo(() => (ledgers == null ? null : ledgers.filter(l => !l.is_party && !l.is_bank_cash)), [ledgers]);
  const follows = useMemo(() => new Set(settings?.follows_goods ?? []), [settings]);
  const charges = useMemo(() => {
    const text = q.trim().toLowerCase();
    return (itemLedgers ?? []).filter(l => (l.active !== false || follows.has(l.id)) && (!text || String(l.name).toLowerCase().includes(text) || String(l.code ?? '').toLowerCase().includes(text)))
      .sort((a, b) => Number(follows.has(b.id)) - Number(follows.has(a.id)) || String(a.name).localeCompare(String(b.name)));
  }, [itemLedgers, follows, q]);

  const bodyOf = f => ({ purpose: f.purpose, supply: f.supply || null, gst_rate: f.gst_rate.trim() === '' ? null : f.gst_rate.trim(), ledger_id: f.ledger_id,
    notes: f.notes.trim() || null });
  const addRule = async f => {
    try {
      await api.post('/general-accounting/trade/ledger-rules', { book_id: book.id, ...bodyOf(f) });
      toast.success('Rule added');
      setAdding(false);
      await load();
    } catch (e) { noAnswer(e); }
  };
  const saveRule = async (rule, f) => {
    try {
      await api.put(`/general-accounting/trade/ledger-rules/${rule.id}`, { ...bodyOf(f), active: f.active });
      toast.success(f.active ? 'Rule saved' : 'Rule switched off');
      await load();
    } catch (e) { noAnswer(e); }
  };
  const tick = async (ledger, on) => {
    setTicking(s => new Set(s).add(ledger.id));
    try {
      await api.put('/general-accounting/trade/follows-goods', { book_id: book.id, ledger_id: ledger.id, on });
      toast.success(on ? `${ledger.name}: its GST follows the goods` : `${ledger.name}: its own GST rate`);
      await load();
    } catch (e) { noAnswer(e); } finally { setTicking(s => { const n = new Set(s); n.delete(ledger.id); return n; }); }
  };

  if (failed) return <p className="py-10 text-center text-sm text-slate-500">The posting rules could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={load}>Retry</button></p>;
  if (!settings) return <p className="py-10 text-center text-sm text-slate-400">Reading the posting rules…</p>;
  const rules = settings.rules ?? [];

  return (
    <div className="grid gap-4">
      <ArapSection title="Posting rules" aside={canEdit && !adding ? (
        <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline" onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5" />Add a rule</button>
      ) : null}>
        <p className="mb-2 text-xs text-[#6E6E73]">An item line with no ledger of its own posts by the most particular rule in force: one naming its supply and its rate, then its supply alone, then its rate alone, then one for either and any.</p>
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
                <th className="px-2 py-2">Purpose</th><th className="px-2 py-2">Supply</th><th className="w-24 px-2 py-2">GST %</th><th className="px-2 py-2">Ledger</th>
                <th className="px-2 py-2">Notes</th><th className="px-2 py-2" /><th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {adding && <RuleRow bookId={book.id} ledgers={itemLedgers} canEdit={canEdit} onSave={addRule} onCancel={() => setAdding(false)} />}
              {rules.length === 0 && !adding && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-[#86868B]">No rule yet: an item line then needs its ledger chosen on the line.</td></tr>
              )}
              {rules.map(r => <RuleRow key={r.id} rule={r} bookId={book.id} ledgers={itemLedgers} canEdit={canEdit} onSave={f => saveRule(r, f)} />)}
            </tbody>
          </table>
        </div>
      </ArapSection>

      <ArapSection title="GST follows the goods" aside={<span className="text-[11px] text-[#86868B]">{follows.size} ticked</span>}>
        <p className="mb-2 text-xs text-[#6E6E73]">A charge billed with goods — freight outward, packing — takes the GST rate of the goods it goes with. Tick its ledger.</p>
        <SearchInput value={q} onChange={setQ} placeholder="Find a ledger…" className="mb-2 w-full max-w-sm" />
        <div className="max-h-80 overflow-y-auto rounded-2xl border border-slate-200/80 px-3 py-2">
          {itemLedgers == null && <p className="py-2 text-xs text-slate-400">Reading the ledgers…</p>}
          {itemLedgers != null && charges.length === 0 && <p className="py-2 text-xs text-slate-500">No ledger matches.</p>}
          <div className="grid gap-1 sm:grid-cols-2">
            {charges.map(l => (
              <Checkbox key={l.id} label={`${l.name}${l.active === false ? ' (switched off)' : ''}`} checked={follows.has(l.id)}
                disabled={!canEdit || ticking.has(l.id)} onChange={e => tick(l, e.target.checked)} />
            ))}
          </div>
        </div>
      </ArapSection>
    </div>
  );
}
