// HR & Payroll — the client's side of /api/hr: the API wrappers, the money and month
// formatters, the access levels and the tab list. Spec: docs/superpowers/specs/
// 2026-10-16-hr-payroll-design.md §5–§6; the routes are server/src/routes/hr*.js.
//
// This whole section is private. Every /api/hr route answers 403 to a login that is not
// on the HR access list (server/src/hr/access.js), and there is deliberately no module key
// for it in modules.js: a module tick cannot hide anything from an admin, so a key would
// only suggest a protection that is not there. The gate is the HR level `me()` reports.
//
// Money is NUMERIC(12,2) on the server and arrives as a JSON number with at most two
// decimals. This file only ever FORMATS it. It never adds, rounds or compares amounts —
// the engine on the server does that arithmetic, exactly — and it logs nothing: an
// amount must never reach a console.
import { withImpact } from './impact.js';
import { api, auth } from '../api.js';

// ── Access levels ───────────────────────────────────────────────────────────
// Each level includes the ones before it (spec §6) and mirrors HR_LEVELS in
// server/src/hr/access.js. The UI only decides what to OFFER with these; the server
// refuses what a level may not do.
export const HR_LEVELS = Object.freeze(['viewer', 'accounts', 'operator', 'approver', 'admin']);
export const HR_LEVEL_LABELS = Object.freeze({
  viewer: 'Viewer', accounts: 'Accounts', operator: 'Operator', approver: 'Approver', admin: 'Admin',
});

// A restricted login (an accounts login, or a viewer with anyone hidden — server/src/hr/privacy.js) reaches only
// the registers, payslips, reports, ledgers and payments; the screens leave out what it cannot open. Set from
// GET /hr/me by pages/HR.jsx.
let RESTRICTED = false;
export const hrRestricted = () => RESTRICTED;
export function setHrRestricted(v) { RESTRICTED = Boolean(v); }

// Does `level` reach `min`? An unknown level, or an unknown `min`, is a no — a typo
// must close a door, never open it.
export function levelAtLeast(level, min) {
  const have = HR_LEVELS.indexOf(level);
  const need = HR_LEVELS.indexOf(min);
  return have !== -1 && need !== -1 && have >= need;
}

// ── Formatting ──────────────────────────────────────────────────────────────
// Built on first use, not at import: AppLayout imports this file for the nav probe, so
// it is in the entry chunk of every screen — a plant tablet should not pay for a formatter
// that only the HR page ever calls.
let INR2;

// ₹ with Indian grouping and two decimals: 1234567.5 → '₹12,34,567.50'.
// Nothing to show (null, undefined, blank or whitespace-only, not a number) is '—', never
// '₹0.00': a blank pay figure and a zero one mean different things (Number('  ') is 0, so a
// string of spaces has to be caught before it is converted). A negative reads '-₹1,234.50'.
export function inr2(v) {
  if (v == null || (typeof v === 'string' && v.trim() === '')) return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  INR2 ??= new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const body = INR2.format(Math.abs(n));
  return `${n < 0 && body !== '0.00' ? '-' : ''}₹${body}`;
}

const MONTH_NAMES = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']);

// 'YYYY-MM' → 'July 2026'. A full 'YYYY-MM-DD' (a pay setup's effective_from) reads the
// same way. No Date is involved, so no time zone can move the month. Blank is '—';
// anything that is not a month is handed back as it came rather than guessed at.
export function monthLabel(month) {
  if (month == null || month === '') return '—';
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(String(month));
  const i = m ? Number(m[2]) - 1 : -1;
  return i >= 0 && i < 12 ? `${MONTH_NAMES[i]} ${m[1]}` : String(month);
}

// ── Tabs ────────────────────────────────────────────────────────────────────
// The page's tabs in rail order. `group` is the caption over a cluster of pills
// (GroupedTabs); `min` is the lowest HR level that sees the tab — Settings is the
// admin's. A tab's body is pages/hr/<Name>.jsx and takes { level }.
export const HR_TABS = [
  { key: 'overview', label: 'Overview', group: 'Month', min: 'viewer' },
  { key: 'payroll', label: 'Payroll', group: 'Month', min: 'viewer' },
  { key: 'people', label: 'People', group: 'Records', min: 'viewer' },
  { key: 'loans', label: 'Loans & Advances', group: 'Records', min: 'viewer' },
  { key: 'reports', label: 'Reports', group: 'Output', min: 'viewer' },
  { key: 'settings', label: 'Settings', group: 'Admin', min: 'admin' },
];

// ── API ─────────────────────────────────────────────────────────────────────
// One entry per row of the API contract (paths are under /api). A path segment goes
// through encodeURIComponent: an id is a no-op, a pay-channel code or a month is not
// trusted to be URL-safe. Every POST / PUT sends a JSON object (at least {}).
const seg = v => encodeURIComponent(String(v));

// '?a=1&b=2' from the entries that carry a value, '' when none does. An array becomes
// a comma list (the convention of /threads/summary?ids= and the plate asset ids).
function qs(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    const text = Array.isArray(v) ? v.join(',') : v == null ? '' : String(v);
    if (text !== '') q.set(k, text);
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

// GET /hr/me — the one call that says whether this login may open HR at all.
//
// It does NOT go through api.get, and that is the point. A login with no HR access gets
// a 403 here, and for that login the 403 is the ANSWER, not a fault. api.js hands every
// refusal whose code is not in HANDLED_BY to the app's red error toast — and the nav asks
// this once on every page load, for every login, so every admin who is not on the HR list
// would be greeted with an error toast on every screen. This reads the status itself:
// it resolves { level, user:{id,name} }, or throws an Error whose .status is the HTTP
// status (403 = not on the list; a network failure has no status).
async function me() {
  const token = auth.token;
  const res = await fetch('/api/hr/me', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  // A signed-out session is the shell's business: ask the normal way, so it signs out.
  if (res.status === 401) return api.get('/hr/me');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// GET /hr/line-changes — what the notification bell asks: { can_decide, pending, decided }. Quiet, like me(): the bell asks in
// the background on every screen, so nothing here is ever an error toast. null = this login has no HR (stop asking).
async function lineChanges() {
  const none = { can_decide: false, pending: [], decided: [] };
  try {
    const token = auth.token;
    const res = await fetch('/api/hr/line-changes', { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' });
    if (res.status === 401 || res.status === 403) return null;
    return res.ok ? await res.json() : none;
  } catch { return none; }
}

export const hrApi = {
  lineChanges,
  // One person sent back out of a submitted or approved month (2026-12-16) — accounts. The correction is saveRunInput;
  // the answer to it (approve | reject) is an HR admin's.
  sendBackLine: (month, personId, reason) => api.post(`/hr/runs/${seg(month)}/lines/${seg(personId)}/send-back`, { reason }),
  // Several ticked people at once: { changed: [ids], skipped: [{ person_id, reason }] }.
  sendBackLines: (month, personIds, reason) => api.post(`/hr/runs/${seg(month)}/lines/send-back`, { person_ids: personIds, reason }),
  cancelSendBackLine: (month, personId) => api.post(`/hr/runs/${seg(month)}/lines/${seg(personId)}/send-back/cancel`, {}),
  decideLineChange: (id, action, note) => api.post(`/hr/line-changes/${seg(id)}/decide`, { action, ...(note ? { note } : {}) }),
  // GET /hr/me — viewer. See above.
  me,

  // ── People, pay setups, aliases ──
  // GET /hr/people?status= — viewer. Bank numbers arrive as bank_last4 only.
  people: status => api.get(`/hr/people${qs({ status })}`),
  // GET /hr/people/:id — viewer. The full bank number comes only to operator and above.
  person: id => api.get(`/hr/people/${seg(id)}`),
  // POST /hr/people (no id) · PUT /hr/people/:id (person.id) — operator. The id rides in the path.
  savePerson: ({ id, ...fields }) => (id != null
    ? api.put(`/hr/people/${seg(id)}`, fields)
    : api.post('/hr/people', fields)),
  // POST /hr/people/:id/setups — operator. effective_from is 'YYYY-MM-01'; 409 SETUP_EXISTS if that month has one.
  addSetup: (personId, setup) => api.post(`/hr/people/${seg(personId)}/setups`, setup),
  // POST /hr/people/:id/setups/:setupId/switches — operator. { holiday?, overtime?, ot_hours_per_day?, reason? };
  // answers { setup, recalculated: [months], not_recalculated: [{month, status}] }.
  // POST /hr/people/:id/pay-channel — accounts and up. { pay_channel: code | null }: the person's channel, and their
  // unpaid lines in open months.
  // POST /hr/people/:id/parent — accounts and up. { parent_id | null }: make the person a sub-account of another.
  setParent: (personId, parentId) => api.post(`/hr/people/${seg(personId)}/parent`, { parent_id: parentId ?? null }),
  setPayChannel: (personId, code) => api.post(`/hr/people/${seg(personId)}/pay-channel`, { pay_channel: code || null }),
  setPaySwitches: (personId, setupId, change) => api.post(`/hr/people/${seg(personId)}/setups/${seg(setupId)}/switches`, change),
  // POST /hr/people/:id/aliases — operator. `alias` is the spelling to remember.
  addAlias: (personId, alias) => api.post(`/hr/people/${seg(personId)}/aliases`, { alias }),
  // DELETE /hr/aliases/:id — operator.
  removeAlias: aliasId => api.del(`/hr/aliases/${seg(aliasId)}`),
  // POST /hr/people/:id/deactivate — operator. { reason?, exited_on? } → the person (status 'exited', shown as Inactive),
  // plus a `warning` when they are still in an unfinalised run.
  deactivatePerson: (id, body = {}) => api.post(`/hr/people/${seg(id)}/deactivate`, body),
  // POST /hr/people/:id/activate — operator. Back to Active, exit date cleared.
  activatePerson: (id, body = {}) => api.post(`/hr/people/${seg(id)}/activate`, body),
  // DELETE /hr/people/:id — admin. 409 HAS_PAY_HISTORY when any payroll row names the person (deactivate instead).
  deletePerson: id => api.del(`/hr/people/${seg(id)}`),
  // POST /hr/people/:id/duplicate — operator. { code, name, display_name? } → the new person (409 CODE_EXISTS / name guards).
  duplicatePerson: (id, body) => api.post(`/hr/people/${seg(id)}/duplicate`, body),

  // ── Settings, pay channels, access, audit ──
  // GET /hr/settings — viewer.
  settings: () => api.get('/hr/settings'),
  // PUT /hr/settings — admin. { key: value }.
  saveSettings: values => api.put('/hr/settings', values),
  // GET /hr/pay-channels — viewer.
  payChannels: () => api.get('/hr/pay-channels'),
  // POST /hr/pay-channels — admin. { code, label, kind, bank_name, account }.
  addPayChannel: channel => api.post('/hr/pay-channels', channel),
  // PUT /hr/pay-channels/:code — admin.
  savePayChannel: (code, channel) => api.put(`/hr/pay-channels/${seg(code)}`, channel),
  // GET /hr/access — admin. [{ user_id, name, email, role, level }].
  accessList: () => api.get('/hr/access'),
  // PUT /hr/access/:userId — admin. A level, or null / '' to take the access away; 409 LAST_ADMIN.
  setAccess: (userId, level) => api.put(`/hr/access/${seg(userId)}`, { level: level || null }),
  // GET /hr/access/:userId/people — admin. { level, applies, people:[{ id, code, name, department, status, mode }] },
  // mode 'show' | 'pay' (name only) | 'all' (not there at all).
  // GET /hr/people/:id/salary-ledger — { person, months:[every payroll line of the person, oldest first] }.
  salaryLedger: personId => api.get(`/hr/people/${seg(personId)}/salary-ledger`),
  // Bulk advance sheets (server routes/hr-ledgers.js). A sheet view is { sheet, lines, totals } (+ people on GET :id).
  advanceSheets: () => api.get('/hr/advance-sheets'),
  advanceSheet: id => api.get(`/hr/advance-sheets/${seg(id)}`),
  createAdvanceSheet: body => api.post('/hr/advance-sheets', body),
  editAdvanceSheet: (id, body) => api.put(`/hr/advance-sheets/${seg(id)}`, body),
  setAdvanceSheetLines: (id, lines) => api.put(`/hr/advance-sheets/${seg(id)}/lines`, { lines }),
  submitAdvanceSheet: id => api.post(`/hr/advance-sheets/${seg(id)}/submit`, {}),
  decideAdvanceSheet: (id, body) => api.post(`/hr/advance-sheets/${seg(id)}/decide`, body),
  sendBackAdvanceSheet: (id, reason) => api.post(`/hr/advance-sheets/${seg(id)}/send-back`, { reason }),
  postAdvanceSheet: id => withImpact(x => api.post(`/hr/advance-sheets/${seg(id)}/post`, { ...x })),
  deleteAdvanceSheet: id => api.del(`/hr/advance-sheets/${seg(id)}`),
  accessPeople: userId => api.get(`/hr/access/${seg(userId)}/people`),
  // PUT /hr/access/:userId/people — admin. changes: [{ person_id, mode }]; answers as accessPeople.
  setAccessPeople: (userId, changes) => api.put(`/hr/access/${seg(userId)}/people`, { changes }),
  // GET /hr/audit?entity=&entity_id= — approver.
  audit: (entity, entityId) => api.get(`/hr/audit${qs({ entity, entity_id: entityId })}`),

  // ── Overview, ERP link ──
  // GET /hr/dashboard?month= — viewer. Without a month the server uses the current plant month.
  dashboard: month => api.get(`/hr/dashboard${qs({ month })}`),
  // GET /hr/erp-operators — operator. [{ id, name, section, active }] from public.employees.
  erpOperators: () => api.get('/hr/erp-operators'),

  // ── Monthly import ──
  // POST /hr/imports — accounts and up (hidden people left out for a restricted login). Multipart: the file, plus the month ('YYYY-MM'). 409 DUPLICATE_FILE carries batch_id.
  uploadImport: (file, month) => api.upload('/hr/imports', file, { month }),
  // GET /hr/column-maps — viewer. The column maps the import remembers by header signature:
  // [{ id, signature, map, blank_zero, last_used }].
  columnMaps: () => api.get('/hr/column-maps'),
  // DELETE /hr/column-maps/:id — admin. { ok: true }. The next sheet with those headers is mapped afresh.
  removeColumnMap: id => api.del(`/hr/column-maps/${seg(id)}`),
  // GET /hr/imports/:id — viewer. { batch, rows, missing, duplicates }.
  importBatch: id => api.get(`/hr/imports/${seg(id)}`),
  // PUT /hr/imports/:id/map — accounts and up. { column_map, blank_as_zero }; answers the re-extracted batch.
  saveImportMap: (id, map) => api.put(`/hr/imports/${seg(id)}/map`, map),
  // PUT /hr/imports/:id/rows/:rowId — accounts and up. { person_id?, decision?, save_alias?, advance_mode? }.
  saveImportRow: (id, rowId, decision) => api.put(`/hr/imports/${seg(id)}/rows/${seg(rowId)}`, decision),
  // POST /hr/imports/:id/rows/:rowId/new-person — accounts and up. { person, setup }: a new person from the row, their
  // pay setup from the 1st of the month, and the row matched to them. { person_id, code, name }.
  // POST /hr/people/for-month — accounts and up. { month, person, setup }: a new active person paid from that month on.
  newPersonForMonth: body => api.post('/hr/people/for-month', body),
  newPersonFromRow: (id, rowId, body) => api.post(`/hr/imports/${seg(id)}/rows/${seg(rowId)}/new-person`, body),
  // POST /hr/imports/:id/apply — accounts and up. { missing:[{ person_id, choice:'include'|'exclude' }], overwrite_manual:[person_id] }.
  applyImport: (id, choices = {}) => api.post(`/hr/imports/${seg(id)}/apply`, choices),
  // POST /hr/imports/:id/discard — accounts and up, open months only. Sets a parsed upload aside; answers the batch.
  discardImport: (id, reason) => api.post(`/hr/imports/${seg(id)}/discard`, reason ? { reason } : {}),

  // ── Payroll runs ──
  // GET /hr/runs — viewer.
  runs: () => api.get('/hr/runs'),
  // GET /hr/runs/:month — viewer. { run, lines, inputs, flags_summary }.
  run: month => api.get(`/hr/runs/${seg(month)}`),
  // PUT /hr/runs/:month/inputs/:personId — operator. The input fields plus a `reason`.
  saveRunInput: (month, personId, input) => withImpact(x => api.put(`/hr/runs/${seg(month)}/inputs/${seg(personId)}`, { ...input, ...x })),
  // PUT /hr/runs/:month/inputs — operator. Many people's inputs at once ({ rows: [{ person_id, …fields }], reason? });
  // starts the month when it has no run. Answers the month as runMonth does.
  saveRunInputs: (month, rows, reason) => api.put(`/hr/runs/${seg(month)}/inputs`, { rows, ...(reason ? { reason } : {}) }),
  // POST /hr/runs/:month/inputs/lock · unlock — operator, a draft month: keep its entries as they are, or open them again.
  lockRunInputs: (month, reason) => api.post(`/hr/runs/${seg(month)}/inputs/lock`, reason ? { reason } : {}),
  unlockRunInputs: (month, reason) => api.post(`/hr/runs/${seg(month)}/inputs/unlock`, reason ? { reason } : {}),
  // POST /hr/runs/:month/recalc — operator.
  recalcRun: month => api.post(`/hr/runs/${seg(month)}/recalc`, {}),
  // POST /hr/runs/:month/submit — operator.
  submitRun: month => api.post(`/hr/runs/${seg(month)}/submit`, {}),
  // POST /hr/runs/:month/send-back — approver. The reason is required.
  sendBackRun: (month, reason) => api.post(`/hr/runs/${seg(month)}/send-back`, { reason }),
  // POST /hr/runs/:month/approve — approver.
  approveRun: month => api.post(`/hr/runs/${seg(month)}/approve`, {}),
  // POST /hr/runs/:month/finalise — approver.
  finaliseRun: month => api.post(`/hr/runs/${seg(month)}/finalise`, {}),
  unfinaliseRun: (month, reason) => api.post(`/hr/runs/${seg(month)}/unfinalise`, { reason }),
  // POST /hr/runs/:month/payments — operator. { pay_channel, reference, paid_on, person_ids? } marks a channel's lines paid.
  recordPayments: (month, batch) => api.post(`/hr/runs/${seg(month)}/payments`, batch),
  // PUT /hr/runs/:month/lines/:personId/payment — operator (approver for 'reversed'). { status, reference }.
  setLinePayment: (month, personId, payment) => api.put(`/hr/runs/${seg(month)}/lines/${seg(personId)}/payment`, payment),
  // POST /hr/runs/:month/lines/status — operator (approver to move a PAID line back to unpaid). Many lines at once:
  // { person_ids, status:'paid'|'pending'|'on_hold', reference?, paid_on?, reason? } ('pending' is Unpaid; on_hold
  // needs a reason; paid needs a finalised run, 409 RUN_NOT_FINAL). Answers { changed, unchanged, skipped:[{ person_id,
  // reason }], batches }.
  setLineStatuses: (month, change) => api.post(`/hr/runs/${seg(month)}/lines/status`, change),
  // POST /hr/runs/:month/lines/approval — approver. Per-person payment approval, many lines at once:
  // { person_ids, action:'approve'|'unapprove', reason? } (the undo needs a reason). The run must be approved or
  // finalised (409 RUN_NOT_APPROVED); undoing a PAID line's approval is 409 ALREADY_PAID with its person_ids.
  // Answers { changed, unchanged, skipped:[{ person_id, reason }], on_hold }.
  setLineApproval: (month, change) => api.post(`/hr/runs/${seg(month)}/lines/approval`, change),
  // GET /hr/runs/:month/lines/:personId/history — viewer. The line's decisions, oldest first:
  // [{ at, by, action, label, from, to, reason, reference, paid_on, batch_no, pay_channel, amount }].
  lineHistory: (month, personId) => api.get(`/hr/runs/${seg(month)}/lines/${seg(personId)}/history`),
  // GET /hr/runs/:month/payslips?person_ids=&channel= — viewer. person_ids is an array (sent as a comma list).
  payslips: (month, { person_ids, channel } = {}) => api.get(`/hr/runs/${seg(month)}/payslips${qs({ person_ids, channel })}`),
  // GET /hr/runs/:month/variance — viewer.
  variance: month => api.get(`/hr/runs/${seg(month)}/variance`),
  // GET /hr/runs/:month/compare — this month against the month before, totals and people beyond the warning %.
  runCompare: month => api.get(`/hr/runs/${seg(month)}/compare`),

  // ── Loans ──
  // GET /hr/loans — viewer.
  loans: () => api.get('/hr/loans'),
  // GET /hr/loans/:id — viewer. { loan, txns, schedule }.
  loan: id => api.get(`/hr/loans/${seg(id)}`),
  // GET /hr/reports/monthly — viewer. Month-wise payment schedule, newest first (server/src/hr/monthly-report.js).
  monthlySchedule: () => api.get('/hr/reports/monthly'),
  // GET /hr/reports/pending-pay?months=N|all — viewer. Salary not yet paid, person by person, over the last N months.
  pendingPay: (months = 3) => api.get(`/hr/reports/pending-pay?months=${encodeURIComponent(months)}`),
  // POST /hr/loans — operator. { person_id, principal, issued_on, purpose, instalment, first_due_month, paid_via, is_opening }; mints CI-LN-####.
  createLoan: loan => withImpact(x => api.post('/hr/loans', { ...loan, ...x })),
  // POST /hr/loans/:id/prepay — operator. { amount, date }.
  prepayLoan: (id, prepayment) => withImpact(x => api.post(`/hr/loans/${seg(id)}/prepay`, { ...prepayment, ...x })),
  // POST /hr/loans/:id/holiday — operator. Holds (skips) the instalment of one month ('YYYY-MM'), any month whose
  // payroll is not finalised (409 RUN_FINALISED otherwise); optional `note` is the reason. A draft run is
  // recalculated; a submitted/approved one answers with `warning`.
  loanHoliday: (id, month, note) => withImpact(x => api.post(`/hr/loans/${seg(id)}/holiday`, { month, ...(note ? { note } : {}), ...x })),
  // DELETE /hr/loans/:id/holiday/:month — operator. Releases the hold ("deduct after all"); same rules and answer.
  releaseLoanHoliday: (id, month) => withImpact(x => api.del(`/hr/loans/${seg(id)}/holiday/${seg(month)}`, Object.keys(x).length ? x : undefined)),
  // GET /hr/loan-holds?month= — viewer. The month's holds [{ loan_id, loan_no, person_id, note }]; with personId, that
  // person's open loans [{ loan_id, loan_no, instalment, due, outstanding, held, note }].
  loanHolds: (month, personId) => api.get(`/hr/loan-holds${qs({ month, person_id: personId })}`),
  // POST /hr/loans/:id/cancel — operator. Only while nothing has been recovered.
  cancelLoan: id => withImpact(x => api.post(`/hr/loans/${seg(id)}/cancel`, { ...x })),
  // PUT /hr/loans/:id/instalment — operator. { instalment, from_month }.
  setLoanInstalment: (id, change) => withImpact(x => api.put(`/hr/loans/${seg(id)}/instalment`, { ...change, ...x })),
  // PUT /hr/loans/:id/month-instalment — accounts and up. { month, amount, scope: 'month'|'onward', note? }: one month's
  // own instalment (0 holds it), or the loan's instalment from that month on (earlier open months keep the old one).
  setMonthInstalment: (id, change) => withImpact(x => api.put(`/hr/loans/${seg(id)}/month-instalment`, { ...change, ...x })),

  // ── Advances ──
  // GET /hr/advances — viewer. A balance per person.
  advances: () => api.get('/hr/advances'),
  // GET /hr/advances/:personId — viewer. One person's statement.
  advanceStatement: personId => api.get(`/hr/advances/${seg(personId)}`),
  // POST /hr/advances — operator. { person_id, amount, txn_date, note }.
  giveAdvance: advance => withImpact(x => api.post('/hr/advances', { ...advance, ...x })),
  // POST /hr/advances/:personId/waive — approver. { amount, note }.
  waiveAdvance: (personId, waiver) => withImpact(x => api.post(`/hr/advances/${seg(personId)}/waive`, { ...waiver, ...x })),

  // ── Pay staff ──
  // POST /hr/staff-payments — operator. { person_id, kind:'advance'|'loan', amount, paid_on, paid_via, instalments?,
  // first_due_month?, note }; a loan mints CI-LN-####. Answers { kind, advance, loan, warnings, ledger }.
  staffPayment: payment => withImpact(x => api.post('/hr/staff-payments', { ...payment, ...x })),
  // GET /hr/paid-from-options — accounts and up. Where staff money was paid from, or received into (Cash & Bank §7.3):
  // { options: [{ code: 'fin:<ledger id>', label, channels: [pay channel codes, and 'cash', that pay from it] }] }.
  // The code is what paid_via / paid_from take (pages/hr/PaidFromSelect.jsx).
  paidFromOptions: () => api.get('/hr/paid-from-options'),
  // GET /hr/people/:id/ledger — viewer. { person, totals, rows } — every advance and loan movement, newest first.
  personLedger: personId => api.get(`/hr/people/${seg(personId)}/ledger`),

  // ── Adjustments ──
  // GET /hr/adjustments?month= — viewer.
  adjustments: month => api.get(`/hr/adjustments${qs({ month })}`),
  // POST /hr/adjustments — operator. The spec §7 adjustment fields.
  createAdjustment: adjustment => api.post('/hr/adjustments', adjustment),
  // POST /hr/adjustments/:id/approve — approver.
  approveAdjustment: id => api.post(`/hr/adjustments/${seg(id)}/approve`, {}),
  // POST /hr/adjustments/:id/cancel — operator.
  cancelAdjustment: id => api.post(`/hr/adjustments/${seg(id)}/cancel`, {}),

  // ── Salary-workbook loader (admin) ──
  // POST /hr/loader/preview — multipart: the workbook. Writes nothing.
  loaderPreview: file => api.upload('/hr/loader/preview', file),
  // POST /hr/loader/apply — multipart: the same workbook plus `decisions` ({ skip:[code], edits:{ code:{…} } }).
  loaderApply: (file, decisions) => api.upload('/hr/loader/apply', file,
    decisions ? { decisions: JSON.stringify(decisions) } : {}),
};
