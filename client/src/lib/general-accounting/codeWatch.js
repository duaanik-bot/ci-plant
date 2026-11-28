// Counts the page code (lazy chunks) that General Accounting has on its way, so a switch can tell
// "the next page's code is still loading" from "it is ready". Pure: no React, no DOM.
let loading = 0;
const listeners = new Set();

function emit() {
  for (const fn of [...listeners]) {
    try { fn(loading); } catch { /* a listener that throws never breaks a code load */ }
  }
}

export function gaTrackLoad(loader) {
  return () => {
    loading += 1;
    emit();
    let p;
    try { p = Promise.resolve(loader()); } catch (e) { p = Promise.reject(e); }
    return p.finally(() => {
      loading -= 1;
      emit();
    });
  };
}

export function gaCodeLoading() {
  return loading;
}

export function onGaCodeChange(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
