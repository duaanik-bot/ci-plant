// Tiny API client — bearer token + central error/401 handling.

// Structured refusals (a `code` in the body) skip the central toast because the
// caller draws its own dialog for them. That used to be assumed of EVERY code,
// which meant a server refusal nobody had wired up produced nothing at all —
// no toast, no dialog, a button that simply did not work. PLATES_NOT_READY
// shipped exactly that way and stopped three jobs at Offset 3 in silence.
//
// So suppression is opt-in now, and this map is the opt-in: every entry names
// the caller that says the refusal itself. A code that is NOT here falls through
// to the central toast — the wrong-looking message beats no message at all, and
// a new structured error is visible from the first minute it exists.
//
// The claim used to be a trailing comment, which cannot be wrong out loud: the
// two board codes below were filed under BoardCommitments.jsx, a component that
// calls neither route. It is data now, and handled-codes.test.js proves every
// line of it. `at` is the screen that speaks; `says` is a literal that screen
// must really contain, in code and not in prose:
//
//   • the code itself — the caller branches on it and draws its own dialog.
//   • an endpoint — the caller has no branch but wraps that call in a catch
//     that toasts e.message. A generic catch is a real handler; the code simply
//     never appears by name. The test then also demands that endpoint appear in
//     the server file that throws, so the screen is provably on that route.
import { storage } from './lib/safeStorage.js';
import { responseCache } from './lib/responseCache.js';
import { cachedGet } from './lib/cachedGet.js';
import { tracked } from './lib/inFlight.js';
import { writeKey, joinIdentical } from './lib/writeOnce.js';
import { watchRequest } from './lib/requestWatch.js';

export const HANDLED_BY = {
  SHADE_CARD_NOT_ELIGIBLE: {
    at: ['pages/Section.jsx', 'pages/Floor.jsx', 'pages/Production.jsx'], says: 'SHADE_CARD_NOT_ELIGIBLE' },
  // StartAlarms.jsx draws the dialog, but the three pages are what branch on the
  // code — and the branch is the handler, so they are what is named here.
  PLATES_NOT_READY: {
    at: ['pages/Section.jsx', 'pages/Floor.jsx', 'pages/Production.jsx'], says: 'PLATES_NOT_READY' },
  PRODUCT_STRENGTH_COLLISION: { at: ['pages/PrintPlanning.jsx', 'pages/Invoices.jsx'], says: 'PRODUCT_STRENGTH_COLLISION' },
  GANG_CONFLICT: { at: ['pages/Planning.jsx'], says: 'GANG_CONFLICT' },
  merge_conflicts: { at: ['pages/Planning.jsx'], says: 'merge_conflicts' },
  gang_pr_exists: { at: ['pages/Planning.jsx'], says: 'gang_pr_exists' },
  // PLAN_ALREADY_EXECUTED is NOT here, and that is the point of the map. It
  // read as handled because Planning.jsx names it in a comment — but savePlan()
  // has no catch, every caller fires it from an onClick without one, and the app
  // installs no unhandledrejection handler. Suppressing it made Lock Plan on an
  // in_production line do nothing at all, while the server's refusal was already
  // naming the way out ("Reverse the job card back to Planning first").
  //
  // The discard pair below IS handled, just not by name: one catch around
  // /plan/discard toasts e.message whatever the code, which is why they anchor
  // on the endpoint instead.
  PLAN_NOT_DRAFT: { at: ['pages/Planning.jsx'], says: '/plan/discard' },
  PLAN_NEVER_SAVED: { at: ['pages/Planning.jsx'], says: '/plan/discard' },
  PLAN_DISCARD_GANGED: { at: ['pages/Planning.jsx'], says: '/plan/discard' },
  RUN_NOT_DRAFT: { at: ['pages/Planning.jsx'], says: '/plan/discard' },
  RUN_NEVER_SAVED: { at: ['pages/Planning.jsx'], says: '/plan/discard' },
  // BOARD_NOT_FREE is gone from this list ON PURPOSE, and no longer thrown at
  // all: the plan lock now caps a Board Mix's holds instead of refusing them.
  // While it sat here, nothing anywhere drew a dialog for it — so a mix that
  // outgrew free stock made Lock Plan do nothing, in total silence, which read
  // on the floor as "the wastage will not go above 200".
  //
  // These two are the planning engine's own commitBoard/uncommitBoard, each
  // ending `catch (e) { toast.error(e.message) }` — NOT BoardCommitments.jsx,
  // which only ever calls /board/move.
  COMMIT_EXCEEDS_FREE: { at: ['pages/Planning.jsx'], says: '/board/commit' },
  NOTHING_COMMITTED: { at: ['pages/Planning.jsx'], says: '/board/uncommit' },
  scanned: { at: ['components/ImportPOWizard.jsx'], says: 'scanned' },
  // The over-issue alarm. Every call that can raise it goes through
  // useOverIssueGuard, which is where the code is branched on and the dialog
  // drawn — so the guard is what is named. over-issue-wiring.test.js holds each
  // call site to going through it.
  OVER_ISSUE: { at: ['components/OverIssueAlarm.jsx'], says: 'OVER_ISSUE' },
  // Kit Studio's refusals (a kit changed under you, a master kit that cannot be
  // deleted …). The studio page in the frame toasts the message itself; the host
  // page is what receives it and passes it on.
  KIT_STUDIO_REFUSED: { at: ['components/fluence/KitStudioFrame.jsx'], says: 'KIT_STUDIO_REFUSED' },
  // The AVS printing lock: Planning made AVS mandatory for the job and QA has
  // not released it yet. The three pages that complete printing branch on it and
  // draw AvsPrompt's dialog (why, report by report, and the photo upload).
  AVS_NOT_RELEASED: {
    at: ['pages/Section.jsx', 'pages/Floor.jsx', 'pages/Production.jsx'], says: 'AVS_NOT_RELEASED' },
  // Switching AVS off once printing has started: AvsSwitch asks for the reason
  // and sends the switch again with it.
  AVS_REASON_REQUIRED: { at: ['components/avs/AvsSwitch.jsx'], says: 'AVS_REASON_REQUIRED' },
  // HR: a loan / advance / input change that moves payroll already worked out. withImpact catches it, the HR page's
  // pop-up shows what moves and takes a remark, and the change is sent again with it.
  IMPACT_NEEDS_APPROVAL: { at: ['lib/impact.js'], says: 'IMPACT_NEEDS_APPROVAL' },
  FINALISED_NEEDS_CONFIRM: { at: ['pages/hr/LoanDeductionModal.jsx'], says: 'FINALISED_NEEDS_CONFIRM' },
  // General Accounting's GST portal link (design 2026-11-21, plan Task 3). Only the link's routes throw these, and only these two
  // screens call those routes (ga-gst-link-ui.test.js holds both). Every link call there goes through useLinkCall
  // (compliance/parts.jsx), which keeps the refusal and says it beside the action — and the screens branch on these by name: the books
  // changed since the send (File what was sent), GSTR-3B's set-off still pending (the amount, Check again), a yes General Accounting
  // could not keep (Record the filing, with the same key), a request still on its way (the same press again), and the GST system's own
  // refusal in its words (an OTP to type again or to ask for afresh). The link's other codes still toast here as well.
  GA_GST_CHANGED: { at: ['components/general-accounting/compliance/GstLinkBar.jsx'], says: 'GA_GST_CHANGED' },
  GA_GST_SETOFF_PENDING: { at: ['components/general-accounting/compliance/GstLinkBar.jsx'], says: 'GA_GST_SETOFF_PENDING' },
  GA_NOT_KEPT: { at: ['components/general-accounting/compliance/GstLinkBar.jsx'], says: 'GA_NOT_KEPT' },
  GA_LINK_BUSY: {
    at: ['components/general-accounting/compliance/GstLinkPanel.jsx', 'components/general-accounting/compliance/GstLinkBar.jsx'], says: 'GA_LINK_BUSY' },
  GA_GSP_REFUSED: {
    at: ['components/general-accounting/compliance/GstLinkPanel.jsx', 'components/general-accounting/compliance/GstLinkBar.jsx'], says: 'GA_GSP_REFUSED' },
  // General Accounting's HSN/SAC list (design 2026-11-21 §D, plan Task 3). Only ga-hsn-directory.js throws these (ga-hsn-ui.test.js holds
  // it), and the HSN/SAC panel's head branches on each and says it beside its buttons: GSTN's file not downloaded, with Upload the file and
  // the link to fetch GSTN's file by hand beside it; a file that is not GSTN's list, with what was wrong with it.
  GA_HSN_DOWNLOAD_FAILED: { at: ['components/general-accounting/compliance/HsnDirectoryHead.jsx'], says: 'GA_HSN_DOWNLOAD_FAILED' },
  GA_HSN_BAD_FILE: { at: ['components/general-accounting/compliance/HsnDirectoryHead.jsx'], says: 'GA_HSN_BAD_FILE' },
  // A PO number the party has sent before (own invoicing, plan 2026-11-23 Task 20): the form asks "The same PO again?" and saves on a yes.
  GA_ORDER_DUPLICATE: { at: ['components/general-accounting/trade/SalesOrderForm.jsx'], says: 'GA_ORDER_DUPLICATE' },
  // An active IRN or e-way bill (plan 2026-11-23 Task 22): Cancel and re-enter says each one's window and offers Go ahead anyway; the
  // dispatch update says why an address can't change. What the IRP needs that the books lack: the GST documents ask for it.
  GA_DOC_ACTIVE: {
    at: ['components/general-accounting/trade/ReenterDialog.jsx', 'components/general-accounting/trade/DispatchUpdateDialog.jsx'], says: 'GA_DOC_ACTIVE' },
  GA_GST_DOC_MISSING: { at: ['components/general-accounting/trade/GstDocsPanel.jsx'], says: 'GA_GST_DOC_MISSING' },
  // Own entries beside the ERP integration's (final review I4): an admin confirms in the dialog; anyone else is told why, by the same screen.
  GA_DOUBLE_BOOKING: {
    at: ['components/general-accounting/arap/EntryForm.jsx', 'components/general-accounting/integrations/RulesTab.jsx'], says: 'GA_DOUBLE_BOOKING' },
};

export const HANDLED_CODES = new Set(Object.keys(HANDLED_BY));

let onError = () => {};
let onUnauthorized = () => {};
export function setErrorHandler(fn) { onError = fn; }
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export const auth = {
  get token() { return storage.getItem('ci_token'); },
  get user() { try { return JSON.parse(storage.getItem('ci_user')); } catch { return null; } },
  set(session) {
    storage.setItem('ci_token', session.token);
    storage.setItem('ci_user', JSON.stringify(session.user));
  },
  clear() {
    storage.removeItem('ci_token');
    storage.removeItem('ci_user');
    responseCache.clear();
  },
};

// Every write is counted while it is on the wire (lib/inFlight.js): the build
// watch will not reload a screen by itself while a save may be half-way. A GET
// is not counted — the screens' own 30 s data polls would otherwise hold a wall
// screen on an old build. Only a write that SUCCEEDS can mark a form as saved —
// a GET never does, and neither does a refusal.
//
// A POST that mints a document number, identical to one still on the wire, is
// joined to it, not sent again (lib/writeOnce.js): a double-clicked Save must
// not book a second GRN or PO. Every other write goes out as it always has.
//
// Every request and upload is also counted while it is on its way
// (lib/requestWatch.js), with the URL it asks for: General Accounting's switch
// waits for its own requests only, not for the rest of the app's.
const writesOnTheWire = new Map();
function request(method, url, body) {
  return watchRequest(() => joinIdentical(writesOnTheWire, writeKey(method, url, body, auth.token),
    () => tracked(method !== 'GET', () => send(method, url, body))), url);
}

async function send(method, url, body) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const token = auth.token;
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const doFetch = () => fetch(`/api${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let res;
  let data;
  if (method === 'GET') {
    // A repeat GET is answered from memory when the change feed PROVES nothing it
    // was built from has changed (lib/responseCache.js); otherwise it goes out.
    const out = await cachedGet({ url, token, cache: responseCache, doFetch });
    if (out.hit) return out.data;
    ({ res, data } = out);
  } else {
    try {
      res = await doFetch();
      data = await res.json().catch(() => ({}));
    } finally {
      // Any write of ours — succeeded, refused or failed half-way — may have changed
      // what every cached GET said, so none of them is trusted past this moment.
      responseCache.noteMutation();
    }
  }
  if (res.status === 401 && !url.startsWith('/auth/')) {
    auth.clear();
    responseCache.clear();
    onUnauthorized();
    throw new Error(data.error || 'Signed out');
  }
  if (!res.ok) {
    const msg = data.error || `Request failed (${res.status})`;
    // Only a code with a caller-side dialog stays quiet — see HANDLED_CODES.
    if (!HANDLED_CODES.has(data.code)) onError(msg);
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// The signed-in user as the server has it now. Masters → Users changes a login's
// ticks (modules, stations, Fluence tabs) while it is signed in, so the copy saved
// at sign-in is only a first guess. Asked once per page load and sign-in: the app
// shell asks on load, and a screen whose requests depend on the ticks waits for
// the same answer instead of asking with the saved copy and being refused.
let freshUser = null;
export function currentUser() {
  const token = auth.token;
  if (!freshUser || freshUser.token !== token) {
    const p = request('GET', '/auth/me').then(u => {
      if (auth.token === token) auth.set({ token, user: u });
      return u;
    });
    freshUser = { token, p };
    p.catch(() => { if (freshUser?.p === p) freshUser = null; });
  }
  return freshUser.p;
}

export const api = {
  get: url => request('GET', url),
  post: (url, body) => request('POST', url, body),
  put: (url, body) => request('PUT', url, body),
  patch: (url, body) => request('PATCH', url, body),
  del: (url, body) => request('DELETE', url, body),
  // Multipart upload — same auth/error handling as request(), no JSON header.
  // `extra` = additional form fields riding along with the file (doc_type…).
  upload(url, file, extra = {}) {
    return watchRequest(() => tracked(true, async () => {
      const fd = new FormData();
      fd.append('file', file);
      for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') fd.append(k, v);
      let res;
      let data;
      try {
        res = await fetch(`/api${url}`, {
          method: 'POST',
          headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
          body: fd,
        });
        data = await res.json().catch(() => ({}));
      } finally {
        responseCache.noteMutation();
      }
      if (res.status === 401) {
        auth.clear();
        responseCache.clear();
        onUnauthorized();
        throw new Error(data.error || 'Signed out');
      }
      if (!res.ok) {
        const msg = data.error || `Upload failed (${res.status})`;
        if (!HANDLED_CODES.has(data.code)) onError(msg);
        const err = new Error(msg);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }), url);
  },
};

export const fmt = {
  num: n => (n ?? 0).toLocaleString('en-IN'),
  kg: n => (n == null ? '—' : (+n).toLocaleString('en-IN', { maximumFractionDigits: 2 }) + ' kg'),
  inr: n => '₹' + Math.round(n ?? 0).toLocaleString('en-IN'),
  // Lakh/crore short form for KPI tiles — a plant total runs to eight digits and
  // '₹2,44,71,905' will not fit a compact card. Always pair it with the exact
  // fmt.inr() figure on the card's title/sub so nothing is actually hidden.
  inrShort: n => {
    const v = Math.round(+n || 0);
    const a = Math.abs(v);
    const trim = x => x.toFixed(2).replace(/\.?0+$/, '');
    if (a >= 1e7) return `₹${trim(v / 1e7)} Cr`;
    // Rounding can push a lakh figure to "100 L"; that reads as a crore, so the
    // promotion is decided on the ROUNDED value, not the raw one.
    if (a >= 1e5) {
      const lakh = v / 1e5;
      return Math.abs(+lakh.toFixed(2)) >= 100 ? `₹${trim(v / 1e7)} Cr` : `₹${trim(lakh)} L`;
    }
    return '₹' + v.toLocaleString('en-IN');
  },
  // "1 line" / "2 lines". KPI sub-lines are read at a glance, and "1 lines"
  // is exactly the kind of wrongness that makes the number beside it look
  // computed by something careless. Irregular plurals pass `plural` in.
  count: (n, noun, plural) => `${fmt.num(n)} ${(+n === 1) ? noun : (plural || noun + 's')}`,
  date: s => (s ? new Date(s).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'),
  dt: s => (s ? new Date(typeof s === 'string' ? s.replace(' ', 'T') : s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'),
  title: s => (s || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
  stage: s => (s === 'qc' ? 'QC' : s === 'ctp' ? 'CTP' : (s || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())),
};
