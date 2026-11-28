// ItemPicker: an item line's ERP item (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.2, §8.16; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 19), in the shared searchable Select. Props:
//
//   <ItemPicker bookId={book.id} party={ledgerId} side="sales" value={line.item} onChange={(item, fill) => …} data-af="item" />
//
// GET /general-accounting/trade/items?book&party&side&scope&q&limit: a sale opens on the products of the ERP customer the party's ledger
// links to (active first); a purchase on the materials, then the tools, then the products. Alt+A, with the keyboard in the picker, widens
// the list to every item and back. What is typed goes to the server as `q` (final review I3), which finds a name, a code or the party's item
// code among every item of the scope, the first 200 of them; the list in view stays while the next one comes. `onChange` is given the item
// as a line keeps it ({ source, id, code, name, party_code }, or null when cleared) and what it fills (`fill`: HSN/SAC, unit, UQC). A party
// with no ERP customer link has no products: it is said under the picker, which still offers every item on Alt+A.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Select } from '../../ui.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';

const keyOf = it => (it ? `${it.source}:${it.id}` : '');

export default function ItemPicker({ bookId, party = null, side = 'sales', value = null, onChange, disabled = false, ...rest }) {
  const [scope, setScope] = useState('party');
  const [answer, setAnswer] = useState({ key: null, items: null, none: false });
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { const t = setTimeout(() => setQ(typed.trim()), 250); return () => clearTimeout(t); }, [typed]);
  const wrap = useRef(null);
  const asked = `${bookId}|${party ?? ''}|${side}|${scope}|${q}`;
  useEffect(() => {
    let live = true;
    const query = new URLSearchParams({ book: String(bookId), side, scope, limit: '200', ...(party ? { party: String(party) } : {}), ...(q ? { q } : {}) });
    api.get(`/general-accounting/trade/items?${query}`)
      .then(a => { if (live) setAnswer({ key: asked, items: a.items ?? [], none: Boolean(a.no_customer) }); })
      .catch(() => { if (live) setAnswer({ key: asked, items: [], none: false }); });
    return () => { live = false; };
  }, [asked]);   // eslint-disable-line react-hooks/exhaustive-deps
  // the last answer stays in view while the next one comes (a search typed must not shut the field)
  const items = answer.items;
  useGaHotkeys([{
    key: 'Alt+A', label: scope === 'party' ? 'All items' : "The party's items", inInputs: true, run: () => setScope(s => (s === 'party' ? 'all' : 'party')),
    when: () => !disabled && Boolean(wrap.current?.contains(document.activeElement)),
  }], { scope: 'Item picker' });

  const current = keyOf(value);
  const options = useMemo(() => {
    const list = (items ?? []).map(it => ({
      value: keyOf(it), label: it.active === false ? `${it.name} (switched off)` : it.name, search: [it.name, it.code, it.party_item_code].filter(Boolean).join(' '),
      hint: [it.code, it.party_item_code].filter(Boolean).join(' · '), disabled: it.active === false && keyOf(it) !== current,
    }));
    // the line's own item, kept on screen when the list in view does not hold it (another scope, or switched off since)
    if (value && !list.some(o => o.value === current)) list.unshift({ value: current, label: value.name ?? current, search: [value.name, value.code].filter(Boolean).join(' '), hint: value.code ?? '' });
    return list;
  }, [items, value, current]);
  const choose = e => {
    const raw = e.target.value;
    if (!raw) { onChange?.(null, null); return; }
    const it = (items ?? []).find(x => keyOf(x) === raw);
    if (it) onChange?.({ source: it.source, id: it.id, code: it.code ?? null, name: it.name, party_code: it.party_item_code ?? null }, it.fill ?? null);
  };
  const placeholder = items == null ? 'Loading items…'
    : scope === 'all' ? "Any item (Alt+A: the party's)…" : side === 'sales' ? "The party's products (Alt+A: all)…" : 'Materials, tools, products…';
  return (
    <div ref={wrap}>
      <Select options={options} value={current} onChange={choose} disabled={disabled || items == null} placeholder={placeholder}
        renderOption={o => (
          <span className="flex min-w-0 items-baseline justify-between gap-3">
            <span className="min-w-0 truncate font-medium">{o.label}</span>
            <span className="shrink-0 text-[11px] font-normal text-slate-400">{o.hint}</span>
          </span>
        )}
        onQuery={setTyped} {...rest} />
      {side === 'sales' && scope === 'party' && !q && answer.none && (
        <p className="mt-0.5 text-[11px] text-amber-700">This party has no products: link its ledger to an ERP customer in the ledger master, or bill it on a ledger line.</p>
      )}
    </div>
  );
}
