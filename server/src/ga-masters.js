// General Accounting — the chart of accounts and the months: the writes behind the Setup screens (spec §6.2 to §6.4, §8).
// Groups and ledgers are added, edited and (groups only) deleted; a financial year is added with its twelve
// months; a month moves between open, closing and locked.
//
// Every function takes the `qc` / `oc` of the transaction its route opened, and uses nothing else: the pool is
// one client on Vercel, and a pool call made while the transaction holds it would wait for it forever.
// The route has already asked gaRequire who may do this, for the book it acts on, BEFORE opening the
// transaction (gaRequire reads through the pool too). Each function writes ONE gaAudit row in the same
// transaction, with before and after, so a change and its record commit or roll back together; a call that
// changes nothing writes nothing and says nothing.
//
// A refusal is a gaError. Where the app knows more than the code's plain sentence (which field, which month,
// what it would take) it says so in its own words; the database stays the last stop for what only it can see:
// a name or a code taken, a party already linked, a group still held by a foreign key (ga-errors.js).
//
// A ledger also carries its master (design 2026-11-20 §6.1, master design row B1, the Planning slice's): GSTIN, PAN, state, GST
// registration type, MSME category and Udyam number, TDS rule, credit days and limit, tags, default dimensions, report line,
// cash-flow class and tax role (gaCleanLedgerMaster, gaSettleLedgerMaster); a ledger write still answers with the ledger's own
// columns, and the audit row keeps the master beside them.
//
// What each writes to the audit log (entity / action): group create, edit, delete; ledger create, edit;
// period status (the reason, where there is one, in the row's `reason`); and, from gaCreateYear, year create.
//
// Locks, because a book's chart is shared by every accountant. Rows are taken in this order, so no two of these
// wait for one another:
//   • Reshaping a book's group tree (gaUpdateGroup) takes the book's row first, FOR NO KEY UPDATE. Two admins
//     moving groups at once then go one after the other, each reading the tree the last one left, and no two
//     moves can tie it in a loop (A under B and B under A). That mode does not wait for the key-share locks that
//     a posting or a new ledger takes on the book, so nothing else is held up by it. Adding and deleting a group
//     take no book lock: neither can make a loop.
//   • Then the row being changed: a group about to be deleted FOR UPDATE, which waits for anyone still adding a
//     ledger or a sub-group under it, and every other row FOR NO KEY UPDATE.
//   • Then anything that row is about to point at (a parent group, the group a ledger moves to) FOR KEY SHARE,
//     which is what the foreign key would take anyway. It is taken early so that a group deleted a moment before
//     is a clean refusal and not a foreign-key error.
//   • A month is taken FOR UPDATE. Posting reads its month FOR SHARE (spec §7.4), so a posting into a month and
//     a change of that month's status wait for one another, and a month moved twice at once moves once.

import { gaAudit } from './ga-audit.js';
import { gaCreateYear } from './ga-setup.js';
import { gaError } from './ga-errors.js';
import { gaGstinProblem, gaIsInStateCode, gaPanFromGstin, gaPanProblem, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { gaMonthsOfFy } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { gaPeriodMove, gaPeriodMoves } from '../../client/src/lib/general-accounting/periods.js';
import {
  GA_CASH_FLOW_KEYS, GA_CREDIT_DAYS_MAX, GA_GST_REGISTRATION_KEYS, GA_MSME_KEYS, GA_RULE_KEY_SHAPE, GA_TAX_ROLE_KEYS,
  gaDimsKey, gaGstRegistrationLabel, gaRegistrationHoldsGstin, gaTagsOf, gaUdyamProblem, gaUdyamText,
} from '../../client/src/lib/general-accounting/planning.js';
import { optionalText } from './helpers.js';

const GA_INT4_MAX = 2_147_483_647;
export const GA_NAME_MAX = 255;   // a group's or a ledger's name, and a Tally import's names
const GA_CODE_MAX = 50;
const GA_NOTES_MAX = 2000;
const GA_REASON_MAX = 500;
const GA_SORT_MAX = 1_000_000;
const GA_FIRST_YEAR = 2000;     // the year a financial year starts in, as its label spells it: 2000-01 to 2099-00
const GA_LAST_YEAR = 2099;

const GA_GROUP_COLS = 'id, book_id, parent_id, name, nature, affects_gross_profit, is_system, sort_order';
const GA_LEDGER_COLS = 'id, book_id, group_id, name, code, tally_name, party_type, party_id, manual_entry, is_system, active, notes';
const GA_PERIOD_COLS = 'id, book_id, year_id, month_no, label, start_date, end_date, status, status_changed_by, status_changed_at';
// The ledger master's fields (design 2026-11-20 §6.1, master design row B1), beside the columns above. A ledger write still ANSWERS
// with GA_LEDGER_COLS only (the routes and their tests hold that shape); the master is read with gaLedgerMasterOut, and the audit
// log keeps both.
export const GA_LEDGER_MASTER_COLS = 'gstin, pan, state_code, gst_registration, msme_category, udyam_no, tds_rule_key, credit_days, credit_limit, '
  + 'tags, default_dims, report_line, cash_flow_class, tax_role';
const GA_REPORT_LINE_MAX = 100;
const GA_DIMS_MAX = 20;

// A customer or a vendor of the ERP, or (design §6.1) an employee: party_id is then an HR person's id (hr.people), stored bare.
const GA_PARTY_TYPES = ['customer', 'vendor', 'employee'];
const GA_STATUSES = ['before_books', 'open', 'closing', 'locked'];

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────

// 400. `field` names what is wrong so a form can say where; it goes in `body`, as every structured field does.
const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// A row id: a whole number from 1 to what an INTEGER column holds, as a number or as the digits of one, or null.
// The ceiling matters: a larger number is a perfectly good JS integer that Postgres refuses as out of range,
// which would come back a 500 and not the 400 or 404 it is.
export function gaIdOf(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^[0-9]{1,10}$/.test(value) ? Number(value) : NaN);
  return Number.isInteger(n) && n >= 1 && n <= GA_INT4_MAX ? n : null;
}

// A name as it is kept: trimmed, every run of whitespace one space (spec: names are unique ignoring capitals,
// and "Beta  Bank" and "Beta Bank" are the same name to a person). Not text is '', which callers refuse as blank.
export const gaCleanName = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

// A required name. Shared with the other General Accounting modules (ruling R22). The control-character test below is
// also what turns away a NUL byte (\u0000), which Postgres refuses in TEXT: it would come back a 500.
export function gaRequiredName(value, what) {
  const name = gaCleanName(value);
  if (!name) throw gaBad(`${what} needs a name.`, 'name');
  if (name.length > GA_NAME_MAX) throw gaBad(`The name is too long: ${GA_NAME_MAX} characters at most.`, 'name');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw gaBad("The name has a character that can't be used.", 'name');
  return name;
}

// Optional text: null for nothing (absent, null, blank, or the words a client sends when it means nothing, which
// optionalText turns away), the trimmed text otherwise. A number or an object is not text. Shared with the other
// General Accounting modules (ruling R22: the voucher's narration, reference and bill reference go through it too). A NUL
// byte (\u0000) is refused as a 400, because Postgres refuses it in TEXT and the write would come back a 500.
// Every other character is text, a line break included: a narration may run to several lines.
export function gaOptionalText(value, field, max) {
  if (value == null) return null;
  if (typeof value !== 'string') throw gaBad(`${field} must be text.`, field);
  if (value.includes('\u0000')) throw gaBad("That text has a character that can't be used.", field);
  const text = optionalText(value);
  if (text && text.length > max) throw gaBad(`That is too long: ${max} characters at most.`, field);
  return text;
}

// A flag must be true or false and nothing else; 0, 'no' and null are no answer.
function gaFlag(value, field) {
  if (typeof value !== 'boolean') throw gaBad(`${field} must be true or false.`, field);
  return value;
}

// Who is acting, the way the audit log wants it. A write with nobody to blame is a bug in the caller.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A General Accounting write needs to know who is acting: pass { id, name }');
  return { id: Number.isInteger(actor.id) ? actor.id : null, name };
}

const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// A group of THIS book, held FOR KEY SHARE so it cannot be deleted from under the row about to point at it.
// Another book's group and a group that is gone are the same answer.
async function gaGroupInBook(oc, groupId, bookId, field) {
  const group = await oc(
    'SELECT id, nature, affects_gross_profit FROM ga_groups WHERE id = $1 AND book_id = $2 FOR KEY SHARE', [groupId, bookId]);
  if (!group) throw gaBad("That group isn't one of this book's groups.", field);
  return group;
}

// A party link is a type and an id together, or neither (the table's CHECK says so too).
function gaPartyOf(type, id) {
  const noType = type == null || type === '';
  const noId = id == null || id === '';
  if (noType && noId) return { party_type: null, party_id: null };
  if (noType || noId) throw gaBad('A link to a customer or vendor needs both: which kind, and which one.', noType ? 'party_type' : 'party_id');
  if (!GA_PARTY_TYPES.includes(type)) throw gaBad('A ledger links to a customer, a vendor or an employee.', 'party_type');
  const partyId = gaIdOf(id);
  if (partyId == null) throw gaBad("That isn't a customer or vendor id.", 'party_id');
  return { party_type: type, party_id: partyId };
}

// The ERP keeps customers and vendors, and HR keeps its people (hr.people); General Accounting stores their ids bare (no foreign
// key), so existence is checked here. A party that is switched off may still be linked: a former customer can have a balance, and
// a person who has left can still owe an advance.
async function gaPartyMustExist(oc, { party_type, party_id }) {
  const found = party_type === 'customer'
    ? await oc('SELECT id FROM customers WHERE id = $1', [party_id])
    : party_type === 'vendor'
      ? await oc('SELECT id FROM vendors WHERE id = $1', [party_id])
      : await oc('SELECT id FROM hr.people WHERE id = $1', [party_id]);
  if (!found) throw gaBad(`That ${party_type} could not be found.`, 'party_id');
}

// ── The ledger master (design 2026-11-20 §6.1, §8.1; master design row B1) ─────────────────────────────────────────
//
// GSTIN, PAN and state (checked with ga-tax-in.js: a PAN left blank is the one inside the GSTIN, a state left blank is the
// GSTIN's, and a PAN or state that disagrees with the GSTIN is refused), the GST registration type (one that holds no GSTIN
// refuses one), MSME category and Udyam number (by its shape), the TDS rule the party's bills take, credit days and limit (whole
// paise), tags, the default dimensions a line on the ledger starts with, the report line, the cash-flow class and the tax role.
// Every one of them is the accountant's (the `ledger` capability), like the name and the code.

// One master field as the server keeps it, checked; `absent` is undefined. PURE apart from what it is handed.
const gaBlankish = value => value === undefined ? undefined : (value === null || (typeof value === 'string' && value.trim() === '')) ? null : value;
function gaWordIn(value, allowed, field, sentence) {
  const v = gaBlankish(value);
  if (v === undefined || v === null) return v;
  if (typeof v !== 'string' || !allowed.includes(v)) throw gaBad(sentence, field);
  return v;
}

// The master fields an input names, checked one by one (400 GA_BAD_INPUT naming the field), without the database. A field the
// input leaves out is not in the answer; one sent as null or blank is null (tags [] and default_dims {}).
export function gaCleanLedgerMaster(input) {
  const raw = input ?? {};
  const out = {};
  if (raw.gstin !== undefined) {
    const v = gaBlankish(raw.gstin);
    if (v === null) out.gstin = null;
    else {
      if (typeof v !== 'string') throw gaBad('A GSTIN is fifteen characters of text.', 'gstin');
      const problem = gaGstinProblem(v);
      if (problem) throw gaBad(problem, 'gstin');
      out.gstin = gaTaxId(v);
    }
  }
  if (raw.pan !== undefined) {
    const v = gaBlankish(raw.pan);
    if (v === null) out.pan = null;
    else {
      if (typeof v !== 'string') throw gaBad('A PAN is ten characters of text.', 'pan');
      const problem = gaPanProblem(v);
      if (problem) throw gaBad(problem, 'pan');
      out.pan = gaTaxId(v);
    }
  }
  if (raw.state_code !== undefined) {
    const v = gaBlankish(raw.state_code);
    if (v === null) out.state_code = null;
    else {
      const code = typeof v === 'string' ? v.trim() : '';
      if (!gaIsInStateCode(code)) throw gaBad('The state is a GST state code: two digits, like 03 for Punjab.', 'state_code');
      out.state_code = code;
    }
  }
  if (raw.gst_registration !== undefined) {
    out.gst_registration = gaWordIn(raw.gst_registration, GA_GST_REGISTRATION_KEYS, 'gst_registration',
      `The GST registration is one of: ${GA_GST_REGISTRATION_KEYS.join(', ')}.`);
  }
  if (raw.msme_category !== undefined) {
    out.msme_category = gaWordIn(raw.msme_category, GA_MSME_KEYS, 'msme_category', 'The MSME category is micro, small or medium.');
  }
  if (raw.udyam_no !== undefined) {
    const v = gaBlankish(raw.udyam_no);
    if (v === null) out.udyam_no = null;
    else {
      if (typeof v !== 'string') throw gaBad('An Udyam registration number is text.', 'udyam_no');
      const problem = gaUdyamProblem(v);
      if (problem) throw gaBad(problem, 'udyam_no');
      out.udyam_no = gaUdyamText(v);
    }
  }
  if (raw.tds_rule_key !== undefined) {
    const v = gaBlankish(raw.tds_rule_key);
    if (v === null) out.tds_rule_key = null;
    else {
      const key = typeof v === 'string' ? v.trim().toUpperCase() : '';
      if (!GA_RULE_KEY_SHAPE.test(key)) throw gaBad('A TDS rule is named by its key, like IN.TDS.393.RENT.', 'tds_rule_key');
      out.tds_rule_key = key;
    }
  }
  if (raw.credit_days !== undefined) {
    const v = gaBlankish(raw.credit_days);
    if (v === null) out.credit_days = null;
    else {
      if (!Number.isInteger(v) || v < 0 || v > GA_CREDIT_DAYS_MAX) {
        throw gaBad(`Credit days are a whole number of days, 0 to ${GA_CREDIT_DAYS_MAX}.`, 'credit_days');
      }
      out.credit_days = v;
    }
  }
  if (raw.credit_limit_paise !== undefined) {
    const v = gaBlankish(raw.credit_limit_paise);
    if (v === null) out.credit_limit_paise = null;
    else {
      if (!Number.isSafeInteger(v) || v < 0 || v >= GA_MAX_PAISE) {
        throw gaError(400, 'GA_BAD_AMOUNT', 'A credit limit is a whole number of paise, from zero to under ₹1 lakh crore.', { field: 'credit_limit_paise' });
      }
      out.credit_limit_paise = v;
    }
  }
  if (raw.tags !== undefined) {
    const { tags, problem } = gaTagsOf(raw.tags);
    if (problem) throw gaBad(problem, 'tags');
    out.tags = tags;
  }
  if (raw.default_dims !== undefined) out.default_dims = gaCleanDefaultDims(raw.default_dims);
  if (raw.report_line !== undefined) out.report_line = gaOptionalText(raw.report_line, 'report_line', GA_REPORT_LINE_MAX);
  if (raw.cash_flow_class !== undefined) {
    out.cash_flow_class = gaWordIn(raw.cash_flow_class, GA_CASH_FLOW_KEYS, 'cash_flow_class', 'The cash-flow class is operating, investing or financing.');
  }
  if (raw.tax_role !== undefined) {
    out.tax_role = gaWordIn(raw.tax_role, GA_TAX_ROLE_KEYS, 'tax_role', `The tax role is one of: ${GA_TAX_ROLE_KEYS.join(', ')}.`);
  }
  return out;
}

// A ledger's default dimensions: { "<dimension id>": <value id> }, as a line's are (gaDimsOf in ga-vouchers.js); null or absent is {}.
function gaCleanDefaultDims(value) {
  if (value == null) return {};
  const bad = () => gaBad('Default dimensions are an object of dimension id to value id, like { "4": 17 }.', 'default_dims');
  if (typeof value !== 'object' || Array.isArray(value)) throw bad();
  const entries = Object.entries(value);
  if (entries.length > GA_DIMS_MAX) throw gaBad(`A ledger takes ${GA_DIMS_MAX} default dimensions at most.`, 'default_dims');
  const dims = {};
  for (const [key, raw] of entries) {
    const dimensionId = gaIdOf(key);
    const valueId = gaIdOf(raw);
    if (dimensionId == null || String(dimensionId) !== key || valueId == null) throw bad();
    dims[key] = valueId;
  }
  return dims;
}

// The default dimensions are this book's, each value its dimension's own, and both switched on (as gaCheckDims says of a line).
async function gaCheckDefaultDims(qc, bookId, dims) {
  const keys = Object.keys(dims ?? {});
  if (!keys.length) return;
  const dimensions = new Map((await qc('SELECT id, name, active FROM ga_dimensions WHERE book_id = $1 AND id = ANY($2::int[])',
    [bookId, keys.map(Number)])).map(d => [d.id, d]));
  const values = new Map((await qc('SELECT id, dimension_id, name, active FROM ga_dimension_values WHERE book_id = $1 AND id = ANY($2::int[])',
    [bookId, Object.values(dims)])).map(v => [v.id, v]));
  for (const [key, valueId] of Object.entries(dims)) {
    const dimension = dimensions.get(Number(key));
    const value = values.get(valueId);
    if (!dimension) throw gaError(409, 'GA_WRONG_BOOK', "A default dimension isn't one of this book's dimensions.", { field: 'default_dims' });
    if (!value) throw gaError(409, 'GA_WRONG_BOOK', `The default ${dimension.name} isn't one of this book's values.`, { field: 'default_dims' });
    if (value.dimension_id !== dimension.id) throw gaBad(`${value.name} is not a ${dimension.name}.`, 'default_dims');
    if (!dimension.active) throw gaBad(`${dimension.name} is switched off, so it can't be a default.`, 'default_dims');
    if (!value.active) throw gaBad(`${dimension.name} ${value.name} is switched off, so it can't be a default.`, 'default_dims');
  }
}

// The master as the API says it: the money in paise, tags a list, default_dims an object. `row` holds GA_LEDGER_MASTER_COLS.
export function gaLedgerMasterOut(row) {
  return {
    gstin: row.gstin ?? null, pan: row.pan ?? null, state_code: row.state_code ?? null, gst_registration: row.gst_registration ?? null,
    msme_category: row.msme_category ?? null, udyam_no: row.udyam_no ?? null, tds_rule_key: row.tds_rule_key ?? null,
    credit_days: row.credit_days ?? null, credit_limit_paise: row.credit_limit == null ? null : gaToPaise(row.credit_limit),
    tags: Array.isArray(row.tags) ? row.tags : [], default_dims: row.default_dims ?? {}, report_line: row.report_line ?? null,
    cash_flow_class: row.cash_flow_class ?? null, tax_role: row.tax_role ?? null,
  };
}

// The master a ledger ends with: what it had (`before`, gaLedgerMasterOut's shape, or none for a new ledger) with the cleaned fields
// laid over it, and then the GSTIN's word on the rest. A PAN or state left blank is the GSTIN's; one the GSTIN does not agree with is
// refused, unless it was the old GSTIN's own and only the GSTIN changed, when it follows the new one; a GSTIN without a registration
// type is a regular registration; a registration type that holds no GSTIN refuses one. PURE.
export function gaSettleLedgerMaster(before, cleaned) {
  const was = before ?? gaLedgerMasterOut({});
  const next = { ...was, ...cleaned };
  const gstinChanged = cleaned.gstin !== undefined && cleaned.gstin !== was.gstin;
  if (next.gstin) {
    const pan = gaPanFromGstin(next.gstin);
    const state = gaStateOfGstin(next.gstin);
    const followed = field => gstinChanged && cleaned[field] === undefined && was.gstin
      && was[field] === (field === 'pan' ? gaPanFromGstin(was.gstin) : gaStateOfGstin(was.gstin));
    if (next.pan == null || followed('pan')) next.pan = pan;
    if (next.state_code == null || followed('state_code')) next.state_code = state;
    if (next.pan !== pan) {
      throw gaBad(`The PAN ${next.pan} isn't the one inside the GSTIN ${next.gstin}, which carries ${pan}. Leave the PAN blank to take the GSTIN's.`, 'pan');
    }
    if (next.state_code !== state) {
      throw gaBad(`The GSTIN ${next.gstin} is registered in state ${state}, not ${next.state_code}. Leave the state blank to take the GSTIN's.`, 'state_code');
    }
    if (next.gst_registration == null) next.gst_registration = 'regular';
    if (!gaRegistrationHoldsGstin(next.gst_registration)) {
      throw gaBad(`A party registered as "${gaGstRegistrationLabel(next.gst_registration)}" has no GSTIN. Clear the GSTIN, or choose the registration it belongs to.`, 'gst_registration');
    }
  }
  return next;
}

// The columns a master writes, from gaSettleLedgerMaster's answer: [column, SQL value] pairs. tags is a text[], default_dims JSON
// text cast to jsonb, the limit NUMERIC text (gaFromPaise).
const gaMasterColumn = {
  gstin: v => v, pan: v => v, state_code: v => v, gst_registration: v => v, msme_category: v => v, udyam_no: v => v, tds_rule_key: v => v,
  credit_days: v => v, credit_limit_paise: v => (v == null ? null : gaFromPaise(v)), tags: v => v, default_dims: v => JSON.stringify(v ?? {}),
  report_line: v => v, cash_flow_class: v => v, tax_role: v => v,
};
const gaMasterSqlName = key => (key === 'credit_limit_paise' ? 'credit_limit' : key);
const gaMasterCast = key => (key === 'tags' ? '::text[]' : key === 'default_dims' ? '::jsonb' : key === 'credit_limit_paise' ? '::numeric' : '');
// Whether two values of a master field are the same: tags in order, dimensions as a set.
const gaMasterSame = (key, a, b) => (key === 'tags' ? JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
  : key === 'default_dims' ? gaDimsKey(a) === gaDimsKey(b) : (a ?? null) === (b ?? null));

// UPDATE ... SET for the columns that changed, and nothing else. The column names are this file's own keys.
const gaSets = (changes, from = 2) => Object.keys(changes).map((col, i) => `${col} = $${i + from}`);

// ── Groups ───────────────────────────────────────────────────────────────────────────────────

// A new sub-group, under a group of the same book. It takes the parent's nature and gross-profit flag (a
// sub-group's nature never drifts from its parent's), is never a system group, and goes last in the book's order.
export async function gaCreateGroup(qc, oc, { book_id, parent_id, name } = {}, actor) {
  const by = gaWho(actor);
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book this group is for.', 'book_id');
  const parentId = gaIdOf(parent_id);
  if (parentId == null) throw gaBad('A group needs a parent group to sit under.', 'parent_id');
  const clean = gaRequiredName(name, 'A group');

  const parent = await gaGroupInBook(oc, parentId, bookId, 'parent_id');
  const group = await oc(
    `INSERT INTO ga_groups (book_id, parent_id, name, nature, affects_gross_profit, is_system, sort_order)
     VALUES ($1, $2, $3, $4, $5, false, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM ga_groups WHERE book_id = $1))
     RETURNING ${GA_GROUP_COLS}`,
    [bookId, parentId, clean, parent.nature, parent.affects_gross_profit]);
  await gaAudit(qc, { bookId, entity: 'group', entityId: group.id, action: 'create', userId: by.id, userName: by.name, after: group });
  return group;
}

// Rename a group, move it under another, or change where it sits in the order. A save that changes nothing is
// not an edit. Ruling R19: a system group is neither renamed nor moved, because bank and cash, debtors and
// creditors and the Profit & Loss A/c are found by the template's names, and renaming one would quietly stop
// the shape checks finding them. Its place in the order is the one thing about it that can change.
export async function gaUpdateGroup(qc, oc, id, fields, actor) {
  const by = gaWho(actor);
  const groupId = gaIdOf(id);
  if (groupId == null) throw gaMissing();
  const edit = fields ?? {};

  const found = await oc('SELECT book_id FROM ga_groups WHERE id = $1', [groupId]);
  if (!found) throw gaMissing();
  await oc('SELECT id FROM ga_books WHERE id = $1 FOR NO KEY UPDATE', [found.book_id]);   // the lock order above
  const before = await oc(`SELECT ${GA_GROUP_COLS} FROM ga_groups WHERE id = $1 FOR NO KEY UPDATE`, [groupId]);
  if (!before) throw gaMissing();                                                        // deleted while this waited

  const changes = {};
  if (edit.name !== undefined) {
    const name = gaRequiredName(edit.name, 'A group');
    if (name !== before.name) changes.name = name;
  }
  if (edit.parent_id !== undefined && edit.parent_id !== before.parent_id) {
    const parentId = gaIdOf(edit.parent_id);
    if (parentId == null) throw gaBad('A group needs a parent group to sit under.', 'parent_id');
    if (parentId !== before.parent_id) changes.parent_id = parentId;
  }
  if (edit.sort_order !== undefined) {
    const order = edit.sort_order;
    if (!Number.isInteger(order) || order < 0 || order > GA_SORT_MAX) throw gaBad('The order is a whole number.', 'sort_order');
    if (order !== before.sort_order) changes.sort_order = order;
  }

  if (before.is_system && ('name' in changes || 'parent_id' in changes)) {
    throw gaBad("A built-in group can't be renamed or moved: the books find bank and cash, debtors and creditors by its name.");
  }
  if ('parent_id' in changes) {
    const parent = await gaGroupInBook(oc, changes.parent_id, before.book_id, 'parent_id');
    // The new parent must not be the group or anything under it, or the tree would loop. UNION, not UNION ALL:
    // the walk ends even on a loop that is already there.
    const { cyclic } = await oc(
      `WITH RECURSIVE under_group AS (
         SELECT id FROM ga_groups WHERE id = $1
         UNION
         SELECT g.id FROM ga_groups g JOIN under_group u ON g.parent_id = u.id WHERE g.book_id = $3
       )
       SELECT EXISTS (SELECT 1 FROM under_group WHERE id = $2) AS cyclic`,
      [groupId, parent.id, before.book_id]);
    if (cyclic) throw gaBad("A group can't be moved under itself or under one of its own sub-groups.", 'parent_id');
    if (parent.nature !== before.nature) {
      throw gaBad(`A ${before.nature} group can only sit under another ${before.nature} group.`, 'parent_id');
    }
    // Direct and indirect sit on either side of gross profit: a sub-group moved across would change what the
    // books report, so it stays on its side, as its flag was set from its parent's.
    if (parent.affects_gross_profit !== before.affects_gross_profit) {
      throw gaBad("That parent is on the other side of gross profit. Make a new group there and move the ledgers instead.", 'parent_id');
    }
  }

  if (Object.keys(changes).length === 0) return before;
  const after = await oc(
    `UPDATE ga_groups SET ${gaSets(changes).join(', ')} WHERE id = $1 RETURNING ${GA_GROUP_COLS}`,
    [groupId, ...Object.values(changes)]);
  await gaAudit(qc, { bookId: after.book_id, entity: 'group', entityId: groupId, action: 'edit', userId: by.id, userName: by.name, before, after });
  return after;
}

// Delete a group nothing else needs: not a system group, with no ledger in it (a switched-off one counts: it
// keeps its history), no sub-group, and nothing else that points at it. Locked FOR UPDATE first, which waits for
// anyone still adding a ledger or a sub-group, so the counts below are the truth for as long as this holds.
export async function gaDeleteGroup(qc, oc, id, actor) {
  const by = gaWho(actor);
  const groupId = gaIdOf(id);
  if (groupId == null) throw gaMissing();
  const group = await oc(`SELECT ${GA_GROUP_COLS} FROM ga_groups WHERE id = $1 FOR UPDATE`, [groupId]);
  if (!group) throw gaMissing();
  if (group.is_system) throw gaBad("A built-in group can't be deleted.");

  const used = await oc(
    `SELECT (SELECT COUNT(*) FROM ga_ledgers WHERE group_id = $1)::int AS ledgers,
            (SELECT COUNT(*) FROM ga_groups WHERE parent_id = $1)::int AS groups`, [groupId]);
  if (used.ledgers || used.groups) {
    const parts = [];
    if (used.ledgers) parts.push(`${used.ledgers} ${used.ledgers === 1 ? 'ledger' : 'ledgers'}`);
    if (used.groups) parts.push(`${used.groups} ${used.groups === 1 ? 'sub-group' : 'sub-groups'}`);
    throw gaError(409, 'GA_IN_USE', `This group still has ${parts.join(' and ')} in it, so it can't be deleted. Move or delete ${used.ledgers + used.groups === 1 ? 'it' : 'them'} first.`);
  }
  await qc('DELETE FROM ga_groups WHERE id = $1', [groupId]);   // a foreign key still holding it (a staged import) refuses here: GA_IN_USE
  await gaAudit(qc, { bookId: group.book_id, entity: 'group', entityId: groupId, action: 'delete', userId: by.id, userName: by.name, before: group });
}

// ── Ledgers ──────────────────────────────────────────────────────────────────────────────────

// A new ledger, under a group of the same book. It starts active and open to hand-typed vouchers: switching
// either off, and making it a system ledger, is not something a new ledger is born with (gaUpdateLedger).
// A party ledger keeps the name it has in Tally and is linked to the ERP's customer or vendor beside it.
// It takes the ledger master's fields too (gaCleanLedgerMaster: GSTIN, PAN, state, registration type, MSME, TDS rule, credit, tags,
// default dimensions, report line, cash-flow class, tax role), and a party link may be an employee's (an HR person). The answer is
// the ledger in GA_LEDGER_COLS, as it always was; the audit row keeps the master beside it.
export async function gaCreateLedger(qc, oc, { book_id, group_id, name, code, tally_name, party_type, party_id, notes, ...rest } = {}, actor) {
  const by = gaWho(actor);
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book this ledger is for.', 'book_id');
  const groupId = gaIdOf(group_id);
  if (groupId == null) throw gaBad('A ledger needs a group to sit under.', 'group_id');
  const clean = gaRequiredName(name, 'A ledger');
  const text = {
    code: gaOptionalText(code, 'code', GA_CODE_MAX),
    tally_name: gaOptionalText(tally_name, 'tally_name', GA_NAME_MAX),
    notes: gaOptionalText(notes, 'notes', GA_NOTES_MAX),
  };
  const party = gaPartyOf(party_type, party_id);
  const master = gaSettleLedgerMaster(null, gaCleanLedgerMaster(rest));

  await gaGroupInBook(oc, groupId, bookId, 'group_id');
  if (party.party_type) await gaPartyMustExist(oc, party);
  await gaCheckDefaultDims(qc, bookId, master.default_dims);
  const keys = Object.keys(gaMasterColumn);
  const row = await oc(
    `INSERT INTO ga_ledgers (book_id, group_id, name, code, tally_name, party_type, party_id, notes, created_by, ${keys.map(gaMasterSqlName).join(', ')})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${keys.map((key, i) => `$${i + 10}${gaMasterCast(key)}`).join(', ')})
     RETURNING ${GA_LEDGER_COLS}, ${GA_LEDGER_MASTER_COLS}`,
    [bookId, groupId, clean, text.code, text.tally_name, party.party_type, party.party_id, text.notes, by.name,
      ...keys.map(key => gaMasterColumn[key](master[key]))]);
  const ledger = gaLedgerCore(row);
  await gaAudit(qc, {
    bookId, entity: 'ledger', entityId: ledger.id, action: 'create', userId: by.id, userName: by.name,
    after: { ...ledger, ...gaLedgerMasterOut(row) },
  });
  return ledger;
}

// The ledger as a ledger write answers it: GA_LEDGER_COLS and nothing else.
const GA_LEDGER_KEYS = GA_LEDGER_COLS.split(', ');
const gaLedgerCore = row => Object.fromEntries(GA_LEDGER_KEYS.map(key => [key, row[key]]));

// What only an admin may change on a ledger (spec §8.1): where it sits, whether hand-typed vouchers may use it,
// whether it is switched on, and which customer or vendor it stands for.
const GA_ADMIN_FIELDS = ['group_id', 'manual_entry', 'active', 'party_type', 'party_id'];

// Edit a ledger. The accountant changes its name, code, Tally name and notes; the fields above are the
// admin's (`isAdmin`, from the admin capability, which the route has resolved). Only a CHANGE to one of them
// needs the admin: a form sent back as it was read, with the admin-only fields as they were, is not an
// admin act, and a save that changes nothing at all writes nothing. A system ledger (Cash, Profit & Loss A/c)
// cannot be moved or switched off.
export async function gaUpdateLedger(qc, oc, id, fields, actor, { isAdmin = false } = {}) {
  const by = gaWho(actor);
  const ledgerId = gaIdOf(id);
  if (ledgerId == null) throw gaMissing();
  const edit = fields ?? {};

  const found = await oc(`SELECT ${GA_LEDGER_COLS}, ${GA_LEDGER_MASTER_COLS} FROM ga_ledgers WHERE id = $1 FOR NO KEY UPDATE`, [ledgerId]);
  if (!found) throw gaMissing();
  const before = gaLedgerCore(found);
  const masterBefore = gaLedgerMasterOut(found);

  if (!isAdmin) {
    for (const key of GA_ADMIN_FIELDS) {
      if (edit[key] !== undefined && edit[key] !== before[key]) throw gaError(403, 'GA_FORBIDDEN');
    }
  }
  // The master (design §6.1): the fields the edit names, laid over what the ledger has, and settled against its GSTIN. Only the
  // fields that end up different are written, so a form sent back as it was read writes nothing here either; an edit that names no
  // master field leaves the master exactly as it is (a rename never re-reads a GSTIN).
  const cleanedMaster = gaCleanLedgerMaster(edit);
  const masterNext = Object.keys(cleanedMaster).length ? gaSettleLedgerMaster(masterBefore, cleanedMaster) : masterBefore;
  const masterChanges = Object.keys(gaMasterColumn).filter(key => !gaMasterSame(key, masterNext[key], masterBefore[key]));

  const next = {};
  if (edit.name !== undefined) next.name = gaRequiredName(edit.name, 'A ledger');
  if (edit.code !== undefined) next.code = gaOptionalText(edit.code, 'code', GA_CODE_MAX);
  if (edit.tally_name !== undefined) next.tally_name = gaOptionalText(edit.tally_name, 'tally_name', GA_NAME_MAX);
  if (edit.notes !== undefined) next.notes = gaOptionalText(edit.notes, 'notes', GA_NOTES_MAX);
  if (isAdmin) {
    if (edit.group_id !== undefined) {
      const groupId = gaIdOf(edit.group_id);
      if (groupId == null) throw gaBad('A ledger needs a group to sit under.', 'group_id');
      next.group_id = groupId;
    }
    if (edit.manual_entry !== undefined) next.manual_entry = gaFlag(edit.manual_entry, 'manual_entry');
    if (edit.active !== undefined) next.active = gaFlag(edit.active, 'active');
    if (edit.party_type !== undefined || edit.party_id !== undefined) {
      Object.assign(next, gaPartyOf(edit.party_type !== undefined ? edit.party_type : before.party_type,
        edit.party_id !== undefined ? edit.party_id : before.party_id));
    }
  }
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== before[key]));

  if (before.is_system && ('group_id' in changes || changes.active === false)) {
    throw gaBad("A built-in ledger can't be moved or switched off.");
  }
  if ('group_id' in changes) await gaGroupInBook(oc, changes.group_id, before.book_id, 'group_id');
  if (('party_type' in changes || 'party_id' in changes) && next.party_type) await gaPartyMustExist(oc, next);
  if (masterChanges.includes('default_dims')) await gaCheckDefaultDims(qc, before.book_id, masterNext.default_dims);

  if (Object.keys(changes).length === 0 && masterChanges.length === 0) return before;
  const sets = [...gaSets(changes)];
  const args = [ledgerId, ...Object.values(changes)];
  for (const key of masterChanges) {
    args.push(gaMasterColumn[key](masterNext[key]));
    sets.push(`${gaMasterSqlName(key)} = $${args.length}${gaMasterCast(key)}`);
  }
  const row = await oc(
    `UPDATE ga_ledgers SET ${[...sets, 'updated_at = now()'].join(', ')} WHERE id = $1 RETURNING ${GA_LEDGER_COLS}, ${GA_LEDGER_MASTER_COLS}`,
    args);
  const after = gaLedgerCore(row);
  await gaAudit(qc, {
    bookId: after.book_id, entity: 'ledger', entityId: ledgerId, action: 'edit', userId: by.id, userName: by.name,
    before: { ...before, ...masterBefore }, after: { ...after, ...gaLedgerMasterOut(row) },
  });
  return after;
}

// ── Years and months ─────────────────────────────────────────────────────────────────────────

// A financial year's label as it is kept: two years running April to March, written 2027-28.
function gaYearLabel(label) {
  const text = typeof label === 'string' ? label.trim() : '';
  const from = Number(text.slice(0, 4));
  try {
    gaMonthsOfFy(text);                       // refuses everything but a real YYYY-YY
  } catch {
    const how = 'Write it like 2027-28: April of the first year to March of the next.';
    throw gaBad(text ? `"${text}" isn't a financial year. ${how}` : `Say which financial year. ${how}`, 'label');
  }
  if (from < GA_FIRST_YEAR || from > GA_LAST_YEAR) {
    throw gaBad(`Financial years run from ${GA_FIRST_YEAR}-01 to ${GA_LAST_YEAR}-00.`, 'label');
  }
  return text;
}

// Add a financial year to a book with its twelve months: those that end before the books begin are
// before_books and the rest are open (gaCreateYear). A year the book already has is GA_EXISTS. The year is
// audited by gaCreateYear itself, once, so this adds no row of its own. Returns the year with its `periods`.
export async function gaAddYear(qc, oc, { book_id, label } = {}, actor) {
  const by = gaWho(actor);
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book this year is for.', 'book_id');
  const text = gaYearLabel(label);
  const book = await oc('SELECT id, books_begin FROM ga_books WHERE id = $1', [bookId]);
  if (!book) throw gaMissing();
  const { year, created } = await gaCreateYear(qc, oc, { bookId, label: text, booksBegin: book.books_begin, actor: by });
  if (!created) throw gaError(409, 'GA_EXISTS', `The ${text} year already exists in this book.`);
  return year;
}

// Why a month cannot go where it was asked to, in the month's own words. The moves it names are the table's (periods.js).
function gaMoveRefusal(month, to) {
  if (month.status === 'before_books') return `${month.label} comes before the books begin, so its status never changes.`;
  if (month.status === to) return `${month.label} is already ${to}.`;
  return `${month.label} is ${month.status}, so it can only move to ${gaPeriodMoves(month.status).map(m => m.to).join(' or ')}.`;
}

// Move a month to a new status (spec §6.2): open to closing, closing to locked, closing back to open and
// locked back to closing, the last two with a reason. The moves are client/src/lib/general-accounting/periods.js's, the ONE
// definition, so the Months & Years screen offers exactly these. Whether the move is allowed is judged before
// whether the reason is there: a move that is never allowed does not ask for a reason. The month is locked FOR
// UPDATE, and posting reads it FOR SHARE, so a posting into the month and a change of its status wait for one
// another. The caller has checked that the actor is an Approver of the month's book.
export async function gaSetPeriodStatus(qc, oc, periodId, { status, reason } = {}, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(periodId);
  if (id == null) throw gaMissing();
  if (typeof status !== 'string' || !GA_STATUSES.includes(status)) {
    throw gaBad('Say which status the month should move to: open, closing or locked.', 'status');
  }
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);

  const month = await oc(`SELECT ${GA_PERIOD_COLS} FROM ga_periods WHERE id = $1 FOR UPDATE`, [id]);
  if (!month) throw gaMissing();
  const move = gaPeriodMove(month.status, status);
  if (!move.ok) throw gaError(409, 'GA_BAD_TRANSITION', gaMoveRefusal(month, status));
  if (move.needsReason && !why) throw gaError(400, 'GA_REASON_REQUIRED');

  const after = await oc(
    `UPDATE ga_periods SET status = $2, status_changed_by = $3, status_changed_at = now() WHERE id = $1 RETURNING ${GA_PERIOD_COLS}`,
    [id, status, by.name]);
  await gaAudit(qc, {
    bookId: month.book_id, entity: 'period', entityId: id, action: 'status', userId: by.id, userName: by.name, reason: why,
    before: { label: month.label, status: month.status }, after: { label: month.label, status },
  });
  return after;
}
