// ─── HR & Payroll: the monthly import, the payroll run, payments, payslips and variance ───────────────────
// Spec docs/superpowers/specs/2026-10-16-hr-payroll-design.md §9 (the monthly Excel import), §12 (the run's
// lifecycle) and §13 (outputs). People, settings and access are routes/hr.js; loans, advances, adjustments and
// the workbook loader are routes/hr-ledgers.js. All three sit under the same /api/hr wall.
//
// PRIVATE. Every route here sits behind r.use('/hr', hrGuard) (a row in hr.access, read fresh from the database
// and remembered on the request, so the three HR routers read it once) and states its minimum level with
// requireHr(): viewer reads imports, column maps, runs, payslips and variance; operator uploads, maps, decides
// rows, applies, edits inputs, recalculates, submits and records payments; approver sends back, approves,
// finalises and reverses a payment; admin deletes a remembered column map. Every response is no-store and every
// GET is marked uncacheable, so no browser or response cache keeps a copy of anyone's pay.
//
// The monthly import (spec §9)
//   * POST /hr/imports takes the sheet (multipart `file`, 4 MB, xlsx magic bytes) and a `month`. The same file
//     (sha256) for the same month is refused (409 DUPLICATE_FILE with the batch to reopen) unless that batch was
//     discarded, and so is a month whose run is no longer a draft (409 RUN_LOCKED). The workbook is read on the
//     server (hr/import-parse.js), the header row and sheet are found, the column map remembered for that header
//     signature is used (else the automatic one), rows are extracted exactly, and each row is matched strictly
//     (hr/match.js: code, exact name, approved alias; nothing on a guess). Nothing else is written: no run is
//     created and no input changes until the batch is applied.
//   * import_rows.issues keeps what the parser found (errors and warnings) plus, for a row that is not matched
//     with certainty, the matcher's note (info MATCH_NOTE). The issues a response shows ALSO carry what depends on
//     the live records, worked out at read time so they never go stale: PERSON_EXITED (the row's person is marked
//     as left), NO_SETUP (no pay setup for the month), ADVANCE_AFTER_MONTH_END (info: advances given in the app
//     after the month ended belong to the next payroll month — a run reads balances as at its month end, so this
//     month neither recovers them nor counts them; replaces Ruling T7-g's warning) and ADVANCE_BELOW_RECORDED
//     (the sheet's advance, read as the month's total, is below what the app already recorded, spec §9 item 7).
//     Every row also carries in_app_advance (manual 'given' advances dated in the month) and in_app_after (dated
//     after it). `missing` (people with a setup for the month who are active or whose exited_on falls inside the
//     month, so a last part-month pay is not forgotten, and no row that is not ignored) and
//     `duplicates` (people more than one live row resolves to) are worked out at read time too.
//   * PUT /hr/imports/:id/map re-extracts a parsed batch from the rows it stored (each keeps its whole raw row) under
//     a new map, refusing a column used for two fields, re-matches every row (decisions start again) and
//     remembers the map in hr.column_maps by the header signature.
//   * PUT /hr/imports/:id/rows/:rowId: picking a person makes the match 'manual' (person_id null takes the pick
//     back and matches the row again); save_alias stores the row's spelling for that person (lockNames first,
//     409 ALIAS_IS_A_NAME for a spelling that is somebody's name); decision 'ignore' drops a row.
//   * POST /hr/imports/:id/apply, in one transaction: the month's run (made a draft if there is none; anything
//     else is 409 RUN_LOCKED). Nothing unsettled refuses it (2026-11-14): a row still needing a decision is left out,
//     of two rows for one person the first is used, and a missing person with no include / leave-out choice is not
//     written (still missing on the run) — each said in `warning`. Then every settled live row is written to run_inputs (source 'import', source_row_id, advance_mode),
//     each missing person as chosen (include: a row with nothing typed; leave out: include = false). A row typed by
//     hand (source 'manual') is kept, and listed in manual_edits_kept, unless its person is in overwrite_manual.
//     Import inputs the batch no longer gives (a person the corrected sheet dropped, a row now ignored) are removed,
//     so the month's imported inputs are exactly this batch. The month's earlier applied batch is superseded and
//     the run recalculated. Applying an applied batch again is how manual edits get overwritten after a first
//     apply listed them.
//   * POST /hr/imports/:id/discard sets a parsed upload of an open month aside (status 'discarded', audited): it is
//     no longer the month's pending upload, its undecided rows stop counting, and the same file can come again.
//   * GET /hr/runs/:month carries pending_import: the month's latest parsed upload {batch_id, file_name,
//     uploaded_at, uploaded_by, uploaded_by_name, unresolved, parsed_uploads}, or null.
//
// The run (spec §12; hr/runs.js does the work)
//   * A run is created only by a write that needs one (apply, or an input typed by hand): a GET for a month with no
//     run answers run: null, because an empty draft would hold back every later month (PREVIOUS_MONTH_OPEN).
//   * An input typed by hand needs a reason, becomes source 'manual' and is audited with what changed.
//   * Submit recalculates the whole run first, then refuses (409 RUN_BLOCKED) while a line carries a block flag or an
//     person due this month (active, from the month they are active from) with a setup has no input row at all (a row with
//     include = false is the explicit leave-out).
//     Submit and approve refuse a month before the latest finalised one (409 MONTH_BEFORE_FINALISED). Approving a
//     run you submitted warns, or is 409 SAME_PERSON when settings.strict_separation is on. Send-back (from submitted
//     or approved) needs a reason and returns the run to draft. Finalise is finaliseRun() inside tx().
//   * Submit notifies every HR approver and admin; send-back notifies whoever prepared and submitted the run. The
//     words carry the month and who, never an amount, and never the free-text reason (it could hold one): push
//     shows the title on a locked phone.
//   * Payments are for a finalised run only: a batch per channel marks that channel's unpaid lines as paid
//     (paid_amount = payable, so 0.00 for a line with nothing to pay, which lets a channel be closed in full) with
//     the reference and date; a single line can be paid, failed or reversed (reversal needs approver). Finalised is
//     never treated as paid.
//   * A line can be put ON HOLD at any run status (with a reason) and released again; a held line is not payable:
//     the channel batch skips it and lists it in `held`, the per-line route refuses it. POST /hr/runs/:month/lines/
//     status sets paid / unpaid (pending) / on hold for many lines at once; GET /hr/runs/:month carries
//     payment_totals (paid / unpaid / on_hold, each {count, amount}, and the same per channel; hr/payment-status.js).
//   * Per-person PAYMENT APPROVAL (owner's request 2026-11-03; migration 20261103120000_hr_line_approval.sql). From submit
//     on (submitted, approved, finalised) the amounts are fixed, and each line is approved for payment or not
//     (run_lines.approval_status, approved_by/at, approval_note). POST /hr/runs/:month/lines/approval {person_ids,
//     action:'approve'|'unapprove', reason?} is approver+, 409 RUN_NOT_APPROVED on a draft run (2026-11-03: submitted allowed); undoing
//     an approval needs a reason, and undoing it on a PAID line is 409 ALREADY_PAID (mark the payment unpaid first —
//     an approver, through lines/status). Marking a line PAID (the channel batch, lines/status, the per-line PUT) now
//     also needs the line approved: the batch and lines/status skip and report an unapproved line, the per-line PUT
//     is 409 NOT_APPROVED. On hold is allowed any time, whatever the approval. Sending a run back to draft undoes
//     every line approval of it (the amounts can change), audited.
//   * Every "Mark paid" of a set is a numbered payment batch, CI-PAY-0001 …, minted by nextNumber() as the FIRST
//     statement of its transaction (the batch route and lines/status; both are in client lib/writeOnce.js
//     MINTING_POSTS). A line with no pay channel is paid without a batch, as before.
//   * GET /hr/runs/:month/lines/:personId/history is the line's decisions from hr.audit_log: approve / unapprove,
//     hold / release, paid / unpaid / failed / reversed, and the batches that paid it, with who, when and why.
//   * payment_totals also carries approved / unapproved {count, amount} and `reconciliation` (approved =
//     approved_paid + approved_unpaid + approved_on_hold; paid_unapproved should be 0).
//
// What a response carries
//   * Lines and inputs (GET /hr/runs/:month) are the numbers pg gives for NUMERIC, as in routes/hr.js; runs.totals
//     are exact 2-dp strings (Ruling T7-e). Payslips and variance are worked-out documents: exact 2-dp strings.
//     Import fields are the exact decimal strings read from the sheet. Dates are 'YYYY-MM-DD' text, months 'YYYY-MM'.
//   * Payslips take the letterhead name and GSTIN from billingEntity(), the same source the tax invoice prints from.
//
// Writes, errors
//   * Each write runs in tx() and leaves its row in hr.audit_log through hrAudit(), in the same transaction; inside
//     tx() only qc / oc are used. A refusal is an Error with .status and .body = {code, ...}: app.js sends
//     {error, ...body} and nothing else. A plain 400 / 404 carries no code.
//
// Finance (Cash & Bank spec §7.3, §7.7, §11 items 2 and 3)
//   * Where a payment came from. Mark paid for a channel (POST …/payments), the bulk Mark paid (POST …/lines/status: its
//     cash channel's batch and its lines of no channel, rulings R44, R44a) and a line's Mark paid in the drawer (PUT
//     …/lines/:personId/payment) may name it, `paid_from`: `cash`, a pay channel's code, or `fin:<ledger id>` from
//     Finance's "paid from" list, checked in the route's own transaction (400 "Choose where it was paid from" otherwise).
//     Elsewhere it is optional, as it was: none means the channel's own account (a bank channel pays from the bank it is
//     mapped to; the cash channel is asked office cash or a holder on screen). The bulk Mark paid of a cash line or a line
//     of no channel needs one once Finance offers accounts. While Finance offers none, or its list cannot be read
//     (finOffersPaidFrom, asked with the pool before the transaction), that bulk Mark paid, and the drawer's Mark paid of a
//     line of no channel, take none as `cash`: HR is never held up by Finance's setup (ruling R47). It is kept on
//     hr.payment_batches.paid_from or hr.run_lines.paid_from; a line that stops being paid names none any more.
//   * After the commit, a route that moved money names what changed to finHrAfter (finance-hr-feed.js), which books it
//     in Finance in transactions of its own, and only then answers, as it always has: a batch made (and the run, whose
//     journal a when-paid book posts at the first payment), a line paid, failed or reversed (its batch first when it has
//     one, then the line: a line paid again from another account than its batch's is booked on its own, ruling R45; and
//     the run), the bulk change (each batch it made, each line paid on its own, and for unpaid the
//     batch each line left and the line; and the run), finalise and un-finalise (the run's journal and the advances its
//     payroll sheet gave). The POST routes among them are in client/src/lib/writeOnce.js MINTING_POSTS (finHrAfter mints
//     Finance's numbers); the drawer's PUT carries its double-submit answer in its own code (mint-routes-join-once.test.js).
import { Router } from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { q, one, tx } from '../db.js';
import { markUncacheable } from '../data-tables.js';
import { nextNumber, notify, optionalText } from '../helpers.js';
import { plantDateStr } from '../plant-calendar.js';
import { billingEntity } from '../billing-entity.js';
import { hrGuard, levelAtLeast, requireHr } from '../hr/access.js';
import { hrAudit } from '../hr/audit.js';
import { daysInMonthOf } from '../hr/engine.js';
import { FIELDS, autoMap, extractRows, pickSheet, readWorkbook } from '../hr/import-parse.js';
import { advanceBalances, inAppAdvancesInMonth, loanPositions } from '../hr/ledger.js';
import { loanOutstanding, nextMonth } from '../hr/loans.js';
import { buildIndex, findDuplicates, matchRow, normName } from '../hr/match.js';
import { add, cmp, div, fmtPaise, isZero, mul, rat, sub, toPaise } from '../hr/money.js';
import { assertAliasFree, lockNames } from './../hr/names.js';
import { STATUS_WORD, paymentTotals } from '../hr/payment-status.js';
import { applyWithImpact, ensureRun, finaliseRun, recalcRun, totalsOf, unfinaliseRun } from '../hr/runs.js';
import { assertPayVisible, canSeePay, canSeePerson, hiddenIds, restricted } from '../hr/privacy.js';
import { monthlySchedule } from '../hr/monthly-report.js';
import {
  canDecide, cancelSendBack, changesOfRun, closeForDraft, decideLineChange, decidedForMe, liveChange, pendingChanges, saveReopened, sendBackLine,
} from '../hr/line-changes.js';
import { finIsPaidFromChoice, finOffersPaidFrom } from '../finance-hr-setup.js';
import { finHrAfter } from '../finance-hr-feed.js';
import { monthAdvances } from '../hr/month-advances.js';

const r = Router();

r.use('/hr', hrGuard);
r.use('/hr', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET') markUncacheable();
  next();
});

// ── Small pieces ────────────────────────────────────────────────────────────

const INT4_MAX = 2147483647;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const monthLabel = (month) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 2000;               // a monthly sheet holds about 50 people; anything near this is not one
const MAX_IDS = 5000;                // person ids in one request
const UNRESOLVED = new Set(['conflict', 'unknown_code', 'ambiguous', 'unmatched']);
const FIELD_KEYS = new Set(FIELDS.map((f) => f.key));
const NUMBER_FIELDS = new Set(FIELDS.filter((f) => f.kind === 'number').map((f) => f.key));
// The fields a column can be mapped to, for the column picker.
const FIELD_LIST = FIELDS.map((f) => ({ key: f.key, kind: f.kind, blank_zero: f.blankZero === true, info: f.info === true }));

// The run_inputs columns (spec §7). Quantities keep 4 decimals, money 2.
const INPUT_QTY = ['ot_hours', 'absent_days', 'paid_leave_days', 'hours_worked'];
const INPUT_MONEY = ['misc_earning', 'misc_deduction', 'bonus', 'bill_amount', 'holiday_override', 'paid_separately',
  'advance_given', 'advance_recovery_override', 'loan_recovery_override'];
const INPUT_NUMBERS = [...INPUT_QTY, ...INPUT_MONEY];
const INPUT_TEXT = { remarks: 1000, paid_separately_note: 300 };
const INPUT_LABELS = {
  ot_hours: 'OT hours', absent_days: 'Absent days', paid_leave_days: 'Paid leave days', hours_worked: 'Hours worked',
  misc_earning: 'Misc earning', misc_deduction: 'Misc deduction', bonus: 'Bonus', bill_amount: 'Bill amount',
  holiday_override: 'Holiday pay', paid_separately: 'Paid separately', advance_given: 'Advance given',
  advance_recovery_override: 'Advance to recover', loan_recovery_override: 'Loan instalments to recover',
  remarks: 'Remarks', paid_separately_note: 'Paid separately note',
};

// A refusal. The code (when there is one) and its data ride in body: app.js sends {error, ...body}.
const fail = (status, message, code, more = {}) =>
  Object.assign(new Error(message), { status, body: code ? { code, ...more } : { ...more } });
const bad = (message) => fail(400, message);
const notFound = (what) => fail(404, `${what} not found`);

function bodyOf(req) {
  const body = req.body ?? {};
  if (typeof body !== 'object' || Array.isArray(body)) throw bad('Send a JSON object');
  return body;
}
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// A row id from a path: digits within int4. Anything else cannot be a row.
function idOf(raw, what) {
  const id = typeof raw === 'string' && /^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id > INT4_MAX) throw notFound(what);
  return id;
}

// A person id from a body or a query: a whole number or a digit string, within int4.
function personIdOf(raw, label) {
  const id = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^[1-9][0-9]{0,9}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0 || id > INT4_MAX) throw bad(`${label} must be a list of person ids`);
  return id;
}

// A list of person ids: a JSON array, or a comma list (a query string). Null when not given.
function idListOf(raw, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const items = Array.isArray(raw) ? raw
    : typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter((s) => s !== '') : null;
  if (!items) throw bad(`${label} must be a list of person ids`);
  if (items.length > MAX_IDS) throw bad(`${label} lists too many people`);
  return [...new Set(items.map((x) => personIdOf(x, label)))].sort((a, b) => a - b);
}

function monthOf(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!MONTH.test(text)) {
    throw fail(400, `A payroll month looks like 2026-08, got ${JSON.stringify(String(raw ?? '').slice(0, 20))}`, 'BAD_MONTH');
  }
  return text;
}

// Optional text: null when absent or blank (optionalText also refuses the strings 'undefined' and 'null').
function textOf(raw, label, max) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw bad(`${label} must be text`);
  const text = optionalText(raw);
  if (text !== null && text.length > max) throw bad(`${label} is too long (at most ${max} characters)`);
  return text;
}

function dateOf(raw, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = typeof raw === 'string' ? raw.trim() : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const [year, month, day] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  const last = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  if (!m || year < 2000 || day < 1 || day > last) throw bad(`${label} must be a date like 2026-08-05`);
  return text;
}

// A plain non-negative decimal as exact text, or null when not given. Never a float: what was typed is what is
// stored. More decimals than the column keeps are refused, not rounded. Both column kinds fit 10 whole digits.
const PLAIN_NUMBER = /^(\d+)(?:\.(\d+))?$/;
function amountOf(raw, label, places) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return null;
  let text;
  if (typeof raw === 'number' && Number.isFinite(raw)) text = String(raw);
  else if (typeof raw === 'string') text = raw.trim();
  else throw bad(`${label} must be a number`);
  if (text.startsWith('-')) throw bad(`${label} must not be negative`);
  const m = PLAIN_NUMBER.exec(text);
  if (!m) throw bad(`${label} must be a plain number`);
  if ((m[2] ?? '').length > places) throw bad(`${label} can have at most ${places} decimal places`);
  if (m[1].replace(/^0+(?=\d)/, '').length > 10) throw bad(`${label} is too large`);
  return text;
}

function choiceOf(raw, allowed, label) {
  if (typeof raw === 'string' && allowed.includes(raw)) return raw;
  throw bad(`${label} must be one of ${allowed.join(', ')}`);
}

function userIdOf(req) {
  const raw = req?.user?.id;
  const id = typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : raw;
  return Number.isSafeInteger(id) && id > 0 && id <= INT4_MAX ? id : null;
}
const userNameOf = (req) => (typeof req?.user?.name === 'string' && req.user.name.trim() ? req.user.name.trim() : 'Someone');

// Where a payment came from (Cash & Bank spec §7.3): a paid-from code, or null when none was sent (the channel's own account).
// `cash` in any case is `cash`.
function paidFromOf(raw) {
  const text = textOf(raw, 'Paid from', 60);
  if (text === null) return null;
  const code = text.trim();
  return code.toLowerCase() === 'cash' ? 'cash' : code;
}
// The code, checked in the route's own transaction: `cash`, one of HR's pay channels, or an account on Finance's "paid from"
// list (finIsPaidFromChoice). Anything else is refused before anything is written.
async function paidFromChecked(qc, code) {
  if (!(await finIsPaidFromChoice(qc, code))) throw fail(400, 'Choose where it was paid from', 'UNKNOWN_PAY_CHANNEL');
  return code;
}

const given = (v) => v !== null && v !== undefined;
const paiseOf = (v) => (given(v) ? toPaise(rat(v)) : 0n);
const prevMonth = (mm) => { const [y, m] = mm.split('-').map(Number); return `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`; };
const money = (v) => fmtPaise(paiseOf(v));               // exact, to paise: '1500.00'
const INDIAN = new Intl.NumberFormat('en-IN');
// '1234567.50' → '₹12,34,567.50' (the whole part through Intl as a BigInt, so it stays exact).
function inr(text) {
  const minus = text.startsWith('-');
  const [whole, fraction = '00'] = (minus ? text.slice(1) : text).split('.');
  return `${minus ? '-' : ''}₹${INDIAN.format(BigInt(whole))}.${fraction}`;
}
const issue = (level, code, field, message) => ({ level, code, field, message });
const hasError = (issues) => (Array.isArray(issues) ? issues : []).some((i) => i?.level === 'error');
const isBlocked = (flags) => (Array.isArray(flags) ? flags : []).some((f) => f?.level === 'block');
const listText = (items) => (items.length <= 1 ? items.join('')
  : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const firstFew = (items, n = 15) => (items.length > n ? [...items.slice(0, n), `${items.length - n} more`] : items);

// JSON for a jsonb parameter, without the NUL character Postgres refuses in jsonb (a real NUL is always written
// by JSON.stringify as the escape \u0000; an escaped backslash before it is kept).
const jsonForPg = (value) => JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1');

async function userNames(qx, ids) {
  const wanted = [...new Set(ids.filter((id) => Number.isInteger(id)))];
  if (!wanted.length) return new Map();
  const rows = await qx(`SELECT id, name FROM public.users WHERE id = ANY($1::int[])`, [wanted]);
  return new Map(rows.map((u) => [u.id, u.name]));
}

// ── Runs: shared pieces ─────────────────────────────────────────────────────

const RUN_BY = ['prepared_by', 'submitted_by', 'approved_by', 'finalised_by', 'sent_back_by', 'inputs_locked_by'];

function runWithNames(run, names) {
  if (!run) return null;
  const out = { ...run };
  for (const k of RUN_BY) out[`${k}_name`] = given(run[k]) ? names.get(run[k]) ?? null : null;
  return out;
}

async function runView(qx, run, req = null) {
  if (!run) return null;
  const out = runWithNames(run, await userNames(qx, RUN_BY.map((k) => run[k])));
  // A restricted login (hr/privacy.js) sees totals of the people it can see, never the stored whole-run totals.
  if (req && restricted(req)) out.totals = await totalsOf(qx, run.id, { exclude: hiddenIds(req) });
  return out;
}

function runLocked(month, status) {
  return fail(409, status === 'finalised'
    ? `Payroll for ${monthLabel(month)} is finalised and can no longer change: put corrections into the next month as adjustments`
    : `Payroll for ${monthLabel(month)} is ${status}: imports and input changes are refused until an approver sends it back`,
  'RUN_LOCKED');
}

// A draft month's entries locked as they are (2026-11-14): input edits, bulk entry, sheet imports and recalculation
// wait until someone unlocks them. Submitting still works.
function refuseLockedInputs(run, month) {
  if (!run.inputs_locked_at) return;
  throw fail(409, `${monthLabel(month)}'s entries are locked as they are: unlock them to change anything`, 'INPUTS_LOCKED');
}

const runState = (run, wanted, action) =>
  fail(409, `Only ${wanted} run can be ${action}; ${monthLabel(run.month)} is ${run.status}`, 'RUN_STATE');

async function lockRunOf(qc, month) {
  const [run] = await qc(`SELECT * FROM hr.runs WHERE month = $1 FOR UPDATE`, [month]);
  if (!run) {
    throw fail(404, `There is no payroll run for ${monthLabel(month)} yet: import the month's sheet or enter inputs first`,
      'RUN_NOT_FOUND');
  }
  return run;
}

// Months go forward only (Ruling T7-c): once a later month is finalised, this one is closed for good.
async function refuseClosedMonth(qx, month, what) {
  const [later] = await qx(
    `SELECT month FROM hr.runs WHERE status = 'finalised' AND month > $1 ORDER BY month DESC LIMIT 1`, [month]);
  if (later) {
    throw fail(409, `Payroll for ${monthLabel(month)} can no longer be ${what}: ${monthLabel(later.month)} is already `
      + 'finalised. Put corrections into the next open month as adjustments', 'MONTH_BEFORE_FINALISED', { month: later.month });
  }
}

// People who owe the month a decision (owner, 2026-11-26): ACTIVE people only, and only from the month they are
// active from (joined_on — set to the chosen month when someone is activated again). Anyone deactivated — fired,
// relieved, left — is not carried into the month, even when their last day falls inside it; a final part-month
// pay for them is entered by including them by hand.
const monthEnd = (month) => `${month}-31`;
const dueThisMonth = (p, month) => p.status === 'active'
  && !(typeof p.joined_on === 'string' && p.joined_on.slice(0, 10) > monthEnd(month));

// People due this month (above) with a pay setup in force for the month and no run_inputs row at all (a row with
// include = false is the explicit leave-out). With no run, that is everyone due with a setup.
async function peopleWithoutInputs(qx, runId, month) {
  return qx(
    `SELECT p.id AS person_id, p.code, p.name, p.display_name, p.department, p.pay_channel, p.status,
            p.exited_on::text AS exited_on
       FROM hr.people p
      WHERE p.status = 'active'
        AND (p.joined_on IS NULL OR p.joined_on < ($2::date + interval '1 month')::date)
        AND EXISTS (SELECT 1 FROM hr.pay_setups s WHERE s.person_id = p.id AND s.effective_from <= $2::date)
        AND NOT EXISTS (SELECT 1 FROM hr.run_inputs i WHERE i.run_id = $1 AND i.person_id = p.id)
      ORDER BY p.id`,
    [runId, `${month}-01`]);
}

// ── The import: shared pieces ───────────────────────────────────────────────

const BATCH_COLS = `id, month, file_name, sheet, header_row, headers, signature, column_map, blank_zero, status, counts,
  uploaded_by, uploaded_at, applied_by, applied_at`;
const ROW_COLS = `id, batch_id, row_no, raw, fields, match, person_id, candidates, issues, advance_mode, decision,
  decided_by, decided_at`;

// Everyone, with what the import needs to know about them for the month.
const PEOPLE_FOR_IMPORT = `
  SELECT p.id, p.code, p.name, p.display_name, p.status, p.department, p.pay_channel, p.exited_on::text AS exited_on,
         p.joined_on::text AS joined_on,
         EXISTS (SELECT 1 FROM hr.pay_setups s WHERE s.person_id = p.id AND s.effective_from <= $1::date) AS has_setup
    FROM hr.people p
   ORDER BY p.id`;

const INSERT_ROWS = `
  INSERT INTO hr.import_rows (batch_id, row_no, raw, fields, match, person_id, candidates, issues)
  SELECT $1::integer, x.row_no, x.raw, x.fields, x.match, x.person_id, x.candidates, x.issues
    FROM jsonb_to_recordset($2::jsonb)
      AS x(row_no integer, raw jsonb, fields jsonb, match text, person_id integer, candidates jsonb, issues jsonb)
   ORDER BY x.row_no`;

const UPSERT_COLUMN_MAP = `
  INSERT INTO hr.column_maps (signature, field_map, blank_zero, created_by, updated_by)
  VALUES ($1, $2::jsonb, $3::jsonb, $4, $4)
  ON CONFLICT (signature) DO UPDATE SET field_map = EXCLUDED.field_map, blank_zero = EXCLUDED.blank_zero,
                                        updated_by = EXCLUDED.updated_by, updated_at = now()
  RETURNING id`;

async function lockBatch(qc, id) {
  const [batch] = await qc(`SELECT ${BATCH_COLS} FROM hr.import_batches WHERE id = $1 FOR UPDATE`, [id]);
  if (!batch) throw notFound('Import');
  return batch;
}

async function matchIndex(qx) {
  const people = await qx(`SELECT id, code, name, display_name FROM hr.people ORDER BY id`);
  const aliases = await qx(`SELECT person_id, alias_norm FROM hr.person_aliases ORDER BY id`);
  return buildIndex(people, aliases);
}

const matchOne = (fields, index) => matchRow({ code: fields?.code ?? null, name: fields?.name ?? null }, index);

// Extracted rows, matched, as import_rows wants them. A row that is not matched with certainty keeps the matcher's
// note as an info issue (a row with no name and no code already says so with its error).
function matchAll(extracted, index) {
  return extracted.map((row) => {
    const m = matchOne(row.fields, index);
    const issues = [...row.issues];
    if (UNRESOLVED.has(m.status) && !issues.some((i) => i.code === 'NO_NAME_OR_CODE')) {
      issues.push(issue('info', 'MATCH_NOTE', null, m.note));
    }
    return {
      row_no: row.row_no, raw: row.raw, fields: row.fields,
      match: m.status, person_id: m.person_id, candidates: m.candidates, issues,
    };
  });
}

function countsOf(rows) {
  return {
    rows: rows.length,
    matched: rows.filter((row) => given(row.person_id)).length,
    unresolved: rows.filter((row) => UNRESOLVED.has(row.match)).length,
    errors: rows.filter((row) => hasError(row.issues)).length,
  };
}

// A saved map, cleaned: known fields, whole column numbers inside the sheet, each column once (it was checked when
// it was saved; this only keeps an odd row from reading the wrong column).
function cleanMap(raw, width) {
  const map = {};
  const used = new Set();
  for (const [key, col] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (FIELD_KEYS.has(key) && Number.isInteger(col) && col >= 0 && col < width && !used.has(col)) {
      map[key] = col;
      used.add(col);
    }
  }
  return map;
}

function cleanBlankZero(raw) {
  const out = {};
  for (const [key, on] of Object.entries(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})) {
    if (NUMBER_FIELDS.has(key) && on === true) out[key] = true;
  }
  return out;
}

// The "blank counts as 0" ticks for a sheet with no remembered map: hr.settings.blank_zero, else the defaults.
async function defaultBlankZero(qx) {
  const [row] = await qx(`SELECT value FROM hr.settings WHERE key = 'blank_zero'`);
  if (row?.value && typeof row.value === 'object' && !Array.isArray(row.value)) return cleanBlankZero(row.value);
  return Object.fromEntries(FIELDS.filter((f) => f.kind === 'number' && f.blankZero).map((f) => [f.key, true]));
}

const columnName = (headers, col) => {
  const text = String(headers[col] ?? '').trim();
  return text ? `Column ${col + 1} (${text})` : `Column ${col + 1}`;
};

// A column map from the client: { field: column number | null }. A column feeds one field only, and the name or
// the code must be mapped, or no row could ever be matched.
function mapOf(raw, headers) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw bad('column_map must be an object: { field: column number }');
  }
  const width = headers.length;
  const map = {};
  const owner = new Map();
  for (const [key, value] of Object.entries(raw)) {
    if (!FIELD_KEYS.has(key)) throw bad(`${key} is not a field the import knows`);
    if (value === null || value === undefined || value === '') continue;              // not in this sheet
    const col = typeof value === 'number' ? value
      : typeof value === 'string' && /^\d{1,5}$/.test(value.trim()) ? Number(value.trim()) : NaN;
    if (!Number.isInteger(col) || col < 0 || col >= width) {
      throw bad(`${key}: ${JSON.stringify(value)} is not a column of this sheet`);
    }
    if (owner.has(col)) {
      throw bad(`${columnName(headers, col)} is mapped to both ${owner.get(col)} and ${key}; one column can feed one field only`);
    }
    owner.set(col, key);
    map[key] = col;
  }
  if (map.name === undefined && map.code === undefined) {
    throw bad('Map the name column or the code column: without one no row can be matched to a person');
  }
  return map;
}

// "Blank counts as 0" ticks from the client: { field: true|false } or a list of fields. Number fields only.
function blankZeroOf(raw) {
  const out = {};
  const tick = (key) => {
    if (!NUMBER_FIELDS.has(key)) throw bad(`blank_as_zero: ${key} is not a number field`);
    out[key] = true;
  };
  if (raw === null) return out;
  if (Array.isArray(raw)) {
    for (const key of raw) {
      if (typeof key !== 'string') throw bad('blank_as_zero lists field names');
      tick(key);
    }
    return out;
  }
  if (typeof raw !== 'object') throw bad('blank_as_zero must be { field: true or false } or a list of fields');
  for (const [key, on] of Object.entries(raw)) {
    if (typeof on !== 'boolean') throw bad(`blank_as_zero: ${key} must be true or false`);
    if (on) tick(key);
    else if (!NUMBER_FIELDS.has(key)) throw bad(`blank_as_zero: ${key} is not a number field`);
  }
  return out;
}

const personSummary = (p) => (p ? {
  id: p.id, code: p.code, name: p.name, display_name: p.display_name, status: p.status,
  department: p.department, pay_channel: p.pay_channel, exited_on: p.exited_on,
} : null);

const sumMoney = (rows) => fmtPaise(rows.reduce((t, row) => t + paiseOf(row.amount), 0n));

// What the rows of a batch need from the live records: everyone (with whether they have a setup for the month),
// and the advances given in the app in the month and after it, for the people the rows name.
async function rowContext(qx, month, rows) {
  const people = await qx(PEOPLE_FOR_IMPORT, [`${month}-01`]);
  const ids = [...new Set(rows.map((row) => row.person_id).filter(given))].sort((a, b) => a - b);
  const inMonth = ids.length ? await inAppAdvancesInMonth(qx, ids, month) : new Map();
  const after = new Map();
  if (ids.length) {
    const later = await qx(
      `SELECT person_id, amount::text AS amount, txn_date::text AS txn_date
         FROM hr.advance_txns
        WHERE person_id = ANY($1::int[]) AND kind = 'given' AND source = 'manual'
          AND coalesce(for_month, to_char(txn_date, 'YYYY-MM')) > $2
        ORDER BY person_id, txn_date, id`,
      [ids, month]);
    for (const t of later) {
      if (!after.has(t.person_id)) after.set(t.person_id, []);
      after.get(t.person_id).push(t);
    }
  }
  return { month, people, byId: new Map(people.map((p) => [p.id, p])), inMonth, after };
}

// The issues that depend on the live records, never stored (see the header).
function liveIssues(row, person, ctx) {
  if (!person) return [];
  const out = [];
  if (person.status === 'exited') {
    out.push(issue('warn', 'PERSON_EXITED', null, `${person.name} (${person.code}) is marked as left`
      + `${person.exited_on ? ` (last day ${person.exited_on})` : ''}: check that this row is meant to be paid`));
  }
  if (!person.has_setup) {
    out.push(issue('warn', 'NO_SETUP', null, `${person.name} (${person.code}) has no pay setup for `
      + `${monthLabel(ctx.month)}: the line will be blocked until one is added`));
  }
  const later = ctx.after.get(person.id) ?? [];
  if (later.length) {
    const each = firstFew(later.map((t) => `${inr(money(t.amount))} on ${t.txn_date}`));
    out.push(issue('info', 'ADVANCE_AFTER_MONTH_END', 'advance_given',
      `Given in the app after ${monthLabel(ctx.month)} ended: ${listText(each)}. `
      + `${later.length === 1 ? 'It belongs' : 'They belong'} to the next payroll month, so ${monthLabel(ctx.month)} `
      + `neither recovers ${later.length === 1 ? 'it' : 'them'} nor counts ${later.length === 1 ? 'it' : 'them'} `
      + 'against this sheet\'s advance'));
  }
  const sheet = row.fields?.advance_given;
  const recorded = ctx.inMonth.get(person.id) ?? '0.00';
  if (row.advance_mode !== 'extra' && given(sheet)) {
    let below = false;
    try { below = cmp(rat(sheet), rat(recorded)) < 0; } catch { below = false; }
    if (below) {
      out.push(issue('warn', 'ADVANCE_BELOW_RECORDED', 'advance_given',
        `The sheet's advance of ${inr(money(sheet))} is less than the ${inr(money(recorded))} already given in the app `
        + 'this month, so nothing more is added; the advances given in the app are still recovered'));
    }
  }
  return out;
}

const needsDecision = (row) => row.decision !== 'ignore' && (UNRESOLVED.has(row.match) || hasError(row.issues));

function rowView(row, ctx) {
  const person = given(row.person_id) ? ctx.byId.get(row.person_id) ?? null : null;
  const stored = Array.isArray(row.issues) ? row.issues : [];
  return {
    id: row.id,
    row_no: row.row_no,
    raw: row.raw,
    fields: row.fields,
    match: row.match,
    person_id: row.person_id,
    person: personSummary(person),
    candidates: (Array.isArray(row.candidates) ? row.candidates : [])
      .map((id) => personSummary(ctx.byId.get(id))).filter(Boolean),
    issues: [...stored, ...liveIssues(row, person, ctx)],
    advance_mode: row.advance_mode,
    decision: row.decision,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    needs_decision: needsDecision(row),
    in_app_advance: person ? ctx.inMonth.get(person.id) ?? '0.00' : null,
    in_app_after: person ? sumMoney(ctx.after.get(person.id) ?? []) : null,
  };
}

// Rows that are not ignored.
const liveRows = (rows) => rows.filter((row) => row.decision !== 'ignore');

function duplicatesOf(rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return findDuplicates(liveRows(rows).map((row) => ({ row_id: row.id, person_id: row.person_id })))
    .map((ids) => ({ person_id: byId.get(ids[0]).person_id, row_ids: ids, row_nos: ids.map((id) => byId.get(id).row_no) }));
}

// People due this month (active, from the month they are active from) with a setup for the month whom no live row names.
function missingOf(rows, people, month) {
  const covered = new Set(liveRows(rows).map((row) => row.person_id).filter(given));
  return people.filter((p) => dueThisMonth(p, month) && p.has_setup && !covered.has(p.id));
}
const missingView = (p) => ({
  person_id: p.id, code: p.code, name: p.name, display_name: p.display_name, department: p.department, pay_channel: p.pay_channel,
  status: p.status, exited_on: p.exited_on,
});

function batchView(batch, names, run) {
  const headers = Array.isArray(batch.headers) ? batch.headers : [];
  const fieldAt = new Map(Object.entries(batch.column_map ?? {})
    .filter(([, col]) => Number.isInteger(col)).map(([key, col]) => [col, key]));
  return {
    id: batch.id,
    month: batch.month,
    file_name: batch.file_name,
    sheet: batch.sheet,
    header_row_no: given(batch.header_row) ? batch.header_row + 1 : null,
    headers: headers.map((text, index) => ({ index, text: text ?? '', field: fieldAt.get(index) ?? null })),
    signature: batch.signature,
    column_map: batch.column_map ?? {},
    blank_zero: batch.blank_zero ?? {},
    status: batch.status,
    uploaded_by: batch.uploaded_by,
    uploaded_by_name: given(batch.uploaded_by) ? names.get(batch.uploaded_by) ?? null : null,
    uploaded_at: batch.uploaded_at,
    applied_by: batch.applied_by,
    applied_by_name: given(batch.applied_by) ? names.get(batch.applied_by) ?? null : null,
    applied_at: batch.applied_at,
    run: run ? { id: run.id, status: run.status } : null,
  };
}

// {batch, rows, missing, duplicates, counts, fields}: the whole batch as the review screen needs it.
// For a restricted login (accounts, owner's request 2026-11-14: "my accounts person to have access to import the
// sheet") every person hidden from it is left out at the source — their rows, their name among a row's candidates,
// the missing list, duplicates and every count — so the review never shows them. Their rows still apply as the sheet
// has them; a hidden person missing from the sheet is included with nothing typed (see apply).
async function importPayload(qx, id, req = null) {
  const [batch] = await qx(`SELECT ${BATCH_COLS} FROM hr.import_batches WHERE id = $1`, [id]);
  if (!batch) throw notFound('Import');
  const seen = (pid) => !given(pid) || !req || canSeePay(req, pid);
  const rows = (await qx(`SELECT ${ROW_COLS} FROM hr.import_rows WHERE batch_id = $1 ORDER BY row_no`, [id]))
    .map((row) => (req && restricted(req) && Array.isArray(row.candidates) ? { ...row, candidates: row.candidates.filter(seen) } : row))
    .filter((row) => seen(row.person_id));
  const ctx = await rowContext(qx, batch.month, rows);
  const [run] = await qx(`SELECT id, status FROM hr.runs WHERE month = $1`, [batch.month]);
  const names = await userNames(qx, [batch.uploaded_by, batch.applied_by]);
  const views = rows.map((row) => rowView(row, ctx));
  const duplicates = duplicatesOf(rows);
  const missing = missingOf(rows, ctx.people, batch.month).filter((p) => seen(p.id)).map(missingView);
  const live = liveRows(rows);
  return {
    batch: batchView(batch, names, run),
    rows: views,
    missing,
    duplicates,
    counts: {
      rows: rows.length,
      matched: live.filter((row) => given(row.person_id)).length,
      needs_decision: rows.filter(needsDecision).length,
      errors: live.filter((row) => hasError(row.issues)).length,
      warnings: views.filter((v) => v.decision !== 'ignore' && v.issues.some((i) => i.level === 'warn')).length,
      ignored: rows.length - live.length,
      duplicates: duplicates.length,
      missing: missing.length,
    },
    fields: FIELD_LIST,
  };
}

// ── POST /hr/imports — upload the month's sheet ─────────────────────────────

const upload = multer({
  storage: multer.memoryStorage(),
  // 4 MB is the real ceiling: Vercel refuses a body past about 4.5 MB before Express runs.
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 },
});
const uploadOne = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err) {
    return res.status(400).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? 'Files are capped at 4 MB: save the month\'s sheet on its own and upload that'
        : err.message,
    });
  }
  return next();
});

// An .xlsx file is a zip: it starts PK\x03\x04.
const isXlsx = (buf) => Buffer.isBuffer(buf) && buf.length >= 4
  && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

function duplicateFile(month, dup) {
  return fail(409, `This file was already uploaded for ${monthLabel(month)} on ${plantDateStr(new Date(dup.uploaded_at))}: `
    + 'open that upload instead', 'DUPLICATE_FILE', { batch_id: dup.id, uploaded_at: dup.uploaded_at, status: dup.status });
}

const sameFile = (qx, month, sha) => qx(
  `SELECT id, uploaded_at, status FROM hr.import_batches
    WHERE month = $1 AND file_sha256 = $2 AND status <> 'discarded' ORDER BY id LIMIT 1`, [month, sha]);

r.post('/hr/imports', requireHr('accounts'), uploadOne, async (req, res, next) => {
  try {
    if (!req.file) throw bad('No file received: attach the month\'s Excel sheet as "file"');
    const month = monthOf(optionalText(req.body?.month) ?? '');
    const buf = req.file.buffer;
    if (!isXlsx(buf)) throw bad('This is not an Excel workbook (.xlsx): save the sheet as .xlsx and upload that');
    const sha = createHash('sha256').update(buf).digest('hex');
    const fileName = (optionalText(req.file.originalname) ?? '').slice(0, 255) || null;

    const [run] = await q(`SELECT id, status FROM hr.runs WHERE month = $1`, [month]);
    if (run && run.status !== 'draft') throw runLocked(month, run.status);
    await refuseClosedMonth(q, month, 'imported');
    const [dup] = await sameFile(q, month, sha);
    if (dup) throw duplicateFile(month, dup);

    let sheets;
    try {
      ({ sheets } = await readWorkbook(buf));
    } catch (e) {
      throw bad(/too large to read/.test(String(e?.message))
        ? `${e.message} Delete the stray cells far from the data, or copy the month's table to a new workbook.`
        : 'This file could not be read as an Excel workbook (.xlsx). Open it in Excel, save it again as .xlsx and retry.');
    }
    const picked = pickSheet(sheets);
    if (!picked) {
      throw bad('No sheet in this workbook has a header row: one of its first 15 rows must name at least three '
        + 'known columns, such as NAME, CODE NO, OT, AB, MISC or ADVANCE');
    }
    const grid = sheets.find((s) => s.name === picked.name)?.grid ?? [];
    const auto = autoMap(picked.headers);
    const [saved] = await q(`SELECT field_map, blank_zero FROM hr.column_maps WHERE signature = $1`, [auto.signature]);
    const map = saved ? cleanMap(saved.field_map, picked.headers.length) : auto.map;
    const blankZero = saved ? cleanBlankZero(saved.blank_zero) : await defaultBlankZero(q);
    const extracted = extractRows(grid, picked.headerRow, map, { blankZero, daysInMonth: daysInMonthOf(month) });
    if (extracted.length > MAX_ROWS) {
      throw bad(`This sheet has ${extracted.length} rows below its header; a monthly payroll sheet has far fewer. `
        + 'Check that the right sheet was picked, or remove the rows that are not people');
    }

    const userId = userIdOf(req);
    let batchId;
    try {
      batchId = await tx(async (qc) => {
        const rows = matchAll(extracted, await matchIndex(qc));
        const [batch] = await qc(
          `INSERT INTO hr.import_batches (month, file_name, file_sha256, sheet, header_row, headers, signature,
                                          column_map, blank_zero, counts, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11)
           RETURNING id`,
          [month, fileName, sha, picked.name, picked.headerRow, jsonForPg(picked.headers), auto.signature,
            JSON.stringify(map), JSON.stringify(blankZero), JSON.stringify(countsOf(rows)), userId]);
        if (rows.length) await qc(INSERT_ROWS, [batch.id, jsonForPg(rows)]);
        await hrAudit(qc, req, 'import', batch.id, 'upload', {
          month, file_name: fileName, sheet: picked.name, rows: rows.length, map: saved ? 'saved' : 'automatic',
        });
        return batch.id;
      });
    } catch (e) {
      // Two uploads of one file at once: the unique index stops the second, which reads as the pre-check would.
      if (e?.code === '23505' && e.constraint === 'import_batches_month_file_uq') {
        const [raced] = await sameFile(q, month, sha);
        if (raced) throw duplicateFile(month, raced);
      }
      throw e;
    }
    res.json(await importPayload(q, batchId, req));
  } catch (e) { next(e); }
});

// ── Column maps ─────────────────────────────────────────────────────────────

// The maps the import remembers, by header signature. last_used is the latest upload with those headers.
r.get('/hr/column-maps', requireHr('viewer'), async (_req, res, next) => {
  try {
    res.json(await q(
      `SELECT m.id, m.signature, m.field_map AS map, m.blank_zero,
              coalesce((SELECT max(b.uploaded_at) FROM hr.import_batches b WHERE b.signature = m.signature), m.updated_at) AS last_used
         FROM hr.column_maps m
        ORDER BY last_used DESC, m.id`));
  } catch (e) { next(e); }
});

r.delete('/hr/column-maps/:id', requireHr('admin'), async (req, res, next) => {
  try {
    const id = idOf(req.params.id, 'Column map');
    await tx(async (qc, oc) => {
      const gone = await oc(`DELETE FROM hr.column_maps WHERE id = $1 RETURNING id, signature`, [id]);
      if (!gone) throw notFound('Column map');
      await hrAudit(qc, req, 'column_map', id, 'delete', { signature: gone.signature });
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── GET /hr/imports/:id ─────────────────────────────────────────────────────

r.get('/hr/imports/:id', requireHr('viewer'), async (req, res, next) => {
  try {
    res.json(await importPayload(q, idOf(req.params.id, 'Import'), req));
  } catch (e) { next(e); }
});

// ── PUT /hr/imports/:id/map — map the columns again ─────────────────────────

r.put('/hr/imports/:id/map', requireHr('accounts'), async (req, res, next) => {
  try {
    const id = idOf(req.params.id, 'Import');
    const body = bodyOf(req);
    if (!has(body, 'column_map')) throw bad('Send { column_map, blank_as_zero }');
    const userId = userIdOf(req);
    await tx(async (qc) => {
      const batch = await lockBatch(qc, id);
      if (batch.status !== 'parsed') {
        throw fail(409, batch.status === 'applied'
          ? 'This sheet has already been applied, so its columns can no longer be changed: upload a corrected file instead'
          : `This upload is ${batch.status}, so its columns can no longer be changed`, 'IMPORT_STATE');
      }
      const headers = Array.isArray(batch.headers) ? batch.headers : [];
      const map = mapOf(body.column_map, headers);
      const blankZero = has(body, 'blank_as_zero') ? blankZeroOf(body.blank_as_zero) : cleanBlankZero(batch.blank_zero);
      // The sheet again, from the rows the batch kept: each holds its whole raw row at its Excel row number.
      const stored = await qc(`SELECT row_no, raw FROM hr.import_rows WHERE batch_id = $1 ORDER BY row_no`, [id]);
      const grid = [];
      grid[batch.header_row] = headers;
      for (const s of stored) grid[s.row_no - 1] = Array.isArray(s.raw) ? s.raw : [];
      const extracted = extractRows(grid, batch.header_row, map, { blankZero, daysInMonth: daysInMonthOf(batch.month) });
      const rows = matchAll(extracted, await matchIndex(qc));
      // A parsed batch was never applied, so no run input points at its rows.
      await qc(`DELETE FROM hr.import_rows WHERE batch_id = $1`, [id]);
      if (rows.length) await qc(INSERT_ROWS, [id, jsonForPg(rows)]);
      await qc(
        `UPDATE hr.import_batches SET column_map = $2::jsonb, blank_zero = $3::jsonb, counts = $4::jsonb WHERE id = $1`,
        [id, JSON.stringify(map), JSON.stringify(blankZero), JSON.stringify(countsOf(rows))]);
      const [remembered] = await qc(UPSERT_COLUMN_MAP, [batch.signature, JSON.stringify(map), JSON.stringify(blankZero), userId]);
      await hrAudit(qc, req, 'import', id, 'map', {
        column_map: map, blank_zero: blankZero, rows: rows.length, column_map_id: remembered.id,
      });
    });
    res.json(await importPayload(q, id, req));
  } catch (e) { next(e); }
});

// ── PUT /hr/imports/:id/rows/:rowId — decide one row ────────────────────────

r.put('/hr/imports/:id/rows/:rowId', requireHr('accounts'), async (req, res, next) => {
  try {
    const batchId = idOf(req.params.id, 'Import');
    const rowId = idOf(req.params.rowId, 'Import row');
    const body = bodyOf(req);
    const pick = has(body, 'person_id') ? (body.person_id === null ? null : personIdOf(body.person_id, 'person_id')) : undefined;
    const decision = has(body, 'decision') ? (body.decision === null ? null : choiceOf(body.decision, ['include', 'ignore'], 'decision'))
      : undefined;
    const advanceMode = has(body, 'advance_mode') ? choiceOf(body.advance_mode, ['total', 'extra'], 'advance_mode') : undefined;
    if (has(body, 'save_alias') && typeof body.save_alias !== 'boolean') throw bad('save_alias must be true or false');
    const saveAlias = body.save_alias === true;
    if (pick === undefined && decision === undefined && advanceMode === undefined && !saveAlias) {
      throw bad('Send person_id, decision, save_alias or advance_mode');
    }
    if (typeof pick === 'number' && decision === 'ignore') throw bad('Pick a person or ignore the row, not both');
    if (typeof pick === 'number') assertPayVisible(req, pick);
    const userId = userIdOf(req);

    await tx(async (qc) => {
      if (saveAlias) await lockNames(qc);              // first, as every write of a spelling does (hr/names.js)
      await lockBatch(qc, batchId);
      const [row] = await qc(`SELECT ${ROW_COLS} FROM hr.import_rows WHERE id = $1 AND batch_id = $2 FOR UPDATE`, [rowId, batchId]);
      if (!row) throw notFound('Import row');
      if (given(row.person_id) && !canSeePay(req, row.person_id)) throw notFound('Import row');
      const next = {
        match: row.match, person_id: row.person_id, candidates: row.candidates, decision: row.decision,
        advance_mode: row.advance_mode,
      };
      if (typeof pick === 'number') {
        const [person] = await qc(`SELECT id FROM hr.people WHERE id = $1`, [pick]);
        if (!person) throw bad('That person does not exist');
        Object.assign(next, { match: 'manual', person_id: pick, decision: 'include' });
      } else if (pick === null) {
        // The pick taken back: the row is matched again, as the upload would match it now.
        const m = matchOne(row.fields, await matchIndex(qc));
        Object.assign(next, { match: m.status, person_id: m.person_id, candidates: m.candidates, decision: null });
      }
      if (decision !== undefined) {
        if (decision === 'include' && !given(next.person_id)) throw bad('Pick the person this row is for first');
        next.decision = decision;
      }
      if (advanceMode !== undefined) next.advance_mode = advanceMode;

      let alias = null;
      if (saveAlias) {
        if (!given(next.person_id)) throw bad('Pick the person this spelling belongs to first');
        const spelling = normName(row.fields?.name);
        if (!spelling) throw bad('This row has no name to remember');
        if (spelling.length > 120) throw bad('That spelling is too long to remember (at most 120 characters)');
        await assertAliasFree(qc, spelling);
        const [held] = await qc(
          `SELECT a.person_id, p.code, p.name FROM hr.person_aliases a JOIN hr.people p ON p.id = a.person_id
            WHERE a.alias_norm = $1`, [spelling]);
        if (held && held.person_id !== next.person_id) {
          throw fail(409, `${spelling} is already an approved spelling of ${held.name} (${held.code})`, 'ALIAS_EXISTS');
        }
        if (!held) {
          const [made] = await qc(
            `INSERT INTO hr.person_aliases (person_id, alias_norm, source, approved_by)
             VALUES ($1, $2, 'import', $3) RETURNING id`, [next.person_id, spelling, userId]);
          await hrAudit(qc, req, 'alias', made.id, 'create', {
            person_id: next.person_id, alias: spelling, batch_id: batchId, row_no: row.row_no,
          });
          alias = spelling;
        }
      }

      const decided = next.decision !== row.decision || next.person_id !== row.person_id;
      await qc(
        `UPDATE hr.import_rows
            SET match = $2, person_id = $3, candidates = $4::jsonb, decision = $5, advance_mode = $6,
                decided_by = CASE WHEN $7 THEN $8::integer ELSE decided_by END,
                decided_at = CASE WHEN $7 THEN now() ELSE decided_at END
          WHERE id = $1`,
        [rowId, next.match, next.person_id, JSON.stringify(next.candidates ?? []), next.decision, next.advance_mode,
          decided, userId]);
      await hrAudit(qc, req, 'import_row', rowId, 'decide', {
        batch_id: batchId, row_no: row.row_no,
        from: { match: row.match, person_id: row.person_id, decision: row.decision, advance_mode: row.advance_mode },
        to: { match: next.match, person_id: next.person_id, decision: next.decision, advance_mode: next.advance_mode },
        alias_saved: alias,
      });
    });

    const [batch] = await q(`SELECT month FROM hr.import_batches WHERE id = $1`, [batchId]);
    const [row] = await q(`SELECT ${ROW_COLS} FROM hr.import_rows WHERE id = $1`, [rowId]);
    res.json(rowView(row, await rowContext(q, batch.month, [row])));
  } catch (e) { next(e); }
});

// ── POST /hr/imports/:id/discard — an upload that will not be used ──────────

// A parsed upload of a month that is still open (no run, or a draft run) is set aside: status 'discarded', audited.
// It then no longer counts as the month's pending upload, its undecided rows stop counting, and the same file can be
// uploaded again (the duplicate-file index skips discarded batches). An applied or superseded upload is history and
// stays. Discarding a discarded upload again changes nothing.
r.post('/hr/imports/:id/discard', requireHr('accounts'), async (req, res, next) => {
  try {
    const id = idOf(req.params.id, 'Import');
    const body = bodyOf(req);
    const reason = textOf(body.reason, 'The reason', 500);

    await tx(async (qc) => {
      const [first] = await qc(`SELECT id, month FROM hr.import_batches WHERE id = $1`, [id]);
      if (!first) throw notFound('Import');
      // The run first (the lock order every run write keeps), then the batch.
      const [run] = await qc(`SELECT id, status FROM hr.runs WHERE month = $1 FOR UPDATE`, [first.month]);
      if (run && run.status !== 'draft') throw runLocked(first.month, run.status);
      const batch = await lockBatch(qc, id);
      if (batch.status === 'discarded') return;
      if (batch.status !== 'parsed') {
        throw fail(409, batch.status === 'applied'
          ? 'This sheet is already the month\'s inputs, so it cannot be discarded: upload a corrected file instead'
          : `This upload is ${batch.status}, so there is nothing to discard`, 'IMPORT_STATE');
      }
      await qc(`UPDATE hr.import_batches SET status = 'discarded' WHERE id = $1`, [id]);
      await hrAudit(qc, req, 'import', id, 'discard', { month: batch.month, file_name: batch.file_name, reason });
    });
    res.json(await importPayload(q, id, req));
  } catch (e) { next(e); }
});

// ── POST /hr/imports/:id/apply — the batch becomes the month's inputs ───────

const INPUT_COLUMNS = [
  ...INPUT_NUMBERS.map((c) => [c, 'numeric']),
  ['remarks', 'text'], ['paid_separately_note', 'text'], ['advance_mode', 'text'], ['include', 'boolean'],
  ['source_row_id', 'integer'],
];
// One statement for every person, in person order (so the people rows its foreign keys touch are locked in the
// order finaliseRun locks them).
const UPSERT_INPUTS = `
  INSERT INTO hr.run_inputs (run_id, person_id, ${INPUT_COLUMNS.map(([c]) => c).join(', ')}, source, updated_by, updated_at)
  SELECT $1::integer, x.person_id, ${INPUT_COLUMNS.map(([c]) => `x.${c}`).join(', ')}, $2::text, $3::integer, now()
    FROM jsonb_to_recordset($4::jsonb) AS x(person_id integer, ${INPUT_COLUMNS.map(([c, t]) => `${c} ${t}`).join(', ')})
   ORDER BY x.person_id
  ON CONFLICT (run_id, person_id) DO UPDATE SET
    ${INPUT_COLUMNS.map(([c]) => `${c} = EXCLUDED.${c}`).join(', ')},
    source = EXCLUDED.source, updated_by = EXCLUDED.updated_by, updated_at = now()
  RETURNING id, person_id`;

// What a sheet row gives run_inputs. A field the sheet does not have stays null: not given.
function inputFromRow(row) {
  const f = row.fields && typeof row.fields === 'object' ? row.fields : {};
  const input = {
    include: true,
    advance_mode: row.advance_mode === 'extra' ? 'extra' : 'total',
    source_row_id: row.id,
    remarks: typeof f.remarks === 'string' ? optionalText(f.remarks) : null,
    paid_separately_note: null,
  };
  for (const c of INPUT_NUMBERS) input[c] = typeof f[c] === 'string' && f[c] !== '' ? f[c] : null;
  return input;
}

// A missing person as chosen: included with nothing typed (no OT, no absences), or left out this month.
function blankInput(include) {
  const input = { include, advance_mode: 'total', source_row_id: null, remarks: null, paid_separately_note: null };
  for (const c of INPUT_NUMBERS) input[c] = null;
  return input;
}

function choicesOf(raw) {
  const out = new Map();
  if (raw === undefined || raw === null) return out;
  if (!Array.isArray(raw)) throw bad('missing must be a list of { person_id, choice }');
  if (raw.length > MAX_IDS) throw bad('missing lists too many people');
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw bad('Each missing entry is { person_id, choice }');
    out.set(personIdOf(item.person_id, 'missing'), choiceOf(item.choice, ['include', 'exclude'], 'choice'));
  }
  return out;
}

const rowNoOf = (rows, id) => rows.find((row) => row.id === id)?.row_no ?? 0;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

r.post('/hr/imports/:id/apply', requireHr('accounts'), async (req, res, next) => {
  try {
    const id = idOf(req.params.id, 'Import');
    const body = bodyOf(req);
    const choices = choicesOf(body.missing);
    const overwrite = new Set(idListOf(body.overwrite_manual, 'overwrite_manual') ?? []);
    const userId = userIdOf(req);

    const out = await tx(async (qc) => {
      const [first] = await qc(`SELECT id, month FROM hr.import_batches WHERE id = $1`, [id]);
      if (!first) throw notFound('Import');
      const { month } = first;
      // The run first (the lock order every run write keeps), then the batch.
      await ensureRun(qc, month, userId);
      const run = await lockRunOf(qc, month);
      if (run.status !== 'draft') throw runLocked(month, run.status);
      refuseLockedInputs(run, month);
      const batch = await lockBatch(qc, id);
      if (batch.status === 'discarded') throw fail(409, 'This upload was discarded', 'IMPORT_STATE');

      const rows = await qc(`SELECT ${ROW_COLS} FROM hr.import_rows WHERE batch_id = $1 ORDER BY row_no`, [id]);
      const people = await qc(PEOPLE_FOR_IMPORT, [`${month}-01`]);
      const live = liveRows(rows);
      const open = live.filter(needsDecision);
      const groups = findDuplicates(live.map((row) => ({ row_id: row.id, person_id: row.person_id })));
      const absent = missingOf(rows, people, month);
      // A person hidden from this login is not on its screen to decide: included with nothing typed.
      for (const p of absent) if (!choices.has(p.id) && !canSeePay(req, p.id)) choices.set(p.id, 'include');
      const unchosen = absent.filter((p) => !choices.has(p.id));
      // No hard blocker (owner, 2026-11-14: "remove the hard blocker"): what is not settled is left out and said so.
      //   a row still needing a decision      not applied (its person keeps what they had)
      //   one person on several rows          the first row applies, the others are left out
      //   a missing person nobody decided     not written: they stay "missing" on the run, to include or leave out there
      const openIds = new Set(open.map((row) => row.id));
      const dupLater = new Set(groups.flatMap((ids) => [...ids].sort((a, b) => rowNoOf(rows, a) - rowNoOf(rows, b)).slice(1)));
      const skippedRows = rows.filter((row) => openIds.has(row.id) || dupLater.has(row.id));
      const warnings = [];
      if (open.length) {
        warnings.push(`${plural(open.length, 'row')} still needing a decision ${open.length === 1 ? 'was' : 'were'} left out `
          + `(row ${listText(firstFew(open.map((row) => String(row.row_no))))}): decide ${open.length === 1 ? 'it' : 'them'} and apply again, or enter the figures by hand`);
      }
      if (dupLater.size) {
        warnings.push(`${groups.length === 1 ? 'One person was' : `${groups.length} people were`} on more than one row: the first row was used, `
          + `${plural(dupLater.size, 'later row')} left out`);
      }
      const visibleUnchosen = unchosen.filter((p) => canSeePay(req, p.id));
      if (visibleUnchosen.length) {
        warnings.push(`${listText(firstFew(visibleUnchosen.map((p) => `${p.name} (${p.code})`)))} `
          + `${visibleUnchosen.length === 1 ? 'is' : 'are'} not on the sheet and not decided yet: include or leave them out on the payroll`);
      }

      // What this batch says each person's inputs are.
      const wanted = new Map();
      for (const row of live) {
        if (!given(row.person_id) || openIds.has(row.id) || dupLater.has(row.id) || wanted.has(row.person_id)) continue;
        wanted.set(row.person_id, inputFromRow(row));
      }
      for (const p of absent) if (choices.has(p.id)) wanted.set(p.id, blankInput(choices.get(p.id) === 'include'));
      const notTouched = new Set([...skippedRows.map((row) => row.person_id), ...unchosen.map((p) => p.id)].filter(given));

      const existing = await qc(
        `SELECT i.person_id, i.source, i.updated_at, p.code, p.name
           FROM hr.run_inputs i JOIN hr.people p ON p.id = i.person_id
          WHERE i.run_id = $1
          ORDER BY i.person_id
            FOR UPDATE OF i`, [run.id]);
      const kept = existing.filter((e) => e.source === 'manual' && wanted.has(e.person_id) && !overwrite.has(e.person_id));
      const keptIds = new Set(kept.map((e) => e.person_id));
      const overwritten = existing.filter((e) => e.source === 'manual' && wanted.has(e.person_id) && overwrite.has(e.person_id))
        .map((e) => e.person_id);
      // Imported inputs this batch no longer gives: a person the corrected sheet dropped, a row now ignored.
      const stale = existing.filter((e) => e.source === 'import' && !wanted.has(e.person_id) && !notTouched.has(e.person_id))
        .map((e) => e.person_id);
      const write = [...wanted].filter(([personId]) => !keptIds.has(personId))
        .map(([personId, input]) => ({ person_id: personId, ...input }));

      if (stale.length) await qc(`DELETE FROM hr.run_inputs WHERE run_id = $1 AND person_id = ANY($2::int[])`, [run.id, stale]);
      if (write.length) await qc(UPSERT_INPUTS, [run.id, 'import', userId, jsonForPg(write)]);
      const superseded = await qc(
        `UPDATE hr.import_batches SET status = 'superseded'
          WHERE month = $1 AND status = 'applied' AND id <> $2 RETURNING id`, [month, id]);
      await qc(`UPDATE hr.import_batches SET status = 'applied', applied_by = $2, applied_at = now() WHERE id = $1`, [id, userId]);
      const { run: recalced, lines } = await recalcRun(qc, run);

      const included = write.filter((w) => w.include).length;
      await hrAudit(qc, req, 'import', id, 'apply', {
        month, run_id: run.id, applied: included, left_out: write.length - included, removed: stale,
        manual_kept: [...keptIds], manual_overwritten: overwritten, superseded: superseded.map((b) => b.id),
        lines: lines.length, skipped_rows: skippedRows.map((row) => row.row_no), undecided_missing: unchosen.map((p) => p.id),
      });
      // The counts a restricted login gets cover only the people it can see.
      const shown = write.filter((w) => canSeePay(req, w.person_id));
      const shownIn = shown.filter((w) => w.include).length;
      return {
        run: recalced, applied: shownIn, excluded: shown.length - shownIn,
        removed: stale.filter((pid) => canSeePay(req, pid)).length, kept, warnings,
      };
    });

    res.json({
      run: await runView(q, out.run, req),
      applied: out.applied,
      excluded: out.excluded,
      removed: out.removed,
      manual_edits_kept: out.kept.map((e) => ({ person_id: e.person_id, code: e.code, name: e.name, updated_at: e.updated_at })),
      ...(out.warnings.length ? { warning: out.warnings.join('. '), warnings: out.warnings } : {}),
    });
  } catch (e) { next(e); }
});

// ── GET /hr/runs, GET /hr/runs/:month ───────────────────────────────────────

r.get('/hr/runs', requireHr('viewer'), async (req, res, next) => {
  try {
    const ex = hiddenIds(req);
    const runs = await q(
      `SELECT r.*,
              (SELECT count(*)::int FROM hr.run_lines l WHERE l.run_id = r.id AND l.person_id <> ALL($1::int[])) AS line_count,
              (SELECT count(*)::int FROM hr.run_lines l WHERE l.run_id = r.id AND l.payment_status = 'paid'
                 AND l.person_id <> ALL($1::int[])) AS paid_count
         FROM hr.runs r
        ORDER BY r.month DESC`, [ex]);
    const names = await userNames(q, runs.flatMap((run) => RUN_BY.map((k) => run[k])));
    const out = runs.map((run) => runWithNames(run, names));
    if (restricted(req)) for (const run of out) run.totals = await totalsOf(q, run.id, { exclude: ex });
    res.json(out);
  } catch (e) { next(e); }
});

// ── GET /hr/reports/monthly — the month-wise payment schedule (hr/monthly-report.js) ──
// Viewer and up, like every report. Read live each time: a month's figures follow its approvals and payments.
r.get('/hr/reports/monthly', requireHr('viewer'), async (req, res, next) => {
  try {
    res.json(await monthlySchedule(q, { exclude: hiddenIds(req) }));
  } catch (e) { next(e); }
});

// ── GET /hr/reports/pending-pay?months=3 — salary still unpaid, person by person, over the last N months ──
// Owner's request 2026-11-12: "look at an employee's pending salary from the past 2 or 3 months". Every line of a
// submitted, approved or finalised month (a draft's amounts are not fixed yet) with something to pay that is not
// marked paid — unpaid, on hold, failed or reversed — in the N calendar months up to this month (months=all: every
// month). One row per line, with the person's own totals alongside so the screen can show either view. Viewer and
// up; a restricted login does not see its hidden people.
r.get('/hr/reports/pending-pay', requireHr('viewer'), async (req, res, next) => {
  try {
    const raw = String(req.query?.months ?? '3').trim().toLowerCase();
    const all = raw === 'all';
    const n = all ? null : Number(raw);
    if (!all && (!Number.isInteger(n) || n < 1 || n > 60)) throw bad('months is a whole number from 1 to 60, or all');
    const askedTo = req.query?.to ? monthOf(String(req.query.to)) : null;   // ?to=YYYY-MM: N months up to that one
    const now = askedTo ?? plantDateStr().slice(0, 7);
    let from = null;
    if (!all) {
      const [y, m] = now.split('-').map(Number);
      const k = y * 12 + (m - 1) - (n - 1);
      from = `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
    }
    const ex = hiddenIds(req);
    const rows = await q(
      `SELECT l.person_id, r.month, r.status AS run_status, l.pay_channel, l.payable::text AS payable,
              l.payment_status, l.approval_status, l.hold_reason,
              p.code, coalesce(p.display_name, p.name) AS name, p.department, p.status AS person_status
         FROM hr.run_lines l
         JOIN hr.runs r ON r.id = l.run_id
         JOIN hr.people p ON p.id = l.person_id
        WHERE r.status IN ('submitted', 'approved', 'finalised')
          AND l.payment_status <> 'paid' AND l.payable > 0
          AND ($1::text IS NULL OR r.month >= $1) AND r.month <= $2
          AND l.person_id <> ALL($3::int[])
        ORDER BY p.name, r.month`, [from, now, ex]);
    const byPerson = new Map();
    for (const l of rows) {
      const k = l.person_id;
      if (!byPerson.has(k)) {
        byPerson.set(k, { person_id: k, code: l.code, name: l.name, department: l.department, person_status: l.person_status,
          pay_channel: l.pay_channel, months: [], total: 0n, oldest: l.month, on_hold: 0n });
      }
      const p = byPerson.get(k);
      const due = paiseOf(l.payable) ?? 0n;
      p.months.push({ month: l.month, run_status: l.run_status, payable: l.payable, payment_status: l.payment_status,
        approval_status: l.approval_status, hold_reason: l.hold_reason });
      p.total += due;
      if (l.payment_status === 'on_hold') p.on_hold += due;
      p.pay_channel = l.pay_channel ?? p.pay_channel;
    }
    const people = [...byPerson.values()].map((p) => ({ ...p, total: fmtPaise(p.total), on_hold: fmtPaise(p.on_hold), month_count: p.months.length }));
    const total = rows.reduce((t, l) => t + (paiseOf(l.payable) ?? 0n), 0n);
    res.json({ from, to: now, months: all ? 'all' : n, people, lines: rows, total: fmtPaise(total) });
  } catch (e) { next(e); }
});

// Counts of the run's flags: lines with at least one flag of each level, and each code with its level and count.
function flagsSummary(lines) {
  const out = { lines: lines.length, block: 0, warn: 0, info: 0, codes: [] };
  const codes = new Map();
  for (const line of lines) {
    const flags = Array.isArray(line.flags) ? line.flags : [];
    for (const level of ['block', 'warn', 'info']) if (flags.some((f) => f?.level === level)) out[level] += 1;
    for (const f of flags) {
      if (!f?.code) continue;
      if (!codes.has(f.code)) codes.set(f.code, { code: f.code, level: f.level, count: 0 });
      codes.get(f.code).count += 1;
    }
  }
  const rank = { block: 0, warn: 1, info: 2 };
  out.codes = [...codes.values()].sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3) || (a.code < b.code ? -1 : 1));
  return out;
}

// A paid line's batch (number and who made it) and, for a line paid on its own (no batch), who marked it paid.
const LINE_SELECT = `
  SELECT l.*, l.paid_on::text AS paid_on, p.code, p.name, p.display_name, p.department, p.designation, p.status AS person_status,
         c.label AS pay_channel_label, b.batch_no AS payment_batch_no, b.created_by AS paid_by,
         coalesce(bu.name, pa.user_name) AS paid_by_name
    FROM hr.run_lines l
    JOIN hr.people p ON p.id = l.person_id
    LEFT JOIN hr.pay_channels c ON c.code = l.pay_channel
    LEFT JOIN hr.payment_batches b ON b.id = l.payment_batch_id
    LEFT JOIN public.users bu ON bu.id = b.created_by
    LEFT JOIN LATERAL (
      SELECT a.user_name FROM hr.audit_log a
       WHERE a.entity = 'run_line' AND a.entity_id = l.id::text AND a.detail->>'to' = 'paid'
       ORDER BY a.id DESC LIMIT 1) pa ON l.payment_status = 'paid' AND l.payment_batch_id IS NULL`;
// What payment_totals reads.
const TOTALS_SELECT = `SELECT payment_status, approval_status, pay_channel, payable::text AS payable, paid_amount::text AS paid_amount
  FROM hr.run_lines WHERE run_id = $1 AND person_id <> ALL($2::int[]) ORDER BY person_id`;
const INPUT_SELECT = `
  SELECT i.*, p.code, p.name, p.display_name
    FROM hr.run_inputs i
    JOIN hr.people p ON p.id = i.person_id`;

// The month's latest upload that is parsed but not applied (nor discarded), with how many of its rows still need a
// decision (the rows the review screen counts as needs_decision), or null. `parsed_uploads` says how many such
// uploads the month has in all, so an older forgotten one is not hidden behind the latest.
// exclude: people hidden from a restricted login, left out of the unresolved count.
async function pendingImportOf(qx, imports, exclude = []) {
  const parsed = imports.filter((b) => b.status === 'parsed');
  const latest = parsed[0];                                   // imports are newest first
  if (!latest) return null;
  const [{ unresolved }] = await qx(
    `SELECT count(*)::int AS unresolved
       FROM hr.import_rows ir
      WHERE ir.batch_id = $1
        AND ir.decision IS DISTINCT FROM 'ignore'
        AND (ir.person_id IS NULL OR ir.person_id <> ALL($3::int[]))
        AND (ir.match = ANY($2::text[])
             OR (jsonb_typeof(ir.issues) = 'array'
                 AND EXISTS (SELECT 1 FROM jsonb_array_elements(ir.issues) e WHERE e->>'level' = 'error')))`,
    [latest.id, [...UNRESOLVED], exclude]);
  return {
    batch_id: latest.id,
    file_name: latest.file_name,
    uploaded_at: latest.uploaded_at,
    uploaded_by: latest.uploaded_by,
    uploaded_by_name: latest.uploaded_by_name,
    unresolved,
    parsed_uploads: parsed.length,
  };
}

// ── Carried forward from the month before (owner's request 2026-11-05) ─────
// A person whose pay fell short last month (the cap trimmed a recovery: unrecovered advance / loan instalments /
// other deductions) carries that into this month: the unrecovered advance stays in the advance balance and is
// recovered here, a loan instalment stays on the loan. Read from the previous month's run lines, whatever their
// status — `final` says whether that month is finalised (only then is the advance in the balance this month reads).
// Listed even when this month has no run or upload yet. A restricted login's hidden people are left out.
export async function carriedInto(qx, month, exclude = []) {
  const [y, m] = month.split('-').map(Number);
  const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
  const rows = await qx(
    `SELECT l.person_id, p.code, p.name, p.department, r.month AS from_month, r.status AS from_status,
            coalesce((l.unrecovered->>'advance')::numeric, 0)::text AS advance,
            coalesce((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(l.unrecovered->'loans') = 'array' THEN l.unrecovered->'loans' ELSE '[]'::jsonb END) x), 0)::text AS loans,
            coalesce((l.unrecovered->>'other')::numeric, 0)::text AS other,
            l.net_before_cap::text AS net_before_cap, l.carried_advance::text AS carried_advance,
            l.advance_recovery::text AS advance_recovery, l.advance_given::text AS advance_given_line, l.loan_recoveries,
            l.unrecovered AS unrecovered_raw
       FROM hr.run_lines l
       JOIN hr.runs r ON r.id = l.run_id
       JOIN hr.people p ON p.id = l.person_id
      WHERE r.month = $1 AND l.person_id <> ALL($2::int[])
        AND (coalesce((l.unrecovered->>'advance')::numeric, 0) > 0 OR coalesce((l.unrecovered->>'other')::numeric, 0) > 0
             OR jsonb_array_length(CASE WHEN jsonb_typeof(l.unrecovered->'loans') = 'array' THEN l.unrecovered->'loans' ELSE '[]'::jsonb END) > 0)
      ORDER BY lower(p.name), p.id`, [prev, exclude]);
  if (!rows.length) return [];
  // Only what is STILL owed is carried (owner, 2026-11-17: "if we are able to make some sort of recovery from someone
  // else, it should not be carried forward"). A shortfall recovered since — by a main account, a cash repayment, a
  // waiver, a prepayment, any reduction on the ledgers — is not carried again. Still owed = the balance as at the end
  // of last month with every reduction counted, less last month's own payroll recovery while that month is not yet
  // finalised (not posted yet), plus what payroll of this month and later has posted (that is this carry being
  // recovered, not a reason to stop showing it).
  const ids = [...new Set(rows.map((r) => r.person_id))];
  const advNow = await advanceBalances(qx, ids, prev);
  const loanNow = await loanPositions(qx, ids, prev, prev);
  const laterAdv = new Map((await qx(
    `SELECT t.person_id, sum(t.amount)::text AS amount FROM hr.advance_txns t JOIN hr.runs r ON r.id = t.run_id
      WHERE t.person_id = ANY($1::int[]) AND t.kind = 'recovered' AND r.month >= $2 GROUP BY t.person_id`, [ids, month]))
    .map((x) => [x.person_id, toPaise(rat(x.amount))]));
  const laterLoan = new Map((await qx(
    `SELECT t.loan_id, sum(t.principal_amount)::text AS amount FROM hr.loan_txns t JOIN hr.runs r ON r.id = t.run_id
      WHERE t.kind = 'payroll_recovery' AND r.month >= $2
        AND t.loan_id IN (SELECT id FROM hr.loans WHERE person_id = ANY($1::int[])) GROUP BY t.loan_id`, [ids, month]))
    .map((x) => [x.loan_id, toPaise(rat(x.amount))]));
  const P = (v) => toPaise(rat(v ?? '0'));
  const clamp = (v, cap) => (v < 0n ? 0n : v > cap ? cap : v);
  return rows.map((r) => {
    const final = r.from_status === 'finalised';
    // Not finalised yet, last month's own postings are still to come: its sheet advance adds, its recovery takes off.
    const advStill = P(advNow.get(r.person_id)) + (laterAdv.get(r.person_id) ?? 0n)
      + (final ? 0n : P(r.advance_given_line) - P(r.advance_recovery));
    const advance = clamp(advStill, P(r.advance));
    const own = new Map((Array.isArray(r.loan_recoveries) ? r.loan_recoveries : []).map((x) => [x.loan_id, P(x.amount)]));
    const out = new Map((loanNow.get(r.person_id) ?? []).map((x) => [x.loan_id, P(x.outstanding)]));
    let loans = 0n;
    for (const l of Array.isArray(r.unrecovered_raw?.loans) ? r.unrecovered_raw.loans : []) {
      const still = (out.get(l.loan_id) ?? 0n) + (laterLoan.get(l.loan_id) ?? 0n) - (final ? 0n : (own.get(l.loan_id) ?? 0n));
      loans += clamp(still, P(l.amount));
    }
    const other = P(r.other);
    const { advance_recovery: _a, advance_given_line: _g, loan_recoveries: _l, unrecovered_raw: _u, ...rest } = r;
    return {
      ...rest,
      amount: fmtPaise(advance + loans + other),
      advance: fmtPaise(advance), loans: fmtPaise(loans), other: fmtPaise(other),
      recovered_since: fmtPaise(P(r.advance) - advance + P(r.loans) - loans),
      final,
    };
  }).filter((r) => toPaise(rat(r.amount)) > 0n);
}

// The month as GET /hr/runs/:month answers it (also the answer of bulk entry, lock and unlock).
async function runResponse(req, res, next) {
  try {
    const month = monthOf(req.params.month);
    const [run] = await q(`SELECT * FROM hr.runs WHERE month = $1`, [month]);
    const imports = await q(
      `SELECT id, file_name, status, uploaded_by, uploaded_at, applied_by, applied_at, counts
         FROM hr.import_batches WHERE month = $1 ORDER BY id DESC`, [month]);
    const importNames = await userNames(q, imports.flatMap((b) => [b.uploaded_by, b.applied_by]));
    const importViews = imports.map((b) => ({
      ...b,
      uploaded_by_name: given(b.uploaded_by) ? importNames.get(b.uploaded_by) ?? null : null,
      applied_by_name: given(b.applied_by) ? importNames.get(b.applied_by) ?? null : null,
    }));
    const pendingImport = await pendingImportOf(q, importViews, hiddenIds(req));
    // A restricted login (hr/privacy.js): no upload list (a sheet has everyone on it) — but the month's pending upload,
    // so it can pick its import up again (2026-11-14; its review hides hidden people) — hidden people out of every list
    // and total, and the people whose pay is hidden named in pay_hidden_people.
    const ex = hiddenIds(req);
    const limited = restricted(req);
    if (limited) { importViews.length = 0; }
    if (!run) {
      return res.json({
        run: null, lines: [], inputs: [], payment_totals: paymentTotals([]), flags_summary: flagsSummary([]),
        missing: await peopleWithoutInputs(q, null, month), imports: importViews, pending_import: pendingImport,
        ...(limited ? { pay_hidden_people: [] } : {}),
        carried_forward: await carriedInto(q, month, ex),
        month_advances: await monthAdvances(q, null, month, ex),
      });
    }
    const found = await q(`${LINE_SELECT} WHERE l.run_id = $1 AND l.person_id <> ALL($2::int[]) ORDER BY l.person_id`, [run.id, ex]);
    const names = await userNames(q, found.flatMap((l) => [l.held_by, l.approved_by]));
    const bf = await advanceBroughtForward(q, run, found);
    const lines = found.map((l) => ({
      ...l,
      advance_brought_forward: bf.get(l.person_id)?.brought_forward ?? null,
      advance_given_all: bf.get(l.person_id)?.given ?? null,
      advance_covered_by_main: bf.get(l.person_id)?.covered_by_main ?? null,
      held_by_name: given(l.held_by) ? names.get(l.held_by) ?? null : null,
      approved_by_name: given(l.approved_by) ? names.get(l.approved_by) ?? null : null,
    }));
    const inputs = await q(`${INPUT_SELECT} WHERE i.run_id = $1 AND i.person_id <> ALL($2::int[]) ORDER BY i.person_id`, [run.id, ex]);
    const payHidden = limited
      ? (await q(`SELECT p.id, p.code, p.name, p.department FROM hr.run_lines l JOIN hr.people p ON p.id = l.person_id
                   WHERE l.run_id = $1 AND l.person_id = ANY($2::int[]) ORDER BY lower(p.name)`, [run.id, ex]))
        .filter((p) => canSeePerson(req, p.id))
      : null;
    res.json({
      ...(limited ? { pay_hidden_people: payHidden } : {}),
      run: await runView(q, run, req),
      lines,
      inputs,
      payment_totals: paymentTotals(await q(TOTALS_SELECT, [run.id, hiddenIds(req)])),
      flags_summary: flagsSummary(lines),
      missing: await peopleWithoutInputs(q, run.id, month),
      imports: importViews,
      pending_import: pendingImport,
      line_changes: await changesOfRun(q, run.id, ex),
      carried_forward: await carriedInto(q, month, ex),
      month_advances: await monthAdvances(q, run.id, month, ex),
    });
  } catch (e) { next(e); }
}
r.get('/hr/runs/:month', requireHr('viewer'), runResponse);

// ── PUT /hr/runs/:month/inputs/:personId — inputs typed by hand ─────────────

// Only the fields sent change; null clears one. At least one must be sent.
function inputPatchOf(body) {
  const patch = {};
  for (const c of INPUT_QTY) if (has(body, c)) patch[c] = amountOf(body[c], INPUT_LABELS[c], 4);
  for (const c of INPUT_MONEY) if (has(body, c)) patch[c] = amountOf(body[c], INPUT_LABELS[c], 2);
  for (const [c, max] of Object.entries(INPUT_TEXT)) if (has(body, c)) patch[c] = textOf(body[c], INPUT_LABELS[c], max);
  if (has(body, 'advance_mode') && body.advance_mode !== null) {
    patch.advance_mode = choiceOf(body.advance_mode, ['total', 'extra'], 'advance_mode');
  }
  if (has(body, 'include') && body.include !== null) {
    if (typeof body.include !== 'boolean') throw bad('include must be true or false');
    patch.include = body.include;
  }
  if (!Object.keys(patch).length) throw bad('Send at least one input to change');
  return patch;
}

const INPUT_EXACT = `${INPUT_NUMBERS.map((c) => `${c}::text AS ${c}`).join(', ')}, remarks, paid_separately_note,
  advance_mode, include, source, source_row_id`;

// The fields that differ, before → after (numbers compared exactly: '10' and '10.0000' are the same).
function inputChanges(before, after) {
  const changes = {};
  const same = (a, b, numeric) => {
    if (!given(a) || !given(b)) return !given(a) && !given(b);
    return numeric ? cmp(rat(a), rat(b)) === 0 : a === b;
  };
  for (const c of INPUT_NUMBERS) {
    if (!same(before?.[c] ?? null, after[c] ?? null, true)) changes[c] = { from: before?.[c] ?? null, to: after[c] ?? null };
  }
  for (const c of ['remarks', 'paid_separately_note', 'advance_mode', 'include']) {
    const from = before ? before[c] ?? null : null;
    if (!same(from, after[c] ?? null, false)) changes[c] = { from, to: after[c] ?? null };
  }
  return changes;
}

// A stored (or patched) input as UPSERT_INPUTS takes it.
function inputRowOf(personId, from) {
  const row = { person_id: personId, source_row_id: from.source_row_id ?? null, advance_mode: from.advance_mode ?? 'total',
    include: from.include !== false, remarks: from.remarks ?? null, paid_separately_note: from.paid_separately_note ?? null };
  for (const c of INPUT_NUMBERS) row[c] = from[c] ?? null;
  return row;
}

// ── One person sent back, not the whole month (owner's request 2026-12-16; hr/line-changes.js) ──────────────
// POST …/lines/:personId/send-back {reason} and …/send-back/cancel: accounts and up, a submitted or approved month. The
// correction itself is the ordinary PUT …/inputs/:personId. GET /hr/line-changes is what the bell shows: the changes
// waiting (to an HR admin) and the answers to one's own. POST /hr/line-changes/:id/decide {action, note?}: HR admin.
r.post('/hr/runs/:month/lines/:personId/send-back', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const personId = idOf(req.params.personId, 'Person');
    assertPayVisible(req, personId);
    const reason = textOf(bodyOf(req).reason, 'The reason', 400);
    if (!reason) throw bad('Say why this person is being sent back: the reason is kept with the change');
    res.json(await tx(async (qc) => {
      const run = await lockRunOf(qc, month);
      await refuseClosedMonth(qc, month, 'corrected');
      const [before] = await qc(
        `SELECT id, ${INPUT_EXACT} FROM hr.run_inputs WHERE run_id = $1 AND person_id = $2 FOR UPDATE`, [run.id, personId]);
      if (!before) throw fail(404, `This person is not in ${monthLabel(month)}`);
      const change = await sendBackLine(qc, req, { run, personId, reason, before: { ...inputRowOf(personId, before), source: before.source } });
      return { id: change.id, person_id: personId, status: change.status };
    }));
  } catch (e) { next(e); }
});

// The ticked people sent back together (owner, 2026-12-16): POST …/lines/send-back {person_ids, reason}. One transaction; someone
// who cannot be (already paid, already sent back or waiting, not in the month) is left as they are and listed in `skipped`.
r.post('/hr/runs/:month/lines/send-back', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const ids = idListOf(body.person_ids, 'person_ids');
    if (!ids || !ids.length) throw bad('Choose at least one person');
    assertPayVisible(req, ids);
    const reason = textOf(body.reason, 'The reason', 400);
    if (!reason) throw bad('Say why they are being sent back: the reason is kept with each change');
    res.json(await tx(async (qc) => {
      const run = await lockRunOf(qc, month);
      await refuseClosedMonth(qc, month, 'corrected');
      const inputs = new Map((await qc(
        `SELECT id, person_id, ${INPUT_EXACT} FROM hr.run_inputs WHERE run_id = $1 AND person_id = ANY($2::int[]) ORDER BY person_id FOR UPDATE`,
        [run.id, ids])).map((i) => [i.person_id, i]));
      const changed = [];
      const skipped = [];
      for (const personId of ids) {
        const before = inputs.get(personId);
        if (!before) { skipped.push({ person_id: personId, reason: `Not in ${monthLabel(month)}` }); continue; }
        try {
          await sendBackLine(qc, req, { run, personId, reason, before: { ...inputRowOf(personId, before), source: before.source } });
          changed.push(personId);
        } catch (e) {                          // both are refused before anything is written for the person
          if (e.body?.code !== 'LINE_PAID' && e.body?.code !== 'LINE_CHANGE_LIVE') throw e;
          skipped.push({ person_id: personId, reason: e.message });
        }
      }
      return { changed, skipped };
    }));
  } catch (e) { next(e); }
});

r.post('/hr/runs/:month/lines/:personId/send-back/cancel', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const personId = idOf(req.params.personId, 'Person');
    assertPayVisible(req, personId);
    res.json(await tx(async (qc) => {
      const run = await lockRunOf(qc, month);
      const change = await liveChange(qc, run.id, personId);
      if (!change) throw fail(409, 'This person is not sent back', 'LINE_CHANGE_STATE');
      const done = await cancelSendBack(qc, req, { run, change });
      return { id: done.id, person_id: personId, status: done.status };
    }));
  } catch (e) { next(e); }
});

r.get('/hr/line-changes', requireHr('viewer'), async (req, res, next) => {
  try {
    const decide = canDecide(req);
    res.json({
      can_decide: decide,
      pending: decide ? await pendingChanges(q, hiddenIds(req)) : [],
      decided: await decidedForMe(q, userIdOf(req), hiddenIds(req)),
    });
  } catch (e) { next(e); }
});

r.post('/hr/line-changes/:id/decide', requireHr('admin'), async (req, res, next) => {
  try {
    const id = idOf(req.params.id, 'Change');
    const body = bodyOf(req);
    const action = choiceOf(body.action, ['approve', 'reject'], 'action');
    const note = textOf(body.note, 'The note', 400);
    res.json(await tx(async (qc) => {
      const [at] = await qc(`SELECT r.month FROM hr.line_changes c JOIN hr.runs r ON r.id = c.run_id WHERE c.id = $1`, [id]);
      if (!at) throw notFound('Change');
      const run = await lockRunOf(qc, at.month);             // the run first, as every run write does
      const [change] = await qc(`SELECT * FROM hr.line_changes WHERE id = $1 FOR UPDATE`, [id]);
      const done = await decideLineChange(qc, req, {
        run, change, action, note,
        restore: () => qc(UPSERT_INPUTS, [run.id, change.before.source ?? 'manual', userIdOf(req), jsonForPg([inputRowOf(change.person_id, change.before)])]),
      });
      return { id, person_id: change.person_id, month: run.month, status: done.status };
    }));
  } catch (e) { next(e); }
});

// The entry sheet's routes are open to accounts too (owner, 2026-11-14), never for a person hidden from the login.
r.put('/hr/runs/:month/inputs/:personId', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const personId = idOf(req.params.personId, 'Person');
    assertPayVisible(req, personId);
    const body = bodyOf(req);
    const reason = textOf(body.reason, 'The reason', 500);
    if (!reason) throw bad('Say why the inputs are being changed: the reason is kept with the change');
    const patch = inputPatchOf(body);
    const userId = userIdOf(req);

    const runId = await tx(async (qc) => {
      const [person] = await qc(`SELECT id FROM hr.people WHERE id = $1`, [personId]);
      if (!person) throw notFound('Person');
      await ensureRun(qc, month, userId);
      const run = await lockRunOf(qc, month);
      // A draft or a SUBMITTED month (owner's request 2026-11-04: one person's inputs are fixed without sending the
      // whole month back). In a submitted month only this person's line is worked out again, under the frozen
      // policy, and their approval for payment — if given — is undone, since the amount it approved has moved.
      // A person sent back on their own (2026-12-16, hr/line-changes.js) is corrected in a submitted or approved month.
      const change = run.status === 'submitted' || run.status === 'approved' ? await liveChange(qc, run.id, personId) : null;
      if (change) {
        const [cur] = await qc(
          `SELECT id, ${INPUT_EXACT} FROM hr.run_inputs WHERE run_id = $1 AND person_id = $2 FOR UPDATE`, [run.id, personId]);
        if (!cur) throw notFound('Person');
        const row = inputRowOf(personId, { ...cur, ...patch });
        await saveReopened(qc, req, {
          run, change, after: row, changes: inputChanges(change.before, row), reason,
          write: () => qc(UPSERT_INPUTS, [run.id, 'manual', userId, jsonForPg([row])]),
        });
        return run.id;
      }
      const submitted = run.status === 'submitted';
      if (run.status !== 'draft' && !submitted) throw runLocked(month, run.status);
      refuseLockedInputs(run, month);
      if (submitted) {
        const [paidLine] = await qc(
          `SELECT 1 FROM hr.run_lines WHERE run_id = $1 AND person_id = $2 AND payment_status = 'paid'`, [run.id, personId]);
        if (paidLine) {
          throw fail(409, `Already marked paid in ${monthLabel(month)}: mark the line unpaid before changing the inputs, `
            + 'so the amount paid and the amount worked out stay the same', 'LINE_PAID');
        }
      }
      // A change that moves a submitted month, or a later open one, needs a remark (hr/runs.js applyWithImpact).
      const impactRemark = textOf(body.impact_remark, 'The remark', 500);
      return (await applyWithImpact(qc, req, { personIds: [personId], month, remark: impactRemark, what: 'Changing the inputs' }, async () => {
      const [before] = await qc(
        `SELECT id, ${INPUT_EXACT} FROM hr.run_inputs WHERE run_id = $1 AND person_id = $2 FOR UPDATE`, [run.id, personId]);
      const start = before ?? { ...blankInput(true) };
      const after = { ...start, ...patch };
      const row = { person_id: personId, source_row_id: before?.source_row_id ?? null, advance_mode: after.advance_mode ?? 'total',
        include: after.include !== false, remarks: after.remarks ?? null, paid_separately_note: after.paid_separately_note ?? null };
      for (const c of INPUT_NUMBERS) row[c] = after[c] ?? null;
      const [saved] = await qc(UPSERT_INPUTS, [run.id, 'manual', userId, jsonForPg([row])]);
      let undone = null;
      if (submitted) {
        [undone] = await qc(
          `SELECT id, approved_by, approved_at, approval_note FROM hr.run_lines
            WHERE run_id = $1 AND person_id = $2 AND approval_status = 'approved' FOR UPDATE`, [run.id, personId]);
      }
      await recalcRun(qc, run, { personIds: [personId], submitted });
      await hrAudit(qc, req, 'run_input', saved.id, before ? 'edit' : 'create', {
        month, run_id: run.id, person_id: personId, reason, was: before ? before.source : null, changes: inputChanges(before, row),
        ...(submitted ? { run_status: 'submitted' } : {}),
      });
      if (undone) {
        const why = `Inputs changed after approval: ${reason}`.slice(0, 500);
        await qc(
          `UPDATE hr.run_lines SET approval_status = 'unapproved', approved_by = NULL, approved_at = NULL, approval_note = $2
            WHERE id = $1`, [undone.id, why]);
        await hrAudit(qc, req, 'run_line', undone.id, 'unapprove', {
          month, run_id: run.id, person_id: personId, from: 'approved', to: 'unapproved', reason: why, via: 'input-edit',
          was: { approved_by: undone.approved_by, approved_at: undone.approved_at, approval_note: undone.approval_note },
        });
      }
      return run.id;
      })).result;
    });

    const [line] = await q(`${LINE_SELECT} WHERE l.run_id = $1 AND l.person_id = $2`, [runId, personId]);
    const [input] = await q(`${INPUT_SELECT} WHERE i.run_id = $1 AND i.person_id = $2`, [runId, personId]);
    res.json({ line: line ?? null, input: input ?? null });
  } catch (e) { next(e); }
});

// ── PUT /hr/runs/:month/inputs — many people's inputs typed by hand at once (2026-11-14) ──────────────────────
// "When we come to a new payroll month we should have the list of employees, so that if there is no sheet we can take
// manual entries in bulk, or edit them." { rows: [{ person_id, …fields }], reason? }. Operator, a DRAFT month (the
// month is started here when it has no run yet), not locked. Each row changes only the fields it sends, as the
// one-person route does; a person with no inputs yet starts from a blank row and joins the month. One recalculation
// for the people sent; one audit row per input that changed. Answers the month as GET /hr/runs/:month does.
r.put('/hr/runs/:month/inputs', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const reason = textOf(body.reason, 'The reason', 500) || 'Entered by hand';
    if (!Array.isArray(body.rows) || !body.rows.length) throw bad('Send at least one person\'s inputs');
    if (body.rows.length > 2000) throw bad('Too many rows at once');
    const wanted = new Map();
    for (const raw of body.rows) {
      const personId = personIdOf(raw?.person_id, 'person_id');
      if (wanted.has(personId)) throw bad('A person appears twice in the rows');
      const { person_id: _ignored, ...fields } = raw;
      wanted.set(personId, inputPatchOf(fields));
    }
    const ids = [...wanted.keys()].sort((a, b) => a - b);
    assertPayVisible(req, ids);
    const userId = userIdOf(req);

    await tx(async (qc) => {
      const found = await qc(`SELECT id FROM hr.people WHERE id = ANY($1::int[])`, [ids]);
      if (found.length !== ids.length) throw notFound('Person');
      await ensureRun(qc, month, userId);
      const run = await lockRunOf(qc, month);
      if (run.status !== 'draft') throw runLocked(month, run.status);
      refuseLockedInputs(run, month);
      const before = new Map((await qc(
        `SELECT id, person_id, ${INPUT_EXACT} FROM hr.run_inputs WHERE run_id = $1 AND person_id = ANY($2::int[])
          ORDER BY person_id FOR UPDATE`, [run.id, ids])).map((b) => [b.person_id, b]));
      const rows = [];
      for (const personId of ids) {
        const was = before.get(personId);
        const after = { ...(was ?? blankInput(true)), ...wanted.get(personId) };
        const row = { person_id: personId, source_row_id: was?.source_row_id ?? null, advance_mode: after.advance_mode ?? 'total',
          include: after.include !== false, remarks: after.remarks ?? null, paid_separately_note: after.paid_separately_note ?? null };
        for (const c of INPUT_NUMBERS) row[c] = after[c] ?? null;
        const changes = inputChanges(was, row);
        if (was && !Object.keys(changes).length) continue;
        rows.push({ row, was, changes });
      }
      if (!rows.length) return;
      const saved = await qc(UPSERT_INPUTS, [run.id, 'manual', userId, jsonForPg(rows.map((x) => x.row))]);
      const savedId = new Map(saved.map((x) => [x.person_id, x.id]));
      await recalcRun(qc, run, { personIds: rows.map((x) => x.row.person_id) });
      for (const x of rows) {
        await hrAudit(qc, req, 'run_input', savedId.get(x.row.person_id), x.was ? 'edit' : 'create', {
          month, run_id: run.id, person_id: x.row.person_id, reason, was: x.was ? x.was.source : null, changes: x.changes, via: 'bulk-entry',
        });
      }
    });
    req.params.month = month;
    return runResponse(req, res, next);
  } catch (e) { next(e); }
});

// ── POST /hr/runs/:month/inputs/lock · /unlock — keep a draft month's entries as they are (2026-11-14) ──────────
// "Give the provision to save and lock it as is, and unlock it." Operator; a draft month only. While locked, input
// edits, bulk entry, sheet imports and recalculation are refused (INPUTS_LOCKED); submit still works, and sending a
// month back leaves the lock as it was. Each is audited.
const inputsLockRoute = (action) => async (req, res, next) => {
    try {
      const month = monthOf(req.params.month);
      const reason = textOf(bodyOf(req).reason, 'The reason', 500);
      const userId = userIdOf(req);
      await tx(async (qc) => {
        const run = await lockRunOf(qc, month);
        if (run.status !== 'draft') throw runLocked(month, run.status);
        const locked = Boolean(run.inputs_locked_at);
        if (locked === (action === 'lock')) return;
        await qc(action === 'lock'
          ? `UPDATE hr.runs SET inputs_locked_by = $2, inputs_locked_at = now() WHERE id = $1`
          : `UPDATE hr.runs SET inputs_locked_by = NULL, inputs_locked_at = NULL WHERE id = $1`,
        action === 'lock' ? [run.id, userId] : [run.id]);
        await hrAudit(qc, req, 'run', run.id, action === 'lock' ? 'lock_inputs' : 'unlock_inputs', {
          month, reason: reason ?? null, ...(locked ? { was: { by: run.inputs_locked_by, at: run.inputs_locked_at } } : {}),
        });
      });
      return runResponse(req, res, next);
    } catch (e) { next(e); }
};
r.post('/hr/runs/:month/inputs/lock', requireHr('accounts'), inputsLockRoute('lock'));
r.post('/hr/runs/:month/inputs/unlock', requireHr('accounts'), inputsLockRoute('unlock'));

// ── POST /hr/runs/:month/recalc ─────────────────────────────────────────────

// Accounts and up (owner, 2026-11-15: "once payroll is made, accounts should be able to submit for approval").
r.post('/hr/runs/:month/recalc', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const run = await tx(async (qc) => {
      const locked = await lockRunOf(qc, month);
      if (locked.status !== 'draft') throw runLocked(month, locked.status);
      refuseLockedInputs(locked, month);
      const { run: updated, lines } = await recalcRun(qc, locked);
      await hrAudit(qc, req, 'run', locked.id, 'recalc', { month, lines: lines.length });
      return updated;
    });
    res.json(await runView(q, run));
  } catch (e) { next(e); }
});

// ── Transitions: submit, send back, approve, finalise ───────────────────────

const payrollLink = (month) => `/hr?tab=payroll&month=${month}`;

r.post('/hr/runs/:month/submit', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const userId = userIdOf(req);
    const run = await tx(async (qc) => {
      const locked = await lockRunOf(qc, month);
      if (locked.status !== 'draft') throw runState(locked, 'a draft', 'submitted');
      await refuseClosedMonth(qc, month, 'submitted');
      // The whole run worked out again first, so what is submitted is what the records say now.
      const { lines } = await recalcRun(qc, locked);
      const blocked = lines.filter((l) => isBlocked(l.flags)).map((l) => l.person_id);
      const without = await peopleWithoutInputs(qc, locked.id, month);
      if (blocked.length || without.length) {
        const parts = [];
        if (blocked.length) parts.push(`${blocked.length} ${blocked.length === 1 ? 'line is' : 'lines are'} blocked`);
        if (without.length) {
          parts.push(`${listText(firstFew(without.map((p) => `${p.name} (${p.code})`)))} `
            + `${without.length === 1 ? 'has' : 'have'} no inputs and no leave-out for the month`);
        }
        throw fail(409, `${monthLabel(month)} cannot be submitted yet: ${parts.join('; ')}`, 'RUN_BLOCKED', {
          person_ids: [...new Set([...blocked, ...without.map((p) => p.person_id)])].sort((a, b) => a - b),
          blocked, missing: without.map((p) => p.person_id),
        });
      }
      const [done] = await qc(
        `UPDATE hr.runs SET status = 'submitted', submitted_by = $2, submitted_at = now() WHERE id = $1 RETURNING *`,
        [locked.id, userId]);
      await hrAudit(qc, req, 'run', locked.id, 'submit', { month, lines: lines.length });
      const approvers = await qc(
        `SELECT a.user_id FROM hr.access a JOIN public.users u ON u.id = a.user_id
          WHERE a.level IN ('approver', 'admin') AND u.active = 1 ORDER BY a.user_id`);
      await notify(approvers.map((a) => a.user_id), {
        kind: 'hr_run_submitted',
        title: `Payroll ${monthLabel(month)} submitted for approval`,
        body: `${userNameOf(req)} submitted it. Open HR & Payroll to review and approve it.`,
        link: payrollLink(month),
        refTable: 'hr.runs',
        refId: locked.id,
      }, qc);
      return done;
    });
    res.json(await runView(q, run));
  } catch (e) { next(e); }
});

r.post('/hr/runs/:month/send-back', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const reason = textOf(body.reason, 'The reason', 1000);
    if (!reason) throw bad('Say why the run is being sent back: the preparer sees the reason');
    const userId = userIdOf(req);
    const run = await tx(async (qc) => {
      const locked = await lockRunOf(qc, month);
      if (locked.status !== 'submitted' && locked.status !== 'approved') {
        throw runState(locked, 'a submitted or approved', 'sent back');
      }
      const paidLines = await qc(
        `SELECT person_id FROM hr.run_lines WHERE run_id = $1 AND payment_status = 'paid' ORDER BY person_id`, [locked.id]);
      if (paidLines.length) {
        throw fail(409, `${paidLines.length === 1 ? '1 person is' : `${paidLines.length} people are`} already marked paid in `
          + `${monthLabel(month)}: mark ${paidLines.length === 1 ? 'that line' : 'those lines'} unpaid before sending the month back`,
          'RUN_HAS_PAID_LINES', { person_ids: paidLines.map((l) => l.person_id) });
      }
      const [done] = await qc(
        `UPDATE hr.runs
            SET status = 'draft', sent_back_by = $2, sent_back_at = now(), sent_back_reason = $3,
                submitted_by = NULL, submitted_at = NULL, approved_by = NULL, approved_at = NULL
          WHERE id = $1
          RETURNING *`, [locked.id, userId, reason]);
      await hrAudit(qc, req, 'run', locked.id, 'send_back', { month, from: locked.status, reason });
      await closeForDraft(qc, req, locked);
      // Back in draft the amounts can change, so every line approval of the run is undone (each audited). No line of
      // a run with paid lines can be sent back (refused above), so none of these is a paid line.
      const undone = await qc(
        `UPDATE hr.run_lines o
            SET approval_status = 'unapproved', approved_by = NULL, approved_at = NULL, approval_note = $2
           FROM hr.run_lines w
          WHERE o.id = w.id AND o.run_id = $1 AND o.approval_status = 'approved'
          RETURNING o.id, o.person_id, w.approved_by, w.approved_at, w.approval_note`,
        [locked.id, `Run sent back to draft: ${reason}`.slice(0, 500)]);
      for (const l of undone) {
        await hrAudit(qc, req, 'run_line', l.id, 'unapprove', {
          month, run_id: locked.id, person_id: l.person_id, from: 'approved', to: 'unapproved', reason: `Run sent back to draft: ${reason}`,
          via: 'send-back', was: { approved_by: l.approved_by, approved_at: l.approved_at, approval_note: l.approval_note },
        });
      }
      // The words name the month and who; the reason stays in the app (free text could carry an amount).
      await notify([locked.prepared_by, locked.submitted_by].filter(given), {
        kind: 'hr_run_sent_back',
        title: `Payroll ${monthLabel(month)} sent back`,
        body: `${userNameOf(req)} sent it back with a reason. Open HR & Payroll to see it.`,
        link: payrollLink(month),
        refTable: 'hr.runs',
        refId: locked.id,
      }, qc);
      return done;
    });
    res.json(await runView(q, run));
  } catch (e) { next(e); }
});

r.post('/hr/runs/:month/approve', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const userId = userIdOf(req);
    const out = await tx(async (qc) => {
      const locked = await lockRunOf(qc, month);
      if (locked.status !== 'submitted') throw runState(locked, 'a submitted', 'approved');
      await refuseClosedMonth(qc, month, 'approved');
      const samePerson = given(userId) && locked.submitted_by === userId;
      if (samePerson) {
        const [strict] = await qc(`SELECT value FROM hr.settings WHERE key = 'strict_separation'`);
        if (strict?.value === true) {
          throw fail(409, 'You submitted this run, and strict separation is on: someone else must approve it', 'SAME_PERSON');
        }
      }
      const [done] = await qc(
        `UPDATE hr.runs SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1 RETURNING *`,
        [locked.id, userId]);
      await hrAudit(qc, req, 'run', locked.id, 'approve', { month, same_person: samePerson });
      return { run: done, samePerson };
    });
    const view = await runView(q, out.run);
    res.json(out.samePerson ? { ...view, warning: 'approved by the person who submitted' } : view);
  } catch (e) { next(e); }
});

r.post('/hr/runs/:month/finalise', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const run = await tx(async (qc) => {
      const [found] = await qc(`SELECT id FROM hr.runs WHERE month = $1`, [month]);
      if (!found) {
        throw fail(404, `There is no payroll run for ${monthLabel(month)} yet`, 'RUN_NOT_FOUND');
      }
      return finaliseRun(qc, found, req);           // locks, checks, posts once and audits (hr/runs.js)
    });
    // The month's journal, and the advances written on its payroll sheet (paid in cash during the month).
    await finHrAfter(req, [{ type: 'run', id: run.id }, { type: 'sheetAdvances', id: run.id }]);
    res.json(await runView(q, run));
  } catch (e) { next(e); }
});

// Unlock a finalised month (owner, 2026-11-20): back to approved, its postings taken back (hr/runs.js unfinaliseRun).
// Accounts may do it too, as it runs the month to approval and finalise (owner, 2026-11-20). A reason is required.
r.post('/hr/runs/:month/unfinalise', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const reason = textOf(bodyOf(req).reason, 'The reason', 1000);
    if (!reason) throw bad('Say why the month is being unlocked: it goes on record');
    const run = await tx(async (qc) => {
      const [found] = await qc(`SELECT id FROM hr.runs WHERE month = $1`, [month]);
      if (!found) throw fail(404, `There is no payroll run for ${monthLabel(month)} yet`, 'RUN_NOT_FOUND');
      return unfinaliseRun(qc, found, req, reason);
    });
    // Its postings taken back in HR, the feed takes its journal and its sheet's advances out of the books.
    await finHrAfter(req, [{ type: 'run', id: run.id }, { type: 'sheetAdvances', id: run.id }]);
    res.json(await runView(q, run));
  } catch (e) { next(e); }
});

// ── Payments (a finalised run only; finalised is never proof of payment) ────

// Payment batch numbers: CI-PAY-0001 … (nextNumber FIRST in the transaction, through oc).
const PAY_PREFIX = 'CI-PAY-';
const nextBatchNo = (oc) => nextNumber(PAY_PREFIX, 'hr.payment_batches', 'batch_no', oc);
const NOT_APPROVED_WHY = 'Not approved for payment yet: an approver approves the line first';

r.post('/hr/runs/:month/payments', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const channel = textOf(body.pay_channel, 'The pay channel', 60);
    if (!channel) throw bad('Choose the pay channel being paid');
    const reference = textOf(body.reference, 'The reference', 120);
    const paidOn = dateOf(body.paid_on, 'The payment date') ?? plantDateStr();
    if (paidOn > plantDateStr()) throw bad('The payment date cannot be in the future');
    const only = idListOf(body.person_ids, 'person_ids');
    if (only) assertPayVisible(req, only);
    // Where it was paid from: optional (the channel's own account); the cash channel's form asks office cash or a holder.
    const paidFrom = paidFromOf(body.paid_from);
    // A restricted login pays only the people it can see; the hidden ones stay for the owner to pay.
    const ex = hiddenIds(req);
    const userId = userIdOf(req);

    const batch = await tx(async (qc, oc) => {
      const batchNo = await nextBatchNo(oc);
      if (paidFrom !== null) await paidFromChecked(qc, paidFrom);
      const run = await lockRunOf(qc, month);
      runPayable(run, month);
      const unpaid = await qc(
        `SELECT id, person_id, payment_status, approval_status, hold_reason FROM hr.run_lines
          WHERE run_id = $1 AND pay_channel = $2 AND payment_status <> 'paid' AND payable IS NOT NULL AND payable >= 0
            AND person_id <> ALL($3::int[])
            ${only ? 'AND person_id = ANY($4::int[])' : ''}
          ORDER BY person_id
            FOR UPDATE`, only ? [run.id, channel, ex, only] : [run.id, channel, ex]);
      if (only) {
        const found = new Set(unpaid.map((l) => l.person_id));
        const absent = only.filter((id) => !found.has(id));
        if (absent.length) {
          throw bad(`No unpaid line in ${channel} for person ${listText(firstFew(absent.map(String)))}`);
        }
      }
      // A line on hold is not payable: the batch leaves it as it is and says so.
      const held = unpaid.filter((l) => l.payment_status === 'on_hold')
        .map((l) => ({ person_id: l.person_id, reason: l.hold_reason ?? null }));
      // A line not approved for payment is not payable either: left as it is and listed in `unapproved`.
      const unapproved = unpaid.filter((l) => l.payment_status !== 'on_hold' && l.approval_status !== 'approved')
        .map((l) => ({ person_id: l.person_id, reason: NOT_APPROVED_WHY }));
      const lines = unpaid.filter((l) => l.payment_status !== 'on_hold' && l.approval_status === 'approved');
      if (!lines.length) {
        const [any] = await qc(`SELECT 1 FROM hr.run_lines WHERE run_id = $1 AND pay_channel = $2 AND person_id <> ALL($3::int[]) LIMIT 1`,
          [run.id, channel, ex]);
        if (!any) throw bad(`No line of ${monthLabel(month)} is paid through ${channel}`);
        if (held.length || unapproved.length) {
          const why = [held.length && `${held.length} on hold (release a hold to pay it)`,
            unapproved.length && `${unapproved.length} not approved for payment yet`].filter(Boolean).join(' and ');
          throw fail(409, `Nothing to pay through ${channel}: of the unpaid lines, ${why}`, 'NOTHING_TO_PAY', { held, unapproved });
        }
        throw fail(409, `Every line of ${monthLabel(month)} paid through ${channel} is already paid`, 'NOTHING_TO_PAY');
      }
      const ids = lines.map((l) => l.id);
      const [made] = await qc(
        `INSERT INTO hr.payment_batches (run_id, pay_channel, count, total, status, reference, paid_on,
                                         confirmed_by, confirmed_at, created_by, batch_no, paid_from)
         SELECT $1, $2, count(*), coalesce(sum(payable), 0), 'confirmed', $3, $4::date, $5, now(), $5, $7, $8
           FROM hr.run_lines WHERE id = ANY($6::int[])
         RETURNING *`, [run.id, channel, reference, paidOn, userId, ids, batchNo, paidFrom]);
      await qc(
        `UPDATE hr.run_lines
            SET payment_status = 'paid', payment_batch_id = $2, paid_amount = payable, paid_on = $3::date,
                paid_at = now(), paid_ref = $4
          WHERE id = ANY($1::int[])`, [ids, made.id, paidOn, reference]);
      await hrAudit(qc, req, 'payment_batch', made.id, 'create', {
        month, run_id: run.id, batch_no: made.batch_no, pay_channel: channel, count: made.count, total: money(made.total), reference,
        paid_on: paidOn, paid_from: paidFrom, person_ids: lines.map((l) => l.person_id), held: held.map((h) => h.person_id),
        unapproved: unapproved.map((u) => u.person_id),
      });
      return { ...made, paid_on: paidOn, person_ids: lines.map((l) => l.person_id), held, unapproved };
    });
    // The batch, and the run: a book that books its payroll when it is paid posts the month's journal at the first payment.
    await finHrAfter(req, [{ type: 'batch', id: batch.id }, { type: 'run', id: batch.run_id }]);
    res.json(batch);
  } catch (e) { next(e); }
});

r.put('/hr/runs/:month/lines/:personId/payment', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const personId = idOf(req.params.personId, 'Line');
    assertPayVisible(req, personId, 'Line');
    const body = bodyOf(req);
    const status = choiceOf(body.status, ['paid', 'failed', 'reversed'], 'status');
    if (status === 'reversed' && !levelAtLeast(req.hr?.level, 'approver')) {
      return res.status(403).json({ error: 'Needs HR approver access to reverse a payment', code: 'HR_LEVEL' });
    }
    const reference = textOf(body.reference, 'The reference', 120);
    const paidOn = status === 'paid' ? dateOf(body.paid_on, 'The payment date') ?? plantDateStr() : null;
    if (paidOn && paidOn > plantDateStr()) throw bad('The payment date cannot be in the future');
    // Where a paid line was paid from: optional (the line's channel's own account). A line not paid names none. Sent none, whether
    // Finance offers any account to name, read with the pool before the transaction: while it offers none, or its list cannot be
    // read, a line of no channel is paid from cash (ruling R47).
    const paidFrom = status === 'paid' ? paidFromOf(body.paid_from) : null;
    const offers = status === 'paid' && paidFrom === null ? await finOffersPaidFrom(q) : false;

    // What Finance is told after the commit: the line's batch when it has one (HR keeps that link), and the line; and the run.
    const changed = await tx(async (qc) => {
      if (paidFrom !== null) await paidFromChecked(qc, paidFrom);
      let code = paidFrom;                 // what a paid line keeps: the code sent, or cash for a line of no channel (R47)
      const run = await lockRunOf(qc, month);
      if (status === 'paid') runPayable(run, month);
      else if (run.status !== 'finalised' && !PAYABLE_RUN.has(run.status)) throw runState(run, 'a submitted', 'paid');
      const [line] = await qc(
        `SELECT id, payment_status, approval_status, payable::text AS payable, paid_ref, payment_batch_id, pay_channel FROM hr.run_lines
          WHERE run_id = $1 AND person_id = $2 FOR UPDATE`, [run.id, personId]);
      if (!line) throw notFound('Line');
      const from = line.payment_status;
      const allowed = { paid: ['pending', 'failed', 'reversed'], failed: ['pending', 'paid'], reversed: ['paid'] }[status];
      if (from === 'on_hold') {
        throw fail(409, 'This line is on hold, so it is not payable: release the hold (mark it unpaid) first', 'PAYMENT_STATE');
      }
      if (!allowed.includes(from)) {
        throw fail(409, `This line is ${STATUS_WORD[from] ?? from}, so it cannot be marked ${STATUS_WORD[status] ?? status}`, 'PAYMENT_STATE');
      }
      if (status === 'paid' && line.approval_status !== 'approved') {
        throw fail(409, `${NOT_APPROVED_WHY}, then it can be marked paid`, 'NOT_APPROVED');
      }
      if (status === 'paid') {
        // A zero-payable line can be marked paid (paid_amount 0.00), as the batch does; only a line whose pay is
        // below zero (the person owes) or not worked out is refused.
        const due = line.payable === null ? null : paiseOf(line.payable);
        if (due === null || due < 0n) throw fail(409, 'This line has nothing to pay', 'NOTHING_TO_PAY');
        if (code === null && line.pay_channel == null && !offers) code = 'cash';
        await qc(
          `UPDATE hr.run_lines
              SET payment_status = 'paid', paid_amount = payable, paid_on = $2::date, paid_at = now(), paid_ref = $3, paid_from = $4
            WHERE id = $1`, [line.id, paidOn, reference, code]);
      } else {
        await qc(
          `UPDATE hr.run_lines
              SET payment_status = $2, paid_amount = NULL, paid_on = NULL, paid_at = NULL, paid_ref = coalesce($3, paid_ref),
                  paid_from = NULL
            WHERE id = $1`, [line.id, status, reference]);
      }
      await hrAudit(qc, req, 'run_line', line.id, 'payment', {
        month, run_id: run.id, person_id: personId, from, to: status, reference, paid_on: paidOn,
        ...(status === 'paid' ? { paid_from: code } : {}),
      });
      // The batch first: a line paid again on its own from another account than its batch's leaves that batch's entry, and only
      // then is booked from its own account (ruling R45); a line that stays in its batch is booked by the batch.
      return [...(line.payment_batch_id != null ? [{ type: 'batch', id: line.payment_batch_id }] : []), { type: 'line', id: line.id },
        { type: 'run', id: run.id }];
    });
    await finHrAfter(req, changed);

    const [line] = await q(`${LINE_SELECT} WHERE l.run_id = (SELECT id FROM hr.runs WHERE month = $1) AND l.person_id = $2`,
      [month, personId]);
    res.json(line ?? null);
  } catch (e) { next(e); }
});

// ── POST /hr/runs/:month/lines/status — paid / unpaid / on hold, many lines at once ──
//
// { person_ids:[…], status:'paid'|'pending'|'on_hold', reference?, paid_on?, reason? }, one transaction, one audit row
// per line that changes. 'pending' is what the screen calls Unpaid.
//   paid      a finalised run only (the payable is fixed only then): 409 RUN_NOT_FINAL otherwise. paid_amount =
//             payable, paid_on defaults to today at the plant, the reference is optional. The lines are grouped into
//             one payment_batches row per pay channel (a line with no channel is paid without a batch, as the per-line
//             route does), each numbered CI-PAY-####; `paid_from` (a paid-from code) is kept on the cash channel's batch
//             and on each line of no channel, and a bank channel's batch keeps none (rulings R44, R44a). With a cash line or
//             a line of no channel among them it is required (400 "Choose where it was paid from") once Finance offers
//             accounts; while it offers none, or its list cannot be read, none is `cash` (ruling R47). A line on hold, not
//             approved for payment, or with nothing to pay (payable below zero or not worked out), is skipped.
//   on_hold   any run status; the reason is required (400). Records held_by / held_at. A paid line is skipped: it must
//             be marked unpaid first. A line already on hold with a different reason takes the new reason (and held_by /
//             held_at), audited with the old one; with the same reason it is unchanged.
//   pending   releases a hold (and moves a failed or reversed line back to unpaid). Moving a PAID line back is for an
//             approver, with a reason: it clears paid_amount, paid_on, paid_ref and the batch link, and the audit row
//             keeps the old values. An operator asking for that gets 403 HR_LEVEL (and nothing changes).
// A line already in the target status is `unchanged`, not an error; a person with no line, or a line that cannot take
// the status, is in `skipped` with the reason. Nothing else refuses: warn, don't block.
// A line can be paid once the month is SUBMITTED (owner's request 2026-11-06: "after approval, the next step is not
// working"): from submit on, a person's amount changes only through their own input edit, which undoes their
// approval first, so an approved line's payable is what they are paid. While a month has paid lines it cannot be sent
// back to draft, and a paid person's inputs cannot be typed again, until the line is marked unpaid.
const PAYABLE_RUN = new Set(['submitted', 'approved', 'finalised']);
const runPayable = (run, month) => {
  if (PAYABLE_RUN.has(run.status)) return;
  throw fail(409, `${monthLabel(month)} is ${run.status}: a line can be marked paid once the month is submitted and the `
    + 'person is approved for payment. A line can be put on hold at any time', 'RUN_NOT_FINAL');
};
const STATUS_TARGETS = ['paid', 'pending', 'on_hold'];

r.post('/hr/runs/:month/lines/status', requireHr('accounts'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const target = choiceOf(body.status, STATUS_TARGETS, 'status');
    const personIds = idListOf(body.person_ids, 'person_ids');
    if (!personIds || !personIds.length) throw bad('Choose at least one person');
    assertPayVisible(req, personIds);
    const reference = textOf(body.reference, 'The reference', 120);
    const reason = textOf(body.reason, 'The reason', 500);
    let paidOn = null;
    if (target === 'paid') {
      paidOn = dateOf(body.paid_on, 'The payment date') ?? plantDateStr();
      if (paidOn > plantDateStr()) throw bad('The payment date cannot be in the future');
    }
    if (target === 'on_hold' && !reason) throw bad('Say why the payment is on hold');
    // Where the cash channel's batch, and a line of no pay channel, were paid from (rulings R44, R44a: the dialog asks it when its
    // lines include either). A bank channel's batch names none: it is paid from the bank the channel is mapped to. Sent none, whether
    // Finance offers any account to name, read with the pool before the transaction (ruling R47).
    const paidFrom = target === 'paid' ? paidFromOf(body.paid_from) : null;
    const offers = target === 'paid' && paidFrom === null ? await finOffersPaidFrom(q) : false;
    const approver = levelAtLeast(req.hr?.level, 'approver');
    const userId = userIdOf(req);

    const out = await tx(async (qc, oc) => {
      // The first batch number comes FIRST (a mark-paid makes one batch per channel); unused, it is never written.
      let batchNo = target === 'paid' ? await nextBatchNo(oc) : null;
      if (paidFrom !== null) await paidFromChecked(qc, paidFrom);
      const run = await lockRunOf(qc, month);
      if (target === 'paid') runPayable(run, month);
      const lines = await qc(
        `SELECT id, person_id, pay_channel, payment_status, payable::text AS payable, paid_amount::text AS paid_amount,
                paid_on::text AS paid_on, paid_ref, payment_batch_id, hold_reason, approval_status
           FROM hr.run_lines WHERE run_id = $1 AND person_id = ANY($2::int[])
          ORDER BY person_id
            FOR UPDATE`, [run.id, personIds]);
      const byPerson = new Map(lines.map((l) => [l.person_id, l]));
      const unchanged = [];
      const skipped = [];
      const moving = [];
      for (const id of personIds) {
        const line = byPerson.get(id);
        if (!line) { skipped.push({ person_id: id, reason: `No line for this person in ${monthLabel(month)}` }); continue; }
        // Holding a held line again with a different reason re-holds it (new reason, held_by, held_at; the old
        // reason is in the audit row); the same reason leaves it unchanged.
        if (line.payment_status === target && !(target === 'on_hold' && line.hold_reason !== reason)) {
          unchanged.push(id);
          continue;
        }
        if (target === 'paid') {
          if (line.payment_status === 'on_hold') {
            skipped.push({ person_id: id, reason: 'On hold: release the hold (mark it unpaid) before marking it paid' });
            continue;
          }
          if (line.approval_status !== 'approved') { skipped.push({ person_id: id, reason: NOT_APPROVED_WHY }); continue; }
          const due = line.payable === null ? null : paiseOf(line.payable);
          if (due === null || due < 0n) { skipped.push({ person_id: id, reason: 'Nothing to pay on this line' }); continue; }
        }
        if (target === 'on_hold' && line.payment_status === 'paid') {
          skipped.push({ person_id: id, reason: 'Already paid: mark it unpaid first to put it on hold' });
          continue;
        }
        moving.push(line);
      }
      const undoPaid = target === 'pending' ? moving.filter((l) => l.payment_status === 'paid') : [];
      if (undoPaid.length && !approver) {
        throw fail(403, `Needs HR approver access to mark a paid line unpaid (${undoPaid.length === 1 ? '1 selected line is' : `${undoPaid.length} selected lines are`} `
          + 'already paid)', 'HR_LEVEL', { person_ids: undoPaid.map((l) => l.person_id) });
      }
      if (undoPaid.length && !reason) throw bad('Say why a paid line is being marked unpaid');

      const batches = [];
      const batchNoOf = new Map();                                   // line id → the CI-PAY- number that paid it
      let named = paidFrom;                                          // the code the cash batch and a line of no channel keep
      if (target === 'paid' && moving.length) {
        const groups = new Map();
        for (const l of moving) {
          const k = l.pay_channel ?? null;
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(l);
        }
        const keys = [...groups.keys()].sort((a, b) => (a === null) - (b === null) || (a < b ? -1 : a > b ? 1 : 0));
        // The cash channels among them: their batch keeps where it was paid from (ruling R44), as a line of no channel, paid without
        // a batch, keeps it on the line (R44a). Either needs a code once Finance offers accounts; while it offers none, or its list
        // cannot be read, none is cash (R47).
        const cash = new Set((await qc(`SELECT code FROM hr.pay_channels WHERE kind = 'cash' AND code = ANY($1::text[])`,
          [keys.filter((k) => k !== null)])).map((c) => c.code));
        if (named === null && keys.some((k) => k === null || cash.has(k))) {
          if (offers) throw fail(400, 'Choose where it was paid from', 'UNKNOWN_PAY_CHANNEL');
          named = 'cash';
        }
        for (const channel of keys) {
          const ids = groups.get(channel).map((l) => l.id);
          let batchId = null;
          if (channel !== null) {
            const no = batchNo ?? await nextBatchNo(oc);   // the advisory lock is already held: this sees the batches above
            batchNo = null;
            const from = cash.has(channel) ? named : null;
            const [made] = await qc(
              `INSERT INTO hr.payment_batches (run_id, pay_channel, count, total, status, reference, paid_on,
                                               confirmed_by, confirmed_at, created_by, batch_no, paid_from)
               SELECT $1, $2, count(*), coalesce(sum(payable), 0), 'confirmed', $3, $4::date, $5, now(), $5, $7, $8
                 FROM hr.run_lines WHERE id = ANY($6::int[])
               RETURNING id, batch_no, pay_channel, count, total::text AS total`, [run.id, channel, reference, paidOn, userId, ids, no, from]);
            batchId = made.id;
            for (const id of ids) batchNoOf.set(id, made.batch_no);
            const people = groups.get(channel).map((l) => l.person_id);
            batches.push({ id: made.id, batch_no: made.batch_no, pay_channel: channel, count: made.count, total: money(made.total), person_ids: people });
            await hrAudit(qc, req, 'payment_batch', made.id, 'create', {
              month, run_id: run.id, batch_no: made.batch_no, pay_channel: channel, count: made.count, total: money(made.total), reference,
              paid_on: paidOn, paid_from: from, person_ids: people, via: 'lines/status',
            });
          }
          // A line paid in its batch names no account of its own (the batch does); a line of no channel keeps the dialog's.
          await qc(
            `UPDATE hr.run_lines
                SET payment_status = 'paid', payment_batch_id = $2, paid_amount = payable, paid_on = $3::date,
                    paid_at = now(), paid_ref = $4, status_note = $5, paid_from = $6
              WHERE id = ANY($1::int[])`, [ids, batchId, paidOn, reference, reason, channel === null ? named : null]);
        }
      } else if (target === 'on_hold' && moving.length) {
        await qc(
          `UPDATE hr.run_lines
              SET payment_status = 'on_hold', hold_reason = $2, held_by = $3, held_at = now(), status_note = $2
            WHERE id = ANY($1::int[])`, [moving.map((l) => l.id), reason, userId]);
      } else if (target === 'pending' && moving.length) {
        await qc(
          `UPDATE hr.run_lines
              SET payment_status = 'pending', paid_amount = NULL, paid_on = NULL, paid_at = NULL, paid_ref = NULL,
                  payment_batch_id = NULL, paid_from = NULL, hold_reason = NULL, held_by = NULL, held_at = NULL, status_note = $2
            WHERE id = ANY($1::int[])`, [moving.map((l) => l.id), reason]);
      }

      for (const l of moving) {
        const detail = { month, run_id: run.id, person_id: l.person_id, from: l.payment_status, to: target, reason };
        if (target === 'paid') {
          Object.assign(detail, { reference, paid_on: paidOn, paid_amount: money(l.payable), batch_no: batchNoOf.get(l.id) ?? null });
          if (!batchNoOf.has(l.id)) detail.paid_from = named;          // a line of no channel keeps its own (R44a)
        }
        if (l.payment_status === 'paid') {
          detail.was = {
            paid_amount: given(l.paid_amount) ? money(l.paid_amount) : null, paid_on: l.paid_on, paid_ref: l.paid_ref,
            payment_batch_id: l.payment_batch_id,
          };
        }
        if (l.payment_status === 'on_hold') detail.was_hold_reason = l.hold_reason;
        await hrAudit(qc, req, 'run_line', l.id, 'payment_status', detail);
      }
      // What Finance is told after the commit: each batch this made and each line it paid on its own; for a paid line marked
      // unpaid, the batch it left (HR clears the link; the line as read above still names it, as its audit row's `was` does)
      // and the line; and the run (a book that books its payroll when paid posts the month's journal at the first payment).
      // A hold moves no money.
      const events = [];
      if (target === 'paid') {
        events.push(...batches.map((b) => ({ type: 'batch', id: b.id })));
        events.push(...moving.filter((l) => !batchNoOf.has(l.id)).map((l) => ({ type: 'line', id: l.id })));
      } else if (target === 'pending') {
        for (const l of undoPaid) {
          if (l.payment_batch_id != null && !events.some((e) => e.type === 'batch' && e.id === l.payment_batch_id)) {
            events.push({ type: 'batch', id: l.payment_batch_id });
          }
          events.push({ type: 'line', id: l.id });
        }
      }
      if (events.length) events.push({ type: 'run', id: run.id });
      return { events, changed: moving.map((l) => l.person_id), unchanged, skipped, batches };
    });
    const { events, ...answer } = out;
    if (events.length) await finHrAfter(req, events);
    res.json(answer);
  } catch (e) { next(e); }
});

// ── POST /hr/runs/:month/lines/approval — approve / undo the approval of many lines at once ──
//
// { person_ids:[…], action:'approve'|'unapprove', reason? }, approver and up, one transaction, one audit row per line
// that changes (entity run_line, action approve / unapprove, with who, when, why and what it replaced).
//   * The run must be submitted, approved or finalised — the amounts are fixed from submit on: 409 RUN_NOT_APPROVED
//     on a draft.
//   * approve: the reason is an optional note (approval_note). A line with nothing to pay (payable below zero or not
//     worked out) is skipped. A line on hold CAN be approved — the hold still stops the money until it is released —
//     and is listed in `on_hold` so the screen can say so.
//   * unapprove (the undo): the reason is required (400). A PAID line is refused for the whole request, 409
//     ALREADY_PAID with its person_ids: money that went is undone first (an approver marks it unpaid), and nothing
//     changes.
// A line already in the asked state is `unchanged`; a person with no line is `skipped` with the reason.
const APPROVAL_ACTIONS = ['approve', 'unapprove'];

r.post('/hr/runs/:month/lines/approval', requireHr('approver'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const body = bodyOf(req);
    const action = choiceOf(body.action, APPROVAL_ACTIONS, 'action');
    const personIds = idListOf(body.person_ids, 'person_ids');
    if (!personIds || !personIds.length) throw bad('Choose at least one person');
    const reason = textOf(body.reason, 'The reason', 500);
    if (action === 'unapprove' && !reason) throw bad('Say why the approval is being undone: the reason is kept with the decision');
    const target = action === 'approve' ? 'approved' : 'unapproved';
    const userId = userIdOf(req);

    const out = await tx(async (qc) => {
      const run = await lockRunOf(qc, month);
      // From submit on the amounts no longer change (only a draft is recalculated, and sending a run back to draft
      // undoes every line approval), so people can be approved while the month itself waits for approval.
      if (run.status === 'draft') {
        throw fail(409, `${monthLabel(month)} is still a draft: submit it first, then approve people for payment — `
          + 'a draft can still be recalculated, so its amounts are not fixed yet', 'RUN_NOT_APPROVED', { status: run.status });
      }
      const lines = await qc(
        `SELECT id, person_id, payment_status, approval_status, approved_by, approved_at, approval_note,
                payable::text AS payable
           FROM hr.run_lines WHERE run_id = $1 AND person_id = ANY($2::int[])
          ORDER BY person_id
            FOR UPDATE`, [run.id, personIds]);
      const byPerson = new Map(lines.map((l) => [l.person_id, l]));
      const unchanged = [];
      const skipped = [];
      const moving = [];
      for (const id of personIds) {
        const line = byPerson.get(id);
        if (!line) { skipped.push({ person_id: id, reason: `No line for this person in ${monthLabel(month)}` }); continue; }
        if (line.approval_status === target) { unchanged.push(id); continue; }
        if (target === 'approved') {
          const due = line.payable === null ? null : paiseOf(line.payable);
          if (due === null || due < 0n) { skipped.push({ person_id: id, reason: 'Nothing to pay on this line' }); continue; }
        }
        moving.push(line);
      }
      const paid = target === 'unapproved' ? moving.filter((l) => l.payment_status === 'paid') : [];
      if (paid.length) {
        throw fail(409, `${paid.length === 1 ? '1 selected line is' : `${paid.length} selected lines are`} already paid, so the `
          + 'approval cannot be undone: an approver marks the payment unpaid first, then the approval can be undone',
        'ALREADY_PAID', { person_ids: paid.map((l) => l.person_id) });
      }
      if (moving.length) {
        if (target === 'approved') {
          await qc(
            `UPDATE hr.run_lines SET approval_status = 'approved', approved_by = $2, approved_at = now(), approval_note = $3
              WHERE id = ANY($1::int[])`, [moving.map((l) => l.id), userId, reason]);
        } else {
          await qc(
            `UPDATE hr.run_lines SET approval_status = 'unapproved', approved_by = NULL, approved_at = NULL, approval_note = $2
              WHERE id = ANY($1::int[])`, [moving.map((l) => l.id), reason]);
        }
      }
      for (const l of moving) {
        const detail = {
          month, run_id: run.id, person_id: l.person_id, from: l.approval_status, to: target, reason,
          payable: given(l.payable) ? money(l.payable) : null, payment_status: l.payment_status,
        };
        if (target === 'unapproved') {
          detail.was = { approved_by: l.approved_by, approved_at: l.approved_at, approval_note: l.approval_note };
        }
        await hrAudit(qc, req, 'run_line', l.id, action, detail);
      }
      return {
        changed: moving.map((l) => l.person_id), unchanged, skipped,
        on_hold: target === 'approved' ? moving.filter((l) => l.payment_status === 'on_hold').map((l) => l.person_id) : [],
      };
    });
    res.json(out);
  } catch (e) { next(e); }
});

// ── GET /hr/runs/:month/lines/:personId/history — the line's decisions ─────
//
// From hr.audit_log, oldest first: approve / unapprove, hold / release / paid / unpaid (lines/status), paid / failed /
// reversed (the per-line PUT), and the payment batches that included the person. Each row is { at, by, action, from,
// to, reason, reference, paid_on, batch_no, pay_channel, amount }. Viewer and up: the same people who read the register.
const HISTORY_WORD = {
  approve: 'approved', unapprove: 'approval undone', payment_status: 'payment status', payment: 'payment', batch: 'paid in a batch',
  send_back: 'sent back for correction', change: 'entries corrected', approve_change: 'change approved', reject_change: 'change rejected', cancel: 'send-back closed',
};

r.get('/hr/runs/:month/lines/:personId/history', requireHr('viewer'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const personId = idOf(req.params.personId, 'Line');
    assertPayVisible(req, personId, 'Line');
    const [line] = await q(
      `SELECT l.id, l.run_id FROM hr.run_lines l JOIN hr.runs r ON r.id = l.run_id WHERE r.month = $1 AND l.person_id = $2`,
      [month, personId]);
    if (!line) throw notFound('Line');
    const rows = await q(
      `SELECT a.id, a.at, a.user_id, a.user_name, a.entity, a.action, a.detail
         FROM hr.audit_log a
        WHERE (a.entity = 'run_line' AND a.entity_id = $1 AND a.action IN ('approve', 'unapprove', 'payment_status', 'payment'))
           OR (a.entity = 'payment_batch' AND a.action = 'create' AND (a.detail->>'run_id') = $2
               AND jsonb_typeof(a.detail->'person_ids') = 'array' AND (a.detail->'person_ids') @> to_jsonb(ARRAY[$3::int])
               AND a.detail->>'via' IS DISTINCT FROM 'lines/status')
           OR (a.entity = 'line_change' AND a.detail->>'run_id' = $2 AND a.detail->>'person_id' = $3::int::text)
        ORDER BY a.id`, [String(line.id), String(line.run_id), personId]);
    res.json(rows.map((a) => {
      const d = a.detail && typeof a.detail === 'object' ? a.detail : {};
      const batch = a.entity === 'payment_batch';
      return {
        id: a.id, at: a.at, by: a.user_name ?? null, by_id: a.user_id ?? null,
        action: batch ? 'batch' : a.action, label: HISTORY_WORD[batch ? 'batch' : a.action] ?? a.action,
        from: batch ? null : d.from ?? null, to: batch ? 'paid' : d.to ?? null,
        reason: d.reason ?? null, reference: d.reference ?? null, paid_on: d.paid_on ?? null,
        batch_no: d.batch_no ?? null, pay_channel: batch ? d.pay_channel ?? null : null,
        amount: d.paid_amount ?? d.payable ?? null, via: d.via ?? null,
      };
    }));
  } catch (e) { next(e); }
});

// ── The advance brought forward into a month (owner's request 2026-11-17) ───────────────────────────────────
// "The amount carried forward from the previous months is missing in the payslip." Per line: what was owed coming into
// the month = balance after − everything given this month (the sheet's advance_given and the app's own advances for
// the month) + recovered from this pay + what a main account's pay covered for a sub-account (ADJ:SUB<id>-ADV on the
// main line). So brought forward + given − recovered − covered = balance after, on every screen that shows it.
async function advanceBroughtForward(qx, run, lines) {
  const ids = lines.map((l) => l.person_id);
  const out = new Map();
  if (!ids.length) return out;
  const inApp = await inAppAdvancesInMonth(qx, ids, run.month);
  const covered = new Map();
  for (const row of await qx(
    `SELECT b->>'code' AS code, (b->>'amount')::text AS amount FROM hr.run_lines l
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(l.breakdown) = 'array' THEN l.breakdown ELSE '[]'::jsonb END) b
      WHERE l.run_id = $1 AND b->>'code' LIKE 'ADJ:SUB%-ADV'`, [run.id])) {
    const sub = /^ADJ:SUB(\d+)-ADV$/.exec(row.code);
    if (sub) covered.set(Number(sub[1]), (covered.get(Number(sub[1])) ?? 0n) + paiseOf(row.amount));
  }
  for (const l of lines) {
    const givenAll = paiseOf(l.advance_given) + paiseOf(inApp.get(l.person_id) ?? '0');
    const cov = covered.get(l.person_id) ?? 0n;
    const before = paiseOf(l.carried_advance) - givenAll + paiseOf(l.advance_recovery) + cov;
    out.set(l.person_id, {
      brought_forward: fmtPaise(before > 0n ? before : 0n), given: fmtPaise(givenAll),
      covered_by_main: cov > 0n ? fmtPaise(cov) : null,
    });
  }
  return out;
}

// ── GET /hr/runs/:month/payslips?person_ids=1,2&channel=X ───────────────────

// Each loan's outstanding after the run. A finalised run is read as of its finalising: its own and earlier months'
// payroll recoveries, and every other txn entered before it was finalised, so a reprint months later shows what the
// slip showed then. A run not yet finalised has posted nothing, so it is today's balance less what the line
// recovers. A loan with nothing outstanding and nothing recovered this month is left off, and so is a loan issued
// after the run's month: the run reads balances as at its month end (hr/ledger.js), so that loan is not its business.
async function slipLoans(qx, run, lines) {
  const ids = lines.map((l) => l.person_id);
  const out = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const loans = await qx(
    `SELECT id, loan_no, person_id, principal::text AS principal, instalment::text AS instalment, status
       FROM hr.loans WHERE person_id = ANY($1::int[]) AND status <> 'cancelled'
        AND issued_on < $2::date
      ORDER BY person_id, issued_on, id`, [ids, `${nextMonth(run.month)}-01`]);
  if (!loans.length) return out;
  const txns = await qx(
    `SELECT t.loan_id, t.kind, t.principal_amount::text AS principal_amount, t.run_id, r.month AS run_month, t.created_at
       FROM hr.loan_txns t LEFT JOIN hr.runs r ON r.id = t.run_id
      WHERE t.loan_id = ANY($1::int[])
      ORDER BY t.loan_id, t.id`, [loans.map((l) => l.id)]);
  const lineOf = new Map(lines.map((l) => [l.person_id, l]));
  const finalised = run.status === 'finalised' && run.finalised_at;
  const cutoff = finalised ? new Date(run.finalised_at).getTime() : null;
  for (const loan of loans) {
    const all = txns.filter((t) => t.loan_id === loan.id);
    let recovered;
    let outstanding;
    if (finalised) {
      const asOf = all.filter((t) => (t.kind === 'payroll_recovery'
        ? t.run_month <= run.month : new Date(t.created_at).getTime() <= cutoff));
      recovered = all.filter((t) => t.kind === 'payroll_recovery' && t.run_id === run.id)
        .reduce((sum, t) => sum + paiseOf(t.principal_amount), 0n);
      outstanding = paiseOf(loanOutstanding(loan, asOf));
    } else {
      const planned = (lineOf.get(loan.person_id)?.loan_recoveries ?? []).find((x) => x?.loan_id === loan.id);
      recovered = paiseOf(planned?.amount);
      outstanding = paiseOf(loanOutstanding(loan, all)) - recovered;
    }
    if (outstanding <= 0n && recovered === 0n) continue;
    out.get(loan.person_id).push({
      loan_id: loan.id, loan_no: loan.loan_no, principal: money(loan.principal), instalment: money(loan.instalment),
      recovered: fmtPaise(recovered), outstanding_before: fmtPaise(outstanding + recovered), outstanding_after: fmtPaise(outstanding),
      status: loan.status,
    });
  }
  return out;
}

const SLIP_MONEY = ['daily_rate', 'basic', 'ot_amount', 'holiday_amount', 'misc_earning', 'bonus', 'adj_earnings', 'gross',
  'misc_deduction', 'adj_deductions', 'loan_recovery', 'advance_recovery', 'total_deductions', 'paid_separately',
  'net_before_cap', 'net', 'rounding', 'payable', 'advance_given', 'carried_advance', 'paid_amount'];

r.get('/hr/runs/:month/payslips', requireHr('viewer'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const only = idListOf(req.query.person_ids, 'person_ids');
    if (req.query.channel !== undefined && typeof req.query.channel !== 'string') throw bad('channel must be one pay channel');
    const channel = typeof req.query.channel === 'string' ? optionalText(req.query.channel) : null;
    // The letterhead the tax invoice prints from: the house billing entity, else its fallback constants.
    const house = await billingEntity({}, one);
    const company = { name: house?.name ?? null, gstin: house?.gstin ?? null, address: house?.address ?? null };
    const [run] = await q(`SELECT * FROM hr.runs WHERE month = $1`, [month]);
    if (!run) return res.json({ company, run: null, slips: [] });

    const params = [run.id, hiddenIds(req)];
    let filter = ' AND l.person_id <> ALL($2::int[])';
    if (only) { params.push(only); filter += ` AND l.person_id = ANY($${params.length}::int[])`; }
    if (channel) { params.push(channel); filter += ` AND l.pay_channel = $${params.length}`; }
    const lines = await q(
      `SELECT l.person_id, l.pay_channel, l.days::text AS days, l.present_days::text AS present_days,
              l.days_not_employed::text AS days_not_employed, ${SLIP_MONEY.map((c) => `l.${c}::text AS ${c}`).join(', ')},
              l.breakdown, l.flags, l.unrecovered, l.loan_recoveries, l.payment_status, l.paid_on::text AS paid_on, l.paid_ref,
              p.code, p.name, p.display_name, p.father_name, p.department, p.designation, p.joined_on::text AS joined_on,
              p.bank_name, NULLIF(right(regexp_replace(COALESCE(p.bank_account, ''), '[^0-9]', '', 'g'), 4), '') AS bank_last4,
              c.label AS pay_channel_label, c.kind AS pay_channel_kind
         FROM hr.run_lines l
         JOIN hr.people p ON p.id = l.person_id
         LEFT JOIN hr.pay_channels c ON c.code = l.pay_channel
        WHERE l.run_id = $1${filter}
        ORDER BY lower(coalesce(p.department, '')), lower(p.name), p.id`, params);
    const loans = await slipLoans(q, run, lines);
    const m = (v) => (given(v) ? money(v) : null);
    const bf = await advanceBroughtForward(q, run, lines);
    const carriedIn = new Map((await carriedInto(q, month, hiddenIds(req))).map((c) => [c.person_id, c]));
    const slips = lines.map((l) => {
      const unrecovered = l.unrecovered && typeof l.unrecovered === 'object' ? l.unrecovered : {};
      const loansShort = (Array.isArray(unrecovered.loans) ? unrecovered.loans : []).reduce((t, x) => t + paiseOf(x?.amount), 0n);
      const short = paiseOf(unrecovered.advance) + loansShort + paiseOf(unrecovered.other);
      return {
        person: {
          id: l.person_id, code: l.code, name: l.name, display_name: l.display_name, father_name: l.father_name,
          department: l.department, designation: l.designation, joined_on: l.joined_on,
          pay_channel: l.pay_channel, pay_channel_label: l.pay_channel_label, pay_channel_kind: l.pay_channel_kind,
          bank_name: l.bank_name, bank_last4: l.pay_channel_kind === 'bank' ? l.bank_last4 : null,
        },
        days: { days: l.days, present_days: l.present_days, days_not_employed: l.days_not_employed },
        components: Array.isArray(l.breakdown) ? l.breakdown : [],
        totals: {
          daily_rate: m(l.daily_rate), gross: m(l.gross), total_deductions: m(l.total_deductions), net: m(l.net),
          paid_separately: m(l.paid_separately), rounding: m(l.rounding), payable: m(l.payable),
          net_before_cap: m(l.net_before_cap),
        },
        loans: loans.get(l.person_id) ?? [],
        advance: (() => {
          const b = bf.get(l.person_id);
          const c = carriedIn.get(l.person_id);
          return {
            brought_forward: b.brought_forward, from_month: prevMonth(month),
            given: b.given, recovered: m(l.advance_recovery), covered_by_main: b.covered_by_main,
            balance_after: m(l.carried_advance),
            short_carried_in: c ? { from_month: c.from_month, amount: c.amount, advance: c.advance, loans: c.loans } : null,
          };
        })(),
        insufficient_pay: short > 0n ? {
          advance: money(unrecovered.advance), loans: fmtPaise(loansShort), other: money(unrecovered.other), total: fmtPaise(short),
        } : null,
        flags: Array.isArray(l.flags) ? l.flags : [],
        payment: {
          status: l.payment_status, paid_on: l.paid_on, paid_ref: l.paid_ref, reference: l.paid_ref, paid_amount: m(l.paid_amount),
        },
      };
    });
    res.json({ company, run: await runView(q, run, req), slips });
  } catch (e) { next(e); }
});

// ── GET /hr/runs/:month/variance (spec §12) ─────────────────────────────────

// Each line of the month against the same person's line in their latest finalised month before it. The change in
// payable is split into parts, each signed as it moves pay (a bigger recovery is a negative part):
//   revision    a new pay setup's base: Δbase × (this month's basic ÷ its base); all of Δbasic when the basis changed
//   attendance  the rest of Δbasic, when days moved (paid days or hours, days in the month, days not employed) or
//               the setup changed; with neither, a basic that moved is left unexplained
//   ot, holiday, misc       the change in that earning
//   advance, loan           minus the change in that recovery
//   other       bonus, earning adjustments, a contractor's bill, less misc and adjustment deductions, paid
//               separately and the rounding line
// unexplained is whatever of the change the parts do not cover (a basic that moved for no reason, the floor of a
// payable that paid separately took below 0, stored figures that do not add up). A person with no earlier finalised
// line has nothing to compare with: previous_month, change, parts and unexplained are null.
const VARIANCE_COLS = ['basic', 'ot_amount', 'holiday_amount', 'misc_earning', 'bonus', 'adj_earnings', 'misc_deduction',
  'adj_deductions', 'loan_recovery', 'advance_recovery', 'paid_separately', 'rounding', 'payable'];
const VARIANCE_SELECT = `l.person_id, l.pay_setup_id, l.days::text AS days, l.days_not_employed::text AS days_not_employed,
  l.breakdown, ${VARIANCE_COLS.map((c) => `l.${c}::text AS ${c}`).join(', ')}`;

const basicQty = (line) => {
  const c = (Array.isArray(line.breakdown) ? line.breakdown : []).find((x) => x?.code === 'BASIC' || x?.code === 'BILL');
  return given(c?.qty) ? String(c.qty) : null;
};
const sameQty = (a, b) => {
  if (!given(a) || !given(b)) return !given(a) && !given(b);
  try { return cmp(rat(a), rat(b)) === 0; } catch { return a === b; }
};

function varianceOf(now, prev, setups) {
  const d = (c) => paiseOf(now[c]) - paiseOf(prev[c]);
  const dBasic = d('basic');
  const sNow = setups.get(now.pay_setup_id) ?? null;
  const sPrev = setups.get(prev.pay_setup_id) ?? null;
  const setupChanged = now.pay_setup_id !== prev.pay_setup_id;
  const contract = sNow?.pay_basis === 'contract' && sPrev?.pay_basis === 'contract';
  let revision = 0n;
  let attendance = 0n;
  let bill = 0n;
  if (contract) {
    bill = dBasic;                                   // a contractor's basic is the month's bill
  } else {
    if (setupChanged) {
      const baseNow = given(sNow?.base) ? rat(sNow.base) : null;
      const basePrev = given(sPrev?.base) ? rat(sPrev.base) : null;
      if (!sNow || !sPrev || sNow.pay_basis !== sPrev.pay_basis || !baseNow || !basePrev || isZero(baseNow)) {
        revision = dBasic;
      } else {
        revision = toPaise(mul(sub(baseNow, basePrev), div(rat(now.basic ?? '0'), baseNow)));
      }
    }
    const daysMoved = !sameQty(basicQty(now), basicQty(prev)) || !sameQty(now.days, prev.days)
      || !sameQty(now.days_not_employed, prev.days_not_employed);
    if (setupChanged || daysMoved) attendance = dBasic - revision;
  }
  const parts = {
    revision,
    attendance,
    ot: d('ot_amount'),
    holiday: d('holiday_amount'),
    misc: d('misc_earning'),
    advance: -d('advance_recovery'),
    loan: -d('loan_recovery'),
    other: bill + d('bonus') + d('adj_earnings') - d('misc_deduction') - d('adj_deductions') - d('paid_separately') + d('rounding'),
  };
  const change = d('payable');
  const explained = Object.values(parts).reduce((t, v) => t + v, 0n);
  return {
    change: fmtPaise(change),
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, fmtPaise(v)])),
    unexplained: fmtPaise(change - explained),
  };
}

// ── GET /hr/runs/:month/compare — this month against the month before (owner's request 2026-11-17) ──────────────
// "When we take November's payroll there should be a comparison at the top with KPIs: this much percentage impact
// against the previous month, salary down by this much, overtime this much percentage." For each of the two runs
// (whatever their status): people, gross, basic, overtime, holiday, deductions (advance, loan), payable, and overtime
// as a share of gross; and person by person, for people in both months, how many have payable down / up by more
// than the change-on-last-month warning (hr.settings.variance_warn_pct, default 25%), with names. Joined = only this
// month; left = only last month. A restricted login's hidden people are left out of everything. No run this month or
// last: that side is null.
const COMPARE_MONEY = ['gross', 'basic', 'ot_amount', 'holiday_amount', 'total_deductions', 'advance_recovery', 'loan_recovery', 'payable'];
r.get('/hr/runs/:month/compare', requireHr('viewer'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const [y, m] = month.split('-').map(Number);
    const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
    const ex = hiddenIds(req);
    const [setting] = await q(`SELECT value FROM hr.settings WHERE key = 'variance_warn_pct'`);
    const pct = Number(setting?.value ?? 25) > 0 ? Number(setting?.value ?? 25) : 25;
    const side = async (mm) => {
      const [run] = await q(`SELECT id, month, status, finalised_at FROM hr.runs WHERE month = $1`, [mm]);
      if (!run) return null;
      const lines = await q(
        `SELECT l.person_id, p.name, l.loan_recoveries, ${COMPARE_MONEY.map((c) => `l.${c}::text AS ${c}`).join(', ')}
           FROM hr.run_lines l JOIN hr.people p ON p.id = l.person_id
          WHERE l.run_id = $1 AND l.person_id <> ALL($2::int[]) ORDER BY l.person_id`, [run.id, ex]);
      const sums = Object.fromEntries(COMPARE_MONEY.map((c) => [c, 0n]));
      for (const l of lines) for (const c of COMPARE_MONEY) sums[c] += toPaise(rat(l[c] ?? '0'));
      // Loans still owed after the month (2026-11-17: "also add the loan amount which is outstanding"), as the payslips
      // read them: a finalised month as at its finalising, an open one today's balance less what its lines recover.
      let loansOut = 0n;
      let loansOpen = 0;
      let loanPeople = 0;
      for (const list of (await slipLoans(q, run, lines)).values()) {
        let owes = false;
        for (const ln of list) {
          const o = toPaise(rat(ln.outstanding_after));
          if (o > 0n) { loansOut += o; loansOpen += 1; owes = true; }
        }
        if (owes) loanPeople += 1;
      }
      return {
        month: mm, status: run.status, people: lines.length, lines,
        loans_outstanding: fmtPaise(loansOut), loans_open: loansOpen, loan_people: loanPeople,
        ...Object.fromEntries(COMPARE_MONEY.map((c) => [c, fmtPaise(sums[c])])),
        ot_share_pct: sums.gross > 0n ? Number((sums.ot_amount * 10000n) / sums.gross) / 100 : 0,
      };
    };
    const now = await side(month);
    const before = await side(prev);
    let people = null;
    if (now && before) {
      const was = new Map(before.lines.map((l) => [l.person_id, l]));
      const is = new Map(now.lines.map((l) => [l.person_id, l]));
      const down = [];
      const up = [];
      for (const l of now.lines) {
        const p = was.get(l.person_id);
        if (!p) continue;
        const a = toPaise(rat(p.payable ?? '0'));
        const b = toPaise(rat(l.payable ?? '0'));
        if (a <= 0n) continue;
        const change = Number(((b - a) * 10000n) / a) / 100;
        const row = { person_id: l.person_id, name: l.name, previous: fmtPaise(a), payable: fmtPaise(b), change_pct: change };
        if (change <= -pct) down.push(row);
        else if (change >= pct) up.push(row);
      }
      people = {
        threshold_pct: pct,
        down: down.sort((x, z) => x.change_pct - z.change_pct),
        up: up.sort((x, z) => z.change_pct - x.change_pct),
        joined: now.lines.filter((l) => !was.has(l.person_id)).map((l) => ({ person_id: l.person_id, name: l.name })),
        left: before.lines.filter((l) => !is.has(l.person_id)).map((l) => ({ person_id: l.person_id, name: l.name })),
      };
    }
    const strip = (x) => (x ? (({ lines, ...rest }) => rest)(x) : null);
    res.json({ month, previous_month: prev, now: strip(now), before: strip(before), people });
  } catch (e) { next(e); }
});

r.get('/hr/runs/:month/variance', requireHr('viewer'), async (req, res, next) => {
  try {
    const month = monthOf(req.params.month);
    const [run] = await q(`SELECT id FROM hr.runs WHERE month = $1`, [month]);
    if (!run) return res.json([]);
    const lines = await q(
      `SELECT ${VARIANCE_SELECT}, p.code, p.name
         FROM hr.run_lines l JOIN hr.people p ON p.id = l.person_id
        WHERE l.run_id = $1 ORDER BY l.person_id`, [run.id]);
    if (!lines.length) return res.json([]);
    const previous = await q(
      `SELECT DISTINCT ON (l.person_id) ${VARIANCE_SELECT}, r.month
         FROM hr.run_lines l JOIN hr.runs r ON r.id = l.run_id
        WHERE r.status = 'finalised' AND r.month < $1 AND l.person_id = ANY($2::int[])
        ORDER BY l.person_id, r.month DESC`, [month, lines.map((l) => l.person_id)]);
    const prevOf = new Map(previous.map((l) => [l.person_id, l]));
    const setupIds = [...new Set([...lines, ...previous].map((l) => l.pay_setup_id).filter(given))];
    const setups = new Map(setupIds.length ? (await q(
      `SELECT id, pay_basis, base::text AS base FROM hr.pay_setups WHERE id = ANY($1::int[])`, [setupIds]))
      .map((s) => [s.id, s]) : []);
    res.json(lines.map((now) => {
      const prev = prevOf.get(now.person_id);
      const base = {
        person_id: now.person_id, code: now.code, name: now.name, month,
        payable: money(now.payable), previous_month: prev?.month ?? null, previous_payable: prev ? money(prev.payable) : null,
      };
      if (!prev) return { ...base, change: null, parts: null, unexplained: null };
      return { ...base, ...varianceOf(now, prev, setups) };
    }));
  } catch (e) { next(e); }
});

export default r;
