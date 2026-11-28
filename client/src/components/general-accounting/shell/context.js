// The shell's context (S9): what the keyboard layer (ShellKeys.jsx) lends the screens drawn inside it — the Gateway's menus, the
// voucher-entry route, the palette — so they open a screen, run a shell action or go back the one way the keys do.
//
//   const shell = useGaShell();
//   shell.open('vouchers/new/journal')    a path under /general-accounting, or an ERP path ('/orders'): access is checked first
//   shell.run('switchBook')               a shell handler by name (keys.js GA_SHELL_RUNS)
//   shell.back()                          what Esc does: back to the screen before, else up a level (nav.js gaParentPath)
//   shell.openItem(item)                  a menu item or palette entry: its `to`, `run` or `menu`
//
// With no shell above (a screen drawn on its own, a test) every call does nothing. No JSX: this is a .js file.
import { createContext, useContext } from 'react';

const NOTHING = Object.freeze({
  open: () => {}, run: () => {}, back: () => {}, openItem: () => {}, menu: () => {}, provided: false,
});

export const GaShellContext = createContext(null);

export function useGaShell() {
  return useContext(GaShellContext) || NOTHING;
}
