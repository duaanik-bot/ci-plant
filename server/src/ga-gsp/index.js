// General Accounting — the GST link's providers (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md): which provider
// answers a book's mode, and whether the one the server names is ready.
//
//   test     the local stand-in (./standin.js), always: no network, nothing real, on any book
//   sandbox  the provider GA_GSP_PROVIDER names, against its sandbox
//   live     the same provider, against the real GST portal, IRP and e-way bill system
//   off      no provider at all
//
// A provider is ready when its module is written (Quicko's is not yet: ./quicko.js) and every variable it needs is set on the server,
// the key that seals logins at rest among them (GA_GSP_TOKEN_KEY, 64 hexadecimal characters: a key of any other shape is no key).
// Only the variables' names are ever reported, never their values. The stand-in is never a sandbox or live provider: GA_GSP_PROVIDER
// cannot name it.
import { GA_GSP_CALLS, GA_GSP_METHODS, GspError, gaGspSystemsOf } from './interface.js';
import { standin } from './standin.js';
import { GA_QUICKO_ENV, GA_QUICKO_NOT_READY, GA_QUICKO_READY, quicko } from './quicko.js';

export { GA_GSP_CALLS, GA_GSP_METHODS, GspError, gaGspSystemsOf };

// Every variable the link reads, in the order the connectors page lists them.
export const GA_GSP_ENV = Object.freeze(['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY']);
const KEY_SHAPE = /^[0-9a-f]{64}$/i;

// Whether a variable is set: there and not blank, and for the sealing key, 64 hexadecimal characters.
export function gaGspEnvPresent(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string' || value.trim() === '') return false;
  return name === 'GA_GSP_TOKEN_KEY' ? KEY_SHAPE.test(value) : true;
}

// The providers GA_GSP_PROVIDER may name. Quicko is the one the business chose; gaGspRegister adds another (a test's fake GSP, or a
// provider whose module is written after Quicko's).
const providers = new Map([
  ['quicko', Object.freeze({ name: 'quicko', label: 'Quicko', module: quicko, env: GA_QUICKO_ENV, ready: GA_QUICKO_READY, not_ready: GA_QUICKO_NOT_READY })],
]);

// Add a provider under `name`: it must answer every call of the interface. Never the stand-in's name: test mode is the stand-in's, and
// sandbox and live never are. Used by the tests (a fake GSP for the sandbox and live paths); nothing a request carries reaches it.
export function gaGspRegister(name, module, { label = name, env = [], ready = true } = {}) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{1,30}$/.test(name)) throw new Error(`gaGspRegister: a provider's name is lower-case letters and digits, not ${JSON.stringify(name)}`);
  if (name === 'standin' || module === standin) throw new Error('gaGspRegister: the stand-in answers test mode only, never sandbox or live');
  // The request log records a call's provider by the module's own name, so a module is registered under its name.
  if (module?.name !== name) throw new Error(`gaGspRegister: a provider module carries the name it is registered under (${name})`);
  const missing = GA_GSP_METHODS.filter(m => typeof module?.[m] !== 'function');
  if (missing.length) throw new Error(`gaGspRegister: a provider answers every call of the interface; ${name} lacks ${missing.join(', ')}`);
  providers.set(name, Object.freeze({ name, label, module, env: Object.freeze([...env]), ready: ready === true, not_ready: `${label}'s module is not ready.` }));
}
export function gaGspForget(name) {
  if (name !== 'quicko') providers.delete(name);
}

// What the server's environment makes of the link: { provider, label, ready, module_ready, missing: [names], reason } — `missing` the
// variables to set (names only), `reason` a sentence for the screen when it is not ready, null when it is.
export function gaGspReady(env = process.env) {
  const named = gaGspEnvPresent(env, 'GA_GSP_PROVIDER') ? env.GA_GSP_PROVIDER.trim().toLowerCase() : null;
  const p = named && providers.has(named) ? providers.get(named) : null;
  const needed = [...new Set(['GA_GSP_PROVIDER', ...(p ? p.env : []), 'GA_GSP_TOKEN_KEY'])];
  const missing = needed.filter(name => !gaGspEnvPresent(env, name));
  let reason = null;
  if (!named) reason = 'GA_GSP_PROVIDER is not set: it names the GSP (quicko).';
  else if (!p) reason = `GA_GSP_PROVIDER names "${named}", which is not a provider General Accounting has (quicko).`;
  else if (!p.ready) reason = p.not_ready;
  else if (missing.length) reason = `Set ${missing.join(', ')} on the server.`;
  return { provider: p ? p.name : named, label: p ? p.label : null, ready: Boolean(p && p.ready && missing.length === 0), module_ready: Boolean(p?.ready), missing, reason };
}

// The provider that answers a book in `mode`. Test is the stand-in; sandbox and live the ready provider GA_GSP_PROVIDER names; anything
// else (off) none. Throws GspError GSP_LINK_OFF or GSP_NOT_READY; the link asks gaGspReady first and refuses in its own words.
export function gaGspProvider(mode, env = process.env) {
  if (mode === 'test') return standin;
  if (mode === 'sandbox' || mode === 'live') {
    const ready = gaGspReady(env);
    if (!ready.ready) throw new GspError('GSP_NOT_READY', ready.reason);
    return providers.get(ready.provider).module;
  }
  throw new GspError('GSP_LINK_OFF', 'The GST link is off.');
}
