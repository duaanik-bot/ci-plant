// ItemSettings: the Invoicing masters page's Item HSN and units tab (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md
// §8.3; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 21). Props: { book, canEdit }.
//
// What an item line fills from its ERP item: the HSN/SAC, the unit as printed and the UQC (the GST return's unit). Set once for a kind of
// item — each of the ERP's product types, material categories and tool families (GET /general-accounting/trade/settings?book: its `kinds`
// and the `defaults` saved; PUT /general-accounting/trade/item-defaults) — and, where one item differs, for that item alone (its
// `overrides`; PUT /general-accounting/trade/item-overrides). An item's own beats its kind's; a material's HSN in the ERP beats its kind's.
// All three blank removes a setting. An item is found among every item the ERP holds (GET /general-accounting/trade/items, scope all, by
// name or code), and a new override starts from what the item fills today. Each row saves on its own, audited.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Input, SearchInput, useToast } from '../../ui.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { ArapSection } from '../arap/ArapParts.jsx';

const SOURCE = Object.freeze({ product: 'Products', material: 'Materials', tool: 'Tools' });
const KIND = Object.freeze({ product: 'product type', material: 'material category', tool: 'tool family' });
const textOf = v => (v == null ? '' : String(v));
const valuesOf = r => ({ hsn_sac: textOf(r?.hsn_sac), unit: textOf(r?.unit), uqc: textOf(r?.uqc) });
const same = (a, b) => a.hsn_sac === b.hsn_sac && a.unit === b.unit && a.uqc === b.uqc;
const kindLabel = k => (k === '' ? '(no type)' : k.replace(/_/g, ' '));

// One row's three fields and its Save: `saved` is what the server holds (blank when none), `initial` what the fields start from when that
// differs (a new override: what the item fills today), `onSave(values)` sends them.
function SettingRow({ label, hint, saved, initial = null, canEdit, onSave }) {
  const [v, setV] = useState(initial ?? saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setV(saved); }, [saved.hsn_sac, saved.unit, saved.uqc]);   // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = !same(v, saved);
  const save = async () => { setBusy(true); try { await onSave(v); } finally { setBusy(false); } };
  return (
    <tr className="border-t border-[#1D1D1F]/[0.04]">
      <td className="px-3 py-1.5">{label}{hint ? <div className="text-[11px] text-[#86868B]">{hint}</div> : null}</td>
      {['hsn_sac', 'unit', 'uqc'].map(key => (
        <td key={key} className="px-2 py-1">
          <Input className="h-8" aria-label={`${label}: ${key === 'hsn_sac' ? 'HSN/SAC' : key === 'unit' ? 'Unit' : 'UQC'}`} value={v[key]} disabled={!canEdit}
            onChange={e => { const t = key === 'uqc' ? e.target.value.toUpperCase() : e.target.value; setV(s => ({ ...s, [key]: t })); }}
            onKeyDown={e => { if (e.key === 'Enter' && dirty && !busy) { e.preventDefault(); save(); } }} />
        </td>
      ))}
      <td className="whitespace-nowrap px-2 py-1 text-right">
        {canEdit && <Button size="sm" variant={dirty ? 'primary' : 'ghost'} disabled={!dirty || busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</Button>}
      </td>
    </tr>
  );
}

const Head = ({ first }) => (
  <thead>
    <tr className="text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
      <th className="px-3 py-2">{first}</th><th className="w-40 px-2 py-2">HSN/SAC</th><th className="w-32 px-2 py-2">Unit printed</th>
      <th className="w-28 px-2 py-2">UQC</th><th className="w-24 px-2 py-2" />
    </tr>
  </thead>
);

export default function ItemSettings({ book, canEdit }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [settings, setSettings] = useState(null);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState([]);       // items picked for an override not yet saved: { source, id, code, name, fill }
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const load = () => api.get(`/general-accounting/trade/settings?${new URLSearchParams({ book: String(book.id) })}`)
    .then(a => { setSettings(a); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { load(); }, [book.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  // An item to give its own setting: found among every item by name or code, the first 50 shown.
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) { setFound(null); return undefined; }
    let live = true;
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ book: String(book.id), side: 'sales', scope: 'all', q: text, limit: '50' });
      api.get(`/general-accounting/trade/items?${query}`).then(a => { if (live) setFound(a.items ?? []); }).catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q, book.id]);

  const defaults = useMemo(() => new Map((settings?.defaults ?? []).map(d => [`${d.item_source}:${d.item_kind}`, d])), [settings]);
  const overrides = settings?.overrides ?? [];
  const hasOwn = it => overrides.some(o => o.item_source === it.source && o.item_id === it.id) || adding.some(a => a.source === it.source && a.id === it.id);

  const saveDefault = async (source, kind, values) => {
    try {
      const { item_default: row } = await api.put('/general-accounting/trade/item-defaults', { book_id: book.id, item_source: source, item_kind: kind, ...values });
      toast.success(row ? `Saved for every ${KIND[source]} ${kindLabel(kind)}` : `The ${KIND[source]} ${kindLabel(kind)} has no setting now`);
      await load();
    } catch (e) { noAnswer(e); }
  };
  const saveOverride = async (it, values) => {
    try {
      const { item_override: row } = await api.put('/general-accounting/trade/item-overrides', { book_id: book.id, item_source: it.source, item_id: it.id, ...values });
      toast.success(row ? `Saved for ${it.name}` : `${it.name} takes its kind's setting again`);
      setAdding(list => list.filter(a => !(a.source === it.source && a.id === it.id)));
      await load();
    } catch (e) { noAnswer(e); }
  };

  if (failed) return <p className="py-10 text-center text-sm text-slate-500">The item settings could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={load}>Retry</button></p>;
  if (!settings) return <p className="py-10 text-center text-sm text-slate-400">Reading the item settings…</p>;

  return (
    <div className="grid gap-4">
      <ArapSection title="By kind of item" aside={<span className="text-[11px] text-[#86868B]">Every item of the kind takes these, unless it has its own</span>}>
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <Head first="Kind" />
            {Object.keys(SOURCE).map(source => (
              <tbody key={source}>
                <tr><td colSpan={5} className="bg-slate-50/80 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{SOURCE[source]}</td></tr>
                {(settings.kinds?.[source] ?? []).map(kind => (
                  <SettingRow key={`${source}:${kind}`} label={kindLabel(kind)} canEdit={canEdit} saved={valuesOf(defaults.get(`${source}:${kind}`))}
                    onSave={values => saveDefault(source, kind, values)} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      </ArapSection>

      <ArapSection title="One item's own" aside={<span className="text-[11px] text-[#86868B]">Beats its kind's setting; all three blank removes it</span>}>
        {canEdit && (
          <div className="mb-3">
            <SearchInput value={q} onChange={setQ} placeholder="Find an item by name or code to give it its own…" className="w-full max-w-md" />
            {found && (
              <div className="mt-2 max-h-64 overflow-y-auto rounded-2xl border border-slate-200/80">
                {found.length === 0 && <p className="px-3 py-3 text-xs text-slate-500">No item matches.</p>}
                {found.map(it => (
                  <button key={`${it.source}:${it.id}`} type="button" disabled={hasOwn(it)}
                    onClick={() => { setAdding(list => [...list, { source: it.source, id: it.id, code: it.code, name: it.name, fill: it.fill }]); setQ(''); }}
                    className="flex w-full items-baseline justify-between gap-3 border-t border-slate-100 px-3 py-1.5 text-left text-sm first:border-t-0 hover:bg-[#0A84FF]/[0.04] disabled:opacity-50">
                    <span className="min-w-0 truncate"><span className="font-medium">{it.name}</span> <span className="text-[11px] text-slate-400">{SOURCE[it.source]} · {it.code ?? ''}</span></span>
                    <span className="shrink-0 text-[11px] text-slate-400">{hasOwn(it) ? 'has its own' : `fills ${[it.fill?.hsn_sac, it.fill?.unit, it.fill?.uqc].filter(Boolean).join(' · ') || 'nothing yet'}`}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <Head first="Item" />
            <tbody>
              {overrides.length === 0 && adding.length === 0 && (
                <tr><td colSpan={5} className="px-3 py-6 text-center text-[#86868B]">No item has its own setting: each takes its kind&apos;s.</td></tr>
              )}
              {adding.map(it => (
                <SettingRow key={`new:${it.source}:${it.id}`} label={it.name} hint={`${SOURCE[it.source]} · ${it.code ?? ''} · not saved yet`} canEdit={canEdit}
                  saved={valuesOf(null)} initial={valuesOf(it.fill)} onSave={values => saveOverride(it, values)} />
              ))}
              {overrides.map(o => (
                <SettingRow key={o.id} label={o.item_name ?? `${o.item_source} ${o.item_id}`} hint={`${SOURCE[o.item_source]} · ${o.item_code ?? ''}`} canEdit={canEdit}
                  saved={valuesOf(o)} onSave={values => saveOverride({ source: o.item_source, id: o.item_id, name: o.item_name ?? 'the item' }, values)} />
              ))}
            </tbody>
          </table>
        </div>
      </ArapSection>
    </div>
  );
}
