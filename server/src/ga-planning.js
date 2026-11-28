// General Accounting — Planning (design 2026-11-20 §8.1; master design rows A, B1, B26–28, B31, B58, B59): the S1 slice.
//
//   Dimensions        a book's dimensions (department, branch, project, site, product line, cost centre, other) and their values,
//                     a tree, each with an owner (the department head) and the natures of ledger a dimension is asked for on
//   The ledger master the reads behind the ledger form and the voucher form: every ledger's master (gstin … tax_role, default_dims)
//                     with its nature; the writes are ga-masters.js' gaCreateLedger / gaUpdateLedger
//   Memo, optional    a draft's entry class (memorandum or optional, which never post until converted) and its auto-reverse day;
//   and reversing     Convert to regular; the run-due job reverses a posted journal on its auto_reverse_on day, through the normal
//                     reversal (gaReverseVoucher, its approval rule included), once (ga_auto_reversals)
//   Recurring         templates (journal, receipt, payment, contra) with dimensions on their lines and a schedule; "Run due now"
//                     makes each run's voucher through gaCreateTaxedDraft (source 'recurring', key '<id>:<run_on>', so a repeat
//                     finds it made), and run_mode 'submit' sends it through gaSubmitVoucher (the approval rules apply)
//   Budgets           per financial year: rows by ledger or group × dimensions × month (1 = April); draft → submitted → approved
//                     (an Approver) → archived; copy last year's actuals; revise into a new version; budget against actual by
//                     month, quarter, year to date, by dimension value, unbudgeted spending shown, each figure drilling to its lines
//
// The writes take the `qc` / `oc` of the transaction their route opened, and nothing else (the pool is one client on Vercel). The
// route has asked gaRequire who may, for the book, BEFORE the transaction. Every write appends its gaAudit row in the same
// transaction. The reads go through the pool (q / one) and are plain SELECTs naming the ga_* tables they read, so the response cache
// (data-tables.js) can keep them; no read here says a word data-tables takes for a write.
//
// A grant limited to some dimension values (a department head, design §7) is taken by the budget reads, budget against actual, the
// drill, the dimensions read and a budget's lines, and each answers within the grant's values (`scopeValues`): a budget row is the
// department head's when its dimensions hold one of their values, and an actual counts when its line is tagged with one.
//
// Lock order. A transaction that may post keeps the order of ga-vouchers.js (the source, then the number series, then the voucher):
// the run-due job takes its templates FOR UPDATE first (nothing else ever locks a template) and then makes each voucher through
// gaCreateTaxedDraft / gaSubmitVoucher / gaReverseVoucher, which take theirs. Convert-and-submit takes the voucher's series before the
// voucher (gaVoucherCtx). A dimension's values are written under the dimension's row (FOR NO KEY UPDATE); a book's dimension codes,
// budget names and template names are each held by an advisory lock of this module's own (764201), so two saves of one name meet.
//
// Money is WHOLE PAISE in JS and in the API (money.js); NUMERIC in the tables. Dates are 'YYYY-MM-DD' text.

import { createHash } from 'node:crypto';
import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError, gaMapDbError } from './ga-errors.js';
import { GA_LEDGER_MASTER_COLS, gaCreateLedger, gaIdOf, gaLedgerMasterOut, gaOptionalText, gaRequiredName } from './ga-masters.js';
import { GA_VOUCHER_TYPES, gaBalanceProblem, gaCan, gaShapeProblem } from './ga-rules.js';
import { GA_IN_STATES, GA_IN_STATE_CODES, gaGstinCheckChar } from './ga-tax-in.js';
import {
  gaApproveVoucher, gaCheckDims, gaCleanLines, gaCreateTaxedDraft, gaGroupKinds, gaReverseVoucher, gaSubmitVoucher, gaVoucherCtx, gaVoucherDate,
} from './ga-vouchers.js';
import { hrAccessFor } from './hr/access.js';
import { privacyFor } from './hr/privacy.js';
import { plantDateStr } from './plant-calendar.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_DIMENSION_CODE, GA_DIMENSION_KIND_KEYS, GA_ENTRY_CLASS_KEYS, GA_FREQUENCY_KEYS, GA_NATURE_KEYS, GA_RECURRING_TYPES, GA_UPLIFT_MAX,
  GA_UPLIFT_MIN, GA_VALUE_CODE, gaBudgetMonths, gaBudgetMove, gaBudgetRowKey, gaBudgetRowsOf, gaCodeFromName, gaCodeText, gaDimsContain,
  gaDimsForApi, gaDimsKey, gaFirstRunOn, gaNextPeriodRun, gaNextRunAfter, gaRunText, gaSpreadEvenly, gaUplift,
} from '../../client/src/lib/general-accounting/planning.js';

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────────────────────────

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');
const GA_LOCK_NS = 764201;                     // this module's advisory locks (ga-vouchers.js' source lock is 764101)
const GA_DIMENSIONS_MAX = 20;                  // a line takes 20 dimensions (ga-vouchers.js GA_DIMS_MAX), so a book needs no more
const GA_VALUES_MAX = 500;                     // values of one dimension
const GA_DIM_NAME_MAX = 100;
const GA_NOTES_MAX = 2000;
const GA_REASON_MAX = 500;
const GA_TEMPLATE_LINES_MAX = 50;
const GA_RUNS_PER_TEMPLATE = 24;               // runs one "Run due now" makes of one template; the rest wait for the next press
const GA_RUNS_PER_CALL = 200;                  // vouchers one press makes in all
const GA_BUDGET_ROWS_MAX = 2000;
const GA_DRILL_MAX = 500;

// Who is acting. A write with nobody to blame is a bug in the caller. The voucher writes need the login's id too (a draft has a maker).
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A General Accounting write needs to know who is acting: pass { id, name }');
  return { id: Number.isInteger(actor.id) ? actor.id : null, name };
}
function gaActing(actor) {
  const by = gaWho(actor);
  if (!Number.isSafeInteger(by.id)) throw new Error('A voucher write needs to know who is acting: pass { id, name, roles }');
  return by;
}

const gaBookIdOf = bookId => {
  const id = gaIdOf(bookId);
  if (id == null) throw gaMissing();
  return id;
};

// An advisory lock of this module, held to the end of the transaction: two writes of the same kind of name in one book meet here.
const gaLockName = (oc, bookId, what) => oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_LOCK_NS, `${bookId}:${what}`]);

// The UPDATE ... SET pieces for the columns that changed (their keys are this file's own).
const gaSets = (changes, from = 2) => Object.keys(changes).map((col, i) => `${col} = $${i + from}`);

// Whether an error is a refusal General Accounting can say (a gaError, a hard stop, a known constraint), as opposed to a fault. A
// fault stops the whole request; a refusal of one run is recorded beside that run and the rest go on.
function gaRefusalOf(e) {
  const mapped = gaMapDbError(e);
  return mapped.status >= 500 ? null : mapped;
}

// The scope of a grant, as the reads below take it: the value ids, or null for the whole book.
export const gaScopeValues = grant => (Array.isArray(grant?.scope?.dimension_values) ? grant.scope.dimension_values : null);
const gaInScope = (dims, scopeValues) => scopeValues == null || Object.values(gaDimsForApi(dims)).some(v => scopeValues.includes(v));

// The book a planning row lives in, for the routes that name the row and not the book. A pool read, made BEFORE the route's
// transaction; a row that is not there is null, which gaRequire refuses as it refuses another book's (the same 403).
const GA_BOOK_OF = Object.freeze({
  dimension: 'SELECT book_id FROM ga_dimensions WHERE id = $1',
  dimension_value: 'SELECT book_id FROM ga_dimension_values WHERE id = $1',
  budget: 'SELECT book_id FROM ga_budgets WHERE id = $1',
  recurring: 'SELECT book_id FROM ga_recurring WHERE id = $1',
  ledger: 'SELECT book_id FROM ga_ledgers WHERE id = $1',
});
export async function gaPlanningBookOf(kind, id) {
  if (id == null) return null;
  const row = await one(GA_BOOK_OF[kind], [id]);
  return row ? row.book_id : null;
}

// ── Dimensions ───────────────────────────────────────────────────────────────────────────────────────────────────

const GA_DIMENSION_COLS = 'id, book_id, code, name, kind, required_on, active, sort, created_by, created_at';
const GA_VALUE_COLS = 'id, book_id, dimension_id, code, name, parent_id, owner_user_id, active, notes, created_by, created_at';

// The natures a dimension is asked for on, as a list of GA_NATURE_KEYS, once each, in that table's order. Absent is none.
function gaNaturesOf(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some(n => typeof n !== 'string' || !GA_NATURE_KEYS.includes(n))) {
    throw gaBad(`A dimension is asked for on ledgers of these natures: ${GA_NATURE_KEYS.join(', ')}.`, 'required_on');
  }
  return GA_NATURE_KEYS.filter(n => value.includes(n));
}

function gaKindOf(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !GA_DIMENSION_KIND_KEYS.includes(value)) {
    throw gaBad(`A dimension is one of: ${GA_DIMENSION_KIND_KEYS.join(', ')}.`, 'kind');
  }
  return value;
}

function gaSortOf(value) {
  if (!Number.isInteger(value) || value < 0 || value > 32000) throw gaBad('The order is a whole number from 0 to 32000.', 'sort');
  return value;
}

function gaFlagOf(value, field) {
  if (typeof value !== 'boolean') throw gaBad(`${field} must be true or false.`, field);
  return value;
}

// A name of a dimension or a value: required, trimmed, one space for every run of spaces, GA_DIM_NAME_MAX at most.
function gaDimName(value, what) {
  const name = gaRequiredName(value, what);
  if (name.length > GA_DIM_NAME_MAX) throw gaBad(`The name is too long: ${GA_DIM_NAME_MAX} characters at most.`, 'name');
  return name;
}

// The book's dimensions with their values (each value with its owner's name), in the dimensions' order and the values' tree order is
// the screen's (planning.js gaValueTree). `scopeValues` (a department head's grant): only the values in it, and only the dimensions
// that hold one of them.
export async function gaListDimensions(bookId, { scopeValues = null } = {}) {
  const book = gaBookIdOf(bookId);
  const dimensions = await q(`SELECT ${GA_DIMENSION_COLS} FROM ga_dimensions WHERE book_id = $1 ORDER BY sort, lower(name), id`, [book]);
  const values = await q(
    `SELECT v.id, v.dimension_id, v.code, v.name, v.parent_id, v.owner_user_id, u.name AS owner_name, v.active, v.notes
       FROM ga_dimension_values v LEFT JOIN users u ON u.id = v.owner_user_id
      WHERE v.book_id = $1 ORDER BY lower(v.name), v.id`, [book]);
  const shown = scopeValues == null ? values : values.filter(v => scopeValues.includes(v.id));
  const out = dimensions.map(d => ({ ...d, values: shown.filter(v => v.dimension_id === d.id) }));
  return { dimensions: scopeValues == null ? out : out.filter(d => d.values.length > 0), scoped: scopeValues != null };
}

// One dimension's values, for GET /general-accounting/dimensions/:id/values.
export async function gaListDimensionValues(dimensionId, { scopeValues = null } = {}) {
  const id = gaIdOf(dimensionId);
  if (id == null) throw gaMissing();
  const dimension = await one(`SELECT ${GA_DIMENSION_COLS} FROM ga_dimensions WHERE id = $1`, [id]);
  if (!dimension) throw gaMissing();
  const { dimensions } = await gaListDimensions(dimension.book_id, { scopeValues });
  const found = dimensions.find(d => d.id === id);
  return { dimension: found ? { ...found, values: undefined } : dimension, values: found ? found.values : [] };
}

// A new dimension of a book. Its code is the one given (capitals, digits, underscores) or one made from its name, with _2, _3 … when
// that is taken; a code given and taken, or a name taken (capitals make no difference), is refused. It goes last in the order.
export async function gaCreateDimension(qc, oc, bookId, input, actor) {
  const by = gaWho(actor);
  const book = gaBookIdOf(bookId);
  const raw = input ?? {};
  const name = gaDimName(raw.name, 'A dimension');
  const given = raw.code == null || raw.code === '' ? null : gaCodeText(raw.code);
  if (given !== null && !GA_DIMENSION_CODE.test(given)) {
    throw gaBad('A dimension code is capitals, digits and underscores, 20 at most, like DEPT.', 'code');
  }
  const kind = gaKindOf(raw.kind) ?? 'custom';
  const requiredOn = gaNaturesOf(raw.required_on);
  const sort = raw.sort == null ? null : gaSortOf(raw.sort);

  await gaLockName(oc, book, 'dimensions');
  const have = await qc('SELECT code, lower(name) AS lname FROM ga_dimensions WHERE book_id = $1', [book]);
  if (have.length >= GA_DIMENSIONS_MAX) {
    throw gaError(409, 'GA_BAD_INPUT', `A book takes ${GA_DIMENSIONS_MAX} dimensions at most, which is as many as a voucher line can carry.`);
  }
  if (have.some(d => d.lname === name.toLowerCase())) throw gaError(409, 'GA_DUPLICATE_NAME', `This book already has a dimension called ${name}.`, { field: 'name' });
  const codes = new Set(have.map(d => d.code));
  let code = given ?? gaCodeFromName(name);
  if (given !== null && codes.has(code)) throw gaError(409, 'GA_DUPLICATE_CODE', `Another dimension of this book has the code ${code}.`, { field: 'code' });
  for (let n = 2; codes.has(code); n += 1) code = `${gaCodeFromName(name, 20 - String(n).length - 1)}_${n}`;

  const dimension = await oc(
    `INSERT INTO ga_dimensions (book_id, code, name, kind, required_on, sort, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::text[], COALESCE($6::smallint, (SELECT COALESCE(MAX(sort), 0) + 1 FROM ga_dimensions WHERE book_id = $1)), $7, $8)
     RETURNING ${GA_DIMENSION_COLS}`,
    [book, code, name, kind, requiredOn, sort, by.id, by.name]);
  await gaAudit(qc, { bookId: book, entity: 'dimension', entityId: dimension.id, action: 'create', userId: by.id, userName: by.name, after: dimension });
  return dimension;
}

// Rename a dimension, change its code, its kind, the natures it is asked for on, its place, or switch it off (it keeps its history:
// what is tagged stays tagged; a switched-off dimension takes no new tags). A save that changes nothing writes nothing.
export async function gaUpdateDimension(qc, oc, dimensionId, input, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(dimensionId);
  if (id == null) throw gaMissing();
  const edit = input ?? {};
  const seen = await oc('SELECT book_id FROM ga_dimensions WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaLockName(oc, seen.book_id, 'dimensions');
  const before = await oc(`SELECT ${GA_DIMENSION_COLS} FROM ga_dimensions WHERE id = $1 FOR NO KEY UPDATE`, [id]);
  if (!before) throw gaMissing();

  const next = {};
  if (edit.name !== undefined) next.name = gaDimName(edit.name, 'A dimension');
  if (edit.code !== undefined) {
    const code = gaCodeText(edit.code);
    if (!GA_DIMENSION_CODE.test(code)) throw gaBad('A dimension code is capitals, digits and underscores, 20 at most, like DEPT.', 'code');
    next.code = code;
  }
  if (edit.kind !== undefined) next.kind = gaKindOf(edit.kind) ?? before.kind;
  if (edit.required_on !== undefined) next.required_on = gaNaturesOf(edit.required_on);
  if (edit.active !== undefined) next.active = gaFlagOf(edit.active, 'active');
  if (edit.sort !== undefined) next.sort = gaSortOf(edit.sort);
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => (
    key === 'required_on' ? JSON.stringify(value) !== JSON.stringify(before.required_on) : value !== before[key])));
  if (!Object.keys(changes).length) return before;

  if (changes.name && (await oc('SELECT id FROM ga_dimensions WHERE book_id = $1 AND lower(name) = lower($2) AND id <> $3', [before.book_id, changes.name, id]))) {
    throw gaError(409, 'GA_DUPLICATE_NAME', `This book already has a dimension called ${changes.name}.`, { field: 'name' });
  }
  if (changes.code && (await oc('SELECT id FROM ga_dimensions WHERE book_id = $1 AND code = $2 AND id <> $3', [before.book_id, changes.code, id]))) {
    throw gaError(409, 'GA_DUPLICATE_CODE', `Another dimension of this book has the code ${changes.code}.`, { field: 'code' });
  }
  const sets = gaSets(changes).map(s => (s.startsWith('required_on ') ? `${s}::text[]` : s));
  const after = await oc(`UPDATE ga_dimensions SET ${sets.join(', ')} WHERE id = $1 RETURNING ${GA_DIMENSION_COLS}`, [id, ...Object.values(changes)]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'dimension', entityId: id, action: 'edit', userId: by.id, userName: by.name, before, after });
  return after;
}

// The value a value sits under: one of the same dimension's values, and never itself or one of its own values (the tree would loop).
async function gaParentValue(qc, oc, dimension, parentId, valueId = null) {
  if (parentId == null) return null;
  const id = gaIdOf(parentId);
  if (id == null) throw gaBad("The value it sits under isn't one of this dimension's values.", 'parent_id');
  const parent = await oc('SELECT id, dimension_id FROM ga_dimension_values WHERE id = $1', [id]);
  if (!parent || parent.dimension_id !== dimension.id) throw gaBad(`The value it sits under isn't one of ${dimension.name}'s values.`, 'parent_id');
  if (valueId != null) {
    const { loops } = await oc(
      `WITH RECURSIVE up AS (
         SELECT id, parent_id FROM ga_dimension_values WHERE id = $1
         UNION
         SELECT v.id, v.parent_id FROM ga_dimension_values v JOIN up ON v.id = up.parent_id
       )
       SELECT EXISTS (SELECT 1 FROM up WHERE id = $2) AS loops`, [id, valueId]);
    if (loops) throw gaBad("A value can't sit under itself or under one of its own values.", 'parent_id');
  }
  return id;
}

// The login a value belongs to (a department head): an active login of the ERP, or nobody.
async function gaOwnerOf(oc, value) {
  if (value == null || value === '') return null;
  const id = gaIdOf(value);
  const user = id == null ? null : await oc('SELECT id FROM users WHERE id = $1 AND active = 1', [id]);
  if (!user) throw gaBad("The owner isn't an active login of the ERP.", 'owner_user_id');
  return id;
}

// A new value of a dimension: its name (unique in the dimension, capitals making no difference), its code (given, or made from the
// name), the value it sits under, its owner and notes. The dimension's row is held while it is written, so two values written into one
// dimension at once go one after the other and cannot take one code.
export async function gaCreateDimensionValue(qc, oc, dimensionId, input, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(dimensionId);
  if (id == null) throw gaMissing();
  const raw = input ?? {};
  const name = gaDimName(raw.name, 'A value');
  const given = raw.code == null || raw.code === '' ? null : gaCodeText(raw.code);
  if (given !== null && !GA_VALUE_CODE.test(given)) {
    throw gaBad('A value code is capitals and digits, with dots, dashes or underscores after the first, 30 at most, like PRN.', 'code');
  }
  const notes = gaOptionalText(raw.notes, 'notes', GA_NOTES_MAX);

  const dimension = await oc(`SELECT ${GA_DIMENSION_COLS} FROM ga_dimensions WHERE id = $1 FOR NO KEY UPDATE`, [id]);
  if (!dimension) throw gaMissing();
  const parentId = await gaParentValue(qc, oc, dimension, raw.parent_id);
  const owner = await gaOwnerOf(oc, raw.owner_user_id);
  const have = await qc('SELECT code, lower(name) AS lname FROM ga_dimension_values WHERE dimension_id = $1', [id]);
  if (have.length >= GA_VALUES_MAX) throw gaError(409, 'GA_BAD_INPUT', `${dimension.name} has ${GA_VALUES_MAX} values, which is as many as one takes.`);
  if (have.some(v => v.lname === name.toLowerCase())) {
    throw gaError(409, 'GA_DUPLICATE_NAME', `${dimension.name} already has a value called ${name}.`, { field: 'name' });
  }
  const codes = new Set(have.map(v => v.code));
  let code = given ?? gaCodeFromName(name, 30);
  if (given !== null && codes.has(code)) throw gaError(409, 'GA_DUPLICATE_CODE', `Another ${dimension.name} has the code ${code}.`, { field: 'code' });
  for (let n = 2; codes.has(code); n += 1) code = `${gaCodeFromName(name, 30 - String(n).length - 1)}_${n}`;

  const value = await oc(
    `INSERT INTO ga_dimension_values (book_id, dimension_id, code, name, parent_id, owner_user_id, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${GA_VALUE_COLS}`,
    [dimension.book_id, id, code, name, parentId, owner, notes, by.id, by.name]);
  await gaAudit(qc, {
    bookId: dimension.book_id, entity: 'dimension_value', entityId: value.id, action: 'create', userId: by.id, userName: by.name,
    after: { ...value, dimension: dimension.code },
  });
  return value;
}

// Edit a value: name, code, the value it sits under, owner, notes, or switch it off. Locked under its dimension (the dimension's row
// first, then the value's), as a new value is.
export async function gaUpdateDimensionValue(qc, oc, valueId, input, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(valueId);
  if (id == null) throw gaMissing();
  const edit = input ?? {};
  const seen = await oc('SELECT dimension_id FROM ga_dimension_values WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  const dimension = await oc(`SELECT ${GA_DIMENSION_COLS} FROM ga_dimensions WHERE id = $1 FOR NO KEY UPDATE`, [seen.dimension_id]);
  const before = await oc(`SELECT ${GA_VALUE_COLS} FROM ga_dimension_values WHERE id = $1 FOR NO KEY UPDATE`, [id]);
  if (!before || !dimension) throw gaMissing();

  const next = {};
  if (edit.name !== undefined) next.name = gaDimName(edit.name, 'A value');
  if (edit.code !== undefined) {
    const code = gaCodeText(edit.code);
    if (!GA_VALUE_CODE.test(code)) throw gaBad('A value code is capitals and digits, with dots, dashes or underscores after the first, 30 at most, like PRN.', 'code');
    next.code = code;
  }
  if (edit.parent_id !== undefined) next.parent_id = await gaParentValue(qc, oc, dimension, edit.parent_id === '' ? null : edit.parent_id, id);
  if (edit.owner_user_id !== undefined) next.owner_user_id = await gaOwnerOf(oc, edit.owner_user_id);
  if (edit.active !== undefined) next.active = gaFlagOf(edit.active, 'active');
  if (edit.notes !== undefined) next.notes = gaOptionalText(edit.notes, 'notes', GA_NOTES_MAX);
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== before[key]));
  if (!Object.keys(changes).length) return before;

  if (changes.name && (await oc('SELECT id FROM ga_dimension_values WHERE dimension_id = $1 AND lower(name) = lower($2) AND id <> $3', [dimension.id, changes.name, id]))) {
    throw gaError(409, 'GA_DUPLICATE_NAME', `${dimension.name} already has a value called ${changes.name}.`, { field: 'name' });
  }
  if (changes.code && (await oc('SELECT id FROM ga_dimension_values WHERE dimension_id = $1 AND code = $2 AND id <> $3', [dimension.id, changes.code, id]))) {
    throw gaError(409, 'GA_DUPLICATE_CODE', `Another ${dimension.name} has the code ${changes.code}.`, { field: 'code' });
  }
  const after = await oc(`UPDATE ga_dimension_values SET ${gaSets(changes).join(', ')} WHERE id = $1 RETURNING ${GA_VALUE_COLS}`, [id, ...Object.values(changes)]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'dimension_value', entityId: id, action: 'edit', userId: by.id, userName: by.name, before, after,
  });
  return after;
}

// ── The ledger master: reads ─────────────────────────────────────────────────────────────────────────────────────

// Every ledger of the book with its master and its group's nature: what the voucher form reads to default a line's dimensions and to
// say which dimensions a line lacks, and what the budget editor names its rows by.
export async function gaLedgerMasters(bookId) {
  const book = gaBookIdOf(bookId);
  const rows = await q(
    `SELECT l.id, l.name, l.group_id, g.nature, l.party_type, l.party_id, ${GA_LEDGER_MASTER_COLS}
       FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
      WHERE l.book_id = $1 ORDER BY lower(l.name), l.id`, [book]);
  return { ledgers: rows.map(r => ({ id: r.id, name: r.name, group_id: r.group_id, nature: r.nature, party_type: r.party_type, party_id: r.party_id, ...gaLedgerMasterOut(r) })) };
}

// One ledger's master, for the ledger form.
export async function gaLedgerMaster(ledgerId) {
  const id = gaIdOf(ledgerId);
  if (id == null) throw gaMissing();
  const row = await one(
    `SELECT l.id, l.book_id, l.name, g.nature, l.party_type, l.party_id, ${GA_LEDGER_MASTER_COLS}
       FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id WHERE l.id = $1`, [id]);
  if (!row) throw gaMissing();
  return { ledger: { id: row.id, book_id: row.book_id, name: row.name, nature: row.nature, party_type: row.party_type, party_id: row.party_id },
    master: gaLedgerMasterOut(row) };
}

// Every ledger's balance as at a day: its posted lines dated on or before it, signed the ledger way (debit less credit, so positive is
// Dr), in paise; a ledger with none is left out (nil). What the voucher form shows beside a ledger as it is picked (Tally's "Cur Bal",
// master design §8 item 4). `to` is the voucher's date, or the plant's today. Summed in SQL, on NUMERIC.
export async function gaLedgerBalances(bookId, { to = null } = {}) {
  const book = gaBookIdOf(bookId);
  const day = to == null || to === '' ? plantDateStr() : to;
  if (!gaIsValidDate(day)) throw gaError(400, 'GA_BAD_DATE', "That isn't a valid date. Write it as YYYY-MM-DD.", { field: 'to' });
  const rows = await q(
    `SELECT l.ledger_id, SUM(l.debit) - SUM(l.credit) AS balance
       FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id AND v.book_id = l.book_id
      WHERE l.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2
      GROUP BY l.ledger_id`, [book, day]);
  return { to: day, balances: Object.fromEntries(rows.map(r => [String(r.ledger_id), gaToPaise(r.balance)]).filter(([, p]) => p !== 0)) };
}

// What the ledger master's pickers offer that only the server knows: the GST state codes (ga-tax-in.js, the one list), and the
// book's TDS rules by key (ga_tax_rules, area tds_rate; the Compliance slice keeps them), each with its newest version's title and
// whether one of its versions is active.
export async function gaPlanningChoices(bookId) {
  const book = gaBookIdOf(bookId);
  const rules = await q(
    `SELECT rule_key, (array_agg(title ORDER BY version DESC))[1] AS title, bool_or(status = 'active') AS active
       FROM ga_tax_rules WHERE book_id = $1 AND area = 'tds_rate' AND status IN ('active', 'proposed')
      GROUP BY rule_key ORDER BY rule_key`, [book]);
  return {
    states: GA_IN_STATE_CODES.map(code => ({ code, name: GA_IN_STATES[code] })),
    tds_rules: rules.map(r => ({ rule_key: r.rule_key, title: r.title, active: r.active === true })),
  };
}

// The logins holding a grant on the book today: whom a dimension value can belong to (a department head).
export async function gaBookPeople(bookId) {
  const book = gaBookIdOf(bookId);
  const rows = await q(
    `SELECT a.user_id, u.name, a.roles, a.title FROM ga_access a JOIN users u ON u.id = a.user_id
      WHERE a.book_id = $1 AND u.active = 1 AND (a.expires_on IS NULL OR a.expires_on >= $2)
      ORDER BY lower(u.name), a.user_id`, [book, plantDateStr()]);
  return { people: rows };
}

// HR's people, for an employee sub-ledger's link (party_type 'employee'): their code, name and status, nothing of their pay or bank.
// Only for a login that HR & Payroll itself lets in (hr.access), and without anyone HR hides from that login entirely (hr/privacy.js):
// General Accounting never shows a person HR would not.
export async function gaBookEmployees(userId) {
  const level = await hrAccessFor(userId);
  if (!level) throw gaError(403, 'GA_FORBIDDEN', 'Linking a ledger to an employee needs HR & Payroll access. Ask the MD.');
  const hidden = await privacyFor(userId, level);
  const rows = await q(`SELECT id, code, COALESCE(NULLIF(btrim(display_name), ''), name) AS name, status FROM hr.people ORDER BY lower(name), id`);
  return { people: rows.filter(p => !hidden?.gone?.has(p.id)) };
}

// ── Tally's Alt+R / Ctrl+R: the narration of the last voucher ────────────────────────────────────────────────────────

// The narration of the voucher entered last in the book, by when it was made: of the same type (?type), or with a line on the same
// ledger (?ledger, the party's). Discarded vouchers and reversals (their narration is "Reversal of …") are passed over. null when none.
export async function gaLastNarration(bookId, { type = null, ledger = null } = {}) {
  const book = gaBookIdOf(bookId);
  const voucherType = type == null || type === '' ? null : type;
  if (voucherType !== null && (typeof voucherType !== 'string' || !Object.prototype.hasOwnProperty.call(GA_VOUCHER_TYPES, voucherType))) {
    throw gaBad('type is a voucher type: journal, receipt, payment, contra, sales, purchase, credit_note or debit_note.', 'type');
  }
  const ledgerId = ledger == null || ledger === '' ? null : gaIdOf(ledger);
  if (ledger != null && ledger !== '' && ledgerId == null) throw gaBad('ledger is a ledger id.', 'ledger');
  if (voucherType === null && ledgerId === null) throw gaBad('Say which: the type (?type) or the ledger (?ledger).', 'type');
  const row = await one(
    `SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.narration
       FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.status <> 'discarded' AND v.reversal_of_id IS NULL AND v.narration IS NOT NULL AND btrim(v.narration) <> ''
        AND ($2::text IS NULL OR v.voucher_type = $2::text)
        AND ($3::int IS NULL OR EXISTS (SELECT 1 FROM ga_voucher_lines l WHERE l.voucher_id = v.id AND l.ledger_id = $3::int))
      ORDER BY v.created_at DESC, v.id DESC
      LIMIT 1`, [book, voucherType, ledgerId]);
  return row ? { narration: row.narration, voucher: { id: row.id, number: row.number, voucher_date: row.voucher_date, voucher_type: row.voucher_type } }
    : { narration: null, voucher: null };
}

// ── Memorandum, optional and auto-reversing vouchers ─────────────────────────────────────────────────────────────────

const GA_PLAN_COLS = 'id, book_id, voucher_type, voucher_date, number, status, entry_class, auto_reverse_on, reversal_of_id, reversed_by_id, created_by_id, created_by, narration';

// A voucher's planning flags and, for an auto-reversing journal, what the run-due job has done about it.
export async function gaVoucherPlanning(voucherId) {
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  const v = await one(`SELECT ${GA_PLAN_COLS} FROM ga_vouchers WHERE id = $1`, [id]);
  if (!v) throw gaMissing();
  const auto = await one(
    `SELECT a.status, a.reversal_id, r.number AS reversal_number, r.status AS reversal_status, a.message, a.attempts, a.last_run_at, a.last_run_by
       FROM ga_auto_reversals a LEFT JOIN ga_vouchers r ON r.id = a.reversal_id WHERE a.voucher_id = $1`, [id]);
  return { planning: { voucher_id: v.id, entry_class: v.entry_class, auto_reverse_on: v.auto_reverse_on, auto_reversal: auto ?? null } };
}

// The maker sets a DRAFT's entry class (regular, memo, optional) and its auto-reverse day (a journal's, a regular one's, a day after
// its date). The voucher is locked FOR UPDATE first, as every draft edit is; the maker and the status are judged on the locked row.
// Nothing that changes nothing is written; a change is one audit row, action 'planning', with the flags before and after.
export async function gaSetVoucherPlanning(qc, oc, voucherId, input, actor) {
  const by = gaActing(actor);
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  const raw = input ?? {};
  let entryClass;
  if (raw.entry_class !== undefined) {
    if (typeof raw.entry_class !== 'string' || !GA_ENTRY_CLASS_KEYS.includes(raw.entry_class)) {
      throw gaBad('A voucher is regular, memo (a memorandum voucher) or optional.', 'entry_class');
    }
    entryClass = raw.entry_class;
  }
  let reverseOn;
  if (raw.auto_reverse_on !== undefined) {
    reverseOn = raw.auto_reverse_on == null || raw.auto_reverse_on === '' ? null : gaVoucherDate(raw.auto_reverse_on, 'auto_reverse_on');
  }

  const v = await oc(`SELECT ${GA_PLAN_COLS} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [id]);
  if (!v) throw gaMissing();
  if (v.created_by_id !== by.id) throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry can change how it is kept.');
  if (v.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT', 'Only a draft can be made memo, optional or auto-reversing: this one is no longer a draft.');
  if (v.voucher_type === 'opening' || v.reversal_of_id != null) {
    throw gaError(409, 'GA_BAD_INPUT', 'The Opening voucher and a reversal are kept as the app made them.');
  }
  const next = { entry_class: entryClass ?? v.entry_class, auto_reverse_on: reverseOn !== undefined ? reverseOn : v.auto_reverse_on };
  if (next.auto_reverse_on != null) {
    if (v.voucher_type !== 'journal') throw gaBad('Only a journal reverses itself on a day: a receipt, a payment or a contra is reversed by hand.', 'auto_reverse_on');
    if (next.entry_class !== 'regular') throw gaBad('A memorandum or optional voucher never posts, so it has nothing to reverse. Make it regular first.', 'auto_reverse_on');
    if (next.auto_reverse_on <= v.voucher_date) {
      throw gaError(409, 'GA_BAD_DATE', `The reversal is dated after the journal, which is dated ${v.voucher_date}.`, { field: 'auto_reverse_on' });
    }
  }
  if (next.entry_class === v.entry_class && next.auto_reverse_on === v.auto_reverse_on) return { voucher_id: id, ...next };
  await oc('UPDATE ga_vouchers SET entry_class = $2, auto_reverse_on = $3, updated_at = now() WHERE id = $1', [id, next.entry_class, next.auto_reverse_on]);
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'voucher', entityId: id, action: 'planning', userId: by.id, userName: by.name,
    before: { entry_class: v.entry_class, auto_reverse_on: v.auto_reverse_on }, after: next,
  });
  return { voucher_id: id, ...next };
}

// "Convert to regular": a memorandum or optional draft becomes an ordinary draft (its maker's), audited 'convert'. With `submit` it is
// submitted at once, the normal way (gaSubmitVoucher: it posts, or waits for an Approver), which mints a number; the voucher's number
// series is then taken before the voucher (gaVoucherCtx), the order every posting keeps.
export async function gaConvertVoucher(qc, oc, voucherId, actor, { submit = false } = {}) {
  const by = gaActing(actor);
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  if (submit) await gaVoucherCtx(qc, oc, id);
  const v = await oc(`SELECT ${GA_PLAN_COLS} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [id]);
  if (!v) throw gaMissing();
  if (v.created_by_id !== by.id) throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry can convert it.');
  if (v.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT');
  if (v.entry_class === 'regular') throw gaError(409, 'GA_BAD_INPUT', 'This voucher is already a regular one.');
  await oc("UPDATE ga_vouchers SET entry_class = 'regular', updated_at = now() WHERE id = $1", [id]);
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'voucher', entityId: id, action: 'convert', userId: by.id, userName: by.name,
    before: { entry_class: v.entry_class }, after: { entry_class: 'regular' },
  });
  if (!submit) return { voucher: { id, status: 'draft', entry_class: 'regular' } };
  return { voucher: await gaSubmitVoucher(qc, oc, id, actor) };
}

// The book's memorandum and optional vouchers (all of them drafts: they never post), newest first, with their totals in paise.
export async function gaListMemoVouchers(bookId) {
  const book = gaBookIdOf(bookId);
  const rows = await q(
    `SELECT v.id, v.voucher_type, v.voucher_date, v.entry_class, v.narration, v.reference, v.total, v.created_by_id, v.created_by, v.created_at,
            (SELECT COUNT(*)::int FROM ga_voucher_lines l WHERE l.voucher_id = v.id) AS line_count
       FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.entry_class <> 'regular' AND v.status = 'draft'
      ORDER BY v.voucher_date DESC, v.id DESC`, [book]);
  return { vouchers: rows.map(({ total, ...r }) => ({ ...r, total_paise: gaToPaise(total) })) };
}

// The book's auto-reversing journals, with where each stands:
//   draft / submitted   not posted yet (its reversal waits for it)
//   scheduled           posted; its day has not come
//   due                 posted; its day has come and the job has not reversed it yet
//   waiting             the job made its reversal, which waits for an Approver
//   failed              the job could not reverse it (the message says why); the next run tries again
//   reversed            reversed (by the job or by hand): reversal_number names it
//   cancelled           someone stopped it
export async function gaListAutoReversals(bookId, { today = plantDateStr() } = {}) {
  const book = gaBookIdOf(bookId);
  const rows = await q(
    `SELECT v.id, v.number, v.voucher_date, v.status, v.narration, v.total, v.auto_reverse_on, v.created_by, v.reversed_by_id,
            rb.number AS reversed_by_number, a.status AS job_status, a.reversal_id, r.number AS job_reversal_number, a.message, a.attempts,
            a.last_run_at, a.last_run_by
       FROM ga_vouchers v
       LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
       LEFT JOIN ga_auto_reversals a ON a.voucher_id = v.id
       LEFT JOIN ga_vouchers r ON r.id = a.reversal_id
      WHERE v.book_id = $1 AND v.auto_reverse_on IS NOT NULL AND v.status <> 'discarded'
      ORDER BY v.auto_reverse_on DESC, v.id DESC`, [book]);
  return {
    today,
    journals: rows.map(({ total, ...r }) => {
      let state;
      if (r.status !== 'posted') state = r.status;
      else if (r.reversed_by_id != null) state = 'reversed';
      else if (r.job_status === 'cancelled' || r.job_status === 'waiting' || r.job_status === 'failed') state = r.job_status;
      else state = r.auto_reverse_on <= today ? 'due' : 'scheduled';
      return { ...r, total_paise: gaToPaise(total), state, reversal_number: r.reversed_by_number ?? r.job_reversal_number ?? null };
    }),
  };
}

// Stop the run-due job reversing a posted journal (a reason required), or let it again (`resume`). A draft's day is changed on the
// draft (gaSetVoucherPlanning); a journal already reversed has nothing to stop.
export async function gaSetAutoReversalHold(qc, oc, voucherId, actor, { hold, reason = null } = {}) {
  const by = gaActing(actor);
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  const seen = await oc('SELECT book_id FROM ga_vouchers WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaLockName(oc, seen.book_id, `auto-reverse:${id}`);
  const v = await oc(`SELECT ${GA_PLAN_COLS} FROM ga_vouchers WHERE id = $1`, [id]);
  if (v.auto_reverse_on == null) throw gaError(409, 'GA_BAD_INPUT', 'This voucher does not reverse itself on a day.');
  if (v.status !== 'posted') throw gaError(409, 'GA_NOT_POSTED', 'It is not posted yet: change or clear its reversal day on the draft itself.');
  if (v.reversed_by_id != null) throw gaError(409, 'GA_ALREADY_REVERSED');
  const row = await oc('SELECT status FROM ga_auto_reversals WHERE voucher_id = $1 FOR UPDATE', [id]);
  if (hold) {
    if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the reversal is stopped.');
    if (row?.status === 'cancelled') return { voucher_id: id, status: 'cancelled' };
    if (row?.status === 'waiting') {
      throw gaError(409, 'GA_ALREADY_REVERSED', 'Its reversal is already made and waits for an Approver: reject or discard that reversal instead.');
    }
    await oc(
      `INSERT INTO ga_auto_reversals (book_id, voucher_id, due_on, status, message, created_by_id, created_by, last_run_at, last_run_by_id, last_run_by)
       VALUES ($1, $2, $3, 'cancelled', $4, $5, $6, now(), $5, $6)
       ON CONFLICT (voucher_id) DO UPDATE SET status = 'cancelled', message = EXCLUDED.message, last_run_at = now(),
         last_run_by_id = EXCLUDED.last_run_by_id, last_run_by = EXCLUDED.last_run_by`,
      [v.book_id, id, v.auto_reverse_on, why, by.id, by.name]);
    await gaAudit(qc, { bookId: v.book_id, entity: 'voucher', entityId: id, action: 'auto_reverse_hold', userId: by.id, userName: by.name, reason: why,
      before: { auto_reversal: row?.status ?? null }, after: { auto_reversal: 'cancelled' } });
    return { voucher_id: id, status: 'cancelled' };
  }
  if (row?.status !== 'cancelled') return { voucher_id: id, status: row?.status ?? null };
  await oc('DELETE FROM ga_auto_reversals WHERE voucher_id = $1', [id]);
  await gaAudit(qc, { bookId: v.book_id, entity: 'voucher', entityId: id, action: 'auto_reverse_resume', userId: by.id, userName: by.name, reason: why,
    before: { auto_reversal: 'cancelled' }, after: { auto_reversal: null } });
  return { voucher_id: id, status: null };
}

// What the job did about one journal, kept (one row per journal); a stopped one is never overwritten.
async function gaKeepAutoReversal(qc, { bookId, voucherId, dueOn, status, reversalId = null, message = null }, by) {
  await qc(
    `INSERT INTO ga_auto_reversals (book_id, voucher_id, due_on, status, reversal_id, message, attempts, last_run_at, last_run_by_id, last_run_by,
                                    created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 1, now(), $7, $8, $7, $8)
     ON CONFLICT (voucher_id) DO UPDATE SET status = EXCLUDED.status, reversal_id = EXCLUDED.reversal_id, message = EXCLUDED.message,
       attempts = ga_auto_reversals.attempts + 1, last_run_at = now(), last_run_by_id = EXCLUDED.last_run_by_id, last_run_by = EXCLUDED.last_run_by
     WHERE ga_auto_reversals.status <> 'cancelled'`,
    [bookId, voucherId, dueOn, status, reversalId, message, by.id, by.name]);
}

// The auto-reversals that are due on `day`: every posted journal of the book whose auto_reverse_on has come, not reversed, and not
// stopped. Each is reversed through gaReverseVoucher, dated its own day, with the book's reversal rule: an Approver's run posts it,
// an accountant's makes it wait for an Approver. One that cannot be reversed (a month locked, no year for the day, its journal dated
// after its day since) is kept as failed with the reason and tried again next time; one whose reversal already waits says so.
// Each runs inside a savepoint, so one refusal never undoes another's work. Idempotent: a reversed journal is never looked at again.
async function gaRunAutoReversals(qc, oc, bookId, actor, day, room) {
  const by = gaActing(actor);
  const due = await qc(
    `SELECT v.id, v.number, v.voucher_date, v.auto_reverse_on, a.status AS job_status, a.reversal_id,
            r.status AS reversal_status, r.number AS reversal_number
       FROM ga_vouchers v
       LEFT JOIN ga_auto_reversals a ON a.voucher_id = v.id
       LEFT JOIN ga_vouchers r ON r.id = a.reversal_id
      WHERE v.book_id = $1 AND v.status = 'posted' AND v.auto_reverse_on IS NOT NULL AND v.auto_reverse_on <= $2
        AND v.reversed_by_id IS NULL AND (a.status IS NULL OR a.status IN ('failed', 'waiting'))
      ORDER BY v.auto_reverse_on, v.id`, [bookId, day]);
  const out = [];
  for (const v of due) {
    if (room.left <= 0) { room.more = true; break; }
    // One journal at a time: a hold (gaSetAutoReversalHold) and this job take the same lock, and the hold is read again under it.
    await gaLockName(oc, bookId, `auto-reverse:${v.id}`);
    const held = await oc('SELECT status FROM ga_auto_reversals WHERE voucher_id = $1', [v.id]);
    if (held?.status === 'cancelled' || held?.status === 'done') continue;
    if (v.job_status === 'waiting' && v.reversal_status === 'submitted') {
      out.push({ voucher_id: v.id, number: v.number, due_on: v.auto_reverse_on, status: 'waiting', reversal: { id: v.reversal_id, number: v.reversal_number, status: v.reversal_status } });
      continue;
    }
    if (v.auto_reverse_on <= v.voucher_date) {
      const message = `${v.number} is dated ${v.voucher_date}, on or after its reversal day ${v.auto_reverse_on}: reverse it by hand, or let it stand.`;
      await gaKeepAutoReversal(qc, { bookId, voucherId: v.id, dueOn: v.auto_reverse_on, status: 'failed', message }, by);
      out.push({ voucher_id: v.id, number: v.number, due_on: v.auto_reverse_on, status: 'failed', message });
      continue;
    }
    await qc('SAVEPOINT ga_auto_reversal');
    try {
      const reversal = await gaReverseVoucher(qc, oc, v.id, actor, {
        date: v.auto_reverse_on, reason: `auto-reversal on ${v.auto_reverse_on}, set on the journal`,
      });
      await qc('RELEASE SAVEPOINT ga_auto_reversal');
      const status = reversal.status === 'posted' ? 'done' : 'waiting';
      await gaKeepAutoReversal(qc, { bookId, voucherId: v.id, dueOn: v.auto_reverse_on, status, reversalId: reversal.id }, by);
      room.left -= 1;
      out.push({ voucher_id: v.id, number: v.number, due_on: v.auto_reverse_on, status, reversal: { id: reversal.id, number: reversal.number, status: reversal.status } });
    } catch (e) {
      const refusal = gaRefusalOf(e);
      if (!refusal) throw e;
      await qc('ROLLBACK TO SAVEPOINT ga_auto_reversal');
      await gaKeepAutoReversal(qc, { bookId, voucherId: v.id, dueOn: v.auto_reverse_on, status: 'failed', message: refusal.message }, by);
      await gaAudit(qc, { bookId, entity: 'voucher', entityId: v.id, action: 'auto_reverse_failed', userId: by.id, userName: by.name,
        reason: refusal.message, source: 'automation' });
      out.push({ voucher_id: v.id, number: v.number, due_on: v.auto_reverse_on, status: 'failed', message: refusal.message, code: refusal.body?.code });
    }
  }
  return out;
}

// ── Recurring entries ────────────────────────────────────────────────────────────────────────────────────────────

const GA_RECURRING_COLS = 'id, book_id, name, voucher_type, template, frequency, day_of_month, start_on, end_on, next_run_on, run_mode, active, '
  + 'created_by_id, created_by, created_at';
const gaScheduleOf = r => ({ frequency: r.frequency, day_of_month: r.day_of_month, start_on: r.start_on, end_on: r.end_on });
const gaTemplateTotal = template => (template?.lines ?? []).reduce((sum, l) => sum + (Number.isSafeInteger(l.debit_paise) ? l.debit_paise : 0), 0);

// A template, checked as a voucher of its type would be when it posts, so a run never finds out what its template could have said:
// { template: { narration, reference, lines: [{ ledger_id, debit_paise, credit_paise, narration, dims }] }, total_paise, warnings }.
// At least two lines, balanced (409 GA_UNBALANCED and the rest of gaBalanceProblem); each ledger this book's, switched on and open to
// typed entries (a template is typed, though its runs carry a source); no bill details (each run would raise the same bill); the type's
// shape (a journal never touches bank or cash; a payment pays out of one); the dimensions this book's and switched on, and the ones a
// line lacks come back as warnings, never a refusal. The narration and reference may say {month}, {date} and {year} (planning.js
// gaRunText). The amounts are kept in paise in the template's JSON.
async function gaCleanTemplate(qc, bookId, voucherType, template) {
  if (template == null || typeof template !== 'object' || Array.isArray(template)) {
    throw gaBad('A recurring entry needs its template: the lines, and the narration if any.', 'template');
  }
  const narration = gaOptionalText(template.narration, 'narration', 2000);
  const reference = gaOptionalText(template.reference, 'reference', 255);
  const clean = gaCleanLines(template.lines === undefined ? [] : template.lines, GA_TEMPLATE_LINES_MAX);
  const balance = gaBalanceProblem(clean.lines);
  if (balance) throw gaError(409, balance.code, balance.message, { field: 'lines' });
  const billed = clean.lines.findIndex(l => l.bill_ref || l.bill_date || l.due_date);
  if (billed >= 0) {
    throw gaBad(`Line ${billed + 1} has bill details, and a recurring entry's lines carry none: every run would raise the same bill.`, `lines[${billed}].bill_ref`);
  }
  const ids = [...new Set(clean.lines.map(l => l.ledger_id))];
  const ledgers = new Map((await qc('SELECT id, name, group_id, active, manual_entry FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])',
    [bookId, ids])).map(l => [l.id, l]));
  const kinds = await gaGroupKinds(qc, bookId);
  const shaped = clean.lines.map((line, i) => {
    const ledger = ledgers.get(line.ledger_id);
    const where = `Line ${i + 1}`;
    if (!ledger) throw gaError(409, 'GA_WRONG_BOOK', `${where} uses a ledger that isn't one of this book's ledgers.`, { field: `lines[${i}].ledger_id` });
    if (!ledger.active) throw gaError(409, 'GA_LEDGER_INACTIVE', `${where} uses ${ledger.name}, which is switched off and takes no new postings.`, { field: `lines[${i}].ledger_id` });
    if (!ledger.manual_entry) throw gaError(409, 'GA_SYSTEM_LEDGER', `${where} uses ${ledger.name}, which is kept for system entries only.`, { field: `lines[${i}].ledger_id` });
    return { ...line, is_bank_cash: kinds.get(ledger.group_id)?.is_bank_cash === true };
  });
  const shape = gaShapeProblem(voucherType, shaped);
  if (shape) throw gaError(409, shape.code, shape.message, { field: 'lines' });
  const warnings = await gaCheckDims(qc, bookId, clean.lines);
  return {
    template: {
      narration, reference,
      lines: clean.lines.map(l => ({ ledger_id: l.ledger_id, debit_paise: l.debit_paise, credit_paise: l.credit_paise, narration: l.narration, dims: l.dims })),
    },
    total_paise: clean.debit_paise,
    warnings,
  };
}

// A schedule as the table keeps it, from what was sent (`was`, the template's own when it is edited): how often (monthly by default),
// the day of the month (1 to 31; 31 is the last day of every month; by default the start's day), the first day it may run (required),
// the last (none, or not before the first), and the run mode (draft by default).
function gaCleanSchedule(raw, was = null) {
  const pick = key => (raw[key] !== undefined ? raw[key] : was?.[key]);
  const frequency = pick('frequency') ?? 'monthly';
  if (typeof frequency !== 'string' || !GA_FREQUENCY_KEYS.includes(frequency)) throw gaBad('It recurs monthly, quarterly or yearly.', 'frequency');
  const startOn = pick('start_on');
  if (!gaIsValidDate(startOn)) throw gaError(400, 'GA_BAD_DATE', 'Say the first day it may run, written YYYY-MM-DD.', { field: 'start_on' });
  gaVoucherDate(startOn, 'start_on');
  const rawEnd = pick('end_on');
  const endOn = rawEnd == null || rawEnd === '' ? null : rawEnd;
  if (endOn !== null) {
    if (!gaIsValidDate(endOn)) throw gaError(400, 'GA_BAD_DATE', "The last day isn't a valid date. Write it as YYYY-MM-DD.", { field: 'end_on' });
    if (endOn < startOn) throw gaError(409, 'GA_BAD_DATE', 'The last day comes before the first.', { field: 'end_on' });
  }
  const dayOfMonth = pick('day_of_month') ?? Number(startOn.slice(8));
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw gaBad('The day of the month is 1 to 31; 31 is the last day of every month.', 'day_of_month');
  }
  const runMode = pick('run_mode') ?? 'draft';
  if (runMode !== 'draft' && runMode !== 'submit') throw gaBad('A run makes a draft, or submits it.', 'run_mode');
  return { frequency, day_of_month: dayOfMonth, start_on: startOn, end_on: endOn, run_mode: runMode };
}

// A template as the API says it: its total in paise, the next few days it falls on, whether it is due on `today`, its last run.
function gaRecurringOut(row, { today, lastRun = null } = {}) {
  return {
    ...row, total_paise: gaTemplateTotal(row.template),
    due: row.active && row.next_run_on != null && row.next_run_on <= today,
    upcoming: row.active ? gaUpcomingRuns(row) : [],
    last_run: lastRun,
  };
}

// The book's recurring entries, by name, each with its last run.
export async function gaListRecurring(bookId, { today = plantDateStr() } = {}) {
  const book = gaBookIdOf(bookId);
  const rows = await q(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE book_id = $1 ORDER BY active DESC, lower(name), id`, [book]);
  const last = await q(
    `SELECT DISTINCT ON (r.recurring_id) r.recurring_id, r.run_on, r.status, r.message, r.voucher_id, v.number, v.status AS voucher_status
       FROM ga_recurring_runs r LEFT JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE r.book_id = $1 ORDER BY r.recurring_id, r.run_on DESC, r.id DESC`, [book]);
  const lastOf = new Map(last.map(r => [r.recurring_id, r]));
  return { today, recurring: rows.map(r => gaRecurringOut(r, { today, lastRun: lastOf.get(r.id) ?? null })) };
}

// One recurring entry with every run it has made, newest first.
export async function gaRecurringView(recurringId, { today = plantDateStr() } = {}) {
  const id = gaIdOf(recurringId);
  if (id == null) throw gaMissing();
  const row = await one(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE id = $1`, [id]);
  if (!row) throw gaMissing();
  const runs = await q(
    `SELECT r.id, r.run_on, r.status, r.message, r.voucher_id, v.number, v.status AS voucher_status, r.created_by, r.created_at
       FROM ga_recurring_runs r LEFT JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE r.recurring_id = $1 ORDER BY r.run_on DESC, r.id DESC`, [id]);
  return { recurring: gaRecurringOut(row, { today, lastRun: runs[0] ?? null }), runs };
}

// The days a template would run on next, as a preview of its schedule: its next run and the ones after it, `count` in all.
export function gaUpcomingRuns(row, count = 3) {
  const out = [];
  for (let day = row.next_run_on; day && out.length < count; day = gaNextRunAfter(gaScheduleOf(row), day)) out.push(day);
  return out;
}

async function gaRecurringNameFree(oc, bookId, name, exceptId = null) {
  const taken = await oc('SELECT id FROM ga_recurring WHERE book_id = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3::int', [bookId, name, exceptId]);
  if (taken) throw gaError(409, 'GA_DUPLICATE_NAME', `This book already has a recurring entry called ${name}.`, { field: 'name' });
}

// A new recurring entry: { name, voucher_type, template, frequency, day_of_month, start_on, end_on, run_mode }. Its first run is the
// first day of the schedule on or after start_on; a schedule with no such day (its last day comes first) is refused. Answers the entry
// and the template's `warnings` (dimensions its lines lack).
export async function gaCreateRecurring(qc, oc, bookId, input, actor) {
  const by = gaWho(actor);
  const book = gaBookIdOf(bookId);
  const raw = input ?? {};
  const name = gaDimName(raw.name, 'A recurring entry');
  const type = raw.voucher_type ?? 'journal';
  if (!GA_RECURRING_TYPES.includes(type)) throw gaBad('A recurring entry is a journal, a receipt, a payment or a contra.', 'voucher_type');
  const schedule = gaCleanSchedule(raw);
  const first = gaFirstRunOn(schedule);
  if (!first) throw gaError(409, 'GA_BAD_DATE', 'This schedule never falls on a day between its first and last days.', { field: 'end_on' });
  const { template, warnings } = await gaCleanTemplate(qc, book, type, raw.template);
  await gaLockName(oc, book, 'recurring');
  await gaRecurringNameFree(oc, book, name);
  const row = await oc(
    `INSERT INTO ga_recurring (book_id, name, voucher_type, template, frequency, day_of_month, start_on, end_on, next_run_on, run_mode,
                               created_by_id, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${GA_RECURRING_COLS}`,
    [book, name, type, JSON.stringify(template), schedule.frequency, schedule.day_of_month, schedule.start_on, schedule.end_on, first,
      schedule.run_mode, by.id, by.name]);
  await gaAudit(qc, { bookId: book, entity: 'recurring', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return { recurring: gaRecurringOut(row, { today: plantDateStr() }), warnings };
}

// Edit a recurring entry: its name, template, schedule, run mode, or switch it off (active false) and on. Its next run is worked out
// again from the schedule: the first day after its last made (or skipped) run, or from its start when it has none; a run that failed
// is tried again on its day. The row is locked FOR UPDATE, which the run-due job takes too, so an edit and a run go one after the other.
export async function gaUpdateRecurring(qc, oc, recurringId, input, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(recurringId);
  if (id == null) throw gaMissing();
  const raw = input ?? {};
  const before = await oc(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE id = $1 FOR UPDATE`, [id]);
  if (!before) throw gaMissing();
  const next = {};
  let warnings = [];
  if (raw.name !== undefined) next.name = gaDimName(raw.name, 'A recurring entry');
  if (raw.active !== undefined) next.active = gaFlagOf(raw.active, 'active');
  if (raw.template !== undefined) {
    const cleaned = await gaCleanTemplate(qc, before.book_id, before.voucher_type, raw.template);
    next.template = cleaned.template;
    warnings = cleaned.warnings;
  }
  const schedule = gaCleanSchedule(raw, before);
  Object.assign(next, schedule);
  const lastDone = await oc(
    "SELECT MAX(run_on) AS run_on FROM ga_recurring_runs WHERE recurring_id = $1 AND status IN ('created', 'skipped')", [id]);
  next.next_run_on = lastDone?.run_on ? gaNextPeriodRun(schedule, lastDone.run_on) : gaFirstRunOn(schedule);

  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => (
    key === 'template' ? JSON.stringify(value) !== JSON.stringify(before.template) : value !== before[key])));
  if (!Object.keys(changes).length) return { recurring: gaRecurringOut(before, { today: plantDateStr() }), warnings };
  if (changes.name) {
    await gaLockName(oc, before.book_id, 'recurring');
    await gaRecurringNameFree(oc, before.book_id, changes.name, id);
  }
  const values = Object.entries(changes).map(([key, value]) => (key === 'template' ? JSON.stringify(value) : value));
  const sets = gaSets(changes).map(s => (s.startsWith('template ') ? `${s}::jsonb` : s));
  const after = await oc(`UPDATE ga_recurring SET ${sets.join(', ')} WHERE id = $1 RETURNING ${GA_RECURRING_COLS}`, [id, ...values]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'recurring', entityId: id, action: 'edit', userId: by.id, userName: by.name, before, after });
  return { recurring: gaRecurringOut(after, { today: plantDateStr() }), warnings };
}

// Skip the next run (a reason required): it is kept as skipped, with the reason, and the schedule moves to the day after it.
export async function gaSkipRecurring(qc, oc, recurringId, { run_on, reason } = {}, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(recurringId);
  if (id == null) throw gaMissing();
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  const row = await oc(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE id = $1 FOR UPDATE`, [id]);
  if (!row) throw gaMissing();
  if (!row.next_run_on) throw gaError(409, 'GA_BAD_INPUT', 'This recurring entry has no run left to skip.');
  if (run_on !== row.next_run_on) {
    throw gaError(409, 'GA_CHANGED', `Only the next run can be skipped, and the next run is on ${row.next_run_on}.`, { field: 'run_on' });
  }
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why this run is skipped.');
  await qc(
    `INSERT INTO ga_recurring_runs (book_id, recurring_id, run_on, status, message, created_by_id, created_by)
     VALUES ($1, $2, $3, 'skipped', $4, $5, $6)
     ON CONFLICT (recurring_id, run_on) DO UPDATE SET status = 'skipped', message = EXCLUDED.message, voucher_id = NULL
     WHERE ga_recurring_runs.status <> 'created'`,
    [row.book_id, id, run_on, why, by.id, by.name]);
  const next = gaNextRunAfter(gaScheduleOf(row), run_on);
  const after = await oc(`UPDATE ga_recurring SET next_run_on = $2 WHERE id = $1 RETURNING ${GA_RECURRING_COLS}`, [id, next]);
  await gaAudit(qc, { bookId: row.book_id, entity: 'recurring', entityId: id, action: 'skip', userId: by.id, userName: by.name, reason: why,
    before: { next_run_on: row.next_run_on }, after: { next_run_on: next, skipped: run_on } });
  return { recurring: gaRecurringOut(after, { today: plantDateStr() }) };
}

// Run one template (locked FOR UPDATE by the caller) up to `day`: each day it is due on, oldest first, its voucher made through
// gaCreateTaxedDraft (source 'recurring', key '<id>:<run_on>', audit source 'automation'): a voucher already made for that day is found
// and not made again. run_mode 'submit' then sends a voucher this login made through gaSubmitVoucher (it posts, or waits for an
// Approver). Each run sits in a savepoint: a run that is refused (a ledger switched off since, a locked month, no year for the day) is
// rolled back alone, kept as failed with the reason, and the template stops there, so the next press tries that same day again. A
// fault that is no refusal stops the request. Returns what each run did; moves next_run_on past every day it made.
async function gaRunTemplate(qc, oc, row, actor, day, room) {
  const by = gaActing(actor);
  const schedule = gaScheduleOf(row);
  const out = [];
  let next = row.next_run_on;
  let made = 0;
  while (next && next <= day && (!row.end_on || next <= row.end_on)) {
    if (made >= GA_RUNS_PER_TEMPLATE || room.left <= 0) { room.more = true; break; }
    const runOn = next;
    await qc('SAVEPOINT ga_recurring_run');
    try {
      const system = await qc('SELECT name FROM ga_ledgers WHERE id = ANY($1::int[]) AND (NOT manual_entry OR NOT active) ORDER BY id LIMIT 1',
        [(row.template?.lines ?? []).map(l => l.ledger_id)]);
      if (system.length) {
        throw gaError(409, 'GA_LEDGER_INACTIVE', `${system[0].name} is switched off or kept for system entries, so this entry can't use it. Edit the template.`);
      }
      const t = row.template ?? {};
      const voucher = await gaCreateTaxedDraft(qc, oc, {
        book_id: row.book_id, voucher_type: row.voucher_type, voucher_date: runOn,
        narration: gaRunText(t.narration ?? null, runOn), reference: gaRunText(t.reference ?? null, runOn),
        lines: (t.lines ?? []).map(l => ({ ...l, narration: gaRunText(l.narration ?? null, runOn) })),
        source_type: 'recurring', source_key: `${row.id}:${runOn}`,
      }, actor, { source: 'automation' });
      let result = voucher;
      if (row.run_mode === 'submit' && voucher.status === 'draft' && voucher.created_by_id === by.id) {
        result = await gaSubmitVoucher(qc, oc, voucher.id, actor);
      }
      await qc('RELEASE SAVEPOINT ga_recurring_run');
      await qc(
        `INSERT INTO ga_recurring_runs (book_id, recurring_id, run_on, voucher_id, status, message, created_by_id, created_by)
         VALUES ($1, $2, $3, $4, 'created', NULL, $5, $6)
         ON CONFLICT (recurring_id, run_on) DO UPDATE SET status = 'created', voucher_id = EXCLUDED.voucher_id, message = NULL`,
        [row.book_id, row.id, runOn, result.id, by.id, by.name]);
      if (!voucher.existing) {
        await gaAudit(qc, { bookId: row.book_id, entity: 'recurring', entityId: row.id, action: 'run', userId: by.id, userName: by.name, source: 'automation',
          after: { run_on: runOn, voucher_id: result.id, status: result.status, number: result.number ?? null } });
      }
      out.push({ recurring_id: row.id, name: row.name, run_on: runOn, status: voucher.existing ? 'existing' : 'created',
        voucher: { id: result.id, number: result.number ?? null, status: result.status }, warnings: voucher.warnings ?? [] });
      made += 1;
      if (!voucher.existing) room.left -= 1;
      next = gaNextRunAfter(schedule, runOn);
    } catch (e) {
      const refusal = gaRefusalOf(e);
      if (!refusal) throw e;
      await qc('ROLLBACK TO SAVEPOINT ga_recurring_run');
      await qc(
        `INSERT INTO ga_recurring_runs (book_id, recurring_id, run_on, status, message, created_by_id, created_by)
         VALUES ($1, $2, $3, 'failed', $4, $5, $6)
         ON CONFLICT (recurring_id, run_on) DO UPDATE SET status = 'failed', message = EXCLUDED.message, voucher_id = NULL
         WHERE ga_recurring_runs.status <> 'created'`,
        [row.book_id, row.id, runOn, refusal.message, by.id, by.name]);
      await gaAudit(qc, { bookId: row.book_id, entity: 'recurring', entityId: row.id, action: 'run_failed', userId: by.id, userName: by.name,
        source: 'automation', reason: refusal.message, after: { run_on: runOn } });
      out.push({ recurring_id: row.id, name: row.name, run_on: runOn, status: 'failed', message: refusal.message, code: refusal.body?.code });
      break;
    }
  }
  if (next !== row.next_run_on) await oc('UPDATE ga_recurring SET next_run_on = $2 WHERE id = $1', [row.id, next]);
  return out;
}

// The day "Run due now" runs to: the one asked for (Tally's current date, F2), or the plant's today.
function gaRunDay(asOf) {
  if (asOf == null || asOf === '') return plantDateStr();
  return gaVoucherDate(asOf, 'as_of');
}

// "Run due now" for one recurring entry (it need not be due: it runs every day of its schedule up to `as_of` it has not run yet).
export async function gaRunRecurring(qc, oc, recurringId, actor, { asOf = null } = {}) {
  const id = gaIdOf(recurringId);
  if (id == null) throw gaMissing();
  const day = gaRunDay(asOf);
  const row = await oc(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE id = $1 FOR UPDATE`, [id]);
  if (!row) throw gaMissing();
  if (!row.active) throw gaError(409, 'GA_BAD_INPUT', `${row.name} is switched off. Switch it on to run it.`);
  const room = { left: GA_RUNS_PER_CALL, more: false };
  const runs = await gaRunTemplate(qc, oc, row, actor, day, room);
  return { as_of: day, recurring: runs, reversals: [], more: room.more };
}

// "Run due now" for a book: every switched-on recurring entry due on `as_of` (oldest due first), then every auto-reversal due. The
// templates are locked FOR UPDATE first, in one statement, in the order they are run, so two presses at once go one after the other
// and the second finds the work done. At most GA_RUNS_PER_TEMPLATE runs of one template and GA_RUNS_PER_CALL vouchers in all: `more`
// says another press has work left.
export async function gaRunDue(qc, oc, bookId, actor, { asOf = null } = {}) {
  gaActing(actor);
  const book = gaBookIdOf(bookId);
  const day = gaRunDay(asOf);
  const rows = await qc(
    `SELECT ${GA_RECURRING_COLS} FROM ga_recurring
      WHERE book_id = $1 AND active AND next_run_on IS NOT NULL AND next_run_on <= $2
      ORDER BY next_run_on, id FOR UPDATE`, [book, day]);
  const room = { left: GA_RUNS_PER_CALL, more: false };
  const recurring = [];
  for (const row of rows) recurring.push(...await gaRunTemplate(qc, oc, row, actor, day, room));
  const reversals = await gaRunAutoReversals(qc, oc, book, actor, day, room);
  return { as_of: day, recurring, reversals, more: room.more };
}

// ── Budgets ──────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_BUDGET_COLS = 'id, book_id, year_id, name, status, version, notes, approved_by_id, approved_by, approved_at, created_by_id, created_by, created_at';
const gaBudgetOut = (row, year) => ({ ...row, year_label: year?.label ?? row.year_label ?? null });
const gaScopeSql = (alias, arg) => `EXISTS (SELECT 1 FROM jsonb_each_text(${alias}.dims) sd WHERE sd.value = ANY(${arg}::text[]))`;

// The book's budgets, newest year first, each with its line count and total in paise. A department head sees every budget, with
// only the lines of their values counted.
export async function gaListBudgets(bookId, { scopeValues = null } = {}) {
  const book = gaBookIdOf(bookId);
  const args = [book];
  let scope = 'true';
  if (scopeValues != null) { args.push(scopeValues.map(String)); scope = gaScopeSql('l', '$2'); }
  const rows = await q(
    `SELECT b.id, b.book_id, b.year_id, y.label AS year_label, y.start_date, b.name, b.status, b.version, b.notes, b.approved_by, b.approved_at,
            b.created_by, b.created_at, COUNT(l.id)::int AS line_count, COALESCE(SUM(l.amount), 0) AS total
       FROM ga_budgets b JOIN ga_years y ON y.id = b.year_id
       LEFT JOIN ga_budget_lines l ON l.budget_id = b.id AND ${scope}
      WHERE b.book_id = $1
      GROUP BY b.id, y.label, y.start_date
      ORDER BY y.start_date DESC, lower(b.name), b.version DESC, b.id DESC`, args);
  const years = await q('SELECT id, label, start_date, end_date FROM ga_years WHERE book_id = $1 ORDER BY start_date DESC', [book]);
  return { budgets: rows.map(({ total, start_date, ...r }) => ({ ...r, total_paise: gaToPaise(total) })), years, scoped: scopeValues != null };
}

// The ledgers and groups of a book by id, each with its name and nature, and for a group every ledger beneath it: what budget rows
// are named by and what a group row's actual adds up.
async function gaChartOf(qx, bookId) {
  const groups = await qx('SELECT id, parent_id, name, nature FROM ga_groups WHERE book_id = $1', [bookId]);
  const ledgers = await qx('SELECT id, group_id, name, active FROM ga_ledgers WHERE book_id = $1', [bookId]);
  const groupById = new Map(groups.map(g => [g.id, g]));
  const children = new Map();
  for (const g of groups) { if (!children.has(g.parent_id)) children.set(g.parent_id, []); children.get(g.parent_id).push(g.id); }
  const ledgersIn = new Map();
  const under = groupId => {
    if (ledgersIn.has(groupId)) return ledgersIn.get(groupId);
    ledgersIn.set(groupId, []);
    const ids = [...ledgers.filter(l => l.group_id === groupId).map(l => l.id), ...(children.get(groupId) ?? []).flatMap(under)];
    ledgersIn.set(groupId, ids);
    return ids;
  };
  const ledgerById = new Map(ledgers.map(l => [l.id, l]));
  return {
    ledger: id => { const l = ledgerById.get(id); return l ? { ...l, nature: groupById.get(l.group_id)?.nature ?? null } : null; },
    group: id => groupById.get(id) ?? null,
    ledgerIdsUnder: under,
  };
}

// One budget with its rows (planning.js gaBudgetRowsOf: ledger or group × dimensions, twelve months), each named, and its months.
// A department head sees only the rows of their values.
export async function gaBudgetView(budgetId, { scopeValues = null } = {}) {
  const id = gaIdOf(budgetId);
  if (id == null) throw gaMissing();
  const budget = await one(`SELECT ${GA_BUDGET_COLS} FROM ga_budgets WHERE id = $1`, [id]);
  if (!budget) throw gaMissing();
  const year = await one('SELECT id, label, start_date, end_date FROM ga_years WHERE id = $1', [budget.year_id]);
  const lines = await q('SELECT ledger_id, group_id, dims, month_no, amount FROM ga_budget_lines WHERE budget_id = $1 ORDER BY id', [id]);
  const chart = await gaChartOf(q, budget.book_id);
  const rows = gaBudgetRowsOf(lines.map(l => ({ ...l, amount_paise: gaToPaise(l.amount) })))
    .filter(r => gaInScope(r.dims, scopeValues))
    .map(r => {
      const target = r.ledger_id != null ? chart.ledger(r.ledger_id) : chart.group(r.group_id);
      return { ...r, key: gaBudgetRowKey(r), name: target?.name ?? '(gone)', nature: target?.nature ?? null };
    });
  const history = await q(
    `SELECT id, action, user_name, reason, at FROM ga_audit_log WHERE book_id = $1 AND entity = 'budget' AND entity_id = $2 ORDER BY id`,
    [budget.book_id, id]);
  return { budget: gaBudgetOut(budget, year), months: gaBudgetMonths(year?.label), rows, history, scoped: scopeValues != null };
}

// A budget's name: required, one space for every run, 100 at most.
const gaBudgetName = value => gaDimName(value, 'A budget');

// A new budget, a draft, for one of the book's financial years: { year_id, name, notes }. A name the year already has (in any version)
// is refused: a new version of a budget is made from it (Revise).
export async function gaCreateBudget(qc, oc, bookId, input, actor) {
  const by = gaWho(actor);
  const book = gaBookIdOf(bookId);
  const raw = input ?? {};
  const yearId = gaIdOf(raw.year_id);
  if (yearId == null) throw gaBad('Say which financial year the budget is for.', 'year_id');
  const name = gaBudgetName(raw.name);
  const notes = gaOptionalText(raw.notes, 'notes', GA_NOTES_MAX);
  const year = await oc('SELECT id, label FROM ga_years WHERE id = $1 AND book_id = $2', [yearId, book]);
  if (!year) throw gaError(409, 'GA_WRONG_BOOK', "That financial year isn't one of this book's.", { field: 'year_id' });
  await gaLockName(oc, book, 'budgets');
  if (await oc('SELECT id FROM ga_budgets WHERE book_id = $1 AND year_id = $2 AND lower(name) = lower($3)', [book, yearId, name])) {
    throw gaError(409, 'GA_DUPLICATE_NAME', `${year.label} already has a budget called ${name}. Revise it to make a new version.`, { field: 'name' });
  }
  const budget = await oc(
    `INSERT INTO ga_budgets (book_id, year_id, name, notes, created_by_id, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${GA_BUDGET_COLS}`,
    [book, yearId, name, notes, by.id, by.name]);
  await gaAudit(qc, { bookId: book, entity: 'budget', entityId: budget.id, action: 'create', userId: by.id, userName: by.name, after: budget });
  return { budget: gaBudgetOut(budget, year) };
}

// A budget locked for a write, with its year. `budgetId` must be one: a budget that is not there is a 404.
async function gaLockedBudget(oc, budgetId) {
  const id = gaIdOf(budgetId);
  if (id == null) throw gaMissing();
  const budget = await oc(`SELECT ${GA_BUDGET_COLS} FROM ga_budgets WHERE id = $1 FOR UPDATE`, [id]);
  if (!budget) throw gaMissing();
  const year = await oc('SELECT id, label, start_date, end_date FROM ga_years WHERE id = $1', [budget.year_id]);
  return { budget, year };
}

const GA_STATUS_WORDS = { draft: 'a draft', submitted: 'submitted for approval', approved: 'approved', archived: 'archived' };
const GA_MOVE_WORDS = { submit: 'submitted', approve: 'approved', reject: 'sent back', archive: 'archived' };
const gaNotDraft = budget => gaError(409, 'GA_NOT_DRAFT',
  `This budget is ${GA_STATUS_WORDS[budget.status] ?? budget.status}, so its figures can't change. ${budget.status === 'approved' ? 'Revise it to make a new version.' : budget.status === 'submitted' ? 'An Approver can send it back to draft.' : ''}`.trim());

// Rename a budget or change its notes. The name only while it is a draft; the notes until it is archived.
export async function gaUpdateBudget(qc, oc, budgetId, input, actor) {
  const by = gaWho(actor);
  const raw = input ?? {};
  const { budget, year } = await gaLockedBudget(oc, budgetId);
  const next = {};
  if (raw.name !== undefined) next.name = gaBudgetName(raw.name);
  if (raw.notes !== undefined) next.notes = gaOptionalText(raw.notes, 'notes', GA_NOTES_MAX);
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== budget[key]));
  if (!Object.keys(changes).length) return { budget: gaBudgetOut(budget, year) };
  if (changes.name && budget.status !== 'draft') throw gaNotDraft(budget);
  if (budget.status === 'archived') throw gaError(409, 'GA_NOT_DRAFT', 'This budget is archived, and an archived budget is kept as it was.');
  if (changes.name) {
    await gaLockName(oc, budget.book_id, 'budgets');
    if (await oc('SELECT id FROM ga_budgets WHERE book_id = $1 AND year_id = $2 AND lower(name) = lower($3) AND id <> $4', [budget.book_id, budget.year_id, changes.name, budget.id])) {
      throw gaError(409, 'GA_DUPLICATE_NAME', `${year.label} already has a budget called ${changes.name}.`, { field: 'name' });
    }
  }
  const after = await oc(`UPDATE ga_budgets SET ${gaSets(changes).join(', ')} WHERE id = $1 RETURNING ${GA_BUDGET_COLS}`, [budget.id, ...Object.values(changes)]);
  await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: budget.id, action: 'edit', userId: by.id, userName: by.name, before: budget, after });
  return { budget: gaBudgetOut(after, year) };
}

// A budget's rows as sent ({ rows: [{ ledger_id | group_id, dims, months: [12 whole paise] }] }), checked: each names one ledger or one
// group of this book (not both), its dimensions this book's and switched on, twelve amounts of whole paise from zero up; a row of all
// zeros is no row; the same ledger or group with the same dimensions twice is refused.
async function gaCleanBudgetRows(qc, bookId, input) {
  const list = input?.rows;
  if (!Array.isArray(list)) throw gaBad('Send the budget as rows: [{ ledger_id or group_id, dims, months: [twelve amounts in paise] }].', 'rows');
  if (list.length > GA_BUDGET_ROWS_MAX) throw gaBad(`A budget takes ${GA_BUDGET_ROWS_MAX} rows at most.`, 'rows');
  const rows = [];
  const at = [];                  // where each kept row was in what was sent, for the refusals below
  const seen = new Map();
  list.forEach((raw, i) => {
    const where = `Row ${i + 1}`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw gaBad(`${where} must be an object.`, `rows[${i}]`);
    const ledgerId = raw.ledger_id == null || raw.ledger_id === '' ? null : gaIdOf(raw.ledger_id);
    const groupId = raw.group_id == null || raw.group_id === '' ? null : gaIdOf(raw.group_id);
    if ((raw.ledger_id != null && raw.ledger_id !== '' && ledgerId == null) || (raw.group_id != null && raw.group_id !== '' && groupId == null)) {
      throw gaBad(`${where} names a ledger or group that cannot be one.`, `rows[${i}]`);
    }
    if ((ledgerId == null) === (groupId == null)) throw gaBad(`${where} is a budget for one ledger or one group: say which.`, `rows[${i}].ledger_id`);
    const months = raw.months;
    if (!Array.isArray(months) || months.length !== 12) throw gaBad(`${where} needs twelve months of figures, April first.`, `rows[${i}].months`);
    months.forEach((p, m) => {
      if (!Number.isSafeInteger(p) || p < 0 || p >= GA_MAX_PAISE) {
        throw gaError(400, 'GA_BAD_AMOUNT', `${where}, month ${m + 1}: a budget is a whole number of paise, from zero to under ₹1 lakh crore.`, { field: `rows[${i}].months` });
      }
    });
    const dims = gaDimsForApi(raw.dims);
    if (raw.dims != null && (typeof raw.dims !== 'object' || Array.isArray(raw.dims))) throw gaBad(`${where}: dimensions are an object of dimension id to value id.`, `rows[${i}].dims`);
    const row = { ledger_id: ledgerId, group_id: groupId, dims, months: [...months] };
    const key = gaBudgetRowKey(row);
    if (seen.has(key)) throw gaBad(`${where} repeats row ${seen.get(key) + 1}: one row for each ledger or group and set of dimensions.`, `rows[${i}]`);
    seen.set(key, i);
    if (months.some(p => p > 0)) { rows.push(row); at.push(i); }
  });
  const ledgerIds = [...new Set(rows.filter(r => r.ledger_id != null).map(r => r.ledger_id))];
  const groupIds = [...new Set(rows.filter(r => r.group_id != null).map(r => r.group_id))];
  const ledgers = new Set((await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, ledgerIds])).map(r => r.id));
  const groups = new Set((await qc('SELECT id FROM ga_groups WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, groupIds])).map(r => r.id));
  rows.forEach((r, k) => {
    const i = at[k];
    if (r.ledger_id != null && !ledgers.has(r.ledger_id)) throw gaError(409, 'GA_WRONG_BOOK', `Row ${i + 1} names a ledger that isn't one of this book's.`, { field: `rows[${i}].ledger_id` });
    if (r.group_id != null && !groups.has(r.group_id)) throw gaError(409, 'GA_WRONG_BOOK', `Row ${i + 1} names a group that isn't one of this book's.`, { field: `rows[${i}].group_id` });
  });
  // The dimensions, as a line's are (gaCheckDims): this book's, each value its own dimension's, both switched on.
  const dimIds = [...new Set(rows.flatMap(r => Object.keys(r.dims).map(Number)))];
  if (dimIds.length) {
    const dimensions = new Map((await qc('SELECT id, name, active FROM ga_dimensions WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, dimIds]))
      .map(d => [d.id, d]));
    const values = new Map((await qc('SELECT id, dimension_id, name, active FROM ga_dimension_values WHERE book_id = $1 AND id = ANY($2::int[])',
      [bookId, [...new Set(rows.flatMap(r => Object.values(r.dims)))]])).map(v => [v.id, v]));
    rows.forEach((r, k) => {
      const where = `Row ${at[k] + 1}`;
      const field = `rows[${at[k]}].dims`;
      for (const [key, valueId] of Object.entries(r.dims)) {
        const dimension = dimensions.get(Number(key));
        const value = values.get(valueId);
        if (!dimension) throw gaError(409, 'GA_WRONG_BOOK', `${where} is tagged with a dimension that isn't one of this book's.`, { field });
        if (!value) throw gaError(409, 'GA_WRONG_BOOK', `${where} is tagged ${dimension.name} with a value that isn't one of this book's.`, { field });
        if (value.dimension_id !== dimension.id) throw gaBad(`${where} is tagged ${dimension.name} with ${value.name}, which is not a ${dimension.name}.`, field);
        if (!dimension.active) throw gaBad(`${where} is tagged ${dimension.name}, which is switched off.`, field);
        if (!value.active) throw gaBad(`${where} is tagged ${dimension.name} ${value.name}, which is switched off.`, field);
      }
    });
  }
  return rows;
}

// Replace a draft budget's rows with the ones sent (gaCleanBudgetRows). A department head (`scopeValues`) replaces only the rows of
// their values, and every row they send must carry one: the rest of the budget stays as it is. One audit row, 'lines', with the rows
// before and after (by count and total; the rows themselves up to 500).
export async function gaSetBudgetLines(qc, oc, budgetId, input, actor, { scopeValues = null } = {}) {
  const by = gaWho(actor);
  const { budget, year } = await gaLockedBudget(oc, budgetId);
  if (budget.status !== 'draft') throw gaNotDraft(budget);
  const rows = await gaCleanBudgetRows(qc, budget.book_id, input);
  if (scopeValues != null) {
    const outside = rows.findIndex(r => !gaInScope(r.dims, scopeValues));
    if (outside >= 0) throw gaError(403, 'GA_FORBIDDEN', `Row ${outside + 1} is not tagged with one of your departments, so it is not yours to set.`, { field: `rows[${outside}].dims` });
  }
  const linesBefore = await qc('SELECT id, ledger_id, group_id, dims, month_no, amount FROM ga_budget_lines WHERE budget_id = $1', [budget.id]);
  const mine = linesBefore.filter(l => gaInScope(l.dims, scopeValues));
  const summary = lines => ({ lines: lines.length, total_paise: lines.reduce((s, l) => s + gaToPaise(l.amount), 0) });
  if (mine.length) await qc('DELETE FROM ga_budget_lines WHERE id = ANY($1::int[])', [mine.map(l => l.id)]);
  const flat = rows.flatMap(r => r.months.map((p, m) => ({ ...r, month_no: m + 1, amount: p })).filter(x => x.amount > 0));
  for (let start = 0; start < flat.length; start += 500) {
    const chunk = flat.slice(start, start + 500);
    const args = [budget.book_id, budget.id, by.id, by.name];
    const tuples = chunk.map(x => {
      args.push(x.ledger_id, x.group_id, JSON.stringify(x.dims), x.month_no, gaFromPaise(x.amount));
      const n = args.length;
      return `($1::int, $2::int, $${n - 4}::int, $${n - 3}::int, $${n - 2}::jsonb, $${n - 1}::smallint, $${n}::numeric, $3::int, $4::text)`;
    });
    await qc(
      `INSERT INTO ga_budget_lines (book_id, budget_id, ledger_id, group_id, dims, month_no, amount, created_by_id, created_by) VALUES ${tuples.join(', ')}`,
      args);
  }
  const total = flat.reduce((s, x) => s + x.amount, 0);
  const after = { lines: flat.length, total_paise: total, rows: rows.length <= 500 ? rows : undefined };
  await gaAudit(qc, {
    bookId: budget.book_id, entity: 'budget', entityId: budget.id, action: 'lines', userId: by.id, userName: by.name,
    before: { ...summary(mine), scoped: scopeValues != null }, after,
  });
  // The route reads the budget back (gaBudgetView) once this transaction has committed: a pool read made here would wait for the
  // client this transaction holds.
  return { budget: gaBudgetOut(budget, year), saved: { rows: rows.length, lines: flat.length, total_paise: total } };
}

// Move a budget: submit (its keeper: a draft with rows), approve (an Approver), send back to draft with a reason (an Approver), or
// archive (an approved one by an Approver, any other by its keeper). The moves are planning.js' GA_BUDGET_MOVES, the one table.
// Approving a new version archives the version it replaces. `roles` are the login's on the book (the route resolved them).
export async function gaMoveBudget(qc, oc, budgetId, action, actor, { reason = null, roles = [] } = {}) {
  const by = gaWho(actor);
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  const { budget, year } = await gaLockedBudget(oc, budgetId);
  const move = gaBudgetMove(budget.status, action);
  if (!move.to) throw gaBad('A budget is submitted, approved, sent back or archived.', 'action');
  if (!move.ok) throw gaError(409, 'GA_BAD_TRANSITION', `This budget is ${GA_STATUS_WORDS[budget.status] ?? budget.status}, so it can't be ${GA_MOVE_WORDS[action]}.`);
  const approving = action === 'approve' || action === 'reject' || (action === 'archive' && budget.status === 'approved');
  if (approving && !gaCan(roles, 'approve')) {
    throw gaError(403, 'GA_FORBIDDEN', 'Approving a budget, sending one back, or archiving an approved one is for an Approver.');
  }
  if (move.reason && !why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why it is sent back: the reason goes to whoever keeps the budget.');
  if (action === 'submit') {
    const { n } = await oc('SELECT COUNT(*)::int AS n FROM ga_budget_lines WHERE budget_id = $1', [budget.id]);
    if (!n) throw gaError(409, 'GA_BAD_INPUT', 'This budget has no figures yet. Add its rows, then submit it.');
  }
  const after = await oc(
    `UPDATE ga_budgets SET status = $2,
            approved_by_id = CASE WHEN $2 = 'approved' THEN $3::int WHEN $2 = 'draft' THEN NULL ELSE approved_by_id END,
            approved_by = CASE WHEN $2 = 'approved' THEN $4::text WHEN $2 = 'draft' THEN NULL ELSE approved_by END,
            approved_at = CASE WHEN $2 = 'approved' THEN now() WHEN $2 = 'draft' THEN NULL ELSE approved_at END
      WHERE id = $1 RETURNING ${GA_BUDGET_COLS}`, [budget.id, move.to, by.id, by.name]);
  await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: budget.id, action, userId: by.id, userName: by.name, reason: why,
    before: { status: budget.status }, after: { status: after.status } });
  if (action === 'approve') {
    const older = await qc(
      `UPDATE ga_budgets SET status = 'archived' WHERE book_id = $1 AND year_id = $2 AND lower(name) = lower($3) AND id <> $4 AND status = 'approved'
        AND version < $5 RETURNING id, version`, [budget.book_id, budget.year_id, budget.name, budget.id, budget.version]);
    for (const o of older) {
      await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: o.id, action: 'archive', userId: by.id, userName: by.name,
        reason: `Replaced by version ${budget.version}`, before: { status: 'approved' }, after: { status: 'archived' } });
    }
  }
  return { budget: gaBudgetOut(after, year) };
}

// Revise an approved budget: a new draft, the next version of the same name and year, with the same rows and notes. The approved one
// stays in force until the revision is approved, which archives it. A revision already on its way (a draft or submitted version
// above this one) is refused: work on that one.
export async function gaReviseBudget(qc, oc, budgetId, actor) {
  const by = gaWho(actor);
  const { budget, year } = await gaLockedBudget(oc, budgetId);
  if (budget.status !== 'approved') throw gaError(409, 'GA_BAD_TRANSITION', 'Only an approved budget is revised: a draft is simply edited.');
  await gaLockName(oc, budget.book_id, 'budgets');
  const newer = await oc(
    `SELECT id, version, status FROM ga_budgets WHERE book_id = $1 AND year_id = $2 AND lower(name) = lower($3) AND version > $4
      ORDER BY version DESC LIMIT 1`, [budget.book_id, budget.year_id, budget.name, budget.version]);
  if (newer) throw gaError(409, 'GA_EXISTS', `Version ${newer.version} of this budget is already ${GA_STATUS_WORDS[newer.status] ?? newer.status}: work on that one.`);
  const made = await oc(
    `INSERT INTO ga_budgets (book_id, year_id, name, notes, version, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${GA_BUDGET_COLS}`,
    [budget.book_id, budget.year_id, budget.name, budget.notes, budget.version + 1, by.id, by.name]);
  await qc(
    `INSERT INTO ga_budget_lines (book_id, budget_id, ledger_id, group_id, dims, month_no, amount, created_by_id, created_by)
     SELECT book_id, $2, ledger_id, group_id, dims, month_no, amount, $3, $4 FROM ga_budget_lines WHERE budget_id = $1 ORDER BY id`,
    [budget.id, made.id, by.id, by.name]);
  await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: made.id, action: 'create', userId: by.id, userName: by.name,
    after: { ...made, revises: budget.id } });
  await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: budget.id, action: 'revise', userId: by.id, userName: by.name,
    after: { revision_id: made.id, version: made.version } });
  return { budget: gaBudgetOut(made, year) };
}

// The posted actuals of a year (the months of ga_periods, 1 = April), by ledger, month and set of dimensions, in each ledger's own
// direction: debits less credits for an expense or asset ledger, credits less debits for income or a liability. Openings are not
// actuals. `scopeValues`: only lines tagged with one of them. `ledgerIds`: only those ledgers (null: all). One read.
async function gaActuals(qx, bookId, yearId, { ledgerIds = null, scopeValues = null } = {}) {
  const args = [bookId, yearId];
  const where = [];
  if (ledgerIds != null) { args.push(ledgerIds); where.push(`l.ledger_id = ANY($${args.length}::int[])`); }
  if (scopeValues != null) { args.push(scopeValues.map(String)); where.push(gaScopeSql('l', `$${args.length}`)); }
  const rows = await qx(
    `SELECT l.ledger_id, p.month_no, l.dims, g.nature, SUM(l.debit) AS debit, SUM(l.credit) AS credit
       FROM ga_voucher_lines l
       JOIN ga_vouchers v ON v.id = l.voucher_id AND v.book_id = l.book_id
       JOIN ga_periods p ON p.id = v.period_id
       JOIN ga_ledgers fl ON fl.id = l.ledger_id
       JOIN ga_groups g ON g.id = fl.group_id
      WHERE l.book_id = $1 AND v.status = 'posted' AND v.voucher_type <> 'opening' AND p.year_id = $2
        ${where.length ? `AND ${where.join(' AND ')}` : ''}
      GROUP BY l.ledger_id, p.month_no, l.dims, g.nature`, args);
  return rows.map(r => {
    const net = gaToPaise(r.debit) - gaToPaise(r.credit);
    return { ledger_id: r.ledger_id, month_no: r.month_no, dims: r.dims ?? {}, nature: r.nature,
      paise: r.nature === 'expense' || r.nature === 'asset' ? net : -net };
  });
}

// Copy a year's actuals into a draft budget as its starting point: { from_year_id (the year before the budget's by default),
// dimension_id (rows by that dimension's values too; none: by ledger alone), natures (expense and income by default), uplift_pct (a
// whole percentage added, or taken off below zero), replace (the budget's rows are replaced; otherwise only rows it lacks are added) }.
// A month that ran below zero (more credits than debits on an expense) is budgeted at nothing.
export async function gaCopyActuals(qc, oc, budgetId, input, actor) {
  const by = gaWho(actor);
  const raw = input ?? {};
  const { budget, year } = await gaLockedBudget(oc, budgetId);
  if (budget.status !== 'draft') throw gaNotDraft(budget);
  let fromYear;
  if (raw.from_year_id != null && raw.from_year_id !== '') {
    const yearId = gaIdOf(raw.from_year_id);
    fromYear = yearId == null ? null : await oc('SELECT id, label, start_date FROM ga_years WHERE id = $1 AND book_id = $2', [yearId, budget.book_id]);
    if (!fromYear) throw gaError(409, 'GA_WRONG_BOOK', "That financial year isn't one of this book's.", { field: 'from_year_id' });
  } else {
    fromYear = await oc('SELECT id, label, start_date FROM ga_years WHERE book_id = $1 AND start_date < $2 ORDER BY start_date DESC LIMIT 1',
      [budget.book_id, year.start_date]);
    if (!fromYear) throw gaError(409, 'GA_BAD_INPUT', `This book has no year before ${year.label} to copy from.`, { field: 'from_year_id' });
  }
  const dimensionId = raw.dimension_id == null || raw.dimension_id === '' ? null : gaIdOf(raw.dimension_id);
  if (raw.dimension_id != null && raw.dimension_id !== '' && dimensionId == null) throw gaBad("That isn't a dimension.", 'dimension_id');
  if (dimensionId != null && !(await oc('SELECT id FROM ga_dimensions WHERE id = $1 AND book_id = $2', [dimensionId, budget.book_id]))) {
    throw gaError(409, 'GA_WRONG_BOOK', "That dimension isn't one of this book's.", { field: 'dimension_id' });
  }
  const natures = raw.natures == null ? ['expense', 'income'] : raw.natures;
  if (!Array.isArray(natures) || !natures.length || natures.some(n => !GA_NATURE_KEYS.includes(n))) {
    throw gaBad(`Copy the actuals of ledgers of these natures: ${GA_NATURE_KEYS.join(', ')}.`, 'natures');
  }
  const uplift = raw.uplift_pct == null || raw.uplift_pct === '' ? 0 : raw.uplift_pct;
  if (!Number.isInteger(uplift) || uplift < GA_UPLIFT_MIN || uplift > GA_UPLIFT_MAX) {
    throw gaBad(`The uplift is a whole percentage from ${GA_UPLIFT_MIN} to +${GA_UPLIFT_MAX}.`, 'uplift_pct');
  }
  if (raw.replace != null && typeof raw.replace !== 'boolean') throw gaBad('replace is true or false.', 'replace');

  const actuals = (await gaActuals(qc, budget.book_id, fromYear.id)).filter(a => natures.includes(a.nature));
  const copied = new Map();
  for (const a of actuals) {
    const valueId = dimensionId == null ? null : gaDimsForApi(a.dims)[String(dimensionId)] ?? null;
    const dims = valueId == null ? {} : { [String(dimensionId)]: valueId };
    const row = { ledger_id: a.ledger_id, group_id: null, dims, months: Array(12).fill(0) };
    const key = gaBudgetRowKey(row);
    if (!copied.has(key)) copied.set(key, row);
    copied.get(key).months[a.month_no - 1] += a.paise;
  }
  const fresh = [...copied.values()]
    .map(r => ({ ...r, months: r.months.map(p => Math.min(Math.max(gaUplift(p, uplift), 0), GA_MAX_PAISE - 1)) }))
    .filter(r => r.months.some(p => p > 0));
  const existing = gaBudgetRowsOf((await qc('SELECT ledger_id, group_id, dims, month_no, amount FROM ga_budget_lines WHERE budget_id = $1', [budget.id]))
    .map(l => ({ ...l, amount_paise: gaToPaise(l.amount) })));
  const have = new Set(existing.map(gaBudgetRowKey));
  const rows = raw.replace === true ? fresh : [...existing, ...fresh.filter(r => !have.has(gaBudgetRowKey(r)))];
  const added = raw.replace === true ? fresh.length : rows.length - existing.length;
  const saved = await gaSetBudgetLines(qc, oc, budget.id, { rows }, actor);
  await gaAudit(qc, { bookId: budget.book_id, entity: 'budget', entityId: budget.id, action: 'copy_actuals', userId: by.id, userName: by.name,
    after: { from_year: fromYear.label, dimension_id: dimensionId, natures, uplift_pct: uplift, replace: raw.replace === true, rows_added: added } });
  return { ...saved, copied: { from_year: fromYear.label, rows_added: added, uplift_pct: uplift } };
}

// Budget against actual for one budget (any status: a draft is a plan worth comparing too): its rows with twelve months of budget and
// twelve of actual each (planning.js gaBvaFigures turns them into a month, quarter, year to date or year, with variance and its
// percentage). A group row's actual is every ledger beneath the group; a row's dimensions narrow its actual to the lines tagged with
// them. With `valueId` (one dimension value) only the rows tagged with it, and their actuals only from lines tagged with it. With
// `unbudgeted` the income and expense ledgers that have actuals and no row of their own come too, budget nil. A department head sees
// the rows of their values only, and actuals only from lines tagged with one of them.
export async function gaBudgetVsActual(bookId, { budgetId, valueId = null, unbudgeted = true, scopeValues = null } = {}) {
  const book = gaBookIdOf(bookId);
  const id = gaIdOf(budgetId);
  if (id == null) throw gaBad('Say which budget to compare: ?budget=<id>.', 'budget');
  const budget = await one(`SELECT ${GA_BUDGET_COLS} FROM ga_budgets WHERE id = $1 AND book_id = $2`, [id, book]);
  if (!budget) throw gaMissing();
  const year = await one('SELECT id, label, start_date, end_date FROM ga_years WHERE id = $1', [budget.year_id]);
  let value = null;
  if (valueId != null && valueId !== '') {
    const vid = gaIdOf(valueId);
    value = vid == null ? null : await one(
      `SELECT v.id, v.name, v.dimension_id, d.name AS dimension_name FROM ga_dimension_values v JOIN ga_dimensions d ON d.id = v.dimension_id
        WHERE v.id = $1 AND v.book_id = $2`, [vid, book]);
    if (!value) throw gaError(409, 'GA_WRONG_BOOK', "That dimension value isn't one of this book's.", { field: 'value' });
    if (scopeValues != null && !scopeValues.includes(value.id)) throw gaError(403, 'GA_FORBIDDEN', 'That department is not one of yours.');
  }
  const lines = await q('SELECT ledger_id, group_id, dims, month_no, amount FROM ga_budget_lines WHERE budget_id = $1 ORDER BY id', [id]);
  const chart = await gaChartOf(q, book);
  const wanted = value == null ? null : { [String(value.dimension_id)]: value.id };
  const budgetRows = gaBudgetRowsOf(lines.map(l => ({ ...l, amount_paise: gaToPaise(l.amount) })))
    .filter(r => gaInScope(r.dims, scopeValues) && (wanted == null || gaDimsContain(r.dims, wanted)));
  const actuals = await gaActuals(q, book, budget.year_id, { scopeValues: scopeValues ?? (value ? [value.id] : null) });
  const matching = (ledgerIds, dims) => actuals.filter(a => ledgerIds.includes(a.ledger_id) && gaDimsContain(a.dims, dims)
    && (wanted == null || gaDimsContain(a.dims, wanted)));
  const rows = budgetRows.map(r => {
    const target = r.ledger_id != null ? chart.ledger(r.ledger_id) : chart.group(r.group_id);
    const ledgerIds = r.ledger_id != null ? [r.ledger_id] : chart.ledgerIdsUnder(r.group_id);
    const actual = Array(12).fill(0);
    for (const a of matching(ledgerIds, r.dims)) actual[a.month_no - 1] += a.paise;
    return { key: gaBudgetRowKey(r), kind: r.ledger_id != null ? 'ledger' : 'group', ledger_id: r.ledger_id, group_id: r.group_id,
      name: target?.name ?? '(gone)', nature: target?.nature ?? null, dims: r.dims, budget: r.months, actual };
  });
  if (unbudgeted) {
    const covered = new Set(budgetRows.flatMap(r => (r.ledger_id != null ? [r.ledger_id] : chart.ledgerIdsUnder(r.group_id))));
    const extra = new Map();
    for (const a of actuals) {
      if (covered.has(a.ledger_id) || (a.nature !== 'expense' && a.nature !== 'income')) continue;
      if (wanted != null && !gaDimsContain(a.dims, wanted)) continue;
      if (!extra.has(a.ledger_id)) {
        const l = chart.ledger(a.ledger_id);
        extra.set(a.ledger_id, { key: `u${a.ledger_id}`, kind: 'unbudgeted', ledger_id: a.ledger_id, group_id: null, name: l?.name ?? '(gone)',
          nature: a.nature, dims: wanted ?? {}, budget: Array(12).fill(0), actual: Array(12).fill(0) });
      }
      extra.get(a.ledger_id).actual[a.month_no - 1] += a.paise;
    }
    rows.push(...[...extra.values()].filter(r => r.actual.some(p => p !== 0)).sort((a, b) => a.name.localeCompare(b.name)));
  }
  return { budget: gaBudgetOut(budget, year), months: gaBudgetMonths(year?.label), value, rows, scoped: scopeValues != null };
}

// The posted lines behind one figure of budget against actual: a ledger's (or every ledger under a group), with the row's dimensions,
// in the months asked for (1 = April; all twelve by default), newest first, GA_DRILL_MAX at most. Within a department head's values.
export async function gaBudgetDrill(bookId, { budgetId, ledgerId = null, groupId = null, dims = null, months = null, valueId = null, scopeValues = null } = {}) {
  const book = gaBookIdOf(bookId);
  const id = gaIdOf(budgetId);
  if (id == null) throw gaBad('Say which budget: ?budget=<id>.', 'budget');
  const budget = await one('SELECT id, year_id FROM ga_budgets WHERE id = $1 AND book_id = $2', [id, book]);
  if (!budget) throw gaMissing();
  const chart = await gaChartOf(q, book);
  const lid = ledgerId == null || ledgerId === '' ? null : gaIdOf(ledgerId);
  const gid = groupId == null || groupId === '' ? null : gaIdOf(groupId);
  if ((lid == null) === (gid == null)) throw gaBad('Say which ledger (?ledger) or group (?group).', 'ledger');
  const ledgerIds = lid != null ? (chart.ledger(lid) ? [lid] : []) : (chart.group(gid) ? chart.ledgerIdsUnder(gid) : []);
  if (!ledgerIds.length) throw gaError(409, 'GA_WRONG_BOOK', "That ledger or group isn't one of this book's.");
  let want = {};
  if (dims != null && dims !== '') {
    let parsed;
    try { parsed = typeof dims === 'string' ? JSON.parse(dims) : dims; } catch { parsed = null; }
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) throw gaBad('dims is a JSON object of dimension id to value id.', 'dims');
    want = gaDimsForApi(parsed);
  }
  if (valueId != null && valueId !== '') {
    const vid = gaIdOf(valueId);
    const value = vid == null ? null : await one('SELECT id, dimension_id FROM ga_dimension_values WHERE id = $1 AND book_id = $2', [vid, book]);
    if (!value) throw gaError(409, 'GA_WRONG_BOOK', "That dimension value isn't one of this book's.", { field: 'value' });
    want = { ...want, [String(value.dimension_id)]: value.id };
  }
  let monthList = Array.from({ length: 12 }, (_, i) => i + 1);
  if (months != null && months !== '') {
    monthList = String(months).split(',').map(Number);
    if (!monthList.length || monthList.some(m => !Number.isInteger(m) || m < 1 || m > 12)) throw gaBad('months are numbers from 1 (April) to 12 (March), with commas.', 'months');
  }
  const args = [book, budget.year_id, ledgerIds, JSON.stringify(want), monthList];
  let scope = '';
  if (scopeValues != null) { args.push(scopeValues.map(String)); scope = `AND ${gaScopeSql('l', `$${args.length}`)}`; }
  const rows = await q(
    `SELECT v.id AS voucher_id, v.number, v.voucher_date, v.voucher_type, v.narration, l.line_no, l.narration AS line_narration, l.ledger_id,
            fl.name AS ledger_name, l.debit, l.credit, l.dims, p.month_no
       FROM ga_voucher_lines l
       JOIN ga_vouchers v ON v.id = l.voucher_id AND v.book_id = l.book_id
       JOIN ga_periods p ON p.id = v.period_id
       JOIN ga_ledgers fl ON fl.id = l.ledger_id
      WHERE l.book_id = $1 AND v.status = 'posted' AND v.voucher_type <> 'opening' AND p.year_id = $2 AND l.ledger_id = ANY($3::int[])
        AND l.dims @> $4::jsonb AND p.month_no = ANY($5::int[]) ${scope}
      ORDER BY v.voucher_date DESC, v.id DESC, l.line_no
      LIMIT ${GA_DRILL_MAX + 1}`, args);
  return {
    lines: rows.slice(0, GA_DRILL_MAX).map(({ debit, credit, ...r }) => ({ ...r, debit_paise: gaToPaise(debit), credit_paise: gaToPaise(credit) })),
    truncated: rows.length > GA_DRILL_MAX,
  };
}

// ── The demo (local preview only: invented names, marked (Demo)) ──────────────────────────────────────────────────

// An invented GSTIN of a valid shape and check character, for the demo landlord (docs/ga-samples: the GSTINs there belong to no one).
const gaDemoGstin = first14 => first14 + gaGstinCheckChar(first14);
// A save key (a UUID) of the demo's own for each demo draft, the same on every run, so a re-run is answered with the draft it made.
function gaDemoKey(bookId, what) {
  const h = createHash('sha256').update(`ga-planning-demo:${bookId}:${what}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// The Planning slice's demo, made through this slice's own functions, so every row is a real, audited workflow: the departments
// (Printing, Die Cutting, Pasting, Admin, Sales) and the project "Line 2 expansion (Demo)"; five expense ledgers and the landlord
// "Demo Estates (Demo)" with their masters and default departments; the budget "Expense budget <year> (Demo)" for the year the books
// begin in, by department, submitted by the accountant and approved by the MD; the monthly office rent as a recurring journal from the
// day the books begin; an auto-reversing electricity accrual (a draft, at the end of the last month before today when that month is in
// the books, else of the month the books begin in) and a memorandum voucher. With `runAsOf` the recurring rent is also run up to that
// day (a draft each month). With `post` as well (the local preview), those months are posted and each but the latest is paid from the
// demo bank on the 5th of the month after (gaPlanningDemoRent), so the budget has its actuals. Re-running finds each thing made and
// makes nothing twice.
//   actors: { acct, md } — { id, name, roles } each; the accountant makes, the MD approves (one actor does both when one is given)
export async function gaSeedPlanningDemo(qc, oc, { bookId, actors = {}, runAsOf = null, post = false } = {}) {
  const book = gaBookIdOf(bookId);
  const maker = actors.acct ?? actors.accountant ?? actors.md ?? Object.values(actors)[0];
  const approver = actors.md ?? actors.owner ?? maker;
  if (!maker || !approver) throw new Error('gaSeedPlanningDemo needs actors: { acct, md }, each { id, name, roles }');
  const made = { dimensions: 0, values: 0, ledgers: 0, budgets: 0, recurring: 0, vouchers: 0 };

  // Dimensions and values
  const dimension = async (code, name, kind, requiredOn, values) => {
    let d = await oc('SELECT id, code, name FROM ga_dimensions WHERE book_id = $1 AND code = $2', [book, code]);
    if (!d) { d = await gaCreateDimension(qc, oc, book, { code, name, kind, required_on: requiredOn }, maker); made.dimensions += 1; }
    const ids = {};
    for (const [vcode, vname] of values) {
      let v = await oc('SELECT id FROM ga_dimension_values WHERE dimension_id = $1 AND code = $2', [d.id, vcode]);
      if (!v) { v = await gaCreateDimensionValue(qc, oc, d.id, { code: vcode, name: vname }, maker); made.values += 1; }
      ids[vcode] = v.id;
    }
    return { id: d.id, values: ids };
  };
  const dept = await dimension('DEPT', 'Department', 'department', ['expense'],
    [['PRN', 'Printing'], ['DIE', 'Die Cutting'], ['PST', 'Pasting'], ['ADM', 'Admin'], ['SAL', 'Sales']]);
  const proj = await dimension('PROJ', 'Project', 'project', [], [['L2X', 'Line 2 expansion (Demo)']]);
  const D = code => ({ [String(dept.id)]: dept.values[code] });

  // Ledgers with their masters
  const groupId = async name => (await oc('SELECT id FROM ga_groups WHERE book_id = $1 AND lower(name) = lower($2)', [book, name]))?.id;
  const ledger = async (name, group, extra = {}) => {
    const have = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [book, name]);
    if (have) return have.id;
    const gid = await groupId(group);
    if (!gid) throw new Error(`gaSeedPlanningDemo: the book has no group called ${group}`);
    made.ledgers += 1;
    return (await gaCreateLedger(qc, oc, { book_id: book, group_id: gid, name, ...extra }, maker)).id;
  };
  const rent = await ledger('Rent (Demo)', 'Indirect Expenses', { default_dims: D('ADM'), cash_flow_class: 'operating', tags: ['Demo', 'Premises'] });
  const power = await ledger('Electricity (Demo)', 'Direct Expenses', { default_dims: D('PRN'), cash_flow_class: 'operating', tags: ['Demo', 'Utilities'] });
  const consumables = await ledger('Printing Consumables (Demo)', 'Direct Expenses', { default_dims: D('PRN'), cash_flow_class: 'operating', tags: ['Demo'] });
  const welfare = await ledger('Staff Welfare (Demo)', 'Indirect Expenses', { default_dims: D('ADM'), cash_flow_class: 'operating', tags: ['Demo'] });
  const promotion = await ledger('Sales Promotion (Demo)', 'Indirect Expenses', { default_dims: D('SAL'), cash_flow_class: 'operating', tags: ['Demo'] });
  const provision = await ledger('Provision for Expenses (Demo)', 'Provisions', { cash_flow_class: 'operating', tags: ['Demo'] });
  const landlord = await ledger('Demo Estates (Demo)', 'Sundry Creditors', {
    gstin: gaDemoGstin('03AAEFD7531K1Z'), gst_registration: 'regular', tds_rule_key: 'IN.TDS.393.RENT', credit_days: 7,
    tags: ['Demo', 'Landlord'], cash_flow_class: 'operating',
  });

  // The budget for the year the books begin in
  const books = await oc('SELECT books_begin FROM ga_books WHERE id = $1', [book]);
  const year = await oc('SELECT id, label FROM ga_years WHERE book_id = $1 AND start_date <= $2 AND end_date >= $2', [book, books.books_begin])
    ?? await oc('SELECT id, label FROM ga_years WHERE book_id = $1 ORDER BY start_date LIMIT 1', [book]);
  const budgetName = `Expense budget ${year.label} (Demo)`;
  if (!(await oc('SELECT id FROM ga_budgets WHERE book_id = $1 AND year_id = $2 AND lower(name) = lower($3)', [book, year.id, budgetName]))) {
    const { budget } = await gaCreateBudget(qc, oc, book, { year_id: year.id, name: budgetName, notes: 'Departmental expense budget, invented for the demo.' }, maker);
    const every = rupees => Array(12).fill(rupees * 100);
    const tail = rupees => [0, 0, 0, 0, 0, 0, 0, 0, 0, rupees * 100, rupees * 100, rupees * 100];
    await gaSetBudgetLines(qc, oc, budget.id, { rows: [
      { ledger_id: rent, dims: D('ADM'), months: every(50000) },
      { ledger_id: power, dims: D('PRN'), months: every(120000) },
      { ledger_id: power, dims: D('DIE'), months: every(45000) },
      { ledger_id: power, dims: D('PST'), months: every(30000) },
      { ledger_id: power, dims: { ...D('PRN'), [String(proj.id)]: proj.values.L2X }, months: tail(20000) },
      { ledger_id: consumables, dims: D('PRN'), months: gaSpreadEvenly(2500000 * 100) },
      { ledger_id: welfare, dims: D('ADM'), months: every(15000) },
      { ledger_id: promotion, dims: D('SAL'), months: gaSpreadEvenly(360000 * 100) },
    ] }, maker);
    await gaMoveBudget(qc, oc, budget.id, 'submit', maker, { roles: maker.roles ?? [] });
    await gaMoveBudget(qc, oc, budget.id, 'approve', approver, { roles: approver.roles ?? ['approver'] });
    made.budgets += 1;
  }

  // The monthly office rent
  const rentName = 'Office rent — Demo Estates (Demo)';
  let rentRow = await oc(`SELECT ${GA_RECURRING_COLS} FROM ga_recurring WHERE book_id = $1 AND lower(name) = lower($2)`, [book, rentName]);
  if (!rentRow) {
    rentRow = (await gaCreateRecurring(qc, oc, book, {
      name: rentName, voucher_type: 'journal', frequency: 'monthly', day_of_month: 1, start_on: books.books_begin, run_mode: 'draft',
      template: {
        narration: 'Office rent for {month} — Demo Estates (Demo)',
        lines: [
          { ledger_id: rent, debit_paise: 50000 * 100, dims: D('ADM') },
          { ledger_id: landlord, credit_paise: 50000 * 100 },
        ],
      },
    }, maker)).recurring;
    made.recurring += 1;
  }

  // An auto-reversing accrual and a memorandum voucher, both drafts of the accountant's
  const endOf = day => { const [y, m] = day.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const lastMonthEnd = new Date(Date.UTC(Number(plantDateStr().slice(0, 4)), Number(plantDateStr().slice(5, 7)) - 1, 0)).toISOString().slice(0, 10);
  const lastOpen = await oc(`SELECT 1 FROM ga_periods WHERE book_id = $1 AND status = 'open' AND start_date <= $2 AND end_date >= $2`, [book, lastMonthEnd]);
  const monthEnd = lastOpen && lastMonthEnd >= endOf(books.books_begin) ? lastMonthEnd : endOf(books.books_begin);
  if (!(await oc('SELECT id FROM ga_vouchers WHERE client_key = $1::uuid', [gaDemoKey(book, 'accrual')]))) {
    const accrual = await gaCreateTaxedDraft(qc, oc, {
      book_id: book, voucher_type: 'journal', voucher_date: monthEnd,
      narration: 'Electricity for the month not yet billed — provision (Demo). Reverses itself on the 1st.',
      lines: [
        { ledger_id: power, debit_paise: 110000 * 100, dims: D('PRN') },
        { ledger_id: provision, credit_paise: 110000 * 100 },
      ],
      client_key: gaDemoKey(book, 'accrual'),
    }, maker, { source: 'system' });
    const next = new Date(Date.UTC(Number(monthEnd.slice(0, 4)), Number(monthEnd.slice(5, 7)) - 1, Number(monthEnd.slice(8)) + 1)).toISOString().slice(0, 10);
    await gaSetVoucherPlanning(qc, oc, accrual.id, { auto_reverse_on: next }, maker);
    made.vouchers += 1;
  }
  if (!(await oc('SELECT id FROM ga_vouchers WHERE client_key = $1::uuid', [gaDemoKey(book, 'memo')]))) {
    const memo = await gaCreateTaxedDraft(qc, oc, {
      book_id: book, voucher_type: 'journal', voucher_date: books.books_begin,
      narration: 'Proposed rent for the Line 2 shed from April, as quoted by Demo Estates (Demo) — memorandum only.',
      lines: [
        { ledger_id: rent, debit_paise: 25000 * 100, dims: { ...D('ADM'), [String(proj.id)]: proj.values.L2X } },
        { ledger_id: landlord, credit_paise: 25000 * 100 },
      ],
      client_key: gaDemoKey(book, 'memo'),
    }, maker, { source: 'system' });
    await gaSetVoucherPlanning(qc, oc, memo.id, { entry_class: 'memo' }, maker);
    made.vouchers += 1;
  }

  let runs = null;
  if (runAsOf) runs = await gaRunRecurring(qc, oc, rentRow.id, maker, { asOf: runAsOf });
  const paid = runAsOf && post ? await gaPlanningDemoRent(qc, oc, { book, rentRow, landlord, maker, approver, asOf: runAsOf }) : null;
  return { made, dimensions: { department: dept, project: proj }, ledgers: { rent, power, consumables, welfare, promotion, provision, landlord }, runs,
    ...(paid ? { rent: paid } : {}) };
}

// The demo's rent months on the local preview: each month the recurring entry made up to `asOf` is posted (the accountant submits it,
// the MD approves it when it waits), and every month but the latest is paid from "Demo Bank — Current A/c ••1234" on the 5th of the
// month after, when that day is not after `asOf`, settling the month's bill (Auto, the oldest first). The latest month's rent is left
// due. Each payment is made once (a save key of its month); nothing is paid without that bank ledger in the book.
async function gaPlanningDemoRent(qc, oc, { book, rentRow, landlord, maker, approver, asOf }) {
  const out = { posted: [], paid: [] };
  const settle = async id => {
    let v = await oc('SELECT id, status FROM ga_vouchers WHERE id = $1', [id]);
    if (v.status === 'draft') v = await gaSubmitVoucher(qc, oc, id, maker);
    if (v.status === 'submitted' && approver.id !== maker.id) v = await gaApproveVoucher(qc, oc, id, approver);
    return v;
  };
  const months = `${rentRow.id}:%`;
  for (const d of await qc(`SELECT id FROM ga_vouchers WHERE book_id = $1 AND source_type = 'recurring' AND source_key LIKE $2
      AND status IN ('draft', 'submitted') AND voucher_date <= $3 ORDER BY voucher_date, id`, [book, months, asOf])) {
    if ((await settle(d.id)).status === 'posted') out.posted.push(d.id);
  }
  const bank = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [book, 'Demo Bank — Current A/c ••1234']);
  if (!bank) return out;
  const posted = await qc(`SELECT id, voucher_date, total FROM ga_vouchers WHERE book_id = $1 AND source_type = 'recurring' AND source_key LIKE $2
      AND status = 'posted' AND reversed_by_id IS NULL ORDER BY voucher_date, id`, [book, months]);
  for (const m of posted.slice(0, -1)) {
    const [y, mo] = m.voucher_date.split('-').map(Number);
    const on = new Date(Date.UTC(y, mo, 5)).toISOString().slice(0, 10);
    const key = gaDemoKey(book, `rent-paid:${m.voucher_date}`);
    if (on > asOf || await oc('SELECT 1 FROM ga_vouchers WHERE client_key = $1::uuid', [key])) continue;
    const paise = gaToPaise(m.total);
    const pay = await gaCreateTaxedDraft(qc, oc, {
      book_id: book, voucher_type: 'payment', voucher_date: on, party_ledger_id: landlord, client_key: key, allocation_plan: { mode: 'auto' },
      narration: `Office rent for ${m.voucher_date.slice(0, 7)} paid — Demo Estates (Demo)`, reference: `NEFT-DEMO-RENT-${m.voucher_date.slice(0, 7)}`,
      lines: [{ ledger_id: landlord, debit_paise: paise, credit_paise: 0 }, { ledger_id: bank.id, debit_paise: 0, credit_paise: paise }],
    }, maker);
    await settle(pay.id);
    out.paid.push(pay.id);
  }
  return out;
}
