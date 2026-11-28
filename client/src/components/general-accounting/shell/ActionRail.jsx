// ActionRail: the column at the right of a screen with its other actions and their keys (S9, master design §8.5) — Tally's right
// button bar (F2 Date, Alt+C Create, Ctrl+I More details, Ctrl+O Related, Ctrl+L Optional…) — every one clickable as well. Shared:
// every slice drops it into its screens, beside the screen's own content. Like KeyBar it draws the binding objects the screen gives
// useGaHotkeys, so only actions the screen really has are shown.
//
//   <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
//     <div>…the screen…</div>
//     <ActionRail bindings={keys} />           or   <ActionRail scope="Payment entry" title="Voucher" />
//   </div>
//
//   bindings  the binding objects; the ones marked `rail: true` are drawn, or every one when none is marked
//   scope     instead of bindings: the live bindings of that useGaHotkeys scope
//   title     the rail's caption (default 'Actions')
//   sticky    stay in view while the screen scrolls (default true)
//
// A binding may carry `group` (a caption it is drawn under) and `hint` (a quieter line). One whose `when()` answers false, or that
// is marked `disabled`, is greyed and does nothing; `show: false` hides it. `active` makes it a toggle (pressed and highlighted while
// it is on: an optional voucher, say), and one with no key is a plain button (an action of ours no key fits). On a narrow screen the
// rail becomes a wrapped row. Hidden on paper.
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaScopeBindings, useGaBindingsVersion } from '../../../lib/general-accounting/hotkeys.js';
import { Kbd } from './GaMenu.jsx';
import { gaBindingLive, gaBindingsFor } from './model.js';

export default function ActionRail({ bindings, scope, title = 'Actions', sticky = true }) {
  useGaBindingsVersion();
  const items = gaBindingsFor(bindings ?? (scope ? gaScopeBindings(scope) : []), 'rail');
  if (!items.length) return null;
  const groups = [];
  for (const b of items) {
    const label = b.group ?? '';
    let g = groups.find(x => x.label === label);
    if (!g) { g = { label, items: [] }; groups.push(g); }
    g.items.push(b);
  }
  return (
    <nav aria-label={title} className={`no-print ${sticky ? 'lg:sticky lg:top-24' : ''} h-fit`}>
      <div className="ci-form-panel p-2">
        <div className="px-2 pb-1.5 pt-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{title}</div>
        <div className="flex flex-wrap gap-1 lg:flex-col lg:flex-nowrap">
          {groups.map(g => (
            <div key={g.label || '-'} className="contents lg:flex lg:flex-col lg:gap-0.5">
              {g.label && <div className="hidden px-2 pt-2 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#A1A1A6] lg:block">{g.label}</div>}
              {g.items.map(b => {
                const on = gaBindingLive(b);
                const keyText = gaKeyLabel(b.key);
                return (
                  <button key={`${b.key}-${b.label}`} type="button" disabled={!on} onClick={() => { if (gaBindingLive(b)) b.run(); }}
                    title={on ? undefined : `${b.label}: not now`} aria-label={keyText ? `${b.label} (${keyText})` : b.label}
                    aria-pressed={b.active === undefined ? undefined : Boolean(b.active)}
                    className={`flex items-center gap-2 rounded-xl px-2 py-1.5 text-left text-xs font-semibold transition-colors disabled:opacity-40 ${b.active
                      ? 'bg-[#E1EFFF] text-[#0064D2]' : 'text-[#1D1D1F] enabled:hover:bg-[#1D1D1F]/[0.05]'}`}>
                    {keyText && <Kbd>{keyText}</Kbd>}
                    <span className="min-w-0">
                      <span className="block truncate">{b.label}</span>
                      {b.hint && <span className="block truncate text-[11px] font-normal text-[#86868B]">{b.hint}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </nav>
  );
}
