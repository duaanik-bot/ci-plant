// RelatedDrawer: Ctrl+O, "Related" (S9, master design §8.8) — a right drawer of the reports and records related to what is on
// screen: for a voucher its party's ledger, the bills it settled, its bank match, the ERP document it came from; for a party its
// statement, open bills, ageing, recent vouchers. Shared: every slice drops it into its screens with its own list.
//
//   const related = useGaRelated();                                   // { open, show, hide, binding }
//   useGaHotkeys([...keys, related.binding], { scope: 'Voucher' });    // Ctrl+O opens it (and the ActionRail shows it)
//   <RelatedDrawer open={related.open} onClose={related.hide} title="Related to SV/12" groups={[
//     { label: 'Reports', items: [{ label: 'Ledger: Northwind (Demo)', to: 'reports/ledger?ledger=12', hint: 'this period' }] },
//     { label: 'Records', items: [{ label: 'Bill INV-12', onOpen: () => openBill(31), count: '₹1,180.00 owed' }] },
//   ]} />
//
//   groups    [{ label, items: [{ label, hint, count, to, onOpen }] }]: `to` is a path under /general-accounting (or an ERP path with a
//             leading '/') opened through the shell, so the page keeps its place and Esc comes back; `onOpen` runs instead
//   title / subtitle   the drawer's heading
//
// Up and Down walk the list, Enter opens, a typed word narrows it, Esc closes. An empty list says there is nothing related rather
// than drawing an empty drawer.
import { useCallback, useMemo, useState } from 'react';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import Drawer from './Drawer.jsx';
import { useGaShell } from './context.js';

// The open state of a screen's Related drawer, and the Ctrl+O binding that opens it (marked for the ActionRail).
export function useGaRelated() {
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const hide = useCallback(() => setOpen(false), []);
  const binding = useMemo(() => ({ key: 'Ctrl+O', label: 'Related', run: show, rail: true }), [show]);
  return { open, show, hide, binding };
}

export default function RelatedDrawer({ open, onClose, title = 'Related', subtitle, groups = [] }) {
  const shell = useGaShell();
  const [filter, setFilter] = useState('');
  const [lit, setLit] = useState(0);
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = groups
    .map(g => ({ label: g.label, items: (g.items || []).filter(it => words.every(w => `${it.label} ${it.hint ?? ''}`.toLowerCase().includes(w))) }))
    .filter(g => g.items.length);
  const flat = shown.flatMap(g => g.items);
  const at = Math.min(lit, Math.max(0, flat.length - 1));
  const openIt = it => {
    if (!it) return;
    onClose();
    if (typeof it.onOpen === 'function') it.onOpen();
    else if (it.to != null) shell.open(it.to);
  };
  useGaHotkeys([
    { key: 'Down', label: 'Next', run: () => setLit(i => Math.min(flat.length - 1, i + 1)), inInputs: true },
    { key: 'Up', label: 'Previous', run: () => setLit(i => Math.max(0, i - 1)), inInputs: true },
    { key: 'Enter', label: 'Open', run: () => openIt(flat[at]), inInputs: true },
  ], { scope: 'Related', enabled: open });
  let index = -1;
  return (
    <Drawer open={open} onClose={onClose} title={title} subtitle={subtitle}>
      <input value={filter} onChange={e => { setFilter(e.target.value); setLit(0); }} placeholder="Narrow the list…" aria-label="Narrow the related list"
        className="mb-3 h-9 w-full rounded-full border border-[#1D1D1F]/[0.10] bg-white/80 px-4 text-sm outline-none focus:border-[#0064D2]/50" />
      {shown.map(g => (
        <div key={g.label} className="mb-3">
          <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{g.label}</div>
          {g.items.map(it => {
            index += 1;
            const mine = index;
            return (
              <button key={`${g.label}:${it.label}`} type="button" onMouseEnter={() => setLit(mine)} onClick={() => openIt(it)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm ${mine === at ? 'bg-[#E1EFFF] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.18)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-[#1D1D1F]">{it.label}</span>
                  {it.hint && <span className="block truncate text-xs text-[#6E6E73]">{it.hint}</span>}
                </span>
                {it.count && <span className="shrink-0 text-xs font-semibold tabular-nums text-[#0064D2]">{it.count}</span>}
              </button>
            );
          })}
        </div>
      ))}
      {!flat.length && <p className="py-6 text-center text-sm text-[#6E6E73]">{words.length ? 'Nothing related matches.' : 'Nothing related to show.'}</p>}
    </Drawer>
  );
}
