// Counts the server requests that are on their way, so a screen can wait for the ones its switch started
// (General Accounting holds the old page on show until the next one has its figures).
// Pure: no React, no DOM, no fetch of its own — api.js wraps each request in watchRequest(), and says which URL it asks for, so a
// screen may count only the requests that are its own (General Accounting's: lib/general-accounting/screens.js gaOwnRequest).
let seq = 0;
const pending = new Map();   // the number of each request on its way → its URL
const listeners = new Set();

function emit(kind, id, url) {
  for (const fn of [...listeners]) {
    try { fn({ kind, seq: id, url }); } catch { /* a listener that throws never breaks a request */ }
  }
}

export async function watchRequest(run, url = '') {
  const id = ++seq;
  const asked = String(url ?? '');
  pending.set(id, asked);
  emit('start', id, asked);
  try {
    return await run();
  } finally {
    pending.delete(id);
    emit('settle', id, asked);
  }
}

// The last sequence number given out. A request started after this mark has a larger number.
export function requestMark() {
  return seq;
}

// How many requests started after `mark` are still on their way; with `match`, only those whose URL it answers true for.
export function requestsPendingAfter(mark, match) {
  let n = 0;
  for (const [id, url] of pending) if (id > mark && (typeof match !== 'function' || match(url))) n += 1;
  return n;
}

// Every start and settle, as { kind: 'start' | 'settle', seq, url }. Returns the unsubscribe function.
export function onRequestActivity(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
