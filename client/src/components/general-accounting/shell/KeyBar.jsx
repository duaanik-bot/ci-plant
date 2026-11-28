// KeyBar: the slim bar at the foot of a screen with the screen's verbs and their keys (S9, master design §8.5) — Tally's "A Accept ·
// Q Quit · D Delete · X Cancel" — every one clickable as well. Shared: every slice drops it into its screens. It draws the very
// binding objects the screen gives useGaHotkeys, so a key shown is a key that works, and a verb the screen does not have is not shown.
//
//   const keys = [
//     { key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true, bar: true },
//     { key: 'Esc', label: 'Quit', run: close, bar: true },
//     { key: 'Alt+D', label: 'Delete', run: discard, bar: true, when: () => voucher.status === 'draft' },
//     { key: 'Alt+X', label: 'Cancel', run: reverse, bar: true, when: () => can.reverse },
//     { key: 'F2', label: 'Date', run: pickDate, rail: true },
//   ];
//   useGaHotkeys(keys, { scope: 'Payment entry' });
//   …
//   <KeyBar bindings={keys} />                 or   <KeyBar scope="Payment entry" />  (the scope's live bindings)
//
//   bindings  the binding objects (the same array as useGaHotkeys'); the ones marked `bar: true` are drawn, or every one when
//             none is marked
//   scope     instead of bindings: the live bindings of that useGaHotkeys scope
//   sticky    stay at the foot of the window while the screen scrolls (default true)
//   extra     anything to draw at the bar's right end (a status line, say)
//
// A binding whose `when()` answers false, or that is marked `disabled`, is drawn greyed and does nothing (Tally greys what it cannot
// do now); one with `show: false` is not drawn. `primary` draws the screen's main verb in the accent colour (Accept, say), `hint` is
// its tooltip, and a binding with no key is a plain button (an action no key fits). A click runs the binding's own `run`, exactly
// as the key does. Hidden on paper.
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaScopeBindings, useGaBindingsVersion } from '../../../lib/general-accounting/hotkeys.js';
import { Kbd } from './GaMenu.jsx';
import { gaBindingLive, gaBindingsFor } from './model.js';

export default function KeyBar({ bindings, scope, sticky = true, extra = null }) {
  useGaBindingsVersion();
  const items = gaBindingsFor(bindings ?? (scope ? gaScopeBindings(scope) : []), 'bar');
  if (!items.length && !extra) return null;
  return (
    <div className={`no-print ${sticky ? 'sticky bottom-3 z-20' : ''} mt-4`}>
      <div role="toolbar" aria-label="Keys of this screen"
        className="mx-auto flex w-fit max-w-full flex-wrap items-center gap-1 rounded-full border border-white/70 bg-white/80 p-1 shadow-lift backdrop-blur-xl">
        {items.map(b => {
          const on = gaBindingLive(b);
          const keyText = gaKeyLabel(b.key);
          return (
            <button key={`${b.key}-${b.label}`} type="button" disabled={!on} onClick={() => { if (gaBindingLive(b)) b.run(); }}
              title={on ? (b.hint || (keyText ? `${b.label} (${keyText})` : b.label)) : `${b.label}: not now`}
              className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${b.primary
                ? 'bg-[#0A84FF] text-white enabled:hover:bg-[#0071E3]' : 'text-[#1D1D1F] enabled:hover:bg-[#1D1D1F]/[0.06]'}`}>
              {keyText && <Kbd>{keyText}</Kbd>}{b.label}
            </button>
          );
        })}
        {extra && <span className="px-2 text-xs text-[#6E6E73]">{extra}</span>}
      </div>
    </div>
  );
}
