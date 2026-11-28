// General Accounting's keyboard layer, the React half. Any screen binds its keys with
//
//   useGaHotkeys([
//     { key: 'F8', label: 'Sales voucher', run: () => navigate('/general-accounting/vouchers/new/sales') },
//     { key: 'Alt+C', label: 'Create a ledger', run: openCreate, inInputs: true },
//   ], { scope: 'Banking' });
//
// and the shortcut sheet (F1 / ?) lists whatever is bound right now, grouped by scope, from gaActiveBindings(). The table of
// what each Tally key does in General Accounting is keys.js; the shell installs its global keys from it (shell/ShellKeys.jsx).
//
// How a press is decided: one capture-phase listener on window walks the live registrations from the most recently
// mounted to the first, so a dialog's keys win over its screen's and a screen's win over the shell's (Esc closes the
// dialog before it leaves the screen). The first binding whose key matches runs, and the press goes no further.
// Plain typing in a text field (a printable character without Ctrl, Alt or Meta) is left to the field unless the binding
// says inInputs: true; function keys, Esc, Enter-with-modifiers and Ctrl/Alt combinations reach the layer from anywhere,
// as they do in Tally. A binding with `when: () => false` is skipped, so a key can be live only in some states.
// AltGr is typing: on a keyboard where AltGr+E is € (it arrives as Ctrl+Alt+E), a text field keeps it.
// A screen of General Accounting's switch (shell/GaScreens.jsx) has its keys on only while it is on show or drawn over a page; and
// while a switch waits, no screen's keys fire at all — only those registered outside every screen — though the key bar and the sheet
// still draw what the page on show binds (final review F3).
// The ERP's own dialogs and pop-up menus (ui.jsx: Modal, ConfirmDialog, menus and pickers) are drawn with data-ci-overlay and
// close on their own Esc; gaOverlayOpen() says one is open, and the shell's keys stand back while it is.
// Client code: no Object.hasOwn (the ERP's browser baseline), no JSX (this is a .js file).
import { useContext, useEffect, useRef, useState } from 'react';
import { gaIsTyping, gaKeyOf, gaNormKey } from './keymatch.js';
import { GaScreenContext } from './screenContext.js';
import { gaScreenKeysFire, gaScreenKeysLive } from './screens.js';

const live = [];          // { id, scope, ref } in mount order; ref.current is the latest bindings list
const listeners = new Set();
let nextId = 1;
let installed = false;
// The module's switch while it waits (shell/GaScreens.jsx: a screen is being prepared): { shown, push } — shown the page on show's
// location (null in the module's first hold, when nothing is on show yet), push whether a click or a key started the switch
// (screens.js gaScreensAfter, gaSwitchEsc, gaEntryReplacesSwitch); null while no switch waits.
let waiting = null;

const isEditable = el => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''));
const notify = () => listeners.forEach(fn => { try { fn(); } catch { /* a broken listener must not break the keyboard */ } });
// An entry registered by a screen still being prepared (or left under voucher entry) is silent; it goes live when its role does.
// What is live is what the key bar, the action rail and the shortcut sheet draw.
const entryLive = e => !e.screen || gaScreenKeysLive(e.screen.current);
// What a press runs (final review F3): while a switch waits, no screen's keys fire, the page on show's included, though what they draw
// stays as it was (no flicker of the key bar on every switch); only what is registered outside every screen does — the shell's keys,
// the bar's More menu, the shell's own dialogs and the switch's Esc.
const entryFires = e => !e.screen || gaScreenKeysFire(e.screen.current, waiting != null);
const altGraph = e => typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');

// Whether a dialog or a pop-up of the ERP is open: anything drawn with data-ci-overlay but the selection dock, which stays up
// while rows are ticked and is no dialog.
export function gaOverlayOpen() {
  if (typeof document === 'undefined') return false;
  return !!document.querySelector('[data-ci-overlay]:not(.ci-select-dock)');
}

// Whether the keyboard is in a text field (or a select): where Esc first leaves the field.
export function gaInField() {
  return typeof document !== 'undefined' && isEditable(document.activeElement);
}

function onKeyDown(e) {
  if (e.defaultPrevented || e.isComposing) return;
  const name = gaKeyOf(e);
  if (!name) return;
  const editable = isEditable(e.target);
  if (editable && altGraph(e) && typeof e.key === 'string' && e.key.length === 1) return;
  const typing = editable && gaIsTyping(name);
  for (let i = live.length - 1; i >= 0; i -= 1) {
    if (!entryFires(live[i])) continue;
    const list = live[i].ref.current || [];
    for (const b of list) {
      if (!b || gaNormKey(b.key) !== name) continue;
      if (typing && !b.inInputs) continue;
      if (typeof b.when === 'function' && !b.when()) continue;
      e.preventDefault();
      e.stopPropagation();
      try { b.run(e); } catch (err) { console.error('[ga hotkey]', name, err); }
      return;
    }
  }
}

function install() {
  if (installed || typeof window === 'undefined') return;
  window.addEventListener('keydown', onKeyDown, true);
  installed = true;
}

// Bind keys while the calling component is mounted. `bindings` may change on every render; the latest list is used.
// `outer: true` is the shell's: its registration stays beneath every other whenever it mounts. React runs a child's effects before
// its parent's, so on the first load the shell, a parent of every screen, would otherwise register last and win; an outer
// registration is always walked after the rest, so a screen's own F2 or Esc wins over the shell's.
export function useGaHotkeys(bindings, { scope = 'Screen', enabled = true, outer = false } = {}) {
  const screen = useContext(GaScreenContext);
  const ref = useRef(bindings);
  ref.current = bindings;
  useEffect(() => {
    if (!enabled) return undefined;
    install();
    const entry = { id: nextId++, scope, ref, outer, screen: screen ? screen.roleRef : null };
    if (outer) {
      const firstInner = live.findIndex(e => !e.outer);
      live.splice(firstInner < 0 ? live.length : firstInner, 0, entry);
    } else live.push(entry);
    notify();
    return () => {
      const at = live.indexOf(entry);
      if (at >= 0) live.splice(at, 1);
      notify();
    };
  }, [scope, enabled]);
}

// What is bound right now, for the shortcut sheet: [{ scope, key, label }] with later (inner) scopes first. A binding whose `when`
// answers false is left out, unless { whatever: true }: the sheet is itself a dialog, and the keys of the screen beneath it stand
// back only while it is open, so it lists every key mounted.
export function gaActiveBindings({ whatever = false } = {}) {
  const out = [];
  for (let i = live.length - 1; i >= 0; i -= 1) {
    if (!entryLive(live[i])) continue;
    for (const b of live[i].ref.current || []) {
      if (b && b.key && b.label && (whatever || typeof b.when !== 'function' || b.when())) out.push({ scope: live[i].scope, key: gaNormKey(b.key), label: b.label });
    }
  }
  return out;
}

// The binding a press of `key` would run now, innermost first, leaving out the scopes named in `exclude` (a menu that offers
// "this screen's export" asks for Ctrl+E without the shell's own fallback). { scope, label, run } or null. While a switch waits, a
// screen's bindings are not found (they would not fire).
export function gaFindBinding(key, { exclude = [] } = {}) {
  const name = gaNormKey(key);
  for (let i = live.length - 1; i >= 0; i -= 1) {
    if (!entryFires(live[i])) continue;
    if (exclude.includes(live[i].scope)) continue;
    for (const b of live[i].ref.current || []) {
      if (!b || gaNormKey(b.key) !== name) continue;
      if (typeof b.when === 'function' && !b.when()) continue;
      return { scope: live[i].scope, label: b.label, run: b.run };
    }
  }
  return null;
}

// Run what a press of `key` would run (gaFindBinding's binding). Answers whether there was one.
export function gaRunBinding(key, options) {
  const found = gaFindBinding(key, options);
  if (!found || typeof found.run !== 'function') return false;
  try { found.run(); } catch (err) { console.error('[ga hotkey]', key, err); }
  return true;
}

// The live binding objects of a scope, as the screen passed them (its key bar and action rail draw them: shell/KeyBar.jsx,
// shell/ActionRail.jsx). The innermost registration of that scope name; [] when none is mounted.
export function gaScopeBindings(scope) {
  for (let i = live.length - 1; i >= 0; i -= 1) {
    if (!entryLive(live[i])) continue;
    if (live[i].scope === scope) return (live[i].ref.current || []).filter(Boolean);
  }
  return [];
}

// Re-render something (the sheet) when bindings come and go. Returns the unsubscribe function.
export function gaOnBindingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// The same, as a hook: the component re-renders when a registration mounts or unmounts.
export function useGaBindingsVersion() {
  const [version, setVersion] = useState(0);
  useEffect(() => gaOnBindingsChange(() => setVersion(v => v + 1)), []);
  return version;
}

// Say that what is live changed though no registration came or went: a screen's role moved (the module's switch shows a prepared
// screen, or Esc brings back the page under voucher entry; shell/GaScreens.jsx), so the key bar and an open shortcut sheet redraw
// on that change itself.
export function gaBindingsChanged() {
  notify();
}

// The module's switch says when it waits and when it is over (shell/GaScreens.jsx, in step with the commit): `state` is { shown, push }
// (the page on show's location, null when nothing is on show yet; whether a click or a key started the switch), or null. Nothing is
// redrawn: only what fires changes (entryFires).
export function gaSwitchWaits(state) {
  waiting = state || null;
}

// The switch that waits now, as GaScreens said it, or null. The shell asks it before it opens voucher entry (gaEntryReplacesSwitch).
export function gaWaitingSwitch() {
  return waiting;
}
