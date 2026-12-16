// Payroll runs (spec §12): one run per month. A draft is recalculated from its inputs as often as
// wanted, and nothing a recalculation does touches a ledger. Finalising an approved run is the ONE place a
// payroll posts to the advance and loan ledgers: once, in the caller's transaction, all or nothing.
//
//   ensureRun(qc, month, userId)        the month's run; a new draft if there is none
//   recalcRun(qc, run, {personIds})     recompute a draft's lines (everyone, or the people named), store them
//   finaliseRun(qc, run, req)           approved → finalised: recompute, check nothing moved, post, stamp, audit
//   linesHash(line)                     sha256 over the engine inputs that decide a line's pay
//
// `qc` is the query function of the caller's transaction (db.js tx()); nothing here uses the pool, which
// on Vercel's one-client pool would wait on itself inside a transaction.
//
// One line per included person (run_inputs.include = true). Its engine input is built from:
//   person     status, joined_on, exited_on, pay channel kind, whether bank details are on file
//   setup      the pay setup in force for the month (effectiveSetup); a formula holiday with no divisor
//              takes the policy's holiday_divisor_default (Ruling T2-h)
//   inputs     run_inputs, with advance_given replaced by the month's NEW advance (spec §9 item 7):
//              'extra' → the sheet's figure; 'total' (default) → max(0, sheet − in-app advances of the
//              month), warning ADVANCE_BELOW_RECORDED when the sheet is below what the app recorded
//   balances   the posted advance balance; each active loan oldest first with its due and outstanding
//   adjustments  approved ones covering the month, by id
//   policy     runs.policy: refreshed from hr.settings by every draft recalculation, frozen from submit on
//              (Ruling T7-b)
//   previous   the person's line in the latest finalised run before this month (only for VARIANCE)
// inputs_hash is linesHash() of all of it but `previous`, plus the engine version: everything that decides
// pay. If computeLine throws for one person (input it refuses), that person's line is stored with zero
// amounts and the block flag ENGINE_ERROR carrying the message, and the rest of the run goes on (T2-d).
//
// Finalising locks, in this order: the run row (FOR UPDATE), then the run's people and their loans
// (FOR UPDATE, ascending id). Any insert into advance_txns or loan_txns for those people takes a KEY SHARE
// lock on the same rows, so the ledgers cannot move between the recompute and the postings. A writer that
// REDUCES a balance (waive, prepay) must take the same lock before it reads the balance it checks against.
//
// Postings are dated in plant time: an advance from the month's sheet on the month's last day (or today,
// if that is earlier), a recovery on the day it was finalised, because it was worked out from the balance
// as it stood that day. A payroll_recovery is found by its run, never its date (loans.js). In the same
// transaction, every loan those recoveries pay off (outstanding exactly 0) is closed, each with its own
// audit row (Ruling T7-d).
//
// Months go forward only (Ruling T7-c): once a month is finalised, no earlier month can be started
// (ensureRun) or finalised (finaliseRun): 409 MONTH_BEFORE_FINALISED. A correction to an old month goes
// into the next open month as an adjustment. A run left behind that way (made by hand, or created in a
// race with a later finalise) can never post, so it does not hold later months back: PREVIOUS_MONTH_OPEN
// looks only at runs after the latest finalised month.
//
// runs.totals carries its money as exact 2-dp decimal strings ('46758.00'), never JS numbers: the API
// passes them through and the client formats strings (Ruling T7-e).
//
// Refusals carry their code twice: err.code for callers in process, and err.body.code, because app.js's
// error handler sends `{ error: err.message, ...err.body }` and nothing else.

import { createHash } from 'node:crypto';
import { computeLine, effectiveSetup, daysInMonthOf, ENGINE_VERSION } from './engine.js';
import { rat, sub, neg, cmp, toPaise, fmtPaise, fmtDecimal } from './money.js';
import { advanceBalances, loanPositions, inAppAdvancesInMonth } from './ledger.js';
import { loanOutstanding } from './loans.js';
import { hrAudit } from './audit.js';
import { levelAtLeast } from './access.js';
import { PLANT_TODAY_SQL } from '../plant-calendar.js';

const ZERO = rat(0);
const INT4_MAX = 2147483647;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

// ── Small helpers ─────────────────────────────────────────────────────

function fail(status, code, message, more = {}) {
  return Object.assign(new Error(message), { status, code, body: { code, ...more } });
}

const given = (v) => v !== null && v !== undefined;
const money = (v) => (given(v) ? fmtPaise(toPaise(rat(v))) : null);       // exact, to paise: '1500.00'
const qty = (v) => (given(v) ? fmtDecimal(rat(v)) : null);                 // exact: '8', '71.5517'
const paise = (v) => (given(v) ? toPaise(rat(v)) : null);

// An int4 id, from a number or a numeric string; anything else is null.
function idOrNull(raw) {
  const id = typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : raw;
  return Number.isSafeInteger(id) && id > 0 && id <= INT4_MAX ? id : null;
}

function runIdOf(run) {
  const raw = run !== null && typeof run === 'object' ? run.id : run;
  const id = idOrNull(raw);
  if (id === null) throw new TypeError(`runs: not a run id: ${JSON.stringify(raw)}`);
  return id;
}

function idsOf(personIds) {
  if (!Array.isArray(personIds)) throw new TypeError('runs: personIds must be an array of person ids');
  const ids = personIds.map((raw) => {
    const id = idOrNull(raw);
    if (id === null) throw new TypeError(`runs: not a person id: ${JSON.stringify(raw)}`);
    return id;
  });
  return [...new Set(ids)].sort((a, b) => a - b);
}

const INDIAN = new Intl.NumberFormat('en-IN');
// '1234567.50' → '₹12,34,567.50' (the whole part through Intl as a BigInt, so it stays exact).
function inr(text) {
  const minus = text.startsWith('-');
  const [whole, fraction] = (minus ? text.slice(1) : text).split('.');
  return `${minus ? '-' : ''}₹${INDIAN.format(BigInt(whole))}.${fraction}`;
}

const LEVEL_RANK = { block: 0, warn: 1, info: 2 };
const byLevel = (flags) => [...flags].sort((a, b) => (LEVEL_RANK[a.level] ?? 3) - (LEVEL_RANK[b.level] ?? 3));
const isBlocked = (flags) => (flags || []).some((f) => f?.level === 'block');

// ── linesHash ─────────────────────────────────────────────────────────

// Canonical JSON: object keys sorted at every depth, no spaces, a property whose value is undefined left
// out (as JSON.stringify does). Only plain objects, arrays, strings, finite numbers, booleans and null can
// be hashed: anything else (a Date, a BigInt, a Map, NaN) would have no single spelling, or would hash as
// {} and collide, so it throws.
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`linesHash: ${value} has no JSON spelling`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
  }
  const kind = typeof value === 'object' ? Object.prototype.toString.call(value) : typeof value;
  throw new TypeError(`linesHash: cannot hash a ${kind}`);
}

export function linesHash(line) {
  return createHash('sha256').update(canonical(line)).digest('hex');
}

// ── Policy ────────────────────────────────────────────────────────────

const POLICY_KEYS = ['rounding', 'ot_high_hours', 'deduction_warn_pct', 'variance_warn_pct', 'holiday_divisor_default'];
const ENGINE_POLICY_KEYS = ['rounding', 'ot_high_hours', 'deduction_warn_pct', 'variance_warn_pct'];
const HOLIDAY_DIVISOR_DEFAULT = '30.5';             // the seeded setting, should its row ever be missing

// The policy keys from hr.settings, as stored (JSON values); a missing key stays missing.
async function currentPolicy(qc) {
  const rows = await qc(`SELECT key, value FROM hr.settings WHERE key = ANY($1::text[]) ORDER BY key`, [POLICY_KEYS]);
  const policy = {};
  for (const r of rows) if (given(r.value)) policy[r.key] = r.value;
  return policy;
}

const enginePolicy = (policy) => Object.fromEntries(
  ENGINE_POLICY_KEYS.filter((k) => given(policy[k])).map((k) => [k, policy[k]]),
);

// ── The engine input, person by person ────────────────────────────────

const INPUT_QTY = ['ot_hours', 'absent_days', 'paid_leave_days', 'hours_worked'];
const INPUT_MONEY = ['misc_earning', 'misc_deduction', 'bonus', 'bill_amount', 'holiday_override', 'paid_separately',
  'advance_recovery_override', 'loan_recovery_override'];
const INPUT_SELECT = [...INPUT_QTY, ...INPUT_MONEY, 'advance_given'].map((c) => `${c}::text AS ${c}`).join(', ');

function engineSetup(row, policy) {
  const setup = {
    id: row.id,
    pay_basis: row.pay_basis,
    base: money(row.base),
    absence_basis: row.absence_basis,
    absence_divisor: qty(row.absence_divisor),
    ot_hours_per_day: qty(row.ot_hours_per_day),
    ot_multiplier: qty(row.ot_multiplier),
    ot_fixed_rate: money(row.ot_fixed_rate),
    holiday_mode: row.holiday_mode,
    holiday_divisor: qty(row.holiday_divisor),
    holiday_multiplier: qty(row.holiday_multiplier),
    holiday_fixed: money(row.holiday_fixed),
  };
  if (setup.holiday_mode === 'formula' && setup.holiday_divisor === null) {
    setup.holiday_divisor = qty(given(policy.holiday_divisor_default) ? policy.holiday_divisor_default : HOLIDAY_DIVISOR_DEFAULT);
  }
  return setup;
}

// The month's NEW advance and, when the sheet is below what the app already recorded, the warning.
function newAdvance(row, recorded) {
  if (row.advance_mode !== 'total' && row.advance_mode !== 'extra') {
    throw new TypeError(`advance_mode must be total or extra, got ${JSON.stringify(row.advance_mode)}`);
  }
  const sheet = money(row.advance_given);
  if (row.advance_mode === 'extra' || sheet === null) return { advance: sheet, flag: null };
  const rest = sub(rat(sheet), rat(recorded));
  if (cmp(rest, ZERO) >= 0) return { advance: money(rest), flag: null };
  return {
    advance: money(ZERO),
    flag: {
      level: 'warn',
      code: 'ADVANCE_BELOW_RECORDED',
      message: `The sheet's advance of ${inr(sheet)} is less than the ${inr(money(recorded))} already given in the app `
        + 'this month, so nothing more is added; the advances given in the app are still recovered',
    },
  };
}

function engineInputs(row, advance) {
  const inputs = {};
  for (const k of INPUT_QTY) inputs[k] = qty(row[k]);
  for (const k of INPUT_MONEY) inputs[k] = money(row[k]);
  inputs.advance_given = advance;
  return inputs;
}

const engineAdjustment = (a) => ({
  id: a.id,
  kind: a.kind,
  label: [a.description, a.category].find((v) => typeof v === 'string' && v.trim() !== '') ?? null,
  amount: money(a.amount),
});

const enginePrevious = (l) => ({
  gross: money(l.gross),
  components: { BASIC: money(l.basic), OT: money(l.ot_amount), HOLIDAY: money(l.holiday_amount), MISC: money(l.misc_earning) },
});

// ── Lines as stored ───────────────────────────────────────────────────

// Every amount of an engine result (engine.js MONEY_FIELDS), each a run_lines NUMERIC(12,2) column.
const LINE_MONEY = ['daily_rate', 'basic', 'ot_amount', 'holiday_amount', 'misc_earning', 'bonus', 'adj_earnings',
  'gross', 'misc_deduction', 'adj_deductions', 'loan_recovery', 'advance_recovery', 'total_deductions',
  'paid_separately', 'net_before_cap', 'net', 'payable', 'rounding', 'advance_given', 'carried_advance'];
const MONEY_CAP = rat('10000000000');               // NUMERIC(12,2) holds less than 10^10

const LINE_COLUMNS = [
  ['person_id', 'integer'], ['pay_setup_id', 'integer'], ['engine_version', 'text'], ['inputs_hash', 'text'],
  ['days', 'numeric'], ['present_days', 'numeric'], ['days_not_employed', 'numeric'],
  ...LINE_MONEY.map((c) => [c, 'numeric']),
  ['loan_recoveries', 'jsonb'], ['unrecovered', 'jsonb'], ['flags', 'jsonb'], ['breakdown', 'jsonb'],
  ['exact', 'jsonb'], ['pay_channel', 'text'],
];
const LINE_NAMES = LINE_COLUMNS.map(([c]) => c);

// Every line in one statement, in person order (so the people rows its foreign keys touch are locked in
// the same order finaliseRun locks them). Payment columns are never written here.
const UPSERT_LINES = `
  INSERT INTO hr.run_lines (run_id, ${LINE_NAMES.join(', ')})
  SELECT $1::integer, ${LINE_NAMES.map((c) => `x.${c}`).join(', ')}
    FROM jsonb_to_recordset($2::jsonb) AS x(${LINE_COLUMNS.map(([c, t]) => `${c} ${t}`).join(', ')})
   ORDER BY x.person_id
  ON CONFLICT (run_id, person_id) DO UPDATE SET
    ${LINE_NAMES.filter((c) => c !== 'person_id').map((c) => `${c} = EXCLUDED.${c}`).join(', ')},
    computed_at = now()
  RETURNING *`;

function lineRow(ctx, personId, setupId, hash, result, extraFlags) {
  const line = {
    person_id: personId,
    pay_setup_id: setupId,
    engine_version: result.engine_version,
    inputs_hash: hash,
    days: String(ctx.daysInMonth),
    present_days: result.present_days,
    days_not_employed: result.days_not_employed,
    ...Object.fromEntries(LINE_MONEY.map((k) => [k, result[k]])),
    loan_recoveries: result.loan_recoveries,
    unrecovered: result.unrecovered,
    flags: byLevel([...result.flags, ...extraFlags]),
    breakdown: result.components,
    exact: result.exact,
    pay_channel: ctx.people.get(personId)?.pay_channel ?? null,
  };
  for (const k of LINE_MONEY) {
    const v = rat(line[k]);
    if (cmp(v, MONEY_CAP) >= 0 || cmp(v, neg(MONEY_CAP)) <= 0) {
      throw new RangeError(`${k} of ${line[k]} is too large to store`);
    }
  }
  return line;
}

function errorRow(ctx, personId, setupId, hash, error) {
  return {
    person_id: personId,
    pay_setup_id: setupId,
    engine_version: ENGINE_VERSION,
    inputs_hash: hash,
    days: String(ctx.daysInMonth),
    present_days: '0',
    days_not_employed: '0',
    ...Object.fromEntries(LINE_MONEY.map((k) => [k, money(ZERO)])),
    loan_recoveries: [],
    unrecovered: { advance: money(ZERO), loans: [], other: money(ZERO) },
    flags: [{ level: 'block', code: 'ENGINE_ERROR', message: String(error?.message ?? error) }],
    breakdown: [],
    exact: null,
    pay_channel: ctx.people?.get(personId)?.pay_channel ?? null,
  };
}

// ── Loading a run's inputs, and computing its lines ───────────────────

const groupBy = (rows, key) => {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r[key])) by.set(r[key], []);
    by.get(r[key]).push(r);
  }
  return by;
};

// Everything the lines of `run` are computed from, for the included people (all, or those in `scope`).
// Rows stay as read (text); computeOne() turns them into engine input, inside its own try.
async function loadContext(qc, run, policy, scope) {
  const month = run.month;
  const inputs = await qc(
    `SELECT person_id, include, advance_mode, ${INPUT_SELECT}
       FROM hr.run_inputs
      WHERE run_id = $1${scope ? ' AND person_id = ANY($2::int[])' : ''}
      ORDER BY person_id`,
    scope ? [run.id, scope] : [run.id],
  );
  const included = inputs.filter((r) => r.include === true);
  const ids = included.map((r) => r.person_id);
  const ctx = {
    month, daysInMonth: run.days_in_month, policy, ids,
    inputs: new Map(included.map((r) => [r.person_id, r])),
    people: new Map(), setups: new Map(), adjustments: new Map(), previous: new Map(),
    advances: new Map(), loans: new Map(), inApp: new Map(),
  };
  if (!ids.length) return ctx;

  const people = await qc(
    `SELECT p.id, p.status, p.joined_on::text AS joined_on, p.exited_on::text AS exited_on, p.pay_channel,
            p.parent_id, coalesce(nullif(btrim(p.display_name), ''), p.name) AS shown_name,
            c.kind AS pay_channel_kind,
            (coalesce(btrim(p.bank_account), '') <> '' AND coalesce(btrim(p.bank_ifsc), '') <> '') AS has_bank_details
       FROM hr.people p
       LEFT JOIN hr.pay_channels c ON c.code = p.pay_channel
      WHERE p.id = ANY($1::int[])`,
    [ids],
  );
  ctx.people = new Map(people.map((p) => [p.id, p]));
  // Sub-accounts (2026-11-15): main account id → its sub-accounts in this run, each worked out before it.
  ctx.subsOf = new Map();
  for (const p of people) {
    if (p.parent_id !== null && p.parent_id !== undefined && ctx.people.has(p.parent_id)) {
      if (!ctx.subsOf.has(p.parent_id)) ctx.subsOf.set(p.parent_id, []);
      ctx.subsOf.get(p.parent_id).push(p.id);
    }
  }
  ctx.setups = groupBy(await qc(
    `SELECT id, person_id, effective_from::text AS effective_from, pay_basis, base::text AS base, absence_basis,
            absence_divisor::text AS absence_divisor, ot_hours_per_day::text AS ot_hours_per_day,
            ot_multiplier::text AS ot_multiplier, ot_fixed_rate::text AS ot_fixed_rate, holiday_mode,
            holiday_divisor::text AS holiday_divisor, holiday_multiplier::text AS holiday_multiplier,
            holiday_fixed::text AS holiday_fixed
       FROM hr.pay_setups
      WHERE person_id = ANY($1::int[]) AND effective_from <= $2::date
      ORDER BY person_id, effective_from, id`,
    [ids, `${month}-01`],
  ), 'person_id');
  // Balances as at the month's end: money handed over after it belongs to a later month (ledger.js).
  ctx.advances = await advanceBalances(qc, ids, month);
  ctx.loans = await loanPositions(qc, ids, month, month);
  ctx.inApp = await inAppAdvancesInMonth(qc, ids, month);
  ctx.adjustments = groupBy(await qc(
    `SELECT id, person_id, kind, amount::text AS amount, description, category
       FROM hr.adjustments
      WHERE person_id = ANY($1::int[]) AND status = 'approved'
        AND start_month <= $2 AND coalesce(end_month, start_month) >= $2
      ORDER BY person_id, id`,
    [ids, month],
  ), 'person_id');
  const previous = await qc(
    `SELECT l.person_id, l.gross::text AS gross, l.basic::text AS basic, l.ot_amount::text AS ot_amount,
            l.holiday_amount::text AS holiday_amount, l.misc_earning::text AS misc_earning
       FROM hr.run_lines l
      WHERE l.run_id = (SELECT r.id FROM hr.runs r WHERE r.status = 'finalised' AND r.month < $2
                         ORDER BY r.month DESC LIMIT 1)
        AND l.person_id = ANY($1::int[])`,
    [ids, month],
  );
  ctx.previous = new Map(previous.map((l) => [l.person_id, l]));
  return ctx;
}

// One person's line. Whatever stops it (input the engine refuses, a figure too large to store) stops only
// this line: it is stored with zero amounts and the block flag ENGINE_ERROR.
function computeOne(ctx, personId, extra = []) {
  let setupId = null;
  let hash = null;
  try {
    const row = ctx.inputs.get(personId);
    const person = ctx.people.get(personId);
    if (!person) throw new Error(`person ${personId} was not found`);
    const setupRow = effectiveSetup(ctx.setups.get(personId) ?? [], ctx.month);
    setupId = setupRow?.id ?? null;
    const { advance, flag } = newAdvance(row, ctx.inApp.get(personId) ?? money(ZERO));
    const engineInput = {
      month: ctx.month,
      daysInMonth: ctx.daysInMonth,
      person: {
        status: person.status,
        joined_on: person.joined_on,
        exited_on: person.exited_on,
        pay_channel_kind: person.pay_channel_kind,
        has_bank_details: person.has_bank_details === true,
      },
      setup: setupRow ? engineSetup(setupRow, ctx.policy) : null,
      inputs: engineInputs(row, advance),
      balances: { advance: ctx.advances.get(personId) ?? money(ZERO), loans: ctx.loans.get(personId) ?? [] },
      adjustments: [...(ctx.adjustments.get(personId) ?? []).map(engineAdjustment), ...extra],
      policy: enginePolicy(ctx.policy),
    };
    hash = linesHash({ engine_version: ENGINE_VERSION, ...engineInput });
    const before = ctx.previous.get(personId);
    const result = computeLine({ ...engineInput, previous: before ? enginePrevious(before) : null });
    return lineRow(ctx, personId, setupId, hash, result, flag ? [flag] : []);
  } catch (error) {
    return errorRow(ctx, personId, setupId, hash, error);
  }
}

async function lockRun(qc, runId) {
  const [row] = await qc(`SELECT * FROM hr.runs WHERE id = $1 FOR UPDATE`, [runId]);
  if (!row) throw fail(404, 'RUN_NOT_FOUND', 'Payroll run not found');
  return row;
}

// runs.totals: every line of the run added up exactly, with counts and a split by pay channel.
// Amounts are 2-dp strings.
const TOTAL_MONEY = ['gross', 'total_deductions', 'net', 'paid_separately', 'payable', 'rounding',
  'advance_given', 'advance_recovery', 'loan_recovery', 'carried_advance'];

// exclude: person ids left out of the totals (a restricted login's hidden people, hr/privacy.js).
export async function totalsOf(qc, runId, { exclude = [] } = {}) {
  const lines = await qc(
    `SELECT person_id, pay_channel, flags, ${TOTAL_MONEY.map((c) => `${c}::text AS ${c}`).join(', ')}
       FROM hr.run_lines WHERE run_id = $1 AND person_id <> ALL($2::int[]) ORDER BY person_id`,
    [runId, exclude],
  );
  const sum = Object.fromEntries(TOTAL_MONEY.map((c) => [c, 0n]));
  const channels = new Map();
  let blocked = 0;
  for (const l of lines) {
    for (const c of TOTAL_MONEY) sum[c] += paise(l[c]) ?? 0n;
    if (isBlocked(l.flags)) blocked += 1;
    const key = l.pay_channel ?? null;
    if (!channels.has(key)) channels.set(key, { pay_channel: key, lines: 0, payable: 0n, carried_advance: 0n });
    const ch = channels.get(key);
    ch.lines += 1;
    ch.payable += paise(l.payable) ?? 0n;
    ch.carried_advance += paise(l.carried_advance) ?? 0n;
  }
  const order = (a, b) => (a.pay_channel === null) - (b.pay_channel === null)
    || (a.pay_channel < b.pay_channel ? -1 : a.pay_channel > b.pay_channel ? 1 : 0);
  return {
    lines: lines.length,
    blocked,
    ...Object.fromEntries(TOTAL_MONEY.map((c) => [c, fmtPaise(sum[c])])),
    by_channel: [...channels.values()].sort(order).map((ch) => ({
      pay_channel: ch.pay_channel, lines: ch.lines, payable: fmtPaise(ch.payable), carried_advance: fmtPaise(ch.carried_advance),
    })),
  };
}

// ── Month order (Ruling T7-c) ─────────────────────────────────────────

// The latest finalised month after `month`, or null. While there is one, `month` is closed for good.
async function laterFinalised(qc, month) {
  const [row] = await qc(
    `SELECT month FROM hr.runs WHERE status = 'finalised' AND month > $1 ORDER BY month DESC LIMIT 1`,
    [month],
  );
  return row?.month ?? null;
}

const monthClosed = (month, latest, what) => fail(409, 'MONTH_BEFORE_FINALISED',
  `Payroll for ${month} can no longer be ${what}: ${latest} is already finalised. `
  + 'Put corrections into the next open month as adjustments', { month: latest });

// ── ensureRun ─────────────────────────────────────────────────────────

// The month's run, as it is; when there is none, a new draft with the month's length, the engine version
// and the policy from hr.settings. A month before the latest finalised one is not started (409
// MONTH_BEFORE_FINALISED). Creating a run from a GET would leave an empty draft that blocks finalising
// every later month (PREVIOUS_MONTH_OPEN), so call it on writes only.
export async function ensureRun(qc, month, userId) {
  if (typeof month !== 'string' || !MONTH.test(month)) {
    throw fail(400, 'BAD_MONTH', `A payroll month looks like 2026-08, got ${JSON.stringify(month)}`);
  }
  const [existing] = await qc(`SELECT * FROM hr.runs WHERE month = $1`, [month]);
  if (existing) return existing;
  const latest = await laterFinalised(qc, month);
  if (latest) throw monthClosed(month, latest, 'started');
  const policy = await currentPolicy(qc);
  const [created] = await qc(
    `INSERT INTO hr.runs (month, status, days_in_month, engine_version, policy, prepared_by, prepared_at)
     VALUES ($1, 'draft', $2, $3, $4::jsonb, $5::integer, now())
     ON CONFLICT (month) DO NOTHING
     RETURNING *`,
    [month, daysInMonthOf(month), ENGINE_VERSION, JSON.stringify(policy), idOrNull(userId)],
  );
  if (created) return created;
  const [raced] = await qc(`SELECT * FROM hr.runs WHERE month = $1`, [month]);   // created meanwhile by another call
  return raced;
}

// ── recalcRun ─────────────────────────────────────────────────────────

// Recompute a draft's lines and store them; posts nothing. With personIds, only those people are
// recomputed (the totals still cover every line), unless the policy or the engine changed since the last
// recalculation: then every line is, so a run's lines are always computed under runs.policy. A person left
// out (include = false, or no inputs row) loses their line.
//
// submitted: true (owner's request 2026-11-04, "make the inputs editable"): one or more people of a SUBMITTED run
// are recomputed after their inputs were typed again, under the run's frozen policy (submit froze it), and the run
// stays submitted. Only with personIds; the caller undoes those people's line approvals. Finalise still recomputes
// every line and compares it with the stored one, so a line stored here is exactly what finalise expects.
// ── Sub-accounts (owner's request 2026-11-15) ────────────────────────────────────────────────────────────
// "Gangadhari is the sub account of Jiut": a sub-account keeps its own line, and what its pay could not cover —
// the advance and loan instalments it owed — is taken from its main account's pay the same month, as deductions
// on the main account's line with the codes ADJ:SUB<sub id>-ADV and ADJ:SUB<sub id>-LN<loan id>. At finalise
// those amounts are posted to the sub-account's own advance and loan ledgers, with its own recovery.
const SUB_CODE = /^ADJ:SUB(\d+)-(ADV|LN(\d+))$/;
export const subCodeOf = (code) => {
  const m = SUB_CODE.exec(String(code ?? ''));
  return m ? { subId: Number(m[1]), loanId: m[3] ? Number(m[3]) : null } : null;
};

// Every line of a run's people: sub-accounts and stand-alone people first, then each main account with what
// its sub-accounts left uncovered.
function computeAll(ctx) {
  const lines = new Map();
  for (const id of ctx.ids) if (!ctx.subsOf.has(id)) lines.set(id, computeOne(ctx, id));
  for (const id of ctx.ids) {
    if (!ctx.subsOf.has(id)) continue;
    const extra = [];
    for (const sub of ctx.subsOf.get(id)) {
      const u = lines.get(sub)?.unrecovered;
      const who = ctx.people.get(sub)?.shown_name ?? `#${sub}`;
      if (!u) continue;
      if (paise(u.advance) > 0n) {
        extra.push({ id: `SUB${sub}-ADV`, kind: 'deduction', amount: money(u.advance),
          label: `Sub-account ${who}: advance its pay did not cover` });
      }
      for (const l of u.loans ?? []) {
        if (paise(l.amount) > 0n) {
          extra.push({ id: `SUB${sub}-LN${l.loan_id}`, kind: 'deduction', amount: money(l.amount),
            label: `Sub-account ${who}: loan instalment its pay did not cover` });
        }
      }
    }
    const main = computeOne(ctx, id, extra);
    lines.set(id, main);
    // Say on both lines what moved (2026-11-15: "make this adjustment visible"): the sub-account is not short —
    // its main account covers it — and the main account's line names who it covers. Notes only: no money.
    const mainName = ctx.people.get(id)?.shown_name ?? `#${id}`;
    const covered = new Map();
    for (const b of Array.isArray(main.breakdown) ? main.breakdown : []) {
      const s = subCodeOf(b?.code);
      if (s && paise(b.amount) > 0n) covered.set(s.subId, (covered.get(s.subId) ?? 0n) + paise(b.amount));
    }
    for (const [subId, amount] of covered) {
      const subLine = lines.get(subId);
      if (!subLine) continue;
      const subName = ctx.people.get(subId)?.shown_name ?? `#${subId}`;
      // What the main account covers of the advance is not carried forward on the sub-account's line.
      const advCovered = paise(main.breakdown.find((b) => b?.code === `ADJ:SUB${subId}-ADV`)?.amount ?? '0') ?? 0n;
      if (advCovered > 0n && paise(subLine.carried_advance) > 0n) {
        const left = paise(subLine.carried_advance) - advCovered;
        subLine.carried_advance = fmtPaise(left > 0n ? left : 0n);
      }
      // Nor is it left as unrecovered or short (2026-11-17: November listed Gangadhari's covered ₹1,940 as carried over):
      // the next month's "carried forward", the short-pay count and reports read these.
      const takenOff = (left, code) => {
        const got = paise(main.breakdown.find((b) => b?.code === code)?.amount ?? '0') ?? 0n;
        const rest = (paise(left) ?? 0n) - got;
        return fmtPaise(rest > 0n ? rest : 0n);
      };
      const u = subLine.unrecovered ?? {};
      subLine.unrecovered = {
        ...u,
        advance: takenOff(u.advance ?? '0', `ADJ:SUB${subId}-ADV`),
        loans: (Array.isArray(u.loans) ? u.loans : [])
          .map((l) => ({ ...l, amount: takenOff(l.amount, `ADJ:SUB${subId}-LN${l.loan_id}`) }))
          .filter((l) => paise(l.amount) > 0n),
      };
      if (paise(subLine.net_before_cap) < 0n) {
        const nb = paise(subLine.net_before_cap) + amount;
        subLine.net_before_cap = fmtPaise(nb < 0n ? nb : 0n);
      }
      subLine.flags = byLevel([...subLine.flags, { level: 'info', code: 'COVERED_BY_MAIN', main_id: id, amount: fmtPaise(amount),
        message: `${inr(fmtPaise(amount))} its pay could not cover is taken from ${mainName}'s pay (main account) — not carried forward` }]);
      main.flags = byLevel([...main.flags, { level: 'info', code: 'COVERS_SUB', sub_id: subId, amount: fmtPaise(amount),
        message: `Covers ${inr(fmtPaise(amount))} for sub-account ${subName}, posted to ${subName}'s advance / loan` }]);
    }
  }
  return ctx.ids.map((id) => lines.get(id));
}

// A scope widened to whole families: a main account is worked out with its sub-accounts, and a sub-account's
// change moves its main account's line.
async function withFamily(qc, scope) {
  if (scope === null) return null;
  if (!scope.length) return scope;
  const rows = await qc(
    `SELECT id FROM hr.people
      WHERE id = ANY($1::int[]) OR parent_id = ANY($1::int[])
         OR id IN (SELECT parent_id FROM hr.people WHERE id = ANY($1::int[]) AND parent_id IS NOT NULL)
         OR parent_id IN (SELECT parent_id FROM hr.people WHERE id = ANY($1::int[]) AND parent_id IS NOT NULL)`,
    [scope]);
  return [...new Set([...scope, ...rows.map((r) => r.id)])].sort((a, b) => a - b);
}

// The people whose pay is worked out together with these: main accounts and their sub-accounts.
export const familyOf = (qc, personIds) => withFamily(qc, idsOf(personIds));

// reopened: one person sent back out of a submitted or approved month (hr/line-changes.js), worked out as `submitted` is.
export async function recalcRun(qc, run, { personIds, submitted = false, reopened = false } = {}) {
  const runId = runIdOf(run);
  let scope = await withFamily(qc, personIds === undefined || personIds === null ? null : idsOf(personIds));
  const locked = await lockRun(qc, runId);
  const inSubmitted = scope !== null && (((submitted || reopened) && locked.status === 'submitted') || (reopened && locked.status === 'approved'));
  if (locked.status !== 'draft' && !inSubmitted) throw fail(409, 'RUN_LOCKED', 'Run is not a draft');

  if (inSubmitted) {
    const ctx = await loadContext(qc, locked, locked.policy ?? {}, scope);
    const lines = computeAll(ctx);
    await qc(
      `DELETE FROM hr.run_lines WHERE run_id = $1 AND person_id <> ALL($2::int[]) AND person_id = ANY($3::int[])`,
      [locked.id, ctx.ids, scope],
    );
    const stored = lines.length ? await qc(UPSERT_LINES, [locked.id, JSON.stringify(lines)]) : [];
    const totals = await totalsOf(qc, locked.id);
    const [updated] = await qc(`UPDATE hr.runs SET totals = $2::jsonb WHERE id = $1 RETURNING *`, [locked.id, JSON.stringify(totals)]);
    return { lines: stored.sort((a, b) => a.person_id - b.person_id), totals, run: updated };
  }

  const policy = await currentPolicy(qc);
  if (canonical(policy) !== canonical(locked.policy ?? {}) || locked.engine_version !== ENGINE_VERSION) scope = null;
  const ctx = await loadContext(qc, locked, policy, scope);
  const lines = computeAll(ctx);

  await qc(
    `DELETE FROM hr.run_lines
      WHERE run_id = $1 AND person_id <> ALL($2::int[])${scope ? ' AND person_id = ANY($3::int[])' : ''}`,
    scope ? [locked.id, ctx.ids, scope] : [locked.id, ctx.ids],
  );
  const stored = lines.length ? await qc(UPSERT_LINES, [locked.id, JSON.stringify(lines)]) : [];
  const totals = await totalsOf(qc, locked.id);
  const [updated] = await qc(
    `UPDATE hr.runs SET policy = $2::jsonb, engine_version = $3, totals = $4::jsonb WHERE id = $1 RETURNING *`,
    [locked.id, JSON.stringify(policy), ENGINE_VERSION, JSON.stringify(totals)],
  );
  return { lines: stored.sort((a, b) => a.person_id - b.person_id), totals, run: updated };
}

// ── finaliseRun ───────────────────────────────────────────────────────

const recoveriesKey = (list) => (Array.isArray(list) ? list : [])
  .map((r) => `${r.loan_id}:${paise(r.amount)}`).join('|');

// What a sub-account's pay left to its main account (the ADJ:SUB… deductions finalise posts to the sub's ledgers).
const subKey = (breakdown) => (Array.isArray(breakdown) ? breakdown : [])
  .filter((b) => subCodeOf(b?.code)).map((b) => `${b.code}:${paise(b.amount)}`).sort().join('|');

// The money a line pays and posts. A line whose money is the same as approved is finalised as approved even when
// its fingerprint (inputs_hash) moved — a pay channel move, a pay setup re-saved with no effect on the month, a loan
// that starts later (2026-11-20: "16 lines have changed since approval" when only 1 had a different amount).
const sameMoney = (stored, fresh) => paise(stored.payable) === paise(fresh.payable)
  && paise(stored.advance_given) === paise(fresh.advance_given)
  && paise(stored.advance_recovery) === paise(fresh.advance_recovery)
  && recoveriesKey(stored.loan_recoveries) === recoveriesKey(fresh.loan_recoveries)
  && subKey(stored.breakdown) === subKey(fresh.breakdown);

const POSTED_ONCE = new Set(['advance_txns_run_once_uq', 'loan_txns_recovery_once_uq']);

// A posting that would be the run's second: the unique keys refuse it, and the whole finalise with it.
async function post(qc, sql, params) {
  try {
    return await qc(sql, params);
  } catch (e) {
    if (e?.code === '23505' && POSTED_ONCE.has(e.constraint)) {
      throw Object.assign(fail(409, 'ALREADY_POSTED', 'This run has already posted to the advance or loan ledger, so nothing was posted'), { cause: e });
    }
    throw e;
  }
}

const INSERT_ADVANCES = `
  INSERT INTO hr.advance_txns (person_id, txn_date, kind, amount, run_id, source, note, created_by)
  SELECT x.person_id,
         CASE WHEN x.kind = 'given' THEN LEAST($2::date, ${PLANT_TODAY_SQL}) ELSE ${PLANT_TODAY_SQL} END,
         x.kind, x.amount, $1::integer, 'payroll', x.note, $3::integer
    FROM jsonb_to_recordset($4::jsonb) AS x(person_id integer, kind text, amount numeric, note text)
   ORDER BY x.person_id, x.kind
  RETURNING id, person_id, kind, amount::text AS amount`;

const INSERT_LOAN_RECOVERIES = `
  INSERT INTO hr.loan_txns (loan_id, txn_date, kind, principal_amount, interest_amount, run_id, note, created_by)
  SELECT x.loan_id, ${PLANT_TODAY_SQL}, 'payroll_recovery', x.amount, 0, $1::integer, x.note, $2::integer
    FROM jsonb_to_recordset($3::jsonb) AS x(loan_id integer, amount numeric, note text)
   ORDER BY x.loan_id
  RETURNING id, loan_id, principal_amount::text AS amount`;

// Every loan in `recoveries` (the payroll_recovery rows just posted) whose outstanding is now exactly 0,
// worked out by loans.js over all its txns, is closed (Ruling T7-d). Its row is already locked.
async function closePaidOffLoans(qc, recoveries) {
  const ids = [...new Set(recoveries.map((r) => r.loan_id))].sort((a, b) => a - b);
  if (!ids.length) return [];
  const txns = groupBy(await qc(
    `SELECT loan_id, kind, principal_amount::text AS principal_amount
       FROM hr.loan_txns WHERE loan_id = ANY($1::int[]) ORDER BY loan_id, id`,
    [ids],
  ), 'loan_id');
  const paidOff = ids.filter((id) => loanOutstanding({ id }, txns.get(id) ?? []) === money(ZERO));
  if (!paidOff.length) return [];
  const closed = await qc(
    `UPDATE hr.loans SET status = 'closed' WHERE id = ANY($1::int[]) AND status = 'active' RETURNING id, loan_no`,
    [paidOff],
  );
  return closed.sort((a, b) => a.id - b.id);
}

// Approved → finalised, in the caller's transaction (all or nothing):
//   1. lock the run; it must be approved (409 RUN_STATE)
//   2. no later month may be finalised already (409 MONTH_BEFORE_FINALISED, Ruling T7-c), and no earlier
//      run after the latest finalised month may be unfinalised (409 PREVIOUS_MONTH_OPEN)
//   3. lock the run's people and their loans, recompute every line in memory under the frozen policy, and
//      refuse if any line's pay, postings or inputs_hash differ from the stored, approved line (409
//      RUN_CHANGED_SINCE_APPROVAL), or if a line is still blocked (409 RUN_BLOCKED)
//   4. post advance_txns: 'given' (the month's new advance) and 'recovered', each only when above 0
//   5. post a loan_txns 'payroll_recovery' for each loan recovery above 0, then close every loan those
//      recoveries paid off (Ruling T7-d)
//   6. stamp finalised_by/at and write the audit rows (the run's, and one per loan closed)
// The unique keys stop a second posting (409 ALREADY_POSTED) even if every check above were bypassed.
export async function finaliseRun(qc, run, req) {
  const runId = runIdOf(run);
  const locked = await lockRun(qc, runId);
  if (locked.status !== 'approved') {
    throw fail(409, 'RUN_STATE', `Only an approved run can be finalised; ${locked.month} is ${locked.status}`);
  }
  const latest = await laterFinalised(qc, locked.month);
  if (latest) throw monthClosed(locked.month, latest, 'finalised');
  // An unfinalised run from before the latest finalised month can never post (MONTH_BEFORE_FINALISED), so
  // it cannot make this month's balances wrong and does not hold it back.
  const [open] = await qc(
    `SELECT month, status FROM hr.runs
      WHERE month < $1 AND status <> 'finalised'
        AND month > coalesce((SELECT max(f.month) FROM hr.runs f WHERE f.status = 'finalised' AND f.month < $1), '')
      ORDER BY month LIMIT 1`,
    [locked.month],
  );
  if (open) {
    throw fail(409, 'PREVIOUS_MONTH_OPEN', `Finalise ${open.month} first: it is still ${open.status}`, { month: open.month });
  }

  // Nobody may still be sent back, or waiting for the MD's answer, when the month is closed (hr/line-changes.js).
  const live = await qc(`SELECT person_id, status FROM hr.line_changes WHERE run_id = $1 AND status IN ('open', 'pending') ORDER BY person_id`, [locked.id]);
  if (live.length) {
    throw fail(409, 'LINE_CHANGES_LIVE', `${live.length === 1 ? '1 person is' : `${live.length} people are`} sent back or waiting for a change to be `
      + `approved in ${locked.month}: finish ${live.length === 1 ? 'that' : 'those'} before finalising`, { person_ids: live.map((l) => l.person_id) });
  }

  const people = (await qc(
    `SELECT person_id FROM hr.run_inputs WHERE run_id = $1 AND include
     UNION
     SELECT person_id FROM hr.run_lines WHERE run_id = $1
     ORDER BY person_id`,
    [locked.id],
  )).map((r) => r.person_id);
  if (people.length) {
    await qc(`SELECT id FROM hr.people WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [people]);
    await qc(`SELECT id FROM hr.loans WHERE person_id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [people]);
  }

  const ctx = await loadContext(qc, locked, locked.policy ?? {}, null);
  const fresh = new Map(computeAll(ctx).map((l) => [l.person_id, l]));
  const stored = await qc(
    `SELECT person_id, inputs_hash, payable::text AS payable, advance_given::text AS advance_given,
            advance_recovery::text AS advance_recovery, loan_recoveries, breakdown
       FROM hr.run_lines WHERE run_id = $1 ORDER BY person_id`,
    [locked.id],
  );
  const changed = new Set([...fresh.keys()].filter((id) => !stored.some((s) => s.person_id === id)));
  const restamp = [];
  for (const s of stored) {
    const f = fresh.get(s.person_id);
    if (!f || !sameMoney(s, f)) changed.add(s.person_id);
    else if (s.inputs_hash !== f.inputs_hash) restamp.push(f);
  }
  if (changed.size) {
    const ids = [...changed].sort((a, b) => a - b);
    const differences = ids.map((id) => {
      const s = stored.find((x) => x.person_id === id);
      const f = fresh.get(id);
      return { person_id: id, approved: s ? money(s.payable) : null, now: f ? money(f.payable) : null };
    });
    throw fail(409, 'RUN_CHANGED_SINCE_APPROVAL',
      `${ids.length} line${ids.length === 1 ? '\'s pay has' : 's\' pay has'} changed since approval: `
      + 'send the run back, recalculate it and approve it again', { person_ids: ids, differences });
  }
  const blocked = [...fresh.values()].filter((l) => isBlocked(l.flags)).map((l) => l.person_id);
  if (blocked.length) {
    throw fail(409, 'RUN_BLOCKED',
      `${blocked.length} line${blocked.length === 1 ? ' is' : 's are'} still blocked: resolve ${blocked.length === 1 ? 'it' : 'them'} before finalising`,
      { person_ids: blocked });
  }
  // Same money, newer fingerprint: the line is brought up to date (fingerprint, pay setup, channel, flags) and
  // finalised with the amounts that were approved.
  if (restamp.length) {
    await qc(
      `UPDATE hr.run_lines l SET inputs_hash = x.inputs_hash, pay_setup_id = x.pay_setup_id, pay_channel = x.pay_channel,
              flags = x.flags, computed_at = now()
         FROM jsonb_to_recordset($2::jsonb) AS x(person_id integer, inputs_hash text, pay_setup_id integer,
              pay_channel text, flags jsonb)
        WHERE l.run_id = $1 AND l.person_id = x.person_id`,
      [locked.id, JSON.stringify(restamp.map((f) => ({ person_id: f.person_id, inputs_hash: f.inputs_hash,
        pay_setup_id: f.pay_setup_id, pay_channel: f.pay_channel, flags: f.flags })))],
    );
  }

  // The approved lines, which the recompute has just matched, are what is posted. What a main account's pay
  // covered for a sub-account (ADJ:SUB… deductions) is posted to the sub-account's ledgers, in the same one row
  // per person / loan as its own recovery (the run-once keys allow one).
  const advanceRows = [];
  const recovered = new Map();   // person id → { own, sub } paise
  const loanBy = new Map();      // loan id → { own, sub } paise
  const add = (map, key, part, v) => {
    if (!map.has(key)) map.set(key, { own: 0n, sub: 0n });
    map.get(key)[part] += v;
  };
  for (const l of stored) {
    if (paise(l.advance_given) > 0n) {
      advanceRows.push({ person_id: l.person_id, kind: 'given', amount: money(l.advance_given),
        note: `Payroll ${locked.month}: advance from the month's sheet` });
    }
    if (paise(l.advance_recovery) > 0n) add(recovered, l.person_id, 'own', paise(l.advance_recovery));
    for (const r of l.loan_recoveries ?? []) if (paise(r.amount) > 0n) add(loanBy, r.loan_id, 'own', paise(r.amount));
    for (const b of Array.isArray(l.breakdown) ? l.breakdown : []) {
      const sub = subCodeOf(b?.code);
      if (!sub || !(paise(b.amount) > 0n)) continue;
      if (sub.loanId === null) add(recovered, sub.subId, 'sub', paise(b.amount));
      else add(loanBy, sub.loanId, 'sub', paise(b.amount));
    }
  }
  const noteOf = (v, what) => `Payroll ${locked.month}: ${what}${v.sub > 0n
    ? `${v.own > 0n ? ` (${fmtPaise(v.sub)} of it from the main account's pay)` : ' from the main account\'s pay'}` : ''}`;
  for (const [personId, v] of recovered) {
    advanceRows.push({ person_id: personId, kind: 'recovered', amount: fmtPaise(v.own + v.sub),
      note: noteOf(v, 'recovered from pay') });
  }
  const loanRows = [...loanBy].map(([loanId, v]) => ({ loan_id: loanId, amount: fmtPaise(v.own + v.sub),
    note: noteOf(v, 'instalment recovered from pay') }));
  const userId = idOrNull(req?.user?.id);
  const monthEnd = `${locked.month}-${String(daysInMonthOf(locked.month)).padStart(2, '0')}`;
  const advances = advanceRows.length
    ? await post(qc, INSERT_ADVANCES, [locked.id, monthEnd, userId, JSON.stringify(advanceRows)]) : [];
  const recoveries = loanRows.length
    ? await post(qc, INSERT_LOAN_RECOVERIES, [locked.id, userId, JSON.stringify(loanRows)]) : [];
  const closed = await closePaidOffLoans(qc, recoveries);

  const [done] = await qc(
    `UPDATE hr.runs SET status = 'finalised', finalised_by = $2, finalised_at = now()
      WHERE id = $1 AND status = 'approved'
      RETURNING *`,
    [locked.id, userId],
  );
  if (!done) throw new Error(`finaliseRun: run ${locked.id} changed under its own lock`);

  const total = (rows) => fmtPaise(rows.reduce((t, r) => t + paise(r.amount), 0n));
  await hrAudit(qc, req, 'run', locked.id, 'finalise', {
    month: locked.month,
    lines: stored.length,
    advance_given: total(advances.filter((r) => r.kind === 'given')),
    advance_recovered: total(advances.filter((r) => r.kind === 'recovered')),
    loan_recovered: total(recoveries),
    advance_txns: advances.length,
    loan_txns: recoveries.length,
    loans_closed: closed.map((l) => l.loan_no),
    ...(restamp.length ? { lines_refreshed_same_pay: restamp.map((f) => f.person_id) } : {}),
  });
  for (const l of closed) {
    await hrAudit(qc, req, 'loan', l.id, 'close', {
      loan_no: l.loan_no, run_id: locked.id, month: locked.month, reason: 'paid off by payroll recovery',
    });
  }
  return done;
}

// Finalised → approved again: unlocking a month (owner's request 2026-11-20, "after locking the salary we should be
// able to unlock the payroll also"). In the caller's transaction, all or nothing:
//   1. lock the run; it must be finalised (409 RUN_STATE)
//   2. no later month may be finalised (409 MONTH_BEFORE_FINALISED): its balances were built on this month's postings
//   3. take back exactly what finaliseRun posted for this run: its payroll advance_txns ('given' / 'recovered') and its
//      loan_txns 'payroll_recovery' rows (each audited with its amount), and reopen every loan that finalise closed
//      (the audit's 'close' rows naming this run) — refused (409 POSTING_REVERSED) if a posting was itself reversed
//   4. status back to 'approved', finalised_by/at cleared; line approvals and payments are left as they are
// Finalising again posts afresh (the run-once keys are free again once the rows are gone).
export async function unfinaliseRun(qc, run, req, reason) {
  const runId = runIdOf(run);
  const locked = await lockRun(qc, runId);
  if (locked.status !== 'finalised') {
    throw fail(409, 'RUN_STATE', `Only a finalised month can be unlocked; ${locked.month} is ${locked.status}`);
  }
  const latest = await laterFinalised(qc, locked.month);
  if (latest) {
    throw fail(409, 'MONTH_BEFORE_FINALISED',
      `${locked.month} cannot be unlocked while ${latest} is finalised: unlock ${latest} first`, { month: latest });
  }
  const [reversed] = await qc(
    `SELECT r.id FROM hr.advance_txns r JOIN hr.advance_txns a ON a.id = r.reverses_id
      WHERE a.run_id = $1 AND a.source = 'payroll' LIMIT 1`, [locked.id]);
  if (reversed) {
    throw fail(409, 'POSTING_REVERSED',
      `An advance posted by finalising ${locked.month} has since been reversed by hand, so the month cannot be unlocked`);
  }
  const people = (await qc(`SELECT DISTINCT person_id FROM hr.run_lines WHERE run_id = $1 ORDER BY person_id`, [locked.id]))
    .map((r) => r.person_id);
  if (people.length) {
    await qc(`SELECT id FROM hr.people WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [people]);
    await qc(`SELECT id FROM hr.loans WHERE person_id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [people]);
  }
  const advances = await qc(
    `DELETE FROM hr.advance_txns WHERE run_id = $1 AND source = 'payroll'
     RETURNING id, person_id, kind, amount::text AS amount, txn_date`, [locked.id]);
  const recoveries = await qc(
    `DELETE FROM hr.loan_txns WHERE run_id = $1 AND kind = 'payroll_recovery'
     RETURNING id, loan_id, principal_amount::text AS amount, txn_date`, [locked.id]);
  const closedIds = (await qc(
    `SELECT DISTINCT entity_id::int AS id FROM hr.audit_log
      WHERE entity = 'loan' AND action = 'close' AND (detail->>'run_id')::int = $1`, [locked.id])).map((r) => r.id);
  const reopened = closedIds.length
    ? await qc(`UPDATE hr.loans SET status = 'active' WHERE id = ANY($1::int[]) AND status = 'closed' RETURNING id, loan_no`, [closedIds])
    : [];
  const userId = idOrNull(req?.user?.id);
  const [done] = await qc(
    `UPDATE hr.runs SET status = 'approved', finalised_by = NULL, finalised_at = NULL
      WHERE id = $1 AND status = 'finalised' RETURNING *`, [locked.id]);
  if (!done) throw new Error(`unfinaliseRun: run ${locked.id} changed under its own lock`);
  const total = (rows) => fmtPaise(rows.reduce((t, r) => t + paise(r.amount), 0n));
  await hrAudit(qc, req, 'run', locked.id, 'unfinalise', {
    month: locked.month, reason, by: userId,
    was: { finalised_by: locked.finalised_by, finalised_at: locked.finalised_at },
    advance_given: total(advances.filter((r) => r.kind === 'given')),
    advance_recovered: total(advances.filter((r) => r.kind === 'recovered')),
    loan_recovered: total(recoveries),
    advance_txns_removed: advances,
    loan_txns_removed: recoveries,
    loans_reopened: reopened.map((l) => l.loan_no),
  });
  for (const l of reopened) {
    await hrAudit(qc, req, 'loan', l.id, 'reopen', {
      loan_no: l.loan_no, run_id: locked.id, month: locked.month, reason: `${locked.month} unlocked: ${reason}`,
    });
  }
  return done;
}

const KEY_MONEY = ['payable', 'advance_recovery', 'loan_recovery', 'advance_given', 'gross'];
const KEY_MONEY_SQL = KEY_MONEY.map((k) => `${k}::text AS ${k}`).join(', ');

// ── The payroll month an advance is deducted in (owner's request 2026-11-14) ──────────────────────────────
// "If we pay an advance today, ask which payroll month it is deducted from, and choose the previous month by
// default: in November we pay October's salary." The date it is paid stays the day it is paid; this is only the
// month whose payroll takes it up. Chosen: that month, unless its payroll is already approved or finalised (or a
// later month is finalised), which is refused with ADVANCE_MONTH_CLOSED — or, for this person, already marked paid
// (ADVANCE_MONTH_PAID). Not chosen: the month before the paid date, or the first open month after it.
// Locks the month's run row (FOR UPDATE) when there is one, so call it BEFORE any person or loan lock: the lock
// order every run write keeps (finalise: run, then people, then loans).
const prevMonthOf = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};
const nextMonthOf = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};
const label = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

async function monthState(qc, month, personIds) {
  const [run] = await qc(`SELECT id, month, status FROM hr.runs WHERE month = $1 FOR UPDATE`, [month]);
  const later = await laterFinalised(qc, month);
  const closed = Boolean(later) || (run && (run.status === 'approved' || run.status === 'finalised'));
  let paid = [];
  if (run && !closed && personIds.length) {
    paid = (await qc(`SELECT person_id FROM hr.run_lines WHERE run_id = $1 AND person_id = ANY($2::int[]) AND payment_status = 'paid'`,
      [run.id, personIds])).map((r) => r.person_id);
  }
  return { run: run ?? null, closed, later, paid };
}

// fallback: true (a bulk sheet, whose month was set when it was made): a chosen month that is closed, or paid for this
// person, moves to the first open month after it instead of being refused.
export async function advanceMonthFor(qc, chosen, paidOn, personIds = [], { fallback = false } = {}) {
  const ids = [].concat(personIds ?? []).map(Number).filter(Number.isInteger);
  if (chosen && fallback) {
    if (typeof chosen !== 'string' || !MONTH.test(chosen)) throw fail(400, 'BAD_MONTH', `Bad payroll month ${JSON.stringify(chosen)}`);
    let m = chosen;
    for (let i = 0; i < 24; i += 1) {
      const st = await monthState(qc, m, ids);
      if (!st.closed && !st.paid.length) return m;
      m = nextMonthOf(m);
    }
    return m;
  }
  if (chosen) {
    if (typeof chosen !== 'string' || !MONTH.test(chosen)) {
      throw fail(400, 'BAD_MONTH', `The payroll month looks like 2026-10, got ${JSON.stringify(chosen)}`);
    }
    const st = await monthState(qc, chosen, ids);
    if (st.closed) {
      throw fail(409, 'ADVANCE_MONTH_CLOSED', `Payroll for ${label(chosen)} is already ${st.later ? 'closed (a later month is finalised)' : st.run.status}: `
        + 'deduct this advance from a later month', { month: chosen });
    }
    if (st.paid.length) {
      throw fail(409, 'ADVANCE_MONTH_PAID', `${st.paid.length === 1 ? 'This person is' : `${st.paid.length} people are`} already marked paid for `
        + `${label(chosen)}: deduct the advance from a later month, or mark the salary unpaid first`, { month: chosen, person_ids: st.paid });
    }
    return chosen;
  }
  let m = prevMonthOf(String(paidOn).slice(0, 7));
  for (let i = 0; i < 24; i += 1) {
    const st = await monthState(qc, m, ids);
    if (!st.closed && !st.paid.length) return m;
    m = nextMonthOf(m);
  }
  return m;
}

// After an advance is given for `month`: that person's line in the month is worked out again, so the screen and
// the payslip show it at once. A draft line is recalculated; a SUBMITTED line too, under the frozen policy, and its
// approval for payment is undone (audited), as an input edit does. No run, no line for the person, or an approved
// or finalised month: nothing to do (advanceMonthFor never picks those).
export async function refreshPersonLine(qc, req, month, personId, why) {
  const [run] = await qc(`SELECT * FROM hr.runs WHERE month = $1 FOR UPDATE`, [month]);
  if (!run || (run.status !== 'draft' && run.status !== 'submitted')) return null;
  const [has] = await qc(`SELECT 1 FROM hr.run_inputs WHERE run_id = $1 AND person_id = $2`, [run.id, personId]);
  if (!has) return null;
  const submitted = run.status === 'submitted';
  const [paidLine] = await qc(`SELECT 1 FROM hr.run_lines WHERE run_id = $1 AND person_id = $2 AND payment_status = 'paid'`,
    [run.id, personId]);
  if (paidLine) return 'paid';                               // a paid line is never worked out again under it
  let undone = null;
  if (submitted) {
    [undone] = await qc(
      `SELECT id, approved_by, approved_at, approval_note, ${KEY_MONEY_SQL} FROM hr.run_lines
        WHERE run_id = $1 AND person_id = $2 AND approval_status = 'approved' FOR UPDATE`, [run.id, personId]);
  }
  await recalcRun(qc, run, { personIds: [personId], submitted });
  if (undone) {
    // The approval goes only when the amounts it approved moved.
    const [now] = await qc(`SELECT ${KEY_MONEY_SQL} FROM hr.run_lines WHERE id = $1`, [undone.id]);
    if (now && KEY_MONEY.every((k) => now[k] === undone[k])) undone = null;
  }
  if (undone) {
    const note = `${why}`.slice(0, 500);
    await qc(`UPDATE hr.run_lines SET approval_status = 'unapproved', approved_by = NULL, approved_at = NULL, approval_note = $2
               WHERE id = $1`, [undone.id, note]);
    await hrAudit(qc, req, 'run_line', undone.id, 'unapprove', {
      month, run_id: run.id, person_id: personId, from: 'approved', to: 'unapproved', reason: note, via: 'advance',
      was: { approved_by: undone.approved_by, approved_at: undone.approved_at, approval_note: undone.approval_note },
    });
  }
  return run.status;
}

// ── A change to a settled month and what it does to the months after it (owner's request 2026-11-14) ─────────
// "Whenever a previous month's loan or advance is changed and the payout is impacted, the next month gets the impact,
// with a pop-up giving remarks about the change and taking approval before changing."
//
// applyWithImpact runs `apply` (the change itself) inside the caller's transaction, then works out again every line
// of those people in every payroll month from `month` on that is still open (draft or submitted; a paid line is
// left as it is and said so). It compares each line's money before and after. When the change moves a SUBMITTED
// month, or any month after `month`, it needs approval: without a remark it answers 409 IMPACT_NEEDS_APPROVAL with
// the list of what would change, and the transaction rolls back, so nothing changes; with a remark it goes ahead and
// the remark is audited with the list. A change that only moves the draft month being entered needs nothing.
// Locks the open runs (ascending month) before `apply` locks any person or loan row: the run → people order.
// approved: the change has its own approval (one person sent back, hr/line-changes.js: the MD approves or rejects it), so it
// is not asked for here; what it moves is audited all the same.
export async function applyWithImpact(qc, req, { personIds, month, remark = null, what = 'This change', approved = false }, apply) {
  const ids = [...new Set([].concat(personIds ?? []).map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  if (typeof month !== 'string' || !MONTH.test(month) || !ids.length) return { result: await apply(), impact: [] };
  const runs = await qc(
    `SELECT id, month, status FROM hr.runs WHERE month >= $1 AND status IN ('draft', 'submitted') ORDER BY month FOR UPDATE`, [month]);
  const snap = async () => (runs.length ? qc(
    `SELECT l.run_id, l.person_id, l.approval_status, l.payment_status, ${KEY_MONEY.map((k) => `l.${k}::text AS ${k}`).join(', ')}
       FROM hr.run_lines l WHERE l.run_id = ANY($1::int[]) AND l.person_id = ANY($2::int[])`, [runs.map((r) => r.id), ids]) : []);
  const before = new Map((await snap()).map((l) => [`${l.run_id}:${l.person_id}`, l]));
  const result = await apply();
  const paid = [];
  for (const run of runs) {
    for (const pid of ids) {
      if ((await refreshPersonLine(qc, req, run.month, pid, `${what} (${label(month)})${remark ? `: ${remark}` : ''}`)) === 'paid') {
        paid.push({ person_id: pid, month: run.month });
      }
    }
  }
  const after = await snap();
  const monthOfRun = new Map(runs.map((r) => [r.id, r]));
  const impact = [];
  for (const a of after) {
    const b = before.get(`${a.run_id}:${a.person_id}`) ?? null;
    const moved = !b || KEY_MONEY.some((k) => a[k] !== b[k]);
    if (!moved) continue;
    const run = monthOfRun.get(a.run_id);
    impact.push({
      person_id: a.person_id, month: run.month, run_status: run.status,
      before: b ? { payable: b.payable, advance_recovery: b.advance_recovery, loan_recovery: b.loan_recovery } : null,
      after: { payable: a.payable, advance_recovery: a.advance_recovery, loan_recovery: a.loan_recovery },
      approval_undone: Boolean(b && b.approval_status === 'approved' && a.approval_status !== 'approved'),
    });
  }
  const needs = impact.filter((x) => x.month > month || x.run_status === 'submitted');
  if (needs.length) {
    const names = new Map((await qc(`SELECT id, code, coalesce(display_name, name) AS name FROM hr.people WHERE id = ANY($1::int[])`,
      [ids])).map((p) => [p.id, p]));
    const named = (x) => ({ ...x, name: names.get(x.person_id)?.name ?? null, code: names.get(x.person_id)?.code ?? null });
    // Only an HR approver (or admin) can approve it (owner, 2026-11-14: "yes" to restricting it to approvers). Anyone
    // else sees the same list, with can_approve false, and the change is not made; a remark from them is refused.
    const canApprove = levelAtLeast(req.hr?.level, 'approver');
    if (remark && !canApprove && !approved) {
      throw fail(403, 'IMPACT_NEEDS_APPROVER', `${what} changes payroll already worked out for ${label(month)}: `
        + 'only an HR approver can approve that, so nothing was changed. Ask an approver to make this change',
      { what, month, impact: needs.map(named), paid_unchanged: paid.map(named), can_approve: false });
    }
    if (!remark && !approved) {
      throw fail(409, 'IMPACT_NEEDS_APPROVAL', `${what} changes payroll already worked out for ${label(month)}`
        + `${needs.some((x) => x.month > month) ? ' and the months after it' : ''}: check what moves, give a remark and approve it to go ahead`,
      { what, month, impact: needs.map(named), paid_unchanged: paid.map(named), can_approve: canApprove });
    }
    for (const run of runs.filter((r) => needs.some((x) => x.month === r.month))) {
      await hrAudit(qc, req, 'run', run.id, approved ? 'impact_of_line_change' : 'impact_approved', {
        month: run.month, changed_month: month, what, remark, people: needs.filter((x) => x.month === run.month),
      });
    }
  }
  return { result, impact: needs, paid_unchanged: paid };
}

// The first payroll month still open (draft or submitted), or null: where a change that is not tied to one month
// (a waiver, a prepayment, a loan's instalment) first shows.
export async function firstOpenMonth(qc) {
  const [r] = await qc(`SELECT min(month) AS month FROM hr.runs WHERE status IN ('draft', 'submitted')`);
  return r?.month ?? null;
}
