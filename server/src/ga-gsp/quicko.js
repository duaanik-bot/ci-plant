// General Accounting — the GST link's Quicko provider (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md). Quicko is
// the GSP chosen on 2026-11-21. It shares its API reference only after onboarding (an ISO 27001 audit of the ASP within 90 days of going
// live, an onboarding fee, per-call charges and a yearly fee), so this module is the interface and nothing more: every call throws
// GSP_NOT_READY, and GA_QUICKO_READY keeps ./index.js gaGspReady saying "not ready" whatever the server's environment holds.
//
// When Quicko's documents and sandbox keys arrive, the calls are written here (each takes ctx and input as ./interface.js says), and
// GA_QUICKO_READY becomes true. Nothing else in General Accounting changes: the link, its tables and its screens are the provider's.
//
// The environment variables it will read (names only; their values live on the server and are never reported): the GSP's base URL,
// its API key and its API secret. The key that seals logins at rest, GA_GSP_TOKEN_KEY, is every real provider's (./index.js).
import { GA_GSP_METHODS, GspError } from './interface.js';

export const GA_QUICKO_ENV = Object.freeze(['GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET']);
export const GA_QUICKO_READY = false;
export const GA_QUICKO_NOT_READY = "Quicko's API reference arrives with onboarding: the Quicko module is written once its documents and sandbox keys come.";

const notReady = method => async () => {
  throw new GspError('GSP_NOT_READY', `${GA_QUICKO_NOT_READY} (${method})`);
};

export const quicko = Object.freeze({
  name: 'quicko', label: 'Quicko',
  ...Object.fromEntries(GA_GSP_METHODS.map(method => [method, notReady(method)])),
});
