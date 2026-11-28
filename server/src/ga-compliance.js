// General Accounting — Compliance (design 2026-11-20 §8.3, §10, §11; master design W1 rows A, B3, B15–B21, B29, B33–B38, B57): the
// book's tax profile, the registry of tax and legal rules (versioned, sourced, reviewed by a second person), tax codes, the HSN/SAC
// master, the compliance calendar and its items, and the connectors page. The returns data lives beside it: GST in
// ga-compliance-gst.js, TDS/TCS in ga-compliance-tds.js. The arithmetic (calendar dates, sections, formulas) is the pure
// client/src/lib/general-accounting/compliance.js, which the page uses too.
//
// The rules of the module hold here as everywhere (design §3, §9):
//   • the writes take the transaction's qc / oc and use nothing else (the pool is one client on Vercel); the route has asked
//     gaRequire who may BEFORE it opened the transaction;
//   • every write appends its gaAudit row in the same transaction, with before and after;
//   • only an ACTIVE rule drives anything (gaActiveRules / gaRuleOn): a proposed, rejected or retired one never reaches a figure;
//   • nothing is ever "filed" here: a filing made on the government portal is recorded as filed_outside, and always shown as
//     recorded by a person; filed_confirmed belongs to a configured integration — the GST portal link, filing in live mode
//     (ga-gst-returns.js), is the one there is — and a person never sets it (the API refuses it, and so does the database,
//     ga_compliance_filed_guard, unless the book's connector is configured);
//   • business judgement warns and never blocks (a QRMP choice on a turnover band that does not allow it, a tax code naming a rule
//     the book does not have yet); the registry's own integrity is strict (maker ≠ checker, one active window per rule, a
//     "verified" rule that names its official source).
// The reads take a query function, `q`: the pool's for a route outside a transaction, or a transaction's own qc.

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { GA_TAX_AREAS } from './ga-tax-rules.js';
import { gaSeedTaxRules } from './ga-tax-rules-seed.js';
import { gaRateE4, gaRateText } from './ga-tax.js';
import { gaGstinProblem, gaInStateName, gaIsInStateCode, gaPanFromGstin, gaPanProblem, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { plantDateStr } from './plant-calendar.js';
import {
  GA_AATO_BANDS, GA_CONNECTORS, gaAddDays, gaCalendarItems, gaCanMoveItem, gaEinvoiceApplies, gaFiledText, gaGstRateRuleFor, gaIsDay,
  gaItemOverdue, gaRuleOn, gaWindowsOverlap,
} from '../../client/src/lib/general-accounting/compliance.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';

export const GA_TAX_ROLES = Object.freeze(['output_cgst', 'output_sgst', 'output_igst', 'output_cess', 'input_cgst', 'input_sgst', 'input_igst',
  'input_cess', 'rcm_payable', 'tds_payable', 'tds_receivable', 'tcs_payable', 'tcs_receivable']);
const GA_SUPPLY_TYPES = ['b2b', 'b2c', 'export', 'sez', 'nil', 'exempt', 'non_gst', 'import', 'rcm'];
const RULE_KEY = /^[A-Z]{2}(\.[A-Z0-9_]{1,40}){1,6}$/;
const TAX_CODE = /^[A-Z0-9][A-Z0-9_.-]{0,29}$/;
const TAN_SHAPE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
const URL_SHAPE = /^https?:\/\/[^\s]{3,}$/i;

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
export const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting: a write with nobody to blame is a bug in the caller.
export function gaActorOf(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A compliance write needs to know who is acting: pass { id, name }');
  return { id: actor.id, name };
}

// A field that is one of a few words. Blank (absent, null, '') is `otherwise`.
export function gaWordField(value, allowed, field, what, otherwise = null) {
  if (value == null || value === '') return otherwise;
  if (typeof value !== 'string' || !allowed.includes(value)) throw gaBad(`${what} is one of ${allowed.join(', ')}.`, field);
  return value;
}

// A day field: blank is null (unless required), anything else a real day written YYYY-MM-DD.
export function gaDayField(value, field, what, { required = false } = {}) {
  if (value == null || value === '') {
    if (required) throw gaError(400, 'GA_BAD_DATE', `Give ${what}, written YYYY-MM-DD.`, { field });
    return null;
  }
  if (!gaIsDay(value)) throw gaError(400, 'GA_BAD_DATE', `${what[0].toUpperCase()}${what.slice(1)} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  return value;
}

// Text that must be there.
export function gaNeedText(value, field, what, max) {
  const text = gaOptionalText(value, field, max);
  if (!text) throw gaBad(`Give ${what}.`, field);
  return text;
}

// An amount in whole paise above zero.
export function gaPaiseField(value, field, what) {
  if (!Number.isSafeInteger(value) || value <= 0 || value >= GA_MAX_PAISE) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${what} is a whole number of paise above zero.`, { field });
  }
  return value;
}

// The JSON a write was sent. An array or a bare value is not a form.
export function gaBodyOf(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw gaBad('Send the details as a JSON object.');
  return body;
}

// The book a row belongs to, for the routes that name a row and not a book: read BEFORE the transaction (gaRequire next).
const GA_ROW_BOOK = Object.freeze({
  tax_rule: 'SELECT book_id FROM ga_tax_rules WHERE id = $1',
  tax_code: 'SELECT book_id FROM ga_tax_codes WHERE id = $1',
  hsn_code: 'SELECT book_id FROM ga_hsn_codes WHERE id = $1',
  compliance_item: 'SELECT book_id FROM ga_compliance_items WHERE id = $1',
  tds_challan: 'SELECT book_id FROM ga_tds_challans WHERE id = $1',
  tds_challan_link: 'SELECT book_id FROM ga_tds_challan_links WHERE id = $1',
});
export async function gaBookOfRow(q, what, rawId) {
  const id = gaIdOf(rawId);
  if (id == null) throw gaMissing();
  const rows = await q(GA_ROW_BOOK[what], [id]);
  return { id, bookId: rows[0]?.book_id ?? null };
}

// The book itself, with its billing entity (an ERP row, read only): name, address, state and GSTIN.
export async function gaBookFacts(q, bookId) {
  const rows = await q(
    `SELECT b.id, b.code, b.name, b.books_begin, b.billing_entity_id,
            e.name AS entity_name, e.address AS entity_address, e.city AS entity_city, e.state AS entity_state,
            e.state_code AS entity_state_code, e.gstin AS entity_gstin
       FROM ga_books b LEFT JOIN billing_entities e ON e.id = b.billing_entity_id
      WHERE b.id = $1`, [bookId]);
  if (!rows[0]) throw gaMissing();
  return rows[0];
}

// ── The tax profile ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const PROFILE_COLS = `book_id, jurisdiction, legal_name, gstin, pan, tan, state_code, gst_filing, einvoice, tds_deductor, tcs_collector,
  aato_band, notes, updated_by_id, updated_by, updated_at, created_by, created_at`;

// The book's profile as the calendar and the returns read it: each field the profile's own when it is set, else the billing
// entity's where there is one, with where it came from, and what is still To confirm. Unknowns are never guessed.
export async function gaTaxProfileView(q, bookId) {
  const book = await gaBookFacts(q, bookId);
  const profile = (await q(`SELECT ${PROFILE_COLS} FROM ga_tax_profiles WHERE book_id = $1`, [bookId]))[0] ?? null;
  const entityGstin = gaTaxId(book.entity_gstin) || null;
  const defaults = {
    legal_name: book.entity_name || null,
    gstin: entityGstin && !gaGstinProblem(entityGstin) ? entityGstin : null,
    pan: entityGstin ? gaPanFromGstin(entityGstin) : null,
    state_code: gaIsInStateCode(book.entity_state_code) ? book.entity_state_code : (entityGstin ? gaStateOfGstin(entityGstin) : null),
    address: book.entity_address || null,
    city: book.entity_city || null,
  };
  const effective = {};
  const from = {};
  for (const field of ['legal_name', 'gstin', 'pan', 'state_code']) {
    const own = profile?.[field] ?? null;
    effective[field] = own ?? defaults[field] ?? null;
    from[field] = own != null ? 'profile' : defaults[field] != null ? 'billing_entity' : null;
  }
  for (const field of ['tan', 'aato_band', 'notes']) { effective[field] = profile?.[field] ?? null; from[field] = profile?.[field] != null ? 'profile' : null; }
  for (const [field, unknown] of [['gst_filing', 'unknown'], ['einvoice', 'unknown'], ['tds_deductor', 'unknown'], ['tcs_collector', 'unknown']]) {
    effective[field] = profile?.[field] ?? unknown;
    from[field] = profile ? 'profile' : null;
  }
  effective.address = defaults.address;
  effective.city = defaults.city;
  effective.pin = (/\b([0-9]{6})\b/.exec(defaults.address || '') || [])[1] ?? null;
  effective.state_name = effective.state_code ? gaInStateName(effective.state_code) : null;
  const to_confirm = [];
  if (!effective.gstin) to_confirm.push({ field: 'gstin', message: 'GSTIN' });
  if (effective.gst_filing === 'unknown') to_confirm.push({ field: 'gst_filing', message: 'GST filing frequency (monthly or QRMP)' });
  if (effective.einvoice === 'unknown') to_confirm.push({ field: 'einvoice', message: 'Whether e-invoicing applies' });
  if (effective.tds_deductor === 'unknown') to_confirm.push({ field: 'tds_deductor', message: 'Whether this book deducts TDS' });
  if (effective.tds_deductor === 'yes' && !effective.tan) to_confirm.push({ field: 'tan', message: 'TAN (needed for TDS challans and Form 140)' });
  if (effective.tcs_collector === 'unknown') to_confirm.push({ field: 'tcs_collector', message: 'Whether this book collects TCS' });
  if (!effective.aato_band) to_confirm.push({ field: 'aato_band', message: 'Aggregate turnover band' });
  return {
    book: { id: book.id, code: book.code, name: book.name, books_begin: book.books_begin },
    profile, defaults, effective, from, to_confirm,
  };
}

// The profile a save would write, checked (PURE): identities that are not identities are refused, and so is a GSTIN whose PAN or
// state is not the profile's (one business, one identity); a QRMP choice on a turnover band above ₹5 crore is a warning.
export function gaCleanTaxProfile(body) {
  const b = gaBodyOf(body);
  const warnings = [];
  const gstin = b.gstin == null || b.gstin === '' ? null : gaTaxId(b.gstin);
  if (gstin && gaGstinProblem(gstin)) throw gaBad(gaGstinProblem(gstin), 'gstin');
  let pan = b.pan == null || b.pan === '' ? null : gaTaxId(b.pan);
  if (pan && gaPanProblem(pan)) throw gaBad(gaPanProblem(pan), 'pan');
  if (gstin && pan && gaPanFromGstin(gstin) !== pan) throw gaBad(`The PAN inside ${gstin} is ${gaPanFromGstin(gstin)}, not ${pan}. A GSTIN carries its holder's PAN.`, 'pan');
  if (gstin && !pan) pan = gaPanFromGstin(gstin);
  const tan = b.tan == null || b.tan === '' ? null : gaTaxId(b.tan);
  if (tan && !TAN_SHAPE.test(tan)) throw gaBad(`${tan} isn't a TAN: a TAN is four letters, five digits and a letter, like PTLA12345B.`, 'tan');
  let state = b.state_code == null || b.state_code === '' ? null : String(b.state_code);
  if (state && !gaIsInStateCode(state)) throw gaBad(`${state} is not a GST state code.`, 'state_code');
  if (gstin && state && gaStateOfGstin(gstin) !== state) throw gaBad(`${gstin} is registered in state ${gaStateOfGstin(gstin)}, not ${state}.`, 'state_code');
  if (gstin && !state) state = gaStateOfGstin(gstin);
  const clean = {
    legal_name: gaOptionalText(b.legal_name, 'legal_name', 200),
    gstin, pan, tan, state_code: state,
    gst_filing: gaWordField(b.gst_filing, ['monthly', 'qrmp', 'unknown'], 'gst_filing', 'The GST filing frequency', 'unknown'),
    einvoice: gaWordField(b.einvoice, ['required', 'not_required', 'unknown'], 'einvoice', 'Whether e-invoicing applies', 'unknown'),
    tds_deductor: gaWordField(b.tds_deductor, ['yes', 'no', 'unknown'], 'tds_deductor', 'Whether the book deducts TDS', 'unknown'),
    tcs_collector: gaWordField(b.tcs_collector, ['yes', 'no', 'unknown'], 'tcs_collector', 'Whether the book collects TCS', 'unknown'),
    aato_band: gaWordField(b.aato_band, Object.keys(GA_AATO_BANDS), 'aato_band', 'The turnover band'),
    notes: gaOptionalText(b.notes, 'notes', 2000),
  };
  if (clean.gst_filing === 'qrmp' && (clean.aato_band === '5_to_10cr' || clean.aato_band === '10cr_plus')) {
    warnings.push('QRMP is open to registrations with an aggregate turnover up to ₹5 crore: confirm the filing frequency with the CA.');
  }
  if (clean.tds_deductor === 'yes' && !clean.tan) warnings.push('A book that deducts TDS needs its TAN for challans and Form 140.');
  return { clean, warnings };
}

// Save the profile (insert or change), audited with before and after. Answers the view and the warnings.
export async function gaSaveTaxProfile(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const { clean, warnings } = gaCleanTaxProfile(body);
  await gaBookFacts(qc, bookId);
  const before = (await qc(`SELECT ${PROFILE_COLS} FROM ga_tax_profiles WHERE book_id = $1 FOR UPDATE`, [bookId]))[0] ?? null;
  const after = await oc(
    `INSERT INTO ga_tax_profiles (book_id, legal_name, gstin, pan, tan, state_code, gst_filing, einvoice, tds_deductor, tcs_collector, aato_band,
                                  notes, updated_by_id, updated_by, updated_at, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now(), $13, $14)
     ON CONFLICT (book_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, gstin = EXCLUDED.gstin, pan = EXCLUDED.pan, tan = EXCLUDED.tan,
       state_code = EXCLUDED.state_code, gst_filing = EXCLUDED.gst_filing, einvoice = EXCLUDED.einvoice, tds_deductor = EXCLUDED.tds_deductor,
       tcs_collector = EXCLUDED.tcs_collector, aato_band = EXCLUDED.aato_band, notes = EXCLUDED.notes,
       updated_by_id = EXCLUDED.updated_by_id, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING ${PROFILE_COLS}`,
    [bookId, clean.legal_name, clean.gstin, clean.pan, clean.tan, clean.state_code, clean.gst_filing, clean.einvoice, clean.tds_deductor,
      clean.tcs_collector, clean.aato_band, clean.notes, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'tax_profile', entityId: bookId, action: before ? 'update' : 'create', userId: by.id, userName: by.name,
    before, after, reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : null,
  });
  return { ...(await gaTaxProfileView(qc, bookId)), warnings };
}

// ── The rules registry ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const RULE_COLS = `id, book_id, jurisdiction, area, rule_key, version, title, params, applicability, effective_from, effective_to, source_title,
  source_url, source_kind, last_verified_on, verified_by, confidence, status, proposed_by_id, proposed_by, proposed_at, change_reason,
  reviewed_by_id, reviewed_by, reviewed_at, review_note, supersedes_id, created_at`;

// Every version of the book's rules, by area and key, the newest version first; `in_force` says which is active on `today`.
export async function gaListTaxRules(q, bookId, { area = null, status = null, today = plantDateStr() } = {}) {
  if (area != null && !GA_TAX_AREAS.includes(area)) throw gaBad(`A rule's area is one of ${GA_TAX_AREAS.join(', ')}.`, 'area');
  if (status != null && !['proposed', 'active', 'rejected', 'retired'].includes(status)) throw gaBad('A rule\'s status is proposed, active, rejected or retired.', 'status');
  const rows = await q(
    `SELECT ${RULE_COLS} FROM ga_tax_rules
      WHERE book_id = $1 AND ($2::text IS NULL OR area = $2::text) AND ($3::text IS NULL OR status = $3::text)
      ORDER BY area, rule_key, version DESC, id DESC`, [bookId, area, status]);
  const active = rows.filter(r => r.status === 'active');
  return rows.map(r => ({ ...r, in_force: r.status === 'active' && gaRuleOn(active, r.rule_key, today)?.id === r.id }));
}

// One rule, every version of its key and the key's history (the audit rows of every version), oldest first.
export async function gaTaxRuleView(q, id) {
  const rule = (await q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE id = $1`, [id]))[0];
  if (!rule) throw gaMissing();
  const today = plantDateStr();
  const rows = await q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 ORDER BY version DESC, id DESC`,
    [rule.book_id, rule.rule_key]);
  const inForce = gaRuleOn(rows.filter(r => r.status === 'active'), rule.rule_key, today);
  const versions = rows.map(r => ({ ...r, in_force: inForce?.id === r.id }));
  const history = await q(
    `SELECT id, entity_id, action, user_id, user_name, reason, before, after, source, at FROM ga_audit_log
      WHERE book_id = $1 AND entity = 'tax_rule' AND entity_id = ANY($2::int[]) ORDER BY at, id`,
    [rule.book_id, versions.map(v => v.id)]);
  return { rule, versions, history };
}

// A rule's params, checked for the shapes the code reads (see ga-tax-rules-seed.js). PURE. Answers the problem, or null.
export function gaRuleParamsProblem(area, params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return 'A rule\'s params are a JSON object.';
  const day = v => typeof v === 'string' && /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(v);
  const dueDay = v => Number.isInteger(v) && v >= 1 && v <= 31;
  const rateOk = v => { try { gaRateE4(v); return true; } catch { return false; } };
  if (area === 'gst_rate') {
    if (!Array.isArray(params.hsn_prefixes) || params.hsn_prefixes.length === 0 || params.hsn_prefixes.some(p => typeof p !== 'string' || !/^[0-9]{2,8}$/.test(p))) {
      return 'A GST rate rule names its HSN prefixes: hsn_prefixes, a list of 2 to 8 digits each.';
    }
    if (!rateOk(params.rate)) return 'A GST rate rule gives its rate: a percentage with at most four decimals.';
  }
  if (params.rates != null) {
    if (typeof params.rates !== 'object' || Array.isArray(params.rates)) return 'rates is an object of deductee kind to percentage.';
    for (const [kind, rate] of Object.entries(params.rates)) {
      if (!['individual_huf', 'company', 'firm', 'other', 'no_pan'].includes(kind)) return `rates.${kind} is not a deductee kind.`;
      if (rate != null && !rateOk(rate)) return `rates.${kind} is not a percentage.`;
    }
  }
  for (const t of ['threshold_single', 'threshold_aggregate', 'threshold_monthly']) {
    if (params[t] != null && !(Number.isSafeInteger(params[t]) && params[t] >= 0)) return `${t} is a whole number of rupees.`;
  }
  if (params.return != null) {
    if (typeof params.return !== 'string' || !params.return.trim()) return 'return names the return or payment, like GSTR-1.';
    if (!['by_filing', 'monthly', 'quarterly', 'annual'].includes(params.frequency)) return 'frequency is by_filing, monthly, quarterly or annual.';
    if (params.needs != null && !['gst', 'tds'].includes(params.needs)) return 'needs is gst or tds.';
    if (params.monthly != null && !dueDay(params.monthly.due_day)) return 'monthly.due_day is a day of the month, 1 to 31.';
    if (params.qrmp != null) {
      if (params.qrmp.due_day != null && !dueDay(params.qrmp.due_day)) return 'qrmp.due_day is a day of the month, 1 to 31.';
      const byState = params.qrmp.qrmp_due_day_by_state;
      if (byState != null && (typeof byState !== 'object' || Object.entries(byState).some(([s, d]) => !gaIsInStateCode(s) || !dueDay(d)))) {
        return 'qrmp.qrmp_due_day_by_state maps GST state codes to days of the month.';
      }
    }
    if (params.quarterly != null && (typeof params.quarterly.due !== 'object' || ['Q1', 'Q2', 'Q3', 'Q4'].some(k => !day(params.quarterly.due?.[k])))) {
      return 'quarterly.due gives Q1 to Q4 each as MM-DD.';
    }
    if (params.annual != null && !day(params.annual.due)) return 'annual.due is MM-DD.';
    if (params.march_due != null && !day(params.march_due)) return 'march_due is MM-DD.';
    if (params.frequency === 'monthly' && !params.monthly) return 'A monthly rule gives monthly.due_day.';
    if (params.frequency === 'quarterly' && !params.quarterly) return 'A quarterly rule gives quarterly.due.';
    if (params.frequency === 'annual' && !params.annual) return 'An annual rule gives annual.due.';
  }
  return null;
}

// A proposal checked before anything is asked of the database (PURE). change_reason is required: a version says why it exists.
export function gaCleanRuleProposal(body) {
  const b = gaBodyOf(body);
  const ruleKey = typeof b.rule_key === 'string' ? b.rule_key.trim() : '';
  if (!RULE_KEY.test(ruleKey)) throw gaBad('A rule key is a country code and dotted parts in capitals, like IN.GST.RATE.4819.', 'rule_key');
  const area = gaWordField(b.area, GA_TAX_AREAS, 'area', 'A rule\'s area');
  if (!area) throw gaBad(`Say the rule's area: ${GA_TAX_AREAS.join(', ')}.`, 'area');
  const params = b.params ?? {};
  const problem = gaRuleParamsProblem(area, params);
  if (problem) throw gaBad(problem, 'params');
  const from = gaDayField(b.effective_from, 'effective_from', 'the day the rule takes effect', { required: true });
  const to = gaDayField(b.effective_to, 'effective_to', 'the day the rule ends');
  if (to && to < from) throw gaBad('A rule ends on or after the day it takes effect.', 'effective_to');
  const sourceUrl = gaOptionalText(b.source_url, 'source_url', 1000);
  if (sourceUrl && !URL_SHAPE.test(sourceUrl)) throw gaBad('The source is a web address starting with http:// or https://.', 'source_url');
  const sourceKind = gaWordField(b.source_kind, ['official', 'secondary'], 'source_kind', 'The kind of source');
  const confidence = gaWordField(b.confidence, ['verified', 'needs_professional_confirmation'], 'confidence', 'The confidence', 'needs_professional_confirmation');
  const verifiedOn = gaDayField(b.last_verified_on, 'last_verified_on', 'the day the source was last checked');
  if (confidence === 'verified' && (sourceKind !== 'official' || !sourceUrl || !verifiedOn)) {
    throw gaBad('A rule marked verified names its official source (its web address) and the day it was checked. Otherwise mark it as needing professional confirmation.', 'confidence');
  }
  const reason = typeof b.change_reason === 'string' ? b.change_reason.trim() : '';
  if (!reason) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why this version is proposed: what changed, or where it comes from.', { field: 'change_reason' });
  return {
    rule_key: ruleKey, area, params, effective_from: from, effective_to: to,
    title: gaNeedText(b.title, 'title', 'the rule a title', 300),
    applicability: gaNeedText(b.applicability, 'applicability', 'when the rule applies', 4000),
    source_title: gaOptionalText(b.source_title, 'source_title', 500), source_url: sourceUrl, source_kind: sourceKind,
    last_verified_on: verifiedOn, verified_by: gaOptionalText(b.verified_by, 'verified_by', 200), confidence,
    change_reason: reason.slice(0, 1000), supersedes_id: b.supersedes_id == null || b.supersedes_id === '' ? null : gaIdOf(b.supersedes_id),
  };
}

// Propose a version of a rule (a new key starts at version 1). It drives nothing until another person reviews it. A key keeps its
// area. A version of a key with an active version supersedes the one in force on its first day (or the newest active one) unless it
// names another of the key's versions. Answers the proposed rule.
export async function gaProposeTaxRule(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const p = gaCleanRuleProposal(body);
  // One proposal at a time per key, so two cannot take the same version number.
  await oc('SELECT pg_advisory_xact_lock(764104, hashtext($1))', [`${bookId}:${p.rule_key}`]);
  const versions = await qc(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 ORDER BY version DESC`, [bookId, p.rule_key]);
  if (versions.length && versions[0].area !== p.area) {
    throw gaBad(`${p.rule_key} is a rule of the ${versions[0].area} area; a new version keeps it.`, 'area');
  }
  let supersedes = null;
  if (p.supersedes_id != null) {
    supersedes = versions.find(v => v.id === p.supersedes_id) ?? null;
    if (!supersedes) throw gaError(409, 'GA_WRONG_BOOK', 'A version supersedes another version of the same rule in the same book.', { field: 'supersedes_id' });
  } else {
    const active = versions.filter(v => v.status === 'active');
    supersedes = gaRuleOn(active, p.rule_key, p.effective_from) ?? active[0] ?? null;
  }
  const version = versions.length ? versions[0].version + 1 : 1;
  const row = await oc(
    `INSERT INTO ga_tax_rules (book_id, jurisdiction, area, rule_key, version, title, params, applicability, effective_from, effective_to,
                               source_title, source_url, source_kind, last_verified_on, verified_by, confidence, status, proposed_by_id,
                               proposed_by, change_reason, supersedes_id, created_by_id, created_by)
     VALUES ($1, 'IN', $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'proposed', $16, $17, $18, $19, $16, $17)
     RETURNING ${RULE_COLS}`,
    [bookId, p.area, p.rule_key, version, p.title, JSON.stringify(p.params), p.applicability, p.effective_from, p.effective_to,
      p.source_title, p.source_url, p.source_kind, p.last_verified_on, p.verified_by, p.confidence, by.id, by.name, p.change_reason, supersedes?.id ?? null]);
  await gaAudit(qc, { bookId, entity: 'tax_rule', entityId: row.id, action: 'propose', userId: by.id, userName: by.name, reason: p.change_reason, after: row });
  return row;
}

// Review a proposed rule: approve it (it becomes active) or reject it. Maker ≠ checker: whoever proposed a version never approves
// it. Approving a version the professional must confirm needs a note saying who confirmed it. An approval never leaves two active
// windows of one key overlapping. The active version it supersedes, when that began earlier, ends the day before this one begins;
// when that began the same day, this one replaces it: it is retired (Ruling P9). Either change is audited ('supersede'). A version
// that would begin BEFORE the version it supersedes is refused, and so is any other overlap. Answers { rule, superseded }.
export async function gaReviewTaxRule(qc, oc, id, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const decision = gaWordField(b.decision, ['approve', 'reject'], 'decision', 'A review');
  if (!decision) throw gaBad('Say whether you approve or reject the rule.', 'decision');
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 1000) : '';
  const rule = await oc(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE id = $1 FOR UPDATE`, [id]);
  if (!rule) throw gaMissing();
  if (rule.status !== 'proposed') throw gaError(409, 'GA_BAD_TRANSITION', `This version is ${rule.status}, so it is not waiting for a review.`);
  if (decision === 'reject') {
    if (!note) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the rule is rejected.', { field: 'note' });
    const after = await oc(
      `UPDATE ga_tax_rules SET status = 'rejected', reviewed_by_id = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
        WHERE id = $1 RETURNING ${RULE_COLS}`, [id, by.id, by.name, note]);
    await gaAudit(qc, { bookId: rule.book_id, entity: 'tax_rule', entityId: id, action: 'reject', userId: by.id, userName: by.name, reason: note, before: rule, after });
    return { rule: after, superseded: null };
  }
  if (rule.proposed_by_id != null && rule.proposed_by_id === by.id) {
    throw gaError(403, 'GA_OWN_VOUCHER', 'You proposed this version, so another person reviews it (maker ≠ checker).');
  }
  if (rule.confidence === 'needs_professional_confirmation' && !note) {
    throw gaError(400, 'GA_REASON_REQUIRED', 'This rule needs professional confirmation: say who confirmed it, and when, before approving it.', { field: 'note' });
  }
  // Every active version of the key, locked, so two approvals cannot both find the windows free.
  await oc('SELECT pg_advisory_xact_lock(764104, hashtext($1))', [`${rule.book_id}:${rule.rule_key}`]);
  const active = await qc(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 AND status = 'active' AND id <> $3 FOR UPDATE`,
    [rule.book_id, rule.rule_key, id]);
  let superseded = null;
  for (const other of active) {
    if (!gaWindowsOverlap(other, rule)) continue;
    if (other.id === rule.supersedes_id && other.effective_from < rule.effective_from) {
      const end = gaAddDays(rule.effective_from, -1);
      superseded = await oc(`UPDATE ga_tax_rules SET effective_to = $2 WHERE id = $1 RETURNING ${RULE_COLS}`, [other.id, end]);
      await gaAudit(qc, {
        bookId: rule.book_id, entity: 'tax_rule', entityId: other.id, action: 'supersede', userId: by.id, userName: by.name,
        reason: `Ends on ${end}: version ${rule.version} takes effect on ${rule.effective_from}.`, before: other, after: superseded,
      });
      continue;
    }
    // The same first day: this version replaces the one it supersedes, which is retired as gaRetireTaxRule retires one.
    if (other.id === rule.supersedes_id && other.effective_from === rule.effective_from) {
      superseded = await oc(`UPDATE ga_tax_rules SET status = 'retired' WHERE id = $1 RETURNING ${RULE_COLS}`, [other.id]);
      await gaAudit(qc, {
        bookId: rule.book_id, entity: 'tax_rule', entityId: other.id, action: 'supersede', userId: by.id, userName: by.name,
        reason: `Replaced from its first day by version ${rule.version}.`, before: other, after: superseded,
      });
      continue;
    }
    throw gaError(409, 'GA_BAD_TRANSITION', `Version ${other.version} of ${rule.rule_key} is active from ${other.effective_from}`
      + `${other.effective_to ? ` to ${other.effective_to}` : ''}, which overlaps this one. Retire it first, or propose this version to supersede it.`);
  }
  const after = await oc(
    `UPDATE ga_tax_rules SET status = 'active', reviewed_by_id = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
      WHERE id = $1 RETURNING ${RULE_COLS}`, [id, by.id, by.name, note || null]);
  await gaAudit(qc, { bookId: rule.book_id, entity: 'tax_rule', entityId: id, action: 'review', userId: by.id, userName: by.name, reason: note || 'Approved', before: rule, after });
  return { rule: after, superseded };
}

// Retire an active rule, with a reason: it drives nothing from now on. Answers the rule.
export async function gaRetireTaxRule(qc, oc, id, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 1000) : '';
  if (!reason) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the rule is retired.', { field: 'reason' });
  const rule = await oc(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE id = $1 FOR UPDATE`, [id]);
  if (!rule) throw gaMissing();
  if (rule.status !== 'active') throw gaError(409, 'GA_BAD_TRANSITION', `This version is ${rule.status}; only an active rule is retired.`);
  const after = await oc(`UPDATE ga_tax_rules SET status = 'retired' WHERE id = $1 RETURNING ${RULE_COLS}`, [id]);
  await gaAudit(qc, { bookId: rule.book_id, entity: 'tax_rule', entityId: id, action: 'retire', userId: by.id, userName: by.name, reason, before: rule, after });
  return after;
}

// The seed, from a button: the sourced rules the book does not have yet, proposed by the person who pressed it.
export async function gaSeedRulesFor(qc, oc, bookId, actor) {
  const by = gaActorOf(actor);
  return gaSeedTaxRules(qc, oc, { bookId, actor: by, source: 'ui' });
}

// ── Tax codes ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const CODE_COLS = `id, book_id, code, kind, label, rule_key, default_ledgers, active, rate, supply_type, section_code, notes, updated_by, updated_at,
  created_by, created_at`;

export async function gaListTaxCodes(q, bookId) {
  const codes = await q(`SELECT ${CODE_COLS} FROM ga_tax_codes WHERE book_id = $1 ORDER BY kind, code`, [bookId]);
  const ledgers = await q('SELECT id, name, tax_role FROM ga_ledgers WHERE book_id = $1 AND tax_role IS NOT NULL ORDER BY name', [bookId]);
  const keys = new Set((await q('SELECT DISTINCT rule_key FROM ga_tax_rules WHERE book_id = $1', [bookId])).map(r => r.rule_key));
  const names = new Map(ledgers.map(l => [l.id, l.name]));
  return {
    codes: codes.map(c => ({
      ...c, rate: c.rate == null ? null : Number(c.rate), rule_known: c.rule_key == null || keys.has(c.rule_key),
      ledgers: Object.entries(c.default_ledgers || {}).map(([role, ledgerId]) => ({ role, ledger_id: ledgerId, name: names.get(ledgerId) ?? null })),
    })),
    tax_ledgers: ledgers,
  };
}

// A tax code checked (PURE but for the ledgers, which the caller checks are the book's).
export function gaCleanTaxCode(body, { partial = false } = {}) {
  const b = gaBodyOf(body);
  const out = {};
  if (!partial || b.code !== undefined) {
    const code = typeof b.code === 'string' ? b.code.trim().toUpperCase() : '';
    if (!TAX_CODE.test(code)) throw gaBad('A tax code is up to 30 capitals, digits, dots, dashes or underscores, like GST18.', 'code');
    out.code = code;
  }
  if (!partial || b.kind !== undefined) {
    out.kind = gaWordField(b.kind, ['gst', 'tds', 'tcs'], 'kind', 'A tax code\'s kind');
    if (!out.kind) throw gaBad('Say whether the code is for GST, TDS or TCS.', 'kind');
  }
  if (!partial || b.label !== undefined) out.label = gaNeedText(b.label, 'label', 'the code a label', 200);
  if (!partial || b.rule_key !== undefined) {
    const key = b.rule_key == null || b.rule_key === '' ? null : String(b.rule_key).trim();
    if (key && !RULE_KEY.test(key)) throw gaBad('A rule key looks like IN.GST.RATE.4819.', 'rule_key');
    out.rule_key = key;
  }
  if (!partial || b.rate !== undefined) out.rate = b.rate == null || b.rate === '' ? null : gaRateText(gaRateE4(b.rate, 'rate'));
  if (!partial || b.supply_type !== undefined) out.supply_type = gaWordField(b.supply_type, GA_SUPPLY_TYPES, 'supply_type', 'The supply type');
  if (!partial || b.section_code !== undefined) out.section_code = gaOptionalText(b.section_code, 'section_code', 50);
  if (!partial || b.notes !== undefined) out.notes = gaOptionalText(b.notes, 'notes', 1000);
  if (!partial || b.active !== undefined) {
    if (b.active !== undefined && typeof b.active !== 'boolean') throw gaBad('Active is true or false.', 'active');
    out.active = b.active !== false;
  }
  if (!partial || b.default_ledgers !== undefined) {
    const map = b.default_ledgers ?? {};
    if (map === null || typeof map !== 'object' || Array.isArray(map)) throw gaBad('The default ledgers are an object of tax role to ledger id.', 'default_ledgers');
    const clean = {};
    for (const [role, raw] of Object.entries(map)) {
      if (!GA_TAX_ROLES.includes(role)) throw gaBad(`${role} is not a tax role.`, 'default_ledgers');
      if (raw == null || raw === '') continue;
      const ledgerId = gaIdOf(raw);
      if (ledgerId == null) throw gaBad(`The ledger for ${role} isn't a ledger id.`, 'default_ledgers');
      clean[role] = ledgerId;
    }
    out.default_ledgers = clean;
  }
  return out;
}

async function gaCheckCodeLedgers(qc, bookId, map) {
  const ids = [...new Set(Object.values(map || {}))];
  if (!ids.length) return;
  const known = new Set((await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, ids])).map(r => r.id));
  const missing = ids.find(i => !known.has(i));
  if (missing != null) throw gaError(409, 'GA_WRONG_BOOK', `Ledger ${missing} isn't one of this book's ledgers.`, { field: 'default_ledgers' });
}

const gaCodeWarnings = async (qc, bookId, code) => {
  const out = [];
  if (code.rule_key && !(await qc('SELECT 1 FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 LIMIT 1', [bookId, code.rule_key])).length) {
    out.push(`This book has no rule ${code.rule_key} yet: the code works once the rule is proposed and reviewed.`);
  }
  return out;
};

export async function gaCreateTaxCode(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const c = gaCleanTaxCode(body);
  await gaCheckCodeLedgers(qc, bookId, c.default_ledgers);
  if ((await qc('SELECT 1 FROM ga_tax_codes WHERE book_id = $1 AND code = $2', [bookId, c.code])).length) {
    throw gaError(409, 'GA_EXISTS', `This book already has a tax code ${c.code}.`, { field: 'code' });
  }
  const row = await oc(
    `INSERT INTO ga_tax_codes (book_id, code, kind, label, rule_key, default_ledgers, active, rate, supply_type, section_code, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::numeric, $9, $10, $11, $12, $13) RETURNING ${CODE_COLS}`,
    [bookId, c.code, c.kind, c.label, c.rule_key, JSON.stringify(c.default_ledgers), c.active, c.rate, c.supply_type, c.section_code, c.notes, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'tax_code', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return { code: row, warnings: await gaCodeWarnings(qc, bookId, c) };
}

export async function gaUpdateTaxCode(qc, oc, id, body, actor) {
  const by = gaActorOf(actor);
  const before = await oc(`SELECT ${CODE_COLS} FROM ga_tax_codes WHERE id = $1 FOR UPDATE`, [id]);
  if (!before) throw gaMissing();
  const c = gaCleanTaxCode(body, { partial: true });
  if (c.code !== undefined && c.code !== before.code) throw gaBad('A tax code keeps its code; make a new one instead.', 'code');
  if (c.default_ledgers) await gaCheckCodeLedgers(qc, before.book_id, c.default_ledgers);
  const next = { ...before, ...c };
  const after = await oc(
    `UPDATE ga_tax_codes SET kind = $2, label = $3, rule_key = $4, default_ledgers = $5::jsonb, active = $6, rate = $7::numeric, supply_type = $8,
            section_code = $9, notes = $10, updated_by_id = $11, updated_by = $12, updated_at = now()
      WHERE id = $1 RETURNING ${CODE_COLS}`,
    [id, next.kind, next.label, next.rule_key, JSON.stringify(next.default_ledgers || {}), next.active, next.rate == null ? null : String(next.rate),
      next.supply_type, next.section_code, next.notes, by.id, by.name]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'tax_code', entityId: id, action: 'update', userId: by.id, userName: by.name, before, after });
  return { code: after, warnings: await gaCodeWarnings(qc, before.book_id, next) };
}

// The codes a book starts with (master design row B3; brief: GST 0/5/12/18/28/exempt/nil/non-GST, the TDS items, TCS), each pointing
// at its rule and at the book's ledgers that carry the matching tax roles. Codes the book already has are left as they are.
export const GA_DEFAULT_TAX_CODES = Object.freeze([
  ...[0, 5, 12, 18, 28].map(rate => ({ code: `GST${rate}`, kind: 'gst', label: `GST ${rate}%`, rate, supply_type: null, rule_key: 'IN.GST.SUPPLY.SPLIT',
    roles: ['output_cgst', 'output_sgst', 'output_igst', 'input_cgst', 'input_sgst', 'input_igst'] })),
  { code: 'GST-EXEMPT', kind: 'gst', label: 'GST exempt supply', rate: 0, supply_type: 'exempt', rule_key: 'IN.GST.SUPPLY.SPLIT', roles: [] },
  { code: 'GST-NIL', kind: 'gst', label: 'GST nil-rated supply', rate: 0, supply_type: 'nil', rule_key: 'IN.GST.SUPPLY.SPLIT', roles: [] },
  { code: 'NON-GST', kind: 'gst', label: 'Non-GST supply', rate: null, supply_type: 'non_gst', rule_key: null, roles: [] },
  { code: 'TDS-CONTRACT', kind: 'tds', label: 'TDS — contractors, s.393(1) item 6(i)', section_code: '393(1) 6(i)', rule_key: 'IN.TDS.393.CONTRACT', roles: ['tds_payable'] },
  { code: 'TDS-PROF', kind: 'tds', label: 'TDS — professional or technical fees, s.393(1) item 6(iii)', section_code: '393(1) 6(iii)', rule_key: 'IN.TDS.393.PROF', roles: ['tds_payable'] },
  { code: 'TDS-RENT', kind: 'tds', label: 'TDS — rent, s.393(1) item 2(ii)', section_code: '393(1) 2(ii)', rule_key: 'IN.TDS.393.RENT', roles: ['tds_payable'] },
  { code: 'TDS-COMMISSION', kind: 'tds', label: 'TDS — commission or brokerage, s.393(1) item 1(ii)', section_code: '393(1) 1(ii)', rule_key: 'IN.TDS.393.COMMISSION', roles: ['tds_payable'] },
  { code: 'TDS-GOODS', kind: 'tds', label: 'TDS — purchase of goods, s.393(1) item 8(ii)', section_code: '393(1) 8(ii)', rule_key: 'IN.TDS.393.GOODS', roles: ['tds_payable'] },
  // the TDS natures the income-tax research of 2026-11-21 added (the fee variants of IN.TDS.393.PROF are picked on the form, not coded)
  { code: 'TDS-INTEREST', kind: 'tds', label: 'TDS — interest other than on securities, s.393(1) item 5(iii)', section_code: '393(1) 5(iii)', rule_key: 'IN.TDS.393.INTEREST_OTHER', roles: ['tds_payable'] },
  // the TDS is the associate's who receives the benefit, never the gift seller's: a client's Diwali gift is not 10% off the shop's bill
  { code: 'TDS-BENEFIT', kind: 'tds', label: 'TDS — benefit or perquisite to a business associate (deduct from the associate, never from the seller of the gift), s.393(1) item 8(iv)', section_code: '393(1) 8(iv)', rule_key: 'IN.TDS.393.BENEFIT', roles: ['tds_payable'] },
  { code: 'TDS-RECEIVABLE', kind: 'tds', label: 'TDS deducted by customers (receivable)', section_code: null, rule_key: null, roles: ['tds_receivable'] },
  { code: 'TCS-SCRAP', kind: 'tcs', label: 'TCS — sale of scrap, s.394(1) item 4', section_code: '394(1) 4', rule_key: 'IN.TCS.SCRAP', roles: ['tcs_payable'] },
]);

export async function gaSeedTaxCodes(qc, oc, bookId, actor) {
  const by = gaActorOf(actor);
  await oc('SELECT pg_advisory_xact_lock(764105, $1)', [bookId]);
  const have = new Set((await qc('SELECT code FROM ga_tax_codes WHERE book_id = $1', [bookId])).map(r => r.code));
  const ledgers = await qc('SELECT id, tax_role FROM ga_ledgers WHERE book_id = $1 AND tax_role IS NOT NULL AND active ORDER BY id', [bookId]);
  const byRole = new Map();
  for (const l of ledgers) if (!byRole.has(l.tax_role)) byRole.set(l.tax_role, l.id);
  const created = [];
  for (const d of GA_DEFAULT_TAX_CODES) {
    if (have.has(d.code)) continue;
    const map = Object.fromEntries(d.roles.filter(r => byRole.has(r)).map(r => [r, byRole.get(r)]));
    const row = await oc(
      `INSERT INTO ga_tax_codes (book_id, code, kind, label, rule_key, default_ledgers, active, rate, supply_type, section_code, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, $7::numeric, $8, $9, $10, $11) RETURNING ${CODE_COLS}`,
      [bookId, d.code, d.kind, d.label, d.rule_key, JSON.stringify(map), d.rate == null ? null : String(d.rate), d.supply_type ?? null, d.section_code ?? null, by.id, by.name]);
    await gaAudit(qc, { bookId, entity: 'tax_code', entityId: row.id, action: 'create', userId: by.id, userName: by.name, reason: 'Default tax codes', after: row });
    created.push(row.code);
  }
  return { created, skipped: GA_DEFAULT_TAX_CODES.length - created.length };
}

// ── HSN / SAC master ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const HSN_COLS = 'id, book_id, code, description, kind, gst_rule_key, uqc, active, notes, updated_by, updated_at, created_by, created_at';

// The book's HSN/SAC codes, each with its GST rate history: every version (any status) of its rule, and of every gst_rate rule
// whose prefixes cover it, with which is in force today.
export async function gaListHsn(q, bookId, { today = plantDateStr() } = {}) {
  const codes = await q(`SELECT ${HSN_COLS} FROM ga_hsn_codes WHERE book_id = $1 ORDER BY code`, [bookId]);
  const rules = await q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND area = 'gst_rate' ORDER BY rule_key, version DESC`, [bookId]);
  const active = rules.filter(r => r.status === 'active');
  return {
    codes: codes.map(c => {
      const history = rules.filter(r => r.rule_key === c.gst_rule_key
        || (Array.isArray(r.params?.hsn_prefixes) && r.params.hsn_prefixes.some(p => c.code.startsWith(p) || p.startsWith(c.code))))
        .map(r => ({ id: r.id, rule_key: r.rule_key, version: r.version, rate: r.params?.rate ?? null, effective_from: r.effective_from,
          effective_to: r.effective_to, status: r.status, confidence: r.confidence }));
      const now = gaGstRateRuleFor(active, c.code, today) ?? (c.gst_rule_key ? gaRuleOn(active, c.gst_rule_key, today) : null);
      return { ...c, rate_today: now?.params?.rate ?? null, rule_today: now ? { id: now.id, rule_key: now.rule_key, version: now.version } : null, history };
    }),
  };
}

export function gaCleanHsn(body, { partial = false } = {}) {
  const b = gaBodyOf(body);
  const out = {};
  if (!partial || b.code !== undefined) {
    const code = String(b.code ?? '').replace(/\s+/g, '');
    if (!/^[0-9]{2,8}$/.test(code)) throw gaBad('An HSN or SAC code is 2 to 8 digits.', 'code');
    out.code = code;
    out.kind = code.startsWith('99') ? 'services' : 'goods';
    if (b.kind != null && b.kind !== out.kind) throw gaBad(`Codes of chapter 99 are services (SAC); ${code} is ${out.kind}.`, 'kind');
  }
  if (!partial || b.description !== undefined) out.description = gaNeedText(b.description, 'description', 'what the code covers', 500);
  if (!partial || b.gst_rule_key !== undefined) {
    const key = b.gst_rule_key == null || b.gst_rule_key === '' ? null : String(b.gst_rule_key).trim();
    if (key && !RULE_KEY.test(key)) throw gaBad('A rule key looks like IN.GST.RATE.4819.', 'gst_rule_key');
    out.gst_rule_key = key;
  }
  if (!partial || b.uqc !== undefined) {
    const uqc = b.uqc == null || b.uqc === '' ? null : String(b.uqc).trim().toUpperCase();
    if (uqc && !/^[A-Z]{3}$/.test(uqc)) throw gaBad('A unit quantity code is three letters, like NOS or KGS.', 'uqc');
    out.uqc = uqc;
  }
  if (!partial || b.notes !== undefined) out.notes = gaOptionalText(b.notes, 'notes', 1000);
  if (!partial || b.active !== undefined) {
    if (b.active !== undefined && typeof b.active !== 'boolean') throw gaBad('Active is true or false.', 'active');
    out.active = b.active !== false;
  }
  return out;
}

export async function gaCreateHsn(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const h = gaCleanHsn(body);
  if ((await qc('SELECT 1 FROM ga_hsn_codes WHERE book_id = $1 AND code = $2', [bookId, h.code])).length) {
    throw gaError(409, 'GA_EXISTS', `This book already has the code ${h.code}.`, { field: 'code' });
  }
  const row = await oc(
    `INSERT INTO ga_hsn_codes (book_id, code, description, kind, gst_rule_key, uqc, active, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${HSN_COLS}`,
    [bookId, h.code, h.description, h.kind, h.gst_rule_key, h.uqc, h.active, h.notes, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'hsn_code', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return row;
}

export async function gaUpdateHsn(qc, oc, id, body, actor) {
  const by = gaActorOf(actor);
  const before = await oc(`SELECT ${HSN_COLS} FROM ga_hsn_codes WHERE id = $1 FOR UPDATE`, [id]);
  if (!before) throw gaMissing();
  const h = gaCleanHsn(body, { partial: true });
  if (h.code !== undefined && h.code !== before.code) throw gaBad('A code keeps its digits; add the other code instead.', 'code');
  const next = { ...before, ...h };
  const after = await oc(
    `UPDATE ga_hsn_codes SET description = $2, gst_rule_key = $3, uqc = $4, active = $5, notes = $6, updated_by_id = $7, updated_by = $8, updated_at = now()
      WHERE id = $1 RETURNING ${HSN_COLS}`, [id, next.description, next.gst_rule_key, next.uqc, next.active, next.notes, by.id, by.name]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'hsn_code', entityId: id, action: 'update', userId: by.id, userName: by.name, before, after });
  return after;
}

// ── The compliance calendar ──────────────────────────────────────────────────────────────────────────────────────────────────────

const ITEM_COLS = `i.id, i.book_id, i.rule_key, i.rule_id, i.kind, i.period_key, i.title, i.due_on, i.status, i.owner_user_id, i.prepared_by,
  i.prepared_at, i.filed_reference, i.filed_on, i.filed_recorded_by_id, i.filed_recorded_by, i.confirmed_by_integration, i.confirmed_at, i.notes,
  i.created_by, i.created_at`;
const SET_ASIDE = 'Set aside by the calendar:';

// The window the calendar keeps: a quarter back (so what is overdue shows) to twelve months ahead.
export const gaCalendarWindow = today => ({ from: gaAddDays(today, -92), to: gaAddDays(today, 365) });

// The profile as the calendar reads it.
const gaCalendarProfile = view => ({
  gstin: view.effective.gstin, state_code: view.effective.state_code, gst_filing: view.effective.gst_filing, tds_deductor: view.effective.tds_deductor,
});

// (Re)build the book's calendar from the ACTIVE rules and the tax profile (lib gaCalendarItems): items it should hold and does
// not are added; an untouched item (upcoming) whose date or title moved is brought up to date; an untouched item no longer due is
// set aside (not_applicable, with a note), and one the calendar set aside that is due again comes back. An item someone has
// worked on (in preparation, prepared, filed, or set aside by a person) is left exactly as it is. One audit row says what changed.
export async function gaGenerateCalendar(qc, oc, bookId, actor, { today = plantDateStr() } = {}) {
  const by = gaActorOf(actor);
  await oc('SELECT pg_advisory_xact_lock(764106, $1)', [bookId]);
  const view = await gaTaxProfileView(qc, bookId);
  const rules = await qc(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
  const { from, to } = gaCalendarWindow(today);
  const { items, notes } = gaCalendarItems({ rules, profile: gaCalendarProfile(view), from, to });
  const existing = await qc(`SELECT ${ITEM_COLS} FROM ga_compliance_items i WHERE i.book_id = $1 FOR UPDATE`, [bookId]);
  const byKey = new Map(existing.map(e => [`${e.kind}|${e.period_key}`, e]));
  const wanted = new Set(items.map(i => `${i.kind}|${i.period_key}`));
  const created = [];
  const updated = [];
  const setAside = [];
  for (const it of items) {
    const key = `${it.kind}|${it.period_key}`;
    const have = byKey.get(key);
    if (!have) {
      await qc(
        `INSERT INTO ga_compliance_items (book_id, rule_key, rule_id, kind, period_key, title, due_on, status, created_by_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'upcoming', $8, $9)`,
        [bookId, it.rule_key, it.rule_id, it.kind, it.period_key, it.title, it.due_on, by.id, by.name]);
      created.push(key);
      continue;
    }
    const comesBack = have.status === 'not_applicable' && typeof have.notes === 'string' && have.notes.startsWith(SET_ASIDE);
    if ((have.status === 'upcoming' || comesBack)
        && (comesBack || have.due_on !== it.due_on || have.title !== it.title || have.rule_id !== it.rule_id)) {
      await qc(`UPDATE ga_compliance_items SET due_on = $2, title = $3, rule_id = $4, rule_key = $5, status = 'upcoming', notes = $6 WHERE id = $1`,
        [have.id, it.due_on, it.title, it.rule_id, it.rule_key, comesBack ? null : have.notes]);
      updated.push(key);
    }
  }
  for (const e of existing) {
    if (e.status !== 'upcoming' || e.due_on < from || e.due_on > to || wanted.has(`${e.kind}|${e.period_key}`)) continue;
    await qc(`UPDATE ga_compliance_items SET status = 'not_applicable', notes = $2 WHERE id = $1`,
      [e.id, `${SET_ASIDE} not due under the tax profile and the rules in force on ${today}.`]);
    setAside.push(`${e.kind}|${e.period_key}`);
  }
  await gaAudit(qc, {
    bookId, entity: 'compliance_calendar', entityId: bookId, action: 'generate', userId: by.id, userName: by.name,
    reason: `Calendar from ${from} to ${to}`, after: { created, updated, set_aside: setAside, notes, rules: rules.map(r => `${r.rule_key} v${r.version}`) },
  });
  return { from, to, created, updated, set_aside: setAside, notes };
}

// The calendar as the page shows it: the book's items between two days (by due date), with who owns each, the documents linked to
// it, whether it is overdue and the sentence a recorded filing always carries; and what keeps anything off it (the profile).
export async function gaListCalendar(q, bookId, { from, to, include_set_aside = false, today = plantDateStr() } = {}) {
  const window = gaCalendarWindow(today);
  const start = from ?? window.from;
  const end = to ?? window.to;
  const items = await q(
    `SELECT ${ITEM_COLS}, u.name AS owner_name
       FROM ga_compliance_items i LEFT JOIN users u ON u.id = i.owner_user_id
      WHERE i.book_id = $1 AND i.due_on >= $2 AND i.due_on <= $3 AND ($4::boolean OR i.status <> 'not_applicable')
      ORDER BY i.due_on, i.kind, i.id`, [bookId, start, end, include_set_aside]);
  const docs = items.length ? await q(
    `SELECT l.entity_id, d.id, d.file_name, d.kind FROM ga_links l JOIN ga_documents d ON d.id = l.document_id AND d.book_id = l.book_id
      WHERE l.book_id = $1 AND l.entity = 'compliance_item' AND l.entity_id = ANY($2::int[]) ORDER BY d.id`, [bookId, items.map(i => i.id)]) : [];
  const view = await gaTaxProfileView(q, bookId);
  const rules = await q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
  const { notes } = gaCalendarItems({ rules, profile: gaCalendarProfile(view), from: start, to: end });
  return {
    from: start, to: end, today,
    items: items.map(i => ({
      ...i, overdue: gaItemOverdue(i, today), filed_text: gaFiledText(i), documents: docs.filter(d => d.entity_id === i.id).map(({ entity_id, ...d }) => d),
    })),
    notes,
    active_calendar_rules: rules.filter(r => typeof r.params?.return === 'string').length,
  };
}

// What falls due in the next `days` days, and what is overdue: for the Overview and the Gateway's attention strip.
export async function gaUpcoming(q, bookId, { days = 30, today = plantDateStr() } = {}) {
  const until = gaAddDays(today, Math.max(0, Math.min(366, days)));
  const rows = await q(
    `SELECT ${ITEM_COLS} FROM ga_compliance_items i
      WHERE i.book_id = $1 AND i.status IN ('upcoming', 'in_preparation', 'prepared') AND i.due_on <= $2
      ORDER BY i.due_on, i.kind`, [bookId, until]);
  return { today, until, items: rows.map(i => ({ ...i, overdue: i.due_on < today })), overdue: rows.filter(i => i.due_on < today).length };
}

const gaItemRow = async (oc, id) => oc(`SELECT ${ITEM_COLS} FROM ga_compliance_items i WHERE i.id = $1 FOR UPDATE`, [id]);

// Move an item along (GA_ITEM_MOVES): never to filed_confirmed, which only a configured integration sets (the GST portal link, when it
// files in live mode). Setting one aside, or undoing a recorded filing, needs a reason.
export async function gaMoveItem(qc, oc, id, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const to = b.status;
  if (to === 'filed_confirmed') {
    throw gaError(409, 'GA_BAD_TRANSITION', 'Only a configured integration confirms a filing: the GST link does, when it files in live mode. '
      + 'Record a filing made on the government portal with "Record as filed".');
  }
  if (to === 'filed_outside') throw gaBad('Use "Record as filed", with the acknowledgement number and the date.', 'status');
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 1000) : '';
  const before = await gaItemRow(oc, id);
  if (!before) throw gaMissing();
  if (!gaCanMoveItem(before.status, to)) {
    throw gaError(409, 'GA_BAD_TRANSITION', `An item that is ${before.status.replace(/_/g, ' ')} can't be moved to ${String(to).replace(/_/g, ' ')}.`);
  }
  if ((to === 'not_applicable' || before.status === 'filed_outside') && !note) {
    throw gaError(400, 'GA_REASON_REQUIRED', to === 'not_applicable' ? 'Say why this is not applicable.' : 'Say why the recorded filing is undone.', { field: 'note' });
  }
  const undoFiling = before.status === 'filed_outside';
  const after = await oc(
    `UPDATE ga_compliance_items i SET status = $2::text,
            prepared_by_id = CASE WHEN $2::text = 'prepared' THEN $3::int ELSE i.prepared_by_id END,
            prepared_by = CASE WHEN $2::text = 'prepared' THEN $4::text ELSE i.prepared_by END,
            prepared_at = CASE WHEN $2::text = 'prepared' THEN now() ELSE i.prepared_at END,
            filed_reference = CASE WHEN $5::boolean THEN NULL ELSE i.filed_reference END,
            filed_on = CASE WHEN $5::boolean THEN NULL ELSE i.filed_on END,
            filed_recorded_by_id = CASE WHEN $5::boolean THEN NULL ELSE i.filed_recorded_by_id END,
            filed_recorded_by = CASE WHEN $5::boolean THEN NULL ELSE i.filed_recorded_by END,
            notes = CASE WHEN $6::text IS NULL THEN i.notes ELSE $6::text END
      WHERE i.id = $1 RETURNING ${ITEM_COLS}`, [id, to, by.id, by.name, undoFiling, note || null]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'compliance_item', entityId: id, action: undoFiling ? 'undo_filed' : 'status', userId: by.id, userName: by.name, reason: note || null, before, after });
  return { ...after, filed_text: gaFiledText(after) };
}

// Record a return or payment as filed on the government portal (filed_outside): the acknowledgement (ARN, challan or
// acknowledgement number), the day it was filed, and, if there is one, the document that shows it (a ga_documents row of this
// book, linked to the item). Always shown as "Recorded by <name> — not confirmed by an integration".
export async function gaRecordFiled(qc, oc, id, body, actor, { today = plantDateStr() } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const reference = gaNeedText(b.reference, 'reference', 'the acknowledgement number (ARN) from the portal', 100);
  const filedOn = gaDayField(b.filed_on, 'filed_on', 'the day it was filed', { required: true });
  if (filedOn > today) throw gaError(400, 'GA_BAD_DATE', 'A filing is recorded on or after the day it was made, not before.', { field: 'filed_on' });
  const documentId = b.document_id == null || b.document_id === '' ? null : gaIdOf(b.document_id);
  if (b.document_id != null && b.document_id !== '' && documentId == null) throw gaBad('The evidence isn\'t a document id.', 'document_id');
  const note = gaOptionalText(b.note, 'note', 1000);
  const before = await gaItemRow(oc, id);
  if (!before) throw gaMissing();
  if (before.status === 'not_applicable' || before.status === 'filed_confirmed') {
    throw gaError(409, 'GA_BAD_TRANSITION', `This item is ${before.status.replace(/_/g, ' ')}, so a filing is not recorded on it.`);
  }
  if (documentId != null) {
    const doc = await oc('SELECT id FROM ga_documents WHERE id = $1 AND book_id = $2', [documentId, before.book_id]);
    if (!doc) throw gaError(409, 'GA_WRONG_BOOK', "That document isn't one of this book's.", { field: 'document_id' });
    await qc(
      `INSERT INTO ga_links (book_id, document_id, entity, entity_id, linked_by_id, linked_by, created_by_id, created_by)
       VALUES ($1, $2, 'compliance_item', $3, $4, $5, $4, $5) ON CONFLICT (document_id, entity, entity_id) DO NOTHING`,
      [before.book_id, documentId, id, by.id, by.name]);
  }
  const after = await oc(
    `UPDATE ga_compliance_items i SET status = 'filed_outside', filed_reference = $2, filed_on = $3, filed_recorded_by_id = $4,
            filed_recorded_by = $5, notes = COALESCE($6::text, i.notes)
      WHERE i.id = $1 RETURNING ${ITEM_COLS}`, [id, reference, filedOn, by.id, by.name, note]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'compliance_item', entityId: id, action: 'record_filed', userId: by.id, userName: by.name,
    reason: note || 'Filed on the government portal', before, after: { ...after, document_id: documentId },
  });
  return { ...after, filed_text: gaFiledText(after) };
}

// Give an item an owner (a login with an unexpired grant on the book), or none.
export async function gaSetItemOwner(qc, oc, id, body, actor, { today = plantDateStr() } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const userId = b.user_id == null || b.user_id === '' ? null : gaIdOf(b.user_id);
  if (b.user_id != null && b.user_id !== '' && userId == null) throw gaBad('The owner isn\'t a login id.', 'user_id');
  const before = await gaItemRow(oc, id);
  if (!before) throw gaMissing();
  if (userId != null) {
    const grant = await oc(`SELECT 1 FROM ga_access a JOIN users u ON u.id = a.user_id
                             WHERE a.book_id = $1 AND a.user_id = $2 AND u.active = 1 AND (a.expires_on IS NULL OR a.expires_on >= $3)`, [before.book_id, userId, today]);
    if (!grant) throw gaError(409, 'GA_BAD_INPUT', 'That login has no access to these books, so it cannot own the item.', { field: 'user_id' });
  }
  const after = await oc(`UPDATE ga_compliance_items i SET owner_user_id = $2 WHERE i.id = $1 RETURNING ${ITEM_COLS}`, [id, userId]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'compliance_item', entityId: id, action: 'assign', userId: by.id, userName: by.name, before, after });
  return after;
}

// The logins that may own an item of the book (unexpired grants), for the owner picker.
export async function gaItemOwners(q, bookId, { today = plantDateStr() } = {}) {
  return q(`SELECT u.id, u.name FROM ga_access a JOIN users u ON u.id = a.user_id
             WHERE a.book_id = $1 AND u.active = 1 AND (a.expires_on IS NULL OR a.expires_on >= $2) ORDER BY u.name`, [bookId, today]);
}

// ── Connectors (design §11) ──────────────────────────────────────────────────────────────────────────────────────────────────────

// Every connector, "Not connected" until one is built and configured, with what it needs, the NAMES of its environment variables
// and whether each is set (never its value), and the local workflow that works meanwhile. e-Invoice and e-way bill also say
// whether they would be required, from the active rules and the tax profile; nothing is ever sent anywhere from here.
//
// The GST portal link (ga-gst-link.js, design 2026-11-21) covers three of them — the GSP, the IRP and the e-way bill system, one GSP —
// and `link` is its state as gaLinkConnectorRows reads it ({ mode, mode_label, test, provider, rows: { gsp, irp_einvoice, ewaybill } }),
// which the route hands in: those three rows then show the link's mode (their status text), and each its login's state. Without it, or
// with the link off, they read "Not connected" like the rest.
export async function gaConnectorsView(q, bookId, { env = process.env, today = plantDateStr(), link = null } = {}) {
  const rows = await q('SELECT code, status, settings, last_checked_at, notes FROM ga_connectors WHERE book_id = $1', [bookId]);
  const view = await gaTaxProfileView(q, bookId);
  const rules = await q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
  const einvoice = gaEinvoiceApplies({ rules, profile: view.effective, day: today });
  const ewb = gaRuleOn(rules, 'IN.GST.EWB.THRESHOLD', today);
  return {
    connectors: GA_CONNECTORS.map(c => {
      const row = rows.find(r => r.code === c.code);
      const vars = c.env.map(name => ({ name, present: typeof env[name] === 'string' && env[name] !== '' }));
      const required = c.code === 'irp_einvoice' ? einvoice
        : c.code === 'ewaybill' ? (ewb
          ? { state: 'required', why: `Would be required for goods moved with a consignment value above ₹${Number(ewb.params?.consignment_value_over ?? 0).toLocaleString('en-IN')} (rule ${ewb.rule_key}).` }
          : { state: 'no_rule', why: 'The e-way bill threshold rule (IN.GST.EWB.THRESHOLD) is not active: review it in Rules.' })
          : null;
      const linked = link && Object.prototype.hasOwnProperty.call(link.rows ?? {}, c.code) ? link.rows[c.code] : null;
      const all = vars.every(v => v.present);
      const credentials = !all ? 'Not set'
        : linked ? (link.provider?.ready ? 'All the variables are set.' : `All the variables are set; ${link.provider?.reason ?? 'the provider is not ready.'}`)
          : 'All the variables are set; the connection itself is not built in this version.';
      return {
        code: c.code, label: c.label, does: c.does, needs: c.needs, local: c.local, env: vars,
        status: row?.status ?? 'not_configured', status_text: linked && link.mode !== 'off' ? link.mode_label : 'Not connected',
        link: linked ? { mode: link.mode, mode_label: link.mode_label, test: link.test, login: linked.login } : null,
        credentials, required, notes: row?.notes ?? null,
      };
    }),
  };
}

// ── Demo (local preview only) ────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_DEMO_PROFILE = Object.freeze({
  legal_name: 'Demo Carton Works (Demo)', gstin: '03AAZPD0001Q1ZR', tan: 'PTLD12345E', state_code: '03', gst_filing: 'monthly',
  einvoice: 'unknown', tds_deductor: 'yes', tcs_collector: 'unknown', aato_band: '5_to_10cr',
  notes: '(Demo) A fictional tax profile for the local preview. Every identity here is invented.',
});
// The calendar kinds the demo's fictional acknowledgements tell apart (below): the TDS and TCS statements, and the certificates.
export const GA_DEMO_STATEMENTS = Object.freeze(['Form 138', 'Form 140', 'Form 143', 'Form 144']);
export const GA_DEMO_CERTIFICATES = Object.freeze(['Form 130', 'Form 131', 'Form 133']);
export const GA_DEMO_HSN = Object.freeze([
  { code: '481910', description: 'Cartons, boxes and cases of corrugated paper or paperboard (Demo)', gst_rule_key: 'IN.GST.RATE.4819', uqc: 'NOS' },
  { code: '481920', description: 'Folding cartons, boxes and cases of non-corrugated paper or paperboard (Demo)', gst_rule_key: 'IN.GST.RATE.4819', uqc: 'NOS' },
  { code: '4810', description: 'Coated paper and paperboard (Demo)', gst_rule_key: 'IN.GST.RATE.4810', uqc: 'KGS' },
]);

// The Compliance slice's fictional demo records for one book, made THROUGH this module's own functions, so each is a real, audited
// workflow: the tax profile (a fictional GSTIN, filing monthly); the sourced rules, proposed by the maker; the verified ones approved
// by a second login as a recorded demo review ("Demo review on the local preview"); the default tax codes and three HSN codes; the
// calendar generated; and the returns and payments that fell due before `today` recorded as filed outside, each the day before it was
// due with a fictional ARN, except the latest, left open so the calendar has one overdue item (with only one due, the first GSTR-1 is
// recorded instead). actors: { maker, reviewer } (or the dev logins' keys: acct and md), each { id, name, roles }, two different
// people. A second run changes nothing: the profile is saved only into a book that has none, the calendar generated only for a book
// with no items, and the filings recorded only where the demo has recorded none. Run it only against a test boot or the local preview.
export async function gaSeedComplianceDemo(qc, oc, { bookId, actors = {}, today = plantDateStr() } = {}) {
  const maker = actors.maker ?? actors.acct ?? actors.accountant;
  const reviewer = actors.reviewer ?? actors.md ?? actors.owner;
  if (!maker || !reviewer || maker.id === reviewer.id) throw new Error('gaSeedComplianceDemo needs two different people: actors.maker (acct) and actors.reviewer (md)');
  const hasProfile = await oc('SELECT 1 FROM ga_tax_profiles WHERE book_id = $1', [bookId]);
  const profile = hasProfile ? await gaTaxProfileView(qc, bookId) : await gaSaveTaxProfile(qc, oc, bookId, GA_DEMO_PROFILE, maker);
  const seeded = await gaSeedTaxRules(qc, oc, { bookId, actor: gaActorOf(maker), source: 'ui' });
  const proposed = await qc(`SELECT id, rule_key, version, confidence FROM ga_tax_rules WHERE book_id = $1 AND status = 'proposed' ORDER BY rule_key, version`, [bookId]);
  const approved = [];
  for (const r of proposed.filter(x => x.confidence === 'verified')) {
    const { rule } = await gaReviewTaxRule(qc, oc, r.id, { decision: 'approve', note: 'Demo review on the local preview' }, reviewer);
    approved.push(`${rule.rule_key} v${rule.version}`);
  }
  const codes = await gaSeedTaxCodes(qc, oc, bookId, maker);
  const hsn = [];
  for (const h of GA_DEMO_HSN) {
    if (!(await qc('SELECT 1 FROM ga_hsn_codes WHERE book_id = $1 AND code = $2', [bookId, h.code])).length) hsn.push((await gaCreateHsn(qc, oc, bookId, h, maker)).code);
  }
  const hasItems = await oc('SELECT 1 FROM ga_compliance_items WHERE book_id = $1 LIMIT 1', [bookId]);
  const calendar = hasItems ? { created: [], updated: [], set_aside: [], skipped: 'the book has a calendar already' }
    : await gaGenerateCalendar(qc, oc, bookId, maker, { today });

  const recorded = await oc(`SELECT 1 FROM ga_compliance_items WHERE book_id = $1 AND filed_reference LIKE '% (Demo)' LIMIT 1`, [bookId]);
  let toFile = [];
  if (!recorded) {
    const due = await qc(`SELECT id, kind, due_on FROM ga_compliance_items WHERE book_id = $1 AND status = 'upcoming' AND due_on < $2 ORDER BY due_on, kind, id`, [bookId, today]);
    toFile = due.slice(0, -1).map(i => ({ id: i.id, kind: i.kind, filed_on: gaAddDays(i.due_on, -1) }));
    if (!toFile.length) {
      const one = await oc(
        `SELECT id FROM ga_compliance_items WHERE book_id = $1 AND kind = 'GSTR-1' AND status = 'upcoming' AND due_on <= $2 ORDER BY due_on LIMIT 1`, [bookId, today])
        ?? await oc(`SELECT id FROM ga_compliance_items WHERE book_id = $1 AND kind = 'GSTR-1' AND status = 'upcoming' ORDER BY due_on LIMIT 1`, [bookId]);
      if (one) toFile = [{ id: one.id, filed_on: today }];
    }
  }
  const filings = [];
  // A fictional acknowledgement in the shape the portal gives for the kind: an ARN for a GST return, a challan (BSR code, date of
  // deposit, serial) for a TDS or TCS deposit and for advance tax, a token number for a TDS or TCS statement (Forms 138, 140, 143,
  // 144), a request number for the certificates (Forms 130, 131, 133), an acknowledgement number for Form 26 and the return.
  // Invented, every one: "(Demo)".
  const ack = (kind, i, filedOn) => {
    const n = String(i + 1);
    if (kind === 'TDS deposit' || kind === 'TCS deposit' || kind === 'Advance tax') {
      return { reference: `Challan 0510308 ${filedOn.split('-').reverse().join('')} ${n.padStart(5, '0')} (Demo)`, what: 'challan' };
    }
    if (GA_DEMO_STATEMENTS.includes(kind)) return { reference: `Token 5112${n.padStart(11, '0')} (Demo)`, what: 'token number' };
    if (GA_DEMO_CERTIFICATES.includes(kind)) return { reference: `Request 7310${n.padStart(6, '0')} (Demo)`, what: 'request number for the certificates' };
    if (kind === 'Form 26' || kind === 'Income-tax return') return { reference: `Acknowledgement 6120${n.padStart(11, '0')} (Demo)`, what: 'acknowledgement number' };
    return { reference: `AA031126${n.padStart(7, '0')} (Demo)`, what: 'ARN' };
  };
  for (const [i, f] of toFile.entries()) {
    const { reference, what } = ack(f.kind, i, f.filed_on);
    filings.push(await gaRecordFiled(qc, oc, f.id, { reference, filed_on: f.filed_on, note: `(Demo) A fictional ${what} for the local preview.` }, maker, { today }));
  }
  const filed = filings[0] ?? null;
  return {
    profile: profile.effective.gstin, rules: seeded.created.length, approved, codes: codes.created, hsn, calendar,
    filed: filed ? { id: filed.id, title: filed.title } : null, filed_count: filings.length,
  };
}

// gaFromPaise / gaToPaise are re-exported for the returns modules beside this one.
export { gaFromPaise, gaToPaise };
