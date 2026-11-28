// General Accounting — the GST portal link's words and rules for the screens (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 3): what the link panel on Compliance › Connectors (GstLinkPanel.jsx) and the GST returns' link bar (GstLinkBar.jsx) call a
// mode, a login's state and a request's status, and in what tone; the idempotency key every send carries; when a result wears the TEST
// badge; the month a return is sent and filed for; and how a refusal of the link becomes the sentence a dialog shows.
//
//   The key      gaLinkKey(prefix): a fresh idempotency key, from the clock and Math.random, in the shape the server takes
//                (ga-gst-link.js gaIdempotencyKey). A screen makes one per action when the dialog or bar that offers it opens, sends it
//                with every retry of that action, and makes a new one once the action has its answer (components/.../parts.jsx
//                useLinkKey, useLinkCall). The same key twice is answered with what the first did, so a double click or a lost answer
//                never sends twice.
//   TEST         a result is badged TEST when the server says test: true (every result of test and sandbox mode). A filing reads as
//                filed only when it is live with its ARN (gaFilingShown): in test and sandbox it says "Test filing — nothing filed".
//   A refusal    gaLinkProblem(error): the server's own sentence (or, with no answer at all, that it is not known whether the request
//                went), its code, whether it came from a test system, and whether its key is used up — the GST system's refusal and its
//                silence are final for that key, so the next try is a new request; anything else (still on its way, not kept, the books
//                changed, a field to fix, no answer from the server) is retried with the same key.
//
// Pure ESM, no imports, no React, no DOM: the server tests import it as written (server/src/ga-gst-link-ui.test.js). Own-property checks
// are Object.prototype.hasOwnProperty.call, never Object.hasOwn (the ERP's browser baseline); the last of a list is list[list.length - 1].

const own = (map, key) => key != null && Object.prototype.hasOwnProperty.call(map, key);

// ── Words and tones ─────────────────────────────────────────────────────────────────────────────────────────────────

// The modes, as the server labels them (ga-gst-link.js GA_LINK_MODE_INFO): for an answer that carries no label of its own.
export const GA_LINK_MODE_WORDS = Object.freeze({
  off: 'Off', test: 'Test — local stand-in', sandbox: "Sandbox — the GSP's test system", live: 'Live',
});
// A tone is a name the screens turn into colours (parts.jsx LinkChip): good, warn, bad, info, muted, test, live.
export const GA_LINK_MODE_TONES = Object.freeze({ off: 'muted', test: 'test', sandbox: 'test', live: 'live' });

// A login's state (ga_gst_logins.status, and 'expired' for a connected one whose session has run out).
export const GA_LOGIN_STATES = Object.freeze({ connected: 'Connected', expired: 'Expired — connect again', disconnected: 'Disconnected' });
export const GA_LOGIN_TONES = Object.freeze({ connected: 'good', expired: 'warn', disconnected: 'muted' });

// A request's status in the log (ga_gst_requests.status).
export const GA_REQUEST_STATUSES = Object.freeze({ sent: 'On its way', accepted: 'Answered', rejected: 'Refused', failed: 'No answer' });
export const GA_REQUEST_TONES = Object.freeze({ sent: 'info', accepted: 'good', rejected: 'bad', failed: 'bad' });

// What the GST portal's IMS holds of a document (the stand-in's 'no_action' until an action is saved there).
export const GA_IMS_PORTAL_ACTIONS = Object.freeze({ no_action: 'No action', accept: 'Accepted', reject: 'Rejected', pending: 'Pending' });

// A word for a value of one of the maps above: the value itself when the screen has no word for it (shown as it came), — for none.
export const gaLinkLabel = (map, key) => (own(map, key) ? map[key] : key == null || key === '' ? '—' : String(key));
export const gaLinkTone = (map, key) => (own(map, key) ? map[key] : 'muted');

// ── TEST ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The server's words for a filing in test or sandbox mode (ga-gst-returns.js GA_TEST_FILING).
export const GA_TEST_FILING = 'Test filing — nothing filed';

// Whether a result wears the TEST badge: when the server says test: true, and only then.
export const gaShowsTest = thing => thing?.test === true;

// How a filing reads — a file answer ({ test, filed, arn, message }) or a link view's `filing` ({ test, arn, message }, no `filed`):
// { real, test, text, arn }. Real (the green "filed") only when live — test exactly false, not said to be unfiled — and with its ARN;
// anything else is the TEST words, never a filing.
export function gaFilingShown(result) {
  if (!result || typeof result !== 'object') return null;
  const arn = typeof result.arn === 'string' && result.arn !== '' ? result.arn : null;
  const real = result.test === false && result.filed !== false && arn != null;
  if (real) return { real: true, test: false, text: typeof result.message === 'string' && result.message ? result.message : `Filed — ARN ${arn}.`, arn };
  return { real: false, test: result.test === true, text: GA_TEST_FILING, arn };
}

// ── The key every send carries ──────────────────────────────────────────────────────────────────────────────────────

export const GA_LINK_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$/;
const KEY_HEAD = 40;
// A fresh idempotency key: `<prefix>.<the clock>.<ten random letters>`, the prefix cleaned to the server's letters and cut to 40, so the
// key is 8 to 100 characters starting with a letter or a digit (GA_LINK_KEY, ga-gst-link.js gaIdempotencyKey). `now` and `random` are
// Date.now and Math.random; a test may hand in its own.
export function gaLinkKey(prefix = 'ga', { now = Date.now, random = Math.random } = {}) {
  const head = String(prefix ?? '').replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, KEY_HEAD) || 'ga';
  const time = Math.max(0, Math.floor(Number(now()) || 0)).toString(36);
  let tail = '';
  for (let i = 0; i < 2; i += 1) {
    const r = Number(random());
    const n = Number.isFinite(r) ? Math.floor(Math.min(Math.max(r, 0), 0.9999999999) * 60466176) : 0;   // 36^5: five letters each
    tail += n.toString(36).padStart(5, '0');
  }
  return `${head}.${time}.${tail}`;
}

// ── Periods ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The month a return is sent and filed for through the link (YYYY-MM), or null for anything else — a quarter or a year: the link works
// a month at a time in this build (monthly filing; QRMP waits for the owner's answer).
export const gaLinkMonth = key => (typeof key === 'string' && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(key) ? key : null);

// The first and last day of such a month, { from, to } (IMS is pulled for the days shown), or null.
export function gaLinkDays(key) {
  const month = gaLinkMonth(key);
  if (!month) return null;
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

// ── A refusal, as a dialog says it ──────────────────────────────────────────────────────────────────────────────────

export const GA_LINK_NO_ANSWER = 'No answer came back from the server, so it is not known whether this went. Try again: the same request is answered '
  + 'with what the first one did, and is never sent twice.';
// The refusals that use a key up: the GST system said no, or said nothing — the same key would be answered the same again.
const KEY_SPENT = Object.freeze(['GA_GSP_REFUSED', 'GA_GSP_FAILED']);

// What went wrong with a link call (an error api.js threw: { message, status, data }), for the screen to show beside the action:
// { code, status, text, test, keySpent, gspCode, field, requestId, data }. `text` is the server's own sentence; `test` whether the refusal
// came from a test system; `data` the whole body, for the screens that answer a code themselves (what changed, the amount payable…).
export function gaLinkProblem(error) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  const data = error?.data && typeof error.data === 'object' ? error.data : {};
  if (status == null) {
    return { code: null, status: null, text: GA_LINK_NO_ANSWER, test: false, keySpent: false, gspCode: null, field: null, requestId: null, data: {} };
  }
  const code = typeof data.code === 'string' ? data.code : null;
  const said = typeof error?.message === 'string' ? error.message.trim() : '';
  return {
    code, status, text: said || 'The server refused that, and gave no reason.', test: data.test === true, keySpent: KEY_SPENT.includes(code),
    gspCode: typeof data.gsp_code === 'string' ? data.gsp_code : null, field: typeof data.field === 'string' ? data.field : null,
    requestId: Number.isSafeInteger(data.request_id) ? data.request_id : null, data,
  };
}

// After the GST system refused an OTP (its gsp_code): type it again ('otp') — a wrong one; or ask for a new one ('ask') — one past its
// minutes, or one never asked for.
export const gaOtpStepAfter = gspCode => (gspCode === 'GSP_OTP_EXPIRED' || gspCode === 'GSP_NO_OTP' ? 'ask' : 'otp');

// ── Sentences ───────────────────────────────────────────────────────────────────────────────────────────────────────

const n = value => (Number.isSafeInteger(value) ? value : 0);
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const tablesOf = changes => (Array.isArray(changes?.tables) ? changes.tables.filter(t => typeof t === 'string') : []);

// What changed in the books since a send (a link view's `changes`, GA_GST_CHANGED's): GSTR-1 by documents and the tables reported
// whole, GSTR-3B by its tables — in the server's own words (ga-gst-returns.js gaChanged).
export function gaChangesText(changes, form) {
  if (!changes || typeof changes !== 'object') return '';
  const tables = tablesOf(changes);
  if (form === 'GSTR3B') return tables.length ? `in ${tables.join(', ')}` : '';
  return `${n(changes.added)} added, ${n(changes.changed)} changed, ${n(changes.deleted)} gone${tables.length ? `; ${tables.join(', ')} moved` : ''}`;
}

// What a send carried (its `counts`): the whole return the first time, then GSTR-1's changes, GSTR-3B whole again; a send forced again
// (Send again, the whole return: `forced`) the whole return again, with what it deleted.
export function gaSentCountsText(counts, form) {
  if (!counts || typeof counts !== 'object') return '';
  const tables = tablesOf(counts);
  if (form === 'GSTR3B') {
    if (counts.first) return 'the whole return';
    return `the whole return again${tables.length ? ` (changed in ${tables.join(', ')})` : counts.forced ? ', unchanged' : ''}`;
  }
  const whole = `${plural(n(counts.documents), 'document', 'documents')}${tables.length ? ` and ${tables.join(', ')}` : ''}`;
  if (counts.first) return `the whole return (${whole})`;
  if (counts.forced) return `the whole return again (${whole}${n(counts.deleted) ? `; ${n(counts.deleted)} deleted` : ''})`;
  return `${n(counts.added)} added, ${n(counts.changed)} changed, ${n(counts.deleted)} deleted${tables.length ? `; ${tables.join(', ')} sent again` : ''}`;
}

// Whether what an admin typed is the book's phrase for going live (the link view's live_confirm), trimmed as the server reads it.
export const gaLiveConfirmed = (typed, phrase) => typeof typed === 'string' && typeof phrase === 'string' && phrase.trim() !== '' && typed.trim() === phrase.trim();

// The line at the top of Compliance › Connectors: the link's mode and what it does (the link view's own words), then the other
// connectors, which this version does not build. A login limited to some departments never sees the link.
const OTHERS = "The other connectors are not built in this version: each needs a provider, credentials kept in the server's environment (never in "
  + 'the database or the code), and a sandbox before live use.';
export function gaConnectorsNote(view, { scoped = false } = {}) {
  if (scoped) return `The GST link is the whole book's, so a login limited to some departments does not see it. ${OTHERS}`;
  if (!view || !own(GA_LINK_MODE_WORDS, view.mode)) return OTHERS;
  const label = typeof view.mode_label === 'string' && view.mode_label ? view.mode_label : GA_LINK_MODE_WORDS[view.mode];
  const does = typeof view.mode_does === 'string' && view.mode_does ? ` ${view.mode_does}` : '';
  return `GST link: ${label}.${does} ${OTHERS}`;
}

// ── What a dialog checks before it sends (the server checks again) ──────────────────────────────────────────────────

export const gaIsSixDigits = text => /^[0-9]{6}$/.test(String(text ?? '').trim());
export const gaLooksPan = text => /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(text ?? '').trim().toUpperCase());
export const gaLooksUsername = text => /^\S{3,100}$/.test(String(text ?? '').trim());
