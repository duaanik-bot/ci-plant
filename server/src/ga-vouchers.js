// General Accounting — vouchers: drafts made, edited, discarded, listed and opened; then submitted, approved, rejected and
// posted; and a posted voucher reversed (spec §6.6, §6.7, §7.1 to §7.5, §8, §9.1).
// A draft is a voucher on its way to the books. It has no number (the number is minted when it posts, and
// never before), it may be unbalanced, short of lines or empty, and only the person who made it edits it.
//
// The writes (gaCreateDraft, gaUpdateDraft, gaDiscardDraft, the posting functions and gaReverseVoucher) take the
// `qc` / `oc` of the transaction their route opened, and use nothing else: the pool is one client on Vercel, and a
// pool call made while the transaction holds it would wait for it forever. The route has already asked gaRequire
// who may, for the voucher's book, BEFORE opening the transaction. Each write appends its gaAudit row (a posting
// that follows an approval appends two, approve then post), with the voucher and its lines before and after, in the
// same transaction, so a change and its record commit or roll back together.
// The reads (gaVoucherView, gaListVouchers, gaVoucherBookOf) go through the pool and take the request.
//
// Amounts are WHOLE PAISE everywhere in JS and in the API. A line carries debit_paise and credit_paise;
// a voucher carries total_paise. Totals are added in paise, in JS, where they are exact, and written to NUMERIC
// with gaFromPaise, which refuses anything that is not a whole number. A float never carries an amount.
//
// Lock order (ruling R15). The line trigger ga_line_guard takes FOR SHARE on a line's voucher, so a write of
// lines locks the voucher row FOR UPDATE FIRST, before it deletes or inserts one. Two edits of one draft then
// wait for one another at that first statement and hold nothing while they wait. Taken the other way round,
// each holds the share lock its line write took and waits on the other before it can update the voucher:
// Postgres ends one of them with "deadlock detected" (two edits adding lines to a draft that has none yet), or
// the two rewrite the same lines over each other and collide on (voucher_id, line_no). The order in any General Accounting
// transaction is: the number's advisory lock (a transaction that may post, and only that), then the voucher FOR
// UPDATE, then line writes, then status changes. A draft takes no number, so the draft writes never reach for one;
// the posting section below says how a posting does.
//
// The save key (client_key). A create carries a key the browser made, so a retry or a double-click answers
// with the draft the first one made. The create is INSERT ... ON CONFLICT (client_key) DO NOTHING and not a
// plain INSERT that is allowed to fail: two saves of one key at the same moment would make the second fail
// with a unique violation, which aborts its transaction and leaves it unable to look the first up, so it
// could only ever answer 500. With DO NOTHING the second waits for the first to settle, finds nothing inserted,
// and reads the draft the first left: it is handed that draft if the key is its own (the same login, the same
// book), and GA_DUPLICATE_KEY if it is anyone else's.
//
// The Foundation of the complete module (design 2026-11-20 §8.0) adds four things here, used by every slice:
//   • dimensions on lines (`dims`, { "<dimension id>": <value id> }): checked against the book's dimensions (gaCheckDims), and a
//     line missing a dimension its ledger's nature asks for is a WARNING on the answer (`warnings`), never a refusal;
//   • gaCreateTaxedDraft, the ONE builder of a draft the app makes (any type but the Opening voucher), with its tax rows, its
//     source and its documents, idempotent by save key and by source;
//   • the post hooks (ga-post-hooks.js), called by gaPostLocked in the posting's own transaction;
//   • reverse and re-enter (gaReverseReplace): the normal reversal, then a draft copy that names the voucher it replaces.

import { q, one } from './db.js';
import { lockDocNumber, nextNumber, notify } from './helpers.js';
import { GA_AUDIT_SOURCES, gaAudit } from './ga-audit.js';
import { gaApproverIds, gaBookIdsFor, gaGrantsFor, gaIsScoped, gaRequire, gaSeenBookOf } from './ga-access.js';
import { gaError } from './ga-errors.js';
import { GA_BANK_CASH_GROUPS, GA_PARTY_GROUPS } from './ga-groups.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaCheckGstNumber, gaMintFromSeries, gaSeriesFor } from './ga-numbering.js';
import { gaAfterPost, gaAfterReverse } from './ga-post-hooks.js';
import { GA_VOUCHER_TYPES, gaBalanceProblem, gaCan, gaNeedsApproval, gaPrefix, gaShapeProblem } from './ga-rules.js';
import { gaRateE4, gaRateText } from './ga-tax.js';
import { gaGstinProblem, gaPanProblem, gaTaxId } from './ga-tax-in.js';
import { plantDateStr } from './plant-calendar.js';
import { GA_IMPORT_SOURCES } from '../../client/src/lib/general-accounting/compliance.js';
import { gaDayBefore, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';

const GA_MAX_LINES = 200;           // a typed voucher; the Opening voucher (built by the import) takes more, by naming its own cap
const GA_NARRATION_MAX = 2000;
const GA_REFERENCE_MAX = 255;
const GA_ISSUED_MAX = 50;          // ga_vouchers.issued_number: the number an imported Tally invoice was issued with
const GA_LINE_NARRATION_MAX = 500;
export const GA_BILL_REF_MAX = 100;   // a bill reference, on a voucher line and in a Tally import's bills
const GA_REASON_MAX = 500;          // a rejection's or a reversal's reason, as long as a month's (ga-masters.js)
const GA_SEARCH_MAX = 100;
const GA_LIST_MAX = 5000;           // rows the day book will send in one answer; past it, it says so (truncated)
const GA_FIRST_YEAR = 2000;         // a voucher or bill date is in these years, as a financial year's label is (ga-masters.js)
const GA_LAST_YEAR = 2099;

const GA_VIEWS = ['daybook', 'approvals', 'drafts'];
const GA_STATUSES = ['draft', 'submitted', 'posted', 'discarded'];
const GA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GA_DIMS_MAX = 20;             // dimensions on one line
const GA_TAXES_MAX = 200;           // tax rows on one voucher, as many as its lines may be
const GA_DOCUMENTS_MAX = 50;        // documents linked to one voucher as it is made
const GA_PLAN_BILLS_MAX = 200;      // bills an allocation plan may pick
const GA_SOURCE_TYPE = /^[a-z][a-z0-9_.-]{0,49}$/;   // 'invoice', 'hr.run', 'tally': a word of the integration's own
const GA_SOURCE_TEXT_MAX = 200;     // a source key (a Tally GUID) or a fingerprint
const GA_TAX_TEXT_MAX = { rule_key: 100, section_code: 50, hsn_sac: 20, description: 500 };

// The fixed-asset register's journals (ga-assets.js: a depreciation run, a disposal) are drafts the app builds, never edited by
// hand and never re-entered: the register makes them again.
const GA_ASSETS_SOURCE = 'assets';
const GA_ASSETS_NOT_EDITED = 'This journal is made by the fixed-asset register, from its own figures. Discard it and make it again there, rather than editing it.';

// What a voucher is, as the API says it. `total` leaves as total_paise; client_key and source_fingerprint
// are the system's own and are not sent.
const GA_VOUCHER_COLS = [
  'id', 'book_id', 'voucher_type', 'number', 'voucher_date', 'period_id', 'narration', 'reference', 'status', 'total',
  'reversal_of_id', 'reversed_by_id', 'source_type', 'source_id', 'source_key', 'allocation_plan', 'replaces_voucher_id', 'party_ledger_id', 'issued_number',
  'created_by_id', 'created_by', 'created_at', 'updated_at', 'submitted_by_id', 'submitted_by', 'submitted_at',
  'approved_by_id', 'approved_by', 'approved_at', 'self_approved', 'posted_by_id', 'posted_by', 'posted_at',
  'last_rejected_by', 'last_rejected_at', 'last_reject_reason',
];
const gaCols = alias => GA_VOUCHER_COLS.map(col => (alias ? `${alias}.${col}` : col)).join(', ');
const GA_LINE_COLS = 'line_no, ledger_id, debit, credit, narration, bill_ref, bill_date, due_date, dims';
// A tax row as it is kept (ga_voucher_taxes), money in NUMERIC; gaTaxOut says it in paise.
const GA_TAX_COLS = `id, line_no, tax_kind, direction, rule_id, rule_key, section_code, hsn_sac, description, taxable_value, rate, cgst, sgst,
  igst, cess, withheld, place_of_supply, supply_type, party_gstin, party_pan, deductee_kind, reverse_charge, itc_eligibility`;
const GA_TAX_MONEY = ['taxable_value', 'cgst', 'sgst', 'igst', 'cess', 'withheld'];

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────

// 400. `field` names what is wrong so a form can say where; it goes in `body`, as every structured field does.
const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting. A write with nobody to blame is a bug in the caller, and a draft with no maker belongs to
// nobody, so unlike a chart-of-accounts write this one needs a user id as well.
function gaActing(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) {
    throw new Error('A voucher write needs to know who is acting: pass { id, name, roles }');
  }
  return { id: actor.id, name };
}

const gaYearOk = date => {
  const year = Number(date.slice(0, 4));
  return year >= GA_FIRST_YEAR && year <= GA_LAST_YEAR;
};

// The voucher's date: a real calendar day written YYYY-MM-DD, in 2000 to 2099. A draft may be dated in a month
// no year covers yet (submitting it says so); it may not be dated on a day that is not one.
export function gaVoucherDate(value, field = 'voucher_date') {
  if (!gaIsValidDate(value) || !gaYearOk(value)) {
    throw gaError(400, 'GA_BAD_DATE',
      `The voucher date isn't a valid date. Write it as YYYY-MM-DD, in ${GA_FIRST_YEAR} to ${GA_LAST_YEAR}.`, { field });
  }
  return value;
}

// A bill's date or due date: blank is none, anything else is a real day, as above. The Tally import checks its bills' dates
// with this too, so a bill it stages is one a voucher line takes.
export function gaBillDate(value, field, what) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (!gaIsValidDate(value) || !gaYearOk(value)) {
    throw gaError(400, 'GA_BAD_DATE', `${what} isn't a valid date. Write it as YYYY-MM-DD, in ${GA_FIRST_YEAR} to ${GA_LAST_YEAR}.`, { field });
  }
  return value;
}

// The save key: none, or a UUID (kept in lower case, which is how Postgres reads it). Anything else would
// reach Postgres as "invalid input syntax for type uuid", which is a 500.
export function gaClientKey(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !GA_UUID.test(value)) throw gaBad('The save key must be a UUID.', 'client_key');
  return value.toLowerCase();
}

// One side of a line, in paise. A side left out is nothing. Anything else is a whole number of paise, not
// negative and under GA_MAX_PAISE (money.js refuses a typed amount at that size too): a string, a fraction,
// NaN or an amount past what a double holds exactly is not an amount.
function gaSideOf(value, where, field) {
  if (value == null) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${where}: an amount is a whole number of paise, from zero to under ₹1 lakh crore.`, { field });
  }
  return value;
}

// ── The lines ────────────────────────────────────────────────────────────────────────────────

// A line's dimensions (design §8.0 item 3): an object of dimension id to value id, { "4": 17 }, kept with each key the
// dimension's id as digits and each value the value's id as a number; absent or null is none, {}. A key that is not an id
// written plainly ('07', 'dept'), a value that is not an id, or more than GA_DIMS_MAX of them is a 400. Whether the
// dimensions and values are this book's, switched on and of one another is gaCheckDims' to say. PURE.
function gaDimsOf(value, where, field) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw gaBad(`${where}: dimensions are an object of dimension id to value id, like { "4": 17 }.`, field);
  }
  const entries = Object.entries(value);
  if (entries.length > GA_DIMS_MAX) throw gaBad(`${where} has ${entries.length} dimensions: a line takes ${GA_DIMS_MAX} at most.`, field);
  const dims = {};
  for (const [key, raw] of entries) {
    const dimensionId = gaIdOf(key);
    const valueId = gaIdOf(raw);
    if (dimensionId == null || String(dimensionId) !== key || valueId == null) {
      throw gaBad(`${where}: dimensions are an object of dimension id to value id, like { "4": 17 }.`, field);
    }
    dims[key] = valueId;
  }
  return dims;
}

// A typed voucher's lines, checked before the database is asked anything: { lines, debit_paise, credit_paise },
// the lines as they will be written and the two sides added up in paise. PURE.
//   • At most `max` lines (200 for a typed voucher). A draft may have none, one, or lines that do not balance.
//   • Each line is an object with a ledger id and exactly one positive side (409 GA_BAD_LINE otherwise; the
//     database's own CHECK says the same). Amounts are whole paise (400 GA_BAD_AMOUNT).
//   • Text goes through gaOptionalText (narration, bill_ref); bill dates must be real days (GA_BAD_DATE).
//   • `dims`, the line's dimensions, goes through gaDimsOf: {} when the line names none.
//   • Neither side's total may pass what a double holds exactly, so a voucher's sums never lose a paisa.
// Whether the ledgers exist, are in the book, are switched on and may take a typed entry is the database's to
// say (gaCheckLedgers), and the same of the dimensions (gaCheckDims).
export function gaCleanLines(input, max = GA_MAX_LINES) {
  if (!Array.isArray(input)) throw gaBad('The lines must be a list.', 'lines');
  if (input.length > max) throw gaBad(`A voucher can have ${max} lines at most.`, 'lines');
  let debits = 0;
  let credits = 0;
  const lines = input.map((raw, i) => {
    const at = `lines[${i}]`;
    const where = `Line ${i + 1}`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw gaBad(`${where} must be an object with a ledger and an amount.`, at);
    const ledger_id = gaIdOf(raw.ledger_id);
    if (ledger_id == null) throw gaBad(`${where} needs a ledger.`, `${at}.ledger_id`);
    const debit_paise = gaSideOf(raw.debit_paise, where, `${at}.debit_paise`);
    const credit_paise = gaSideOf(raw.credit_paise, where, `${at}.credit_paise`);
    if ((debit_paise > 0) === (credit_paise > 0)) {
      throw gaError(409, 'GA_BAD_LINE', `${where} needs a debit or a credit amount, not both and not neither.`);
    }
    const line = {
      ledger_id, debit_paise, credit_paise,
      narration: gaOptionalText(raw.narration, `${at}.narration`, GA_LINE_NARRATION_MAX),
      bill_ref: gaOptionalText(raw.bill_ref, `${at}.bill_ref`, GA_BILL_REF_MAX),
      bill_date: gaBillDate(raw.bill_date, `${at}.bill_date`, `${where}'s bill date`),
      due_date: gaBillDate(raw.due_date, `${at}.due_date`, `${where}'s due date`),
      dims: gaDimsOf(raw.dims, where, `${at}.dims`),
    };
    debits += debit_paise;
    credits += credit_paise;
    if (!Number.isSafeInteger(debits) || !Number.isSafeInteger(credits)) {
      throw gaError(400, 'GA_BAD_AMOUNT', 'These lines add up to more than a voucher can hold.', { field: 'lines' });
    }
    return line;
  });
  return { lines, debit_paise: debits, credit_paise: credits };
}

// What each of a book's groups holds (spec §6.4, ruling R23), as a Map of group id -> { is_bank_cash, is_party }:
// bank or cash when the group is, or descends from, one of GA_BANK_CASH_GROUPS; parties when it is, or descends
// from, Sundry Debtors or Sundry Creditors (GA_PARTY_GROUPS). The walk starts at the book's primary groups and goes
// down, handing each flag to every group beneath, so a group that no walk from the top reaches (a loop, which the app
// never writes) is neither. System groups are never renamed (ruling R19), so the names hold. The transaction's qc.
export async function gaGroupKinds(qc, bookId) {
  const rows = await qc(
    `WITH RECURSIVE walk AS (
       SELECT g.id, lower(g.name) = ANY($2::text[]) AS is_bank_cash, lower(g.name) = ANY($3::text[]) AS is_party
         FROM ga_groups g
        WHERE g.book_id = $1 AND g.parent_id IS NULL
       UNION
       SELECT g.id, w.is_bank_cash OR lower(g.name) = ANY($2::text[]), w.is_party OR lower(g.name) = ANY($3::text[])
         FROM ga_groups g JOIN walk w ON g.parent_id = w.id
        WHERE g.book_id = $1
     )
     SELECT id, is_bank_cash, is_party FROM walk`,
    [bookId, GA_BANK_CASH_GROUPS.map(name => name.toLowerCase()), GA_PARTY_GROUPS.map(name => name.toLowerCase())]);
  return new Map(rows.map(r => [r.id, { is_bank_cash: r.is_bank_cash, is_party: r.is_party }]));
}

// A party ledger (ruling R23): one linked to an ERP customer or vendor, wherever it is filed, or one filed under
// Sundry Debtors or Sundry Creditors (or a group beneath either), linked or not, as a Tally creditor brought over
// without its ERP vendor is. The ONE definition: a voucher line's bill details go on a party ledger only, and the Tally
// import asks the same question of its rows. `ledger` carries party_type and group_id; `kinds` is gaGroupKinds' map
// for its book. PURE.
export function gaIsPartyLedger(ledger, kinds) {
  return ledger.party_type != null || kinds?.get(ledger.group_id)?.is_party === true;
}

// The two ledgers a line may not use, said the same way when a draft is saved and when it posts (spec §7.2 H6).
const gaLedgerOff = (where, name) =>
  gaError(409, 'GA_LEDGER_INACTIVE', `${where} uses ${name}, which is switched off and takes no new postings.`);
const gaLedgerSystemOnly = (where, name) =>
  gaError(409, 'GA_SYSTEM_LEDGER', `${where} uses ${name}, which is kept for system entries only.`);

// Every ledger the lines use is one of THIS book's, switched on, and open to hand-typed vouchers (spec §7.2 H6
// and H7; the database checks them again when the voucher posts, and this says it first, with the line). A
// ledger that is not in the book is the wrong book's whether it is another book's or nobody's: the foreign key
// reports both the same way, and a refusal here says no more than it does. Bill details go on a party ledger
// only (gaIsPartyLedger). Read without locks: a ledger switched off a moment later still lets this draft stand,
// and the posting check is the last word. `systemOk`: a system-only ledger may be used, which the posting check allows
// an entry posted from an ERP document (source_type set) and nothing typed (gaCreateTaxedDraft passes it for those).
async function gaCheckLedgers(qc, bookId, lines, { systemOk = false } = {}) {
  const ids = [...new Set(lines.map(line => line.ledger_id))];
  if (!ids.length) return;
  const found = new Map((await qc(
    'SELECT id, name, group_id, active, manual_entry, party_type FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])',
    [bookId, ids])).map(l => [l.id, l]));
  const billed = line => Boolean(line.bill_ref || line.bill_date || line.due_date);
  const kinds = lines.some(billed) ? await gaGroupKinds(qc, bookId) : null;
  lines.forEach((line, i) => {
    const where = `Line ${i + 1}`;
    const ledger = found.get(line.ledger_id);
    if (!ledger) throw gaError(409, 'GA_WRONG_BOOK', `${where} uses a ledger that isn't one of this book's ledgers.`);
    if (!ledger.active) throw gaLedgerOff(where, ledger.name);
    if (!ledger.manual_entry && !systemOk) throw gaLedgerSystemOnly(where, ledger.name);
    if (billed(line) && !gaIsPartyLedger(ledger, kinds)) {
      throw gaBad(`${where} has bill details, which go only on a party's ledger (a customer's or a vendor's, or one under `
        + `Sundry Debtors or Sundry Creditors), and ${ledger.name} is not one.`, `lines[${i}].bill_ref`);
    }
  });
}

// The dimensions the lines are tagged with (design §8.0 item 3), checked: each dimension and each value is one of THIS book's
// (409 GA_WRONG_BOOK otherwise, whether it is another book's or nobody's, as for a ledger), the value is one of that
// dimension's own and both are switched on (400 GA_BAD_INPUT, naming the line). Then the answer: the warnings of
// gaDimWarnings, the dimensions a line's ledger asks for and the line lacks. A missing dimension is never a refusal (no hard
// blockers): the entry is saved, and the screen says what it lacks. Read without locks, as the ledgers are.
export async function gaCheckDims(qc, bookId, lines) {
  const dimensionIds = [...new Set(lines.flatMap(line => Object.keys(line.dims ?? {}).map(Number)))];
  if (dimensionIds.length) {
    const valueIds = [...new Set(lines.flatMap(line => Object.values(line.dims ?? {})))];
    const dimensions = new Map((await qc(
      'SELECT id, name, active FROM ga_dimensions WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, dimensionIds])).map(d => [d.id, d]));
    const values = new Map((await qc(
      'SELECT id, dimension_id, name, active FROM ga_dimension_values WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, valueIds]))
      .map(v => [v.id, v]));
    lines.forEach((line, i) => {
      const where = `Line ${i + 1}`;
      const field = `lines[${i}].dims`;
      for (const [key, valueId] of Object.entries(line.dims ?? {})) {
        const dimension = dimensions.get(Number(key));
        const value = values.get(valueId);
        if (!dimension) throw gaError(409, 'GA_WRONG_BOOK', `${where} is tagged with a dimension that isn't one of this book's.`, { field });
        if (!value) throw gaError(409, 'GA_WRONG_BOOK', `${where} is tagged ${dimension.name} with a value that isn't one of this book's.`, { field });
        if (value.dimension_id !== dimension.id) throw gaBad(`${where} is tagged ${dimension.name} with ${value.name}, which is not a ${dimension.name}.`, field);
        if (!dimension.active) throw gaBad(`${where} is tagged ${dimension.name}, which is switched off and takes no new entries.`, field);
        if (!value.active) throw gaBad(`${where} is tagged ${dimension.name} ${value.name}, which is switched off and takes no new entries.`, field);
      }
    });
  }
  return gaDimWarnings(qc, bookId, lines);
}

// What the lines lack, as warnings: for each line, every switched-on dimension of the book whose required_on names the nature
// of the line's ledger (its group's: income, expense, asset, liability) and that the line is not tagged with. Each warning is
// { line_no, ledger_id, dimension_id, kind: 'dimension_missing', message }. `lines` are gaCleanLines' lines or gaLinesOf's.
export async function gaDimWarnings(qc, bookId, lines) {
  if (!lines.length) return [];
  const asked = await qc(
    `SELECT id, name, required_on FROM ga_dimensions
      WHERE book_id = $1 AND active AND cardinality(required_on) > 0 ORDER BY sort, id`, [bookId]);
  if (!asked.length) return [];
  const ledgers = new Map((await qc(
    `SELECT l.id, l.name, g.nature FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
      WHERE l.book_id = $1 AND l.id = ANY($2::int[])`, [bookId, [...new Set(lines.map(line => line.ledger_id))]])).map(l => [l.id, l]));
  const warnings = [];
  lines.forEach((line, i) => {
    const ledger = ledgers.get(line.ledger_id);
    if (!ledger) return;
    const lineNo = line.line_no ?? i + 1;
    for (const dimension of asked) {
      if (!dimension.required_on.includes(ledger.nature)) continue;
      if (Object.prototype.hasOwnProperty.call(line.dims ?? {}, String(dimension.id))) continue;
      warnings.push({
        line_no: lineNo, ledger_id: line.ledger_id, dimension_id: dimension.id, kind: 'dimension_missing',
        message: `Line ${lineNo} (${ledger.name}) has no ${dimension.name}. ${dimension.name} is asked for on ${ledger.nature} lines.`,
      });
    }
  });
  return warnings;
}

const gaLineOut = row => ({
  line_no: row.line_no, ledger_id: row.ledger_id, debit_paise: gaToPaise(row.debit), credit_paise: gaToPaise(row.credit),
  narration: row.narration, bill_ref: row.bill_ref, bill_date: row.bill_date, due_date: row.due_date, dims: row.dims ?? {},
});

// A voucher's lines as they stand, in order, in paise: what the log keeps.
async function gaLinesOf(qc, voucherId) {
  return (await qc(`SELECT ${GA_LINE_COLS} FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no`, [voucherId])).map(gaLineOut);
}

// Writes lines 1..n of a voucher in ONE statement, and returns them as written. The caller holds the voucher
// FOR UPDATE already (the lock order above).
async function gaInsertLines(qc, voucherId, bookId, lines) {
  if (!lines.length) return [];
  const args = [voucherId, bookId];
  const tuples = lines.map((line, i) => {
    const at = args.length;
    args.push(i + 1, line.ledger_id, gaFromPaise(line.debit_paise), gaFromPaise(line.credit_paise), line.narration, line.bill_ref, line.bill_date, line.due_date,
      JSON.stringify(line.dims ?? {}));
    return `($1::int, $2::int, $${at + 1}::smallint, $${at + 2}::int, $${at + 3}::numeric, $${at + 4}::numeric, $${at + 5}::text, $${at + 6}::text, $${at + 7}::text, $${at + 8}::text, $${at + 9}::jsonb)`;
  });
  const rows = await qc(
    `INSERT INTO ga_voucher_lines (voucher_id, book_id, line_no, ledger_id, debit, credit, narration, bill_ref, bill_date, due_date, dims)
     VALUES ${tuples.join(', ')} RETURNING ${GA_LINE_COLS}`, args);
  return rows.map(gaLineOut).sort((a, b) => a.line_no - b.line_no);
}

// ── The voucher ──────────────────────────────────────────────────────────────────────────────

// A voucher row as the API says it: money in paise.
function gaVoucherOut(row) {
  const { total, ...rest } = row;
  return { ...rest, total_paise: gaToPaise(total) };
}

// What the log keeps of a voucher: the voucher as the API says it, with its lines.
const gaSnapshot = (row, lines) => ({ ...gaVoucherOut(row), lines });

// The voucher a save key already names: handed back if the key is this login's own, in this book (a retry, a
// double-click), a conflict if it is anyone else's. null when no voucher has the key.
async function gaReplay(oc, key, by, bookId) {
  const found = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE client_key = $1::uuid`, [key]);
  if (!found) return null;
  if (found.created_by_id === by.id && found.book_id === bookId) return gaVoucherOut(found);
  throw gaError(409, 'GA_DUPLICATE_KEY');
}

// A voucher answer with the dimensions its lines lack as they stand (gaDimWarnings): what a replayed save is told, the same
// warnings the first save was.
const gaWithWarnings = async (qc, voucher) => ({ ...voucher, warnings: await gaDimWarnings(qc, voucher.book_id, await gaLinesOf(qc, voucher.id)) });

// Make a draft. Only the four types a person types (journal, receipt, payment, contra) can be made here; the
// rest are made by the app (gaCreateTaxedDraft). A repeat of a save key is answered with the draft the first one made (see
// the header). The type's shape rules (a payment needs a bank or cash line, say) and the balance are for submit. The answer
// carries `warnings`: the dimensions the lines lack (gaCheckDims), which never stop the save.
export async function gaCreateDraft(qc, oc, input, actor) {
  const by = gaActing(actor);
  const { book_id, voucher_type, voucher_date, narration, reference, client_key, lines } = input ?? {};
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book this voucher is for.', 'book_id');
  if (typeof voucher_type !== 'string' || !Object.hasOwn(GA_VOUCHER_TYPES, voucher_type) || !GA_VOUCHER_TYPES[voucher_type].manual) {
    throw gaBad('A voucher you type is a journal, a receipt, a payment or a contra.', 'voucher_type');
  }
  const date = gaVoucherDate(voucher_date);
  const text = {
    narration: gaOptionalText(narration, 'narration', GA_NARRATION_MAX),
    reference: gaOptionalText(reference, 'reference', GA_REFERENCE_MAX),
  };
  const key = gaClientKey(client_key);
  const clean = gaCleanLines(lines === undefined ? [] : lines);

  if (key) {
    const again = await gaReplay(oc, key, by, bookId);
    if (again) return gaWithWarnings(qc, again);
  }
  await gaCheckLedgers(qc, bookId, clean.lines);
  const warnings = await gaCheckDims(qc, bookId, clean.lines);

  const made = await oc(
    `INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, narration, reference, total, client_key, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7::uuid, $8, $9)
     ON CONFLICT (client_key) DO NOTHING
     RETURNING ${gaCols()}`,
    [bookId, voucher_type, date, text.narration, text.reference, gaFromPaise(clean.debit_paise), key, by.id, by.name]);
  if (!made) {
    // The key was taken between the look above and the insert, by a save that has now settled.
    const again = await gaReplay(oc, key, by, bookId);
    if (again) return gaWithWarnings(qc, again);
    throw gaError(409, 'GA_DUPLICATE_KEY');
  }
  const written = await gaInsertLines(qc, made.id, bookId, clean.lines);
  await gaAudit(qc, {
    bookId, entity: 'voucher', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: gaSnapshot(made, written),
  });
  return { ...gaVoucherOut(made), warnings };
}

// A draft the app builds from figures it was handed rather than one a person types: the Opening voucher, which the Tally
// import builds (ga-import.js, spec §11.2). `clean` is gaCleanLines' answer for its lines, under the caller's own
// cap: whole paise, one side to a line, bill dates that are real days. Of the ledgers this checks nothing. The build has
// checked that each matched one is of this book and made the others (gaCreateLedger); a line on another book's ledger
// cannot be written at all (ga_voucher_lines_ledger_book_fk); and the submit that follows checks the rest before it posts
// (gaPostingProblem: every ledger switched on, the lines balanced, the Opening voucher's date), as the database does again
// at COMMIT. This writes the voucher, its lines and the `create` row of the log, as gaCreateDraft does, and takes no lock:
// the voucher is new, so nothing else can reach it before COMMIT. There is no save key either: the build's own
// number-series lock is what makes a repeat find its work done. Nobody edits it afterwards (ruling R24): it is submitted,
// or discarded.
export async function gaCreateBuiltDraft(qc, oc, { book_id, voucher_type, voucher_date, narration = null, reference = null }, clean, actor) {
  const by = gaActing(actor);
  const made = await oc(
    `INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, narration, reference, total, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8)
     RETURNING ${gaCols()}`,
    [book_id, voucher_type, voucher_date, narration, reference, gaFromPaise(clean.debit_paise), by.id, by.name]);
  const written = await gaInsertLines(qc, made.id, book_id, clean.lines);
  await gaAudit(qc, {
    bookId: book_id, entity: 'voucher', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: gaSnapshot(made, written),
  });
  return gaVoucherOut(made);
}

// ── Drafts the app makes: gaCreateTaxedDraft (design 2026-11-20 §8.0 item 5) ─────────────────

// A tax row as the API says it: money in paise, the rate a number (18, 2.5).
const gaTaxOut = row => {
  const out = { ...row };
  for (const col of GA_TAX_MONEY) { delete out[col]; out[`${col}_paise`] = gaToPaise(row[col]); }
  return out;
};

// One of a few words, or nothing (absent, null or ''): what a tax row's choices are checked with.
function gaWordOf(value, allowed, field, what) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !allowed.includes(value)) throw gaBad(`${what} is one of ${allowed.join(', ')}.`, field);
  return value;
}

// A voucher's tax rows (ga_voucher_taxes), checked before the database is asked anything. PURE. Each row is an object of the
// table's fields with the money in paise: taxable_value_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, withheld_paise
// (whole paise, nothing is zero), and the rate a percentage with at most four decimals (gaRateE4). tax_kind and direction are
// required; line_no, when given, names one of the voucher's `lineCount` lines; a GSTIN or a PAN must be one (ga-tax-in.js), kept
// in capitals; place_of_supply is a two-digit state code. Which rule a row names is the database's to say (gaCreateTaxedDraft
// checks it is this book's).
export function gaCleanTaxes(input, lineCount) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw gaBad('The tax rows must be a list.', 'taxes');
  if (input.length > GA_TAXES_MAX) throw gaBad(`A voucher can have ${GA_TAXES_MAX} tax rows at most.`, 'taxes');
  return input.map((raw, i) => {
    const at = `taxes[${i}]`;
    const where = `Tax row ${i + 1}`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw gaBad(`${where} must be an object.`, at);
    const lineNo = raw.line_no == null ? null : raw.line_no;
    if (lineNo !== null && (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lineCount)) {
      throw gaBad(`${where} names line ${lineNo}, and the voucher has ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}.`, `${at}.line_no`);
    }
    const kind = gaWordOf(raw.tax_kind, ['gst', 'tds', 'tcs'], `${at}.tax_kind`, `${where}'s tax`);
    if (!kind) throw gaBad(`${where} needs its tax: gst, tds or tcs.`, `${at}.tax_kind`);
    const direction = gaWordOf(raw.direction, ['outward', 'inward', 'payable', 'receivable'], `${at}.direction`, `${where}'s direction`);
    if (!direction) throw gaBad(`${where} needs its direction: outward, inward, payable or receivable.`, `${at}.direction`);
    const ruleId = raw.rule_id == null ? null : gaIdOf(raw.rule_id);
    if (raw.rule_id != null && ruleId == null) throw gaBad(`${where} names a tax rule that cannot be one.`, `${at}.rule_id`);
    const text = Object.fromEntries(Object.entries(GA_TAX_TEXT_MAX).map(([key, max]) => [key, gaOptionalText(raw[key], `${at}.${key}`, max)]));
    const money = Object.fromEntries(GA_TAX_MONEY.map(col => [col, gaSideOf(raw[`${col}_paise`], where, `${at}.${col}_paise`)]));
    const rate = raw.rate == null || raw.rate === '' ? null : gaRateText(gaRateE4(raw.rate, `${at}.rate`));
    const place = raw.place_of_supply == null || raw.place_of_supply === '' ? null : raw.place_of_supply;
    if (place !== null && (typeof place !== 'string' || !/^[0-9]{2}$/.test(place))) {
      throw gaBad(`${where}'s place of supply is a two-digit state code, like 03.`, `${at}.place_of_supply`);
    }
    const gstin = raw.party_gstin == null || raw.party_gstin === '' ? null : gaTaxId(raw.party_gstin);
    if (gstin !== null && gaGstinProblem(gstin)) throw gaBad(`${where}: ${gaGstinProblem(gstin)}`, `${at}.party_gstin`);
    const pan = raw.party_pan == null || raw.party_pan === '' ? null : gaTaxId(raw.party_pan);
    if (pan !== null && gaPanProblem(pan)) throw gaBad(`${where}: ${gaPanProblem(pan)}`, `${at}.party_pan`);
    if (raw.reverse_charge != null && typeof raw.reverse_charge !== 'boolean') throw gaBad(`${where}: reverse charge is true or false.`, `${at}.reverse_charge`);
    return {
      line_no: lineNo, tax_kind: kind, direction, rule_id: ruleId, ...text, ...money, rate, place_of_supply: place,
      supply_type: gaWordOf(raw.supply_type, ['b2b', 'b2c', 'export', 'sez', 'nil', 'exempt', 'non_gst', 'import', 'rcm'], `${at}.supply_type`, `${where}'s supply type`),
      party_gstin: gstin, party_pan: pan,
      deductee_kind: gaWordOf(raw.deductee_kind, ['individual_huf', 'company', 'firm', 'other'], `${at}.deductee_kind`, `${where}'s deductee`),
      reverse_charge: raw.reverse_charge === true,
      itc_eligibility: gaWordOf(raw.itc_eligibility, ['eligible', 'ineligible', 'blocked', 'not_applicable'], `${at}.itc_eligibility`, `${where}'s input tax credit`)
        ?? 'not_applicable',
    };
  });
}

// An allocation plan (ga_vouchers.allocation_plan, design §6.1): what a settling voucher does to the party's bills when it posts
// (ga-post-hooks.js gaAfterPost applies it). Nothing, { mode: 'auto' } (oldest due first), or { mode: 'pick', bills: [{ bill_id,
// amount_paise }] }, the bills named once each and the amounts whole paise. PURE. Whether the bills are the party's is the
// hook's to say when it applies the plan.
export function gaAllocationPlanOf(value) {
  if (value == null) return null;
  const bad = () => gaBad('An allocation plan is { mode: "auto" }, or { mode: "pick", bills: [{ bill_id, amount_paise }] }.', 'allocation_plan');
  if (typeof value !== 'object' || Array.isArray(value)) throw bad();
  if (value.mode === 'auto') return { mode: 'auto' };
  if (value.mode !== 'pick' || !Array.isArray(value.bills) || value.bills.length === 0 || value.bills.length > GA_PLAN_BILLS_MAX) throw bad();
  const bills = value.bills.map((b, i) => {
    const billId = b === null || typeof b !== 'object' ? null : gaIdOf(b.bill_id);
    if (billId == null) throw bad();
    const amount = b.amount_paise;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= GA_MAX_PAISE) {
      throw gaError(400, 'GA_BAD_AMOUNT', `Bill ${i + 1} of the allocation plan: an amount is a whole number of paise, above zero.`, { field: 'allocation_plan' });
    }
    return { bill_id: billId, amount_paise: amount };
  });
  if (new Set(bills.map(b => b.bill_id)).size !== bills.length) throw gaBad('An allocation plan names each bill once.', 'allocation_plan');
  return { mode: 'pick', bills };
}

// The ERP document (or file row) a draft is made from: { source_type, source_id, source_key, source_fingerprint }, each null for
// none. source_type is a word of the integration's own ('invoice', 'hr.run', 'tally'); source_id the document's id in its ERP
// table (a whole number, as ga_vouchers.source_id is), source_key a text key (a Tally GUID). An id or a key needs its type. PURE.
function gaSourceOf(spec) {
  const type = spec.source_type == null || spec.source_type === '' ? null : spec.source_type;
  if (type !== null && (typeof type !== 'string' || !GA_SOURCE_TYPE.test(type))) {
    throw gaBad('A source type is one lower-case word, like invoice or hr.run.', 'source_type');
  }
  const id = spec.source_id == null || spec.source_id === '' ? null : gaIdOf(spec.source_id);
  if (spec.source_id != null && spec.source_id !== '' && id == null) throw gaBad("The source id isn't a document id.", 'source_id');
  const key = gaOptionalText(spec.source_key, 'source_key', GA_SOURCE_TEXT_MAX);
  const fingerprint = gaOptionalText(spec.source_fingerprint, 'source_fingerprint', GA_SOURCE_TEXT_MAX);
  if (type === null && (id !== null || key !== null || fingerprint !== null)) {
    throw gaBad('A source id, key or fingerprint needs the source type it belongs to.', 'source_type');
  }
  return { source_type: type, source_id: id, source_key: key, source_fingerprint: fingerprint };
}

// The documents a draft is made with: ids, once each, at most GA_DOCUMENTS_MAX. PURE.
function gaDocumentIdsOf(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > GA_DOCUMENTS_MAX) throw gaBad(`The documents are a list of at most ${GA_DOCUMENTS_MAX} ids.`, 'document_ids');
  const ids = value.map(gaIdOf);
  if (ids.some(id => id == null)) throw gaBad('The documents are a list of document ids.', 'document_ids');
  return [...new Set(ids)];
}

// The lock that makes "is this document already in the books?" a question two transactions cannot both answer no to: an
// advisory lock per (book, source type, id) and per (book, source type, key), the id's first. Lock order (the header's, with
// this in front): the source, then the number series, then the voucher row. gaReverseReplace takes it before it reverses, so
// a transaction that holds a number series never waits for a source.
async function gaLockSource(oc, bookId, { source_type, source_id, source_key }) {
  if (source_type == null) return;
  if (source_id != null) await oc('SELECT pg_advisory_xact_lock(764101, hashtext($1))', [`${bookId}:${source_type}:id:${source_id}`]);
  if (source_key != null) await oc('SELECT pg_advisory_xact_lock(764101, hashtext($1))', [`${bookId}:${source_type}:key:${source_key}`]);
}

// Make a draft the app builds (design §8.0 item 5): the ONE builder every slice uses for the drafts it makes, of any type but
// the Opening voucher (sales, purchase, credit_note, debit_note, receipt, payment, journal, contra), whether a person keyed it on
// a slice's screen or an automation built it from an ERP document. It is a draft like any other: submitted, approved and posted
// by the normal path (gaSubmitVoucher, gaApproveVoucher, gaPostLocked), so every check of the books applies to it.
//
//   spec  { book_id, voucher_type, voucher_date, narration, reference,
//           lines: [{ ledger_id, debit_paise, credit_paise, narration, bill_ref, bill_date, due_date, dims }],
//           taxes: [ga_voucher_taxes fields, money in paise (gaCleanTaxes)],
//           party_ledger_id, allocation_plan (gaAllocationPlanOf),
//           source_type, source_id, source_key, source_fingerprint, client_key, document_ids,
//           replaces_voucher_id,    gaReverseReplace's: the posted, reversed (or reversing) entry this re-enters
//           issued_number }         the Tally import's (gaMigCommitRow): the number a sales invoice was issued with, which it keeps
//                                   as its voucher number when it posts (gaPostLocked, gaKeptNumber). Taken only from an import
//                                   (`source` 'import') and only for a sales invoice, else 400 (plan 2026-11-23 Task 12)
//   actor { id, name, roles }, who makes it, and so who submits it
//   source  where it came from, for the audit row ('ui', 'automation', 'import', 'integration', 'system', 'api')
//
// What it checks, in this order, before anything is written: the fields (400s, as gaCreateDraft's), the lines BALANCED, or
// refused with gaBalanceProblem's sentences (409 GA_TOO_FEW_LINES, GA_BAD_LINE, GA_UNBALANCED: an app-made draft is never left
// half done); then, under the source lock, whether it exists already; then the ledgers (gaCheckLedgers: this book's, switched on,
// bill details on a party's only; a system-only ledger only for an ERP posting, source_type set), the dimensions (gaCheckDims,
// whose missing ones come back as `warnings`), the party ledger, the tax rules, the documents and the voucher replaced, each one
// of this book's.
//
// Idempotent two ways, each answered with the voucher as it is and `existing: true` (and nothing written):
//   • the save key (client_key): the draft the key made, if it is this login's in this book (gaReplay), else 409 GA_DUPLICATE_KEY;
//   • the source: a voucher of this book for the same source_type and source_id, or source_type and source_key, that is a draft,
//     waiting or posted, not reversed and not itself a reversal (the one being re-entered aside). The database holds one LIVE
//     voucher per source (ga_vouchers_one_live_source, ga_vouchers_one_live_source_key); this finds a draft too, so a second run
//     never makes a second draft. The source lock (gaLockSource) makes the look and the insert one step.
// A new draft is written with its lines, its tax rows (paise → NUMERIC), its document links (ga_links, entity 'voucher') and ONE
// audit row, `create`, with the source, the voucher, its lines, its tax rows and its documents. Answers the voucher as the API says
// it, with `existing: false` and `warnings`.
export async function gaCreateTaxedDraft(qc, oc, spec, actor, { source = 'ui' } = {}) {
  const by = gaActing(actor);
  if (!GA_AUDIT_SOURCES.includes(source)) throw new Error(`gaCreateTaxedDraft: source is one of ${GA_AUDIT_SOURCES.join(', ')}, not ${JSON.stringify(source)}`);
  const s = spec ?? {};
  const bookId = gaIdOf(s.book_id);
  if (bookId == null) throw gaBad('Say which book this voucher is for.', 'book_id');
  const type = s.voucher_type;
  if (typeof type !== 'string' || !Object.hasOwn(GA_VOUCHER_TYPES, type) || type === 'opening') {
    throw gaBad('A voucher the app makes is a sales, purchase, credit note, debit note, receipt, payment, journal or contra voucher.', 'voucher_type');
  }
  const date = gaVoucherDate(s.voucher_date);
  const text = {
    narration: gaOptionalText(s.narration, 'narration', GA_NARRATION_MAX),
    reference: gaOptionalText(s.reference, 'reference', GA_REFERENCE_MAX),
  };
  const clean = gaCleanLines(s.lines === undefined ? [] : s.lines);
  const balance = gaBalanceProblem(clean.lines);
  if (balance) throw gaError(409, balance.code, balance.message);
  const taxes = gaCleanTaxes(s.taxes, clean.lines.length);
  const partyLedgerId = s.party_ledger_id == null ? null : gaIdOf(s.party_ledger_id);
  if (s.party_ledger_id != null && partyLedgerId == null) throw gaBad("The party isn't a ledger id.", 'party_ledger_id');
  const plan = gaAllocationPlanOf(s.allocation_plan);
  const from = gaSourceOf(s);
  const key = gaClientKey(s.client_key);
  const documentIds = gaDocumentIdsOf(s.document_ids);
  const replaces = s.replaces_voucher_id == null ? null : gaIdOf(s.replaces_voucher_id);
  if (s.replaces_voucher_id != null && replaces == null) throw gaBad("The voucher re-entered isn't a voucher id.", 'replaces_voucher_id');
  const issued = gaOptionalText(s.issued_number, 'issued_number', GA_ISSUED_MAX);
  if (issued != null && (source !== 'import' || type !== 'sales')) {
    throw gaBad('Only a sales invoice imported from Tally keeps the number it was issued with.', 'issued_number');
  }

  // Already made? By the save key, then by the source (under its lock).
  if (key) {
    const again = await gaReplay(oc, key, by, bookId);
    if (again) return { ...(await gaWithWarnings(qc, again)), existing: true };
  }
  await gaLockSource(oc, bookId, from);
  if (from.source_type !== null && (from.source_id !== null || from.source_key !== null)) {
    const live = await oc(
      `SELECT ${gaCols()} FROM ga_vouchers
        WHERE book_id = $1 AND source_type = $2 AND status IN ('draft', 'submitted', 'posted')
          AND reversed_by_id IS NULL AND reversal_of_id IS NULL AND id IS DISTINCT FROM $5::int
          AND (($3::int IS NOT NULL AND source_id = $3::int) OR ($4::text IS NOT NULL AND source_key = $4::text))
        ORDER BY (status = 'posted') DESC, (status = 'submitted') DESC, id
        LIMIT 1`, [bookId, from.source_type, from.source_id, from.source_key, replaces]);
    if (live) return { ...(await gaWithWarnings(qc, gaVoucherOut(live))), existing: true };
  }

  // Everything it names is this book's.
  await gaCheckLedgers(qc, bookId, clean.lines, { systemOk: from.source_type !== null });
  const warnings = await gaCheckDims(qc, bookId, clean.lines);
  if (partyLedgerId != null && !(await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND id = $2', [bookId, partyLedgerId]))) {
    throw gaError(409, 'GA_WRONG_BOOK', "The party isn't one of this book's ledgers.", { field: 'party_ledger_id' });
  }
  const ruleIds = [...new Set(taxes.map(t => t.rule_id).filter(id => id != null))];
  if (ruleIds.length) {
    const known = new Set((await qc('SELECT id FROM ga_tax_rules WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, ruleIds])).map(r => r.id));
    const at = taxes.findIndex(t => t.rule_id != null && !known.has(t.rule_id));
    if (at >= 0) throw gaError(409, 'GA_WRONG_BOOK', `Tax row ${at + 1} names a tax rule that isn't one of this book's.`, { field: `taxes[${at}].rule_id` });
  }
  if (documentIds.length) {
    const known = new Set((await qc('SELECT id FROM ga_documents WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, documentIds])).map(d => d.id));
    const missing = documentIds.find(id => !known.has(id));
    if (missing != null) throw gaError(409, 'GA_WRONG_BOOK', `Document ${missing} isn't one of this book's documents.`, { field: 'document_ids' });
  }
  if (replaces != null) {
    const old = await oc(
      `SELECT o.book_id, o.status, (o.reversed_by_id IS NOT NULL OR EXISTS (SELECT 1 FROM ga_vouchers r
              WHERE r.reversal_of_id = o.id AND r.status IN ('draft', 'submitted', 'posted'))) AS reversing
         FROM ga_vouchers o WHERE o.id = $1`, [replaces]);
    if (!old || old.book_id !== bookId || old.status !== 'posted' || !old.reversing) {
      throw gaError(409, 'GA_BAD_INPUT', 'A re-entry replaces a posted entry of this book that is reversed, or whose reversal is on its way.',
        { field: 'replaces_voucher_id' });
    }
  }

  const made = await oc(
    `INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, narration, reference, total, client_key, created_by_id, created_by,
                              source_type, source_id, source_key, source_fingerprint, party_ledger_id, allocation_plan, replaces_voucher_id,
                              issued_number)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7::uuid, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17)
     ON CONFLICT (client_key) DO NOTHING
     RETURNING ${gaCols()}`,
    [bookId, type, date, text.narration, text.reference, gaFromPaise(clean.debit_paise), key, by.id, by.name,
      from.source_type, from.source_id, from.source_key, from.source_fingerprint, partyLedgerId, plan == null ? null : JSON.stringify(plan), replaces,
      issued]);
  if (!made) {
    // The key was taken between the look above and the insert, by a save that has now settled.
    const again = await gaReplay(oc, key, by, bookId);
    if (again) return { ...(await gaWithWarnings(qc, again)), existing: true };
    throw gaError(409, 'GA_DUPLICATE_KEY');
  }
  const written = await gaInsertLines(qc, made.id, bookId, clean.lines);
  const taxRows = [];
  for (const t of taxes) {
    taxRows.push(gaTaxOut(await oc(
      `INSERT INTO ga_voucher_taxes (voucher_id, book_id, line_no, tax_kind, direction, rule_id, rule_key, section_code, hsn_sac, description,
                                     taxable_value, rate, cgst, sgst, igst, cess, withheld, place_of_supply, supply_type, party_gstin, party_pan,
                                     deductee_kind, reverse_charge, itc_eligibility, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::numeric, $12::numeric, $13::numeric, $14::numeric, $15::numeric, $16::numeric,
               $17::numeric, $18, $19, $20, $21, $22, $23, $24, $25, $26)
       RETURNING ${GA_TAX_COLS}`,
      [made.id, bookId, t.line_no, t.tax_kind, t.direction, t.rule_id, t.rule_key, t.section_code, t.hsn_sac, t.description,
        gaFromPaise(t.taxable_value), t.rate, gaFromPaise(t.cgst), gaFromPaise(t.sgst), gaFromPaise(t.igst), gaFromPaise(t.cess),
        gaFromPaise(t.withheld), t.place_of_supply, t.supply_type, t.party_gstin, t.party_pan, t.deductee_kind, t.reverse_charge,
        t.itc_eligibility, by.id, by.name])));
  }
  for (const documentId of documentIds) {
    await qc(
      `INSERT INTO ga_links (book_id, document_id, entity, entity_id, linked_by_id, linked_by, created_by_id, created_by)
       VALUES ($1, $2, 'voucher', $3, $4, $5, $4, $5) ON CONFLICT (document_id, entity, entity_id) DO NOTHING`,
      [bookId, documentId, made.id, by.id, by.name]);
  }
  await gaAudit(qc, {
    bookId, entity: 'voucher', entityId: made.id, action: 'create', userId: by.id, userName: by.name, source,
    after: { ...gaSnapshot(made, written), taxes: taxRows, document_ids: documentIds },
  });
  return { ...gaVoucherOut(made), existing: false, warnings };
}

// Edit a draft: its date, narration, reference and, when `lines` is sent, ALL its lines, which are replaced
// wholesale (a body without `lines` leaves them be). Its type and book are fixed when it is made. Only the
// maker (403 GA_NOT_MAKER; not an approver, not an admin: nobody edits someone else's entry), and only while
// it is a draft (409 GA_NOT_DRAFT). The voucher row is locked FOR UPDATE before anything else, for the
// reason in the header, and the maker and the status are judged on the row the lock returns, which is the
// latest. The whole edit is checked before the first line is deleted.
// Three drafts the app builds are never edited by hand (ruling R24, 409 GA_BAD_INPUT): the Opening voucher, which
// ties out to the Tally trial balance it is built from, a reversal, which mirrors its original line for line
// (the database proves that at posting, H11), and a fixed-asset journal (source_type 'assets': a depreciation run or a
// disposal, ga-assets.js), whose lines are the register's figures and are checked against the run that made them. An edit
// would break any of them; the maker may still discard them.
// The answer carries `warnings`, the dimensions the lines lack as they now stand (gaCheckDims). Lines sent are replaced with
// their dimensions as sent: a line sent without `dims` has none. A draft's tax rows (gaCreateTaxedDraft) are left as they are.
export async function gaUpdateDraft(qc, oc, id, input, actor) {
  const by = gaActing(actor);
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();
  const edit = input ?? {};

  const before = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [voucherId]);
  if (!before) throw gaMissing();
  if (before.created_by_id !== by.id) throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry can edit it.');
  if (before.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT');
  if (before.voucher_type === 'opening') throw gaError(409, 'GA_BAD_INPUT', 'An opening voucher is rebuilt from the Tally import, not edited.');
  if (before.reversal_of_id != null) throw gaError(409, 'GA_BAD_INPUT', "A reversal can't be edited — discard it and reverse again.");
  if (before.source_type === GA_ASSETS_SOURCE) throw gaError(409, 'GA_BAD_INPUT', GA_ASSETS_NOT_EDITED);

  const next = {
    voucher_date: edit.voucher_date !== undefined ? gaVoucherDate(edit.voucher_date) : before.voucher_date,
    narration: edit.narration !== undefined ? gaOptionalText(edit.narration, 'narration', GA_NARRATION_MAX) : before.narration,
    reference: edit.reference !== undefined ? gaOptionalText(edit.reference, 'reference', GA_REFERENCE_MAX) : before.reference,
  };
  const clean = edit.lines !== undefined ? gaCleanLines(edit.lines) : null;
  if (clean) await gaCheckLedgers(qc, before.book_id, clean.lines);
  const dimWarnings = clean ? await gaCheckDims(qc, before.book_id, clean.lines) : null;

  const linesBefore = await gaLinesOf(qc, voucherId);
  let linesAfter = linesBefore;
  if (clean) {
    await qc('DELETE FROM ga_voucher_lines WHERE voucher_id = $1', [voucherId]);
    linesAfter = await gaInsertLines(qc, voucherId, before.book_id, clean.lines);
  }
  const after = await oc(
    `UPDATE ga_vouchers SET voucher_date = $2, narration = $3, reference = $4, total = $5::numeric, updated_at = now()
      WHERE id = $1 RETURNING ${gaCols()}`,
    [voucherId, next.voucher_date, next.narration, next.reference, gaFromPaise(clean ? clean.debit_paise : gaToPaise(before.total))]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'voucher', entityId: voucherId, action: 'edit', userId: by.id, userName: by.name,
    before: gaSnapshot(before, linesBefore), after: gaSnapshot(after, linesAfter),
  });
  return { ...gaVoucherOut(after), warnings: dimWarnings ?? await gaDimWarnings(qc, before.book_id, linesAfter) };
}

// Discard a draft: its maker, or a General Accounting Admin (`isAdmin`, which the route has worked out from the grant),
// and only while it is a draft. The row stays, with its lines, as `discarded`: the trail keeps it, and it
// never gets a number. Locked FOR UPDATE first, like an edit, so an edit and a discard at the same moment go
// one after the other and the second finds the draft as the first left it.
export async function gaDiscardDraft(qc, oc, id, actor, { isAdmin = false } = {}) {
  const by = gaActing(actor);
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();

  const before = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [voucherId]);
  if (!before) throw gaMissing();
  if (before.created_by_id !== by.id && isAdmin !== true) {
    throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry, or a General Accounting Admin, can discard it.');
  }
  if (before.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT');

  const lines = await gaLinesOf(qc, voucherId);
  const after = await oc(`UPDATE ga_vouchers SET status = 'discarded', updated_at = now() WHERE id = $1 RETURNING ${gaCols()}`, [voucherId]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'voucher', entityId: voucherId, action: 'discard', userId: by.id, userName: by.name,
    before: gaSnapshot(before, lines), after: gaSnapshot(after, lines),
  });
  return gaVoucherOut(after);
}

// ── Posting: submit, approve, reject (spec §7.1, §7.3, §7.4) ─────────────────────────────────
//
// A voucher posts inside ONE transaction, its route's, in this order (spec §7.4; rulings R15 and R5's carry-forward):
//   1. gaVoucherCtx reads, without a lock, where the voucher falls: its book, the month that holds its date, that
//      month's year, and so the number series it is minted from (CI-JV-2627-). It locks that series (lockDocNumber),
//      and only then the voucher, FOR UPDATE.
//   2. gaPostLocked reads the month FOR SHARE, so a change of the month's status (which takes it FOR UPDATE) waits
//      for this posting, or this posting for it and then sees what it did; it reads every month after its own the same
//      way, since it is carried into each of them (rulings R73 and R70, gaPostingFacts). It checks the voucher as the
//      database will, mints the number, and posts: status, number, month, who. A reversal then marks the entry it reverses.
//   3. COMMIT runs the database's deferred checks again (H1, H5, H6, H11). A refusal there rolls back everything, the
//      number included, and the next posting in the series takes that number: the series has no gaps.
// The series is locked before any row, so two postings meet at the series and neither holds a row the other wants.
// Lines are written before a status changes: a line write row-locks its voucher (ga_line_guard takes FOR SHARE),
// and once a voucher is posted no line of it changes again.
//
// Who may: the route has asked gaRequire for the capability on the voucher's book (submit and reverse: enter; approve
// and reject: approve) and passes the login's roles there as `actor.roles`. Submit reads those roles to decide whether an
// entry that needs approval waits or posts self-approved, so an actor with no roles never approves anything.

// Where a voucher falls, read without locks: its book, the month that holds its date, that month's year, and the
// number series the three name. No month holds the date: 409 GA_NO_PERIOD, naming the date.
async function gaPlaceOf(oc, { book_id, voucher_type, voucher_date }) {
  const book = await oc('SELECT id, code, books_begin FROM ga_books WHERE id = $1', [book_id]);
  const period = await oc(
    `SELECT id, year_id, label, start_date, end_date, status FROM ga_periods
      WHERE book_id = $1 AND start_date <= $2 AND end_date >= $2`, [book_id, voucher_date]);
  if (!period) {
    throw gaError(409, 'GA_NO_PERIOD', `No financial year covers ${voucher_date} — add it in General Accounting → Setup → Months & Years.`);
  }
  const year = await oc('SELECT id, label, short FROM ga_years WHERE id = $1', [period.year_id]);
  return { book, period, year, prefix: gaPrefix(book.code, voucher_type, year.short) };
}

// The voucher a posting acts on, locked, with where it falls (spec §7.4 steps 1 and 2): { v, book, period, year,
// prefix }. It is read without a lock to name its number series, the series is locked, and then the voucher is
// read again FOR UPDATE, which returns it as it now is. An edit that landed in between (only a draft's date can move)
// may have taken it into another month, which `period` then follows, or into another financial year, whose series
// this transaction does not hold: 409 GA_CHANGED, to be tried again. A voucher that is not there is a 404.
export async function gaVoucherCtx(qc, oc, voucherId) {
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  const seen = await oc('SELECT book_id, voucher_type, voucher_date FROM ga_vouchers WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  let place = await gaPlaceOf(oc, seen);
  await lockDocNumber(place.prefix, oc);
  const v = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [id]);
  if (!v) throw gaMissing();
  if (v.book_id !== seen.book_id || v.voucher_type !== seen.voucher_type || v.voucher_date !== seen.voucher_date) {
    const now = await gaPlaceOf(oc, v);
    if (now.prefix !== place.prefix) throw gaError(409, 'GA_CHANGED');
    place = now;
  }
  return { v, ...place };
}

// What decides whether a locked voucher may post: its month, and every month after it, read FOR SHARE (below); its lines in
// paise, each with its ledger's name, switch, system-only flag and whether it is bank or cash; and, for a reversal, the entry it
// reverses.
// The lines' ledgers are read FOR SHARE too, in id order (ruling R27), and their flags come from that locked read.
// The database reads them again at COMMIT (H6), and a ledger switched off in between would refuse the COMMIT after
// the number was minted and the maker's phone told it was approved. A switch-off (gaUpdateLedger takes the ledger
// FOR NO KEY UPDATE) now waits for this posting; or this posting waits for it, then sees the ledger off and refuses
// here, before anything is minted or rung. The lines need no lock of their own: the voucher is held FOR UPDATE, and
// a line write locks its voucher first (ga_line_guard).
//
// The months carried into (ruling R73, which R70 is the opening's case of). Every balance from a month on is carried into every
// month after it, so a posting restates its own month and every later month of its book; the Opening voucher and its reversal,
// dated in a month before the books begin that never closes or locks, restate every month of the books. A posting therefore takes
// the most restrictive status among its own month and every later one. Those later months are read FOR SHARE as well, in id
// order, after the voucher's own month and before the ledgers: the global order (series, voucher, months, ledgers, status). A
// month's move (gaSetPeriodStatus takes that one month FOR UPDATE, and nothing after it) then waits for this posting, or this
// posting waits for the move and judges the month as it left it, so no cycle can form. `carry` names the first locked and the
// first closing of them all by date, its own month included (or null), which is what gaPostingProblem and the approval rule read.
async function gaPostingFacts(qc, oc, { v, period }) {
  const month = await oc('SELECT id, label, start_date, status FROM ga_periods WHERE id = $1 FOR SHARE', [period.id]);
  const later = await qc(
    'SELECT id, label, start_date, status FROM ga_periods WHERE book_id = $1 AND start_date > $2 ORDER BY id FOR SHARE',
    [v.book_id, month.start_date]);
  const span = [month, ...later];
  const firstWith = status => span.filter(m => m.status === status).sort((a, b) => (a.start_date < b.start_date ? -1 : 1))[0] ?? null;
  const carry = { locked: firstWith('locked'), closing: firstWith('closing') };
  const rows = await qc('SELECT line_no, ledger_id, debit, credit FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [v.id]);
  const ledgerIds = [...new Set(rows.map(r => r.ledger_id))];
  const ledgers = new Map(ledgerIds.length ? (await qc(
    'SELECT id, name, group_id, active, manual_entry FROM ga_ledgers WHERE id = ANY($1::int[]) ORDER BY id FOR SHARE',
    [ledgerIds])).map(l => [l.id, l]) : []);
  const kinds = rows.length ? await gaGroupKinds(qc, v.book_id) : new Map();
  const lines = rows.map(r => {
    const ledger = ledgers.get(r.ledger_id);
    return {
      line_no: r.line_no, name: ledger.name, active: ledger.active, manual_entry: ledger.manual_entry,
      debit_paise: gaToPaise(r.debit), credit_paise: gaToPaise(r.credit), is_bank_cash: kinds.get(ledger.group_id)?.is_bank_cash === true,
    };
  });
  const original = v.reversal_of_id == null ? null
    : await oc('SELECT id, book_id, voucher_type, status, reversed_by_id FROM ga_vouchers WHERE id = $1', [v.reversal_of_id]);
  // A re-entry (gaReverseReplace) and the entry it replaces: read without a lock. A reversal never comes off, so an entry seen
  // reversed stays reversed; one seen unreversed while its reversal posts is refused here, and the re-entry is sent again.
  const replaced = v.replaces_voucher_id == null ? null
    : await oc('SELECT id, number, reversed_by_id FROM ga_vouchers WHERE id = $1', [v.replaces_voucher_id]);
  return { month, carry, lines, original, replaced };
}

// The status a posting is judged by: the strictest of its own month's and of every month after it, which it is carried into
// (rulings R73 and R70). This is what decides whether an Approver is needed (gaNeedsApproval's period_status).
const gaStatusFor = ({ month, carry }) => (carry.locked ? 'locked' : carry.closing ? 'closing' : month.status);

// The refusal for a month, `held`, that an entry dated in `month` may not be posted into or carried into: the month itself, or
// a later one (ruling R73), which for the Opening voucher and its reversal is a month the opening carries into (ruling R70).
function gaHeldBy(held, month, opening) {
  if (held.status === 'locked') {
    if (held.id === month.id) return gaError(409, 'GA_PERIOD_LOCKED', `${month.label} is locked. Nothing more can be posted to it.`);
    return gaError(409, 'GA_PERIOD_LOCKED', opening
      ? `${held.label} is locked. Nothing more can be posted to it, and the opening carries into it, so the opening can't change until it is unlocked.`
      : `${held.label} is locked. Nothing more can be posted to it, and an entry in ${month.label} carries into it, so ${month.label} can't take `
        + `new entries until ${held.label} is unlocked.`);
  }
  if (held.id === month.id) {
    return gaError(409, 'GA_PERIOD_CLOSING', `${month.label} is closing. Only an entry an Approver has approved can be posted to it.`);
  }
  return gaError(409, 'GA_PERIOD_CLOSING', opening
    ? `${held.label} is closing, and the opening carries into it. Only an entry an Approver has approved can change the opening.`
    : `${held.label} is closing, and an entry in ${month.label} carries into it. Only an entry an Approver has approved can be posted to ${month.label}.`);
}

// Why the voucher may not post into its month now, as the refusal to throw, or null. The database's own hard stops
// said first and in plain words, in the database's order where it has one (spec §7.2: H11 the reversal, H5 the
// month, H6 the ledgers, H1 the balance), and the two rules only the app keeps: the Opening voucher's date (ruling
// R12) and each type's shape (spec §6.5). The database checks again at COMMIT. `approved`: an Approver has passed
// it, which a closing month asks of everything, and a closing month that an entry is carried into asks of it (rulings R73, R70).
// A re-entry (design §8.0 item 7) posts only once the entry it replaces is reversed, so the books never hold both: while that
// reversal waits for an Approver, the re-entry waits too (409 GA_NOT_POSTED, naming it).
function gaPostingProblem({ v, book }, { month, carry, lines, original, replaced }, { approved }) {
  const isReversal = v.reversal_of_id != null;
  if (isReversal) {
    if (!original || original.id === v.id || original.book_id !== v.book_id || original.status !== 'posted') {
      return gaError(409, 'GA_BAD_REVERSAL');
    }
    if (original.reversed_by_id != null) return gaError(409, 'GA_ALREADY_REVERSED');
  }
  if (replaced && replaced.reversed_by_id == null) {
    return gaError(409, 'GA_NOT_POSTED', `This entry re-enters ${replaced.number}, whose reversal has not posted yet. It can be submitted once `
      + 'that reversal has posted, so the books never hold both.');
  }
  if (v.voucher_type === 'opening') {
    const day = gaDayBefore(book.books_begin);
    if (v.voucher_date !== day) {
      return gaError(409, 'GA_BAD_DATE', `The Opening voucher is dated ${day}, the day before the books begin. This one is dated ${v.voucher_date}.`);
    }
  }
  // Before the books begin, only the Opening voucher and its reversal. Said first: a typed entry dated there is told so, whatever
  // the months after it hold.
  const opening = v.voucher_type === 'opening' || original?.voucher_type === 'opening';
  if (month.status === 'before_books' && !opening) {
    return gaError(409, 'GA_BEFORE_BOOKS',
      `${month.label} comes before the books begin on ${book.books_begin}. Only the Opening voucher, or a reversal of it, can be dated there.`);
  }
  // Rulings R73 and R70: the strictest of the voucher's month and every month after it. Locked refuses it, the first by date named;
  // closing asks for an Approver, as of the month's own entries.
  if (carry.locked) return gaHeldBy(carry.locked, month, opening);
  if (carry.closing && !approved) return gaHeldBy(carry.closing, month, opening);
  // A reversal mirrors history, so it may use a ledger switched off since. A system-only ledger takes the ERP's own
  // postings, the Opening voucher and reversals, and nothing typed.
  const off = isReversal ? null : lines.find(line => !line.active);
  if (off) return gaLedgerOff(`Line ${off.line_no}`, off.name);
  const systemOnly = v.source_type == null && v.voucher_type !== 'opening' && !isReversal ? lines.find(line => !line.manual_entry) : null;
  if (systemOnly) return gaLedgerSystemOnly(`Line ${systemOnly.line_no}`, systemOnly.name);
  const balance = gaBalanceProblem(lines);
  if (balance) return gaError(409, balance.code, balance.message);
  const shape = gaShapeProblem(v.voucher_type, lines, { isReversal });
  if (shape) return gaError(409, shape.code, shape.message);
  return null;
}

// The number an imported Tally invoice was issued with (ga_vouchers.issued_number), as it posts: kept, unless a voucher of the books (any
// book: a voucher number is used once across them) carries it already, capitals and small letters alike — then 409 GA_NUMBER_TAKEN,
// naming that voucher. The import checks this before it makes the draft (ga-migration.js NUMBER_TAKEN); this is the last word, for an
// invoice General Accounting numbered in between.
async function gaKeptNumber(oc, v) {
  const held = await oc(
    `SELECT h.number, h.voucher_type, h.voucher_date, b.code AS book_code FROM ga_vouchers h JOIN ga_books b ON b.id = h.book_id
      WHERE upper(h.number) = upper($1) AND h.id <> $2
      LIMIT 1`, [v.issued_number, v.id]);
  if (held) {
    throw gaError(409, 'GA_NUMBER_TAKEN', `${v.issued_number} is already ${held.number}, a ${GA_VOUCHER_TYPES[held.voucher_type]?.label.toLowerCase() ?? held.voucher_type} `
      + `of ${held.voucher_date} in book ${held.book_code}: two documents can't share a number. Cancel one of them where it was made.`, { field: 'number' });
  }
  return v.issued_number;
}

// Post a voucher that gaVoucherCtx locked in THIS transaction (`ctx` is what it returned), in the name of `actor`
// (spec §7.4). `approvedBy` is the Approver who passed it ({ id, name }), and `selfApproved` says that Approver made
// it. Only a draft or a submitted voucher posts (409 GA_NOT_DRAFT otherwise). It is checked, its number minted, and
// it is posted. A reversal is posted FIRST and only then marks the entry it reverses, setting reversed_by_id and
// nothing else, not even updated_at: the database lets a posted entry change in that one way, to name its own posted
// reversal (H3), and proves the pair at COMMIT (H11). Zero rows marked means another reversal got there first: 409
// GA_ALREADY_REVERSED. Appends the `post` audit row, then calls the post hook in this same transaction (ga-post-hooks.js,
// design §8.0 item 6): gaAfterReverse with the original's id for a reversal, gaAfterPost with the voucher and its lines for
// anything else; whatever a hook writes commits with the posting, and a hook that throws refuses it. Returns the voucher as posted.
// `source` is what the post row of the audit log says made it (ga-audit.js GA_AUDIT_SOURCES): 'ui' for a person's press, 'import'
// for a Tally or spreadsheet commit (the migration slice), whatever the caller that posts on someone's behalf is.
export async function gaPostLocked(qc, oc, ctx, actor, { approvedBy = null, selfApproved = false, source = 'ui' } = {}) {
  const by = gaActing(actor);
  const approver = approvedBy == null ? null : gaActing(approvedBy);
  const { v } = ctx;
  if (v.status !== 'draft' && v.status !== 'submitted') throw gaError(409, 'GA_NOT_DRAFT');
  const facts = await gaPostingFacts(qc, oc, ctx);
  const problem = gaPostingProblem(ctx, facts, { approved: approver != null });
  if (problem) throw problem;

  // The number (master design row B4, ga-numbering.js; design 2026-11-21-ga-own-invoicing §8.11): an imported Tally invoice keeps the
  // number it was issued with (gaKeptNumber); any other import (GA_IMPORT_SOURCES) takes the default, never a series set in Setup ›
  // Numbering, its own number kept as its reference; anything else the book's own series for the type and year where one is set, else
  // the default, CI-SV-2627-0001, exactly as before. Each under the series key gaVoucherCtx locked; a GST document's number past 16
  // characters is refused before it is written (CGST Rules r.46(b), r.53(1A)(c)).
  const series = GA_IMPORT_SOURCES.includes(v.source_type) ? null : await gaSeriesFor(oc, ctx);
  const number = v.issued_number ? await gaKeptNumber(oc, v)
    : series ? await gaMintFromSeries(oc, ctx, series) : await nextNumber(ctx.prefix, 'ga_vouchers', 'number', oc);
  gaCheckGstNumber(v.voucher_type, number);
  const after = await oc(
    `UPDATE ga_vouchers SET status = 'posted', number = $2, period_id = $3, posted_by_id = $4, posted_by = $5, posted_at = now(),
            approved_by_id = $6::int, approved_by = $7::text, approved_at = CASE WHEN $6::int IS NULL THEN NULL ELSE now() END,
            self_approved = $8, updated_at = now()
      WHERE id = $1 RETURNING ${gaCols()}`,
    [v.id, number, facts.month.id, by.id, by.name, approver ? approver.id : null, approver ? approver.name : null, selfApproved === true]);
  if (v.reversal_of_id != null) {
    const marked = await oc('UPDATE ga_vouchers SET reversed_by_id = $1 WHERE id = $2 AND reversed_by_id IS NULL RETURNING id', [v.id, v.reversal_of_id]);
    if (!marked) throw gaError(409, 'GA_ALREADY_REVERSED');
  }
  const lines = await gaLinesOf(qc, v.id);
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'voucher', entityId: v.id, action: 'post', userId: by.id, userName: by.name,
    before: gaSnapshot(v, lines), after: gaSnapshot(after, lines), source,
  });
  const posted = gaVoucherOut(after);
  if (v.reversal_of_id != null) await gaAfterReverse(qc, oc, v.reversal_of_id, posted, actor);
  else await gaAfterPost(qc, oc, posted, lines, actor);
  return posted;
}

// Whether the book already holds an Opening voucher, as the refusal to throw (409 GA_OPENING_EXISTS), or null: the ONE check, for
// the two doors an opening comes in by, a build from the Tally import (gaBuildOpening, `doing: 'build'`) and the submit of an
// Opening draft (gaSubmitVoucher, `doing: 'submit'`: a rejected one sent again, final review M-5). An Opening voucher holds the
// book while it waits for approval, and once posted until a reversal of it posts dated on its own day (rulings R37 and R42): one
// reversed only from a later date is still the books' opening until then, and a second one would double every balance meanwhile.
// `except` is the voucher being submitted, never counted against itself. The caller holds the book's Opening number series
// (CI-OB-2627-): every way in takes it first, so two can never both pass this. `day` is the opening's date, for the sentence.
export async function gaLiveOpeningProblem(oc, bookId, day, { except = null, doing }) {
  const live = await oc(
    `SELECT o.status, o.number FROM ga_vouchers o
      WHERE o.book_id = $1 AND o.voucher_type = 'opening' AND o.id IS DISTINCT FROM $2::int
        AND (o.status = 'submitted'
             OR (o.status = 'posted' AND NOT EXISTS (SELECT 1 FROM ga_vouchers r
                                                      WHERE r.id = o.reversed_by_id AND r.status = 'posted' AND r.voucher_date = o.voucher_date)))
      ORDER BY (o.status = 'posted') DESC, o.id LIMIT 1`, [bookId, except]);
  if (live?.status === 'posted') {
    return gaError(409, 'GA_OPENING_EXISTS', `This book's Opening voucher is ${live.number}, which still holds its balances as at ${day}. `
      + `Reverse it, as at that date, before ${doing === 'submit' ? 'sending another' : 'building another'}.`);
  }
  if (live) {
    return gaError(409, 'GA_OPENING_EXISTS', "This book's Opening voucher is waiting for approval. The MD approves or rejects it before "
      + `another is ${doing === 'submit' ? 'sent' : 'built'}.`);
  }
  return null;
}

// How a bell names a voucher: its book, what it is and how much. "CI Journal ₹2,500.00", "DP Reversal ₹30.00".
const gaBellName = (bookCode, v, totalPaise) =>
  `${bookCode} ${v.reversal_of_id != null ? 'Reversal' : GA_VOUCHER_TYPES[v.voucher_type].label} ${gaFormatINR(totalPaise)}`;

// The "waiting for approval" bells an entry rang (ga_approval), answered (final wave item 7). Once one Approver approves or
// rejects it, it waits for nobody, so no Approver who was told is left told: the plant's own flow does the same for an answered
// ask (routes/notifications.js). Only this entry's bells of that kind, and only read_at, the table's one mutable field; a bell
// rung again by a later submit is a new row, unread. The transaction's qc: the bells are answered with the decision, or not at all.
const gaAnswerApprovalBells = (qc, voucherId) => qc(
  `UPDATE notifications SET read_at = now()
    WHERE kind = 'ga_approval' AND ref_table = 'ga_vouchers' AND ref_id = $1 AND read_at IS NULL`, [voucherId]);

// Submit a draft (spec §7.1, §7.3): its maker's only (403 GA_NOT_MAKER), and a draft only (409 GA_NOT_DRAFT). An
// entry that could never post is refused here, before anything changes, so it never waits in anyone's queue:
// unbalanced or the wrong shape, a locked month, a month before the books begin (but for the Opening voucher or its
// reversal), a ledger switched off since it was saved, and a locked month after its own, which it would be carried into (rulings
// R73 and R70). A closing month is no refusal here: it is what makes an entry need an Approver, and so is a closing month after
// its own. Then the book's rule for the entry (its type's, or 'reversal' for a reversal) and the strictest of those months say
// whether it needs approval:
//   • it does not, and the maker may enter vouchers: it posts now, unapproved;
//   • it does, and the maker is an Approver of the book: it posts now, approved by its maker (self_approved);
//   • otherwise it waits, `submitted`, and the book's other Approvers are told (ga_approval).
export async function gaSubmitVoucher(qc, oc, id, actor, { source = 'ui' } = {}) {
  const by = gaActing(actor);
  const ctx = await gaVoucherCtx(qc, oc, id);
  const { v, book } = ctx;
  if (v.created_by_id !== by.id) throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry can submit it.');
  if (v.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT');
  // An Opening draft sent back and sent again must find the book as a build would (final review M-5): one opening at a time.
  if (v.voucher_type === 'opening') {
    const held = await gaLiveOpeningProblem(oc, v.book_id, v.voucher_date, { except: v.id, doing: 'submit' });
    if (held) throw held;
  }
  const facts = await gaPostingFacts(qc, oc, ctx);
  const problem = gaPostingProblem(ctx, facts, { approved: true });
  if (problem) throw problem;

  // The money that moves is the debits of the lines, in paise. A book with no rule for the entry asks an Approver.
  const totalPaise = facts.lines.reduce((sum, line) => sum + line.debit_paise, 0);
  const rule = await oc('SELECT mode, limit_amount FROM ga_approval_rules WHERE book_id = $1 AND rule_key = $2',
    [v.book_id, v.reversal_of_id != null ? 'reversal' : v.voucher_type]);
  const needs = gaNeedsApproval({
    mode: rule ? rule.mode : 'always',
    limit_paise: rule?.limit_amount == null ? null : gaToPaise(rule.limit_amount),
    total_paise: totalPaise,
    period_status: gaStatusFor(facts),
  });
  if (needs ? gaCan(actor.roles, 'approve') : gaCan(actor.roles, 'enter')) {
    return gaPostLocked(qc, oc, ctx, actor, { approvedBy: needs ? actor : null, selfApproved: needs, source });
  }

  const after = await oc(
    `UPDATE ga_vouchers SET status = 'submitted', submitted_by_id = $2, submitted_by = $3, submitted_at = now(), updated_at = now()
      WHERE id = $1 RETURNING ${gaCols()}`, [v.id, by.id, by.name]);
  const lines = await gaLinesOf(qc, v.id);
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'voucher', entityId: v.id, action: 'submit', userId: by.id, userName: by.name,
    before: gaSnapshot(v, lines), after: gaSnapshot(after, lines), source,
  });
  const approvers = (await gaApproverIds(v.book_id, qc)).filter(userId => userId !== by.id);
  await notify(approvers, {
    kind: 'ga_approval', title: 'General Accounting entry waiting for approval', body: `${gaBellName(book.code, v, totalPaise)} — ${by.name}`,
    link: `/general-accounting/vouchers?tab=approvals&voucher=${v.id}`, refTable: 'ga_vouchers', refId: v.id,
  }, qc);
  return gaVoucherOut(after);
}

// Approve a waiting entry (spec §7.1, §8.2): an Approver of its book (403 GA_FORBIDDEN otherwise; the route asked
// first), who did not make it (403 GA_OWN_VOUCHER), while it is submitted (409 GA_NOT_SUBMITTED: a second approve
// finds it posted). The approval goes in the log first (spec §8.3 lists approve and post apart: the approval is the
// decision, and the `post` row after it holds what changed), then the entry posts in the Approver's name, every Approver's
// bell for it is answered (gaAnswerApprovalBells), and its maker is told (ga_decision).
export async function gaApproveVoucher(qc, oc, id, actor) {
  const by = gaActing(actor);
  if (!gaCan(actor.roles, 'approve')) throw gaError(403, 'GA_FORBIDDEN');
  const ctx = await gaVoucherCtx(qc, oc, id);
  const { v } = ctx;
  if (v.status !== 'submitted') throw gaError(409, 'GA_NOT_SUBMITTED');
  if (v.created_by_id === by.id) throw gaError(403, 'GA_OWN_VOUCHER');
  await gaAudit(qc, { bookId: v.book_id, entity: 'voucher', entityId: v.id, action: 'approve', userId: by.id, userName: by.name });
  const posted = await gaPostLocked(qc, oc, ctx, actor, { approvedBy: actor });
  await gaAnswerApprovalBells(qc, v.id);
  await notify([v.created_by_id], {
    kind: 'ga_decision', title: 'Your General Accounting entry was approved', body: posted.number,
    link: `/general-accounting/vouchers?voucher=${v.id}`, refTable: 'ga_vouchers', refId: v.id,
  }, qc);
  return posted;
}

// Reject a waiting entry (spec §7.1): an Approver of its book, with a reason. It goes back to its maker as a draft,
// carrying the reason (last_rejected_*), every Approver's bell for it is answered (gaAnswerApprovalBells), and the maker
// is told why (ga_decision). It mints nothing, so it locks the voucher and nothing else of the books. The reason is
// checked as text before the lock (400 GA_BAD_INPUT); whether the entry is waiting (409 GA_NOT_SUBMITTED) is judged
// before whether a reason was given (400 GA_REASON_REQUIRED).
export async function gaRejectVoucher(qc, oc, id, actor, reason) {
  const by = gaActing(actor);
  if (!gaCan(actor.roles, 'approve')) throw gaError(403, 'GA_FORBIDDEN');
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);

  const before = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [voucherId]);
  if (!before) throw gaMissing();
  if (before.status !== 'submitted') throw gaError(409, 'GA_NOT_SUBMITTED');
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the entry is rejected: the reason goes back to the person who made it.');

  const lines = await gaLinesOf(qc, voucherId);
  const after = await oc(
    `UPDATE ga_vouchers SET status = 'draft', last_rejected_by = $2, last_rejected_at = now(), last_reject_reason = $3, updated_at = now()
      WHERE id = $1 RETURNING ${gaCols()}`, [voucherId, by.name, why]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'voucher', entityId: voucherId, action: 'reject', userId: by.id, userName: by.name, reason: why,
    before: gaSnapshot(before, lines), after: gaSnapshot(after, lines),
  });
  await gaAnswerApprovalBells(qc, voucherId);
  const book = await oc('SELECT code FROM ga_books WHERE id = $1', [before.book_id]);
  await notify([before.created_by_id].filter(userId => userId !== by.id), {
    kind: 'ga_decision', title: 'Your General Accounting entry was rejected', body: `${gaBellName(book.code, before, gaToPaise(before.total))} — ${why}`,
    link: `/general-accounting/vouchers?tab=drafts&voucher=${voucherId}`, refTable: 'ga_vouchers', refId: voucherId,
  }, qc);
  return gaVoucherOut(after);
}

// ── Reversal (spec §7.5) ─────────────────────────────────────────────────────────────────────

// A value left out: absent, null, or blank text.
const gaBlank = value => value == null || (typeof value === 'string' && value.trim() === '');

// Why a voucher can't be reversed now, as the refusal to throw, or null: it isn't posted; it is reversed already; it is
// the reversal of an Opening voucher, which is never reversed (ruling R45); or a reversal of it is on its way, a draft or
// waiting for approval (the database allows one live reversal of a voucher at a time). Asked of the unlocked read, so a request that cannot succeed is refused before it locks anything, and again of
// the locked one, where the answer is final: every way into a reversal of this voucher, or into marking it, waits for
// that lock. A posted voucher never stops being posted, and a mark never comes off (H3).
const GA_NOT_POSTED_AS = { draft: 'is still a draft', submitted: 'is waiting for approval', discarded: 'was discarded' };
async function gaReversalProblem(oc, v) {
  if (v.status !== 'posted') {
    const state = Object.hasOwn(GA_NOT_POSTED_AS, v.status) ? GA_NOT_POSTED_AS[v.status] : `is ${v.status}`;
    return gaError(409, 'GA_NOT_POSTED', `Only a posted entry can be reversed, and this one ${state}.`);
  }
  if (v.reversed_by_id != null) {
    const rev = await oc('SELECT number FROM ga_vouchers WHERE id = $1', [v.reversed_by_id]);
    return gaError(409, 'GA_ALREADY_REVERSED', `${v.number} has already been reversed, by ${rev.number}.`);
  }
  // Ruling R45: the reversal of an Opening voucher is never reversed itself, which would put the opening back in the
  // books beside whatever was built in its place. The database refuses it too, at COMMIT.
  if (v.reversal_of_id != null && (await oc('SELECT voucher_type FROM ga_vouchers WHERE id = $1', [v.reversal_of_id]))?.voucher_type === 'opening') {
    return gaError(409, 'GA_BAD_REVERSAL', 'This reversed the Opening voucher, and it is never reversed itself: that would put the opening back '
      + 'in the books beside whatever replaced it. Build a new opening from the Tally import instead.');
  }
  const coming = await oc(
    `SELECT status, created_by FROM ga_vouchers WHERE reversal_of_id = $1 AND status IN ('draft', 'submitted') ORDER BY id LIMIT 1`, [v.id]);
  if (coming?.status === 'submitted') return gaError(409, 'GA_ALREADY_REVERSED', `A reversal of ${v.number} is already waiting for approval.`);
  if (coming) {
    return gaError(409, 'GA_ALREADY_REVERSED',
      `A reversal of ${v.number} is already drafted by ${coming.created_by}. It has to be submitted or discarded first.`);
  }
  return null;
}

// Reverse a posted entry. A posted entry is never changed: it is undone by a reversal, a journal that mirrors every one
// of its lines with the debit and the credit swapped (the same ledgers, line narrations and bill details), carries its
// total, and says why in its narration, "Reversal of CI-RV-2627-0012 — <reason>". It is dated by whoever asks for it,
// today when they don't say. Both entries stay in the books, so every ledger the original touched nets to zero from the
// reversal's date on.
//
// A reversal is submitted the moment it is made, the way any entry is (gaSubmitVoucher), under the book's `reversal`
// rule (spec §7.3). By default that rule is always: an Approver's reversal posts at once, self-approved, and an
// accountant's waits for an Approver, who is told. Posting it marks the original reversed (gaPostLocked), in the same
// transaction, and the database proves the pair at COMMIT (H11): the original posted and marked reversed by this one,
// every line mirrored.
//
// ONE transaction, the route's, in the order every transaction that may post keeps (spec §7.4; rulings R15, R27):
//   1. Unlocked reads: the entry, and whether it can be reversed at all; then where the reversal falls, its month and so
//      its number series (CI-JV-2627-). No month holds the date: 409 GA_NO_PERIOD.
//   2. The series' lock, then the entry FOR UPDATE, read again. Two people reversing one entry meet at the series, or,
//      when they date it in two financial years, at the entry; whichever goes second finds it reversed, or a reversal of
//      it on its way, and is refused. Neither holds a row the other waits for. An approval of a waiting reversal takes the
//      same order: its series, then the reversal, then (marking it) the entry.
//   3. The reversal, a draft made by the asker, and its lines, both copied in SQL, NUMERIC to NUMERIC: no amount passes
//      through a float.
//   4. gaSubmitVoucher on it. gaVoucherCtx locks it (and the series again, which this transaction holds already: a
//      no-op), and it posts or it waits, as above. A month that is locked, or that comes before the books begin (unless
//      the original is the Opening voucher), refuses it there, before anything is minted.
//   5. The log: `create` on the reversal, then its `post` or `submit` (gaSubmitVoucher's), then `reverse` on the
//      original, with the reason, the original as it was and as it now stands (marked reversed, when the reversal posted).
//
// Refusals, in the order they are judged. The id (404). The date: a real day, or nothing for today (400 GA_BAD_DATE);
// the reason as text (400 GA_BAD_INPUT). Then the entry: not posted (409 GA_NOT_POSTED); reversed already, or a reversal
// of it on its way (409 GA_ALREADY_REVERSED, the code the database gives a second live reversal too); the reversal of an
// Opening voucher, which is never reversed itself (409 GA_BAD_REVERSAL, ruling R45). Then whether a
// reason was given at all (400 GA_REASON_REQUIRED): as with a rejection, the entry's state is judged before the reason.
// Then the date against the entry: never before it (409 GA_BAD_DATE). A reversal dated before what it reverses would
// undo something that had not happened yet, and every report dated between the two would be wrong. Last, the month, as
// for any posting.
// The Opening voucher is the exception to "today when none is given" (ruling R42): it is reversed as at its own date,
// the day before the books begin, which is the date it gets when none is given, and any other date is refused (409
// GA_BAD_DATE). Reversed later, it would stay in the books until then, beside the opening built in its place, and every
// balance as at its date would count the opening twice. The database refuses such a reversal too, at COMMIT.
export async function gaReverseVoucher(qc, oc, id, actor, { date, reason } = {}) {
  const by = gaActing(actor);
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();
  const asked = gaBlank(date) ? null : gaVoucherDate(date, 'date');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);

  const seen = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1`, [voucherId]);
  if (!seen) throw gaMissing();
  let problem = await gaReversalProblem(oc, seen);
  if (problem) throw problem;
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', "Say why the entry is reversed: the reason goes into the reversal's narration.");
  const opening = seen.voucher_type === 'opening';
  if (opening && asked !== null && asked !== seen.voucher_date) {
    throw gaError(409, 'GA_BAD_DATE', `The Opening voucher is reversed as at its own date, ${seen.voucher_date}, so the books never hold `
      + 'two openings at once. Leave the date out, or give that one.', { field: 'date' });
  }
  const day = opening ? seen.voucher_date : asked ?? plantDateStr();
  if (day < seen.voucher_date) {
    throw gaError(409, 'GA_BAD_DATE',
      `A reversal can't be dated before the entry it reverses: ${seen.number} is dated ${seen.voucher_date}.`, { field: 'date' });
  }
  const place = await gaPlaceOf(oc, { book_id: seen.book_id, voucher_type: 'journal', voucher_date: day });

  await lockDocNumber(place.prefix, oc);
  const orig = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1 FOR UPDATE`, [voucherId]);
  problem = await gaReversalProblem(oc, orig);
  if (problem) throw problem;

  const made = await oc(
    `INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, narration, total, reversal_of_id, created_by_id, created_by)
     SELECT o.book_id, 'journal', $2, $3, o.total, o.id, $4, $5 FROM ga_vouchers o WHERE o.id = $1
     RETURNING ${gaCols()}`,
    [orig.id, day, `Reversal of ${orig.number} — ${why}`, by.id, by.name]);
  await qc(
    `INSERT INTO ga_voucher_lines (voucher_id, book_id, line_no, ledger_id, debit, credit, narration, bill_ref, bill_date, due_date, dims)
     SELECT $1, l.book_id, l.line_no, l.ledger_id, l.credit, l.debit, l.narration, l.bill_ref, l.bill_date, l.due_date, l.dims
       FROM ga_voucher_lines l WHERE l.voucher_id = $2 ORDER BY l.line_no`, [made.id, orig.id]);
  await gaAudit(qc, {
    bookId: made.book_id, entity: 'voucher', entityId: made.id, action: 'create', userId: by.id, userName: by.name,
    after: gaSnapshot(made, await gaLinesOf(qc, made.id)),
  });

  const reversal = await gaSubmitVoucher(qc, oc, made.id, actor);

  const lines = await gaLinesOf(qc, orig.id);
  const after = await oc(`SELECT ${gaCols()} FROM ga_vouchers WHERE id = $1`, [orig.id]);
  await gaAudit(qc, {
    bookId: orig.book_id, entity: 'voucher', entityId: orig.id, action: 'reverse', userId: by.id, userName: by.name, reason: why,
    before: gaSnapshot(orig, lines), after: gaSnapshot(after, lines),
  });
  return reversal;
}

// Reverse and re-enter (design 2026-11-20 §8.0 item 7): the way a posted entry is corrected. ONE transaction, the route's:
//   1. the entry is reversed through gaReverseVoucher, its every rule and refusal included (posted, not reversed already, no
//      reversal on its way, a reason, a date not before the entry, the month); the reversal posts now or waits for an Approver
//      under the book's reversal rule, as any reversal does;
//   2. a draft COPY of the entry is made with gaCreateTaxedDraft, in the asker's name: the same type, date, narration and
//      reference, every line with its bill details and dimensions, every tax row, its party, its allocation plan, its source
//      (an ERP document stays posted once: the copy now stands for it) and its documents, and replaces_voucher_id naming the
//      entry. The asker corrects the copy and submits it; it posts only once the reversal has (gaPostingProblem);
//   3. the log: the reversal's rows (gaReverseVoucher's), the copy's `create`, and `reenter` on the entry, with the reason and
//      the ids of the reversal and the copy.
// Refused before anything else: the Opening voucher, which is rebuilt from the Tally import, and a reversal, which is never
// re-entered (re-enter the entry it reversed). An entry posted from an ERP document has that document's source lock taken
// FIRST (gaLockSource), ahead of the number series gaReverseVoucher takes, which is the lock order every source write keeps.
// A copy that cannot be made (a ledger switched off since, say) refuses the whole request and nothing is reversed: correct the
// entry by Reverse, then key the new one. Answers { reversal, replacement }: the reversal as gaSubmitVoucher left it, and the
// copy as gaCreateTaxedDraft answers it (with its `warnings`).
export async function gaReverseReplace(qc, oc, id, actor, { date, reason } = {}) {
  const by = gaActing(actor);
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();
  const seen = await oc(`SELECT ${gaCols()}, source_fingerprint FROM ga_vouchers WHERE id = $1`, [voucherId]);
  if (!seen) throw gaMissing();
  if (seen.voucher_type === 'opening') {
    throw gaError(409, 'GA_BAD_INPUT', 'The Opening voucher is rebuilt from the Tally import, not re-entered. Reverse it, then build a new opening.');
  }
  if (seen.reversal_of_id != null) {
    throw gaError(409, 'GA_BAD_INPUT', 'This entry is a reversal, and a reversal is not re-entered: re-enter the entry it reversed instead.');
  }
  if (seen.source_type === GA_ASSETS_SOURCE) {
    throw gaError(409, 'GA_BAD_INPUT', 'This journal was made by the fixed-asset register. Reverse it, then run the depreciation or record the disposal again there.');
  }
  await gaLockSource(oc, seen.book_id, seen);

  const reversal = await gaReverseVoucher(qc, oc, voucherId, actor, { date, reason });

  const lines = await gaLinesOf(qc, voucherId);
  const taxes = (await qc(`SELECT ${GA_TAX_COLS} FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [voucherId])).map(gaTaxOut);
  const documentIds = (await qc(
    `SELECT document_id FROM ga_links WHERE book_id = $1 AND entity = 'voucher' AND entity_id = $2 ORDER BY document_id`,
    [seen.book_id, voucherId])).map(r => r.document_id);
  const replacement = await gaCreateTaxedDraft(qc, oc, {
    book_id: seen.book_id, voucher_type: seen.voucher_type, voucher_date: seen.voucher_date, narration: seen.narration, reference: seen.reference,
    lines: lines.map(({ line_no, ...line }) => line),
    taxes: taxes.map(({ id: taxId, ...tax }) => tax),
    party_ledger_id: seen.party_ledger_id, allocation_plan: seen.allocation_plan,
    source_type: seen.source_type, source_id: seen.source_id, source_key: seen.source_key, source_fingerprint: seen.source_fingerprint,
    document_ids: documentIds, replaces_voucher_id: voucherId,
  }, actor);

  await gaAudit(qc, {
    bookId: seen.book_id, entity: 'voucher', entityId: voucherId, action: 'reenter', userId: by.id, userName: by.name,
    reason: gaOptionalText(reason, 'reason', GA_REASON_MAX), after: { reversal_id: reversal.id, replacement_id: replacement.id },
  });
  return { reversal, replacement };
}

// ── Who may do what ──────────────────────────────────────────────────────────────────────────

// What a login may do with a voucher right now, as the screen offers it. PURE: the voucher's status, who made it
// and how it stands, and the login's roles on the voucher's book. The server refuses what is not offered here
// whatever the screen shows (the routes and the functions check it again); this only keeps the buttons honest.
//   edit, submit   its maker, while it is a draft, holding the right to enter vouchers; never edit an Opening
//                  voucher or a reversal, which the app builds (ruling R24)
//   discard        the same, or a General Accounting Admin, while it is a draft
//   approve        an Approver other than its maker, while it is submitted
//   reject         an Approver, while it is submitted
//   reverse        anyone who may enter vouchers, once it is posted and not yet reversed, while no reversal of it is on
//                  its way (`pending_reversal_id`, which gaVoucherView reads: a draft, or waiting for approval), unless
//                  it is the reversal of an Opening voucher (`reversal_of_type`, which gaVoucherView reads too: ruling R45)
//   reverse_replace  reverse and re-enter (gaReverseReplace): whenever reverse is offered, except for the Opening voucher,
//                  which is rebuilt from the Tally import, a reversal, which is never re-entered, and a fixed-asset journal,
//                  which its register makes again (reverse it, then run again)
// A fixed-asset journal (source_type 'assets') is one the app builds, like the Opening voucher and a reversal: never edited.
export function gaVoucherCan(voucher, userId, roles) {
  const enter = gaCan(roles, 'enter');
  const maker = voucher.created_by_id != null && voucher.created_by_id === userId;
  const draft = voucher.status === 'draft';
  const submitted = voucher.status === 'submitted';
  const built = voucher.voucher_type === 'opening' || voucher.reversal_of_id != null || voucher.source_type === GA_ASSETS_SOURCE;
  const reverse = voucher.status === 'posted' && voucher.reversed_by_id == null && voucher.pending_reversal_id == null && enter
    && voucher.reversal_of_type !== 'opening';
  return {
    edit: draft && maker && enter && !built,
    submit: draft && maker && enter,
    discard: draft && ((maker && enter) || gaCan(roles, 'admin')),
    approve: submitted && gaCan(roles, 'approve') && !maker,
    reject: submitted && gaCan(roles, 'approve'),
    reverse,
    reverse_replace: reverse && !built,
  };
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────

// The voucher a route names, and the book it lives in, for the routes that name the voucher and not the book
// (the path has only its id). A pool read, made BEFORE the route's transaction. A voucher the caller cannot see,
// whether it does not exist or lives in a book the caller holds no view on, is GA_NOT_FOUND, one answer for
// both, so a refusal never says whether a voucher is there (gaSeenBookOf, which answers for an import the same way).
// What the caller may do with a voucher they can see is gaRequire's to say next, for the book this returns.
export async function gaVoucherBookOf(req) {
  const id = gaIdOf(req.params?.id);
  return { id, bookId: await gaSeenBookOf('voucher', id, req) };
}

// One voucher for its screen: the voucher (with the numbers of the vouchers it reverses and is reversed by, and
// pending_reversal_id, a reversal of it on its way: a draft or waiting for approval, which holds it until it is decided
// or discarded; and the reverse-and-re-enter trail both ways, `replaces` and `replaced_by`, each { id, number, status } or
// null), its lines with their ledgers' names and their dimensions, its tax rows (money in paise), its history from the audit
// log, oldest first, and what this login may do with it. A pool read. The history is the timeline (who, what, when, why); the
// log screen has the before and after, and sending them with every voucher would send every edit's copy of every line.
//
// Who may see it: anyone who may view its book. A grant limited to some dimension values (design §7) sees it only when the
// route passes { scoped: 'allow' } and one of its lines is tagged with one of those values, and is offered nothing to do with
// it: every write refuses a scoped grant. A voucher the caller cannot see is GA_NOT_FOUND, the answer for one that is not there.
export async function gaVoucherView(id, req, { scoped = 'refuse' } = {}) {
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaMissing();
  const found = await one(
    `SELECT ${gaCols('v')}, v.entry_class, v.auto_reverse_on,
            ro.number AS reversal_of_number, ro.voucher_type AS reversal_of_type, rb.number AS reversed_by_number,
            rp.number AS replaces_number, rp.status AS replaces_status
       FROM ga_vouchers v
       LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
       LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
       LEFT JOIN ga_vouchers rp ON rp.id = v.replaces_voucher_id
      WHERE v.id = $1`, [voucherId]);
  let grant = null;
  if (found) {
    try { grant = await gaRequire(req, 'view', found.book_id, { scoped }); } catch (e) { if (e?.body?.code !== 'GA_FORBIDDEN') throw e; }
  }
  if (!grant) throw gaMissing();
  const limited = gaIsScoped(grant);
  if (limited) {
    const inScope = await one(
      `SELECT EXISTS (SELECT 1 FROM ga_voucher_lines l CROSS JOIN LATERAL jsonb_each_text(l.dims) d
                       WHERE l.voucher_id = $1 AND d.value = ANY($2::text[])) AS seen`,
      [voucherId, grant.scope.dimension_values.map(String)]);
    if (!inScope.seen) throw gaMissing();
  }

  const { reversal_of_number, reversal_of_type, reversed_by_number, replaces_number, replaces_status, ...row } = found;
  const pending = row.status === 'posted' && row.reversed_by_id == null
    ? await one(`SELECT id FROM ga_vouchers WHERE reversal_of_id = $1 AND status IN ('draft', 'submitted') ORDER BY id LIMIT 1`, [voucherId])
    : null;
  const pending_reversal_id = pending ? pending.id : null;
  const replacedBy = await one(
    `SELECT id, number, status FROM ga_vouchers WHERE replaces_voucher_id = $1 AND status <> 'discarded' ORDER BY id DESC LIMIT 1`, [voucherId]);
  const lines = await q(
    `SELECT l.id, l.line_no, l.ledger_id, l.debit, l.credit, l.narration, l.bill_ref, l.bill_date, l.due_date, l.dims,
            fl.name AS ledger_name, fl.code AS ledger_code,
            (SELECT b.bill_ref FROM ga_bills b WHERE b.voucher_id = l.voucher_id AND b.line_no = l.line_no ORDER BY b.id LIMIT 1) AS posted_bill_ref
       FROM ga_voucher_lines l JOIN ga_ledgers fl ON fl.id = l.ledger_id
      WHERE l.voucher_id = $1 ORDER BY l.line_no`, [voucherId]);
  const taxes = await q(`SELECT ${GA_TAX_COLS} FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [voucherId]);
  const history = await q(
    `SELECT id, action, user_id, user_name, reason, at FROM ga_audit_log
      WHERE book_id = $1 AND entity = 'voucher' AND entity_id = $2 ORDER BY id`, [found.book_id, voucherId]);
  return {
    voucher: {
      ...gaVoucherOut(row), reversal_of_number, reversed_by_number, pending_reversal_id,
      replaces: row.replaces_voucher_id == null ? null : { id: row.replaces_voucher_id, number: replaces_number, status: replaces_status },
      replaced_by: replacedBy ? { id: replacedBy.id, number: replacedBy.number, status: replacedBy.status } : null,
    },
    // posted_bill_ref: the bill this line raised (ga_bills), e.g. the voucher's number when the line's own bill_ref was left blank.
    // Display only: bill_ref stays what was entered, so a reverse-and-re-enter copies the entry, not the bill it made.
    lines: lines.map(l => ({ id: l.id, ...gaLineOut(l), ledger_name: l.ledger_name, ledger_code: l.ledger_code, posted_bill_ref: l.posted_bill_ref ?? null })),
    taxes: taxes.map(gaTaxOut),
    history,
    can: gaVoucherCan({ ...row, pending_reversal_id, reversal_of_type }, req.user?.id, limited ? [] : grant.roles),
  };
}

// An optional filter that must be one of a few words: absent or empty is no filter.
function gaChoice(value, allowed, field) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !allowed.includes(value)) throw gaBad(`${field} must be one of: ${allowed.join(', ')}.`, field);
  return value;
}

// An optional date filter: absent or empty is no filter.
function gaFilterDate(value, field) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !gaIsValidDate(value)) {
    throw gaError(400, 'GA_BAD_DATE', `${field} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  }
  return value;
}

const GA_LIST_ORDER = {
  daybook: 'v.voucher_date DESC, v.id DESC',               // newest first
  approvals: 'v.submitted_at ASC NULLS LAST, v.id ASC',    // longest waiting first
  drafts: 'v.updated_at DESC, v.id DESC',                  // last touched first
};

// The vouchers list's dimension filter (design §8.0 item 3): `dim=<dimension id>:<value id>`, once or more (each must hold),
// absent or empty for none. Answers the { "<dimension id>": <value id> } objects a line's dims must contain. PURE.
function gaDimFilters(value) {
  if (value === undefined || value === '') return [];
  const asked = Array.isArray(value) ? value : [value];
  if (asked.length > GA_DIMS_MAX) throw gaBad(`At most ${GA_DIMS_MAX} dimension filters.`, 'dim');
  return asked.map(text => {
    const m = typeof text === 'string' ? /^([0-9]{1,10}):([0-9]{1,10})$/.exec(text) : null;
    const dimensionId = m ? gaIdOf(m[1]) : null;
    const valueId = m ? gaIdOf(m[2]) : null;
    if (dimensionId == null || valueId == null) throw gaBad('dim is a dimension id and a value id, like dim=4:17.', 'dim');
    return { [String(dimensionId)]: valueId };
  });
}

// The vouchers list (spec §9.1). Always inside the books the login may see; with `book` it is that one book,
// and a login with no grant on it is refused (403), as every General Accounting route that names a book does. With no `book`
// it is every book the login may see, and a login that may see none, one with no General Accounting grant at all, is refused
// (403) the same way: spec §14, every route refuses a login with no grant.
//   view=daybook    every status but discarded (the default)
//   view=approvals  submitted vouchers, in the books where the caller is an Approver, that the caller did not make;
//                   a login that sees the books but approves nothing in them gets none (ruling R25), not a 403
//   view=drafts     the caller's own drafts
// and, narrowing any of them, from / to (inclusive voucher dates), type, status, and q: a search of the number,
// narration, reference and maker, whatever the capitals, in which % and _ are only themselves; and dim=<dimension id>:<value
// id> (gaDimFilters), the vouchers with a line tagged with that value.
// Answers { vouchers, truncated }: a day book longer than GA_LIST_MAX rows is cut there, newest first, and says so.
// With count=1 it answers { count } instead, how many vouchers the very same list holds, uncut, and no rows (ruling R72):
// the Day Book's figures and tab counts, asked on every realtime tick, are counts, and five thousand rows a tick to count
// them is what an overrun on the ERP's Vercel plan is made of. Every filter, the books, R25 and the refusals are the rows'.
// A grant limited to some dimension values (design §7) is taken only when the route passes { scoped: 'allow' }, and then lists
// only that book's vouchers with a line tagged with one of those values; it approves nothing, so its Approvals are empty.
export async function gaListVouchers(req, { scoped = 'refuse' } = {}) {
  const query = req.query ?? {};
  const view = gaChoice(query.view, GA_VIEWS, 'view') ?? 'daybook';
  const from = gaFilterDate(query.from, 'from');
  const to = gaFilterDate(query.to, 'to');
  const type = gaChoice(query.type, Object.keys(GA_VOUCHER_TYPES), 'type');
  const status = gaChoice(query.status, GA_STATUSES, 'status');
  const search = gaOptionalText(query.q, 'q', GA_SEARCH_MAX);
  const counting = gaChoice(query.count, ['1'], 'count') === '1';
  const dimFilters = gaDimFilters(query.dim);

  // The books: the one named, if the login may see it, otherwise every book it may see. Approvals are the
  // Approver's: in a named book the login sees but approves nothing in, nothing waits on it; with no book named
  // they are the books it approves in. `scopes` holds the value ids of each book the login sees only in part.
  let bookIds;
  const scopes = new Map();
  if (query.book !== undefined) {
    const bookId = gaIdOf(query.book);
    if (bookId == null) throw gaBad('book must be a book id.', 'book');
    const grant = await gaRequire(req, 'view', bookId, { scoped });
    const limited = gaIsScoped(grant);
    bookIds = view !== 'approvals' || (gaCan(grant.roles, 'approve') && !limited) ? [bookId] : [];
    if (limited) scopes.set(bookId, grant.scope.dimension_values);
  } else {
    const visible = await gaGrantsFor(req, 'view', { scoped });
    if (!visible.length) throw gaError(403, 'GA_FORBIDDEN');
    if (view === 'approvals') bookIds = await gaBookIdsFor(req, 'approve');
    else {
      bookIds = visible.map(([bookId]) => bookId);
      for (const [bookId, grant] of visible) if (gaIsScoped(grant)) scopes.set(bookId, grant.scope.dimension_values);
    }
  }
  if (!bookIds.length) return counting ? { count: 0 } : { vouchers: [], truncated: false };

  const args = [bookIds];
  const arg = value => { args.push(value); return `$${args.length}`; };
  const where = ['v.book_id = ANY($1::int[])'];
  if (scopes.size) {
    const inScope = [...scopes].map(([bookId, valueIds]) => `(v.book_id = ${arg(bookId)}::int AND EXISTS (
        SELECT 1 FROM ga_voucher_lines sl CROSS JOIN LATERAL jsonb_each_text(sl.dims) sd
         WHERE sl.voucher_id = v.id AND sd.value = ANY(${arg(valueIds.map(String))}::text[])))`);
    where.push(`(v.book_id <> ALL(${arg([...scopes.keys()])}::int[]) OR ${inScope.join(' OR ')})`);
  }
  for (const dim of dimFilters) {
    where.push(`EXISTS (SELECT 1 FROM ga_voucher_lines dl WHERE dl.voucher_id = v.id AND dl.dims @> ${arg(JSON.stringify(dim))}::jsonb)`);
  }
  if (view === 'daybook') where.push("v.status <> 'discarded'");
  else if (view === 'approvals') where.push("v.status = 'submitted'", `v.created_by_id IS DISTINCT FROM ${arg(req.user.id)}::int`);
  else where.push("v.status = 'draft'", `v.created_by_id = ${arg(req.user.id)}::int`);
  if (from) where.push(`v.voucher_date >= ${arg(from)}::text`);
  if (to) where.push(`v.voucher_date <= ${arg(to)}::text`);
  if (type) where.push(`v.voucher_type = ${arg(type)}::text`);
  if (status) where.push(`v.status = ${arg(status)}::text`);
  if (search) {
    const like = arg(`%${search.replace(/[!%_]/g, '!$&')}%`);
    where.push(`(v.number ILIKE ${like} ESCAPE '!' OR v.narration ILIKE ${like} ESCAPE '!'
              OR v.reference ILIKE ${like} ESCAPE '!' OR v.created_by ILIKE ${like} ESCAPE '!')`);
  }
  if (counting) {
    const counted = await one(`SELECT COUNT(*)::int AS count FROM ga_vouchers v WHERE ${where.join(' AND ')}`, args);
    return { count: counted.count };
  }
  const rows = await q(
    `SELECT v.id, v.book_id, v.number, v.voucher_date, v.voucher_type, v.status, v.narration, v.reference, v.total,
            v.created_by, v.created_at, v.submitted_at, v.posted_at, v.reversal_of_id, v.reversed_by_id, v.self_approved,
            v.last_reject_reason, v.source_type, v.entry_class, v.auto_reverse_on
       FROM ga_vouchers v
      WHERE ${where.join(' AND ')}
      ORDER BY ${GA_LIST_ORDER[view]}
      LIMIT ${arg(GA_LIST_MAX + 1)}`, args);
  return {
    vouchers: rows.slice(0, GA_LIST_MAX).map(gaVoucherOut),
    truncated: rows.length > GA_LIST_MAX,
  };
}
