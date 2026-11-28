// General Accounting — Integrations and automation (design 2026-11-20 §8.4; master §1 "one source of truth", §4 rows A "Operational
// integrations", A "idempotent adapters", B42, B54). The ERP's own documents reach the books here, traceably and never twice.
//
//   Sources      the adapters of server/src/ga-sources/ (sales invoices, customer receipts, purchase bills, vendor payments, GRNs, materials
//                issued, wastage, finished goods, payroll runs, salary payment batches, staff advances). A document's book is its billing
//                entity's (ga_books.billing_entity_id); a source whose documents name none is posted by ONE book's rule only.
//   Rules        one per book and source (ga_posting_rules): the ledger mapping, the default dimensions, the first day it posts, the
//                mode — review (nothing is made; a person picks what to draft), draft (drafts for a person to submit), submit (made and
//                submitted: the book's approval rules decide), post (made and posted, up to the auto limit; above it, or in a closing
//                month, submitted for approval) — versioned (every save is a version, kept whole in ga_posting_rule_versions) and
//                audited. Nothing is switched on by default; switching on asks for a complete mapping; 'post' is an Admin's to set.
//   Preview      a dry run: what a run would do, document by document — new, already in the books, waiting (a draft or for approval),
//                changed since posting (the fingerprint moved), deleted or cancelled at the ERP, problems — with totals. It writes one
//                integration-run row (kind 'preview') and nothing else.
//   Run          each new document in its OWN transaction: the document's lock (764301), the document read again, its voucher built
//                (a party ledger made when the rule says so, under its own lock 764302), then gaCreateTaxedDraft with the source and
//                its fingerprint (source 'automation': the voucher's lock 764101, the number series, the voucher), then submit or post
//                per the mode, the source link and the run's item, and an audit row on the voucher naming the rule and its version.
//                A document that fails is recorded as failed and the run goes on. A second run finds the work done: the live voucher
//                of the document (drafted, waiting or posted, not reversed) is looked up under the document's lock before anything is
//                made, and gaCreateTaxedDraft looks again under its own; the database holds one live voucher per ERP document
//                (ga_vouchers_one_live_source). So two runs at once post each document once (ga-pg-integrations.test.js proves it).
//   Exceptions   a document changed or deleted after posting, or one that failed (ga_source_links status changed / deleted / failed: the
//                Overview and the Gateway count exactly these). Changed or deleted: reverse it (the normal reversal and its approval
//                rule; once the reversal posts, a changed document is posted afresh by the next run), keep the posting (accept, with a
//                reason), or discard a draft. Failed: run it again, or don't post it (with a reason). Settled exceptions leave those
//                statuses; ga_source_links keeps who settled them and why.
//   History      the runs and previews (ga_integration_runs) and what each run did to each document (ga_integration_run_items).
//   Drill        every voucher posted from the ERP names its document and the ERP screen that shows it (gaIntVoucherSource).
//
// Reads take a query function `read` (the pool for a route; a transaction's qc for the demo seed). Writes take a transaction: a route's
// own tx(), or, for a run, `itemTx`, which opens one per document (db.js tx), or runs each document under a SAVEPOINT of a transaction
// it is handed (gaIntSavepoints: the demo seed, which runs inside its caller's transaction). Never the pool inside a transaction.

import { q, tx } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaCreateLedger, gaIdOf, gaOptionalText, gaUpdateLedger } from './ga-masters.js';
import { gaCan } from './ga-rules.js';
import {
  gaApproveVoucher, gaCheckDims, gaCreateTaxedDraft, gaDiscardDraft, gaGroupKinds, gaPostLocked, gaReverseVoucher, gaSubmitVoucher, gaVoucherCtx,
} from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import { GA_INT_GONE, gaIntIsProblem } from './ga-sources/common.js';
import { gaIntMonthEnd } from './ga-sources/hr-payroll.js';
import { GA_INT_ERP_ONLY, GA_INT_SOURCES, gaIntDocLabel, gaIntSourceOf, gaIntSourceUrl } from './ga-sources/index.js';
import { gaFyOf, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_OWN_KINDS_OF_SOURCE } from '../../client/src/lib/general-accounting/trade.js';
import { GA_OWN_KIND_WORDS, gaOwnEntryCount } from './ga-trade-rows.js';

export const GA_INT_MODES = Object.freeze(['review', 'draft', 'submit', 'post']);
export const GA_INT_STATES = Object.freeze(['new', 'in_books', 'waiting', 'changed', 'deleted', 'problem', 'skipped']);
export const GA_INT_OUTCOMES = Object.freeze(['drafted', 'submitted', 'posted', 'existing', 'failed', 'changed', 'deleted', 'skipped', 'pending']);
const GA_INT_EXCEPTION = Object.freeze(['changed', 'deleted', 'failed']);
const GA_INT_DOC_LOCK = 764301;      // one per (book, source type, document): a run's item takes it first (ga-sources/common.js says the order)
const GA_INT_RULE_LOCK = 764303;     // one per source type: two books switching on a source that names no entity meet here
const GA_INT_ITEMS_MAX = 1000;       // documents an answer lists; the counts and totals cover them all
const GA_INT_NAME_MAX = 120;
const GA_INT_NOTES_MAX = 2000;
const GA_INT_REASON_MAX = 500;

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');
// A day moved by n days, 'YYYY-MM-DD' in and out. PURE.
const gaIntAddDays = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Who is acting: { id, name, roles }. A write with nobody to blame is a bug in the caller.
function gaIntActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('An integration write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name, roles: Array.isArray(actor.roles) ? actor.roles : [] };
}

// An optional day: absent or blank is none; anything else a real 'YYYY-MM-DD' (400 GA_BAD_DATE otherwise).
function gaIntDay(value, field, what) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (!gaIsValidDate(value)) throw gaError(400, 'GA_BAD_DATE', `${what} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  return value;
}

// A source type the request names: one of the adapters, or a 400 that lists them.
function gaIntAdapterOf(type) {
  const adapter = typeof type === 'string' ? gaIntSourceOf(type) : null;
  if (!adapter) throw gaBad(`Say which ERP source: one of ${GA_INT_SOURCES.map(s => s.type).join(', ')}.`, 'source_type');
  return adapter;
}

// ── The book and its rule ─────────────────────────────────────────────────────────────────────

// The book with what the adapters need of it: its billing entity (state, HSN) and its state for GST (the tax profile's, else the
// entity's), as Payables reads it.
export async function gaIntBookOf(read, bookId) {
  const [book] = await read(
    `SELECT b.id, b.code, b.name, b.billing_entity_id, b.books_begin, be.name AS entity_name, be.state_code AS entity_state, be.hsn AS entity_hsn,
            be.is_default AS entity_default, tp.state_code AS profile_state
       FROM ga_books b LEFT JOIN billing_entities be ON be.id = b.billing_entity_id LEFT JOIN ga_tax_profiles tp ON tp.book_id = b.id
      WHERE b.id = $1`, [bookId]);
  if (!book) throw gaMissing();
  const state = [book.profile_state, book.entity_state].find(s => typeof s === 'string' && /^[0-9]{2}$/.test(s)) ?? null;
  return {
    id: book.id, code: book.code, name: book.name, billing_entity_id: book.billing_entity_id, books_begin: book.books_begin, state,
    entity: { id: book.billing_entity_id, name: book.entity_name, state_code: book.entity_state, hsn: book.entity_hsn, is_default: book.entity_default === 1 },
  };
}

// A rule as the API says it: money in paise, the rest as kept.
export function gaIntRuleOut(row) {
  return {
    id: row.id, book_id: row.book_id, source_type: row.source_type, name: row.name, enabled: row.enabled, mapping: row.mapping ?? {},
    default_dims: row.default_dims ?? {}, valuation: row.valuation, mode: row.mode,
    auto_limit_paise: row.auto_limit == null ? null : gaToPaise(row.auto_limit), version: row.version, needs_confirmation: row.needs_confirmation,
    notes: row.notes, post_from: row.post_from ?? null, confirmed_by: row.confirmed_by ?? null, confirmed_at: row.confirmed_at ?? null,
    confirmation_note: row.confirmation_note ?? null, updated_by: row.updated_by, updated_at: row.updated_at, created_by: row.created_by,
    created_at: row.created_at,
  };
}

// The rule a source has before anyone saves one: switched off, in review, with the adapter's defaults. Never written by itself.
export function gaIntDefaultRule(adapter, book) {
  const mapping = {};
  for (const f of adapter.fields) {
    if (f.kind === 'bool') mapping[f.key] = false;
    else if (f.kind === 'choice' && f.default) mapping[f.key] = f.default;
  }
  return {
    id: null, book_id: book.id, source_type: adapter.type, name: adapter.label, enabled: false, mapping, default_dims: {},
    valuation: adapter.valuation, mode: 'review', auto_limit_paise: null, version: 0, needs_confirmation: adapter.needs_confirmation,
    notes: null, post_from: null, confirmed_by: null, confirmed_at: null, confirmation_note: null,
  };
}

const gaIntRuleRow = async (read, bookId, type) => (await read('SELECT * FROM ga_posting_rules WHERE book_id = $1 AND source_type = $2', [bookId, type]))[0] ?? null;

// ── Cleaning a rule ───────────────────────────────────────────────────────────────────────────

// A rule as a person sent it, in one spelling, each field checked for shape (400 for the wrong kind of value). The mapping keeps only
// the adapter's own keys, each the kind its field says: a ledger id, true or false, one of the choices, a map of key → ledger id, or a
// rate per 1,000 pieces in whole paise. Whether the ledgers are this book's and of the right kind is gaIntMappingProblems'. PURE.
export function gaIntCleanRule(adapter, input, before = null) {
  const b = input ?? {};
  const keep = (key, clean) => (b[key] === undefined ? (before ? before[key] : undefined) : clean(b[key]));
  const name = keep('name', v => {
    const text = gaOptionalText(v, 'name', GA_INT_NAME_MAX);
    return text ?? adapter.label;
  }) ?? adapter.label;
  const enabled = keep('enabled', v => {
    if (typeof v !== 'boolean') throw gaBad('Switched on is true or false.', 'enabled');
    return v;
  }) ?? false;
  const mode = keep('mode', v => {
    if (!GA_INT_MODES.includes(v)) throw gaBad(`The mode is one of ${GA_INT_MODES.join(', ')}.`, 'mode');
    return v;
  }) ?? 'review';
  const autoLimit = b.auto_limit_paise === undefined ? (before ? before.auto_limit_paise : null) : (() => {
    const v = b.auto_limit_paise;
    if (v == null || v === '') return null;
    if (!Number.isSafeInteger(v) || v < 0 || v >= GA_MAX_PAISE) {
      throw gaError(400, 'GA_BAD_AMOUNT', 'The auto limit is a whole number of paise, from zero to under ₹1 lakh crore.', { field: 'auto_limit_paise' });
    }
    return v;
  })();
  const postFrom = b.post_from === undefined ? (before ? before.post_from : null) : gaIntDay(b.post_from, 'post_from', 'The first day');
  const notes = b.notes === undefined ? (before ? before.notes : null) : gaOptionalText(b.notes, 'notes', GA_INT_NOTES_MAX);

  let dims = before ? before.default_dims : {};
  if (b.default_dims !== undefined) {
    const raw = b.default_dims ?? {};
    if (typeof raw !== 'object' || Array.isArray(raw)) throw gaBad('Default dimensions are an object of dimension id to value id, like { "4": 17 }.', 'default_dims');
    dims = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value == null || value === '') continue;
      const dimensionId = gaIdOf(key);
      const valueId = gaIdOf(value);
      if (dimensionId == null || String(dimensionId) !== key || valueId == null) {
        throw gaBad('Default dimensions are an object of dimension id to value id, like { "4": 17 }.', 'default_dims');
      }
      dims[key] = valueId;
    }
  }

  let mapping = before ? before.mapping : {};
  if (b.mapping !== undefined) {
    const raw = b.mapping ?? {};
    if (typeof raw !== 'object' || Array.isArray(raw)) throw gaBad('The mapping is an object of the source\'s fields.', 'mapping');
    mapping = {};
    for (const f of adapter.fields) {
      const v = raw[f.key];
      const field = `mapping.${f.key}`;
      if (v == null || v === '') continue;
      if (f.kind === 'ledger') {
        const id = gaIdOf(v);
        if (id == null) throw gaBad(`${f.label}: that isn't a ledger.`, field);
        mapping[f.key] = id;
      } else if (f.kind === 'bool') {
        if (typeof v !== 'boolean') throw gaBad(`${f.label} is true or false.`, field);
        mapping[f.key] = v;
      } else if (f.kind === 'choice') {
        if (!f.options.includes(v)) throw gaBad(`${f.label} is one of ${f.options.join(', ')}.`, field);
        mapping[f.key] = v;
      } else if (f.kind === 'rate_per_1000') {
        if (!Number.isSafeInteger(v) || v <= 0 || v >= GA_MAX_PAISE) {
          throw gaError(400, 'GA_BAD_AMOUNT', `${f.label} is a whole number of paise per 1,000 pieces, above zero.`, { field });
        }
        mapping[f.key] = v;
      } else if (f.kind === 'ledger_map') {
        if (typeof v !== 'object' || Array.isArray(v)) throw gaBad(`${f.label}: an object of each key to a ledger id.`, field);
        const map = {};
        for (const [key, ledger] of Object.entries(v)) {
          if (ledger == null || ledger === '') continue;
          if (f.keys && !f.keys.includes(key)) throw gaBad(`${f.label}: ${key} is not one of ${f.keys.join(', ')}.`, field);
          if (!f.keys && (key.trim() === '' || key.length > 50 || /[\u0000-\u001f\u007f]/.test(key))) throw gaBad(`${f.label}: ${key} isn't a key it takes.`, field);
          const id = gaIdOf(ledger);
          if (id == null) throw gaBad(`${f.label}: ${key} isn't given a ledger.`, field);
          map[key] = id;
        }
        if (Object.keys(map).length) mapping[f.key] = map;
      }
    }
  }
  const reason = gaOptionalText(b.reason, 'reason', GA_INT_REASON_MAX);
  if (b.confirm_valuation != null && typeof b.confirm_valuation !== 'boolean') throw gaBad('Confirming the valuation is true or false.', 'confirm_valuation');
  if (b.confirm_double_booking != null && typeof b.confirm_double_booking !== 'boolean') {
    throw gaBad('Confirming that the same document may be booked twice is true or false.', 'confirm_double_booking');
  }
  return {
    name, enabled, mode, auto_limit_paise: autoLimit, post_from: postFrom, notes, default_dims: dims, mapping, reason,
    confirm_valuation: b.confirm_valuation === true, confirm_double_booking: b.confirm_double_booking === true,
  };
}

// Every ledger id a mapping names. PURE.
export function gaIntMappingIds(adapter, mapping) {
  const ids = new Set();
  for (const f of adapter.fields) {
    const v = mapping?.[f.key];
    if (f.kind === 'ledger' && Number.isInteger(v)) ids.add(v);
    if (f.kind === 'ledger_map' && v && typeof v === 'object') for (const id of Object.values(v)) if (Number.isInteger(id)) ids.add(id);
  }
  return [...ids];
}

// What keeps a mapping from posting, as [{ field, message }], given what each ledger it names is (`facts`: Map of id → { name,
// active, is_bank_cash }): a required field with nothing in it; a ledger that is not this book's or is switched off; a ledger that
// must be a bank or cash one and is not (a receipt or payment voucher needs one). A field marked 'when_used' is asked for only by a
// document that needs it, when it is built. PURE.
export function gaIntMappingProblems(adapter, mapping, facts) {
  const problems = [];
  const check = (f, id, field, what) => {
    const ledger = facts.get(id);
    if (!ledger) { problems.push({ field, message: `${what}: that ledger isn't one of this book's ledgers.` }); return; }
    if (!ledger.active) problems.push({ field, message: `${what}: ${ledger.name} is switched off and takes no new postings.` });
    if (f.bank_cash && !ledger.is_bank_cash) {
      problems.push({ field, message: `${what}: ${ledger.name} isn't a bank or cash ledger, and a ${adapter.voucher_type} voucher needs one.` });
    }
  };
  for (const f of adapter.fields) {
    const v = mapping?.[f.key];
    if (f.kind === 'ledger') {
      if (Number.isInteger(v)) check(f, v, `mapping.${f.key}`, f.label);
      else if (f.required === true) problems.push({ field: `mapping.${f.key}`, message: `Choose the ledger for ${f.label}.` });
    } else if (f.kind === 'ledger_map') {
      for (const [key, id] of Object.entries(v ?? {})) check(f, id, `mapping.${f.key}.${key}`, `${f.label} (${key})`);
    } else if (f.kind === 'rate_per_1000' && f.required === true && !Number.isInteger(v)) {
      problems.push({ field: `mapping.${f.key}`, message: `Give the ${f.label.toLowerCase()}.` });
    }
  }
  return problems;
}

// What the ledgers a mapping names are, for gaIntMappingProblems: this book's only, with bank-or-cash worked out by gaGroupKinds.
async function gaIntLedgerFacts(read, bookId, ids) {
  if (!ids.length) return new Map();
  const rows = await read('SELECT id, name, group_id, active FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, ids]);
  const kinds = await gaGroupKinds(read, bookId);
  return new Map(rows.map(l => [l.id, { name: l.name, active: l.active, is_bank_cash: kinds.get(l.group_id)?.is_bank_cash === true }]));
}

// The other book where a source that names no billing entity is already switched on, or null. Such a source goes to one book only.
async function gaIntPostedElsewhere(read, adapter, bookId) {
  if (adapter.entity) return null;
  const [other] = await read(
    `SELECT b.id, b.code, b.name FROM ga_posting_rules r JOIN ga_books b ON b.id = r.book_id
      WHERE r.source_type = $1 AND r.enabled AND r.book_id <> $2 ORDER BY b.id LIMIT 1`, [adapter.type, bookId]);
  return other ?? null;
}

// ── Saving a rule ─────────────────────────────────────────────────────────────────────────────

const gaIntSnapshot = rule => {
  const { updated_at, created_at, ...kept } = rule;
  return kept;
};
const GA_INT_RULE_COMPARE = ['name', 'enabled', 'mode', 'auto_limit_paise', 'post_from', 'notes', 'default_dims', 'mapping', 'needs_confirmation'];
// Two values of a rule the same, whatever order an object's keys come in: a mapping read back from JSONB comes in the database's key
// order and one the screen (or the demo) sends in its own, so a save that changes nothing must not read as a change and make a new
// version. A list's order is part of it.
const gaIntStable = v => (Array.isArray(v) ? v.map(gaIntStable)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, gaIntStable(v[k])])) : v);
export const gaIntSame = (a, b) => JSON.stringify(gaIntStable(a ?? null)) === JSON.stringify(gaIntStable(b ?? null));

// Make or change the rule of a book's source (design §8.4: versioned, audited). `input` is { book_id, source_type, version, name,
// enabled, mode, auto_limit_paise, post_from, default_dims, mapping, notes, reason, confirm_valuation }; a field left out keeps what
// the rule has. `version` is the version the person opened (0 for a rule not saved yet): another save since is 409 GA_CHANGED. Every
// save that changes something is a new version, kept whole, with an audit row (entity 'posting_rule', before and after, the reason).
// A save that changes nothing writes nothing. Refused:
//   • a ledger or a dimension that isn't this book's (409 GA_WRONG_BOOK), a switched-off dimension (400): integrity, always;
//   • switching on with a mapping that cannot post (409 GA_BAD_INPUT, `problems` listing each field), or a source that names no
//     billing entity while another book posts it (409 GA_EXISTS);
//   • the 'post' mode, its auto limit, switching a 'post' rule on, or confirming a valuation, by a login that is not an Admin of the
//     book (403 GA_FORBIDDEN): automatic posting is policy (design §7, admin: "automation policy").
// Answers { rule, problems } (the problems that remain, for a rule saved switched off).
export async function gaIntSaveRule(qc, oc, input, actor, { isAdmin = false } = {}) {
  const by = gaIntActor(actor);
  const bookId = gaIdOf(input?.book_id);
  if (bookId == null) throw gaBad('Say which book this rule is for.', 'book_id');
  const adapter = gaIntAdapterOf(input?.source_type);
  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_INT_RULE_LOCK, adapter.type]);
  const row = await oc('SELECT * FROM ga_posting_rules WHERE book_id = $1 AND source_type = $2 FOR UPDATE', [bookId, adapter.type]);
  const book = await gaIntBookOf(qc, bookId);
  const before = row ? gaIntRuleOut(row) : null;
  const opened = input?.version == null ? null : Number(input.version);
  if (before && opened != null && opened !== before.version) {
    throw gaError(409, 'GA_CHANGED', `${before.updated_by ?? 'Someone'} changed this rule since you opened it (it is at version ${before.version} now). Reload it and try again.`);
  }
  if (!before && opened != null && opened !== 0) throw gaError(409, 'GA_CHANGED', 'This rule was removed since you opened it. Reload and try again.');
  const clean = gaIntCleanRule(adapter, input, before ?? gaIntDefaultRule(adapter, book));

  // Policy: automatic posting, and a valuation confirmed, are an Admin's.
  const was = before ?? gaIntDefaultRule(adapter, book);
  const postPolicy = clean.mode === 'post' && (was.mode !== 'post' || clean.auto_limit_paise !== was.auto_limit_paise || (clean.enabled && !was.enabled));
  if ((postPolicy || clean.confirm_valuation) && !isAdmin) {
    throw gaError(403, 'GA_FORBIDDEN', clean.confirm_valuation
      ? 'Confirming a valuation basis is for a General Accounting Admin of this book.'
      : 'Posting automatically (the post mode and its auto limit) is policy, set by a General Accounting Admin of this book.');
  }

  // Integrity: every ledger and dimension the rule names is this book's.
  const facts = await gaIntLedgerFacts(qc, bookId, gaIntMappingIds(adapter, clean.mapping));
  const foreign = gaIntMappingIds(adapter, clean.mapping).find(id => !facts.has(id));
  if (foreign != null) throw gaError(409, 'GA_WRONG_BOOK', "The mapping names a ledger that isn't one of this book's ledgers.", { field: 'mapping' });
  if (Object.keys(clean.default_dims).length) await gaCheckDims(qc, bookId, [{ ledger_id: 0, dims: clean.default_dims }]);
  const problems = gaIntMappingProblems(adapter, clean.mapping, facts);
  if (clean.enabled && problems.length) {
    throw gaError(409, 'GA_BAD_INPUT', `${adapter.label} can't be switched on yet: ${problems[0].message}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}`,
      { problems });
  }
  // Next to General Accounting's own entries (design 2026-11-21-ga-own-invoicing §8.18): switching a source on in a book that holds own entries
  // of its kind books the ERP's documents as well, so the same one may be booked twice. An Admin confirms it; anyone else is refused.
  let doubleConfirmed = null;
  const ownKinds = GA_OWN_KINDS_OF_SOURCE[adapter.type] ?? [];
  if (clean.enabled && !before?.enabled && ownKinds.length) {
    const n = await gaOwnEntryCount(qc, bookId, ownKinds);
    if (n > 0) {
      if (!(clean.confirm_double_booking && isAdmin)) {
        const w = GA_OWN_KIND_WORDS[ownKinds[0]];
        throw gaError(409, 'GA_DOUBLE_BOOKING', `${n} own ${n === 1 ? `${w.one} is` : `${w.many} are`} in this book: turning this on books the ERP's as well, `
          + `so the same ${w.same} would be booked twice. An admin confirms to go ahead.`, { own_entries: n });
      }
      doubleConfirmed = { own_entries: n };
    }
  }
  if (clean.enabled) {
    const other = await gaIntPostedElsewhere(qc, adapter, bookId);
    if (other) {
      throw gaError(409, 'GA_EXISTS', `${adapter.label} are already posted by ${other.name}. A document that names no billing entity goes to one book `
        + `only: switch the rule off in ${other.name} first.`);
    }
  }

  const needs = clean.confirm_valuation ? false : (before ? before.needs_confirmation : adapter.needs_confirmation);
  const next = { ...clean, needs_confirmation: needs };
  if (before && GA_INT_RULE_COMPARE.every(k => gaIntSame(before[k], next[k]))) return { rule: before, problems, unchanged: true };

  const version = before ? before.version + 1 : 1;
  const values = [next.name, next.enabled, JSON.stringify(next.mapping), JSON.stringify(next.default_dims), adapter.valuation, next.mode,
    next.auto_limit_paise == null ? null : gaFromPaise(next.auto_limit_paise), version, next.needs_confirmation, next.notes, next.post_from, by.id, by.name];
  const confirm = clean.confirm_valuation ? { id: by.id, name: by.name, note: clean.reason } : null;
  const saved = before
    ? await oc(
      `UPDATE ga_posting_rules SET name = $3, enabled = $4, mapping = $5::jsonb, default_dims = $6::jsonb, valuation = $7, mode = $8,
              auto_limit = $9::numeric, version = $10, needs_confirmation = $11, notes = $12, post_from = $13, updated_by_id = $14,
              updated_by = $15, updated_at = now(),
              confirmed_by_id = COALESCE($16::int, confirmed_by_id), confirmed_by = COALESCE($17::text, confirmed_by),
              confirmed_at = CASE WHEN $16::int IS NULL THEN confirmed_at ELSE now() END,
              confirmation_note = CASE WHEN $16::int IS NULL THEN confirmation_note ELSE $18::text END
        WHERE book_id = $1 AND source_type = $2 RETURNING *`,
      [bookId, adapter.type, ...values, confirm?.id ?? null, confirm?.name ?? null, confirm?.note ?? null])
    : await oc(
      `INSERT INTO ga_posting_rules (book_id, source_type, name, enabled, mapping, default_dims, valuation, mode, auto_limit, version,
                                     needs_confirmation, notes, post_from, updated_by_id, updated_by, updated_at, created_by_id, created_by,
                                     confirmed_by_id, confirmed_by, confirmed_at, confirmation_note)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9::numeric, $10, $11, $12, $13, $14, $15, now(), $14, $15,
               $16::int, $17::text, CASE WHEN $16::int IS NULL THEN NULL ELSE now() END, $18::text)
       RETURNING *`,
      [bookId, adapter.type, ...values, confirm?.id ?? null, confirm?.name ?? null, confirm?.note ?? null]);
  const rule = gaIntRuleOut(saved);
  await qc(
    `INSERT INTO ga_posting_rule_versions (book_id, rule_id, version, snapshot, reason, created_by_id, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`, [bookId, rule.id, version, JSON.stringify(gaIntSnapshot(rule)), clean.reason, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'posting_rule', entityId: rule.id, action: before ? 'edit' : 'create', userId: by.id, userName: by.name, reason: clean.reason,
    before: before ? gaIntSnapshot(before) : null, after: { ...gaIntSnapshot(rule), ...(doubleConfirmed ? { double_booking_confirmed: doubleConfirmed } : {}) },
  });
  return { rule, problems };
}

// ── Reading rules and sources ─────────────────────────────────────────────────────────────────

// What a source's rule editor needs: the source (its fields), the rule (or the default a source starts with), its versions newest
// first, the problems its mapping has now, the book that posts it already (a source with no billing entity), and for HR payment
// batches the pay channels (codes and names only).
export async function gaIntRuleView(bookId, type, { read = q } = {}) {
  const adapter = gaIntAdapterOf(type);
  const book = await gaIntBookOf(read, bookId);
  const row = await gaIntRuleRow(read, bookId, adapter.type);
  const rule = row ? gaIntRuleOut(row) : gaIntDefaultRule(adapter, book);
  const versions = row ? await read(
    `SELECT id, version, reason, created_by, created_at, snapshot FROM ga_posting_rule_versions WHERE rule_id = $1 ORDER BY version DESC LIMIT 100`, [row.id]) : [];
  const facts = await gaIntLedgerFacts(read, bookId, gaIntMappingIds(adapter, rule.mapping));
  const channels = adapter.fields.some(f => f.keys_from === 'pay_channels')
    ? await read('SELECT code, label, kind FROM hr.pay_channels WHERE active ORDER BY code') : [];
  return {
    source: gaIntSourceOut(adapter), rule, versions, problems: gaIntMappingProblems(adapter, rule.mapping, facts),
    elsewhere: await gaIntPostedElsewhere(read, adapter, bookId), pay_channels: channels, books_begin: book.books_begin,
  };
}

const gaIntSourceOut = a => ({
  type: a.type, label: a.label, module: a.module, voucher_type: a.voucher_type, identity: a.identity, entity: a.entity,
  needs_confirmation: a.needs_confirmation, valuation: a.valuation, about: a.about, fields: a.fields,
});

// The Sources tab: every ERP source with its rule (or none), what it has in the books (posted, waiting, exceptions, waiting for a
// person in review), its last run, and where a source with no billing entity is posted; and the ERP documents that never post.
export async function gaIntSources(bookId, { read = q } = {}) {
  const book = await gaIntBookOf(read, bookId);
  const rules = new Map((await read('SELECT * FROM ga_posting_rules WHERE book_id = $1', [bookId])).map(r => [r.source_type, gaIntRuleOut(r)]));
  const counts = new Map();
  for (const c of await read(
    `SELECT source_type, status, COUNT(*)::int AS n FROM ga_source_links WHERE book_id = $1 GROUP BY source_type, status`, [bookId])) {
    if (!counts.has(c.source_type)) counts.set(c.source_type, {});
    counts.get(c.source_type)[c.status] = c.n;
  }
  const last = new Map((await read(
    `SELECT DISTINCT ON (source_type) id, source_type, kind, status, started_by, started_at, finished_at, counts, rule_version
       FROM ga_integration_runs WHERE book_id = $1 ORDER BY source_type, started_at DESC, id DESC`, [bookId])).map(r => [r.source_type, r]));
  const enabledElsewhere = new Map((await read(
    `SELECT r.source_type, b.name FROM ga_posting_rules r JOIN ga_books b ON b.id = r.book_id WHERE r.enabled AND r.book_id <> $1`, [bookId]))
    .map(r => [r.source_type, r.name]));
  return {
    book: { id: book.id, name: book.name, entity: book.entity.name, books_begin: book.books_begin },
    sources: GA_INT_SOURCES.map(a => {
      const c = counts.get(a.type) ?? {};
      return {
        ...gaIntSourceOut(a), rule: rules.get(a.type) ?? null, last_run: last.get(a.type) ?? null,
        elsewhere: a.entity ? null : enabledElsewhere.get(a.type) ?? null,
        counts: {
          posted: c.posted ?? 0, waiting: c.drafted ?? 0, pending: c.pending ?? 0, skipped: c.skipped ?? 0,
          exceptions: (c.changed ?? 0) + (c.deleted ?? 0) + (c.failed ?? 0),
        },
      };
    }),
    erp_only: GA_INT_ERP_ONLY,
  };
}

// The book's dimensions and their values that are switched on, for the default-dimensions picker. Read only.
export async function gaIntDimensions(bookId, { read = q } = {}) {
  const dims = await read('SELECT id, code, name, kind FROM ga_dimensions WHERE book_id = $1 AND active ORDER BY sort, id', [bookId]);
  const values = await read('SELECT id, dimension_id, code, name FROM ga_dimension_values WHERE book_id = $1 AND active ORDER BY name, id', [bookId]);
  return { dimensions: dims.map(d => ({ ...d, values: values.filter(v => v.dimension_id === d.id) })) };
}

// ── The survey: what each document is to the books ────────────────────────────────────────────

const GA_INT_GONE_SAYS = Object.freeze({
  cancelled: 'Cancelled at the ERP', another_book: 'Moved to another billing entity at the ERP', rejected: 'Rejected at QC',
  not_finalised: 'No longer finalised at HR (the run was unlocked)', not_confirmed: 'No longer confirmed at HR',
});
export const gaIntGoneSays = doc => (doc == null ? 'Deleted at the ERP' : GA_INT_GONE_SAYS[doc.gone] ?? 'No longer at the ERP');

// What a document is to the books, from the document (null: not at the ERP any more), its live voucher in this book (draft, waiting or
// posted, neither reversed nor a reversal; null for none) and its source link (null for none). `start` is the rule's first day.
// Answers { state, reason }:
//   in_books / waiting   live, and the document is what the books accepted: the link's fingerprint (a person may have accepted a
//                        change, or a deletion: GA_INT_GONE), else the voucher's own
//   changed / deleted    live, and the document is not that any more (deleted: gone, or cancelled, or moved)
//   skipped              not live, and not to be posted: gone before it was ever posted, dated before the rule's first day, an adapter's
//                        own reason (a GRN in quarantine), or a person chose not to post it as it now stands
//   new                  not live, and to be posted (its earlier posting, if any, reversed)
// PURE.
// `explicit`: the documents were picked by a person (a retry, a review pick, "post it again"), which overrides an earlier "don't post"
// (and a posting reversed by hand); the rule's first day and an adapter's own reason still hold.
export function gaIntClassify({ doc, live, link, start, explicit = false }) {
  const gone = doc == null || doc.gone != null;
  const now = gone ? GA_INT_GONE : doc.fingerprint;
  if (live) {
    const accepted = link?.fingerprint ?? live.source_fingerprint;
    if (accepted === now) return { state: live.status === 'posted' ? 'in_books' : 'waiting', reason: null };
    return gone ? { state: 'deleted', reason: gaIntGoneSays(doc) } : { state: 'changed', reason: 'Changed at the ERP since it was posted' };
  }
  if (gone) {
    return { state: 'skipped', reason: link?.voucher_id != null ? `${gaIntGoneSays(doc)}; its posting was reversed` : `${gaIntGoneSays(doc)} before it was posted` };
  }
  if (start && doc.date < start) return { state: 'skipped', reason: `Dated before the rule's first day (${start}): the opening balances hold it` };
  if (doc.skip) return { state: 'skipped', reason: doc.skip };
  if (!explicit && link?.status === 'skipped' && (link.resolution === 'ignored' || link.resolution === 'reversed')
      && link.seen_fingerprint === doc.fingerprint) {
    return { state: 'skipped', reason: link.resolution === 'ignored' ? `Not to be posted: ${link.resolution_note ?? 'a person chose not to'}`
      : 'Its posting was reversed in the books: post it again from Integrations › Exceptions if it should be' };
  }
  return { state: 'new', reason: null };
}

const GA_INT_VOUCHER_COLS = 'v.id, v.number, v.status, v.voucher_type, v.voucher_date, v.total, v.source_fingerprint, v.created_by_id, v.created_by, v.posted_at';
const gaIntKey = adapter => (adapter.identity === 'key' ? 'v.source_key' : 'v.source_id::text');

// The live vouchers of a source in a book, by document id: those of the ids given, and those dated in the window.
async function gaIntLiveOf(read, book, adapter, { ids, from, to }) {
  const key = gaIntKey(adapter);
  const rows = await read(
    `SELECT ${GA_INT_VOUCHER_COLS}, ${key} AS sid FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.source_type = $2 AND v.status IN ('draft', 'submitted', 'posted') AND v.reversed_by_id IS NULL
        AND v.reversal_of_id IS NULL AND ${key} IS NOT NULL
        AND (${key} = ANY($3::text[]) OR ($4::text IS NOT NULL AND v.voucher_date >= $4::text AND v.voucher_date <= $5::text))`,
    [book.id, adapter.type, ids, from ?? null, to ?? null]);
  return new Map(rows.map(r => [r.sid, { ...r, total_paise: gaToPaise(r.total) }]));
}

// Every document of the window (or of the ids asked for), and every one the books hold live in the window, each with what it is to the
// books (gaIntClassify), its live voucher and its link. A live voucher whose document is outside the window is fetched by id, and one
// whose document is not at the ERP any more is a deletion. `ctx` is gaIntContext's.
export async function gaIntSurvey(read, ctx, { from, to, ids = null, explicit = false }) {
  const { adapter, book, rule } = ctx;
  const loadCtx = gaIntLoadCtx(read, ctx);
  const docs = ids ? await adapter.load(loadCtx, { ids }) : await adapter.load(loadCtx, { from, to });
  const byId = new Map(docs.map(d => [d.source_id, d]));
  const live = await gaIntLiveOf(read, book, adapter, { ids: ids ?? [...byId.keys()], from: ids ? null : from, to: ids ? null : to });
  const missing = [...live.keys()].filter(sid => !byId.has(sid));
  if (missing.length) for (const d of await adapter.load(loadCtx, { ids: missing })) byId.set(d.source_id, d);
  const sids = [...new Set([...byId.keys(), ...live.keys(), ...(ids ?? [])])];
  const links = new Map((await read(
    'SELECT * FROM ga_source_links WHERE book_id = $1 AND source_type = $2 AND source_id = ANY($3::text[])', [book.id, adapter.type, sids]))
    .map(l => [l.source_id, l]));
  const start = rule?.post_from ?? book.books_begin;
  return sids.map(sid => {
    const doc = byId.get(sid) ?? null;
    const voucher = live.get(sid) ?? null;
    const link = links.get(sid) ?? null;
    const { state, reason } = gaIntClassify({ doc, live: voucher, link, start, explicit });
    return {
      source_id: sid, doc, live: voucher, link, state, reason,
      date: doc?.date ?? link?.doc_date ?? voucher?.voucher_date ?? null, doc_ref: doc?.doc_ref ?? link?.doc_ref ?? sid,
      doc_url: gaIntSourceUrl(adapter.type, sid, doc?.doc_url ?? link?.doc_url), party: doc?.party ?? link?.party ?? null,
      summary: doc?.summary ?? link?.summary ?? null, amount_paise: doc ? doc.amount_paise : gaToPaise(link?.amount ?? voucher?.total ?? 0),
    };
  }).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.source_id.localeCompare(b.source_id, 'en', { numeric: true }));
}

// The context a load or a build is given (ga-sources/common.js says it).
function gaIntLoadCtx(read, ctx, more = {}) {
  return {
    read, book: ctx.book, entity: ctx.book.entity, rule: ctx.rule, mapping: ctx.rule?.mapping ?? {}, bookState: ctx.book.state,
    today: ctx.today, plan: true, notes: [], ...more,
  };
}

// A book's source and its rule, for a survey, a preview or a run.
async function gaIntContext(read, bookId, type, { today } = {}) {
  const adapter = gaIntAdapterOf(type);
  const book = await gaIntBookOf(read, bookId);
  const row = await gaIntRuleRow(read, bookId, adapter.type);
  return { adapter, book, rule: row ? gaIntRuleOut(row) : gaIntDefaultRule(adapter, book), saved: row != null, today: today ?? plantDateStr() };
}

// The period a preview or run covers: what was asked, else from the rule's first day (or the day the books begin) to today, or to the end
// of that first day's financial year when the books begin after today (a parallel run set up ahead of its first month).
export function gaIntWindowOf({ from, to }, ctx) {
  const start = ctx.rule.post_from ?? ctx.book.books_begin;
  const f = gaIntDay(from, 'from', 'The first day') ?? start;
  const fyEnd = gaFyOf(start).end;
  const t = gaIntDay(to, 'to', 'The last day') ?? (ctx.today > fyEnd ? ctx.today : fyEnd);
  if (t < f) throw gaError(400, 'GA_BAD_DATE', 'The period ends before it starts.', { field: 'to' });
  return { from: f, to: t, start };
}

// A document's draft voucher, as a run would make it, worked out without writing anything: { voucher_type, voucher_date, total_paise,
// lines, taxes, notes } or the problem. A party ledger that would be made is a note.
async function gaIntPlanOf(read, ctx, item) {
  const buildCtx = gaIntLoadCtx(read, ctx);
  try {
    const built = await ctx.adapter.build(item.doc, buildCtx);
    return {
      plan: {
        voucher_type: built.voucher_type, voucher_date: built.voucher_date, reference: built.reference, narration: built.narration,
        total_paise: built.lines.reduce((s, l) => s + l.debit_paise, 0),
        lines: built.lines.map(l => ({ ledger_id: l.ledger_id || null, debit_paise: l.debit_paise, credit_paise: l.credit_paise, narration: l.narration ?? null })),
        taxes: built.taxes.length, allocation: built.allocation_plan?.mode ?? null, notes: buildCtx.notes,
      },
      problem: null,
    };
  } catch (e) {
    if (gaIntIsProblem(e)) return { plan: null, problem: e.message };
    throw e;
  }
}

const gaIntVoucherOut = v => (v ? { id: v.id, number: v.number, status: v.status, voucher_type: v.voucher_type, total_paise: v.total_paise ?? gaToPaise(v.total) } : null);

// One survey item as the API says it.
const gaIntItemOut = (item, extra = {}) => ({
  source_id: item.source_id, date: item.date, doc_ref: item.doc_ref, doc_url: item.doc_url, party: item.party, summary: item.summary,
  amount_paise: item.amount_paise, state: item.state, reason: item.reason, voucher: gaIntVoucherOut(item.live), link_id: item.link?.id ?? null,
  link_status: item.link?.status ?? null, ...extra,
});

// Counts and totals of a list by a key.
function gaIntTally(list, key) {
  const counts = {};
  const totals = {};
  for (const x of list) {
    counts[x[key]] = (counts[x[key]] ?? 0) + 1;
    totals[x[key]] = (totals[x[key]] ?? 0) + (x.amount_paise ?? 0);
  }
  return { counts, totals };
}

// ── Preview ───────────────────────────────────────────────────────────────────────────────────

// A dry run (design §8.4): every document of the period, what it is to the books, and, for a new one, the voucher a run would make or
// the problem that stops it; the counts and totals by state. Writes ONE ga_integration_runs row (kind 'preview') and nothing else.
// A rule not saved yet previews with the source's defaults (every new document then says which ledger it lacks).
export async function gaIntPreview({ bookId, sourceType, from, to, actor, read = q, write = tx, today } = {}) {
  const by = gaIntActor(actor);
  const ctx = await gaIntContext(read, bookId, sourceType, { today });
  const window = gaIntWindowOf({ from, to }, ctx);
  const survey = await gaIntSurvey(read, ctx, window);
  const items = [];
  for (const item of survey) {
    if (item.state !== 'new') { items.push(gaIntItemOut(item)); continue; }
    const { plan, problem } = await gaIntPlanOf(read, ctx, item);
    items.push(gaIntItemOut(problem ? { ...item, state: 'problem', reason: problem } : item, { plan }));
  }
  const { counts, totals } = gaIntTally(items, 'state');
  const run = await write(async (qc, oc) => oc(
    `INSERT INTO ga_integration_runs (book_id, kind, source_type, rule_id, rule_version, mode, date_from, date_to, started_by_id, started_by,
                                      finished_at, counts, totals, status, created_by_id, created_by)
     VALUES ($1, 'preview', $2, $3, $4, $5, $6, $7, $8, $9, now(), $10::jsonb, $11::jsonb, 'done', $8, $9) RETURNING *`,
    [ctx.book.id, ctx.adapter.type, ctx.rule.id, ctx.saved ? ctx.rule.version : null, ctx.rule.mode, window.from, window.to, by.id, by.name,
      JSON.stringify(counts), JSON.stringify(totals)]));
  return {
    run: gaIntRunOut(run), source: gaIntSourceOut(ctx.adapter), rule: ctx.rule, window, counts, totals,
    items: items.slice(0, GA_INT_ITEMS_MAX), truncated: items.length > GA_INT_ITEMS_MAX,
  };
}

// ── Run ───────────────────────────────────────────────────────────────────────────────────────

// A transaction runner that puts each document of a run under a SAVEPOINT of a transaction it is handed, for a run made inside one
// (the demo seed): a document that fails rolls back to its savepoint, and the transaction goes on.
export function gaIntSavepoints(qc, oc) {
  return async fn => {
    await qc('SAVEPOINT ga_int_item');
    try {
      const out = await fn(qc, oc);
      await qc('RELEASE SAVEPOINT ga_int_item');
      return out;
    } catch (e) {
      await qc('ROLLBACK TO SAVEPOINT ga_int_item');
      throw e;
    }
  };
}

// Write a source link: insert it, or update the columns given (and last_seen_at) when it is there. `fields` names only what changes;
// money in paise. Answers the row.
const GA_INT_LINK_COLS = ['fingerprint', 'seen_fingerprint', 'voucher_id', 'status', 'message', 'doc_ref', 'doc_date', 'doc_url', 'party', 'summary',
  'amount', 'rule_version', 'last_run_id', 'posted_at', 'reversal_voucher_id', 'resolution', 'resolved_by_id', 'resolved_by', 'resolved_at',
  'resolution_note'];
async function gaIntLinkWrite(oc, { bookId, sourceType, sourceId, by }, fields) {
  const cols = GA_INT_LINK_COLS.filter(c => fields[c] !== undefined);
  const values = cols.map(c => (c === 'amount' ? (fields[c] == null ? null : gaFromPaise(fields[c])) : fields[c]));
  const marks = cols.map((c, i) => `$${i + 6}`);
  return oc(
    `INSERT INTO ga_source_links (book_id, source_type, source_id, created_by_id, created_by, updated_at${cols.map(c => `, ${c}`).join('')})
     VALUES ($1, $2, $3, $4, $5, now()${marks.map(m => `, ${m}`).join('')})
     ON CONFLICT (book_id, source_type, source_id) DO UPDATE SET last_seen_at = now(), updated_at = now()${cols.map(c => `, ${c} = EXCLUDED.${c}`).join('')}
     RETURNING *`, [bookId, sourceType, String(sourceId), by.id, by.name, ...values]);
}

// The document's own columns of a link: what it said when this run saw it.
const gaIntDocCols = (item, adapter) => ({
  doc_ref: item.doc_ref ?? null, doc_date: item.date ?? null, doc_url: gaIntSourceUrl(adapter.type, item.source_id, item.doc_url), party: item.party ?? null,
  summary: item.summary ?? null, amount: item.amount_paise ?? null,
});

async function gaIntRunItem(qc, run, ctx, item, outcome, { voucherId = null, message = null, by }) {
  await qc(
    `INSERT INTO ga_integration_run_items (book_id, run_id, source_type, source_id, outcome, voucher_id, fingerprint, doc_ref, amount, message,
                                           created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10, $11, $12)`,
    [ctx.book.id, run.id, ctx.adapter.type, item.source_id, outcome, voucherId, item.doc?.fingerprint ?? GA_INT_GONE, item.doc_ref ?? null,
      gaFromPaise(item.amount_paise ?? 0), message, by.id, by.name]);
}

// A voucher a run has just drafted, taken on per the mode (design §8.4):
//   draft (and review, for the documents a person picked)   left a draft, for a person to submit
//   submit                                                  submitted: the book's approval rule decides whether it posts now
//   post                                                    posted at once, unapproved, when its total is within the rule's auto
//                                                           limit (no limit: every one) and its month is open; above the limit, or
//                                                           in a closing month (which takes nothing without an Approver), submitted
// Answers { outcome: 'drafted' | 'submitted' | 'posted', voucher, how }.
async function gaIntFinishVoucher(qc, oc, made, rule, actor, mode) {
  if (mode === 'draft' || mode === 'review') return { outcome: 'drafted', voucher: made, how: 'draft' };
  if (mode === 'post') {
    const over = rule.auto_limit_paise != null && made.total_paise > rule.auto_limit_paise;
    if (!over) {
      const ctx = await gaVoucherCtx(qc, oc, made.id);
      try {
        return { outcome: 'posted', voucher: await gaPostLocked(qc, oc, ctx, actor), how: 'auto' };
      } catch (e) {
        if (e?.body?.code !== 'GA_PERIOD_CLOSING') throw e;
      }
    }
    const submitted = await gaSubmitVoucher(qc, oc, made.id, actor);
    return { outcome: submitted.status === 'posted' ? 'posted' : 'submitted', voucher: submitted, how: over ? 'over_limit' : 'closing_month' };
  }
  const submitted = await gaSubmitVoucher(qc, oc, made.id, actor);
  return { outcome: submitted.status === 'posted' ? 'posted' : 'submitted', voucher: submitted, how: 'submit' };
}

const GA_INT_HOW = Object.freeze({
  draft: 'drafted for a person to submit', submit: 'submitted under the book\'s approval rules', auto: 'posted within the auto limit',
  over_limit: 'above the auto limit, so submitted for approval', closing_month: 'its month is closing, so submitted for approval',
});

// One new document, in its own transaction (the header says the order of its locks): made, taken on per the mode, linked, recorded and
// audited, or found made already. Answers { outcome, voucher, message }.
async function gaIntPostItem(qc, oc, ctx, item, run, by, mode) {
  const { adapter, book, rule } = ctx;
  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_INT_DOC_LOCK, `${book.id}:${adapter.type}:${item.source_id}`]);
  const live = (await gaIntLiveOf(qc, book, adapter, { ids: [item.source_id] })).get(item.source_id) ?? null;
  const key = { bookId: book.id, sourceType: adapter.type, sourceId: item.source_id, by };
  if (live) {
    await gaIntLinkWrite(oc, key, { voucher_id: live.id, status: live.status === 'posted' ? 'posted' : 'drafted', last_run_id: run.id });
    await gaIntRunItem(qc, run, ctx, item, 'existing', { voucherId: live.id, message: 'Already in the books', by });
    return { outcome: 'existing', voucher: live, message: 'Already in the books' };
  }
  if (adapter.identity === 'id') {
    const [elsewhere] = await qc(
      `SELECT v.number, b.name FROM ga_vouchers v JOIN ga_books b ON b.id = v.book_id
        WHERE v.source_type = $1 AND v.source_id = $2 AND v.book_id <> $3 AND v.status IN ('submitted', 'posted')
          AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL LIMIT 1`, [adapter.type, Number(item.source_id), book.id]);
    if (elsewhere) throw gaError(409, 'GA_SOURCE_POSTED', `This document is already in ${elsewhere.name}'s books as ${elsewhere.number ?? 'an entry waiting for approval'}.`);
  }
  const [doc] = await adapter.load(gaIntLoadCtx(qc, ctx), { ids: [item.source_id] });
  if (!doc || doc.gone) {
    await gaIntRunItem(qc, run, ctx, item, 'skipped', { message: gaIntGoneSays(doc), by });
    return { outcome: 'skipped', voucher: null, message: gaIntGoneSays(doc) };
  }
  const buildCtx = gaIntLoadCtx(qc, ctx, { plan: false, qc, oc, actor: by });
  const built = await adapter.build(doc, buildCtx);
  const dims = rule.default_dims ?? {};
  const made = await gaCreateTaxedDraft(qc, oc, {
    book_id: book.id, voucher_type: built.voucher_type, voucher_date: built.voucher_date, narration: built.narration, reference: built.reference,
    lines: built.lines.map(l => ({ ...l, dims: { ...dims, ...(l.dims ?? {}) } })), taxes: built.taxes ?? [],
    party_ledger_id: built.party_ledger_id || null, allocation_plan: built.allocation_plan ?? null,
    source_type: adapter.type, ...(adapter.identity === 'key' ? { source_key: doc.source_id } : { source_id: Number(doc.source_id) }),
    source_fingerprint: doc.fingerprint,
  }, by, { source: 'automation' });
  const done = made.existing ? { outcome: 'existing', voucher: made, how: 'existing' } : await gaIntFinishVoucher(qc, oc, made, rule, by, mode);
  const fresh = { ...item, doc, doc_ref: doc.doc_ref, doc_url: doc.doc_url, date: doc.date, party: doc.party, summary: doc.summary, amount_paise: doc.amount_paise };
  const posted = done.voucher.status === 'posted';
  const message = done.outcome === 'existing' ? 'Already in the books' : `${GA_INT_HOW[done.how]}${buildCtx.notes.length ? ` · ${buildCtx.notes.join(' · ')}` : ''}`;
  await gaIntLinkWrite(oc, key, {
    ...gaIntDocCols(fresh, adapter), fingerprint: doc.fingerprint, seen_fingerprint: doc.fingerprint, voucher_id: done.voucher.id,
    status: posted ? 'posted' : 'drafted', message, rule_version: rule.version, last_run_id: run.id, posted_at: posted ? done.voucher.posted_at ?? new Date() : null,
    reversal_voucher_id: null, resolution: null, resolved_by_id: null, resolved_by: null, resolved_at: null, resolution_note: null,
  });
  await gaIntRunItem(qc, run, ctx, fresh, done.outcome, { voucherId: done.voucher.id, message, by });
  if (!made.existing) {
    await gaAudit(qc, {
      bookId: book.id, entity: 'voucher', entityId: done.voucher.id, action: 'automation', userId: by.id, userName: by.name, source: 'automation',
      reason: `${rule.name}, version ${rule.version} — run #${run.id} — ${gaIntDocLabel(adapter.type, doc.doc_ref)}: ${GA_INT_HOW[done.how]}`,
      after: {
        rule_id: rule.id, rule_version: rule.version, run_id: run.id, mode, how: done.how, source_type: adapter.type, source_id: doc.source_id,
        fingerprint: doc.fingerprint, doc_ref: doc.doc_ref, outcome: done.outcome,
      },
    });
  }
  return { outcome: done.outcome, voucher: done.voucher, message };
}

// The words of a refusal a document met, for its link: the business sentence, or the one fixed sentence for anything else.
const gaIntFailureOf = e => (gaIntIsProblem(e) || (e && typeof e === 'object' && Number.isInteger(e.status) && e.status < 500 && e.message)
  ? e.message : 'Something went wrong posting this document. Run it again, and tell the MD if it keeps happening.');

// Run a book's source (design §8.4): every document of the period, or the ones asked for (`sourceIds`: a retry, or the documents a
// person picked in review mode). The rule must be saved, switched on and complete; a source with no billing entity must not be posted
// by another book. New documents are made and taken on per the rule's mode (review: recorded as waiting for a person, unless picked);
// documents changed or deleted since posting become exceptions; the rest are counted. One ga_integration_runs row (kind 'run'), its
// items, and an audit row of the run (entity 'integration_run', source 'automation'). Answers { run, counts, totals, items }.
export async function gaIntRun({ bookId, sourceType, from, to, sourceIds = null, actor, read = q, itemTx = tx, today } = {}) {
  const by = gaIntActor(actor);
  const ctx = await gaIntContext(read, bookId, sourceType, { today });
  const { adapter, book, rule } = ctx;
  if (!ctx.saved) throw gaError(409, 'GA_BAD_INPUT', `${adapter.label} has no rule in ${book.name} yet. Set one up in Integrations › Rules first.`);
  if (!rule.enabled) throw gaError(409, 'GA_BAD_INPUT', `The ${rule.name} rule is switched off. Switch it on in Integrations › Rules to run it.`);
  const problems = gaIntMappingProblems(adapter, rule.mapping, await gaIntLedgerFacts(read, book.id, gaIntMappingIds(adapter, rule.mapping)));
  if (problems.length) throw gaError(409, 'GA_BAD_INPUT', `The ${rule.name} rule can't run: ${problems[0].message}`, { problems });
  const other = await gaIntPostedElsewhere(read, adapter, book.id);
  if (other) throw gaError(409, 'GA_EXISTS', `${adapter.label} are posted by ${other.name}, and a document that names no billing entity goes to one book only.`);
  let ids = null;
  if (sourceIds != null) {
    if (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > GA_INT_ITEMS_MAX
        || sourceIds.some(id => typeof id !== 'string' && !Number.isSafeInteger(id))) {
      throw gaBad(`Name the documents to run as a list of up to ${GA_INT_ITEMS_MAX} ids.`, 'source_ids');
    }
    ids = [...new Set(sourceIds.map(String))];
  }
  const window = ids ? { from: null, to: null, start: rule.post_from ?? book.books_begin } : gaIntWindowOf({ from, to }, ctx);

  // Links whose entry was reversed or discarded elsewhere since (the Day Book, an approved reversal) are settled first.
  await itemTx((qc, oc) => gaIntSettleLinks(qc, oc, { bookId: book.id, sourceType: adapter.type }));
  const run = await itemTx(async (qc, oc) => oc(
    `INSERT INTO ga_integration_runs (book_id, kind, source_type, rule_id, rule_version, mode, date_from, date_to, started_by_id, started_by,
                                      counts, totals, status, created_by_id, created_by)
     VALUES ($1, 'run', $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, '{}'::jsonb, 'running', $8, $9) RETURNING *`,
    [book.id, adapter.type, rule.id, rule.version, rule.mode, window.from, window.to, by.id, by.name]));
  const outcomes = [];
  try {
    const survey = await gaIntSurvey(read, ctx, ids ? { ids, explicit: true } : window);
    const pending = [];
    for (const item of survey) {
      if (item.state === 'new') {
        if (rule.mode === 'review' && !ids) { pending.push(item); continue; }
        const mode = rule.mode === 'review' ? 'draft' : rule.mode;
        try {
          const done = await itemTx((qc, oc) => gaIntPostItem(qc, oc, ctx, item, run, by, mode));
          outcomes.push(gaIntItemOut(item, { outcome: done.outcome, voucher: gaIntVoucherOut(done.voucher), message: done.message }));
        } catch (e) {
          const message = gaIntFailureOf(e);
          if (!gaIntIsProblem(e) && !(Number.isInteger(e?.status) && e.status < 500)) console.error('[ga-integrations] run item', adapter.type, item.source_id, e);
          await itemTx(async (qc, oc) => {
            await gaIntLinkWrite(oc, { bookId: book.id, sourceType: adapter.type, sourceId: item.source_id, by }, {
              ...gaIntDocCols(item, adapter), seen_fingerprint: item.doc?.fingerprint ?? null, status: 'failed', message, rule_version: rule.version,
              last_run_id: run.id, resolution: null, resolved_by_id: null, resolved_by: null, resolved_at: null, resolution_note: null,
            });
            await gaIntRunItem(qc, run, ctx, item, 'failed', { message, by });
          });
          outcomes.push(gaIntItemOut(item, { outcome: 'failed', message }));
        }
      } else if (item.state === 'changed' || item.state === 'deleted') {
        const seen = item.doc && !item.doc.gone ? item.doc.fingerprint : GA_INT_GONE;
        const already = item.link?.status === item.state && item.link.seen_fingerprint === seen;
        if (!already) {
          await itemTx(async (qc, oc) => {
            await gaIntLinkWrite(oc, { bookId: book.id, sourceType: adapter.type, sourceId: item.source_id, by }, {
              ...(item.doc ? gaIntDocCols(item, adapter) : {}), fingerprint: item.link?.fingerprint ?? item.live.source_fingerprint, seen_fingerprint: seen,
              voucher_id: item.live.id, status: item.state, message: item.reason, last_run_id: run.id,
              resolution: null, resolved_by_id: null, resolved_by: null, resolved_at: null, resolution_note: null,
            });
            await gaIntRunItem(qc, run, ctx, item, item.state, { voucherId: item.live.id, message: item.reason, by });
            await gaAudit(qc, {
              bookId: book.id, entity: 'voucher', entityId: item.live.id, action: 'automation', userId: by.id, userName: by.name, source: 'automation',
              reason: `${rule.name}, version ${rule.version} — run #${run.id} — ${gaIntDocLabel(adapter.type, item.doc_ref)}: ${item.reason.toLowerCase()}`,
              after: { rule_id: rule.id, rule_version: rule.version, run_id: run.id, source_type: adapter.type, source_id: item.source_id, flagged: item.state, seen_fingerprint: seen },
            });
          });
        }
        outcomes.push(gaIntItemOut(item, { outcome: item.state, message: item.reason }));
      } else if ((item.state === 'in_books' || item.state === 'waiting') && !item.link) {
        await itemTx(async (qc, oc) => gaIntLinkWrite(oc, { bookId: book.id, sourceType: adapter.type, sourceId: item.source_id, by }, {
          ...gaIntDocCols(item, adapter), fingerprint: item.live.source_fingerprint, seen_fingerprint: item.doc?.fingerprint ?? null, voucher_id: item.live.id,
          status: item.live.status === 'posted' ? 'posted' : 'drafted', message: 'Found in the books', last_run_id: run.id,
        }));
        outcomes.push(gaIntItemOut(item, { outcome: 'existing' }));
      } else {
        outcomes.push(gaIntItemOut(item, { outcome: item.state === 'skipped' ? 'skipped' : 'existing', message: item.reason }));
      }
    }
    if (pending.length) {
      await itemTx(async (qc, oc) => {
        for (const item of pending) {
          if (item.link?.status === 'pending' && item.link.seen_fingerprint === item.doc.fingerprint) continue;
          await gaIntLinkWrite(oc, { bookId: book.id, sourceType: adapter.type, sourceId: item.source_id, by }, {
            ...gaIntDocCols(item, adapter), seen_fingerprint: item.doc.fingerprint, status: 'pending', voucher_id: null,
            message: 'Waiting for a person to pick it (review mode)', rule_version: rule.version, last_run_id: run.id,
          });
          await gaIntRunItem(qc, run, ctx, item, 'pending', { message: 'Waiting for a person to pick it (review mode)', by });
        }
      });
      for (const item of pending) outcomes.push(gaIntItemOut(item, { outcome: 'pending', message: 'Waiting for a person to pick it (review mode)' }));
    }
    const { counts, totals } = gaIntTally(outcomes, 'outcome');
    const finished = await itemTx(async (qc, oc) => {
      const row = await oc(
        `UPDATE ga_integration_runs SET status = 'done', finished_at = now(), counts = $2::jsonb, totals = $3::jsonb WHERE id = $1 RETURNING *`,
        [run.id, JSON.stringify(counts), JSON.stringify(totals)]);
      await gaAudit(qc, {
        bookId: book.id, entity: 'integration_run', entityId: run.id, action: 'run', userId: by.id, userName: by.name, source: 'automation',
        reason: `${rule.name}, version ${rule.version} (${rule.mode})${ids ? `, ${ids.length} picked` : `, ${window.from} to ${window.to}`}`,
        after: { source_type: adapter.type, rule_id: rule.id, rule_version: rule.version, mode: rule.mode, window, source_ids: ids, counts, totals },
      });
      return row;
    });
    return { run: gaIntRunOut(finished), source: gaIntSourceOut(adapter), counts, totals, items: outcomes.slice(0, GA_INT_ITEMS_MAX), truncated: outcomes.length > GA_INT_ITEMS_MAX };
  } catch (e) {
    try {
      await itemTx(async (qc, oc) => oc(`UPDATE ga_integration_runs SET status = 'failed', finished_at = now(), message = $2 WHERE id = $1 RETURNING id`,
        [run.id, gaIntFailureOf(e)]));
    } catch { /* the run row says running; the History tab shows it unfinished */ }
    throw e;
  }
}

const gaIntRunOut = r => ({
  id: r.id, book_id: r.book_id, kind: r.kind, source_type: r.source_type, rule_id: r.rule_id ?? null, rule_version: r.rule_version ?? null,
  mode: r.mode ?? null, date_from: r.date_from ?? null, date_to: r.date_to ?? null, started_by: r.started_by, started_at: r.started_at,
  finished_at: r.finished_at, status: r.status, counts: r.counts ?? {}, totals: r.totals ?? {}, message: r.message ?? null,
});

// ── Source links: the document register and its exceptions ───────────────────────────────────

// What a login may do with a source link now (the screen offers it; the routes and functions check again). `voucher` is the link's
// live voucher (or null), `reversal` a reversal of it on its way (or null). PURE.
export function gaIntLinkActions(link, voucher, reversal, roles, userId) {
  const integrate = gaCan(roles, 'integrate');
  const exception = GA_INT_EXCEPTION.includes(link.status);
  const moved = link.status === 'changed' || link.status === 'deleted';
  const live = voucher && voucher.reversed_by_id == null && ['draft', 'submitted', 'posted'].includes(voucher.status);
  return {
    reverse: moved && live && voucher.status === 'posted' && !reversal && integrate && gaCan(roles, 'enter'),
    accept: moved && live && !reversal && integrate,
    discard: moved && live && voucher.status === 'draft' && integrate && (voucher.created_by_id === userId || gaCan(roles, 'admin')),
    retry: link.status === 'failed' && integrate,
    post: link.status === 'pending' && integrate,
    ignore: (link.status === 'failed' || link.status === 'pending') && integrate,
    exception,
  };
}

const GA_INT_LINK_LIST_MAX = 2000;

// The book's source links: every document an integration has seen (?status, ?source_type, ?q a search of the reference, party and
// message), or only the open exceptions (exceptions: true), newest seen first; each with its voucher, a reversal of it on its way, and
// what this login may do with it.
export async function gaIntLinks(bookId, { sourceType = null, status = null, exceptions = false, search = null, roles = [], userId = null, read = q } = {}) {
  if (sourceType != null) gaIntAdapterOf(sourceType);
  if (status != null && !['pending', 'drafted', 'posted', 'skipped', 'changed', 'deleted', 'failed'].includes(status)) {
    throw gaBad('status is one of pending, drafted, posted, skipped, changed, deleted, failed.', 'status');
  }
  const text = gaOptionalText(search, 'q', 100);
  const args = [bookId];
  const arg = v => { args.push(v); return `$${args.length}`; };
  const where = ['s.book_id = $1'];
  if (sourceType) where.push(`s.source_type = ${arg(sourceType)}`);
  if (status) where.push(`s.status = ${arg(status)}`);
  if (exceptions) where.push("s.status IN ('changed', 'deleted', 'failed')");
  if (text) {
    const like = arg(`%${text.replace(/[!%_]/g, '!$&')}%`);
    where.push(`(s.doc_ref ILIKE ${like} ESCAPE '!' OR s.party ILIKE ${like} ESCAPE '!' OR s.message ILIKE ${like} ESCAPE '!' OR s.source_id ILIKE ${like} ESCAPE '!')`);
  }
  const rows = await read(
    `SELECT s.*, v.number AS voucher_number, v.status AS voucher_status, v.voucher_type, v.total AS voucher_total, v.reversed_by_id,
            v.created_by_id AS voucher_maker_id, rv.number AS reversed_by_number,
            pr.id AS pending_reversal_id, pr.status AS pending_reversal_status,
            sr.number AS reversal_number, sr.status AS reversal_status
       FROM ga_source_links s
       LEFT JOIN ga_vouchers v ON v.id = s.voucher_id
       LEFT JOIN ga_vouchers rv ON rv.id = v.reversed_by_id
       LEFT JOIN LATERAL (SELECT r.id, r.status FROM ga_vouchers r WHERE r.reversal_of_id = s.voucher_id AND r.status IN ('draft', 'submitted')
                          ORDER BY r.id LIMIT 1) pr ON true
       LEFT JOIN ga_vouchers sr ON sr.id = s.reversal_voucher_id
      WHERE ${where.join(' AND ')}
      ORDER BY s.last_seen_at DESC, s.id DESC
      LIMIT ${GA_INT_LINK_LIST_MAX + 1}`, args);
  const links = rows.slice(0, GA_INT_LINK_LIST_MAX).map(r => {
    const voucher = r.voucher_id == null ? null : {
      id: r.voucher_id, number: r.voucher_number, status: r.voucher_status, voucher_type: r.voucher_type, total_paise: gaToPaise(r.voucher_total),
      reversed_by_id: r.reversed_by_id, reversed_by_number: r.reversed_by_number, created_by_id: r.voucher_maker_id,
    };
    const reversal = r.pending_reversal_id ? { id: r.pending_reversal_id, status: r.pending_reversal_status } : null;
    const adapter = gaIntSourceOf(r.source_type);
    return {
      id: r.id, source_type: r.source_type, source_label: adapter?.label ?? r.source_type, module: adapter?.module ?? null, source_id: r.source_id,
      status: r.status, message: r.message, doc_ref: r.doc_ref, doc_date: r.doc_date, doc_url: gaIntSourceUrl(r.source_type, r.source_id, r.doc_url),
      party: r.party, summary: r.summary, amount_paise: gaToPaise(r.amount), rule_version: r.rule_version, last_run_id: r.last_run_id,
      changed: r.fingerprint != null && r.seen_fingerprint != null && r.fingerprint !== r.seen_fingerprint,
      voucher, reversal, asked_reversal: r.reversal_voucher_id ? { id: r.reversal_voucher_id, number: r.reversal_number, status: r.reversal_status } : null,
      resolution: r.resolution, resolved_by: r.resolved_by, resolved_at: r.resolved_at, resolution_note: r.resolution_note,
      first_seen_at: r.first_seen_at, last_seen_at: r.last_seen_at, posted_at: r.posted_at,
      can: gaIntLinkActions(r, voucher, reversal, roles, userId),
    };
  });
  return { links, truncated: rows.length > GA_INT_LINK_LIST_MAX };
}

// The book a link lives in (null when there is no such link), for the routes that name a link by its id.
export async function gaIntLinkBookOf(id, { read = q } = {}) {
  const linkId = gaIdOf(id);
  if (linkId == null) return null;
  const [row] = await read('SELECT book_id FROM ga_source_links WHERE id = $1', [linkId]);
  return row ? { id: linkId, bookId: row.book_id } : null;
}

// A link and its live voucher, locked (the link FOR UPDATE), for the actions below.
async function gaIntLinkLocked(oc, id) {
  const link = await oc('SELECT * FROM ga_source_links WHERE id = $1 FOR UPDATE', [id]);
  if (!link) throw gaMissing();
  const voucher = link.voucher_id == null ? null
    : await oc('SELECT id, number, status, reversed_by_id, created_by_id, book_id, voucher_date FROM ga_vouchers WHERE id = $1', [link.voucher_id]);
  return { link, voucher };
}
const gaIntReason = (reason, what) => {
  const why = gaOptionalText(reason, 'reason', GA_INT_REASON_MAX);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', `Say why ${what}: the reason is kept with the document's trail.`);
  return why;
};
const gaIntLinkAudit = (qc, link, action, by, reason, before, after) => gaAudit(qc, {
  bookId: link.book_id, entity: 'source_link', entityId: link.id, action, userId: by.id, userName: by.name, reason, before, after,
});
const gaIntLinkSnap = l => ({ source_type: l.source_type, source_id: l.source_id, status: l.status, voucher_id: l.voucher_id, fingerprint: l.fingerprint,
  seen_fingerprint: l.seen_fingerprint, resolution: l.resolution, message: l.message });

// Reverse the posting of a changed or deleted document (design §8.4: "a reverse-it action, through the normal reversal"). The reversal is
// gaReverseVoucher's, under the book's reversal rule: an Approver's posts at once, anyone else's waits for an Approver. Once it has
// posted, a changed document goes back to pending (the next run posts it as it now stands) and a deleted one to skipped; while it waits,
// the exception stays open and names the reversal. Answers { link, reversal }.
export async function gaIntReverseLink(qc, oc, id, actor, { reason, date } = {}) {
  const by = gaIntActor(actor);
  const linkId = gaIdOf(id);
  if (linkId == null) throw gaMissing();
  const why = gaIntReason(reason, 'it is reversed');
  const { link, voucher } = await gaIntLinkLocked(oc, linkId);
  if (link.status !== 'changed' && link.status !== 'deleted') throw gaError(409, 'GA_BAD_INPUT', 'Only a document changed or deleted since posting is reversed from here.');
  if (!voucher || voucher.status !== 'posted' || voucher.reversed_by_id != null) {
    throw gaError(409, 'GA_NOT_POSTED', 'Its entry is not a posted one that stands: a draft is discarded instead, and a reversed one needs nothing.');
  }
  const what = gaIntDocLabel(link.source_type, link.doc_ref);
  // No date given: today, or the entry's own date when that is later (an entry dated ahead of today, as in a parallel run set up early).
  const today = plantDateStr();
  const day = date == null || date === '' ? (voucher.voucher_date > today ? voucher.voucher_date : today) : date;
  const reversal = await gaReverseVoucher(qc, oc, voucher.id, by, {
    date: day, reason: `${link.status === 'changed' ? 'Changed' : 'Deleted'} at the ERP (${what}): ${why}`,
  });
  // Worked out from the link as it was: a post hook that settles links (gaIntAfterReverse) may have moved the row already.
  const posted = reversal.status === 'posted';
  const status = posted ? (link.status === 'changed' ? 'pending' : 'skipped') : link.status;
  const after = await oc(
    `UPDATE ga_source_links SET reversal_voucher_id = $2, status = $3, updated_at = now(), message = $4,
            resolution = CASE WHEN $5 THEN 'reversed' ELSE NULL END, resolved_by_id = CASE WHEN $5 THEN $6::int ELSE NULL END,
            resolved_by = CASE WHEN $5 THEN $7::text ELSE NULL END, resolved_at = CASE WHEN $5 THEN now() ELSE NULL END,
            resolution_note = CASE WHEN $5 THEN $8::text ELSE NULL END
      WHERE id = $1 RETURNING *`,
    [link.id, reversal.id, status,
      posted
        ? (link.status === 'changed' ? `Reversed by ${reversal.number}: the next run posts the document as it now stands` : `Reversed by ${reversal.number}: the document is gone from the ERP`)
        : `Reversal waiting for approval (asked by ${by.name})`,
      posted, by.id, by.name, why]);
  await gaIntLinkAudit(qc, link, 'reverse', by, why, gaIntLinkSnap(link), { ...gaIntLinkSnap(after), reversal_id: reversal.id, reversal_status: reversal.status });
  return { link: after, reversal };
}

// Keep the posting of a changed or deleted document as it is (with a reason): the books accept what the document now says (a deletion
// too), so the next run finds it in the books. Answers the link.
export async function gaIntAcceptLink(qc, oc, id, actor, { reason } = {}) {
  const by = gaIntActor(actor);
  const linkId = gaIdOf(id);
  if (linkId == null) throw gaMissing();
  const why = gaIntReason(reason, 'the posting is kept');
  const { link, voucher } = await gaIntLinkLocked(oc, linkId);
  if (link.status !== 'changed' && link.status !== 'deleted') throw gaError(409, 'GA_BAD_INPUT', 'Only a document changed or deleted since posting is kept from here.');
  if (!voucher || voucher.reversed_by_id != null || !['draft', 'submitted', 'posted'].includes(voucher.status)) {
    throw gaError(409, 'GA_NOT_POSTED', 'Its entry no longer stands in the books, so there is no posting to keep.');
  }
  const after = await oc(
    `UPDATE ga_source_links SET fingerprint = COALESCE(seen_fingerprint, fingerprint), status = $2, resolution = 'accepted', resolved_by_id = $3,
            resolved_by = $4, resolved_at = now(), resolution_note = $5, message = $6, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [link.id, voucher.status === 'posted' ? 'posted' : 'drafted', by.id, by.name, why,
      `${link.status === 'changed' ? 'Change' : 'Deletion'} at the ERP accepted by ${by.name}: ${why}`]);
  await gaIntLinkAudit(qc, link, 'accept', by, why, gaIntLinkSnap(link), gaIntLinkSnap(after));
  return after;
}

// Don't post a document that failed or waits for a person (with a reason). It stays skipped while it says what it said; changed at the
// ERP, it is looked at again. Answers the link.
export async function gaIntIgnoreLink(qc, oc, id, actor, { reason } = {}) {
  const by = gaIntActor(actor);
  const linkId = gaIdOf(id);
  if (linkId == null) throw gaMissing();
  const why = gaIntReason(reason, 'it is not posted');
  const { link } = await gaIntLinkLocked(oc, linkId);
  if (link.status !== 'failed' && link.status !== 'pending') throw gaError(409, 'GA_BAD_INPUT', 'Only a document that failed, or one waiting for a person, is left unposted from here.');
  const after = await oc(
    `UPDATE ga_source_links SET status = 'skipped', resolution = 'ignored', resolved_by_id = $2, resolved_by = $3, resolved_at = now(),
            resolution_note = $4, message = $5, updated_at = now() WHERE id = $1 RETURNING *`,
    [link.id, by.id, by.name, why, `Not posted, by ${by.name}: ${why}`]);
  await gaIntLinkAudit(qc, link, 'ignore', by, why, gaIntLinkSnap(link), gaIntLinkSnap(after));
  return after;
}

// Discard the draft of a changed or deleted document (gaDiscardDraft: its maker, or an Admin). A changed document goes back to pending,
// for the next run to draft it afresh; a deleted one to skipped. Answers the link.
export async function gaIntDiscardLink(qc, oc, id, actor, { isAdmin = false } = {}) {
  const by = gaIntActor(actor);
  const linkId = gaIdOf(id);
  if (linkId == null) throw gaMissing();
  const { link, voucher } = await gaIntLinkLocked(oc, linkId);
  if (link.status !== 'changed' && link.status !== 'deleted') throw gaError(409, 'GA_BAD_INPUT', 'Only the draft of a document changed or deleted since it was drafted is discarded from here.');
  if (!voucher || voucher.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT', 'Its entry is no longer a draft: reverse it, or keep it.');
  await gaDiscardDraft(qc, oc, voucher.id, by, { isAdmin });
  const after = await oc(
    `UPDATE ga_source_links SET status = CASE WHEN status = 'changed' THEN 'pending' ELSE 'skipped' END, voucher_id = NULL,
            message = $2, updated_at = now() WHERE id = $1 RETURNING *`,
    [link.id, link.status === 'changed' ? `Draft discarded by ${by.name}: the next run drafts the document as it now stands` : `Draft discarded by ${by.name}: the document is gone from the ERP`]);
  await gaIntLinkAudit(qc, link, 'discard', by, null, gaIntLinkSnap(link), gaIntLinkSnap(after));
  return after;
}

// Settle the links whose entry was reversed or discarded elsewhere (the Day Book's Reverse or Discard, a reversal an Approver approved
// later), so nothing stays counted as an open exception that no longer is one:
//   changed  → pending   the next run posts the document as it now stands
//   deleted  → skipped   the document is gone and so is its posting
//   posted / drafted → skipped, resolution reversed (or ignored, for a discarded draft): a person took it out of the books, and a run
//                      does not put it back unless someone runs it again from Exceptions (or the document changes)
// A document re-entered with the same source (Reverse and re-enter) is pointed at its new live entry instead. `voucherIds` limits it to
// those entries (the post hook's call); otherwise every such link of the book's source. Takes the links FOR UPDATE. Audited (system).
export async function gaIntSettleLinks(qc, oc, { bookId, sourceType = null, voucherIds = null }) {
  const rows = await qc(
    `SELECT s.*, v.status AS voucher_status, v.reversed_by_id, rv.number AS reversal_number
       FROM ga_source_links s JOIN ga_vouchers v ON v.id = s.voucher_id LEFT JOIN ga_vouchers rv ON rv.id = v.reversed_by_id
      WHERE s.book_id = $1 AND ($2::text IS NULL OR s.source_type = $2) AND ($3::int[] IS NULL OR s.voucher_id = ANY($3::int[]))
        AND s.status IN ('posted', 'drafted', 'changed', 'deleted') AND (v.reversed_by_id IS NOT NULL OR v.status = 'discarded')
      ORDER BY s.id FOR UPDATE OF s`, [bookId, sourceType, voucherIds]);
  for (const s of rows) {
    const adapter = gaIntSourceOf(s.source_type);
    if (!adapter) continue;
    const live = (await gaIntLiveOf(qc, { id: bookId }, adapter, { ids: [s.source_id] })).get(s.source_id) ?? null;
    let set;
    if (live) {
      set = { voucher_id: live.id, status: live.status === 'posted' ? 'posted' : 'drafted', message: `Re-entered as ${live.number ?? 'a new entry'}` };
    } else {
      const how = s.reversed_by_id ? `reversed by ${s.reversal_number}` : 'discarded as a draft';
      if (s.status === 'changed') set = { status: 'pending', message: `Its entry was ${how}: the next run posts the document as it now stands` };
      else if (s.status === 'deleted') set = { status: 'skipped', message: `Its entry was ${how}: the document is gone from the ERP` };
      else set = { status: 'skipped', message: `Its entry was ${how} in the books: it is not posted again unless someone runs it from Integrations › Exceptions` };
      set.resolution = s.reversed_by_id ? 'reversed' : (s.status === 'changed' || s.status === 'deleted' ? s.resolution : 'ignored');
    }
    const after = await qc(
      `UPDATE ga_source_links SET status = $2, message = $3, voucher_id = COALESCE($4::int, voucher_id), resolution = COALESCE($5::text, resolution),
              resolved_at = CASE WHEN $5::text IS NULL THEN resolved_at ELSE COALESCE(resolved_at, now()) END, updated_at = now()
        WHERE id = $1 RETURNING *`, [s.id, set.status, set.message, set.voucher_id ?? null, set.resolution ?? null]);
    await gaAudit(qc, {
      bookId, entity: 'source_link', entityId: s.id, action: 'settle', userId: null, userName: 'system', source: 'system', reason: set.message,
      before: gaIntLinkSnap(s), after: gaIntLinkSnap(after[0]),
    });
  }
  return rows.length;
}

// For the post hook (ga-post-hooks.js gaAfterReverse, a wiring request): a reversal just posted, so the link of the entry it reversed is
// settled in the same transaction, and the Exceptions, the Overview and the Gateway are right at once.
export async function gaIntAfterReverse(qc, oc, originalId, reversal) {
  if (!Number.isInteger(originalId) || !reversal?.book_id) return 0;
  return gaIntSettleLinks(qc, oc, { bookId: reversal.book_id, voucherIds: [originalId] });
}

// ── History ───────────────────────────────────────────────────────────────────────────────────

// The book's runs and previews, newest first (?source_type, ?kind).
export async function gaIntRuns(bookId, { sourceType = null, kind = null, read = q } = {}) {
  if (sourceType != null) gaIntAdapterOf(sourceType);
  if (kind != null && kind !== 'run' && kind !== 'preview') throw gaBad('kind is run or preview.', 'kind');
  const rows = await read(
    `SELECT * FROM ga_integration_runs WHERE book_id = $1 AND ($2::text IS NULL OR source_type = $2) AND ($3::text IS NULL OR kind = $3)
      ORDER BY started_at DESC, id DESC LIMIT 500`, [bookId, sourceType, kind]);
  return { runs: rows.map(gaIntRunOut) };
}

// One run, with what it did to each document and the voucher it made.
export async function gaIntRunView(id, { read = q } = {}) {
  const runId = gaIdOf(id);
  if (runId == null) throw gaMissing();
  const [run] = await read('SELECT * FROM ga_integration_runs WHERE id = $1', [runId]);
  if (!run) throw gaMissing();
  const items = await read(
    `SELECT i.*, v.number AS voucher_number, v.status AS voucher_status FROM ga_integration_run_items i LEFT JOIN ga_vouchers v ON v.id = i.voucher_id
      WHERE i.run_id = $1 ORDER BY i.id`, [runId]);
  return {
    run: gaIntRunOut(run),
    items: items.map(i => ({
      id: i.id, source_type: i.source_type, source_id: i.source_id, outcome: i.outcome, doc_ref: i.doc_ref, amount_paise: gaToPaise(i.amount),
      message: i.message, voucher: i.voucher_id ? { id: i.voucher_id, number: i.voucher_number, status: i.voucher_status } : null,
      doc_url: gaIntSourceUrl(i.source_type, i.source_id, null), created_at: i.created_at,
    })),
  };
}

export async function gaIntRunBookOf(id, { read = q } = {}) {
  const runId = gaIdOf(id);
  if (runId == null) return null;
  const [row] = await read('SELECT book_id FROM ga_integration_runs WHERE id = $1', [runId]);
  return row ? { id: runId, bookId: row.book_id } : null;
}

// ── Drill-through: the ERP document behind a voucher ──────────────────────────────────────────

// The ERP document a voucher was posted from (design §8.4 / master §8.8: every posted voucher links to its source): { source_type,
// source_id, source_key, label, url, module, doc_ref, link: { status, message, changed } }. A reversal answers for the entry it
// reverses (`reverses: true`). A voucher typed by hand answers source_type null. Import sources (Tally, sheets) are named, with no ERP
// screen. `voucher` is the row (id, book_id, source_type, source_id, source_key, reversal_of_id).
// What made a voucher when it was no ERP document but another part of General Accounting (each slice's own source_type): the words the
// voucher's drawer says, and the screen of the module it opens.
const GA_INT_OWN_SOURCES = Object.freeze({
  tally: ['Imported from Tally', '/general-accounting/migration'],
  sheet: ['Imported from a spreadsheet', '/general-accounting/migration'],
  bank_line: ['Made from a bank statement line', '/general-accounting/banking/statements'],
  bank_lines: ['Made from bank statement lines', '/general-accounting/banking/statements'],
  deposit_slip: ['Made from a deposit slip', '/general-accounting/banking/cheques'],
  pdc: ['Made from a post-dated cheque', '/general-accounting/banking/cheques'],
  recurring: ['Made by a recurring entry', '/general-accounting/planning/recurring'],
  assets: ['Made by the fixed-asset register', '/general-accounting/assets'],
  yearend: ['The year-end close', '/general-accounting/setup/year-end'],
  closing_stock: ['A closing stock entry', '/general-accounting/reports/closing-stock'],
});

export async function gaIntVoucherSource(voucher, { read = q } = {}) {
  let v = voucher;
  let reverses = false;
  if (v.source_type == null && v.reversal_of_id != null) {
    const [original] = await read('SELECT id, book_id, source_type, source_id, source_key, reference FROM ga_vouchers WHERE id = $1', [v.reversal_of_id]);
    if (original?.source_type) { v = original; reverses = true; }
  }
  if (v.source_type == null) return { voucher_id: voucher.id, source_type: null, source_id: null, label: null, url: null };
  const adapter = gaIntSourceOf(v.source_type);
  const sid = v.source_id != null ? String(v.source_id) : v.source_key;
  if (!adapter) {
    const own = Object.prototype.hasOwnProperty.call(GA_INT_OWN_SOURCES, v.source_type) ? GA_INT_OWN_SOURCES[v.source_type] : null;
    return {
      voucher_id: voucher.id, source_type: v.source_type, source_id: v.source_id, source_key: v.source_key, reverses,
      label: `${reverses ? 'Reverses an entry ' : ''}${own ? (reverses ? own[0].replace(/^[A-Z]/, c => c.toLowerCase()) : own[0]) : `From ${v.source_type}`}`,
      url: own ? own[1] : null, module: own ? 'General Accounting' : null, doc_ref: v.source_key ?? null, link: null,
    };
  }
  const [link] = sid == null ? [] : await read(
    'SELECT id, status, message, doc_ref, doc_url, fingerprint, seen_fingerprint FROM ga_source_links WHERE book_id = $1 AND source_type = $2 AND source_id = $3',
    [v.book_id, v.source_type, sid]);
  const ref = link?.doc_ref ?? sid;
  return {
    voucher_id: voucher.id, source_type: v.source_type, source_id: v.source_id, source_key: v.source_key, reverses,
    label: `${reverses ? 'Reverses the posting of ' : ''}${gaIntDocLabel(v.source_type, ref)}`, url: gaIntSourceUrl(v.source_type, sid, link?.doc_url),
    module: adapter.module, doc_ref: ref,
    link: link ? { id: link.id, status: link.status, message: link.message, changed: link.fingerprint != null && link.seen_fingerprint != null && link.fingerprint !== link.seen_fingerprint } : null,
  };
}

// ── Summary (the Overview, the Gateway's attention strip) ─────────────────────────────────────

export async function gaIntSummary(bookId, { read = q } = {}) {
  const [c] = await read(
    `SELECT COUNT(*) FILTER (WHERE status = 'changed')::int AS changed, COUNT(*) FILTER (WHERE status = 'deleted')::int AS deleted,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE status = 'drafted')::int AS waiting, COUNT(*) FILTER (WHERE status = 'posted')::int AS posted
       FROM ga_source_links WHERE book_id = $1`, [bookId]);
  const [enabled] = await read('SELECT COUNT(*)::int AS n FROM ga_posting_rules WHERE book_id = $1 AND enabled', [bookId]);
  const [last] = await read(`SELECT * FROM ga_integration_runs WHERE book_id = $1 AND kind = 'run' ORDER BY started_at DESC, id DESC LIMIT 1`, [bookId]);
  return {
    exceptions: { changed: c.changed, deleted: c.deleted, failed: c.failed, total: c.changed + c.deleted + c.failed },
    pending: c.pending, waiting: c.waiting, posted: c.posted, rules_on: enabled.n, last_run: last ? gaIntRunOut(last) : null,
  };
}

// ── Demo (design §12; the common brief's DEMO DATA) ───────────────────────────────────────────

// The local preview's integrations, made through this module's own functions so every row is a real, audited workflow: the Sales
// invoices and HR salary payment batches rules on the demo book, mapped to demo ledgers (found by tax role or name, else made), switched
// on, and run once over whatever the ERP holds for the book. The local ERP demo seed holds no invoice and no payroll, so, unless
// `erpDocs` is false, two direct invoices and a receipt to invented "(Demo)" customers, and a finalised payroll month of two invented
// "(Demo)" people with one confirmed payment batch, are written into the LOCAL ERP tables first (only when the ERP has none of its own
// for the book: this never runs anywhere but a test boot or the local preview). Then one invoice is edited at the ERP and the run
// repeated, so the Exceptions tab shows a real "changed since posting". `actors` is { accountant | acct, approver | md } ({ id, name,
// roles }). Answers what it made.
export async function gaSeedIntegrationsDemo(qc, oc, { bookId, actors, erpDocs = true, today = plantDateStr() } = {}) {
  const acct = actors?.accountant ?? actors?.acct;
  const md = actors?.approver ?? actors?.md ?? actors?.owner;
  if (!acct || !md) throw new Error('gaSeedIntegrationsDemo needs actors { accountant, approver }');
  const admin = { id: md.id, name: md.name, roles: md.roles ?? ['owner', 'approver', 'admin'] };
  const runner = { id: acct.id, name: acct.name, roles: acct.roles ?? ['accountant'] };
  const book = await gaIntBookOf(qc, bookId);
  const made = { ledgers: [], erp: {}, rules: [], runs: [] };

  // Ledgers: by tax role, else by name, else made (audited by gaCreateLedger) with the tax role set (audited as an edit).
  const groups = new Map((await qc('SELECT id, name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.name.toLowerCase(), g.id]));
  const ledgerOf = async (name, groupName, role = null) => {
    let row = role ? await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND tax_role = $2 AND active ORDER BY id LIMIT 1', [bookId, role]) : null;
    row ??= await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
    if (row) return row.id;
    const ledger = await gaCreateLedger(qc, oc, { book_id: bookId, group_id: groups.get(groupName.toLowerCase()), name }, admin);
    made.ledgers.push(name);
    if (role) {
      await qc('UPDATE ga_ledgers SET tax_role = $2 WHERE id = $1', [ledger.id, role]);
      await gaAudit(qc, { bookId, entity: 'ledger', entityId: ledger.id, action: 'edit', userId: admin.id, userName: admin.name, reason: 'Demo: its tax role',
        before: { tax_role: null }, after: { tax_role: role } });
    }
    return ledger.id;
  };
  const sales = await ledgerOf('Sales of cartons (Demo)', 'Sales Accounts');
  const cgst = await ledgerOf('Output CGST', 'Duties & Taxes', 'output_cgst');
  const sgst = await ledgerOf('Output SGST', 'Duties & Taxes', 'output_sgst');
  const igst = await ledgerOf('Output IGST', 'Duties & Taxes', 'output_igst');
  const roundOff = await ledgerOf('Round off (Demo)', 'Indirect Expenses');
  const bank = await ledgerOf('Demo Bank — Current A/c ••1234', 'Bank Accounts');
  const cash = (await oc("SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = 'cash'", [bookId]))?.id ?? await ledgerOf('Cash', 'Cash-in-Hand');
  const salaryPayable = await ledgerOf('Salaries payable (Demo)', 'Current Liabilities');
  const salaries = await ledgerOf('Salaries & Wages (Demo)', 'Direct Expenses');

  // The local ERP's fictional documents, only when it has none of its own for this book, dated inside the books (the local preview's
  // books begin after today: then two weeks into their first month).
  const anchor = today >= book.books_begin ? today : gaIntAddDays(book.books_begin, 14);
  if (erpDocs) made.erp = await gaIntDemoErpDocs(qc, oc, { book, today: anchor });
  // A ledger the receivables demo made for one of the ERP's demo customers, of the same name and linked to no ERP party, is linked to
  // that customer, as a person would in Setup › Chart of accounts: a run never takes a same-named ledger over by itself.
  made.linked = [];
  for (const c of await qc(`SELECT id, name FROM customers WHERE billing_entity_id = $1 AND name LIKE '%(Demo)' ORDER BY id`, [book.billing_entity_id])) {
    const same = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2) AND party_type IS NULL', [bookId, c.name]);
    if (!same || await oc(`SELECT 1 FROM ga_ledgers WHERE book_id = $1 AND party_type = 'customer' AND party_id = $2`, [bookId, c.id])) continue;
    await gaUpdateLedger(qc, oc, same.id, { party_type: 'customer', party_id: c.id }, admin, { isAdmin: true });
    made.linked.push(c.name);
  }

  const save = async (source_type, body) => {
    const { rule } = await gaIntSaveRule(qc, oc, { book_id: bookId, source_type, version: (await gaIntRuleRow(qc, bookId, source_type))?.version ?? 0, ...body }, admin, { isAdmin: true });
    made.rules.push({ source_type, version: rule.version });
    return rule;
  };
  // The demo book may hold General Accounting's own demo invoices already (the receivables demo): its Admin confirms the ERP's are booked
  // beside them (design 2026-11-21-ga-own-invoicing §8.18), as a person would, and the confirmation is audited. Every document is invented.
  await save('sales.invoice', {
    enabled: true, mode: 'submit', reason: 'Demo: post the ERP sales invoices', confirm_double_booking: true,
    mapping: { create_parties: true, sales_ledger: sales, output_cgst: cgst, output_sgst: sgst, output_igst: igst, round_off: roundOff },
  });
  // The finalised month first (Dr salaries, Cr what is payable), then its payment (Dr payable, Cr the bank): booked and paid, Salaries
  // payable nets to nothing. The payment alone would leave it a debit.
  await save('hr.run', {
    enabled: true, mode: 'submit', reason: 'Demo: book the finalised payroll months',
    mapping: { salary_expense: salaries, salary_payable: salaryPayable, round_off: roundOff },
  });
  const channels = await qc('SELECT code FROM hr.pay_channels WHERE active ORDER BY code');
  await save('hr.payment_batch', {
    enabled: true, mode: 'submit', reason: 'Demo: post the confirmed salary payments',
    mapping: { salary_payable: salaryPayable, paid_from: bank,
      channel_ledgers: Object.fromEntries(channels.map(c => [c.code, /cash/i.test(c.code) ? cash : bank])) },
  });

  const runOnce = async type => {
    const out = await gaIntRun({ bookId, sourceType: type, actor: runner, read: qc, itemTx: gaIntSavepoints(qc, oc), today });
    made.runs.push({ source_type: type, run_id: out.run.id, counts: out.counts });
    return out;
  };
  // Each source is run once: a book the demo has run before is left as it is (a run that finds nothing new is still a run, with its
  // row and its audit), and the invoice edited afterwards is the ERP documents' first run only.
  const ranBefore = async type => Boolean(await oc(`SELECT 1 FROM ga_integration_runs WHERE book_id = $1 AND source_type = $2 AND kind = 'run' LIMIT 1`, [bookId, type]));
  const salesRan = await ranBefore('sales.invoice');
  if (!salesRan) await runOnce('sales.invoice');
  if (!(await ranBefore('hr.run'))) {
    await runOnce('hr.run');
    // The payroll journal waits for an Approver under the book's approval rules (the runner is the accountant): the demo's approver,
    // someone other than the maker, approves it the normal way, as a person would from the approval queue.
    if (md.id !== runner.id) {
      const waiting = await qc(`SELECT id FROM ga_vouchers WHERE book_id = $1 AND source_type = 'hr.run' AND status = 'submitted' ORDER BY id`, [bookId]);
      for (const v of waiting) await gaApproveVoucher(qc, oc, v.id, admin);
    }
  }
  if (!(await ranBefore('hr.payment_batch'))) await runOnce('hr.payment_batch');
  // An invoice edited at the ERP after it was posted: the next run flags it, for the Exceptions tab.
  if (made.erp?.invoices?.length && !salesRan) {
    await qc('UPDATE invoices SET notes = $2, invoice_date = invoice_date WHERE id = $1', [made.erp.invoices[0], 'Edited after posting (Demo)']);
    await qc(`UPDATE direct_invoice_lines SET rate = rate + 0.10, amount = round((qty * (rate + 0.10))::numeric, 2)::float8 WHERE invoice_id = $1`, [made.erp.invoices[0]]);
    const lines = await qc('SELECT amount, gst_pct FROM direct_invoice_lines WHERE invoice_id = $1', [made.erp.invoices[0]]);
    const subtotal = Math.round(lines.reduce((s, l) => s + l.amount * 100, 0));
    const tax = lines.reduce((s, l) => s + Math.round(l.amount * l.gst_pct), 0);
    const half = Math.floor(tax / 2);
    const gross = subtotal + tax;
    const total = Math.round(gross / 100) * 100;
    await qc('UPDATE invoices SET subtotal = $2, cgst = $3, sgst = $4, igst = 0, round_off = $5, total = $6 WHERE id = $1',
      [made.erp.invoices[0], subtotal / 100, (tax - half) / 100, half / 100, (total - gross) / 100, total / 100]);
    await runOnce('sales.invoice');
  }
  return made;
}

// The local ERP's fictional documents for the demo (see gaSeedIntegrationsDemo): "(Demo)" customers, two direct invoices of board from the
// warehouse (one intra-state, one inter-state) and a receipt against the first; and, when HR has no payroll yet, a "(Demo)" pay channel,
// two "(Demo)" people, a finalised month and one confirmed payment batch. Plain inserts into the ERP's tables, shaped as the ERP writes
// them; never run against the plant's database.
async function gaIntDemoErpDocs(qc, oc, { book, today }) {
  const out = { invoices: [], receipts: [], runs: [], batches: [] };
  const [have] = await qc(
    `SELECT COUNT(*)::int AS n FROM invoices i JOIN customers c ON c.id = i.customer_id
      WHERE COALESCE(i.billing_entity_id, c.billing_entity_id, (SELECT id FROM billing_entities WHERE is_default = 1 LIMIT 1)) = $1`, [book.billing_entity_id]);
  const material = await oc("SELECT id, name, unit FROM materials WHERE category = 'board' ORDER BY id LIMIT 1");
  if (have.n === 0 && material) {
    const customer = async (name, city, state, gstin) => (await oc('SELECT id FROM customers WHERE name = $1', [name]))?.id
      ?? (await oc(`INSERT INTO customers (name, city, state, gstin, segment, billing_entity_id) VALUES ($1, $2, $3, $4, 'pharma', $5) RETURNING id`,
        [name, city, state, gstin, book.billing_entity_id])).id;
    const bluepeak = await customer('Bluepeak Pharma LLP (Demo)', 'Mohali', 'Punjab', '03AAKFB5678R1ZQ');
    const northwind = await customer('Northwind Remedies Pvt Ltd (Demo)', 'Baddi', 'Himachal Pradesh', '02AAACN1234Q1ZM');
    const invoice = async (n, customerId, intra, qty, rate, offset) => {
      const back = gaIntAddDays(today, -offset);
      const date = back < book.books_begin ? book.books_begin : back;
      const subtotal = Math.round(qty * rate * 100);
      const tax = Math.round(subtotal * 0.05);
      const gross = subtotal + tax;
      const total = Math.round(gross / 100) * 100;
      const half = Math.floor(tax / 2);
      const inv = await oc(
        `INSERT INTO invoices (invoice_number, customer_id, invoice_date, subtotal, cgst, sgst, igst, round_off, total, notes, billing_entity_id, kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Demo invoice for General Accounting', $10, 'direct') RETURNING id`,
        [`${book.code}-TRD-DEMO-${n}`, customerId, date, subtotal / 100, intra ? (tax - half) / 100 : 0, intra ? half / 100 : 0, intra ? 0 : tax / 100,
          (total - gross) / 100, total / 100, book.billing_entity_id]);
      await qc(
        `INSERT INTO direct_invoice_lines (invoice_id, item_type, material_id, description, hsn, unit, qty, rate, amount, gst_pct)
         VALUES ($1, 'board', $2, $3, '48192010', $4, $5, $6, $7, 5)`, [inv.id, material.id, `${material.name} (Demo)`, material.unit, qty, rate, subtotal / 100]);
      out.invoices.push(inv.id);
      return { id: inv.id, total, date };
    };
    const first = await invoice(1, bluepeak, true, 1200, 7.35, 12);
    await invoice(2, northwind, false, 800, 8.1, 6);
    const pay = await oc(
      `INSERT INTO payments (payment_number, customer_id, invoice_id, amount, mode, reference, notes, received_at)
       VALUES ($1, $2, $3, $4, 'neft', 'DEMO-UTR-0001', 'Demo receipt', ($5::date + time '12:00') AT TIME ZONE 'Asia/Kolkata') RETURNING id`,
      [`${book.code}-RCPT-DEMO-1`, bluepeak, first.id, first.total / 100, first.date]);
    out.receipts.push(pay.id);
  }
  const [hrHave] = await qc('SELECT COUNT(*)::int AS n FROM hr.payment_batches');
  if (hrHave.n === 0) {
    await qc(`INSERT INTO hr.pay_channels (code, label, kind, bank_name) VALUES ('DEMO-BANK', 'Demo Bank (Demo)', 'bank', 'Demo Bank')
              ON CONFLICT (code) DO NOTHING`);
    const person = async (code, name) => (await oc('SELECT id FROM hr.people WHERE code = $1', [code]))?.id
      ?? (await oc(`INSERT INTO hr.people (code, name, department, pay_channel, firm) VALUES ($1, $2, 'Printing', 'DEMO-BANK', $3) RETURNING id`,
        [code, name, book.name])).id;
    const p1 = await person('DEMO-01', 'Asha Verma (Demo)');
    const p2 = await person('DEMO-02', 'Ravi Kumar (Demo)');
    // Last month's payroll, or this month's when last month comes before the books; paid five days after the month ends.
    const last = gaIntAddDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
    const month = `${last}-01` >= book.books_begin ? last : today.slice(0, 7);
    const monthEnd = gaIntMonthEnd(month);
    const days = Number(monthEnd.slice(8));
    const paidOn = gaIntAddDays(monthEnd, 5);
    const run = (await oc('SELECT id FROM hr.runs WHERE month = $1', [month]))?.id ?? (await oc(
      `INSERT INTO hr.runs (month, status, days_in_month, finalised_at) VALUES ($1, 'finalised', $2, now()) RETURNING id`, [month, days])).id;
    const line = (personId, gross, payable) => qc(
      `INSERT INTO hr.run_lines (run_id, person_id, basic, gross, total_deductions, net, payable, rounding, pay_channel, payment_status, breakdown)
       VALUES ($1, $2, $3::numeric, $3::numeric, 0, $3::numeric, $4::numeric, $5::numeric, 'DEMO-BANK', 'paid', '[]'::jsonb)
       ON CONFLICT (run_id, person_id) DO NOTHING`, [run, personId, gross, payable, payable - gross]);
    await line(p1, 18500, 18500);
    await line(p2, 16200, 16200);
    const batch = await oc(
      `INSERT INTO hr.payment_batches (run_id, pay_channel, count, total, status, reference, paid_on, confirmed_at, batch_no)
       VALUES ($1, 'DEMO-BANK', 2, 34700, 'confirmed', 'DEMO-NEFT-0001', $2::date, now(), 'DEMO-PAY-0001') RETURNING id`, [run, paidOn]);
    out.runs.push(run);
    out.batches.push(batch.id);
  }
  return out;
}
