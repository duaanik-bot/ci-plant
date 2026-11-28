// General Accounting — fixed assets (S10, master design rows B39–B41): the asset register, book depreciation runs, income-tax
// depreciation by block, sale or discard, and the reports. The arithmetic is the client lib's (lib/general-accounting/assets.js),
// imported here by relative path, so what a screen previews and what this writes are the same figures.
//
// The writes take the `qc` / `oc` of the transaction their route opened and nothing else (the pool is one client on Vercel). Each
// appends its gaAudit row in the same transaction: a category ('asset_category'), an asset and its transfers and disposal ('asset',
// which the record panel's History reads), a run ('asset_run'), an income-tax opening ('asset_it_opening'), an export
// ('asset_report'). The reads go through the pool (or are handed a query function) and take no lock.
//
// Nothing here posts. A depreciation run and a disposal each make a DRAFT journal with gaCreateTaxedDraft (source_type 'assets',
// source_key 'dep:<from>:<to>' or 'disposal:<asset id>'), which goes into the books by the normal submit / approve / post path. What a
// run or a disposal is now is read from its voucher every time: a draft, waiting for approval, posted, or void (discarded, or posted
// and reversed). Void ones free their period or their asset again.
//
// Lock order. Every write here first takes the book's fixed-asset lock (advisory, class 764110), so a run, a disposal, a transfer and
// an edit of one book go one at a time and each sees the others' work; then gaCreateTaxedDraft takes the source lock (764101) and
// the voucher row, the order every source write keeps. Nothing that holds a source lock or a number series ever asks for this one.
//
// Integrity, strict: two live runs never cover the same day; a run stays inside one financial year; an asset with a live disposal is
// in no later run; a disposal is refused while a run that charged the asset is still a draft, or when a run charged it for days after
// the disposal; an asset's depreciation terms are fixed once a live run or disposal has used them (reverse or discard first).
// Judgement, warned and never refused: a period before this one not yet run, a department missing on a line, a ledger of an unusual
// kind for its role.

import { q } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaRequire } from './ga-access.js';
import { gaCreateLedger, gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaApproveVoucher, gaCheckDims, gaCreateDraft, gaCreateTaxedDraft, gaGroupKinds, gaSubmitVoucher } from './ga-vouchers.js';
import { gaActiveRules } from './ga-tax-rules.js';
import { gaActiveRule } from './ga-tax.js';
import { gaProposeTaxRule, gaReviewTaxRule } from './ga-compliance.js';
import { plantDateStr } from './plant-calendar.js';
import { gaFyOf, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_ASSET_METHODS, GA_BOOK_POLICY_NOTE, GA_DISPOSAL_KINDS, gaAccumAt, gaAddDays, gaAssetCharge, gaAssetDay, gaDayNo, gaDepFor,
  gaDimsOn, gaDimsTimeline, gaDisposalPlan, gaItYear, gaLinesFingerprint, gaPeriodKind, gaPolicySchedule, gaRateE4Of, gaRateText,
  gaRunJournal, gaRunProblem, gaSpanText, gaTaxYearOf, gaTermsOf, gaTermsProblem,
} from '../../client/src/lib/general-accounting/assets.js';

const GA_ASSETS_LOCK = 764110;
const GA_ASSET_CODE = /^[A-Z0-9][A-Z0-9/_.-]{0,29}$/;
const GA_CATEGORY_CODE = /^[A-Z0-9][A-Z0-9_-]{0,19}$/;
const GA_RULE_KEY = /^[A-Z]{2}(\.[A-Z0-9_]{1,40}){1,6}$/;
const GA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GA_NAME_MAX = 200;
const GA_TEXT_MAX = 500;
const GA_NOTES_MAX = 2000;
const GA_DIMS_MAX = 20;
const GA_JOURNAL_LINES_MAX = 200;
const GA_ITDEP_PREFIX = 'IN.ITDEP.';
export const GA_ITDEP_BLOCK_PREFIX = 'IN.ITDEP.BLOCK.';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting: { id, name }, refused when the caller forgot to say (a bug, never a user's mistake).
function gaActing(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A fixed-asset write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}

const gaLockBook = (oc, bookId) => oc('SELECT pg_advisory_xact_lock($1::int, $2::int)', [GA_ASSETS_LOCK, bookId]);

// ── Small checks ─────────────────────────────────────────────────────────────────────────────────────────────────────

function gaBookIdIn(value) {
  const id = gaIdOf(value);
  if (id == null) throw gaBad('Say which book this is for.', 'book_id');
  return id;
}

// An amount in whole paise: zero or more (or above zero), under ₹1 lakh crore.
function gaPaiseIn(value, field, what, { positive = false, optional = false } = {}) {
  if (value == null || value === '') {
    if (optional) return null;
    if (!positive) return 0;
    throw gaError(400, 'GA_BAD_AMOUNT', `Give ${what}.`, { field });
  }
  if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE || (positive && value === 0)) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${what[0].toUpperCase()}${what.slice(1)} is a whole number of paise${positive ? ', above nil' : ''}, under ₹1 lakh crore.`, { field });
  }
  return value;
}

function gaDayIn(value, field, what, { required = false } = {}) {
  if (value == null || value === '') {
    if (required) throw gaError(400, 'GA_BAD_DATE', `Give ${what}.`, { field });
    return null;
  }
  if (!gaIsValidDate(value) || value < '2000-01-01' || value > '2099-12-31') {
    throw gaError(400, 'GA_BAD_DATE', `${what[0].toUpperCase()}${what.slice(1)} isn't a valid date. Write it as YYYY-MM-DD, in 2000 to 2099.`, { field });
  }
  return value;
}

function gaNameIn(value, field, what, max = GA_NAME_MAX) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw gaBad(`Give ${what}.`, field);
  if (text.length > max) throw gaBad(`${what[0].toUpperCase()}${what.slice(1)} is ${max} characters at most.`, field);
  return text;
}

function gaRuleKeyIn(value, field) {
  if (value == null || value === '') return null;
  const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!GA_RULE_KEY.test(key)) throw gaBad('An income-tax block is named by its rule key, like IN.ITDEP.BLOCK.PLANT.', field);
  return key;
}

// Dimensions: { "<dimension id>": <value id> }, ids written plainly, at most twenty. Whether they are this book's and switched on is
// gaCheckDims' to say.
function gaDimsIn(value, field = 'dims') {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw gaBad('Departments are an object of dimension id to value id, like { "4": 17 }.', field);
  const entries = Object.entries(value);
  if (entries.length > GA_DIMS_MAX) throw gaBad(`At most ${GA_DIMS_MAX} dimensions.`, field);
  const dims = {};
  for (const [key, raw] of entries) {
    if (raw == null || raw === '') continue;
    const dimensionId = gaIdOf(key);
    const valueId = gaIdOf(raw);
    if (dimensionId == null || String(dimensionId) !== key || valueId == null) {
      throw gaBad('Departments are an object of dimension id to value id, like { "4": 17 }.', field);
    }
    dims[key] = valueId;
  }
  return dims;
}

function gaClientKeyIn(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !GA_UUID.test(value)) throw gaBad('The save key must be a UUID.', 'client_key');
  return value.toLowerCase();
}

// A short fingerprint for ga_vouchers.source_fingerprint (200 characters at most there): FNV-1a of the lines' own spelling.
function gaShortPrint(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a:${h.toString(16).padStart(8, '0')}:${text.length}`;
}

// ── What a run's or a disposal's voucher says it is ───────────────────────────────────────────────────────────────────

const gaEntryStatusSql = a => `CASE WHEN ${a}.status = 'discarded' THEN 'discarded' WHEN ${a}.reversed_by_id IS NOT NULL THEN 'reversed'
  WHEN ${a}.status = 'posted' THEN 'posted' WHEN ${a}.status = 'submitted' THEN 'waiting' ELSE 'draft' END`;
const gaEntryLiveSql = a => `(${a}.status IN ('draft', 'submitted', 'posted') AND ${a}.reversed_by_id IS NULL AND ${a}.reversal_of_id IS NULL)`;

// ── The book a row lives in, for the routes that name only the row ──────────────────────────────────────────────────────

const GA_ROW_BOOK = Object.freeze({
  asset: 'SELECT book_id FROM ga_assets WHERE id = $1',
  category: 'SELECT book_id FROM ga_asset_categories WHERE id = $1',
  run: 'SELECT book_id FROM ga_dep_runs WHERE id = $1',
  opening: 'SELECT book_id FROM ga_asset_it_openings WHERE id = $1',
});

// The row's book and the caller's grant on it holding `cap`. A row that is not there, and one in a book the caller cannot see, are the
// same 404 (a refusal never says whether a row is there); one the caller sees but may not act on is gaRequire's 403. Pool reads,
// before any transaction.
export async function gaAssetsRowBook(req, kind, rawId, cap = 'view') {
  const id = gaIdOf(rawId);
  if (id == null) throw gaMissing();
  const row = (await q(GA_ROW_BOOK[kind], [id]))[0];
  if (!row) throw gaMissing();
  try { await gaRequire(req, 'view', row.book_id); } catch (e) { if (e?.body?.code === 'GA_FORBIDDEN') throw gaMissing(); throw e; }
  const grant = await gaRequire(req, cap, row.book_id);
  return { id, bookId: row.book_id, grant };
}

// ── Categories ───────────────────────────────────────────────────────────────────────────────────────────────────────

const CATEGORY_COLS = `c.id, c.book_id, c.code, c.name, c.method, c.rate, c.life_months, c.salvage_pct, c.asset_ledger_id, c.accum_ledger_id,
  c.expense_ledger_id, c.gain_ledger_id, c.loss_ledger_id, c.it_block_key, c.active, c.notes, c.created_by, c.created_at, c.updated_by, c.updated_at`;

const gaCategoryOut = row => ({
  ...row,
  rate: row.rate == null ? null : gaRateText(gaRateE4Of(row.rate)),
  salvage_pct: gaRateText(gaRateE4Of(row.salvage_pct) ?? 0) || '0',
});

// The book's categories with their ledgers' names and how many assets each holds.
export async function gaListAssetCategories(bookId, run = q) {
  const rows = await run(
    `SELECT ${CATEGORY_COLS}, al.name AS asset_ledger_name, cl.name AS accum_ledger_name, el.name AS expense_ledger_name,
            gl.name AS gain_ledger_name, ll.name AS loss_ledger_name,
            (SELECT COUNT(*)::int FROM ga_assets a WHERE a.category_id = c.id) AS asset_count
       FROM ga_asset_categories c
       JOIN ga_ledgers al ON al.id = c.asset_ledger_id
       LEFT JOIN ga_ledgers cl ON cl.id = c.accum_ledger_id
       JOIN ga_ledgers el ON el.id = c.expense_ledger_id
       LEFT JOIN ga_ledgers gl ON gl.id = c.gain_ledger_id
       LEFT JOIN ga_ledgers ll ON ll.id = c.loss_ledger_id
      WHERE c.book_id = $1
      ORDER BY c.active DESC, lower(c.name), c.id`, [bookId]);
  return rows.map(gaCategoryOut);
}

// A category's fields checked before the database is asked anything. PURE. `before` is the category being edited: what the body
// leaves out stays as it was.
export function gaCleanCategory(body, before = null) {
  const b = body ?? {};
  const pick = key => (b[key] !== undefined ? b[key] : before?.[key]);
  const codeRaw = pick('code');
  const code = typeof codeRaw === 'string' ? codeRaw.trim().toUpperCase() : '';
  if (!GA_CATEGORY_CODE.test(code)) throw gaBad('A category code is up to 20 capitals, digits, dashes or underscores, like PM or COMP.', 'code');
  const method = pick('method');
  if (!GA_ASSET_METHODS.includes(method)) throw gaBad('Pick the method: straight line (slm) or written-down value (wdv).', 'method');
  const rateE4 = method === 'wdv' ? gaRateE4Of(pick('rate')) : null;
  if (method === 'wdv' && rateE4 == null) throw gaBad('A written-down-value category needs its rate: a percentage above 0, up to 100, with at most four decimals.', 'rate');
  const life = method === 'slm' ? pick('life_months') : null;
  if (method === 'slm' && !(Number.isInteger(life) && life >= 1 && life <= 1200)) throw gaBad('A straight-line category needs its useful life in months, 1 to 1,200.', 'life_months');
  const salvageRaw = pick('salvage_pct');
  const salvageE4 = salvageRaw == null || salvageRaw === '' || salvageRaw === 0 || salvageRaw === '0' ? 0 : gaRateE4Of(salvageRaw);
  if (salvageE4 == null) throw gaBad('The salvage value is a percentage of the cost, 0 to 100.', 'salvage_pct');
  const ledger = (key, what, required) => {
    const raw = pick(key);
    if (raw == null || raw === '') {
      if (required) throw gaBad(`Pick ${what}.`, key);
      return null;
    }
    const id = gaIdOf(raw);
    if (id == null) throw gaBad(`${what[0].toUpperCase()}${what.slice(1)} isn't a ledger.`, key);
    return id;
  };
  const activeRaw = pick('active');
  if (activeRaw != null && typeof activeRaw !== 'boolean') throw gaBad('Active is true or false.', 'active');
  return {
    code,
    name: gaNameIn(pick('name'), 'name', 'the category a name'),
    method,
    rate: rateE4 == null ? null : gaRateText(rateE4),
    life_months: method === 'slm' ? life : null,
    salvage_pct: gaRateText(salvageE4) || '0',
    asset_ledger_id: ledger('asset_ledger_id', 'the ledger the cost goes to', true),
    accum_ledger_id: ledger('accum_ledger_id', 'the accumulated depreciation ledger', false),
    expense_ledger_id: ledger('expense_ledger_id', 'the depreciation ledger', true),
    gain_ledger_id: ledger('gain_ledger_id', 'the ledger for a profit on disposal', false),
    loss_ledger_id: ledger('loss_ledger_id', 'the ledger for a loss on disposal', false),
    it_block_key: gaRuleKeyIn(pick('it_block_key'), 'it_block_key'),
    active: activeRaw == null ? true : activeRaw,
    notes: gaOptionalText(pick('notes'), 'notes', GA_NOTES_MAX),
  };
}

// The category's ledgers: this book's and switched on (refused otherwise), and a word where one sits in an unusual kind of group
// (warned): the cost and the accumulated depreciation on asset groups, the depreciation and a loss on expense groups, a profit on income.
async function gaCategoryLedgerWarnings(qc, bookId, c) {
  const ids = [c.asset_ledger_id, c.accum_ledger_id, c.expense_ledger_id, c.gain_ledger_id, c.loss_ledger_id].filter(id => id != null);
  const found = new Map((await qc(
    `SELECT l.id, l.name, l.active, l.group_id, g.nature FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
      WHERE l.book_id = $1 AND l.id = ANY($2::int[])`, [bookId, ids])).map(l => [l.id, l]));
  const kinds = await gaGroupKinds(qc, bookId);
  const warnings = [];
  const check = (key, natures, role) => {
    const id = c[key];
    if (id == null) return;
    const l = found.get(id);
    if (!l) throw gaError(409, 'GA_WRONG_BOOK', `The ${role} isn't one of this book's ledgers.`, { field: key });
    if (!l.active) throw gaError(409, 'GA_LEDGER_INACTIVE', `${l.name} is switched off and takes no new postings.`, { field: key });
    if (kinds.get(l.group_id)?.is_bank_cash) {
      throw gaBad(`${l.name} is a bank or cash ledger. Depreciation and the cost of an asset are journal entries, which take no bank or cash ledger.`, key);
    }
    if (!natures.includes(l.nature)) warnings.push({ field: key, message: `${l.name} is under ${l.nature === 'asset' ? 'an asset' : `an ${l.nature}`} group; the ${role} usually sits under ${natures.join(' or ')}.` });
  };
  check('asset_ledger_id', ['asset'], 'cost ledger');
  check('accum_ledger_id', ['asset'], 'accumulated depreciation ledger');
  check('expense_ledger_id', ['expense'], 'depreciation ledger');
  check('gain_ledger_id', ['income'], 'profit ledger');
  check('loss_ledger_id', ['expense'], 'loss ledger');
  if (c.accum_ledger_id != null && c.accum_ledger_id === c.asset_ledger_id) {
    warnings.push({ field: 'accum_ledger_id', message: 'The cost and the accumulated depreciation are the same ledger: leave the accumulated ledger empty for that.' });
  }
  return warnings;
}

export async function gaCreateAssetCategory(qc, oc, bookId, body, actor) {
  const by = gaActing(actor);
  const c = gaCleanCategory(body);
  await gaLockBook(oc, bookId);
  const warnings = await gaCategoryLedgerWarnings(qc, bookId, c);
  if (await oc('SELECT id FROM ga_asset_categories WHERE book_id = $1 AND code = $2', [bookId, c.code])) {
    throw gaError(409, 'GA_EXISTS', `This book already has a category with the code ${c.code}.`, { field: 'code' });
  }
  const row = await oc(
    `INSERT INTO ga_asset_categories (book_id, code, name, method, rate, life_months, salvage_pct, asset_ledger_id, accum_ledger_id,
                                      expense_ledger_id, gain_ledger_id, loss_ledger_id, it_block_key, active, notes,
                                      created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6, $7::numeric, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $16, $17)
     RETURNING id`,
    [bookId, c.code, c.name, c.method, c.rate, c.life_months, c.salvage_pct, c.asset_ledger_id, c.accum_ledger_id, c.expense_ledger_id,
      c.gain_ledger_id, c.loss_ledger_id, c.it_block_key, c.active, c.notes, by.id, by.name]);
  const made = (await gaListAssetCategories(bookId, qc)).find(x => x.id === row.id);
  await gaAudit(qc, { bookId, entity: 'asset_category', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: made });
  return { ...made, warnings };
}

// Edit a category. Its terms are what a NEW asset of it starts with; an asset already registered keeps the terms it was given.
export async function gaUpdateAssetCategory(qc, oc, id, body, actor) {
  const by = gaActing(actor);
  const beforeRow = await oc(`SELECT ${CATEGORY_COLS} FROM ga_asset_categories c WHERE c.id = $1 FOR UPDATE`, [id]);
  if (!beforeRow) throw gaMissing();
  const before = gaCategoryOut(beforeRow);
  await gaLockBook(oc, before.book_id);
  const c = gaCleanCategory(body, before);
  const warnings = await gaCategoryLedgerWarnings(qc, before.book_id, c);
  if (c.code !== before.code && await oc('SELECT id FROM ga_asset_categories WHERE book_id = $1 AND code = $2 AND id <> $3', [before.book_id, c.code, id])) {
    throw gaError(409, 'GA_EXISTS', `This book already has a category with the code ${c.code}.`, { field: 'code' });
  }
  await oc(
    `UPDATE ga_asset_categories SET code = $2, name = $3, method = $4, rate = $5::numeric, life_months = $6, salvage_pct = $7::numeric,
            asset_ledger_id = $8, accum_ledger_id = $9, expense_ledger_id = $10, gain_ledger_id = $11, loss_ledger_id = $12,
            it_block_key = $13, active = $14, notes = $15, updated_by_id = $16, updated_by = $17, updated_at = now()
      WHERE id = $1 RETURNING id`,
    [id, c.code, c.name, c.method, c.rate, c.life_months, c.salvage_pct, c.asset_ledger_id, c.accum_ledger_id, c.expense_ledger_id,
      c.gain_ledger_id, c.loss_ledger_id, c.it_block_key, c.active, c.notes, by.id, by.name]);
  const after = (await gaListAssetCategories(before.book_id, qc)).find(x => x.id === id);
  await gaAudit(qc, { bookId: before.book_id, entity: 'asset_category', entityId: id, action: 'edit', userId: by.id, userName: by.name, before, after });
  return { ...after, warnings };
}

// ── Assets ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const ASSET_COLS = `a.id, a.book_id, a.code, a.name, a.category_id, a.parent_id, a.serial_no, a.location, a.dims, a.vendor_ledger_id, a.vendor_name,
  a.source_voucher_id, a.source_line_no, a.purchase_date, a.put_to_use_date, a.cost, a.salvage, a.method, a.rate, a.life_months,
  a.opening_accum, a.dep_charged_to, a.it_block_key, a.it_cost, a.notes, a.created_by, a.created_at, a.updated_by, a.updated_at`;

// An asset as the API says it: money in paise, the rate a short decimal.
export function gaAssetOut(row) {
  const { cost, salvage, opening_accum, it_cost, rate, ...rest } = row;
  return {
    ...rest,
    rate: rate == null ? null : gaRateText(gaRateE4Of(rate)),
    cost_paise: gaToPaise(cost), salvage_paise: gaToPaise(salvage), opening_accum_paise: gaToPaise(opening_accum),
    it_cost_paise: it_cost == null ? null : gaToPaise(it_cost),
    dims: row.dims ?? {},
  };
}

// An asset's fields checked before the database is asked anything. PURE but for the category, which the caller read: what the body
// leaves out of the terms comes from the category (a new asset) or stays as it was (`before`, an edit). The salvage defaults to the
// category's percentage of the cost.
export function gaCleanAsset(body, category, before = null) {
  const b = body ?? {};
  const pick = key => (b[key] !== undefined ? b[key] : before?.[key]);
  const codeRaw = pick('code');
  const code = codeRaw == null || codeRaw === '' ? null : String(codeRaw).trim().toUpperCase();
  if (code != null && !GA_ASSET_CODE.test(code)) throw gaBad('An asset code is up to 30 capitals, digits and / _ . -, like PM-001.', 'code');
  const method = pick('method') ?? category.method;
  if (!GA_ASSET_METHODS.includes(method)) throw gaBad('Pick the method: straight line (slm) or written-down value (wdv).', 'method');
  const rateRaw = b.rate !== undefined ? b.rate : before ? before.rate : category.rate;
  const rateE4 = method === 'wdv' ? gaRateE4Of(rateRaw) : null;
  const lifeRaw = b.life_months !== undefined ? b.life_months : before ? before.life_months : category.life_months;
  const life = lifeRaw == null || lifeRaw === '' ? null : lifeRaw;
  const cost = gaPaiseIn(pick('cost_paise'), 'cost_paise', 'the cost', { positive: true });
  const salvageRaw = b.salvage_paise !== undefined ? b.salvage_paise : before ? before.salvage_paise : undefined;
  const salvage = salvageRaw === undefined || salvageRaw === null || salvageRaw === ''
    ? gaPercentOf(cost, gaRateE4Of(category.salvage_pct) ?? 0)
    : gaPaiseIn(salvageRaw, 'salvage_paise', 'the salvage value');
  const opening = gaPaiseIn(pick('opening_accum_paise'), 'opening_accum_paise', 'the depreciation charged before the register');
  const asset = {
    code,
    name: gaNameIn(pick('name'), 'name', 'the asset a name'),
    serial_no: gaOptionalText(pick('serial_no'), 'serial_no', GA_TEXT_MAX),
    location: gaOptionalText(pick('location'), 'location', GA_TEXT_MAX),
    dims: gaDimsIn(pick('dims')),
    vendor_ledger_id: pick('vendor_ledger_id') == null || pick('vendor_ledger_id') === '' ? null : gaIdOf(pick('vendor_ledger_id')),
    vendor_name: gaOptionalText(pick('vendor_name'), 'vendor_name', GA_NAME_MAX),
    source_voucher_id: pick('source_voucher_id') == null || pick('source_voucher_id') === '' ? null : gaIdOf(pick('source_voucher_id')),
    source_line_no: pick('source_line_no') == null || pick('source_line_no') === '' ? null : pick('source_line_no'),
    parent_id: pick('parent_id') == null || pick('parent_id') === '' ? null : gaIdOf(pick('parent_id')),
    purchase_date: gaDayIn(pick('purchase_date'), 'purchase_date', 'the purchase date', { required: true }),
    put_to_use_date: gaDayIn(pick('put_to_use_date'), 'put_to_use_date', 'the date it was put to use'),
    cost_paise: cost,
    salvage_paise: salvage,
    method,
    rate: rateE4 == null ? null : gaRateText(rateE4),
    life_months: life,
    opening_accum_paise: opening,
    dep_charged_to: gaDayIn(pick('dep_charged_to'), 'dep_charged_to', 'the day earlier depreciation was charged up to'),
    it_block_key: gaRuleKeyIn(pick('it_block_key'), 'it_block_key'),
    it_cost_paise: gaPaiseIn(pick('it_cost_paise'), 'it_cost_paise', 'the cost for income tax', { optional: true }),
    notes: gaOptionalText(pick('notes'), 'notes', GA_NOTES_MAX),
  };
  if (b.vendor_ledger_id != null && b.vendor_ledger_id !== '' && asset.vendor_ledger_id == null) throw gaBad("The vendor isn't a ledger.", 'vendor_ledger_id');
  if (asset.source_voucher_id != null && !(Number.isInteger(asset.source_line_no) && asset.source_line_no >= 1)) {
    throw gaBad('Say which line of the voucher the asset came from.', 'source_line_no');
  }
  if (asset.source_voucher_id == null) asset.source_line_no = null;
  if (method === 'wdv' && rateE4 == null) throw gaBad('A written-down-value asset needs its rate: a percentage above 0, up to 100.', 'rate');
  if (method === 'slm' && !(Number.isInteger(life) && life >= 1 && life <= 1200)) throw gaBad('A straight-line asset needs its useful life in months, 1 to 1,200.', 'life_months');
  if (method === 'wdv' && life != null && !(Number.isInteger(life) && life >= 1 && life <= 1200)) throw gaBad('The useful life is in months, 1 to 1,200.', 'life_months');
  const problem = gaTermsProblem(asset);
  if (problem) throw gaBad(problem, 'cost_paise');
  return asset;
}

// The fields that decide an asset's depreciation: fixed once a live run or disposal has used them.
const GA_TERM_FIELDS = ['category_id', 'purchase_date', 'put_to_use_date', 'cost_paise', 'salvage_paise', 'method', 'rate', 'life_months',
  'opening_accum_paise', 'dep_charged_to'];

// What else an asset names, checked against the book: its category (switched on, for a new asset), its vendor ledger, the asset it
// is an addition to, the dims (gaCheckDims, with the category's depreciation ledger: its missing departments come back as warnings),
// and the posted voucher line it came from (posted, not reversed, a debit, and the assets drawn from it no more than the line).
async function gaCheckAssetLinks(qc, bookId, asset, category, { selfId = null } = {}) {
  if (asset.vendor_ledger_id != null && !(await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND id = $2', [bookId, asset.vendor_ledger_id])).length) {
    throw gaError(409, 'GA_WRONG_BOOK', "The vendor isn't one of this book's ledgers.", { field: 'vendor_ledger_id' });
  }
  if (asset.parent_id != null) {
    const parent = (await qc('SELECT id, book_id FROM ga_assets WHERE id = $1', [asset.parent_id]))[0];
    if (!parent || parent.book_id !== bookId) throw gaError(409, 'GA_WRONG_BOOK', "The asset this is added to isn't one of this book's.", { field: 'parent_id' });
    if (selfId != null && parent.id === selfId) throw gaBad("An asset can't be an addition to itself.", 'parent_id');
  }
  const warnings = await gaCheckDims(qc, bookId, [{ ledger_id: category.expense_ledger_id, dims: asset.dims }]);
  if (asset.source_voucher_id != null) {
    const line = (await qc(
      `SELECT l.debit, v.status, v.reversed_by_id, v.reversal_of_id, v.number, v.voucher_date
         FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
        WHERE v.book_id = $1 AND l.voucher_id = $2 AND l.line_no = $3`, [bookId, asset.source_voucher_id, asset.source_line_no]))[0];
    if (!line) throw gaError(409, 'GA_WRONG_BOOK', "That voucher line isn't one of this book's.", { field: 'source_voucher_id' });
    if (line.status !== 'posted' || line.reversed_by_id != null || line.reversal_of_id != null) {
      throw gaError(409, 'GA_NOT_POSTED', `An asset comes from a posted entry that stands in the books, and ${line.number ?? 'that voucher'} is not one.`, { field: 'source_voucher_id' });
    }
    const debit = gaToPaise(line.debit);
    if (debit <= 0) throw gaBad('An asset comes from a debit line: the line that put its cost into the books.', 'source_line_no');
    const drawn = gaToPaise((await qc(
      `SELECT COALESCE(SUM(cost), 0) AS drawn FROM ga_assets WHERE book_id = $1 AND source_voucher_id = $2 AND source_line_no = $3 AND id IS DISTINCT FROM $4::int`,
      [bookId, asset.source_voucher_id, asset.source_line_no, selfId]))[0].drawn);
    if (drawn + asset.cost_paise > debit) {
      throw gaError(409, 'GA_BAD_AMOUNT', `Line ${asset.source_line_no} of ${line.number} is ${gaMoney(debit)}, and the register already draws ${gaMoney(drawn)} from it: `
        + `this asset can take ${gaMoney(debit - drawn)} at most.`, { field: 'cost_paise' });
    }
    if (asset.purchase_date > line.voucher_date) {
      warnings.push({ kind: 'date', message: `The purchase date is after ${line.number}'s date (${gaAssetDay(line.voucher_date)}).` });
    }
  }
  return warnings;
}

const gaMoney = paise => gaFormatINR(paise);

// A percentage (in ten-thousandths of a percent) of an amount in paise, rounded half up to the paisa, in BigInt.
function gaPercentOf(paise, e4) {
  const num = BigInt(paise) * BigInt(e4);
  const den = BigInt(1000000);
  const whole = num / den;
  return Number((num % den) * BigInt(2) >= den ? whole + BigInt(1) : whole);
}

// The next free code of a category: <category code>-001, -002 …
async function gaNextAssetCode(qc, bookId, categoryCode) {
  const rows = await qc(`SELECT code FROM ga_assets WHERE book_id = $1 AND code LIKE $2`, [bookId, `${categoryCode}-%`]);
  const used = rows.map(r => Number(/^.*-([0-9]+)$/.exec(r.code)?.[1] ?? 0)).filter(Number.isFinite);
  const next = (used.length ? Math.max(...used) : 0) + 1;
  return `${categoryCode}-${String(next).padStart(3, '0')}`;
}

async function gaCategoryOf(qc, bookId, rawId, { forNew = true } = {}) {
  const id = gaIdOf(rawId);
  if (id == null) throw gaBad('Pick the asset\'s category.', 'category_id');
  const row = (await qc(`SELECT ${CATEGORY_COLS} FROM ga_asset_categories c WHERE c.id = $1`, [id]))[0];
  if (!row || row.book_id !== bookId) throw gaError(409, 'GA_WRONG_BOOK', "That category isn't one of this book's.", { field: 'category_id' });
  if (forNew && !row.active) throw gaBad(`${row.name} is switched off and takes no new assets.`, 'category_id');
  return gaCategoryOut(row);
}

// Where an asset stands against the runs and disposals that used it: { live_runs, open_runs (draft or waiting), last_run_to (the
// last day a live run charged it to), disposal (the live one, or null) }.
async function gaAssetUse(qc, assetId) {
  const runs = await qc(
    `SELECT r.id, r.period_from, r.period_to, v.number, ${gaEntryStatusSql('v')} AS status, MAX(rl.seg_to) AS charged_to
       FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE rl.asset_id = $1 AND ${gaEntryLiveSql('v')}
      GROUP BY r.id, v.id ORDER BY r.period_from`, [assetId]);
  const disposal = (await qc(
    `SELECT d.id, d.disposal_date, v.id AS voucher_id, v.number, ${gaEntryStatusSql('v')} AS status FROM ga_vouchers v
       LEFT JOIN ga_asset_disposals d ON d.voucher_id = v.id
      WHERE v.source_type = 'assets' AND v.source_key = $1 AND ${gaEntryLiveSql('v')}
      ORDER BY v.id DESC LIMIT 1`, [`disposal:${assetId}`]))[0] ?? null;
  return {
    live_runs: runs,
    open_runs: runs.filter(r => r.status !== 'posted'),
    last_run_to: runs.reduce((m, r) => (m == null || r.charged_to > m ? r.charged_to : m), null),
    disposal,
  };
}

export async function gaCreateAsset(qc, oc, body, actor) {
  const by = gaActing(actor);
  const bookId = gaBookIdIn(body?.book_id);
  await gaLockBook(oc, bookId);
  const category = await gaCategoryOf(qc, bookId, body?.category_id);
  const asset = gaCleanAsset(body, category);
  const warnings = await gaCheckAssetLinks(qc, bookId, asset, category);
  const code = asset.code ?? await gaNextAssetCode(qc, bookId, category.code);
  if ((await qc('SELECT id FROM ga_assets WHERE book_id = $1 AND code = $2', [bookId, code])).length) {
    throw gaError(409, 'GA_EXISTS', `This book already has an asset with the code ${code}.`, { field: 'code' });
  }
  const row = await oc(
    `INSERT INTO ga_assets (book_id, code, name, category_id, parent_id, serial_no, location, dims, vendor_ledger_id, vendor_name,
                            source_voucher_id, source_line_no, purchase_date, put_to_use_date, cost, salvage, method, rate, life_months,
                            opening_accum, dep_charged_to, it_block_key, it_cost, notes, created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::numeric, $16::numeric, $17, $18::numeric, $19,
             $20::numeric, $21, $22, $23::numeric, $24, $25, $26, $25, $26)
     RETURNING id`,
    [bookId, code, asset.name, category.id, asset.parent_id, asset.serial_no, asset.location, JSON.stringify(asset.dims), asset.vendor_ledger_id,
      asset.vendor_name, asset.source_voucher_id, asset.source_line_no, asset.purchase_date, asset.put_to_use_date, gaFromPaise(asset.cost_paise),
      gaFromPaise(asset.salvage_paise), asset.method, asset.rate, asset.life_months, gaFromPaise(asset.opening_accum_paise), asset.dep_charged_to,
      asset.it_block_key, asset.it_cost_paise == null ? null : gaFromPaise(asset.it_cost_paise), asset.notes, by.id, by.name]);
  const made = gaAssetOut(await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1`, [row.id]));
  await gaAudit(qc, { bookId, entity: 'asset', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: made });
  return { ...made, warnings };
}

// Edit an asset. Its name, serial, vendor, notes and tax fields change at any time; its depreciation terms only while no live run or
// disposal has used them, and its location and departments only until a run has charged it (then a transfer moves it, dated).
export async function gaUpdateAsset(qc, oc, id, body, actor) {
  const by = gaActing(actor);
  const seen = await oc('SELECT book_id FROM ga_assets WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaLockBook(oc, seen.book_id);
  const beforeRow = await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1 FOR UPDATE`, [id]);
  const before = gaAssetOut(beforeRow);
  const b = body ?? {};
  const categoryId = b.category_id !== undefined ? b.category_id : before.category_id;
  const category = await gaCategoryOf(qc, before.book_id, categoryId, { forNew: Number(categoryId) !== before.category_id });
  const asset = gaCleanAsset({ ...b, category_id: undefined }, category, before);
  if (asset.code == null) asset.code = before.code;
  const use = await gaAssetUse(qc, id);
  const changed = key => String(key === 'category_id' ? category.id : asset[key] ?? '') !== String(before[key] ?? '');
  const moved = GA_TERM_FIELDS.filter(changed);
  if (moved.length && (use.live_runs.length || use.disposal)) {
    const by_ = use.disposal ? `its disposal (${use.disposal.number ?? 'a draft journal'})` : `${use.live_runs.length} depreciation ${use.live_runs.length === 1 ? 'run' : 'runs'}`;
    throw gaError(409, 'GA_IN_USE', `${before.code}'s depreciation terms are fixed: ${by_} used them. Reverse or discard those journals first, `
      + 'then change the terms and run the periods again.', { field: moved[0] });
  }
  if ((changed('location') || gaDimsKeyOf(asset.dims) !== gaDimsKeyOf(before.dims)) && use.live_runs.length) {
    throw gaError(409, 'GA_IN_USE', `${before.code} has been depreciated where it stands: move it with a transfer, dated, so each department `
      + 'keeps the depreciation of its own days.', { field: 'dims' });
  }
  const warnings = await gaCheckAssetLinks(qc, before.book_id, asset, category, { selfId: id });
  if (asset.code !== before.code && (await qc('SELECT id FROM ga_assets WHERE book_id = $1 AND code = $2 AND id <> $3', [before.book_id, asset.code, id])).length) {
    throw gaError(409, 'GA_EXISTS', `This book already has an asset with the code ${asset.code}.`, { field: 'code' });
  }
  await oc(
    `UPDATE ga_assets SET code = $2, name = $3, category_id = $4, parent_id = $5, serial_no = $6, location = $7, dims = $8::jsonb,
            vendor_ledger_id = $9, vendor_name = $10, source_voucher_id = $11, source_line_no = $12, purchase_date = $13, put_to_use_date = $14,
            cost = $15::numeric, salvage = $16::numeric, method = $17, rate = $18::numeric, life_months = $19, opening_accum = $20::numeric,
            dep_charged_to = $21, it_block_key = $22, it_cost = $23::numeric, notes = $24, updated_by_id = $25, updated_by = $26, updated_at = now()
      WHERE id = $1`,
    [id, asset.code, asset.name, category.id, asset.parent_id, asset.serial_no, asset.location, JSON.stringify(asset.dims), asset.vendor_ledger_id,
      asset.vendor_name, asset.source_voucher_id, asset.source_line_no, asset.purchase_date, asset.put_to_use_date, gaFromPaise(asset.cost_paise),
      gaFromPaise(asset.salvage_paise), asset.method, asset.rate, asset.life_months, gaFromPaise(asset.opening_accum_paise), asset.dep_charged_to,
      asset.it_block_key, asset.it_cost_paise == null ? null : gaFromPaise(asset.it_cost_paise), asset.notes, by.id, by.name]);
  const after = gaAssetOut(await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1`, [id]));
  await gaAudit(qc, { bookId: before.book_id, entity: 'asset', entityId: id, action: 'edit', userId: by.id, userName: by.name, before, after });
  return { ...after, warnings };
}

const gaDimsKeyOf = dims => JSON.stringify(Object.keys(dims ?? {}).sort().map(k => [k, dims[k]]));

// Delete an asset registered by mistake: only one no run, disposal or transfer has ever named (the foreign keys refuse the rest, and
// this says so first). The audit row keeps it as it was.
export async function gaDeleteAsset(qc, oc, id, actor) {
  const by = gaActing(actor);
  const seen = await oc('SELECT book_id FROM ga_assets WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaLockBook(oc, seen.book_id);
  const before = gaAssetOut(await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1 FOR UPDATE`, [id]));
  const used = await oc(
    `SELECT (SELECT COUNT(*)::int FROM ga_dep_run_lines WHERE asset_id = $1) AS runs, (SELECT COUNT(*)::int FROM ga_asset_disposals WHERE asset_id = $1) AS disposals,
            (SELECT COUNT(*)::int FROM ga_asset_transfers WHERE asset_id = $1) AS transfers, (SELECT COUNT(*)::int FROM ga_assets WHERE parent_id = $1) AS parts`, [id]);
  if (used.runs || used.disposals || used.transfers || used.parts) {
    throw gaError(409, 'GA_IN_USE', `${before.code} has a history (runs, a disposal, transfers or additions), so it stays in the register.`);
  }
  await oc('DELETE FROM ga_assets WHERE id = $1', [id]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'asset', entityId: id, action: 'delete', userId: by.id, userName: by.name, before });
  return { ok: true };
}

// Move an asset to another location or department from a day on (body: { transfer_date, to_location, to_dims, reason }). Refused
// before it was bought, once it is disposed of, on a day a live run has already charged (reverse that run, or date the move after its
// end), or a second time on the same day. The asset's own location and dims become the new ones.
export async function gaTransferAsset(qc, oc, id, body, actor) {
  const by = gaActing(actor);
  const b = body ?? {};
  const seen = await oc('SELECT book_id FROM ga_assets WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaLockBook(oc, seen.book_id);
  const before = gaAssetOut(await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1 FOR UPDATE`, [id]));
  const day = gaDayIn(b.transfer_date, 'transfer_date', 'the day it moves', { required: true });
  const toLocation = gaOptionalText(b.to_location, 'to_location', GA_TEXT_MAX);
  const toDims = gaDimsIn(b.to_dims, 'to_dims');
  const reason = gaNameIn(b.reason, 'reason', 'the reason for the move', GA_TEXT_MAX);
  if (day < before.purchase_date) throw gaError(409, 'GA_BAD_DATE', `${before.code} was bought on ${gaAssetDay(before.purchase_date)}: it can't move before that.`, { field: 'transfer_date' });
  const use = await gaAssetUse(qc, id);
  if (use.disposal && use.disposal.disposal_date != null && day >= use.disposal.disposal_date) {
    throw gaError(409, 'GA_BAD_DATE', `${before.code} leaves the business on ${gaAssetDay(use.disposal.disposal_date)}.`, { field: 'transfer_date' });
  }
  if (use.last_run_to && day <= use.last_run_to) {
    throw gaError(409, 'GA_BAD_DATE', `${before.code} has been depreciated up to ${gaAssetDay(use.last_run_to)} where it stood. Date the move after that, `
      + 'or reverse the run first so it can be run again with the move.', { field: 'transfer_date' });
  }
  if ((toLocation ?? '') === (before.location ?? '') && gaDimsKeyOf(toDims) === gaDimsKeyOf(before.dims)) {
    throw gaBad('That is where it is already: change the location or the department.', 'to_location');
  }
  const category = await gaCategoryOf(qc, before.book_id, before.category_id, { forNew: false });
  const warnings = await gaCheckDims(qc, before.book_id, [{ ledger_id: category.expense_ledger_id, dims: toDims }]);
  if ((await qc('SELECT id FROM ga_asset_transfers WHERE asset_id = $1 AND transfer_date = $2', [id, day])).length) {
    throw gaError(409, 'GA_EXISTS', `${before.code} already moved on ${gaAssetDay(day)}. One move a day.`, { field: 'transfer_date' });
  }
  const later = (await qc('SELECT transfer_date FROM ga_asset_transfers WHERE asset_id = $1 AND transfer_date > $2 ORDER BY transfer_date LIMIT 1', [id, day]))[0];
  if (later) throw gaError(409, 'GA_BAD_DATE', `${before.code} has a later move, on ${gaAssetDay(later.transfer_date)}. Moves are recorded in order.`, { field: 'transfer_date' });
  const transfer = await oc(
    `INSERT INTO ga_asset_transfers (book_id, asset_id, transfer_date, from_location, to_location, from_dims, to_dims, reason, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
     RETURNING id, asset_id, transfer_date, from_location, to_location, from_dims, to_dims, reason, created_by, created_at`,
    [before.book_id, id, day, before.location, toLocation, JSON.stringify(before.dims ?? {}), JSON.stringify(toDims), reason, by.id, by.name]);
  await oc('UPDATE ga_assets SET location = $2, dims = $3::jsonb, updated_by_id = $4, updated_by = $5, updated_at = now() WHERE id = $1',
    [id, toLocation, JSON.stringify(toDims), by.id, by.name]);
  const after = gaAssetOut(await oc(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1`, [id]));
  await gaAudit(qc, { bookId: before.book_id, entity: 'asset', entityId: id, action: 'transfer', userId: by.id, userName: by.name, reason, before, after: { ...after, transfer } });
  return { asset: after, transfer, warnings };
}

// ── Reading the register ───────────────────────────────────────────────────────────────────────────────────────────

// Every asset of the book with what the books and the policy say of it on `as_at`, and the register set against the ledgers.
//   booked_paise     what was charged before the register and every POSTED run up to as_at (and the catch-up of a posted disposal)
//   pending_paise    runs up to as_at still a draft or waiting for approval
//   policy_paise     what the policy has accumulated by as_at (gaAccumAt)
//   nbv_paise        cost less booked, nil once disposed of
//   status           in_use, not_in_use, disposing (a disposal on its way), disposed
export async function gaListAssets(bookId, { as_at } = {}, run = q) {
  const asAt = gaDayIn(as_at, 'as_at', 'the day the register is as at') ?? plantDateStr();
  const rows = await run(
    `WITH booked AS (
       SELECT rl.asset_id,
              COALESCE(SUM(rl.amount) FILTER (WHERE v.status = 'posted' AND v.reversed_by_id IS NULL AND r.period_to <= $2), 0) AS posted,
              COALESCE(SUM(rl.amount) FILTER (WHERE v.status IN ('draft', 'submitted') AND r.period_to <= $2), 0) AS pending,
              MAX(rl.seg_to) FILTER (WHERE v.status = 'posted' AND v.reversed_by_id IS NULL) AS posted_to
         FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
        WHERE rl.book_id = $1 GROUP BY rl.asset_id),
     disposal AS (
       SELECT DISTINCT ON (d.asset_id) d.asset_id, d.id AS disposal_id, d.disposal_date, d.kind AS disposal_kind, d.proceeds, d.catch_up,
              d.booked_accum, d.gain_loss, d.voucher_id AS disposal_voucher_id, v.number AS disposal_number, ${gaEntryStatusSql('v')} AS disposal_status
         FROM ga_asset_disposals d JOIN ga_vouchers v ON v.id = d.voucher_id
        WHERE d.book_id = $1 AND ${gaEntryLiveSql('v')}
        ORDER BY d.asset_id, d.id DESC)
     SELECT ${ASSET_COLS}, c.code AS category_code, c.name AS category_name, c.asset_ledger_id, c.accum_ledger_id, c.expense_ledger_id,
            pa.code AS parent_code, sv.number AS source_number, vl.name AS vendor_ledger_name,
            b.posted, b.pending, b.posted_to, d.disposal_id, d.disposal_date, d.disposal_kind, d.proceeds, d.catch_up, d.gain_loss,
            d.disposal_voucher_id, d.disposal_number, d.disposal_status
       FROM ga_assets a
       JOIN ga_asset_categories c ON c.id = a.category_id
       LEFT JOIN ga_assets pa ON pa.id = a.parent_id
       LEFT JOIN ga_vouchers sv ON sv.id = a.source_voucher_id
       LEFT JOIN ga_ledgers vl ON vl.id = a.vendor_ledger_id
       LEFT JOIN booked b ON b.asset_id = a.id
       LEFT JOIN disposal d ON d.asset_id = a.id
      WHERE a.book_id = $1
      ORDER BY a.code, a.id`, [bookId, asAt]);
  const assets = rows.map(r => {
    const base = gaAssetOut(r);
    const disposed = r.disposal_status === 'posted' && r.disposal_date <= asAt;
    const catchUp = disposed ? gaToPaise(r.catch_up) : 0;
    const booked = base.opening_accum_paise + gaToPaise(r.posted) + catchUp;
    const terms = gaTermsOf(base, { disposal_date: r.disposal_date ?? null });
    return {
      ...base,
      category_code: r.category_code, category_name: r.category_name, parent_code: r.parent_code, source_number: r.source_number,
      vendor_ledger_name: r.vendor_ledger_name,
      in_register: base.purchase_date <= asAt,
      // As at the day: gone once a posted disposal is dated on or before it; "on its way" while its journal is a draft or waits for
      // approval; a posted disposal dated later leaves the asset in use that day.
      status: disposed ? 'disposed' : r.disposal_status && r.disposal_status !== 'posted' ? 'disposing'
        : base.put_to_use_date && base.put_to_use_date <= asAt ? 'in_use' : 'not_in_use',
      booked_paise: booked, pending_paise: gaToPaise(r.pending), policy_paise: gaAccumAt(terms, asAt),
      nbv_paise: disposed ? 0 : base.cost_paise - booked, posted_to: r.posted_to,
      disposal: r.disposal_id == null ? null : {
        id: r.disposal_id, date: r.disposal_date, kind: r.disposal_kind, proceeds_paise: gaToPaise(r.proceeds), gain_loss_paise: gaToPaise(r.gain_loss),
        voucher_id: r.disposal_voucher_id, number: r.disposal_number, status: r.disposal_status,
      },
    };
  });
  return { as_at: asAt, assets, reconcile: await gaReconcile(bookId, asAt, assets, run) };
}

// The register against the books, ledger by ledger, as at a day: the cost the register holds on each cost ledger (less what was
// charged to it, for a category that keeps no accumulated ledger) and the depreciation it holds on each accumulated ledger, beside the
// ledger's posted balance (debit less credit). A difference is said, never corrected: an asset not registered, a journal edited by
// hand, an opening that does not match the register.
async function gaReconcile(bookId, asAt, assets, run) {
  const want = new Map();
  const add = (ledgerId, role, paise) => {
    if (ledgerId == null) return;
    const key = `${ledgerId}`;
    const at = want.get(key) ?? { ledger_id: ledgerId, roles: new Set(), register_paise: 0 };
    at.roles.add(role);
    at.register_paise += paise;
    want.set(key, at);
  };
  for (const a of assets) {
    if (!a.in_register || a.status === 'disposed') continue;
    const separate = a.accum_ledger_id != null && a.accum_ledger_id !== a.asset_ledger_id;
    add(a.asset_ledger_id, 'cost', a.cost_paise - (separate ? 0 : a.booked_paise));
    if (separate) add(a.accum_ledger_id, 'accumulated', -a.booked_paise);
  }
  const categories = await run('SELECT asset_ledger_id, accum_ledger_id FROM ga_asset_categories WHERE book_id = $1', [bookId]);
  for (const c of categories) { add(c.asset_ledger_id, 'cost', 0); if (c.accum_ledger_id != null && c.accum_ledger_id !== c.asset_ledger_id) add(c.accum_ledger_id, 'accumulated', 0); }
  if (!want.size) return [];
  const ids = [...want.values()].map(w => w.ledger_id);
  const books = new Map((await run(
    `SELECT l.id, l.name, COALESCE(SUM(vl.debit - vl.credit) FILTER (WHERE v.status = 'posted' AND v.voucher_date <= $3), 0) AS balance
       FROM ga_ledgers l
       LEFT JOIN ga_voucher_lines vl ON vl.ledger_id = l.id
       LEFT JOIN ga_vouchers v ON v.id = vl.voucher_id
      WHERE l.book_id = $1 AND l.id = ANY($2::int[])
      GROUP BY l.id, l.name`, [bookId, ids, asAt])).map(r => [r.id, r]));
  return [...want.values()].map(w => {
    const b = books.get(w.ledger_id);
    const booksPaise = gaToPaise(b?.balance ?? 0);
    return {
      ledger_id: w.ledger_id, ledger_name: b?.name ?? '', role: w.roles.size > 1 ? 'mixed' : [...w.roles][0],
      register_paise: w.register_paise, books_paise: booksPaise, difference_paise: booksPaise - w.register_paise,
    };
  }).sort((x, y) => x.ledger_name.localeCompare(y.ledger_name));
}

// One asset for its drawer: the asset, its category, where it came from, its moves, every run that charged it and every disposal
// (void ones too, marked), its additions, and the policy's schedule a year to a row (to the end of the current financial year, or to
// the day before it left).
export async function gaAssetView(id, run = q) {
  const row = (await run(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1`, [id]))[0];
  if (!row) throw gaMissing();
  const asset = gaAssetOut(row);
  const category = (await gaListAssetCategories(asset.book_id, run)).find(c => c.id === asset.category_id);
  const transfers = await run(
    `SELECT id, transfer_date, from_location, to_location, from_dims, to_dims, reason, created_by, created_at
       FROM ga_asset_transfers WHERE asset_id = $1 ORDER BY transfer_date, id`, [id]);
  const runs = (await run(
    `SELECT r.id AS run_id, r.period_from, r.period_to, r.voucher_id, v.number, ${gaEntryStatusSql('v')} AS status,
            SUM(rl.amount) AS amount, MIN(rl.seg_from) AS seg_from, MAX(rl.seg_to) AS seg_to, SUM(rl.days)::int AS days
       FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE rl.asset_id = $1 GROUP BY r.id, v.id ORDER BY r.period_from, r.id`, [id])).map(r => ({ ...r, amount_paise: gaToPaise(r.amount), amount: undefined }));
  const disposals = (await run(
    `SELECT d.id, d.disposal_date, d.kind, d.proceeds, d.proceeds_ledger_id, pl.name AS proceeds_ledger_name, d.cost, d.booked_accum, d.catch_up,
            d.gain_loss, d.voucher_id, v.number, ${gaEntryStatusSql('v')} AS status, d.reason, d.created_by, d.created_at
       FROM ga_asset_disposals d JOIN ga_vouchers v ON v.id = d.voucher_id LEFT JOIN ga_ledgers pl ON pl.id = d.proceeds_ledger_id
      WHERE d.asset_id = $1 ORDER BY d.id DESC`, [id])).map(d => ({
    id: d.id, disposal_date: d.disposal_date, kind: d.kind, proceeds_paise: gaToPaise(d.proceeds), proceeds_ledger_id: d.proceeds_ledger_id,
    proceeds_ledger_name: d.proceeds_ledger_name, cost_paise: gaToPaise(d.cost), booked_paise: gaToPaise(d.booked_accum), catch_up_paise: gaToPaise(d.catch_up),
    gain_loss_paise: gaToPaise(d.gain_loss), voucher_id: d.voucher_id, number: d.number, status: d.status, reason: d.reason,
    created_by: d.created_by, created_at: d.created_at,
  }));
  const parts = await run('SELECT id, code, name, cost FROM ga_assets WHERE parent_id = $1 ORDER BY code', [id]);
  const parent = asset.parent_id == null ? null : (await run('SELECT id, code, name FROM ga_assets WHERE id = $1', [asset.parent_id]))[0] ?? null;
  const source = asset.source_voucher_id == null ? null : (await run(
    `SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.narration, l.debit, fl.name AS ledger_name
       FROM ga_vouchers v JOIN ga_voucher_lines l ON l.voucher_id = v.id AND l.line_no = $2 JOIN ga_ledgers fl ON fl.id = l.ledger_id
      WHERE v.id = $1`, [asset.source_voucher_id, asset.source_line_no]))[0] ?? null;
  const vendor = asset.vendor_ledger_id == null ? null : (await run('SELECT id, name FROM ga_ledgers WHERE id = $1', [asset.vendor_ledger_id]))[0] ?? null;
  const live = disposals.find(d => ['draft', 'waiting', 'posted'].includes(d.status)) ?? null;
  const terms = gaTermsOf(asset, { disposal_date: live?.disposal_date ?? null });
  const today = plantDateStr();
  const upto = live ? gaAddDays(live.disposal_date, -1) : gaFyOf(today).end;
  // What the books hold: the opening, every posted run, and the catch-up of a posted disposal (the register counts it the same way).
  const booked = asset.opening_accum_paise + runs.filter(r => r.status === 'posted').reduce((s, r) => s + r.amount_paise, 0)
    + (live?.status === 'posted' ? live.catch_up_paise : 0);
  return {
    asset, category, transfers, runs, disposals, parent, source: source ? { ...source, debit_paise: gaToPaise(source.debit), debit: undefined } : null,
    vendor, parts: parts.map(p => ({ id: p.id, code: p.code, name: p.name, cost_paise: gaToPaise(p.cost) })),
    schedule: gaPolicySchedule(terms, upto),
    booked_paise: booked, policy_today_paise: gaAccumAt(terms, today),
    status: live ? (live.status === 'posted' ? 'disposed' : 'disposing') : asset.put_to_use_date ? 'in_use' : 'not_in_use',
    policy_note: GA_BOOK_POLICY_NOTE,
  };
}

// ── Additions: posted voucher lines on fixed-asset ledgers ─────────────────────────────────────────────────────────────

// The posted debits on the book's fixed-asset ledgers (the Fixed Assets group and every group under it, and every category's cost
// ledger), from `from` to `to`, each with what the register already draws from it and the vendor the voucher names: its party, or the
// first party it credits (a ledger linked to an ERP vendor or customer, or one under Sundry Creditors). The fixed-asset journals of this
// slice (source 'assets') are left out: their debits are depreciation taken out, not additions.
export async function gaListAdditions(bookId, { from, to } = {}, run = q) {
  const fromDay = gaDayIn(from, 'from', 'the first day') ?? '2000-01-01';
  const toDay = gaDayIn(to, 'to', 'the last day') ?? '2099-12-31';
  if (fromDay > toDay) throw gaError(400, 'GA_BAD_DATE', 'The start date comes after the end date.', { field: 'from' });
  const rows = await run(
    `WITH RECURSIVE fa AS (
       SELECT g.id FROM ga_groups g WHERE g.book_id = $1 AND lower(g.name) = 'fixed assets'
       UNION SELECT g.id FROM ga_groups g JOIN fa ON g.parent_id = fa.id WHERE g.book_id = $1),
     cr AS (
       SELECT g.id FROM ga_groups g WHERE g.book_id = $1 AND lower(g.name) = 'sundry creditors'
       UNION SELECT g.id FROM ga_groups g JOIN cr ON g.parent_id = cr.id WHERE g.book_id = $1)
     SELECT l.voucher_id, l.line_no, l.ledger_id, fl.name AS ledger_name, l.debit, l.narration AS line_narration, l.dims,
            v.number, v.voucher_date, v.voucher_type, v.narration, v.reference,
            COALESCE(v.party_ledger_id, (SELECT cl.ledger_id FROM ga_voucher_lines cl JOIN ga_ledgers cll ON cll.id = cl.ledger_id
                                          WHERE cl.voucher_id = v.id AND cl.credit > 0 AND (cll.party_type IS NOT NULL OR cll.group_id IN (SELECT id FROM cr))
                                          ORDER BY cl.line_no LIMIT 1)) AS party_ledger_id,
            COALESCE((SELECT SUM(a.cost) FROM ga_assets a WHERE a.book_id = $1 AND a.source_voucher_id = l.voucher_id AND a.source_line_no = l.line_no), 0) AS drawn,
            (SELECT COUNT(*)::int FROM ga_assets a WHERE a.book_id = $1 AND a.source_voucher_id = l.voucher_id AND a.source_line_no = l.line_no) AS asset_count,
            (SELECT c.id FROM ga_asset_categories c WHERE c.book_id = $1 AND c.asset_ledger_id = l.ledger_id AND c.active ORDER BY c.id LIMIT 1) AS category_id
       FROM ga_voucher_lines l
       JOIN ga_vouchers v ON v.id = l.voucher_id
       JOIN ga_ledgers fl ON fl.id = l.ledger_id
      WHERE l.book_id = $1 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL AND l.debit > 0
        AND v.source_type IS DISTINCT FROM 'assets'
        AND (fl.group_id IN (SELECT id FROM fa) OR fl.id IN (SELECT asset_ledger_id FROM ga_asset_categories WHERE book_id = $1))
        AND v.voucher_date BETWEEN $2 AND $3
      ORDER BY v.voucher_date DESC, v.id DESC, l.line_no`, [bookId, fromDay, toDay]);
  const partyIds = [...new Set(rows.map(r => r.party_ledger_id).filter(x => x != null))];
  const parties = new Map(partyIds.length ? (await run('SELECT id, name FROM ga_ledgers WHERE id = ANY($1::int[])', [partyIds])).map(p => [p.id, p.name]) : []);
  return {
    from: fromDay === '2000-01-01' ? null : fromDay, to: toDay === '2099-12-31' ? null : toDay,
    lines: rows.map(r => {
      const debit = gaToPaise(r.debit);
      const drawn = gaToPaise(r.drawn);
      return {
        voucher_id: r.voucher_id, line_no: r.line_no, number: r.number, voucher_date: r.voucher_date, voucher_type: r.voucher_type,
        narration: r.line_narration || r.narration, reference: r.reference, ledger_id: r.ledger_id, ledger_name: r.ledger_name, dims: r.dims ?? {},
        debit_paise: debit, drawn_paise: drawn, left_paise: debit - drawn, asset_count: r.asset_count, category_id: r.category_id,
        party_ledger_id: r.party_ledger_id, party_name: r.party_ledger_id == null ? null : parties.get(r.party_ledger_id) ?? null,
      };
    }),
  };
}

// ── Book depreciation runs ─────────────────────────────────────────────────────────────────────────────────────────────

// The period of a run, checked: real days, the end not before the start, inside one financial year (gaRunProblem).
function gaRunPeriodIn(from, to) {
  const f = gaDayIn(from, 'from', 'the first day of the period', { required: true });
  const t = gaDayIn(to, 'to', 'the last day of the period', { required: true });
  const problem = gaRunProblem(f, t);
  if (problem) throw gaError(400, 'GA_BAD_DATE', problem, { field: f > t ? 'from' : 'to' });
  return { from: f, to: t };
}

// The live depreciation journals of the book whose period overlaps from–to: the runs' own, and any copy re-entered by hand (a source
// key holds its period), each with the run it belongs to (null for a copy).
async function gaOverlappingRuns(run, bookId, from, to) {
  return run(
    `SELECT v.id AS voucher_id, v.number, v.status AS voucher_status, ${gaEntryStatusSql('v')} AS status, v.created_by, v.source_key,
            split_part(v.source_key, ':', 2) AS period_from, split_part(v.source_key, ':', 3) AS period_to, r.id AS run_id
       FROM ga_vouchers v LEFT JOIN ga_dep_runs r ON r.voucher_id = v.id
      WHERE v.book_id = $1 AND v.source_type = 'assets' AND v.source_key LIKE 'dep:%' AND ${gaEntryLiveSql('v')}
        AND split_part(v.source_key, ':', 2) <= $3 AND split_part(v.source_key, ':', 3) >= $2
      ORDER BY v.id`, [bookId, from, to]);
}

// Everything a run needs, read with `run` (the pool for a preview, the transaction's qc for a run): the assets in use by `to` with
// their categories, their moves, the assets with a live disposal, and what live runs before `from` charged each asset.
async function gaRunFacts(run, bookId, from, to) {
  const assets = (await run(
    `SELECT ${ASSET_COLS}, c.code AS category_code, c.name AS category_name, c.accum_ledger_id, c.asset_ledger_id, c.expense_ledger_id
       FROM ga_assets a JOIN ga_asset_categories c ON c.id = a.category_id
      WHERE a.book_id = $1 AND a.put_to_use_date IS NOT NULL AND a.put_to_use_date <= $2
      ORDER BY a.code, a.id`, [bookId, to])).map(r => ({
    ...gaAssetOut(r), category_code: r.category_code, category_name: r.category_name,
    expense_ledger_id: r.expense_ledger_id, credit_ledger_id: r.accum_ledger_id ?? r.asset_ledger_id,
  }));
  const moves = await run(
    `SELECT asset_id, transfer_date, from_location, to_location, from_dims, to_dims FROM ga_asset_transfers WHERE book_id = $1 ORDER BY asset_id, transfer_date`, [bookId]);
  const leaving = new Map((await run(
    `SELECT CAST(split_part(v.source_key, ':', 2) AS int) AS asset_id, d.disposal_date, v.number, ${gaEntryStatusSql('v')} AS status
       FROM ga_vouchers v LEFT JOIN ga_asset_disposals d ON d.voucher_id = v.id
      WHERE v.book_id = $1 AND v.source_type = 'assets' AND v.source_key LIKE 'disposal:%' AND ${gaEntryLiveSql('v')}`, [bookId]))
    .map(d => [d.asset_id, d]));
  const before = new Map((await run(
    `SELECT rl.asset_id, SUM(rl.amount) AS amount FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE rl.book_id = $1 AND r.period_to < $2 AND ${gaEntryLiveSql('v')} GROUP BY rl.asset_id`, [bookId, from])).map(r => [r.asset_id, gaToPaise(r.amount)]));
  const ledgers = new Map((await run(
    `SELECT l.id, l.name, l.active FROM ga_ledgers l WHERE l.book_id = $1 AND l.id IN (SELECT expense_ledger_id FROM ga_asset_categories WHERE book_id = $1
       UNION SELECT COALESCE(accum_ledger_id, asset_ledger_id) FROM ga_asset_categories WHERE book_id = $1)`, [bookId])).map(l => [l.id, l]));
  return { assets, moves, leaving, before, ledgers };
}

// What a run for from–to would charge, worked out: { period, charges, journal, total_paise, warnings, problems }. `charges` are per
// asset ({ asset_id, code, name, category, amount_paise, span, segments }); `journal` the draft's lines; `warnings` what to look at and
// never a refusal (an earlier period not run, an asset left out because it is being disposed of); `problems` what would refuse it (a
// switched-off ledger, too many lines).
async function gaPlanRun(run, bookId, from, to) {
  const facts = await gaRunFacts(run, bookId, from, to);
  const warnings = [];
  const problems = [];
  const charges = [];
  const left = [];
  let gapPaise = 0;
  const gapCodes = [];
  for (const asset of facts.assets) {
    const going = facts.leaving.get(asset.id);
    if (going) { left.push(`${asset.code} (${going.status === 'posted' ? 'disposed of' : 'its disposal is on its way'})`); continue; }
    const moves = facts.moves.filter(m => m.asset_id === asset.id);
    const charge = gaAssetCharge(asset, moves, from, to);
    if (charge.amount <= 0) continue;
    charges.push({
      asset_id: asset.id, code: asset.code, name: asset.name, category: asset.category_name, method: asset.method,
      expense_ledger_id: asset.expense_ledger_id, credit_ledger_id: asset.credit_ledger_id,
      amount_paise: charge.amount, span: charge.span, segments: charge.segments,
    });
    // An earlier period the policy depreciated and no live run charged: warned, so it is run too.
    const terms = gaTermsOf(asset);
    const due = gaAccumAt(terms, gaAddDays(from, -1)) - asset.opening_accum_paise;
    const done = facts.before.get(asset.id) ?? 0;
    if (due - done > 0) { gapPaise += due - done; gapCodes.push(asset.code); }
  }
  if (left.length) warnings.push({ kind: 'disposal', message: `Left out, because their disposal journal settles their depreciation: ${left.join(', ')}.` });
  if (gapPaise > 0) {
    warnings.push({ kind: 'gap', message: `Depreciation before ${gaAssetDay(from)} of ${gaMoney(gapPaise)} is not in any run yet (${gapCodes.slice(0, 8).join(', ')}`
      + `${gapCodes.length > 8 ? ` and ${gapCodes.length - 8} more` : ''}). Run the earlier period too.` });
  }
  const journal = gaRunJournal(charges, { label: 'Depreciation' });
  const total = charges.reduce((s, c) => s + c.amount_paise, 0);
  for (const l of journal) {
    const ledger = facts.ledgers.get(l.ledger_id);
    if (ledger && !ledger.active) problems.push(`${ledger.name} is switched off and takes no new postings.`);
  }
  if (journal.length > GA_JOURNAL_LINES_MAX) problems.push(`The journal would have ${journal.length} lines, and a voucher takes ${GA_JOURNAL_LINES_MAX}. Run a shorter period, or fewer departments.`);
  const named = new Map([...facts.ledgers.values()].map(l => [l.id, l.name]));
  return {
    period: { from, to, kind: gaPeriodKind(from, to) }, charges, total_paise: total,
    journal: journal.map(l => ({ ...l, ledger_name: named.get(l.ledger_id) ?? null })),
    warnings, problems: [...new Set(problems)],
  };
}

// A run's preview (a pool read): the plan, the live journals it would overlap, and the run already made for exactly this period.
export async function gaPreviewRun(bookId, { from, to } = {}) {
  const period = gaRunPeriodIn(from, to);
  const plan = await gaPlanRun(q, bookId, period.from, period.to);
  const overlaps = await gaOverlappingRuns(q, bookId, period.from, period.to);
  const same = overlaps.find(o => o.period_from === period.from && o.period_to === period.to && o.run_id != null) ?? null;
  const others = overlaps.filter(o => o !== same);
  return {
    ...plan,
    existing: same ? { run_id: same.run_id, voucher_id: same.voucher_id, number: same.number, status: same.status } : null,
    overlaps: others.map(o => ({ voucher_id: o.voucher_id, number: o.number, status: o.status, from: o.period_from, to: o.period_to, run_id: o.run_id })),
    policy_note: GA_BOOK_POLICY_NOTE,
  };
}

// Make a run (body: { book_id, from, to, client_key }): the period's depreciation as ONE draft journal (gaCreateTaxedDraft, source
// 'assets', key 'dep:<from>:<to>'), and the run with what it charged each asset. Idempotent: the same period again, or the same save
// key, answers the run already made (existing: true). Refused: a period that overlaps another live run (or a re-entered copy of one),
// a period with nothing to depreciate, a journal that could not post (a switched-off ledger). Answers { run, voucher, existing, warnings }.
export async function gaCreateRun(qc, oc, body, actor, { source = 'ui' } = {}) {
  const by = gaActing(actor);
  const b = body ?? {};
  const bookId = gaBookIdIn(b.book_id);
  const period = gaRunPeriodIn(b.from, b.to);
  const clientKey = gaClientKeyIn(b.client_key);
  await gaLockBook(oc, bookId);
  const overlaps = await gaOverlappingRuns(qc, bookId, period.from, period.to);
  const same = overlaps.find(o => o.period_from === period.from && o.period_to === period.to && o.run_id != null);
  if (same) return { ...(await gaRunView(same.run_id, qc)), existing: true, warnings: [] };
  if (overlaps.length) {
    const o = overlaps[0];
    throw gaError(409, 'GA_EXISTS', `${gaSpanText(period.from, period.to)} overlaps the depreciation for ${gaSpanText(o.period_from, o.period_to)} `
      + `(${o.number ?? `a ${o.status === 'waiting' ? 'journal waiting for approval' : 'draft journal'} by ${o.created_by}`}${o.run_id == null ? ', re-entered by hand' : ''}). `
      + 'Two runs over the same days would charge the depreciation twice: discard or reverse that one first, or run the days it leaves out.', { field: 'from' });
  }
  const plan = await gaPlanRun(qc, bookId, period.from, period.to);
  if (!plan.charges.length) {
    throw gaError(409, 'GA_BAD_INPUT', `There is no depreciation to charge for ${gaSpanText(period.from, period.to)}: no asset of this book was in use and depreciating then.`);
  }
  if (plan.problems.length) throw gaError(409, 'GA_BAD_INPUT', plan.problems[0]);
  const lines = plan.journal.map(({ ledger_name, ...l }) => l);
  const fingerprint = gaLinesFingerprint(lines);
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: bookId, voucher_type: 'journal', voucher_date: period.to,
    narration: `Book depreciation, ${gaSpanText(period.from, period.to)}: ${plan.charges.length} ${plan.charges.length === 1 ? 'asset' : 'assets'} `
      + `(Fixed assets register). ${GA_BOOK_POLICY_NOTE}`,
    reference: `DEP ${period.from}..${period.to}`,
    lines,
    source_type: 'assets', source_key: `dep:${period.from}:${period.to}`, source_fingerprint: gaShortPrint(fingerprint), client_key: clientKey,
  }, actor, { source });
  if (voucher.existing) {
    const mine = await oc('SELECT id FROM ga_dep_runs WHERE voucher_id = $1', [voucher.id]);
    if (mine) return { ...(await gaRunView(mine.id, qc)), existing: true, warnings: voucher.warnings ?? [] };
    throw gaError(409, 'GA_EXISTS', `A journal for this depreciation period is already in the books (voucher #${voucher.id}) and is not one of the register's runs `
      + '(a copy re-entered by hand). Discard or reverse it, then run the period again.');
  }
  const runRow = await oc(
    `INSERT INTO ga_dep_runs (book_id, period_from, period_to, frequency, voucher_id, total, asset_count, lines_fingerprint, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9, $10) RETURNING id`,
    [bookId, period.from, period.to, plan.period.kind, voucher.id, gaFromPaise(plan.total_paise), plan.charges.length, fingerprint, by.id, by.name]);
  for (const c of plan.charges) {
    for (const s of c.segments) {
      await qc(
        `INSERT INTO ga_dep_run_lines (book_id, run_id, asset_id, seg_from, seg_to, days, amount, dims, expense_ledger_id, credit_ledger_id, created_by_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::jsonb, $9, $10, $11, $12)`,
        [bookId, runRow.id, c.asset_id, s.from, s.to, s.days, gaFromPaise(s.amount), JSON.stringify(s.dims ?? {}), c.expense_ledger_id, c.credit_ledger_id, by.id, by.name]);
    }
  }
  const view = await gaRunView(runRow.id, qc);
  await gaAudit(qc, {
    bookId, entity: 'asset_run', entityId: runRow.id, action: 'create', userId: by.id, userName: by.name, source,
    after: { run: view.run, charges: plan.charges.map(c => ({ asset_id: c.asset_id, code: c.code, amount_paise: c.amount_paise })) },
  });
  return { ...view, existing: false, warnings: [...plan.warnings.map(w => w.message), ...(voucher.warnings ?? []).map(w => w.message)] };
}

const gaRunOut = r => ({
  id: r.id, book_id: r.book_id, period_from: r.period_from, period_to: r.period_to, frequency: r.frequency, voucher_id: r.voucher_id,
  number: r.number, status: r.status, voucher_date: r.voucher_date, total_paise: gaToPaise(r.total), asset_count: r.asset_count,
  created_by: r.created_by, created_at: r.created_at, posted_at: r.posted_at, edited: r.edited === true,
});

// The book's runs, newest period first, with their journals' status and whether a journal was edited by hand since it was made.
export async function gaListRuns(bookId, run = q) {
  const rows = await run(
    `SELECT r.id, r.book_id, r.period_from, r.period_to, r.frequency, r.voucher_id, r.total, r.asset_count, r.created_by, r.created_at, r.lines_fingerprint,
            v.number, v.voucher_date, v.posted_at, ${gaEntryStatusSql('v')} AS status
       FROM ga_dep_runs r JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE r.book_id = $1 ORDER BY r.period_to DESC, r.id DESC`, [bookId]);
  const edited = await gaEditedVouchers(run, rows.map(r => ({ voucher_id: r.voucher_id, fingerprint: r.lines_fingerprint })));
  return rows.map(r => gaRunOut({ ...r, edited: edited.has(r.voucher_id) }));
}

// Which of these journals no longer have the lines they were made with.
async function gaEditedVouchers(run, items) {
  if (!items.length) return new Set();
  const lines = await run(
    `SELECT voucher_id, ledger_id, debit, credit, dims FROM ga_voucher_lines WHERE voucher_id = ANY($1::int[])`, [items.map(i => i.voucher_id)]);
  const by = new Map();
  for (const l of lines) {
    const list = by.get(l.voucher_id) ?? [];
    list.push({ ledger_id: l.ledger_id, debit_paise: gaToPaise(l.debit), credit_paise: gaToPaise(l.credit), dims: l.dims ?? {} });
    by.set(l.voucher_id, list);
  }
  return new Set(items.filter(i => gaLinesFingerprint(by.get(i.voucher_id) ?? []) !== i.fingerprint).map(i => i.voucher_id));
}

// One run: the run, and what it charged each asset by department.
export async function gaRunView(id, run = q) {
  const r = (await run(
    `SELECT r.id, r.book_id, r.period_from, r.period_to, r.frequency, r.voucher_id, r.total, r.asset_count, r.created_by, r.created_at, r.lines_fingerprint,
            v.number, v.voucher_date, v.posted_at, ${gaEntryStatusSql('v')} AS status
       FROM ga_dep_runs r JOIN ga_vouchers v ON v.id = r.voucher_id WHERE r.id = $1`, [id]))[0];
  if (!r) throw gaMissing();
  const edited = await gaEditedVouchers(run, [{ voucher_id: r.voucher_id, fingerprint: r.lines_fingerprint }]);
  const lines = await run(
    `SELECT rl.asset_id, a.code, a.name, rl.seg_from, rl.seg_to, rl.days, rl.amount, rl.dims, rl.expense_ledger_id, rl.credit_ledger_id
       FROM ga_dep_run_lines rl JOIN ga_assets a ON a.id = rl.asset_id WHERE rl.run_id = $1 ORDER BY a.code, rl.seg_from`, [id]);
  return {
    run: gaRunOut({ ...r, edited: edited.has(r.voucher_id) }),
    lines: lines.map(l => ({ ...l, amount_paise: gaToPaise(l.amount), amount: undefined, dims: l.dims ?? {} })),
    policy_note: GA_BOOK_POLICY_NOTE,
  };
}

// ── Disposals ─────────────────────────────────────────────────────────────────────────────────────────────────────

// A disposal's request checked: { disposal_date, kind, proceeds_paise, proceeds_ledger_id, gain_ledger_id, loss_ledger_id, reason }.
function gaCleanDisposal(body) {
  const b = body ?? {};
  const kind = b.kind ?? 'sale';
  if (!GA_DISPOSAL_KINDS.includes(kind)) throw gaBad('A disposal is a sale, a discard, or an asset destroyed or lost.', 'kind');
  const ledger = key => (b[key] == null || b[key] === '' ? null : gaIdOf(b[key]));
  return {
    date: gaDayIn(b.disposal_date, 'disposal_date', 'the day it leaves the business', { required: true }),
    kind,
    proceeds_paise: gaPaiseIn(b.proceeds_paise, 'proceeds_paise', 'what it brings in'),
    proceeds_ledger_id: ledger('proceeds_ledger_id'),
    gain_ledger_id: ledger('gain_ledger_id'),
    loss_ledger_id: ledger('loss_ledger_id'),
    reason: gaOptionalText(b.reason, 'reason', GA_TEXT_MAX),
    client_key: gaClientKeyIn(b.client_key),
  };
}

// A disposal worked out against the books (`run` reads): the asset, its category, what the books hold for it, the plan, and whatever
// refuses it. `problem` is the refusal's sentence, or '' when it can be drafted.
async function gaPlanDisposal(run, assetId, d) {
  const row = (await run(`SELECT ${ASSET_COLS} FROM ga_assets a WHERE a.id = $1`, [assetId]))[0];
  if (!row) throw gaMissing();
  const asset = gaAssetOut(row);
  const category = (await gaListAssetCategories(asset.book_id, run)).find(c => c.id === asset.category_id);
  const use = await gaAssetUse(run, assetId);
  const transfers = await run('SELECT transfer_date, from_dims, to_dims, from_location, to_location FROM ga_asset_transfers WHERE asset_id = $1', [assetId]);
  const posted = use.live_runs.filter(r => r.status === 'posted');
  const bookedRuns = gaToPaise((await run(
    `SELECT COALESCE(SUM(rl.amount), 0) AS amount FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE rl.asset_id = $1 AND v.status = 'posted' AND v.reversed_by_id IS NULL`, [assetId]))[0].amount);
  const booked = asset.opening_accum_paise + bookedRuns;
  const ledgers = {
    asset_ledger_id: category.asset_ledger_id, accum_ledger_id: category.accum_ledger_id, expense_ledger_id: category.expense_ledger_id,
    proceeds_ledger_id: d.proceeds_ledger_id, gain_ledger_id: d.gain_ledger_id ?? category.gain_ledger_id, loss_ledger_id: d.loss_ledger_id ?? category.loss_ledger_id,
  };
  const dims = gaDimsOn(gaDimsTimeline(asset, transfers), gaAddDays(d.date, -1));
  const plan = gaDisposalPlan({ asset, date: d.date, proceeds_paise: d.proceeds_paise, booked_paise: booked, ledgers, dims });
  // The ledgers the disposal names: this book's and switched on. Money that comes into a bank or cash ledger makes the entry a receipt
  // (a journal takes no bank or cash line), as Tally enters a sale of an asset for cash.
  const named = [ledgers.proceeds_ledger_id, ledgers.gain_ledger_id, ledgers.loss_ledger_id].filter(x => x != null);
  const found = new Map(named.length ? (await run('SELECT id, name, active, group_id, book_id FROM ga_ledgers WHERE id = ANY($1::int[])', [named])).map(l => [l.id, l]) : []);
  const kinds = await gaGroupKinds(run, asset.book_id);
  const proceedsLedger = ledgers.proceeds_ledger_id == null ? null : found.get(ledgers.proceeds_ledger_id) ?? null;
  const voucherType = d.proceeds_paise > 0 && proceedsLedger && kinds.get(proceedsLedger.group_id)?.is_bank_cash ? 'receipt' : 'journal';
  const wrong = named.map(x => found.get(x)).find(l => !l || l.book_id !== asset.book_id || !l.active);
  let problem = '';
  if (wrong !== undefined) problem = wrong ? `${wrong.name} ${wrong.book_id !== asset.book_id ? "isn't one of this book's ledgers" : 'is switched off and takes no new postings'}.` : "A ledger the disposal names isn't one of this book's.";
  else if (use.disposal) problem = `${asset.code} already has a disposal journal (${use.disposal.number ?? use.disposal.status}). Discard or reverse it first.`;
  else if (d.date < asset.purchase_date) problem = `${asset.code} was bought on ${gaAssetDay(asset.purchase_date)}: it can't leave before that.`;
  else if (asset.dep_charged_to && d.date <= asset.dep_charged_to) problem = `Depreciation of ${asset.code} was charged up to ${gaAssetDay(asset.dep_charged_to)} before the register: date the disposal after that.`;
  else if (use.open_runs.length) {
    const r = use.open_runs[0];
    problem = `The depreciation run for ${gaSpanText(r.period_from, r.period_to)} includes ${asset.code} and is ${r.status === 'waiting' ? 'waiting for approval' : 'still a draft'}. `
      + 'Post it or discard it before recording the disposal, so the books count its depreciation once.';
  } else if (posted.some(r => r.charged_to >= d.date)) {
    const r = posted.find(x => x.charged_to >= d.date);
    problem = `${r.number} depreciated ${asset.code} up to ${gaAssetDay(r.charged_to)}. A disposal dated ${gaAssetDay(d.date)} would leave depreciation in the books for days `
      + 'after it left. Reverse that run first (it can be run again without this asset), or date the disposal after its end.';
  } else if (plan.missing) problem = plan.missing;
  else if (plan.lines.length < 2) problem = `Nothing to post: ${asset.code} stands at nil in the books and brings nothing in.`;
  return { asset, category, plan, booked, problem, ledgers, voucherType };
}

// A disposal's preview (a pool read).
export async function gaPreviewDisposal(assetId, query) {
  const d = gaCleanDisposal({ ...query, proceeds_paise: query?.proceeds_paise == null || query.proceeds_paise === '' ? 0 : Number(query.proceeds_paise) });
  const { asset, plan, booked, problem, ledgers, voucherType } = await gaPlanDisposal(q, assetId, d);
  const names = new Map((await q('SELECT id, name FROM ga_ledgers WHERE id = ANY($1::int[])', [plan.lines.map(l => l.ledger_id)])).map(l => [l.id, l.name]));
  return {
    asset_id: asset.id, date: d.date, kind: d.kind, cost_paise: asset.cost_paise, booked_paise: booked, voucher_type: voucherType, ...plan,
    lines: plan.lines.map(l => ({ ...l, ledger_name: names.get(l.ledger_id) ?? null })), ledgers, problem,
  };
}

// Record a disposal: the draft journal for it (gaCreateTaxedDraft, source 'assets', key 'disposal:<asset id>') and the disposal with
// its figures. Answers { disposal, voucher, existing }.
export async function gaCreateDisposal(qc, oc, assetId, body, actor, { source = 'ui' } = {}) {
  const by = gaActing(actor);
  const d = gaCleanDisposal(body);
  const seen = await oc('SELECT book_id FROM ga_assets WHERE id = $1', [assetId]);
  if (!seen) throw gaMissing();
  await gaLockBook(oc, seen.book_id);
  if (d.client_key) {
    const again = await oc(
      `SELECT d.id FROM ga_asset_disposals d JOIN ga_vouchers v ON v.id = d.voucher_id WHERE v.client_key = $1::uuid AND d.asset_id = $2`, [d.client_key, assetId]);
    if (again) return { disposal: (await gaAssetView(assetId, qc)).disposals.find(x => x.id === again.id), existing: true };
  }
  const { asset, plan, booked, problem, voucherType } = await gaPlanDisposal(qc, assetId, d);
  if (problem) throw gaError(409, 'GA_BAD_INPUT', problem, { field: 'disposal_date' });
  const kindWord = { sale: 'Sale', discard: 'Discard', destroyed: 'Loss' }[d.kind];
  const fingerprint = gaLinesFingerprint(plan.lines);
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: asset.book_id, voucher_type: voucherType, voucher_date: d.date,
    narration: `${kindWord} of ${asset.code} ${asset.name} on ${gaAssetDay(d.date)}: book value ${gaMoney(plan.nbv_paise)}, `
      + `${d.proceeds_paise > 0 ? `proceeds ${gaMoney(d.proceeds_paise)}` : 'nothing received'}, `
      + `${plan.gain_loss_paise >= 0 ? 'profit' : 'loss'} ${gaMoney(Math.abs(plan.gain_loss_paise))}.${d.reason ? ` ${d.reason}` : ''}`.slice(0, 2000),
    reference: `${asset.code} ${kindWord.toLowerCase()}`,
    lines: plan.lines, source_type: 'assets', source_key: `disposal:${asset.id}`, source_fingerprint: gaShortPrint(fingerprint), client_key: d.client_key,
  }, actor, { source });
  if (voucher.existing) throw gaError(409, 'GA_EXISTS', `${asset.code} already has a disposal journal (voucher #${voucher.id}). Discard or reverse it first.`);
  const row = await oc(
    `INSERT INTO ga_asset_disposals (book_id, asset_id, disposal_date, kind, proceeds, proceeds_ledger_id, cost, booked_accum, catch_up, gain_loss,
                                     voucher_id, reason, lines_fingerprint, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6, $7::numeric, $8::numeric, $9::numeric, $10::numeric, $11, $12, $13, $14, $15) RETURNING id`,
    [asset.book_id, asset.id, d.date, d.kind, gaFromPaise(d.proceeds_paise), d.proceeds_ledger_id, gaFromPaise(asset.cost_paise), gaFromPaise(booked),
      gaFromPaise(plan.catch_up_paise), gaFromPaise(plan.gain_loss_paise), voucher.id, d.reason, fingerprint, by.id, by.name]);
  const disposal = (await gaAssetView(asset.id, qc)).disposals.find(x => x.id === row.id);
  await gaAudit(qc, {
    bookId: asset.book_id, entity: 'asset', entityId: asset.id, action: 'dispose', userId: by.id, userName: by.name, source, reason: d.reason,
    after: { disposal, voucher_id: voucher.id },
  });
  return { disposal, voucher, existing: false, warnings: (voucher.warnings ?? []).map(w => w.message) };
}

// The book's disposals from `from` to `to` (void ones included, marked), newest first.
export async function gaListDisposals(bookId, { from, to } = {}, run = q) {
  const fromDay = gaDayIn(from, 'from', 'the first day') ?? '2000-01-01';
  const toDay = gaDayIn(to, 'to', 'the last day') ?? '2099-12-31';
  const rows = await run(
    `SELECT d.id, d.asset_id, a.code, a.name, c.name AS category_name, d.disposal_date, d.kind, d.proceeds, d.cost, d.booked_accum, d.catch_up,
            d.gain_loss, d.voucher_id, v.number, ${gaEntryStatusSql('v')} AS status, d.reason, d.created_by
       FROM ga_asset_disposals d JOIN ga_assets a ON a.id = d.asset_id JOIN ga_asset_categories c ON c.id = a.category_id JOIN ga_vouchers v ON v.id = d.voucher_id
      WHERE d.book_id = $1 AND d.disposal_date BETWEEN $2 AND $3 ORDER BY d.disposal_date DESC, d.id DESC`, [bookId, fromDay, toDay]);
  return rows.map(r => ({
    id: r.id, asset_id: r.asset_id, code: r.code, name: r.name, category_name: r.category_name, disposal_date: r.disposal_date, kind: r.kind,
    proceeds_paise: gaToPaise(r.proceeds), cost_paise: gaToPaise(r.cost), accum_paise: gaToPaise(r.booked_accum) + gaToPaise(r.catch_up),
    catch_up_paise: gaToPaise(r.catch_up), nbv_paise: gaToPaise(r.cost) - gaToPaise(r.booked_accum) - gaToPaise(r.catch_up),
    gain_loss_paise: gaToPaise(r.gain_loss), voucher_id: r.voucher_id, number: r.number, status: r.status, reason: r.reason, created_by: r.created_by,
  }));
}

// ── Reports ────────────────────────────────────────────────────────────────────────────────────────────────────────

function gaReportPeriod(from, to) {
  const f = gaDayIn(from, 'from', 'the first day', { required: true });
  const t = gaDayIn(to, 'to', 'the last day', { required: true });
  if (f > t) throw gaError(400, 'GA_BAD_DATE', 'The start date comes after the end date.', { field: 'from' });
  return { from: f, to: t };
}

// The book depreciation schedule for from–to: per asset and per category, the gross block (cost brought forward, additions,
// disposals, carried forward), the depreciation (brought forward, booked in the period, written back on disposals, carried forward),
// the net block at both ends, and beside them what the policy says is due for the period and what is still waiting in draft runs.
export async function gaAssetSchedule(bookId, { from, to } = {}, run = q) {
  const period = gaReportPeriod(from, to);
  const assets = (await run(
    `SELECT ${ASSET_COLS}, c.code AS category_code, c.name AS category_name FROM ga_assets a JOIN ga_asset_categories c ON c.id = a.category_id
      WHERE a.book_id = $1 AND a.purchase_date <= $2 ORDER BY c.name, a.code`, [bookId, period.to])).map(r => ({ ...gaAssetOut(r), category_code: r.category_code, category_name: r.category_name }));
  const runLines = await run(
    `SELECT rl.asset_id, r.period_to, v.status, v.reversed_by_id, SUM(rl.amount) AS amount
       FROM ga_dep_run_lines rl JOIN ga_dep_runs r ON r.id = rl.run_id JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE rl.book_id = $1 AND ${gaEntryLiveSql('v')} GROUP BY rl.asset_id, r.period_to, v.status, v.reversed_by_id`, [bookId]);
  const disposals = new Map((await run(
    `SELECT DISTINCT ON (d.asset_id) d.asset_id, d.disposal_date, d.booked_accum, d.catch_up, d.proceeds, d.gain_loss, v.status
       FROM ga_asset_disposals d JOIN ga_vouchers v ON v.id = d.voucher_id WHERE d.book_id = $1 AND ${gaEntryLiveSql('v')}
      ORDER BY d.asset_id, d.id DESC`, [bookId])).map(d => [d.asset_id, d]));
  const rows = assets.map(a => {
    const d = disposals.get(a.id);
    const out = d && d.status === 'posted' ? d : null;
    const outBefore = out && out.disposal_date < period.from;
    const outIn = out && out.disposal_date >= period.from && out.disposal_date <= period.to;
    const mine = runLines.filter(l => l.asset_id === a.id);
    const posted = (pred) => mine.filter(l => l.status === 'posted' && pred(l)).reduce((s, l) => s + gaToPaise(l.amount), 0);
    const pending = mine.filter(l => l.status !== 'posted' && l.period_to >= period.from && l.period_to <= period.to).reduce((s, l) => s + gaToPaise(l.amount), 0);
    const inBefore = a.purchase_date < period.from && !outBefore;
    const costBf = inBefore ? a.cost_paise : 0;
    const additions = a.purchase_date >= period.from ? a.cost_paise : 0;
    const disposedCost = outIn ? a.cost_paise : 0;
    const depBf = inBefore ? a.opening_accum_paise + posted(l => l.period_to < period.from) : 0;
    const catchUp = outIn ? gaToPaise(out.catch_up) : 0;
    const depPeriod = (outBefore ? 0 : posted(l => l.period_to >= period.from && l.period_to <= period.to)) + catchUp;
    const writtenBack = outIn ? gaToPaise(out.booked_accum) + catchUp : 0;
    const openingIn = !inBefore && !outBefore ? a.opening_accum_paise : 0;   // brought in with the asset, in the period
    const depCf = depBf + openingIn + depPeriod - writtenBack;
    const costCf = costBf + additions - disposedCost;
    const terms = gaTermsOf(a, { disposal_date: d?.disposal_date ?? null });
    const due = outBefore ? 0 : gaDepFor(terms, period.from, period.to);
    return {
      asset_id: a.id, code: a.code, name: a.name, category_code: a.category_code, category_name: a.category_name, method: a.method,
      rate: a.rate, life_months: a.life_months,
      cost_bf_paise: costBf, additions_paise: additions, disposals_paise: disposedCost, cost_cf_paise: costCf,
      dep_bf_paise: depBf, dep_opening_in_paise: openingIn, dep_period_paise: depPeriod, dep_written_back_paise: writtenBack, dep_cf_paise: depCf,
      nbv_bf_paise: costBf - depBf, nbv_cf_paise: costCf - depCf, due_paise: due, pending_paise: pending,
      not_run_paise: Math.max(0, due - depPeriod - pending),
    };
  });
  const sum = (list, key) => list.reduce((s, r) => s + r[key], 0);
  const keys = ['cost_bf_paise', 'additions_paise', 'disposals_paise', 'cost_cf_paise', 'dep_bf_paise', 'dep_opening_in_paise', 'dep_period_paise',
    'dep_written_back_paise', 'dep_cf_paise', 'nbv_bf_paise', 'nbv_cf_paise', 'due_paise', 'pending_paise', 'not_run_paise'];
  const byCategory = [...new Set(rows.map(r => r.category_code))].map(code => {
    const list = rows.filter(r => r.category_code === code);
    return { category_code: code, category_name: list[0].category_name, assets: list.length, ...Object.fromEntries(keys.map(k => [k, sum(list, k)])) };
  });
  return { period, assets: rows, categories: byCategory, totals: Object.fromEntries(keys.map(k => [k, sum(rows, k)])), policy_note: GA_BOOK_POLICY_NOTE };
}

// Additions (bought from–to) and disposals (leaving from–to) for one report.
export async function gaAssetMovements(bookId, { from, to } = {}, run = q) {
  const period = gaReportPeriod(from, to);
  const additions = (await run(
    `SELECT ${ASSET_COLS}, c.name AS category_name, sv.number AS source_number, vl.name AS vendor_ledger_name
       FROM ga_assets a JOIN ga_asset_categories c ON c.id = a.category_id LEFT JOIN ga_vouchers sv ON sv.id = a.source_voucher_id
       LEFT JOIN ga_ledgers vl ON vl.id = a.vendor_ledger_id
      WHERE a.book_id = $1 AND a.purchase_date BETWEEN $2 AND $3 ORDER BY a.purchase_date, a.code`, [bookId, period.from, period.to]))
    .map(r => ({ ...gaAssetOut(r), category_name: r.category_name, source_number: r.source_number, vendor: r.vendor_ledger_name ?? r.vendor_name }));
  return { period, additions, disposals: await gaListDisposals(bookId, period, run) };
}

// ── Income tax: the rules ────────────────────────────────────────────────────────────────────────────────────────────

const GA_SOURCE_S33 = 'https://wm.incometaxindia.gov.in/w/section-33-180';
const GA_SOURCE_S41 = 'https://wm.incometaxindia.gov.in/w/section-41-166';
const GA_SOURCE_R25 = 'https://wm.incometaxindia.gov.in/w/rule-25-9';
const GA_SOURCE_APPX = 'https://wm.incometaxindia.gov.in/w/appendix-i-1';
const GA_CHECKED_ON = '2026-11-20';
const GA_CHECKED_BY = 'General Accounting build (S10), against the Income Tax Department\'s pages';
const GA_ITDEP_FROM = '2026-04-01';   // the Income-tax Act, 2025 and the Income-tax Rules, 2026 apply from tax year 2026-27
// The income-tax research of 2026-11-21 (design 2026-11-21 §E; its report's Sources give these pages exactly).
const GA_IT_READ_ON = '2026-11-21';
const GA_IT_READ_BY = 'Income-tax research (read on the official page on 2026-11-21)';
const GA_IT_SOURCE_APPX = 'https://www.incometaxindia.gov.in/w/appendix-i-1';
const GA_IT_SOURCE_S39 = 'https://www.incometaxindia.gov.in/w/section-39-172';

const block = (code, title, rate, entry) => Object.freeze({
  rule_key: `${GA_ITDEP_BLOCK_PREFIX}${code}`, area: 'other', title: `Depreciation block: ${title}`, params: Object.freeze({ rate, block: code }),
  applicability: `The block of assets "${title}" (Income-tax Rules, 2026, Appendix I, ${entry}) is depreciated at ${rate}% of its written-down value `
    + 'a tax year (Income-tax Act, 2025, s.33(3)(a); rule 25(1)). Which block an asset belongs to is the business\'s and its CA\'s call.',
  effective_from: GA_ITDEP_FROM, source_title: 'Income-tax Rules, 2026 — Appendix I (see rule 25): Table of rates at which depreciation is admissible',
  source_url: GA_SOURCE_APPX, source_kind: 'official', last_verified_on: GA_CHECKED_ON, verified_by: GA_CHECKED_BY, confidence: 'verified',
  change_reason: `Seeded by the Fixed assets register: ${entry} of Appendix I as published by the Income Tax Department (checked ${GA_CHECKED_ON}).`,
});

// The income-tax depreciation rules this register reads (rule keys IN.ITDEP.*), each with its official source. Proposed through the
// rules registry (gaProposeTaxRule, S3) and in force only once a second person has reviewed them. ADDITIONAL and CAP40 (marked
// needs_professional_confirmation) depend on the business's facts and are never used to work out a figure here; the ENERGY block,
// also to confirm, is a block like the others once the CA has confirmed it and it is reviewed; COST says what an asset's income-tax
// cost leaves out and works out no figure (the cost is typed).
export const GA_ITDEP_RULES = Object.freeze([
  Object.freeze({
    rule_key: 'IN.ITDEP.HALF_RATE', area: 'other', title: 'Depreciation at half the rate for an asset used under 180 days in the year of acquisition',
    params: Object.freeze({ min_days: 180, factor_pct: 50 }),
    applicability: 'An asset acquired during the tax year and put to use for the business for less than 180 days in that tax year is depreciated at 50% of '
      + 'the prescribed rate (Income-tax Act, 2025, s.33(4)). The register counts the days from the day it is put to use to 31 March, both included.',
    effective_from: GA_ITDEP_FROM, source_title: 'Income-tax Act, 2025 — section 33 (Deduction for depreciation), sub-section (4)', source_url: GA_SOURCE_S33,
    source_kind: 'official', last_verified_on: GA_CHECKED_ON, verified_by: GA_CHECKED_BY, confidence: 'verified',
    change_reason: `Seeded by the Fixed assets register from s.33(4) of the Income-tax Act, 2025 (checked ${GA_CHECKED_ON}).`,
  }),
  block('BUILDING_RES', 'Buildings used mainly for residential purposes (except hotels and boarding houses)', 5, 'Part A, item I.1'),
  block('BUILDING', 'Buildings other than those used mainly for residential purposes', 10, 'Part A, item I.2'),
  block('BUILDING_TEMP', 'Purely temporary erections such as wooden structures', 40, 'Part A, item I.4'),
  block('FURNITURE', 'Furniture and fittings, including electrical fittings', 10, 'Part A, item II'),
  block('PLANT', 'Machinery and plant (general, not covered by a special entry)', 15, 'Part A, item III.1'),
  block('MOTOR_CAR', 'Motor cars, other than those used in a business of running them on hire', 15, 'Part A, item III.2(i)'),
  block('COMPUTERS', 'Computers including computer software', 40, 'Part A, item III.5'),
  block('INTANGIBLES', 'Know-how, patents, copyrights, trademarks, licences, franchises and similar rights', 25, 'Part B'),
  // From the income-tax research of 2026-11-21: a block it named only by its item (to confirm), and what counts as an asset's cost.
  Object.freeze({
    rule_key: `${GA_ITDEP_BLOCK_PREFIX}ENERGY`, area: 'other', title: 'Depreciation block: Pollution-control, energy-saving and solar equipment',
    params: Object.freeze({ rate: 40, block: 'ENERGY' }),
    applicability: 'Pollution-control, energy-saving and solar equipment is depreciated at 40% of its written-down value a tax year (Income-tax '
      + 'Act, 2025, s.33(3); rule 25(1)), read in Appendix I of the Income-tax Rules, 2026 under Part A, item III (machinery and plant). To '
      + 'confirm with the CA before use: the sub-entry of item III (the research named only item III, not its sub-item or the list of devices '
      + 'it covers), and that each asset put in this block is a device that sub-entry lists. Which block an asset belongs to is the '
      + 'business\'s and its CA\'s call.',
    effective_from: GA_ITDEP_FROM,
    source_title: 'Income-tax Rules, 2026 — Appendix I (see rule 25): Table of rates at which depreciation is admissible, Part A, item III',
    source_url: GA_IT_SOURCE_APPX, source_kind: 'official', last_verified_on: GA_IT_READ_ON, verified_by: GA_IT_READ_BY,
    confidence: 'needs_professional_confirmation',
    change_reason: `Proposed by the Fixed assets register from the income-tax research of ${GA_IT_READ_ON}: Appendix I, Part A, item III, 40%; `
      + 'its sub-entry to confirm with the CA.',
  }),
  Object.freeze({
    rule_key: 'IN.ITDEP.COST', area: 'other',
    title: 'Actual cost of an asset (s.39, was s.43(1)): without the GST input credit claimed, subsidies, or a cash payment above ₹10,000 in a day',
    params: Object.freeze({ section: '39', subsections: '39(1), (2)', was: '43(1)',
      leaves_out: Object.freeze(['the GST input tax credit claimed', 'subsidies']), cash_payment_over_per_day: 10000 }),
    applicability: 'What an asset\'s actual cost for income tax leaves out: the GST input tax credit claimed, subsidies, and any payment in cash '
      + 'above ₹10,000 in a day (Income-tax Act, 2025, s.39(1) and (2)). The register does not work it out: type the actual cost for income '
      + 'tax on an asset where it differs from its book cost; the block schedule takes it in place of the cost.',
    effective_from: GA_ITDEP_FROM, source_title: 'Income-tax Act, 2025 — section 39 (Actual cost), sub-sections (1) and (2) (Year 2026 text)',
    source_url: GA_IT_SOURCE_S39, source_kind: 'official', last_verified_on: GA_IT_READ_ON, verified_by: GA_IT_READ_BY, confidence: 'verified',
    change_reason: `Proposed by the Fixed assets register from the income-tax research of ${GA_IT_READ_ON}: what an asset's actual cost leaves out, s.39.`,
  }),
  Object.freeze({
    rule_key: 'IN.ITDEP.ADDITIONAL', area: 'other', title: 'Additional depreciation on new machinery or plant (manufacture or production)',
    params: Object.freeze({ rate: 20, short_rate: 10 }),
    applicability: 'For a business of manufacture or production: 20% of the actual cost of new machinery or plant in the year it is acquired and put to use, '
      + '10% when used under 180 days that year and the other 10% the next year (Income-tax Act, 2025, s.33(8) and (9); not for office appliances, road '
      + 'vehicles, used or office/residential installations). NOT worked out by the register: whether it applies depends on the business, the asset and '
      + 'the tax regime the proprietor files under. Confirm with the CA.',
    effective_from: GA_ITDEP_FROM, source_title: 'Income-tax Act, 2025 — section 33(8) and (9)', source_url: GA_SOURCE_S33, source_kind: 'official',
    last_verified_on: GA_CHECKED_ON, verified_by: GA_CHECKED_BY, confidence: 'needs_professional_confirmation',
    change_reason: `Seeded by the Fixed assets register from s.33(8)-(9) (checked ${GA_CHECKED_ON}); applicability to confirm with the CA.`,
  }),
  Object.freeze({
    rule_key: 'IN.ITDEP.CAP40', area: 'other', title: 'No block above 40% for a person under the concessional regime',
    params: Object.freeze({ cap: 40 }),
    applicability: 'A block\'s depreciation does not exceed 40% of its written-down value for an individual whose income is taxed under section 202(1), and '
      + 'for the companies and co-operative societies rule 25(2) names. No block this register proposes is above 40%, so it changes no figure here. Which '
      + 'regime applies is to confirm with the CA.',
    effective_from: GA_ITDEP_FROM, source_title: 'Income-tax Rules, 2026 — rule 25(2)', source_url: GA_SOURCE_R25, source_kind: 'official',
    last_verified_on: GA_CHECKED_ON, verified_by: GA_CHECKED_BY, confidence: 'needs_professional_confirmation',
    change_reason: `Seeded by the Fixed assets register from rule 25(2) (checked ${GA_CHECKED_ON}); the regime to confirm with the CA.`,
  }),
]);

// Propose, through the rules registry, every IN.ITDEP rule this book does not hold yet (no version of its key). Idempotent. Answers
// { proposed: [rules], already: [rule keys] }.
export async function gaProposeItDepRules(qc, oc, bookId, actor) {
  gaActing(actor);
  const held = new Set((await qc(`SELECT DISTINCT rule_key FROM ga_tax_rules WHERE book_id = $1 AND rule_key LIKE 'IN.ITDEP.%'`, [bookId])).map(r => r.rule_key));
  const proposed = [];
  const already = [];
  for (const rule of GA_ITDEP_RULES) {
    if (held.has(rule.rule_key)) { already.push(rule.rule_key); continue; }
    proposed.push(await gaProposeTaxRule(qc, oc, bookId, { ...rule, params: { ...rule.params } }, actor));
  }
  return { proposed, already };
}

// ── Income tax: block openings ─────────────────────────────────────────────────────────────────────────────────────

const gaOpeningOut = r => ({ ...r, opening_wdv_paise: gaToPaise(r.opening_wdv), opening_wdv: undefined });

export async function gaListItOpenings(bookId, run = q) {
  return (await run(
    `SELECT id, book_id, block_key, tax_year_start, opening_wdv, source_note, created_by, created_at, updated_by, updated_at
       FROM ga_asset_it_openings WHERE book_id = $1 ORDER BY block_key, tax_year_start`, [bookId])).map(gaOpeningOut);
}

// Set a block's written-down value as at the start of a tax year (body: { book_id, block_key, tax_year (2026-27) or tax_year_start,
// opening_wdv_paise, source_note }). One per block and year: a second save of the same block and year changes it, audited.
export async function gaSaveItOpening(qc, oc, body, actor) {
  const by = gaActing(actor);
  const b = body ?? {};
  const bookId = gaBookIdIn(b.book_id);
  const key = gaRuleKeyIn(b.block_key, 'block_key');
  if (!key || !key.startsWith(GA_ITDEP_BLOCK_PREFIX)) throw gaBad(`Name the block by its rule key, ${GA_ITDEP_BLOCK_PREFIX}…`, 'block_key');
  const year = gaTaxYearOf(b.tax_year) ?? (typeof b.tax_year_start === 'string' && /^[0-9]{4}-04-01$/.test(b.tax_year_start) ? gaFyOf(b.tax_year_start) : null);
  if (!year) throw gaBad('Say the tax year the opening is for, like 2026-27.', 'tax_year');
  const wdv = gaPaiseIn(b.opening_wdv_paise, 'opening_wdv_paise', 'the opening written-down value');
  const note = gaOptionalText(b.source_note, 'source_note', GA_TEXT_MAX);
  await gaLockBook(oc, bookId);
  const before = await oc('SELECT * FROM ga_asset_it_openings WHERE book_id = $1 AND block_key = $2 AND tax_year_start = $3 FOR UPDATE', [bookId, key, year.start]);
  const row = before
    ? await oc(`UPDATE ga_asset_it_openings SET opening_wdv = $2::numeric, source_note = $3, updated_by_id = $4, updated_by = $5, updated_at = now()
                 WHERE id = $1 RETURNING *`, [before.id, gaFromPaise(wdv), note, by.id, by.name])
    : await oc(`INSERT INTO ga_asset_it_openings (book_id, block_key, tax_year_start, opening_wdv, source_note, created_by_id, created_by, updated_by_id, updated_by)
                VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $6, $7) RETURNING *`, [bookId, key, year.start, gaFromPaise(wdv), note, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'asset_it_opening', entityId: row.id, action: before ? 'edit' : 'create', userId: by.id, userName: by.name,
    before: before ? gaOpeningOut(before) : null, after: gaOpeningOut(row),
  });
  return gaOpeningOut(row);
}

export async function gaDeleteItOpening(qc, oc, id, actor) {
  const by = gaActing(actor);
  const before = await oc('SELECT * FROM ga_asset_it_openings WHERE id = $1 FOR UPDATE', [id]);
  if (!before) throw gaMissing();
  await oc('DELETE FROM ga_asset_it_openings WHERE id = $1', [id]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'asset_it_opening', entityId: id, action: 'delete', userId: by.id, userName: by.name, before: gaOpeningOut(before) });
  return { ok: true };
}

// ── Income tax: the block schedule ─────────────────────────────────────────────────────────────────────────────────

// The block schedule for a tax year (`year`, '2026-27'; the current one when not given): a report, never a journal. Each block that
// the register, an opening or a rule names is rolled forward from its starting year — the latest opening typed for it on or before the
// year, else the year its first asset was acquired — to the year asked for, a year at a time (gaItYear), with the rules in force at
// each year's start. A year whose depreciation cannot be worked out (its rule not yet reviewed) stops the roll there, and says so.
export async function gaItSchedule(bookId, { year } = {}, run = q) {
  const ty = year == null || year === '' ? gaFyOf(plantDateStr()) : gaTaxYearOf(year);
  if (!ty) throw gaBad('A tax year is written like 2026-27.', 'year');
  const rules = await run(
    `SELECT id, rule_key, version, title, params, status, confidence, effective_from, effective_to, source_url, source_title, reviewed_by, reviewed_at
       FROM ga_tax_rules WHERE book_id = $1 AND rule_key LIKE 'IN.ITDEP.%' ORDER BY rule_key, version DESC`, [bookId]);
  const assets = (await run(
    `SELECT a.id, a.code, a.name, a.purchase_date, a.put_to_use_date, a.cost, a.it_cost, COALESCE(a.it_block_key, c.it_block_key) AS block_key
       FROM ga_assets a JOIN ga_asset_categories c ON c.id = a.category_id WHERE a.book_id = $1`, [bookId]))
    .map(a => ({ ...a, cost_paise: a.it_cost == null ? gaToPaise(a.cost) : gaToPaise(a.it_cost) }));
  const disposals = new Map((await run(
    `SELECT DISTINCT ON (d.asset_id) d.asset_id, d.disposal_date, d.proceeds, ${gaEntryStatusSql('v')} AS status
       FROM ga_asset_disposals d JOIN ga_vouchers v ON v.id = d.voucher_id WHERE d.book_id = $1 AND ${gaEntryLiveSql('v')}
      ORDER BY d.asset_id, d.id DESC`, [bookId])).map(d => [d.asset_id, { date: d.disposal_date, proceeds_paise: gaToPaise(d.proceeds), status: d.status }]));
  const openings = await gaListItOpenings(bookId, run);
  const keys = new Set([
    ...assets.map(a => a.block_key).filter(Boolean),
    ...openings.map(o => o.block_key),
  ]);
  const unassigned = assets.filter(a => !a.block_key).map(a => a.code);
  const ruleOf = (key, day) => gaActiveRule(rules.filter(r => r.status === 'active'), key, day);
  const blocks = [];
  for (const key of [...keys].sort()) {
    const mine = assets.filter(a => a.block_key === key);
    const typed = openings.filter(o => o.block_key === key && o.tax_year_start <= ty.start).sort((x, y) => (x.tax_year_start < y.tax_year_start ? 1 : -1))[0] ?? null;
    const earliest = mine.map(a => a.purchase_date).sort()[0] ?? null;
    let cursor = typed ? gaFyOf(typed.tax_year_start) : earliest ? gaFyOf(earliest) : null;
    const anyRule = rules.find(r => r.rule_key === key) ?? null;
    const title = anyRule?.title?.replace(/^Depreciation block:\s*/, '') ?? key;
    if (!cursor || cursor.start > ty.start) {
      blocks.push({ block_key: key, title, rows: [], row: null, note: cursor ? `The block starts in ${cursor.label}.` : 'No asset or opening yet.' });
      continue;
    }
    let opening = typed ? typed.opening_wdv_paise : 0;
    const startYear = cursor;
    const oldRegistered = mine.some(a => a.purchase_date < startYear.start);
    const rows = [];
    let stopped = '';
    for (let guard = 0; guard < 60 && cursor.start <= ty.start; guard += 1) {
      const y = cursor;
      const additions = mine.filter(a => a.purchase_date >= y.start && a.purchase_date <= y.end && a.purchase_date >= startYear.start)
        .map(a => ({ code: a.code, cost_paise: a.cost_paise, put_to_use_date: a.put_to_use_date }));
      const sales = mine.filter(a => { const d = disposals.get(a.id); return d && d.date >= y.start && d.date <= y.end; })
        .map(a => ({ code: a.code, proceeds_paise: disposals.get(a.id).proceeds_paise, pending: disposals.get(a.id).status !== 'posted' }));
      const held = mine.filter(a => a.purchase_date <= y.end);
      const allGone = held.length > 0 && held.every(a => { const d = disposals.get(a.id); return d && d.date <= y.end; });
      const ceased = allGone && (!typed || oldRegistered);
      const rateRule = ruleOf(key, y.start);
      const halfRule = ruleOf('IN.ITDEP.HALF_RATE', y.start);
      const rate = rateRule && Number.isFinite(Number(rateRule.params?.rate)) ? gaRateE4Of(String(rateRule.params.rate)) : null;
      const half = halfRule ? { min_days: Number(halfRule.params?.min_days ?? 180), factor_pct: Number(halfRule.params?.factor_pct ?? 50) } : null;
      const r = gaItYear({ year: y, opening_paise: opening, additions, sales, ceased, rate_e4: rate, half });
      rows.push({ ...r, rule: rateRule ? { id: rateRule.id, version: rateRule.version, status: rateRule.status } : null, half_rule: halfRule ? { id: halfRule.id, version: halfRule.version } : null });
      if (r.closing_paise == null) {
        stopped = r.missing === 'half'
          ? `IN.ITDEP.HALF_RATE is not in force for ${y.label}: review it in Compliance → Rules.`
          : `${key} has no reviewed rule in force for ${y.label}: review it in Compliance → Rules.`;
        break;
      }
      opening = r.closing_paise;
      cursor = gaFyOf(gaAddDays(y.end, 1));
    }
    const row = rows.find(r => r.year === ty.label) ?? null;
    blocks.push({ block_key: key, title, starts: { year: startYear.label, typed: Boolean(typed), opening_paise: typed ? typed.opening_wdv_paise : 0, note: typed?.source_note ?? null },
      rows, row, note: stopped });
  }
  return {
    year: ty, blocks, unassigned, rules: rules.map(r => ({ ...r, in_force: ruleOf(r.rule_key, ty.start)?.id === r.id })),
    notes: [
      'A report for the return, never a journal: income-tax depreciation is worked out on blocks, apart from the books.',
      'Sale moneys are taken from the part of the block at the full rate first, then the half-rate part (the usual computation): confirm with the CA.',
      'A block with no asset left at the year\'s end takes no depreciation, and what remains of its value is not carried on (a capital loss under the Act: confirm with the CA). The register must hold every asset of the block for this to be right.',
      'Moneys above the block\'s value are a gain outside depreciation (confirm with the CA).',
      'Additional depreciation (s.33(8)-(9)) is not worked out: confirm with the CA whether it applies.',
      'If one person owns the businesses of more than one book, that person\'s blocks combine across them: confirm with the CA.',
    ],
  };
}

// ── Exports ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_ASSET_REPORTS = Object.freeze(['register', 'additions', 'runs', 'run', 'schedule', 'movements', 'tax_schedule', 'disposals', 'categories']);

// Every export of a fixed-asset report is audited (design §8.6): the report, the format and how many rows, in the book's log.
export async function gaAuditAssetExport(qc, { bookId, report, format, rows, params }, actor) {
  const by = gaActing(actor);
  if (!GA_ASSET_REPORTS.includes(report)) throw gaBad(`report is one of ${GA_ASSET_REPORTS.join(', ')}.`, 'report');
  if (!['pdf', 'xlsx', 'print'].includes(format)) throw gaBad('format is pdf, xlsx or print.', 'format');
  await gaAudit(qc, {
    bookId, entity: 'asset_report', action: 'export', userId: by.id, userName: by.name,
    after: { report, format, rows: Number.isSafeInteger(rows) ? rows : null, params: params && typeof params === 'object' && !Array.isArray(params) ? params : {} },
  });
  return { ok: true };
}

// ── Demo (local preview only) ──────────────────────────────────────────────────────────────────────────────────────

const DEMO_LEDGERS = [
  ['Plant & Machinery', 'Fixed Assets'],
  ['Computers', 'Fixed Assets'],
  ['Accumulated Depreciation - Plant & Machinery', 'Fixed Assets'],
  ['Accumulated Depreciation - Computers', 'Fixed Assets'],
  ['Depreciation', 'Indirect Expenses'],
  ['Profit on Sale of Fixed Assets', 'Indirect Incomes'],
  ['Loss on Sale of Fixed Assets', 'Indirect Expenses'],
];

// The book's demo fixed assets, made THROUGH this module's own functions so each is a real, audited workflow: the IN.ITDEP rules
// proposed (by the maker) and the verified ones reviewed (by the reviewer: a recorded demo review), the ledgers the categories need
// (if the book lacks them), two categories (Plant & machinery: SLM over 15 years, salvage 5%; Computers: WDV 40%), three invented
// assets bought in the first half of FY 2026-27 (an offset printing machine, an automatic die-cutting machine, a design-studio
// computer), the computer moved between departments when the book has a department dimension, income-tax openings for the two blocks
// as at 1 April 2026, and the book depreciation run for H1 FY 2026-27 (1 Apr to 30 Sep 2026) as a DRAFT journal.
//   actors  { maker, reviewer } or the demo logins { acct, md }: each { id, name, roles }
// Run again, it finds what it made (by code and by period) and makes nothing twice. Answers what it made and found.
export async function gaSeedAssetsDemo(qc, oc, { bookId, actors = {}, post = false } = {}) {
  const maker = actors.maker ?? actors.acct ?? Object.values(actors)[0];
  const reviewer = actors.reviewer ?? actors.md ?? maker;
  gaActing(maker);
  const out = { ledgers: [], categories: [], assets: [], rules: null, run: null, transfer: null };
  // The rules, proposed and (the verified ones) reviewed: a recorded demo review, by someone other than the proposer.
  out.rules = await gaProposeItDepRules(qc, oc, bookId, maker);
  if (reviewer && reviewer.id !== maker.id) {
    const waiting = await qc(`SELECT id, last_verified_on FROM ga_tax_rules WHERE book_id = $1 AND rule_key LIKE 'IN.ITDEP.%' AND status = 'proposed' AND confidence = 'verified' ORDER BY id`, [bookId]);
    for (const r of waiting) {
      await gaReviewTaxRule(qc, oc, r.id, { decision: 'approve', note: `Demo review (local preview): checked against the Income Tax Department's pages on ${r.last_verified_on ?? GA_CHECKED_ON}.` }, reviewer);
    }
  }
  // The ledgers.
  const groups = new Map((await qc('SELECT id, lower(name) AS name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.name, g.id]));
  const ledgerId = {};
  for (const [name, group] of DEMO_LEDGERS) {
    const have = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
    if (have) { ledgerId[name] = have.id; continue; }
    const made = await gaCreateLedger(qc, oc, { book_id: bookId, group_id: groups.get(group.toLowerCase()), name, notes: 'Fixed assets demo (local preview).' }, maker);
    ledgerId[name] = made.id;
    out.ledgers.push(name);
  }
  // The categories.
  const categoryId = {};
  const categories = [
    { code: 'PM', name: 'Plant & machinery', method: 'slm', life_months: 180, salvage_pct: '5', asset_ledger_id: ledgerId['Plant & Machinery'],
      accum_ledger_id: ledgerId['Accumulated Depreciation - Plant & Machinery'], it_block_key: 'IN.ITDEP.BLOCK.PLANT' },
    { code: 'COMP', name: 'Computers', method: 'wdv', rate: '40', salvage_pct: '0', asset_ledger_id: ledgerId.Computers,
      accum_ledger_id: ledgerId['Accumulated Depreciation - Computers'], it_block_key: 'IN.ITDEP.BLOCK.COMPUTERS' },
  ];
  for (const c of categories) {
    const have = await oc('SELECT id FROM ga_asset_categories WHERE book_id = $1 AND code = $2', [bookId, c.code]);
    if (have) { categoryId[c.code] = have.id; continue; }
    const made = await gaCreateAssetCategory(qc, oc, bookId, {
      ...c, expense_ledger_id: ledgerId.Depreciation, gain_ledger_id: ledgerId['Profit on Sale of Fixed Assets'],
      loss_ledger_id: ledgerId['Loss on Sale of Fixed Assets'], notes: 'Demo policy (local preview). Policy: confirm with CA.',
    }, maker);
    categoryId[c.code] = made.id;
    out.categories.push(c.code);
  }
  // Departments, when Planning has made them.
  const dept = (await qc(`SELECT id FROM ga_dimensions WHERE book_id = $1 AND kind = 'department' AND active ORDER BY sort, id LIMIT 1`, [bookId]))[0] ?? null;
  const valueOf = async name => (dept ? (await qc('SELECT id FROM ga_dimension_values WHERE dimension_id = $1 AND lower(name) = lower($2) AND active', [dept.id, name]))[0]?.id ?? null : null);
  const dimsOf = async name => { const v = await valueOf(name); return v ? { [String(dept.id)]: v } : {}; };
  const assets = [
    { code: 'PM-001', name: 'Offset printing machine, 4-colour (Demo)', category: 'PM', location: 'Press hall', dims: await dimsOf('Printing'),
      vendor_name: 'Kestrel Print Machinery (Demo)', serial_no: 'KPM-4C-0001 (Demo)', purchase_date: '2026-04-10', put_to_use_date: '2026-04-20', cost_paise: 3200000_00 },
    { code: 'DC-001', name: 'Automatic die-cutting machine (Demo)', category: 'PM', location: 'Die-cutting bay', dims: await dimsOf('Die Cutting'),
      vendor_name: 'Kestrel Print Machinery (Demo)', serial_no: 'KPM-DC-0002 (Demo)', purchase_date: '2026-06-05', put_to_use_date: '2026-06-15', cost_paise: 1450000_00 },
    { code: 'IT-001', name: 'Desktop computer, design studio (Demo)', category: 'COMP', location: 'Design studio', dims: await dimsOf('Admin'),
      vendor_name: 'Bytewise Systems (Demo)', serial_no: 'BWS-PC-0003 (Demo)', purchase_date: '2026-08-01', put_to_use_date: '2026-08-01', cost_paise: 85000_00 },
  ];
  // With `post` (the local preview, whose books begin on 1 April 2026) each asset comes the way a real one does: its purchase is
  // posted first, a journal debiting the category's asset ledger and crediting a demo term loan (made by the maker, approved by the
  // reviewer), and the asset is registered from that debit line, so the register and the ledgers agree and the Balance Sheet carries
  // the cost, not only the depreciation. Under a savepoint: a book whose months refuse the entry (books that begin later) registers
  // the asset typed in, as without `post`, and keeps nothing half made. { source_voucher_id, source_line_no } or null.
  const LOAN = 'Term Loan — Demo Bank (Demo)';
  const bought = async a => {
    if (!post || !reviewer || reviewer.id === maker.id || !groups.get('secured loans')) return null;
    await qc('SAVEPOINT ga_assets_demo_buy');
    try {
      const loan = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, LOAN])
        ?? await gaCreateLedger(qc, oc, { book_id: bookId, group_id: groups.get('secured loans'), name: LOAN,
          notes: 'Fixed assets demo (local preview): the loan the demo machines were bought with.' }, maker);
      const draft = await gaCreateDraft(qc, oc, {
        book_id: bookId, voucher_type: 'journal', voucher_date: a.purchase_date,
        narration: `${a.name} bought from ${a.vendor_name}, paid by Demo Bank out of the term loan`,
        lines: [
          { ledger_id: a.category === 'PM' ? ledgerId['Plant & Machinery'] : ledgerId.Computers, debit_paise: a.cost_paise, credit_paise: 0, narration: a.name, dims: a.dims },
          { ledger_id: loan.id, debit_paise: 0, credit_paise: a.cost_paise, narration: 'Disbursed to the vendor (Demo)' },
        ],
      }, maker);
      let now = await gaSubmitVoucher(qc, oc, draft.id, maker);
      if (now.status === 'submitted') now = await gaApproveVoucher(qc, oc, draft.id, reviewer);
      if (now.status !== 'posted') throw new Error(`the purchase of ${a.code} did not post (${now.status})`);
      await qc('RELEASE SAVEPOINT ga_assets_demo_buy');
      return { source_voucher_id: draft.id, source_line_no: 1 };
    } catch (e) {
      await qc('ROLLBACK TO SAVEPOINT ga_assets_demo_buy');
      out.buy_note = e?.message ?? String(e);
      return null;
    }
  };
  const assetId = {};
  for (const a of assets) {
    const have = await oc('SELECT id FROM ga_assets WHERE book_id = $1 AND code = $2', [bookId, a.code]);
    if (have) { assetId[a.code] = have.id; continue; }
    const source = await bought(a);
    const made = await gaCreateAsset(qc, oc, { ...a, ...(source ?? {}), book_id: bookId, category_id: categoryId[a.category], notes: 'Fictional demo asset (local preview).' }, maker);
    assetId[a.code] = made.id;
    out.assets.push(a.code);
  }
  // The computer moves from Admin to Sales on 1 Sep 2026, when the book has both departments: the run then splits its depreciation.
  const sales = await dimsOf('Sales');
  if (Object.keys(sales).length && !(await oc('SELECT id FROM ga_asset_transfers WHERE asset_id = $1', [assetId['IT-001']]))) {
    out.transfer = (await gaTransferAsset(qc, oc, assetId['IT-001'], {
      transfer_date: '2026-09-01', to_location: 'Sales office', to_dims: sales, reason: 'Moved to the sales team (Demo).',
    }, maker)).transfer;
  }
  // Income-tax openings as at 1 April 2026 (invented figures, for the demo).
  for (const [key, paise] of [['IN.ITDEP.BLOCK.PLANT', 1840000_00], ['IN.ITDEP.BLOCK.COMPUTERS', 62500_00]]) {
    if (!(await oc('SELECT id FROM ga_asset_it_openings WHERE book_id = $1 AND block_key = $2 AND tax_year_start = $3', [bookId, key, '2026-04-01']))) {
      await gaSaveItOpening(qc, oc, { book_id: bookId, block_key: key, tax_year: '2026-27', opening_wdv_paise: paise, source_note: 'Invented opening WDV (Demo).' }, maker);
    }
  }
  // The run for H1 FY 2026-27, as a draft journal.
  out.run = await gaCreateRun(qc, oc, { book_id: bookId, from: '2026-04-01', to: '2026-09-30' }, maker);
  // With `post` (the local preview, whose books begin on 1 April 2026), the journal goes the normal way: its maker submits it and an
  // approver other than the maker approves it. Under a savepoint, so a book whose months refuse it (books that begin later, a locked
  // month) keeps the draft and says why, and nothing else the seed made is lost. Run again, a posted journal is left as it is.
  out.posted = false;
  const id = out.run?.run?.voucher_id ?? null;
  const v = post && id != null ? await oc('SELECT status FROM ga_vouchers WHERE id = $1', [id]) : null;
  if (v?.status === 'posted') out.posted = true;
  else if (v && reviewer && reviewer.id !== maker.id && (v.status === 'draft' || v.status === 'submitted')) {
    await qc('SAVEPOINT ga_assets_demo_post');
    try {
      let now = v.status === 'draft' ? await gaSubmitVoucher(qc, oc, id, maker) : v;
      if (now.status === 'submitted') now = await gaApproveVoucher(qc, oc, id, reviewer);
      await qc('RELEASE SAVEPOINT ga_assets_demo_post');
      out.posted = now.status === 'posted';
    } catch (e) {
      await qc('ROLLBACK TO SAVEPOINT ga_assets_demo_post');
      out.post_note = e?.message ?? String(e);
    }
  }
  return out;
}
