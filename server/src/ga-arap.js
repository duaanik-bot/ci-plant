// General Accounting — Receivables and payables (S2, design 2026-11-20 §8.2; master design rows A·AP, A·AR, B5–B10, B29, B30, B45,
// B46, B61, B62, C2, C6). The work behind routes/ga-arap.js:
//
//   entries     the sales invoice, credit and debit notes, purchase bill, debit note to a vendor, receipt and payment forms: the
//               facts they are built from (gaArapContext), the build without saving (gaArapPreview), the draft saved through
//               gaCreateTaxedDraft (gaArapCreateEntry) or edited (gaArapUpdateEntry), and one entry read back with its form, its
//               bills and its allocations (gaArapEntryView). They post by the normal submit/approve path, where the post hooks
//               (ga-post-hooks.js) raise the bills and apply the settlement.
//   reports     open items by party and by bill, aging with buckets a person sets, the overdue list, a party's statement of
//               account, the documents lists, MSME payables, interest on overdue bills (and a draft that charges it), payment
//               performance, the sub-ledger check (open bills − money on account = the ledger's balance), the letter data and the
//               letterhead.
//   masters     the book's receivables/payables settings, a party's terms, lower-deduction certificates.
//   demo        gaSeedArapDemo, the invented parties and entries of design §12, made through these same functions.
//
// Reads that answer a GET take the pool's `q` (rd) and write nothing; the writes take the `qc` / `oc` of their route's transaction and
// nothing else (the pool is one client on Vercel), and every write appends its audit row in the same transaction. The route asked
// gaRequire first. "As on" a day: a voucher counts while it is posted, dated on or before the day, not a reversal, and not reversed
// by a reversal dated on or before it — so an aging as on a day before a reversal shows the entry as it then stood.
//
// The forms' arithmetic is ga-arap-build.js (pure); the bill-wise sub-ledger is ga-post-hooks.js.

import { createHash } from 'node:crypto';
import { q } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaCreateLedger, gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaActiveRules } from './ga-tax-rules.js';
import { gaRateE4, gaRateText } from './ga-tax.js';
import { GA_IN_STATES, gaGstinCheckChar, gaIsGstin, gaIsInStateCode, gaInStateName, gaIsPan, gaPanFromGstin, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import {
  gaApproveVoucher, gaCleanTaxes, gaCreateTaxedDraft, gaGroupKinds, gaReverseReplace, gaSubmitVoucher, gaUpdateDraft,
} from './ga-vouchers.js';
import { gaEinvoiceOut, gaEwaybillOut } from './ga-gst-docs.js';
import {
  GA_ARAP_PARTY_GROUP_NAMES, gaArapCreditsOf, gaArapPartyCte, gaArapPartySides,
} from './ga-post-hooks.js';
import { gaArapBuild, gaArapCleanForm, gaArapGstRuleFor, gaArapShownBuild, gaArapSpecOf, gaArapStampItems, GA_ARAP_ITEM_KINDS, GA_DETAIL_KEYS } from './ga-arap-build.js';
import { GA_OWN_KIND_WORDS, gaArapRowsOf, gaArapWriteRows, gaOwnEntryCount, gaSourcesOfKind, gaTradeFacts } from './ga-trade-rows.js';
import { gaCan } from './ga-rules.js';
import { GA_PARTY_GROUPS } from './ga-groups.js';
import { plantDateStr } from './plant-calendar.js';
import {
  GA_ARAP_DEFAULT_BUCKETS, gaArapAddDays, gaArapBucketIndex, gaArapBucketLabels, gaArapBucketsOf, gaArapDaysBetween, gaArapFyEnd,
  gaArapFyStart, gaArapInterest, gaArapIsDay, gaArapKindOf,
} from '../../client/src/lib/general-accounting/arap.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { gaDocNoOf } from '../../client/src/lib/general-accounting/compliance.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const GA_DOCS_MAX = 2000;
const GA_TAX_ROLES = Object.freeze(['output_cgst', 'output_sgst', 'output_igst', 'output_cess', 'input_cgst', 'input_sgst', 'input_igst',
  'input_cess', 'rcm_payable', 'tds_payable', 'tds_receivable', 'tcs_payable', 'tcs_receivable']);
const inr = p => gaFormatINR(p);
const first = rows => rows[0] ?? null;

// Who acts: { id, name, roles }.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A receivables/payables write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}

// A report's day: absent or empty is `otherwise`, anything else a real date written YYYY-MM-DD.
export function gaArapDay(value, field, otherwise = null) {
  if (value === undefined || value === null || value === '') return otherwise;
  if (typeof value !== 'string' || !gaArapIsDay(value)) throw gaError(400, 'GA_BAD_DATE', `${field} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  return value;
}
const gaArapSide = (value, field = 'side') => {
  if (value === 'receivable' || value === 'payable') return value;
  throw gaBad('side is receivable or payable.', field);
};

// ── MSME on a vendor's ledger ────────────────────────────────────────────────────────────────

// Whether a ledger is an MSME's, read from what the ledger master holds: a tag ('msme', 'msme:micro'), or any of the Planning
// slice's MSME/Udyam fields (a column whose name starts msme or holds udyam: a category micro/small/medium, a Udyam number, or
// true). `raw` is to_jsonb(the ledger row). PURE. { is_msme, category, udyam }.
export function gaArapMsmeOf(raw) {
  const tags = Array.isArray(raw?.tags) ? raw.tags.map(t => String(t).trim().toLowerCase()) : [];
  let flagged = tags.some(t => t === 'msme' || t === 'udyam' || t.startsWith('msme'));
  let category = null;
  let udyam = null;
  for (const t of tags) { const m = /^msme[\s:_-]*(micro|small|medium)$/.exec(t); if (m) category = m[1]; }
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!/^msme|udyam/i.test(key)) continue;
    if (typeof value === 'string' && /^(micro|small|medium)$/i.test(value.trim())) { category = value.trim().toLowerCase(); flagged = true; }
    else if (typeof value === 'string' && /^UDYAM-/i.test(value.trim())) { udyam = value.trim().toUpperCase(); flagged = true; }
    else if (value === true) flagged = true;
  }
  return { is_msme: flagged, category, udyam };
}

// ── The facts a form is built from ───────────────────────────────────────────────────────────

// The book: its code and name, its state (the tax profile's, else its billing entity's, else from either GSTIN) and where it came from.
async function gaArapBookOf(rd, bookId) {
  const book = first(await rd(
    `SELECT b.id, b.code, b.name, b.books_begin, b.billing_entity_id,
            p.state_code AS profile_state, p.gstin AS profile_gstin, p.pan AS profile_pan, p.legal_name,
            e.name AS entity_name, e.address, e.city, e.state AS entity_state_name, e.state_code AS entity_state, e.gstin AS entity_gstin
       FROM ga_books b
       LEFT JOIN ga_tax_profiles p ON p.book_id = b.id
       LEFT JOIN billing_entities e ON e.id = b.billing_entity_id
      WHERE b.id = $1`, [bookId]));
  if (!book) throw gaError(404, 'GA_NOT_FOUND');
  const valid = code => (typeof code === 'string' && gaIsInStateCode(code) ? code : null);
  const state = valid(book.profile_state) ?? valid(book.entity_state) ?? gaStateOfGstin(book.profile_gstin) ?? gaStateOfGstin(book.entity_gstin);
  const source = valid(book.profile_state) ? 'tax_profile' : valid(book.entity_state) ? 'billing_entity' : state ? 'gstin' : null;
  return {
    id: book.id, code: book.code, name: book.name, books_begin: book.books_begin,
    state_code: state, state_name: state ? gaInStateName(state) : null, state_source: source,
    gstin: gaIsGstin(book.profile_gstin) ? gaTaxId(book.profile_gstin) : gaIsGstin(book.entity_gstin) ? gaTaxId(book.entity_gstin) : null,
    pan: gaIsPan(book.profile_pan) ? gaTaxId(book.profile_pan) : null,
    legal_name: book.legal_name ?? book.entity_name ?? book.name,
    address: book.address ?? null, city: book.city ?? null, state_label: book.entity_state_name ?? (state ? gaInStateName(state) : null),
  };
}

// Every ledger of the book with what a form needs of it: Map id -> { id, name, group_name, nature, active, manual_entry, party_type,
// tax_role, gstin, pan, state_code, credit_days, credit_limit_paise, tds_rule_key, tags, default_dims, side (null: no party),
// is_bank_cash, msme }.
async function gaArapLedgersOf(rd, bookId) {
  const rows = await rd(
    `SELECT l.id, l.name, l.code, l.group_id, g.name AS group_name, g.nature, l.active, l.manual_entry, l.party_type, l.party_id, l.tax_role,
            l.gstin, l.pan, l.state_code, l.credit_days, l.credit_limit, l.tds_rule_key, l.tags, l.default_dims, l.gst_follows_goods, to_jsonb(l) AS raw
       FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
      WHERE l.book_id = $1 ORDER BY lower(l.name), l.id`, [bookId]);
  const sides = await gaArapPartySides(rd, bookId);
  const kinds = await gaGroupKinds(rd, bookId);
  return new Map(rows.map(r => [r.id, {
    id: r.id, name: r.name, code: r.code, group_id: r.group_id, group_name: r.group_name, nature: r.nature, active: r.active,
    manual_entry: r.manual_entry, party_type: r.party_type, party_id: r.party_id, tax_role: r.tax_role,
    gstin: r.gstin, pan: r.pan, state_code: r.state_code, credit_days: r.credit_days,
    credit_limit_paise: r.credit_limit == null ? null : gaToPaise(r.credit_limit), tds_rule_key: r.tds_rule_key,
    tags: r.tags ?? [], default_dims: r.default_dims ?? {}, side: sides.get(r.id) ?? null,
    is_bank_cash: kinds.get(r.group_id)?.is_bank_cash === true, msme: gaArapMsmeOf(r.raw), gst_follows_goods: r.gst_follows_goods === true,
  }]));
}

// The ledger of each tax role (the lowest id of the active ones that hold it), and the round-off ledger (named like "Round Off").
function gaArapRolesOf(ledgers) {
  const taxLedgers = {};
  let roundOff = null;
  for (const l of [...ledgers.values()].sort((a, b) => a.id - b.id)) {
    if (!l.active) continue;
    if (l.tax_role && GA_TAX_ROLES.includes(l.tax_role) && taxLedgers[l.tax_role] == null) taxLedgers[l.tax_role] = l.id;
    if (roundOff == null && !l.side && /round(ing)?[\s-]*off/i.test(l.name)) roundOff = l.id;
  }
  return { taxLedgers, roundOffLedgerId: roundOff };
}

// The certificates of the book, in force or not, with money in paise and the rate in ten-thousandths.
async function gaArapCertificatesOf(rd, bookId) {
  const rows = await rd(
    `SELECT c.id, c.ledger_id, l.name AS ledger_name, c.rule_key, c.certificate_no, c.rate, c.valid_from, c.valid_to, c.amount_limit, c.consumed,
            c.active, c.notes, c.created_by, c.created_at, c.updated_by, c.updated_at
       FROM ga_tds_certificates c JOIN ga_ledgers l ON l.id = c.ledger_id
      WHERE c.book_id = $1 ORDER BY c.valid_from DESC, c.id DESC`, [bookId]);
  return rows.map(r => ({
    id: r.id, ledger_id: r.ledger_id, ledger_name: r.ledger_name, rule_key: r.rule_key, certificate_no: r.certificate_no,
    rate: Number(r.rate), rate_e4: Math.round(Number(r.rate) * 10000), valid_from: r.valid_from, valid_to: r.valid_to,
    amount_limit_paise: gaToPaise(r.amount_limit), consumed_paise: gaToPaise(r.consumed), active: r.active, notes: r.notes,
    created_by: r.created_by, created_at: r.created_at, updated_by: r.updated_by, updated_at: r.updated_at,
  }));
}

// A customer's money on account, each credit with the GST its advance carried (`gst`, or null): a receipt kept as an advance for
// services booked its GST on a tax row (ga-arap-build.js, GSTR-1 Table 11A) and its GST-on-advances ledger on the form it was entered
// on (a re-entry reads the form of the receipt it replaces). An invoice that takes the money moves that GST back (gaArapBuild).
async function gaArapAdvanceGstOf(rd, party, credits) {
  if (party.side !== 'receivable' || !credits.length) return credits.map(c => ({ ...c, gst: null }));
  const rows = await rd(
    `SELECT v.id AS voucher_id,
            SUM(t.cgst) AS cgst, SUM(t.sgst) AS sgst, SUM(t.igst) AS igst,
            MIN(t.rate::text) AS rate, MIN(t.hsn_sac) AS hsn_sac, MIN(t.rule_id) AS rule_id, MIN(t.rule_key) AS rule_key,
            MIN(t.place_of_supply) AS place_of_supply, MIN(t.supply_type) AS supply_type, MIN(t.party_gstin) AS party_gstin,
            (SELECT COALESCE(SUM(ln.credit), 0) FROM ga_voucher_lines ln WHERE ln.voucher_id = v.id AND ln.ledger_id = $2) AS advance,
            (SELECT f.form->'advance_gst'->>'adjust_ledger_id' FROM ga_arap_forms f
              WHERE f.voucher_id IN (v.id, v.replaces_voucher_id) ORDER BY (f.voucher_id = v.id) DESC LIMIT 1) AS adjust_ledger_id
       FROM ga_vouchers v JOIN ga_voucher_taxes t ON t.voucher_id = v.id
      WHERE v.id = ANY($1::int[]) AND v.voucher_type = 'receipt' AND t.tax_kind = 'gst' AND t.direction = 'outward'
        AND COALESCE(t.section_code, 'advance') IN ('advance', '11A')
      GROUP BY v.id`, [credits.map(c => c.voucher_id), party.id]);
  const gstOf = new Map(rows.map(r => {
    const cgst = gaToPaise(r.cgst); const sgst = gaToPaise(r.sgst); const igst = gaToPaise(r.igst);
    const adjust = /^[0-9]{1,10}$/.test(r.adjust_ledger_id ?? '') ? Number(r.adjust_ledger_id) : null;
    return [r.voucher_id, {
      tax_paise: cgst + sgst + igst, cgst_paise: cgst, sgst_paise: sgst, igst_paise: igst, rate: r.rate, hsn_sac: r.hsn_sac, rule_id: r.rule_id,
      rule_key: r.rule_key, place_of_supply: r.place_of_supply, supply_type: r.supply_type, party_gstin: r.party_gstin,
      advance_paise: gaToPaise(r.advance), adjust_ledger_id: adjust,
    }];
  }));
  return credits.map(c => ({ ...c, gst: gstOf.get(c.voucher_id) ?? null }));
}

// A party's position today, for a form: its balance (signed for its side), its open bills with what each still owes, its money on
// account (each credit with the GST its advance carried, gaArapAdvanceGstOf), its live bill refs, its TDS bases so far this financial
// year, by rule.
async function gaArapPartyNow(rd, bookId, party, day) {
  if (!party?.side) return null;
  const bal = first(await rd(
    `SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS balance FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE ln.ledger_id = $1 AND v.status = 'posted'`, [party.id]));
  const signed = gaToPaise(bal.balance) * (party.side === 'receivable' ? 1 : -1);
  const bills = await rd(
    `SELECT b.id, b.bill_ref, b.bill_date, b.due_date, b.amount, b.kind, b.voucher_id, b.status, v.number AS voucher_number,
            b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
       FROM ga_bills b LEFT JOIN ga_vouchers v ON v.id = b.voucher_id
      WHERE b.ledger_id = $1 AND b.side = $2 AND b.status <> 'cancelled'
      ORDER BY b.due_date NULLS LAST, b.bill_date NULLS LAST, b.id`, [party.id, party.side]);
  const credits = await gaArapAdvanceGstOf(rd, party, await gaArapCreditsOf(rd, bookId, party.id, party.side, null));
  const fyStart = gaArapFyStart(day);
  const tds = await rd(
    `SELECT t.rule_key, SUM(t.taxable_value) AS base FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id
      WHERE v.book_id = $1 AND v.party_ledger_id = $2 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND t.tax_kind = 'tds' AND t.direction = 'payable' AND v.voucher_date >= $3 AND v.voucher_date <= $4 AND t.rule_key IS NOT NULL
      GROUP BY t.rule_key`, [bookId, party.id, fyStart, day]);
  const bought = first(await rd(
    `SELECT COALESCE(SUM(t.taxable_value), 0) AS base FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id
      WHERE v.book_id = $1 AND v.party_ledger_id = $2 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND v.voucher_type = 'purchase' AND t.tax_kind = 'gst' AND v.voucher_date >= $3 AND v.voucher_date <= $4`, [bookId, party.id, fyStart, day]));
  // TDS "so far this year" is what was credited to the vendor this year: the purchase bills' taxable values, or the TDS bases where
  // larger (a payment's).
  const tdsYtd = {};
  for (const r of tds) tdsYtd[r.rule_key] = Math.max(gaToPaise(r.base), gaToPaise(bought.base));
  if (party.tds_rule_key && tdsYtd[party.tds_rule_key] == null) tdsYtd[party.tds_rule_key] = gaToPaise(bought.base);
  // The party's last posted invoices or bills, for a note to be against (settled ones too).
  const raised = await rd(
    `SELECT v.id, v.number, v.voucher_date, v.total FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.party_ledger_id = $2 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND v.voucher_type = $3 ORDER BY v.voucher_date DESC, v.id DESC LIMIT 30`, [bookId, party.id, party.side === 'receivable' ? 'sales' : 'purchase']);
  const open = bills.filter(b => b.status === 'open').map(b => ({
    id: b.id, bill_ref: b.bill_ref, bill_date: b.bill_date, due_date: b.due_date, amount_paise: gaToPaise(b.amount), kind: b.kind,
    voucher_id: b.voucher_id, voucher_number: b.voucher_number, outstanding_paise: gaToPaise(b.owed),
  })).filter(b => b.outstanding_paise > 0);
  return {
    ledger_id: party.id, side: party.side, balance_paise: signed, credit_days: party.credit_days, credit_limit_paise: party.credit_limit_paise,
    open_bills: open, open_paise: open.reduce((s, b) => s + b.outstanding_paise, 0),
    credits, on_account_paise: credits.reduce((s, c) => s + c.left_paise, 0),
    bill_refs: new Set(bills.map(b => b.bill_ref.toLowerCase())), tds_ytd: tdsYtd, msme: party.msme,
    raised: raised.map(v => ({ id: v.id, number: v.number, voucher_date: v.voucher_date, total_paise: gaToPaise(v.total) })),
  };
}

// The entry a note is against: its state, party, place of supply, its bills with what each owes, its TDS, and its form's lines.
async function gaArapAgainstOf(rd, bookId, againstId) {
  if (againstId == null) return null;
  const v = first(await rd(
    `SELECT id, book_id, number, voucher_type, voucher_date, status, party_ledger_id, reversed_by_id, reversal_of_id, total
       FROM ga_vouchers WHERE id = $1`, [againstId]));
  if (!v || v.book_id !== bookId) return null;
  const bills = await rd(
    `SELECT b.id, b.bill_ref, b.status, b.amount, b.due_date,
            b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
       FROM ga_bills b WHERE b.voucher_id = $1 AND b.status <> 'cancelled' ORDER BY b.id`, [againstId]);
  const taxes = await rd(
    `SELECT tax_kind, place_of_supply, party_gstin, withheld FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [againstId]);
  const form = first(await rd('SELECT form FROM ga_arap_forms WHERE voucher_id = $1', [againstId]));
  // its line rows, for a note to be against (design 2026-11-21 own invoicing §8.9): none for an entry made before them, or imported
  const own = await gaArapRowsOf(rd, againstId);
  const rows = own.lines;
  // what a note follows (final review C1): the GSTIN its tax rows carried, a bill's supplier state (that GSTIN's, else the bill's own), and
  // the invoice's bill-to as it stands, for the note's form to copy
  const partyGstin = taxes.find(t => t.tax_kind === 'gst' && t.party_gstin)?.party_gstin ?? null;
  const supplierState = v.voucher_type === 'purchase'
    ? (gaStateOfGstin(partyGstin) ?? form?.form?.supplier_state ?? own.effective?.supplier_address?.state_code ?? null) : null;
  return {
    id: v.id, number: v.number, voucher_type: v.voucher_type, voucher_date: v.voucher_date, status: v.status, party_ledger_id: v.party_ledger_id,
    reversed: v.reversed_by_id != null || v.reversal_of_id != null, total_paise: gaToPaise(v.total),
    bills: bills.map(b => ({ id: b.id, bill_ref: b.bill_ref, status: b.status, due_date: b.due_date, amount_paise: gaToPaise(b.amount), outstanding_paise: gaToPaise(b.owed) })),
    bill_ref: bills[0]?.bill_ref ?? null,
    place_of_supply: taxes.find(t => t.tax_kind === 'gst' && t.place_of_supply)?.place_of_supply ?? null,
    party_gstin: partyGstin, supplier_state: supplierState, bill_to: own.effective?.bill_to ?? null, supplier_address: own.effective?.supplier_address ?? null,
    tds_paise: taxes.filter(t => t.tax_kind === 'tds').reduce((s, t) => s + gaToPaise(t.withheld), 0),
    form: form?.form ?? null,
    rows,
  };
}

// Everything gaArapBuild needs, read through `rd` (the transaction's qc for a save, the pool's q for a read). With the `form` being built,
// also its trade facts (ga-trade-rows.js gaTradeFacts: the ERP items it names, the book's item settings and posting rules, the switch).
export async function gaArapContext(rd, bookId, { date = null, partyId = null, againstId = null, form = null, voucherId = null } = {}) {
  const day = date ?? plantDateStr();
  const book = await gaArapBookOf(rd, bookId);
  const ledgers = await gaArapLedgersOf(rd, bookId);
  const { taxLedgers, roundOffLedgerId } = gaArapRolesOf(ledgers);
  const active = await gaActiveRules(rd, bookId, { date: day });
  const rules = {
    gst: active.filter(r => r.area === 'gst_rate'),
    tds: active.filter(r => r.area === 'tds_rate'),
    tcs: active.filter(r => r.area === 'tcs_rate'),
  };
  const certificates = await gaArapCertificatesOf(rd, bookId);
  const party = partyId == null ? null : ledgers.get(partyId) ?? null;
  return {
    date: day, book, ledgers, taxLedgers, roundOffLedgerId, rules, certificates,
    party: party ? await gaArapPartyNow(rd, bookId, party, day) : null,
    against: await gaArapAgainstOf(rd, bookId, againstId),
    ...(form ? await gaTradeFacts(rd, bookId, form, { voucherId }) : {}),
  };
}
// The facts of a form, and the form stamped from the ERP as it is now (gaArapStampItems): what the build reads and the save stores.
async function gaArapFormAndContext(rd, bookId, kind, raw, voucherId = null) {
  const clean = gaArapCleanForm(kind, raw);
  const ctx = await gaArapContext(rd, bookId, { date: clean.date, partyId: clean.party_ledger_id, againstId: clean.against_voucher_id, form: clean, voucherId });
  return { form: gaArapStampItems(clean, ctx), ctx };
}

// What the forms are told of the book (GET /general-accounting/arap/context): its state, the tax ledgers found, the round-off
// ledger, the rules in force on the day, the parties with their tax details and balances, the bank and cash ledgers, the
// certificates, the settings. A party's own position comes with ?party.
export async function gaArapFormContext(bookId, { date = null, partyId = null, againstId = null } = {}) {
  const ctx = await gaArapContext(q, bookId, { date: gaArapDay(date, 'date', plantDateStr()), partyId, againstId });
  const parties = [...ctx.ledgers.values()].filter(l => l.side);
  // Every ledger's balance today (posted entries, Dr positive): the form shows a ledger's as it is picked, as Tally does.
  const balances = new Map((await q(
    `SELECT ln.ledger_id, SUM(ln.debit - ln.credit) AS balance FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE v.book_id = $1 AND v.status = 'posted' GROUP BY ln.ledger_id`, [bookId])).map(r => [r.ledger_id, gaToPaise(r.balance)]));
  const terms = new Map((await q('SELECT ledger_id, contact_phone, contact_email FROM ga_arap_party_terms WHERE book_id = $1', [bookId])).map(t => [t.ledger_id, t]));
  const rule = r => ({ id: r.id, area: r.area, rule_key: r.rule_key, version: r.version, title: r.title, params: r.params,
    effective_from: r.effective_from, effective_to: r.effective_to, confidence: r.confidence, source_url: r.source_url });
  const name = id => (id == null ? null : { id, name: ctx.ledgers.get(id)?.name ?? null });
  return {
    date: ctx.date,
    book: ctx.book,
    tax_ledgers: Object.fromEntries(GA_TAX_ROLES.map(role => [role, name(ctx.taxLedgers[role] ?? null)])),
    round_off_ledger: name(ctx.roundOffLedgerId),
    rules: { gst: ctx.rules.gst.map(rule), tds: ctx.rules.tds.map(rule), tcs: ctx.rules.tcs.map(rule) },
    parties: parties.map(p => ({
      id: p.id, name: p.name, side: p.side, active: p.active, party_type: p.party_type, gstin: p.gstin, pan: p.pan,
      state_code: p.state_code || gaStateOfGstin(p.gstin), credit_days: p.credit_days, credit_limit_paise: p.credit_limit_paise,
      tds_rule_key: p.tds_rule_key, tags: p.tags, msme: p.msme, group_name: p.group_name,
      balance_paise: (balances.get(p.id) ?? 0) * (p.side === 'receivable' ? 1 : -1),
      contact_phone: terms.get(p.id)?.contact_phone ?? null, contact_email: terms.get(p.id)?.contact_email ?? null,
    })),
    bank_ledgers: [...ctx.ledgers.values()].filter(l => l.is_bank_cash && l.active).map(l => ({ id: l.id, name: l.name })),
    balances: Object.fromEntries([...balances].map(([id, paise]) => [id, paise])),
    certificates: ctx.certificates,
    settings: await gaArapSettings(q, bookId),
    states: GA_IN_STATES,
    party: ctx.party ? { ...ctx.party, bill_refs: undefined, ...(await gaArapPartyTrade(bookId, ctx.party.ledger_id)) } : null,
    against: ctx.against,
    switch_from: (await q('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1', [bookId]))[0]?.own_invoicing_from ?? null,
  };
}

// What an invoice form fills from a party (design 2026-11-21 own invoicing §8.5, §8.8): its active addresses, and the transport of its last
// posted sales invoice that carries details (the transporter, its ID, the mode and the destination), with that invoice's dispatch updates on
// top. A pool read.
async function gaArapPartyTrade(bookId, ledgerId) {
  const addresses = await q(
    `SELECT id, label, print_name, line1, line2, place, pin, state_code, gstin, phone, email, default_billing, default_shipping
       FROM ga_party_addresses WHERE ledger_id = $1 AND book_id = $2 AND active ORDER BY default_billing DESC, lower(label), id`, [ledgerId, bookId]);
  const last = (await q(
    `SELECT d.voucher_id FROM ga_arap_details d JOIN ga_vouchers v ON v.id = d.voucher_id
      WHERE v.book_id = $1 AND v.party_ledger_id = $2 AND v.voucher_type = 'sales' AND v.status = 'posted'
        AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND (d.dispatched_through IS NOT NULL OR d.transporter_id IS NOT NULL OR d.destination IS NOT NULL)
      ORDER BY v.voucher_date DESC, v.id DESC LIMIT 1`, [bookId, ledgerId]))[0];
  let lastDispatch = null;
  if (last) {
    const d = (await gaArapRowsOf(q, last.voucher_id)).effective;
    lastDispatch = { dispatched_through: d.dispatched_through ?? null, transporter_id: d.transporter_id ?? null, transport_mode: d.transport_mode ?? null,
      destination: d.destination ?? null };
  }
  return { addresses, last_dispatch: lastDispatch };
}

// ── Entries: preview, save, edit, read ───────────────────────────────────────────────────────

const gaArapProblem = built => {
  const p = built.problems[0];
  return gaError(400, 'GA_BAD_INPUT', p.message, { field: p.field, problems: built.problems });
};

// The build of a form, without saving (POST /general-accounting/arap/preview). Writes nothing.
export async function gaArapPreview(rd, bookId, input) {
  const body = input ?? {};
  // `voucher_id`: the saved draft the form edits, which is not another invoice billing its order lines (as its save, PUT, reads them)
  const { form, ctx } = await gaArapFormAndContext(rd, bookId, body.kind, body.form, gaIdOf(body.voucher_id));
  return gaArapShownBuild(gaArapBuild(body.kind, form, ctx), ctx.ledgers);
}

// A form built as an entry's save builds it, nothing saved: { form, ctx, built }. `asInTally` (or null for a person's form) gives the build
// Tally's GST and round-off (ctx.asInTally). The migration commit builds an entry first with this, to check its accounts against the plain
// voucher's before it saves it (plan 2026-11-27-ga-tally-items-orders Task 13); gaArapCreateEntry builds through it too.
export async function gaArapBuildAsInTally(rd, bookId, kind, raw, asInTally = null) {
  const { form, ctx } = await gaArapFormAndContext(rd, bookId, kind, raw);
  if (asInTally) {
    ctx.asInTally = { taxes: asInTally.taxes ?? {}, round_off_paise: asInTally.round_off_paise ?? 0, tolerance_paise: asInTally.tolerance_paise ?? 100 };
  }
  return { form, ctx, built: gaArapBuild(kind, form, ctx) };
}

// The settlement a form row records.
const gaArapSettlementOf = built => (['new_ref', 'auto', 'pick', 'advance', 'on_account', 'none'].includes(built.settlement) ? built.settlement : 'none');

// Save a form as a draft (POST /general-accounting/arap/entries): { book_id, kind, form, client_key }. The form is built (a problem
// refuses it, 400, every problem in `problems`), the draft made through gaCreateTaxedDraft (balanced, ledgers and dimensions
// checked, idempotent by the save key), and the form kept beside it (ga_arap_forms), with its own audit row. Answers
// { voucher, preview, warnings }; it posts by the normal submit (POST /general-accounting/vouchers/:id/submit).
// `asInTally` (design 2026-11-27 §8.8; plan 2026-11-27-ga-tally-items-orders Task 12) is the migration commit's own way in, never a request's:
// { taxes, round_off_paise, tolerance_paise, identity }. The build takes Tally's amounts, rates, GST and round-off (ctx.asInTally); there is
// no double-booking check (an imported document is not the book's own); the voucher carries the identity a plain import gives it
// (source_type, source_key, fingerprint, Tally's number, its reference) and is saved, and audited, as the import's. No route passes it.
export async function gaArapCreateEntry(qc, oc, input, actor, { asInTally = null } = {}) {
  const by = gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const { form, ctx, built } = await gaArapBuildAsInTally(qc, bookId, body.kind, body.form, asInTally);
  if (built.problems.length) throw gaArapProblem(built);
  // Next to the ERP's (design 2026-11-21-ga-own-invoicing §8.18, ruling R10): where a source that books this kind is on, the book's first own
  // entry of it is an Admin's to confirm, and every later one warns.
  const doubles = [];
  let doubleConfirmed = false;
  const sources = asInTally ? [] : gaSourcesOfKind(body.kind);
  const on = sources.length
    ? await qc('SELECT source_type, name FROM ga_posting_rules WHERE book_id = $1 AND enabled AND source_type = ANY($2::text[]) ORDER BY source_type', [bookId, sources])
    : [];
  if (on.length) {
    const w = GA_OWN_KIND_WORDS[body.kind];
    const names = on.map(r => r.name).join(' and ');
    if ((await gaOwnEntryCount(qc, bookId, [body.kind])) === 0) {
      if (!(body.confirm_double_booking === true && gaCan(actor.roles, 'admin'))) {
        throw gaError(409, 'GA_DOUBLE_BOOKING', `${names} ${on.length === 1 ? 'is' : 'are'} on in this book: it books the ERP's ${w.many} here, so this one may be `
          + `booked twice. An admin confirms the book's first ${w.one} of General Accounting's own to go ahead.`, { sources: on.map(r => r.source_type) });
      }
      doubleConfirmed = true;
    } else {
      doubles.push({ kind: 'double_booking', message: `${names} also books the ERP's ${w.many} in this book: make sure this ${w.one} isn't booked there too.` });
    }
  }
  const source = asInTally ? 'import' : 'ui';
  const voucher = await gaCreateTaxedDraft(qc, oc, gaArapSpecOf(bookId, built, body.client_key ?? null, asInTally?.identity ?? null), actor, { source });
  if (!voucher.existing) {
    const row = await oc(
      `INSERT INTO ga_arap_forms (book_id, voucher_id, kind, party_ledger_id, form, settlement, against_voucher_id, tds_certificate_id,
                                  certificate_base, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::numeric, $10, $11)
       ON CONFLICT (voucher_id) DO NOTHING RETURNING id`,
      [bookId, voucher.id, body.kind, form.party_ledger_id, JSON.stringify(form), gaArapSettlementOf(built), built.against_voucher_id,
        built.certificate?.id ?? null, gaFromPaise(built.certificate?.base_paise ?? 0), by.id, by.name]);
    if (row) {
      // its rows, from the same form, in this same transaction (ga-trade-rows.js: the one writer)
      await gaArapWriteRows(qc, { bookId, formId: row.id, voucherId: voucher.id, kind: body.kind, form, built });
      await gaAudit(qc, {
        bookId, entity: 'arap_entry', entityId: voucher.id, action: 'create', userId: by.id, userName: by.name, source,
        after: { kind: body.kind, form, settlement: built.settlement, totals: built.totals, certificate: built.certificate,
          ...(doubleConfirmed ? { double_booking_confirmed: true } : {}), ...(asInTally ? { notes: built.notes } : {}) },
      });
    }
  }
  return { voucher, preview: gaArapShownBuild(built, ctx.ledgers), warnings: [...built.warnings, ...doubles, ...(voucher.warnings ?? [])],
    notes: built.notes ?? [] };
}

// The form row of a voucher, its own or (a re-entry's) the one of the voucher it replaces.
async function gaArapFormFor(rd, voucherId) {
  return first(await rd(
    `SELECT f.voucher_id, f.kind, f.form, f.settlement, f.against_voucher_id, f.tds_certificate_id, f.certificate_base
       FROM ga_arap_forms f
      WHERE f.voucher_id = $1 OR f.voucher_id = (SELECT v.replaces_voucher_id FROM ga_vouchers v WHERE v.id = $1)
      ORDER BY (f.voucher_id = $1) DESC LIMIT 1`, [voucherId]));
}

// Edit a draft made on a form (PUT /general-accounting/arap/entries/:id): { kind, form }. Only its maker, while it is a draft
// (gaUpdateDraft's own refusals). The form is built again; its lines replace the draft's (gaUpdateDraft), its tax rows replace the
// draft's, its party and settlement are set, and its form row is rewritten (or made, for a re-entry that had none), with an audit
// row of the form's before and after. The kind may not move the voucher to another type.
export async function gaArapUpdateEntry(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const voucherId = gaIdOf(id);
  if (voucherId == null) throw gaError(404, 'GA_NOT_FOUND');
  const v = await oc('SELECT id, book_id, voucher_type, status, created_by_id FROM ga_vouchers WHERE id = $1 FOR UPDATE', [voucherId]);
  if (!v) throw gaError(404, 'GA_NOT_FOUND');
  if (v.created_by_id !== by.id) throw gaError(403, 'GA_NOT_MAKER', 'Only the person who made this entry can edit it.');
  if (v.status !== 'draft') throw gaError(409, 'GA_NOT_DRAFT');
  const body = input ?? {};
  const meta = gaArapKindOf(body.kind);
  if (!meta) throw gaBad('Say which kind of entry this is.', 'kind');
  if (meta.type !== v.voucher_type) throw gaError(409, 'GA_BAD_INPUT', `This draft is a ${v.voucher_type.replace('_', ' ')}: it can't become a ${meta.label.toLowerCase()}.`);
  const { form, ctx } = await gaArapFormAndContext(qc, v.book_id, body.kind, body.form, voucherId);
  const built = gaArapBuild(body.kind, form, ctx);
  if (built.problems.length) throw gaArapProblem(built);
  const spec = gaArapSpecOf(v.book_id, built, null);
  const before = {
    form: (await gaArapFormFor(qc, voucherId))?.form ?? null,
    taxes: await qc('SELECT tax_kind, direction, line_no, taxable_value, rate, cgst, sgst, igst, withheld FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id', [voucherId]),
  };
  const updated = await gaUpdateDraft(qc, oc, voucherId, {
    voucher_date: spec.voucher_date, narration: spec.narration, reference: spec.reference, lines: spec.lines,
  }, actor);
  const taxes = gaCleanTaxes(spec.taxes, spec.lines.length);
  await qc('DELETE FROM ga_voucher_taxes WHERE voucher_id = $1', [voucherId]);
  for (const t of taxes) {
    await qc(
      `INSERT INTO ga_voucher_taxes (voucher_id, book_id, line_no, tax_kind, direction, rule_id, rule_key, section_code, hsn_sac, description,
                                     taxable_value, rate, cgst, sgst, igst, cess, withheld, place_of_supply, supply_type, party_gstin, party_pan,
                                     deductee_kind, reverse_charge, itc_eligibility, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::numeric, $12::numeric, $13::numeric, $14::numeric, $15::numeric, $16::numeric,
               $17::numeric, $18, $19, $20, $21, $22, $23, $24, $25, $26)`,
      [voucherId, v.book_id, t.line_no, t.tax_kind, t.direction, t.rule_id, t.rule_key, t.section_code, t.hsn_sac, t.description,
        gaFromPaise(t.taxable_value), t.rate, gaFromPaise(t.cgst), gaFromPaise(t.sgst), gaFromPaise(t.igst), gaFromPaise(t.cess),
        gaFromPaise(t.withheld), t.place_of_supply, t.supply_type, t.party_gstin, t.party_pan, t.deductee_kind, t.reverse_charge,
        t.itc_eligibility, by.id, by.name]);
  }
  await qc(`UPDATE ga_vouchers SET party_ledger_id = $2, allocation_plan = $3::jsonb, updated_at = now() WHERE id = $1`,
    [voucherId, spec.party_ledger_id, spec.allocation_plan == null ? null : JSON.stringify(spec.allocation_plan)]);
  const formRow = await oc(
    `INSERT INTO ga_arap_forms (book_id, voucher_id, kind, party_ledger_id, form, settlement, against_voucher_id, tds_certificate_id,
                                certificate_base, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::numeric, $10, $11)
     ON CONFLICT (voucher_id) DO UPDATE SET kind = EXCLUDED.kind, party_ledger_id = EXCLUDED.party_ledger_id, form = EXCLUDED.form,
       settlement = EXCLUDED.settlement, against_voucher_id = EXCLUDED.against_voucher_id, tds_certificate_id = EXCLUDED.tds_certificate_id,
       certificate_base = EXCLUDED.certificate_base, updated_by_id = $10, updated_by = $11, updated_at = now()
     RETURNING id`,
    [v.book_id, voucherId, body.kind, form.party_ledger_id, JSON.stringify(form), gaArapSettlementOf(built), built.against_voucher_id,
      built.certificate?.id ?? null, gaFromPaise(built.certificate?.base_paise ?? 0), by.id, by.name]);
  await gaArapWriteRows(qc, { bookId: v.book_id, formId: formRow.id, voucherId, kind: body.kind, form, built });
  await gaAudit(qc, {
    bookId: v.book_id, entity: 'arap_entry', entityId: voucherId, action: 'edit', userId: by.id, userName: by.name,
    before, after: { kind: body.kind, form, settlement: built.settlement, totals: built.totals, taxes: spec.taxes, allocation_plan: spec.allocation_plan },
  });
  return { voucher: { ...updated, party_ledger_id: spec.party_ledger_id, allocation_plan: spec.allocation_plan },
    preview: gaArapShownBuild(built, ctx.ledgers), warnings: [...built.warnings, ...(updated.warnings ?? [])] };
}

// Cancel and re-enter an entry made on a form (POST /general-accounting/arap/entries/:id/reenter): { date, reason, confirm_portal }. The
// design's replace flow (§8.12): gaReverseReplace reverses it and drafts the copy that names it, and the copy gets its own form row (the
// original's, its bill-to, ship-to and dispatch details as they stand after their updates) and its own rows, line for line the original's
// (gaArapWriteRows copyOf): its order links kept, so the order's quantity is on the replacement draft once the reversal posts. While the
// invoice has an active IRN or e-way bill in any mode it is refused, 409 GA_DOC_ACTIVE, with each as the screen offers it (the existing
// cancel within its 24 hours); `confirm_portal` goes ahead anyway, with the warning portal_disagrees. Answers { reversal, replacement, warnings }.
export async function gaArapReenter(qc, oc, voucherId, { date, reason, confirm_portal: confirmPortal = false } = {}, actor, { now = new Date() } = {}) {
  const by = gaWho(actor);
  const id = gaIdOf(voucherId);
  if (id == null) throw gaError(404, 'GA_NOT_FOUND');
  const original = await oc(
    `SELECT f.book_id, f.kind, f.party_ledger_id, f.form, f.settlement, f.against_voucher_id, f.tds_certificate_id, f.certificate_base
       FROM ga_arap_forms f WHERE f.voucher_id = $1`, [id]);
  if (!original) {
    throw gaError(409, 'GA_BAD_INPUT', 'This entry was not made on a bill form: reverse and re-enter it from the voucher instead.');
  }
  const einvoice = gaEinvoiceOut(await oc(`SELECT * FROM ga_einvoices WHERE voucher_id = $1 AND status = 'active' ORDER BY id LIMIT 1`, [id]), now);
  const ewaybill = gaEwaybillOut(await oc(`SELECT * FROM ga_ewaybills WHERE voucher_id = $1 AND status = 'active' ORDER BY id LIMIT 1`, [id]), now);
  const warnings = [];
  if (einvoice || ewaybill) {
    const things = [einvoice ? 'an IRN' : null, ewaybill ? 'an e-way bill' : null].filter(Boolean).join(' and ');
    if (confirmPortal !== true) {
      const cancellable = (!einvoice || einvoice.can_cancel) && (!ewaybill || ewaybill.can_cancel);
      throw gaError(409, 'GA_DOC_ACTIVE', cancellable
        ? `This invoice has ${things} active on the GST portal. Cancel it first (within its 24 hours), then cancel and re-enter the invoice.`
        : `This invoice has ${things} active on the GST portal that can no longer be cancelled: a credit or debit note is the right correction; going ahead `
          + 'anyway leaves General Accounting and the GST portal disagreeing.',
      { einvoice: einvoice ? { id: einvoice.id, mode: einvoice.mode, can_cancel: einvoice.can_cancel, cancel_until: einvoice.cancel_until } : null,
        ewaybill: ewaybill ? { id: ewaybill.id, mode: ewaybill.mode, ewb_no: ewaybill.ewb_no, can_cancel: ewaybill.can_cancel, cancel_until: ewaybill.cancel_until } : null });
    }
    warnings.push({ kind: 'portal_disagrees', message: `The invoice is re-entered while ${things} stays active on the GST portal: General Accounting and the `
      + 'GST portal disagree until it is cancelled there or a credit or debit note puts it right.' });
  }
  const { reversal, replacement } = await gaReverseReplace(qc, oc, id, actor, { date, reason });
  // the copy's form: the original's, with its details as they stand after their dispatch updates
  const effective = (await gaArapRowsOf(qc, id)).effective;
  const form = { ...original.form };
  if (effective) {
    for (const k of ['bill_to', 'ship_to', 'supplier_address', 'dispatch_from']) if (Object.prototype.hasOwnProperty.call(effective, k)) form[k] = effective[k] ?? null;
    form.details = Object.fromEntries(Object.keys(original.form.details ?? {}).concat(Object.keys(effective)).filter(k => GA_DETAIL_FORM_KEYS.has(k))
      .map(k => [k, effective[k] ?? null]));
  }
  const row = await oc(
    `INSERT INTO ga_arap_forms (book_id, voucher_id, kind, party_ledger_id, form, settlement, against_voucher_id, tds_certificate_id,
                                certificate_base, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::numeric, $10, $11)
     ON CONFLICT (voucher_id) DO NOTHING RETURNING id`,
    [original.book_id, replacement.id, original.kind, original.party_ledger_id, JSON.stringify(form), original.settlement, original.against_voucher_id,
      original.tds_certificate_id, original.certificate_base, by.id, by.name]);
  if (row) {
    await gaArapWriteRows(qc, { bookId: original.book_id, formId: row.id, voucherId: replacement.id, kind: original.kind, copyOf: id });
    await gaAudit(qc, {
      bookId: original.book_id, entity: 'arap_entry', entityId: replacement.id, action: 'reenter', userId: by.id, userName: by.name,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
      after: { replaces_voucher_id: id, reversal_id: reversal.id, kind: original.kind, form, portal_disagrees: warnings.length > 0 },
    });
  }
  return { reversal, replacement, warnings: [...warnings, ...(replacement.warnings ?? [])] };
}
const GA_DETAIL_FORM_KEYS = new Set(GA_DETAIL_KEYS);

// One entry read back (GET /general-accounting/arap/entries/:id): the voucher, its lines with their ledgers' names, its tax rows,
// its form (its own or the replaced voucher's), the bills it raised and the allocations it made or took, with the party and the
// book's letterhead (the invoice print reads it). A pool read; the route has found the voucher's book and asked gaRequire.
export async function gaArapEntryView(voucherId, bookId) {
  const v = first(await q(
    `SELECT v.id, v.book_id, v.number, v.voucher_type, v.voucher_date, v.status, v.narration, v.reference, v.total, v.party_ledger_id,
            v.allocation_plan, v.reversed_by_id, v.reversal_of_id, v.replaces_voucher_id, v.created_by, v.created_by_id, v.created_at,
            v.approved_by, v.posted_by, v.posted_at, v.self_approved, v.last_reject_reason, rb.number AS reversed_by_number
       FROM ga_vouchers v LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id WHERE v.id = $1 AND v.book_id = $2`, [voucherId, bookId]));
  if (!v) throw gaError(404, 'GA_NOT_FOUND');
  const lines = await q(
    `SELECT l.line_no, l.ledger_id, fl.name AS ledger_name, l.debit, l.credit, l.narration, l.bill_ref, l.bill_date, l.due_date, l.dims
       FROM ga_voucher_lines l JOIN ga_ledgers fl ON fl.id = l.ledger_id WHERE l.voucher_id = $1 ORDER BY l.line_no`, [voucherId]);
  const taxes = await q(
    `SELECT line_no, tax_kind, direction, rule_key, section_code, hsn_sac, description, taxable_value, rate, cgst, sgst, igst, cess, withheld,
            place_of_supply, supply_type, party_gstin, party_pan, deductee_kind, reverse_charge, itc_eligibility
       FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [voucherId]);
  const form = await gaArapFormFor(q, voucherId);
  const bills = await q(
    `SELECT b.id, b.ledger_id, b.bill_ref, b.bill_date, b.due_date, b.amount, b.kind, b.status, b.cancelled_by_voucher_id,
            b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
       FROM ga_bills b WHERE b.voucher_id = $1 ORDER BY b.id`, [voucherId]);
  const allocations = await q(
    `SELECT a.id, a.bill_id, b.bill_ref, b.ledger_id, a.voucher_id, sv.number AS voucher_number, sv.voucher_date, a.amount, a.method, a.status,
            a.made_by, a.made_at, a.undone_by, a.undone_at, a.undo_reason
       FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id JOIN ga_vouchers sv ON sv.id = a.voucher_id
      WHERE a.voucher_id = $1 OR b.voucher_id = $1 ORDER BY a.id`, [voucherId]);
  const party = v.party_ledger_id == null ? null : first(await q(
    `SELECT l.id, l.name, l.gstin, l.pan, l.state_code, c.name AS erp_name, c.city, c.state
       FROM ga_ledgers l LEFT JOIN customers c ON l.party_type = 'customer' AND c.id = l.party_id WHERE l.id = $1`, [v.party_ledger_id]));
  // What the printed tax invoice reads (own invoicing design §8.14, plan Task 22): the active IRN and e-way bill (the newest of each, in any
  // mode: a test one says so), each order its lines bill (number and date, oldest first), a note's original invoice (its number as issued and
  // its date) and the GST state names. The bank details as printed are the letterhead's.
  const einvoice = first(await q(`SELECT * FROM ga_einvoices WHERE voucher_id = $1 AND status = 'active' ORDER BY id DESC LIMIT 1`, [voucherId]));
  const ewaybill = first(await q(`SELECT * FROM ga_ewaybills WHERE voucher_id = $1 AND status = 'active' ORDER BY id DESC LIMIT 1`, [voucherId]));
  const orders = await q(
    `SELECT DISTINCT o.id, o.order_no, o.order_date FROM ga_arap_lines al JOIN ga_sales_order_lines ol ON ol.id = al.order_line_id
       JOIN ga_sales_orders o ON o.id = ol.order_id WHERE al.voucher_id = $1 ORDER BY o.order_date, o.id`, [voucherId]);
  const against = form?.against_voucher_id == null ? null : first(await q(
    'SELECT id, number, reference, source_type, voucher_date FROM ga_vouchers WHERE id = $1 AND book_id = $2', [form.against_voucher_id, bookId]));
  const money = r => {
    const out = { ...r };
    for (const col of ['debit', 'credit', 'total', 'amount', 'owed', 'taxable_value', 'cgst', 'sgst', 'igst', 'cess', 'withheld']) {
      if (Object.prototype.hasOwnProperty.call(r, col)) { delete out[col]; out[`${col}_paise`] = gaToPaise(r[col]); }
    }
    return out;
  };
  return {
    voucher: money(v), lines: lines.map(money), taxes: taxes.map(t => ({ ...money(t), rate: t.rate == null ? null : Number(t.rate) })),
    form: form ? { kind: form.kind, form: form.form, settlement: form.settlement, against_voucher_id: form.against_voucher_id,
      own: form.voucher_id === voucherId } : null,
    bills: bills.map(money), allocations: allocations.map(money),
    party: party ? { ...party, state_code: party.state_code || gaStateOfGstin(party.gstin) } : null,
    letterhead: await gaArapLetterhead(q, bookId),
    rows: await gaArapRowsOf(q, voucherId),
    einvoice: gaEinvoiceOut(einvoice), ewaybill: gaEwaybillOut(ewaybill), orders: orders.map(o => ({ order_no: o.order_no, order_date: o.order_date })),
    against_doc: against ? { voucher_id: against.id, number: gaDocNoOf(against) || null, date: against.voucher_date } : null,
    states: GA_IN_STATES,
  };
}

// ── The position: open bills and money on account, as on a day ──────────────────────────────

// $1 book, $2 as-on day, $3 side (or NULL), $4 and $5 the party groups, $6 one ledger (or NULL). One statement, so the bills, the
// money on account and the balances come from one snapshot. See the header for "live as on a day".
const GA_POSITION_SQL = `
WITH RECURSIVE ${gaArapPartyCte('$1', '$4', '$5')},
live AS (
  SELECT v.id, v.voucher_date, v.number, v.voucher_type
    FROM ga_vouchers v LEFT JOIN ga_vouchers r ON r.id = v.reversed_by_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.reversal_of_id IS NULL AND v.voucher_date <= $2::text
     AND (v.reversed_by_id IS NULL OR r.voucher_date > $2::text)
),
party AS (
  SELECT p.id, p.side FROM ga_party p
   WHERE p.side IS NOT NULL AND ($3::text IS NULL OR p.side = $3::text) AND ($6::int IS NULL OR p.id = $6::int)
),
bill AS (
  SELECT b.id, b.ledger_id, b.side, b.bill_ref, b.bill_date, b.due_date, b.amount, b.kind, b.voucher_id, b.status,
         lv.number AS voucher_number, lv.voucher_type
    FROM ga_bills b
    JOIN party pa ON pa.id = b.ledger_id AND pa.side = b.side
    LEFT JOIN live lv ON lv.id = b.voucher_id
   WHERE b.book_id = $1
     AND ((b.voucher_id IS NOT NULL AND lv.id IS NOT NULL)
          OR (b.voucher_id IS NULL AND b.status <> 'cancelled' AND COALESCE(b.bill_date, '0000-00-00') <= $2::text))
),
alloc AS (
  SELECT a.bill_id, a.voucher_id, a.amount
    FROM ga_allocations a
    JOIN live lv ON lv.id = a.voucher_id
    JOIN bill bl ON bl.id = a.bill_id
    LEFT JOIN ga_vouchers u ON u.id = a.undone_by_voucher_id
   WHERE a.book_id = $1 AND (a.status = 'active' OR (a.undone_by_voucher_id IS NOT NULL AND u.voucher_date > $2::text))
),
settle AS (
  SELECT ln.voucher_id, ln.ledger_id, SUM(CASE WHEN pa.side = 'receivable' THEN ln.credit ELSE ln.debit END) AS amount
    FROM ga_voucher_lines ln
    JOIN live lv ON lv.id = ln.voucher_id
    JOIN party pa ON pa.id = ln.ledger_id
   WHERE (CASE WHEN pa.side = 'receivable' THEN ln.credit ELSE ln.debit END) > 0
   GROUP BY ln.voucher_id, ln.ledger_id
),
bal AS (
  SELECT ln.ledger_id, SUM(ln.debit - ln.credit) AS balance
    FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2::text AND ln.ledger_id IN (SELECT id FROM party)
   GROUP BY ln.ledger_id
)
SELECT
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', pa.id, 'side', pa.side, 'name', l.name, 'party_type', l.party_type, 'party_id', l.party_id, 'gstin', l.gstin, 'pan', l.pan,
      'state_code', l.state_code, 'credit_days', l.credit_days, 'credit_limit', l.credit_limit, 'tds_rule_key', l.tds_rule_key, 'active', l.active,
      'raw', to_jsonb(l), 'balance', COALESCE(bal.balance, 0)) ORDER BY lower(l.name), pa.id), '[]'::jsonb)
     FROM party pa JOIN ga_ledgers l ON l.id = pa.id LEFT JOIN bal ON bal.ledger_id = pa.id) AS parties,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', bl.id, 'ledger_id', bl.ledger_id, 'side', bl.side, 'bill_ref', bl.bill_ref, 'bill_date', bl.bill_date, 'due_date', bl.due_date,
      'amount', bl.amount, 'kind', bl.kind, 'voucher_id', bl.voucher_id, 'voucher_number', bl.voucher_number, 'voucher_type', bl.voucher_type,
      'status', bl.status, 'settled', COALESCE((SELECT SUM(x.amount) FROM alloc x WHERE x.bill_id = bl.id), 0)) ORDER BY bl.id), '[]'::jsonb)
     FROM bill bl) AS bills,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'voucher_id', s.voucher_id, 'ledger_id', s.ledger_id, 'amount', s.amount, 'voucher_date', lv.voucher_date, 'number', lv.number,
      'voucher_type', lv.voucher_type,
      'allocated', COALESCE((SELECT SUM(x.amount) FROM alloc x JOIN bill bb ON bb.id = x.bill_id
                              WHERE x.voucher_id = s.voucher_id AND bb.ledger_id = s.ledger_id), 0))
      ORDER BY lv.voucher_date, s.voucher_id), '[]'::jsonb)
     FROM settle s JOIN live lv ON lv.id = s.voucher_id) AS credits`;

// Every party (of a side, or one ledger) as on a day: { as_on, parties: [{ ledger_id, name, side, gstin, pan, state_code, credit_days,
// credit_limit_paise, tds_rule_key, msme, balance_paise (signed for its side: what it owes us, or what we owe it), open_paise,
// on_account_paise, difference_paise (balance − (open − on account): nothing, always), bills: [open bills with what each owes],
// credits: [money on account by entry] }], totals }. `rd` is the pool's q for a read, the transaction's qc inside one.
export async function gaArapPosition(rd, bookId, { asOn, side = null, ledgerId = null } = {}) {
  const row = first(await rd(GA_POSITION_SQL, [bookId, asOn, side, ...GA_ARAP_PARTY_GROUP_NAMES, ledgerId]));
  const bills = new Map();
  for (const b of row.bills) {
    const outstanding = gaToPaise(b.amount) - gaToPaise(b.settled);
    if (outstanding <= 0) continue;
    const list = bills.get(b.ledger_id) ?? [];
    list.push({
      id: b.id, ledger_id: b.ledger_id, bill_ref: b.bill_ref, bill_date: b.bill_date, due_date: b.due_date ?? b.bill_date, kind: b.kind,
      voucher_id: b.voucher_id, voucher_number: b.voucher_number, voucher_type: b.voucher_type,
      amount_paise: gaToPaise(b.amount), settled_paise: gaToPaise(b.settled), outstanding_paise: outstanding,
      days_overdue: Math.max(gaArapDaysBetween(b.due_date ?? b.bill_date, asOn) ?? 0, 0),
    });
    bills.set(b.ledger_id, list);
  }
  const credits = new Map();
  for (const c of row.credits) {
    const left = gaToPaise(c.amount) - gaToPaise(c.allocated);
    if (left <= 0) continue;
    const list = credits.get(c.ledger_id) ?? [];
    list.push({ voucher_id: c.voucher_id, number: c.number, voucher_date: c.voucher_date, voucher_type: c.voucher_type,
      amount_paise: gaToPaise(c.amount), allocated_paise: gaToPaise(c.allocated), left_paise: left });
    credits.set(c.ledger_id, list);
  }
  const parties = row.parties.map(p => {
    const open = bills.get(p.id) ?? [];
    const credit = credits.get(p.id) ?? [];
    const balance = gaToPaise(p.balance) * (p.side === 'receivable' ? 1 : -1);
    const openPaise = open.reduce((s, b) => s + b.outstanding_paise, 0);
    const onAccount = credit.reduce((s, c) => s + c.left_paise, 0);
    return {
      ledger_id: p.id, name: p.name, side: p.side, party_type: p.party_type, party_id: p.party_id, gstin: p.gstin, pan: p.pan,
      state_code: p.state_code || gaStateOfGstin(p.gstin), credit_days: p.credit_days,
      credit_limit_paise: p.credit_limit == null ? null : gaToPaise(p.credit_limit), tds_rule_key: p.tds_rule_key, active: p.active,
      msme: gaArapMsmeOf(p.raw), balance_paise: balance, open_paise: openPaise, on_account_paise: onAccount,
      difference_paise: balance - (openPaise - onAccount),
      bills: open.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.id - b.id)), credits: credit,
    };
  });
  const sum = key => parties.reduce((s, p) => s + p[key], 0);
  return {
    as_on: asOn, side, parties,
    totals: { balance_paise: sum('balance_paise'), open_paise: sum('open_paise'), on_account_paise: sum('on_account_paise'), difference_paise: sum('difference_paise') },
  };
}

// Open items (GET …/arap/open-items): the position, keeping the parties with anything open or on account (or one asked for).
export async function gaArapOpenItems(bookId, { side, asOn, ledgerId = null }) {
  const pos = await gaArapPosition(q, bookId, { asOn: gaArapDay(asOn, 'as_on', plantDateStr()), side: gaArapSide(side), ledgerId });
  const parties = pos.parties.filter(p => ledgerId != null || p.open_paise || p.on_account_paise || p.balance_paise);
  return { ...pos, parties };
}

// A party's card, for its drawer (GET …/arap/party): the party with its tax details, terms and contact, its position as on a day
// (balance, open bills, money on account), its aging in the book's buckets, its last entries, and what of it waits (drafts and
// entries waiting for approval). One request, so the drawer opens on one answer.
export async function gaArapPartyCard(bookId, ledgerId, { asOn } = {}) {
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  const settings = await gaArapSettings(q, bookId);
  const ageing = await gaArapAgeing(bookId, { side: null, asOn: day, buckets: settings.ageing_buckets, by: 'due', ledgerId, anySide: true });
  const pos = await gaArapPosition(q, bookId, { asOn: day, ledgerId });
  const party = pos.parties[0];
  if (!party) throw gaError(404, 'GA_NOT_FOUND');
  const recent = await q(
    `SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.status, v.narration, v.reversal_of_id, v.reversed_by_id,
            SUM(ln.debit) AS debit, SUM(ln.credit) AS credit
       FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE ln.ledger_id = $1 AND v.status IN ('posted', 'submitted', 'draft')
      GROUP BY v.id ORDER BY v.voucher_date DESC, v.id DESC LIMIT 12`, [ledgerId]);
  const terms = first(await q('SELECT * FROM ga_arap_party_terms WHERE ledger_id = $1', [ledgerId]));
  const row = ageing.parties[0] ?? null;
  return {
    as_on: day, party: { ...party, bills: undefined, credits: undefined }, bills: party.bills, credits: party.credits,
    ageing: { labels: ageing.labels, buckets: row?.buckets ?? new Array(ageing.labels.length).fill(0), not_due_paise: row?.not_due_paise ?? 0 },
    recent: recent.map(r => ({
      id: r.id, number: r.number, voucher_date: r.voucher_date, voucher_type: r.voucher_type, status: r.status, narration: r.narration,
      is_reversal: r.reversal_of_id != null, reversed: r.reversed_by_id != null, debit_paise: gaToPaise(r.debit), credit_paise: gaToPaise(r.credit),
    })),
    waiting: recent.filter(r => r.status !== 'posted').length,
    terms: terms ? { interest_rate: terms.interest_rate == null ? null : Number(terms.interest_rate), interest_basis: terms.interest_basis,
      interest_compounding: terms.interest_compounding, interest_grace_days: terms.interest_grace_days, contact_phone: terms.contact_phone,
      contact_email: terms.contact_email, notes: terms.notes } : null,
  };
}

// Aging (GET …/arap/ageing): each party's open bills spread over buckets of days (?buckets=30,60,90 or 0-30,31-60,61-90,90+), by
// due date (days past due; a bill not yet past its due date, due today included, is "Not due") or by bill date (?by=bill), as on a day; money on account is its own
// column, so a party's total is what it owes net. { as_on, by, limits, labels, parties: [{ …, buckets: [paise], not_due_paise,
// on_account_paise, net_paise }], totals }.
export async function gaArapAgeing(bookId, { side, asOn, buckets, by = 'due', ledgerId = null, anySide = false }) {
  const parsed = gaArapBucketsOf(buckets);
  if (parsed.problem) throw gaBad(parsed.problem, 'buckets');
  if (by !== 'due' && by !== 'bill') throw gaBad('by is due or bill.', 'by');
  const pos = await gaArapPosition(q, bookId, { asOn: gaArapDay(asOn, 'as_on', plantDateStr()), side: anySide && ledgerId != null ? null : gaArapSide(side), ledgerId });
  const limits = parsed.limits;
  const width = limits.length + 1;
  const totals = { buckets: new Array(width).fill(0), not_due_paise: 0, open_paise: 0, on_account_paise: 0, net_paise: 0 };
  const parties = pos.parties.filter(p => p.open_paise || p.on_account_paise).map(p => {
    const row = new Array(width).fill(0);
    let notDue = 0;
    const bills = p.bills.map(b => {
      const days = gaArapDaysBetween(by === 'due' ? b.due_date : b.bill_date, pos.as_on) ?? 0;
      // Due today is not yet overdue (the overdue list, the Overview and the Gateway all count due_date < the day), so "Not due" holds it.
      if (by === 'due' && days <= 0) { notDue += b.outstanding_paise; return { ...b, age_days: days, bucket: null }; }
      const i = gaArapBucketIndex(Math.max(days, 0), limits);
      row[i] += b.outstanding_paise;
      return { ...b, age_days: days, bucket: i };
    });
    row.forEach((v, i) => { totals.buckets[i] += v; });
    totals.not_due_paise += notDue;
    totals.open_paise += p.open_paise;
    totals.on_account_paise += p.on_account_paise;
    totals.net_paise += p.open_paise - p.on_account_paise;
    return { ...p, bills, buckets: row, not_due_paise: notDue, net_paise: p.open_paise - p.on_account_paise };
  });
  return { as_on: pos.as_on, side: pos.side, by, limits, labels: gaArapBucketLabels(limits), parties, totals };
}

// The overdue list (GET …/arap/overdue): every open bill past its due date as on a day, the longest overdue first, with its party.
export async function gaArapOverdue(bookId, { side, asOn }) {
  const pos = await gaArapPosition(q, bookId, { asOn: gaArapDay(asOn, 'as_on', plantDateStr()), side: gaArapSide(side) });
  const rows = pos.parties.flatMap(p => p.bills.filter(b => b.due_date < pos.as_on).map(b => ({
    ...b, party_ledger_id: p.ledger_id, party_name: p.name, party_gstin: p.gstin, party_on_account_paise: p.on_account_paise,
  }))).sort((a, b) => b.days_overdue - a.days_overdue || a.id - b.id);
  return { as_on: pos.as_on, side: pos.side, bills: rows, total_paise: rows.reduce((s, b) => s + b.outstanding_paise, 0) };
}

// The sub-ledger check (GET …/arap/check): for every party as on a day, its ledger balance against its open bills less its money on
// account. `ok` when every difference is nothing, which the post hooks keep true; a party that differs is listed (a bill written
// outside them, say).
export async function gaArapCheck(bookId, { asOn }) {
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  const out = [];
  for (const side of ['receivable', 'payable']) {
    const pos = await gaArapPosition(q, bookId, { asOn: day, side });
    for (const p of pos.parties) out.push({ ledger_id: p.ledger_id, name: p.name, side, balance_paise: p.balance_paise, open_paise: p.open_paise, on_account_paise: p.on_account_paise, difference_paise: p.difference_paise });
  }
  const differing = out.filter(p => p.difference_paise !== 0);
  return { as_on: day, ok: differing.length === 0, parties: out, differing };
}

// ── A party's statement of account ───────────────────────────────────────────────────────────

// $1 ledger, $2 from (or NULL), $3 to. Every posted line of the ledger dated up to $3, with the balance after it (a running sum in
// voucher date, posting and line order, so the first line shown already carries the opening), its bill (the one the line raised)
// and the bills its voucher's money went to.
const GA_STATEMENT_SQL = `
WITH posted AS (
  SELECT ln.voucher_id, ln.line_no, ln.debit, ln.credit, ln.bill_ref, ln.bill_date, ln.due_date, ln.narration AS line_narration,
         v.number, v.voucher_date, v.voucher_type, v.narration, v.reference, v.posted_at, v.reversal_of_id, v.reversed_by_id,
         SUM(ln.debit - ln.credit) OVER (ORDER BY v.voucher_date, v.posted_at, v.id, ln.line_no ROWS UNBOUNDED PRECEDING) AS balance
    FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
   WHERE ln.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $3::text
)
SELECT
  (SELECT COALESCE(SUM(debit - credit), 0) FROM posted WHERE voucher_date < $2::text) AS opening,
  (SELECT COALESCE(SUM(debit - credit), 0) FROM posted) AS closing,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'voucher_id', p.voucher_id, 'line_no', p.line_no, 'number', p.number, 'voucher_date', p.voucher_date, 'voucher_type', p.voucher_type,
      'narration', COALESCE(p.line_narration, p.narration), 'reference', p.reference, 'debit', p.debit, 'credit', p.credit, 'balance', p.balance,
      'is_reversal', p.reversal_of_id IS NOT NULL, 'reversed', p.reversed_by_id IS NOT NULL,
      'bill_ref', COALESCE((SELECT b.bill_ref FROM ga_bills b WHERE b.voucher_id = p.voucher_id AND b.line_no = p.line_no ORDER BY b.id LIMIT 1), p.bill_ref),
      'due_date', (SELECT b.due_date FROM ga_bills b WHERE b.voucher_id = p.voucher_id AND b.line_no = p.line_no ORDER BY b.id LIMIT 1),
      'against', (SELECT COALESCE(jsonb_agg(jsonb_build_object('bill_ref', b.bill_ref, 'amount', a.amount) ORDER BY a.id), '[]'::jsonb)
                    FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id
                   WHERE a.voucher_id = p.voucher_id AND a.status = 'active' AND b.ledger_id = $1))
      ORDER BY p.voucher_date, p.posted_at, p.voucher_id, p.line_no), '[]'::jsonb)
     FROM posted p WHERE $2::text IS NULL OR p.voucher_date >= $2::text) AS entries`;

// A party's statement of account (GET …/arap/statement): its opening, every posted entry from `from` to `to` with the bill it
// raised or the bills it settled and the running balance, its closing, and its open bills and money on account as on `to`.
// Signed the ledger way (Dr positive); `side` says which way the party's balance is owed.
export async function gaArapStatement(bookId, ledgerId, { from, to }) {
  const day = gaArapDay(to, 'to', plantDateStr());
  const start = gaArapDay(from, 'from', null);
  if (start && start > day) throw gaBad('The start date comes after the end date.', 'from');
  const ledger = first(await q('SELECT id, book_id, name, gstin, pan, state_code, party_type FROM ga_ledgers WHERE id = $1', [ledgerId]));
  if (!ledger || ledger.book_id !== bookId) throw gaError(404, 'GA_NOT_FOUND');
  const side = (await gaArapPartySides(q, bookId, [ledgerId])).get(ledgerId) ?? null;
  if (!side) throw gaBad(`${ledger.name} isn't a party's ledger.`, 'party');
  const row = first(await q(GA_STATEMENT_SQL, [ledgerId, start, day]));
  const pos = await gaArapPosition(q, bookId, { asOn: day, ledgerId });
  const party = pos.parties[0] ?? null;
  const entries = row.entries.map(e => ({
    voucher_id: e.voucher_id, line_no: e.line_no, number: e.number, voucher_date: e.voucher_date, voucher_type: e.voucher_type,
    narration: e.narration, reference: e.reference, bill_ref: e.bill_ref, due_date: e.due_date, is_reversal: e.is_reversal, reversed: e.reversed,
    against: e.against.map(a => ({ bill_ref: a.bill_ref, amount_paise: gaToPaise(a.amount) })),
    debit_paise: gaToPaise(e.debit), credit_paise: gaToPaise(e.credit), balance_paise: gaToPaise(e.balance),
  }));
  return {
    ledger: { id: ledger.id, name: ledger.name, gstin: ledger.gstin, pan: ledger.pan, state_code: ledger.state_code || gaStateOfGstin(ledger.gstin), book_id: bookId },
    side, from: start, to: day,
    opening_paise: gaToPaise(row.opening), closing_paise: gaToPaise(row.closing),
    total_debit_paise: entries.reduce((s, e) => s + e.debit_paise, 0), total_credit_paise: entries.reduce((s, e) => s + e.credit_paise, 0),
    entries, open_bills: party?.bills ?? [], credits: party?.credits ?? [],
    open_paise: party?.open_paise ?? 0, on_account_paise: party?.on_account_paise ?? 0,
  };
}

// ── The lists of documents ───────────────────────────────────────────────────────────────────

const GA_LISTS = Object.freeze({
  receivable: Object.freeze({ invoices: ['sales', 'credit_note', 'debit_note'], receipts: ['receipt'] }),
  payable: Object.freeze({ bills: ['purchase', 'debit_note', 'credit_note'], payments: ['payment'] }),
});

// A list of documents (GET …/arap/documents?side&list): the invoices and notes or the receipts of the receivables, the bills and
// notes or the payments of the payables, drafts and those waiting for approval included (a discarded draft and a reversal are
// not), newest first, each with its party, what its bills still owe or what it settled and has on account, and its form's kind.
export async function gaArapDocuments(bookId, { side, list, from = null, to = null }) {
  const s = gaArapSide(side);
  const types = Object.prototype.hasOwnProperty.call(GA_LISTS[s], list) ? GA_LISTS[s][list] : null;
  if (!types) throw gaBad(`list is one of ${Object.keys(GA_LISTS[s]).join(', ')}.`, 'list');
  const start = gaArapDay(from, 'from', null);
  const end = gaArapDay(to, 'to', null);
  const rows = await q(
    `WITH RECURSIVE ${gaArapPartyCte('$1', '$2', '$3')},
     docs AS (
       SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.status, v.total, v.reference, v.narration, v.created_by, v.created_by_id,
              v.submitted_at, v.posted_at, v.reversed_by_id, v.last_reject_reason, v.allocation_plan, v.approved_by, v.self_approved,
              COALESCE(v.party_ledger_id, (SELECT ln.ledger_id FROM ga_voucher_lines ln JOIN ga_party p ON p.id = ln.ledger_id AND p.side IS NOT NULL
                                             WHERE ln.voucher_id = v.id ORDER BY ln.line_no LIMIT 1)) AS party_id
         FROM ga_vouchers v
        WHERE v.book_id = $1 AND v.voucher_type = ANY($5::text[]) AND v.status <> 'discarded' AND v.reversal_of_id IS NULL
          AND ($6::text IS NULL OR v.voucher_date >= $6::text) AND ($7::text IS NULL OR v.voucher_date <= $7::text)
     )
     SELECT d.*, l.name AS party_name, p.side, f.kind, f.settlement,
            (SELECT COALESCE(SUM(b.amount), 0) FROM ga_bills b WHERE b.voucher_id = d.id AND b.status <> 'cancelled') AS billed,
            (SELECT COALESCE(SUM(b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0)), 0)
               FROM ga_bills b WHERE b.voucher_id = d.id AND b.status <> 'cancelled') AS outstanding,
            (SELECT MIN(b.due_date) FROM ga_bills b WHERE b.voucher_id = d.id AND b.status = 'open') AS due_date,
            (SELECT string_agg(b.bill_ref, ', ' ORDER BY b.id) FROM ga_bills b WHERE b.voucher_id = d.id) AS bill_refs,
            (SELECT COALESCE(SUM(a.amount), 0) FROM ga_allocations a WHERE a.voucher_id = d.id AND a.status = 'active') AS allocated,
            (SELECT COALESCE(SUM(CASE WHEN p.side = 'receivable' THEN ln.credit ELSE ln.debit END), 0)
               FROM ga_voucher_lines ln WHERE ln.voucher_id = d.id AND ln.ledger_id = d.party_id) AS settle_amount,
            (SELECT COALESCE(SUM(CASE WHEN p.side = 'receivable' THEN ln.debit ELSE ln.credit END), 0)
               FROM ga_voucher_lines ln WHERE ln.voucher_id = d.id AND ln.ledger_id = d.party_id) AS raise_amount
       FROM docs d
       JOIN ga_party p ON p.id = d.party_id AND p.side = $4
       JOIN ga_ledgers l ON l.id = d.party_id
       LEFT JOIN ga_arap_forms f ON f.voucher_id = d.id
      ORDER BY d.voucher_date DESC, d.id DESC
      LIMIT ${GA_DOCS_MAX + 1}`,
    [bookId, ...GA_ARAP_PARTY_GROUP_NAMES, s, types, start, end]);
  return {
    side: s, list, truncated: rows.length > GA_DOCS_MAX,
    documents: rows.slice(0, GA_DOCS_MAX).map(r => {
      const settled = gaToPaise(r.allocated);
      const settleAmount = gaToPaise(r.settle_amount);
      return {
        id: r.id, number: r.number, voucher_date: r.voucher_date, voucher_type: r.voucher_type, status: r.status, kind: r.kind,
        settlement: r.settlement, total_paise: gaToPaise(r.total), reference: r.reference, narration: r.narration, created_by: r.created_by,
        created_by_id: r.created_by_id, submitted_at: r.submitted_at, posted_at: r.posted_at, approved_by: r.approved_by, self_approved: r.self_approved,
        reversed: r.reversed_by_id != null, last_reject_reason: r.last_reject_reason, party_ledger_id: r.party_id, party_name: r.party_name,
        billed_paise: gaToPaise(r.billed), outstanding_paise: gaToPaise(r.outstanding), due_date: r.due_date, bill_refs: r.bill_refs,
        party_paise: Math.max(gaToPaise(r.raise_amount), settleAmount), allocated_paise: settled,
        on_account_paise: r.status === 'posted' && r.reversed_by_id == null ? Math.max(settleAmount - settled, 0) : 0,
      };
    }),
  };
}

// ── MSME payables (master design B10: "Confirm with CA") ─────────────────────────────────────

// The MSME vendors' open bills as on a day (GET …/arap/msme), each with its MSMED Act s.15 date: the agreed credit period, never more
// than 45 days, or 15 days with none agreed, counted from the bill date (taken as the day of acceptance). due_soon: that date is
// today or later; overdue: it has passed. at_risk: still unpaid and that date falls on or before the financial year's end (31 March),
// so the deduction would wait for the payment under s.43B(h) of the Income-tax Act, 1961 (its counterpart in the 2025 Act to
// confirm). Only micro and small enterprises are covered; a medium one is listed, not at risk; one whose category is not recorded
// is at risk until it is. "Confirm with CA" throughout: whether the vendor is registered, its category, whether it is a trader, and
// what agreement there is.
export async function gaArapMsme(bookId, { asOn }) {
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  const fyEnd = gaArapFyEnd(day);
  const pos = await gaArapPosition(q, bookId, { asOn: day, side: 'payable' });
  const vendors = pos.parties.filter(p => p.msme.is_msme);
  const rows = vendors.flatMap(p => p.bills.map(b => {
    const agreed = Number.isInteger(p.credit_days) ? Math.min(p.credit_days, 45) : 15;
    const msmeDue = gaArapAddDays(b.bill_date, agreed);
    const left = gaArapDaysBetween(day, msmeDue);
    const covered = p.msme.category !== 'medium';
    return {
      ...b, party_ledger_id: p.ledger_id, party_name: p.name, category: p.msme.category, udyam: p.msme.udyam, agreed_days: agreed,
      agreed_source: Number.isInteger(p.credit_days) ? (p.credit_days > 45 ? 'capped_at_45' : 'credit_days') : 'none_agreed',
      msme_due: msmeDue, days_left: left, state: left >= 0 ? 'due_soon' : 'overdue', covered,
      at_risk: covered && msmeDue <= fyEnd,
    };
  })).sort((a, b) => (a.msme_due < b.msme_due ? -1 : a.msme_due > b.msme_due ? 1 : a.id - b.id));
  const sum = list => list.reduce((s, b) => s + b.outstanding_paise, 0);
  return {
    as_on: day, fy_end: fyEnd, bills: rows,
    vendors: vendors.map(p => ({ ledger_id: p.ledger_id, name: p.name, category: p.msme.category, udyam: p.msme.udyam, credit_days: p.credit_days, open_paise: p.open_paise })),
    totals: { due_soon_paise: sum(rows.filter(r => r.state === 'due_soon')), overdue_paise: sum(rows.filter(r => r.state === 'overdue')), at_risk_paise: sum(rows.filter(r => r.at_risk)) },
    confirm: 'Confirm with CA: the vendor’s Udyam registration and category (micro and small only), whether it is a trader, the agreed credit period, and the Income-tax Act 2025 counterpart of s.43B(h).',
  };
}

// ── Interest on overdue bills (master design B61) ────────────────────────────────────────────

// The terms interest is worked out on, for a party: the query's own, else the party's (ga_arap_party_terms), else the book's
// (ga_arap_settings). Rate in percent a year; basis simple or compound; compounding monthly, quarterly or yearly; grace days.
async function gaArapInterestTerms(rd, bookId, ledgerId, asked) {
  const book = await gaArapSettings(rd, bookId);
  const party = ledgerId == null ? null : first(await rd('SELECT * FROM ga_arap_party_terms WHERE ledger_id = $1', [ledgerId]));
  const rate = asked.rate ?? (party?.interest_rate != null ? Number(party.interest_rate) : book.interest_rate);
  return {
    rate: rate == null ? null : String(rate),
    basis: asked.basis ?? party?.interest_basis ?? book.interest_basis,
    compounding: asked.compounding ?? party?.interest_compounding ?? book.interest_compounding,
    grace_days: asked.grace_days ?? party?.interest_grace_days ?? book.interest_grace_days,
    source: asked.rate != null ? 'asked' : party?.interest_rate != null ? 'party' : book.interest_rate != null ? 'book' : null,
  };
}

// The interest each overdue bill has earned as on a day: rows with the days counted (past due, less the grace days) and the interest
// on what the bill still owes; per party totals. `rd` reads (q, or a transaction's qc for the draft).
export async function gaArapInterestRows(rd, bookId, { side, asOn, ledgerId = null, rate = null, basis = null, compounding = null, grace = null }) {
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  const s = gaArapSide(side);
  if (rate != null && rate !== '' && gaArapInterest({ principal_paise: 0, rate, days: 1 }) == null) throw gaBad('The rate is a percentage a year, like 18 or 1.5.', 'rate');
  if (basis != null && basis !== '' && basis !== 'simple' && basis !== 'compound') throw gaBad('basis is simple or compound.', 'basis');
  if (compounding != null && compounding !== '' && !['monthly', 'quarterly', 'yearly'].includes(compounding)) throw gaBad('compounding is monthly, quarterly or yearly.', 'compounding');
  const graceDays = grace == null || grace === '' ? null : Number(grace);
  if (graceDays != null && (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 3650)) throw gaBad('grace is a whole number of days.', 'grace');
  const pos = await gaArapPosition(rd, bookId, { asOn: day, side: s, ledgerId });
  const parties = [];
  for (const p of pos.parties) {
    const overdue = p.bills.filter(b => b.due_date < day);
    if (!overdue.length) continue;
    const terms = await gaArapInterestTerms(rd, bookId, p.ledger_id, {
      rate: rate === '' ? null : rate, basis: basis || null, compounding: compounding || null, grace_days: graceDays,
    });
    const bills = overdue.map(b => {
      const days = Math.max((gaArapDaysBetween(b.due_date, day) ?? 0) - (terms.grace_days ?? 0), 0);
      const interest = terms.rate == null ? null : gaArapInterest({ principal_paise: b.outstanding_paise, rate: terms.rate, days, basis: terms.basis, compounding: terms.compounding });
      return { ...b, interest_days: days, interest_paise: interest };
    });
    parties.push({
      ledger_id: p.ledger_id, name: p.name, terms, bills,
      overdue_paise: bills.reduce((t, b) => t + b.outstanding_paise, 0),
      interest_paise: terms.rate == null ? null : bills.reduce((t, b) => t + (b.interest_paise ?? 0), 0),
    });
  }
  return { as_on: day, side: s, parties, total_paise: parties.reduce((t, p) => t + (p.interest_paise ?? 0), 0) };
}

// Draft the interest as an entry (POST …/arap/interest/draft): { book_id, party_ledger_id, side, as_on, rate, basis, compounding,
// grace_days, ledger_id (the interest ledger), bill_ids (some of the overdue bills, or all), client_key }. Receivable: a debit note
// to the customer (Dr the customer, Cr the interest ledger), which raises a bill for it when it posts. Payable: a journal (Dr the
// interest ledger, Cr the vendor). Through gaCreateTaxedDraft, then the normal submit and approval. Answers { voucher, interest,
// warnings }.
export async function gaArapInterestDraft(qc, oc, input, actor) {
  gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const partyId = gaIdOf(body.party_ledger_id);
  if (partyId == null) throw gaBad('Choose the party.', 'party_ledger_id');
  const ledgerId = gaIdOf(body.ledger_id);
  if (ledgerId == null) throw gaBad('Choose the ledger the interest goes to.', 'ledger_id');
  const side = gaArapSide(body.side);
  const rows = await gaArapInterestRows(qc, bookId, {
    side, asOn: body.as_on, ledgerId: partyId, rate: body.rate ?? null, basis: body.basis ?? null, compounding: body.compounding ?? null,
    grace: body.grace_days ?? null,
  });
  const party = rows.parties[0];
  if (!party) throw gaError(409, 'GA_BAD_INPUT', 'This party has no overdue bills as on that day, so there is no interest to charge.');
  if (party.terms.rate == null) throw gaBad('Give the interest rate: the party and the book have none set.', 'rate');
  const pickIds = Array.isArray(body.bill_ids) && body.bill_ids.length ? new Set(body.bill_ids.map(gaIdOf)) : null;
  const bills = party.bills.filter(b => (pickIds ? pickIds.has(b.id) : true) && b.interest_paise > 0);
  const total = bills.reduce((s, b) => s + b.interest_paise, 0);
  if (total <= 0) throw gaError(409, 'GA_BAD_INPUT', 'The interest on those bills comes to nothing.');
  const ledger = await oc('SELECT id, name FROM ga_ledgers WHERE id = $1 AND book_id = $2 AND active', [ledgerId, bookId]);
  if (!ledger) throw gaError(409, 'GA_WRONG_BOOK', "The interest ledger isn't one of this book's switched-on ledgers.", { field: 'ledger_id' });
  const terms = party.terms;
  const how = `${terms.rate}% a year, ${terms.basis === 'compound' ? `compounded ${terms.compounding}` : 'simple'}${terms.grace_days ? `, after ${terms.grace_days} days' grace` : ''}`;
  const narration = `Interest on overdue bills to ${rows.as_on} at ${how}: ${bills.map(b => `${b.bill_ref} ${inr(b.outstanding_paise)} × ${b.interest_days} days`).join('; ')}`.slice(0, 2000);
  const receivable = side === 'receivable';
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: bookId, voucher_type: receivable ? 'debit_note' : 'journal', voucher_date: rows.as_on, narration, reference: `Interest to ${rows.as_on}`,
    lines: receivable
      ? [{ ledger_id: partyId, debit_paise: total, bill_ref: `INT-${rows.as_on}`, bill_date: rows.as_on, due_date: rows.as_on },
        { ledger_id: ledgerId, credit_paise: total, narration: 'Interest on overdue bills' }]
      : [{ ledger_id: ledgerId, debit_paise: total, narration: 'Interest on overdue bills' },
        { ledger_id: partyId, credit_paise: total, bill_ref: `INT-${rows.as_on}`, bill_date: rows.as_on, due_date: rows.as_on }],
    party_ledger_id: partyId, client_key: body.client_key ?? null,
  }, actor, { source: 'ui' });
  const warnings = receivable
    ? [{ kind: 'gst_on_interest', message: 'Interest for delayed payment is part of the value of the supply under GST (CGST Act s.15(2)(d)): GST may be due on it. Confirm with your CA before posting.' }]
    : [{ kind: 'msme_interest', message: 'Interest payable to a micro or small enterprise under the MSMED Act is not deductible (s.23). Confirm with your CA.' }];
  return { voucher, interest: { total_paise: total, bills, terms }, warnings: [...warnings, ...(voucher.warnings ?? [])] };
}

// ── Payment performance (master design C6) ───────────────────────────────────────────────────

// How each party paid in a period (GET …/arap/performance): the bills its receipts (or our payments) settled in the period, the
// average days from bill to payment and past the due date (weighted by the amount), the share paid on time, and what is overdue now.
export async function gaArapPerformance(bookId, { side, from, to }) {
  const s = gaArapSide(side);
  const end = gaArapDay(to, 'to', plantDateStr());
  const start = gaArapDay(from, 'from', gaArapFyStart(end));
  if (start > end) throw gaBad('The start date comes after the end date.', 'from');
  const rows = await q(
    `WITH RECURSIVE ${gaArapPartyCte('$1', '$2', '$3')}
     SELECT b.ledger_id, l.name, b.id AS bill_id, b.bill_ref, b.bill_date, b.due_date, a.amount, v.voucher_date AS paid_on
       FROM ga_allocations a
       JOIN ga_bills b ON b.id = a.bill_id
       JOIN ga_vouchers v ON v.id = a.voucher_id
       JOIN ga_party p ON p.id = b.ledger_id AND p.side = $4
       JOIN ga_ledgers l ON l.id = b.ledger_id
      WHERE a.book_id = $1 AND a.status = 'active' AND v.voucher_type = $5 AND v.voucher_date >= $6 AND v.voucher_date <= $7
      ORDER BY l.name, v.voucher_date, a.id`,
    [bookId, ...GA_ARAP_PARTY_GROUP_NAMES, s, s === 'receivable' ? 'receipt' : 'payment', start, end]);
  const pos = await gaArapPosition(q, bookId, { asOn: end, side: s });
  const by = new Map();
  for (const r of rows) {
    const p = by.get(r.ledger_id) ?? { ledger_id: r.ledger_id, name: r.name, paid_paise: 0, weighted_days: 0n, weighted_late: 0n, on_time_paise: 0, bills: new Set(), payments: 0 };
    const amount = gaToPaise(r.amount);
    const days = Math.max(gaArapDaysBetween(r.bill_date, r.paid_on) ?? 0, 0);
    const late = Math.max(gaArapDaysBetween(r.due_date ?? r.bill_date, r.paid_on) ?? 0, 0);
    p.paid_paise += amount;
    p.weighted_days += BigInt(amount) * BigInt(days);
    p.weighted_late += BigInt(amount) * BigInt(late);
    if (late === 0) p.on_time_paise += amount;
    p.bills.add(r.bill_id);
    p.payments += 1;
    by.set(r.ledger_id, p);
  }
  const avg = (w, total) => (total > 0 ? Math.round(Number((w * 10n) / BigInt(total))) / 10 : null);
  const now = new Map(pos.parties.map(p => [p.ledger_id, p]));
  const parties = [...by.values()].map(p => {
    const today = now.get(p.ledger_id);
    const overdue = (today?.bills ?? []).filter(b => b.due_date < end);
    return {
      ledger_id: p.ledger_id, name: p.name, bills_paid: p.bills.size, allocations: p.payments, paid_paise: p.paid_paise,
      avg_days_to_pay: avg(p.weighted_days, p.paid_paise), avg_days_late: avg(p.weighted_late, p.paid_paise),
      on_time_pct: p.paid_paise > 0 ? Math.round((p.on_time_paise * 1000) / p.paid_paise) / 10 : null,
      overdue_now_paise: overdue.reduce((t, b) => t + b.outstanding_paise, 0), overdue_now_bills: overdue.length,
    };
  }).sort((a, b) => (b.avg_days_late ?? 0) - (a.avg_days_late ?? 0) || a.name.localeCompare(b.name));
  return { side: s, from: start, to: end, parties };
}

// ── Letters (master design B45, B62, C6) ─────────────────────────────────────────────────────

// The book's letterhead: its name, its billing entity's address, its GSTIN and PAN, and the extras of ga_arap_settings (the Udyam
// number, the bank account printed on invoices — the bank, branch, IFSC and the last four digits only, as General Accounting keeps
// no full account number — the bank details as printed (free text the book types for its invoices, own invoicing design §8.10), the
// terms and the declaration).
export async function gaArapLetterhead(rd, bookId) {
  const book = await gaArapBookOf(rd, bookId);
  const s = await gaArapSettings(rd, bookId);
  const bank = s.invoice_bank_account_id == null ? null : first(await rd(
    `SELECT a.id, a.bank_name, a.branch, a.ifsc, a.account_last4, a.holder, l.name AS ledger_name
       FROM ga_bank_accounts a JOIN ga_ledgers l ON l.id = a.ledger_id WHERE a.id = $1 AND a.book_id = $2`, [s.invoice_bank_account_id, bookId]));
  return {
    name: book.legal_name ?? book.name, book_name: book.name, address: book.address, city: book.city, state: book.state_label,
    state_code: book.state_code, gstin: book.gstin, pan: book.pan, udyam_number: s.udyam_number, msme_category: s.msme_category,
    bank, bank_details_printed: s.bank_details_printed, terms: s.invoice_terms, declaration: s.invoice_declaration,
  };
}

// What a reminder or a balance confirmation says (GET …/arap/letter): the letterhead, the party (its contact from the ERP record it
// is linked to, else its terms), its balance, its overdue and open bills and its money on account as on a day. The screen writes the
// letter and the wa.me / mailto links from it (lib/general-accounting/arap.js); nothing is sent by General Accounting.
export async function gaArapLetter(bookId, ledgerId, { kind, asOn }) {
  if (kind !== 'reminder' && kind !== 'confirmation') throw gaBad('kind is reminder or confirmation.', 'kind');
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  const pos = await gaArapPosition(q, bookId, { asOn: day, ledgerId });
  const party = pos.parties[0];
  if (!party) throw gaError(404, 'GA_NOT_FOUND');
  const erp = party.party_type === 'customer'
    ? first(await q('SELECT to_jsonb(c) AS raw FROM customers c WHERE c.id = $1', [party.party_id]))
    : party.party_type === 'vendor' ? first(await q('SELECT to_jsonb(v) AS raw FROM vendors v WHERE v.id = $1', [party.party_id])) : null;
  const terms = first(await q('SELECT contact_phone, contact_email FROM ga_arap_party_terms WHERE ledger_id = $1', [ledgerId]));
  const digits = value => (typeof value === 'string' ? value.replace(/\D/g, '') : '');
  const erpPhone = digits(erp?.raw?.phone);
  const phone = terms?.contact_phone ?? (erpPhone.length === 10 ? `91${erpPhone}` : erpPhone.length >= 11 ? erpPhone : null);
  const ledgerBalance = first(await q(
    `SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS balance FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE ln.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2`, [ledgerId, day]));
  const overdue = party.bills.filter(b => b.due_date < day);
  return {
    kind, as_on: day, letterhead: await gaArapLetterhead(q, bookId),
    party: { ledger_id: party.ledger_id, name: party.name, gstin: party.gstin, side: party.side, phone, email: terms?.contact_email ?? erp?.raw?.email ?? null,
      contact: erp?.raw?.contact ?? null, city: erp?.raw?.city ?? null },
    balance_paise: gaToPaise(ledgerBalance.balance), open_paise: party.open_paise, on_account_paise: party.on_account_paise,
    overdue_bills: overdue, overdue_paise: overdue.reduce((s, b) => s + b.outstanding_paise, 0), open_bills: party.bills,
  };
}

// ── Settings, party terms, certificates ──────────────────────────────────────────────────────

const GA_SETTINGS_DEFAULT = Object.freeze({
  udyam_number: null, msme_category: null, invoice_bank_account_id: null, invoice_terms: null, invoice_declaration: null, bank_details_printed: null,
  interest_rate: null, interest_basis: 'simple', interest_compounding: 'monthly', interest_grace_days: 0, ageing_buckets: [...GA_ARAP_DEFAULT_BUCKETS],
});

// The book's receivables/payables settings, the defaults where none are saved.
export async function gaArapSettings(rd, bookId) {
  const row = first(await rd('SELECT * FROM ga_arap_settings WHERE book_id = $1', [bookId]));
  if (!row) return { book_id: bookId, ...GA_SETTINGS_DEFAULT, saved: false };
  return {
    book_id: bookId, udyam_number: row.udyam_number, msme_category: row.msme_category, invoice_bank_account_id: row.invoice_bank_account_id,
    invoice_terms: row.invoice_terms, invoice_declaration: row.invoice_declaration, bank_details_printed: row.bank_details_printed ?? null,
    interest_rate: row.interest_rate == null ? null : Number(row.interest_rate), interest_basis: row.interest_basis,
    interest_compounding: row.interest_compounding, interest_grace_days: row.interest_grace_days, ageing_buckets: row.ageing_buckets,
    updated_by: row.updated_by, updated_at: row.updated_at, saved: true,
  };
}

const gaWordOr = (value, allowed, field, what) => {
  if (value == null || value === '') return null;
  if (!allowed.includes(value)) throw gaBad(`${what} is one of ${allowed.join(', ')}.`, field);
  return value;
};
const gaRateOr = (value, field) => {
  if (value == null || value === '') return null;
  return gaRateText(gaRateE4(value, field));
};
const gaDaysOr = (value, field) => {
  if (value == null || value === '') return null;
  if (!Number.isInteger(value) || value < 0 || value > 3650) throw gaBad(`${field} is a whole number of days.`, field);
  return value;
};

// Save the book's settings (PUT …/arap/settings, cap ledger): every field sent replaces the saved one; one left out keeps it.
// Audited with before and after.
export async function gaArapSaveSettings(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const before = await gaArapSettings(qc, bookId);
  const next = { ...before };
  const set = (key, value) => { if (body[key] !== undefined) next[key] = value(body[key]); };
  set('udyam_number', v => {
    const text = gaOptionalText(v, 'udyam_number', 30);
    if (text && !/^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$/.test(text.toUpperCase())) throw gaBad('A Udyam number is written like UDYAM-PB-06-0012345.', 'udyam_number');
    return text ? text.toUpperCase() : null;
  });
  set('msme_category', v => gaWordOr(v, ['micro', 'small', 'medium'], 'msme_category', 'The MSME category'));
  set('invoice_bank_account_id', v => (v == null || v === '' ? null : gaIdOf(v)));
  set('invoice_terms', v => gaOptionalText(v, 'invoice_terms', 2000));
  set('invoice_declaration', v => gaOptionalText(v, 'invoice_declaration', 2000));
  set('bank_details_printed', v => gaOptionalText(v, 'bank_details_printed', 1000));
  set('interest_rate', v => gaRateOr(v, 'interest_rate'));
  set('interest_basis', v => gaWordOr(v, ['simple', 'compound'], 'interest_basis', 'The interest basis') ?? 'simple');
  set('interest_compounding', v => gaWordOr(v, ['monthly', 'quarterly', 'yearly'], 'interest_compounding', 'The compounding') ?? 'monthly');
  set('interest_grace_days', v => gaDaysOr(v, 'interest_grace_days') ?? 0);
  set('ageing_buckets', v => {
    const parsed = gaArapBucketsOf(v);
    if (parsed.problem) throw gaBad(parsed.problem, 'ageing_buckets');
    return parsed.limits;
  });
  if (next.invoice_bank_account_id != null && !(await oc('SELECT id FROM ga_bank_accounts WHERE id = $1 AND book_id = $2', [next.invoice_bank_account_id, bookId]))) {
    throw gaError(409, 'GA_WRONG_BOOK', "That bank account isn't one of this book's.", { field: 'invoice_bank_account_id' });
  }
  await qc(
    `INSERT INTO ga_arap_settings (book_id, udyam_number, msme_category, invoice_bank_account_id, invoice_terms, invoice_declaration, interest_rate,
                                   interest_basis, interest_compounding, interest_grace_days, ageing_buckets, updated_by_id, updated_by, updated_at,
                                   created_by_id, created_by, bank_details_printed)
     VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9, $10, $11::int[], $12, $13, now(), $12, $13, $14)
     ON CONFLICT (book_id) DO UPDATE SET udyam_number = EXCLUDED.udyam_number, msme_category = EXCLUDED.msme_category,
       invoice_bank_account_id = EXCLUDED.invoice_bank_account_id, invoice_terms = EXCLUDED.invoice_terms,
       invoice_declaration = EXCLUDED.invoice_declaration, bank_details_printed = EXCLUDED.bank_details_printed,
       interest_rate = EXCLUDED.interest_rate, interest_basis = EXCLUDED.interest_basis,
       interest_compounding = EXCLUDED.interest_compounding, interest_grace_days = EXCLUDED.interest_grace_days,
       ageing_buckets = EXCLUDED.ageing_buckets, updated_by_id = EXCLUDED.updated_by_id, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [bookId, next.udyam_number, next.msme_category, next.invoice_bank_account_id, next.invoice_terms, next.invoice_declaration,
      next.interest_rate == null ? null : String(next.interest_rate), next.interest_basis, next.interest_compounding, next.interest_grace_days,
      next.ageing_buckets, by.id, by.name, next.bank_details_printed]);
  const after = await gaArapSettings(qc, bookId);
  await gaAudit(qc, { bookId, entity: 'arap_settings', entityId: bookId, action: 'edit', userId: by.id, userName: by.name, before, after });
  return after;
}

// Save a party's terms (PUT …/arap/party-terms, cap ledger): { book_id, ledger_id, interest_rate, interest_basis, interest_compounding,
// interest_grace_days, contact_phone (digits with the country code), contact_email, notes }. Audited.
export async function gaArapSavePartyTerms(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const ledgerId = gaIdOf(body.ledger_id);
  if (ledgerId == null) throw gaBad('Choose the party.', 'ledger_id');
  const side = (await gaArapPartySides(qc, bookId, [ledgerId])).get(ledgerId);
  if (!side) throw gaError(409, 'GA_BAD_INPUT', "That ledger isn't one of this book's parties.", { field: 'ledger_id' });
  const phone = body.contact_phone == null || body.contact_phone === '' ? null : String(body.contact_phone).replace(/\D/g, '');
  if (phone != null && !/^[0-9]{10,15}$/.test(phone)) throw gaBad('A phone is 10 to 15 digits, with the country code (91 for India).', 'contact_phone');
  const email = gaOptionalText(body.contact_email, 'contact_email', 200);
  if (email != null && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) throw gaBad("That isn't an e-mail address.", 'contact_email');
  const row = {
    interest_rate: gaRateOr(body.interest_rate, 'interest_rate'),
    interest_basis: gaWordOr(body.interest_basis, ['simple', 'compound'], 'interest_basis', 'The interest basis'),
    interest_compounding: gaWordOr(body.interest_compounding, ['monthly', 'quarterly', 'yearly'], 'interest_compounding', 'The compounding'),
    interest_grace_days: gaDaysOr(body.interest_grace_days, 'interest_grace_days'),
    contact_phone: phone && phone.length === 10 ? `91${phone}` : phone, contact_email: email, notes: gaOptionalText(body.notes, 'notes', 2000),
  };
  const before = await oc('SELECT * FROM ga_arap_party_terms WHERE ledger_id = $1', [ledgerId]);
  const after = await oc(
    `INSERT INTO ga_arap_party_terms (book_id, ledger_id, interest_rate, interest_basis, interest_compounding, interest_grace_days, contact_phone,
                                      contact_email, notes, created_by_id, created_by)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (ledger_id) DO UPDATE SET interest_rate = EXCLUDED.interest_rate, interest_basis = EXCLUDED.interest_basis,
       interest_compounding = EXCLUDED.interest_compounding, interest_grace_days = EXCLUDED.interest_grace_days,
       contact_phone = EXCLUDED.contact_phone, contact_email = EXCLUDED.contact_email, notes = EXCLUDED.notes,
       updated_by_id = $10, updated_by = $11, updated_at = now()
     RETURNING *`,
    [bookId, ledgerId, row.interest_rate, row.interest_basis, row.interest_compounding, row.interest_grace_days, row.contact_phone, row.contact_email,
      row.notes, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'party_terms', entityId: ledgerId, action: before ? 'edit' : 'create', userId: by.id, userName: by.name, before, after });
  return after;
}

// The book's lower-deduction certificates (GET …/arap/tds-certificates), each with what is left of its limit and whether it is in
// force on a day; one used past its limit says so (two bills drafted against the same headroom both posted).
export async function gaArapCertificateList(bookId, { asOn } = {}) {
  const day = gaArapDay(asOn, 'as_on', plantDateStr());
  return {
    as_on: day,
    certificates: (await gaArapCertificatesOf(q, bookId)).map(c => ({
      ...c, left_paise: Math.max(c.amount_limit_paise - c.consumed_paise, 0), over_paise: Math.max(c.consumed_paise - c.amount_limit_paise, 0),
      in_force: c.active && c.valid_from <= day && c.valid_to >= day,
    })),
  };
}

// A certificate's fields, checked. `was` is the certificate being edited, or null for a new one.
async function gaArapCertificateFields(rd, bookId, body, was) {
  const pick = (key, read) => (body[key] !== undefined ? read(body[key]) : was ? was[key] : read(undefined));
  const ledgerId = pick('ledger_id', v => gaIdOf(v));
  if (ledgerId == null) throw gaBad('Choose the vendor the certificate is for.', 'ledger_id');
  const side = (await gaArapPartySides(rd, bookId, [ledgerId])).get(ledgerId);
  if (side !== 'payable') throw gaError(409, 'GA_BAD_INPUT', "A lower-deduction certificate is a vendor's: choose a vendor's ledger.", { field: 'ledger_id' });
  const ruleKey = pick('rule_key', v => gaOptionalText(v, 'rule_key', 100));
  if (!ruleKey) throw gaBad('Say which TDS rule (section) the certificate is for.', 'rule_key');
  const certNo = pick('certificate_no', v => gaOptionalText(v, 'certificate_no', 50));
  if (!certNo) throw gaBad("Give the certificate's number.", 'certificate_no');
  const rate = body.rate !== undefined ? gaRateText(gaRateE4(body.rate, 'rate')) : was ? String(was.rate) : null;
  if (rate == null) throw gaBad('Give the rate the certificate allows.', 'rate');
  const from = pick('valid_from', v => gaArapDay(v, 'valid_from', null));
  const to = pick('valid_to', v => gaArapDay(v, 'valid_to', null));
  if (!from || !to) throw gaBad('Give the dates the certificate is valid from and to.', from ? 'valid_to' : 'valid_from');
  if (to < from) throw gaBad('The certificate ends before it starts.', 'valid_to');
  const limit = body.amount_limit_paise !== undefined ? body.amount_limit_paise : was ? was.amount_limit_paise : undefined;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', "The certificate's amount limit is a whole number of paise, above zero.", { field: 'amount_limit_paise' });
  const active = body.active !== undefined ? body.active : was ? was.active : true;
  if (typeof active !== 'boolean') throw gaBad('active is true or false.', 'active');
  const notes = body.notes !== undefined ? gaOptionalText(body.notes, 'notes', 2000) : was?.notes ?? null;
  return { ledger_id: ledgerId, rule_key: ruleKey, certificate_no: certNo, rate, valid_from: from, valid_to: to, amount_limit_paise: limit, active, notes };
}

// Add a certificate (POST …/arap/tds-certificates, cap compliance). A number the vendor already has is refused (409 GA_EXISTS).
export async function gaArapCreateCertificate(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const f = await gaArapCertificateFields(qc, bookId, body, null);
  if (await oc('SELECT id FROM ga_tds_certificates WHERE book_id = $1 AND ledger_id = $2 AND lower(certificate_no) = lower($3)', [bookId, f.ledger_id, f.certificate_no])) {
    throw gaError(409, 'GA_EXISTS', `This vendor already has certificate ${f.certificate_no}.`, { field: 'certificate_no' });
  }
  const row = await oc(
    `INSERT INTO ga_tds_certificates (book_id, ledger_id, rule_key, certificate_no, rate, valid_from, valid_to, amount_limit, active, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8::numeric, $9, $10, $11, $12) RETURNING *`,
    [bookId, f.ledger_id, f.rule_key, f.certificate_no, f.rate, f.valid_from, f.valid_to, gaFromPaise(f.amount_limit_paise), f.active, f.notes, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'tds_certificate', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return row;
}

// Edit a certificate (PUT …/arap/tds-certificates/:id, cap compliance): its fields, or switch it off. What it has consumed stays.
export async function gaArapUpdateCertificate(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const certId = gaIdOf(id);
  if (certId == null) throw gaError(404, 'GA_NOT_FOUND');
  const before = await oc('SELECT * FROM ga_tds_certificates WHERE id = $1 FOR UPDATE', [certId]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND');
  const was = { ...before, rate: Number(before.rate), amount_limit_paise: gaToPaise(before.amount_limit) };
  const f = await gaArapCertificateFields(qc, before.book_id, input ?? {}, was);
  if (f.certificate_no.toLowerCase() !== before.certificate_no.toLowerCase()
    && await oc('SELECT id FROM ga_tds_certificates WHERE book_id = $1 AND ledger_id = $2 AND lower(certificate_no) = lower($3) AND id <> $4',
      [before.book_id, f.ledger_id, f.certificate_no, certId])) {
    throw gaError(409, 'GA_EXISTS', `This vendor already has certificate ${f.certificate_no}.`, { field: 'certificate_no' });
  }
  const after = await oc(
    `UPDATE ga_tds_certificates SET ledger_id = $2, rule_key = $3, certificate_no = $4, rate = $5::numeric, valid_from = $6, valid_to = $7,
            amount_limit = $8::numeric, active = $9, notes = $10, updated_by_id = $11, updated_by = $12, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [certId, f.ledger_id, f.rule_key, f.certificate_no, f.rate, f.valid_from, f.valid_to, gaFromPaise(f.amount_limit_paise), f.active, f.notes, by.id, by.name]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'tds_certificate', entityId: certId, action: 'edit', userId: by.id, userName: by.name, before, after });
  return after;
}

// ── Demo data (design §12; local preview only) ───────────────────────────────────────────────

// A fictional GSTIN with a valid shape and check character: the state code, a PAN, the entity number 1, Z, the check character.
export const gaArapDemoGstin = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;

// How far back the demo's spread of dates reaches (gaSeedArapDemo): its first invoice is 160 days before today.
const GA_ARAP_DEMO_REACH = 165;

// A save key that is the same for the same book and step, so a second run of the seed finds its drafts instead of making more.
function gaArapDemoKey(bookId, step) {
  const hex = createHash('sha256').update(`ga-arap-demo:${bookId}:${step}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The invented parties of design §12 and the GSTINs of docs/ga-samples/demo-gstins.txt (the others made with gaArapDemoGstin).
export const GA_ARAP_DEMO_PARTIES = Object.freeze([
  { name: 'Northwind Remedies Pvt Ltd (Demo)', side: 'receivable', gstin: '02AAACN1234Q1ZM', credit_days: 30, credit_limit_paise: 50000000 },
  { name: 'Bluepeak Pharma LLP (Demo)', side: 'receivable', gstin: '03AAKFB5678R1ZQ', credit_days: 45, credit_limit_paise: 15000000 },
  { name: 'Sunvale Foods Pvt Ltd (Demo)', side: 'receivable', state: '03', pan: 'AAHCS2345P', credit_days: 30, credit_limit_paise: 40000000 },
  { name: 'Corala Healthcare (Demo)', side: 'receivable', state: '07', pan: 'AAGFC6789K', credit_days: 60, credit_limit_paise: 30000000 },
  { name: 'Greyleaf Boards Pvt Ltd (Demo)', side: 'payable', gstin: '06AABCG4321T1ZC', credit_days: 30, tags: ['msme:micro'] },
  { name: 'Inkwell Colours (Demo)', side: 'payable', state: '03', pan: 'AAIFI1357L', credit_days: 60, tags: ['msme:small'] },
  { name: 'Brightfoil Industries (Demo)', side: 'payable', state: '06', pan: 'AAECB9753N', credit_days: 45 },
  { name: 'Rapid Roadways Transport (Demo)', side: 'payable', gstin: '03ABQPR2468M1Z1', credit_days: 15, tds_rule_key: 'IN.TDS.393.CONTRACT' },
  { name: 'Meridian & Co, Chartered Accountants (Demo)', side: 'payable', state: '03', pan: 'AAQFM2468D', credit_days: 15, tds_rule_key: 'IN.TDS.393.PROF' },
]);

// Make the receivables/payables demo of the local preview (design §12, the S2 brief), through this slice's own functions so every
// row is a real, audited workflow: the invented customers and vendors as party ledgers (GSTINs, PANs, states, credit terms, MSME
// tags, TDS rules), the tax-role, round-off, sales, purchase, interest and bank ledgers it needs (each found first, by its tax role
// or its name, and made only when missing), then four sales invoices (one inter-state with IGST, the others intra-state with CGST
// and SGST or inter-state), two purchase bills (one with TDS on a contractor), receipts settled Auto and Pick, a part payment, an
// advance, a credit note approved by a second login, and one payment above the approval limit left waiting; then a fifth invoice
// and an MSME vendor's bill, so the ageing and the MSME list have something in each bucket. The GST rates and TDS
// sections come from the ACTIVE rules when the Compliance slice's demo has approved them; where none is active the demo user
// confirms the rate, as a person on the form would. Dates: spread over the year so far, up to `today`, when the book's open months
// reach back far enough (the local preview, whose books begin on 1 April); otherwise all in the book's first open month (a test
// boot whose books begin after today). Entries are made in the order they happened, so each series' numbers follow the dates. A
// second run finds what the first made (fixed save keys) and posts nothing twice. `actors` is { accountant, approver } (or
// { acct, md }), each { id, name, roles }. Answers what it made.
export async function gaSeedArapDemo(qc, oc, { bookId, actors, today = plantDateStr() }) {
  const acct = actors?.accountant ?? actors?.acct;
  const md = actors?.approver ?? actors?.md ?? actors?.owner;
  if (!acct || !md) throw new Error('gaSeedArapDemo needs actors { accountant, approver }');
  const sys = { id: acct.id, name: acct.name };
  const groups = new Map((await qc('SELECT id, name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.name.toLowerCase(), g.id]));
  const group = name => {
    const id = groups.get(name.toLowerCase());
    if (id == null) throw new Error(`gaSeedArapDemo: the book has no group "${name}"`);
    return id;
  };
  const [debtors, creditors] = GA_PARTY_GROUPS;
  const made = { ledgers: [], vouchers: {} };

  // A ledger found by name (or, for a tax role, by its role), else made; its blank tax fields filled in, audited as an edit.
  const ledgerOf = async ({ name, groupName, role = null, fields = {} }) => {
    let row = role ? await oc('SELECT id, name FROM ga_ledgers WHERE book_id = $1 AND tax_role = $2 AND active ORDER BY id LIMIT 1', [bookId, role]) : null;
    if (!row) row = await oc('SELECT id, name FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
    if (!row) {
      row = await gaCreateLedger(qc, oc, { book_id: bookId, group_id: group(groupName), name }, sys);
      made.ledgers.push(name);
    }
    const want = { ...fields, ...(role ? { tax_role: role } : {}) };
    const cols = Object.keys(want);
    if (cols.length) {
      const before = await oc(`SELECT id, ${cols.join(', ')} FROM ga_ledgers WHERE id = $1`, [row.id]);
      const blank = cols.filter(c => before[c] == null || (Array.isArray(before[c]) && before[c].length === 0));
      if (blank.length) {
        const after = await oc(
          `UPDATE ga_ledgers SET ${blank.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING id, ${cols.join(', ')}`,
          [row.id, ...blank.map(c => (c === 'credit_limit' ? gaFromPaise(want[c]) : want[c]))]);
        await gaAudit(qc, { bookId, entity: 'ledger', entityId: row.id, action: 'edit', userId: sys.id, userName: sys.name, source: 'system', before, after });
      }
    }
    return row.id;
  };

  const party = {};
  for (const p of GA_ARAP_DEMO_PARTIES) {
    const gstin = p.gstin ?? gaArapDemoGstin(p.state, p.pan);
    party[p.name] = await ledgerOf({
      name: p.name, groupName: p.side === 'receivable' ? debtors : creditors,
      fields: {
        gstin, pan: gaPanFromGstin(gstin), state_code: gaStateOfGstin(gstin), credit_days: p.credit_days,
        ...(p.credit_limit_paise ? { credit_limit: p.credit_limit_paise } : {}), ...(p.tags ? { tags: p.tags } : {}),
        ...(p.tds_rule_key ? { tds_rule_key: p.tds_rule_key } : {}),
      },
    });
  }
  const L = {
    outCgst: await ledgerOf({ name: 'Output CGST (Demo)', groupName: 'Duties & Taxes', role: 'output_cgst' }),
    outSgst: await ledgerOf({ name: 'Output SGST (Demo)', groupName: 'Duties & Taxes', role: 'output_sgst' }),
    outIgst: await ledgerOf({ name: 'Output IGST (Demo)', groupName: 'Duties & Taxes', role: 'output_igst' }),
    inCgst: await ledgerOf({ name: 'Input CGST (Demo)', groupName: 'Duties & Taxes', role: 'input_cgst' }),
    inSgst: await ledgerOf({ name: 'Input SGST (Demo)', groupName: 'Duties & Taxes', role: 'input_sgst' }),
    inIgst: await ledgerOf({ name: 'Input IGST (Demo)', groupName: 'Duties & Taxes', role: 'input_igst' }),
    rcm: await ledgerOf({ name: 'GST Payable on Reverse Charge (Demo)', groupName: 'Duties & Taxes', role: 'rcm_payable' }),
    tdsPay: await ledgerOf({ name: 'TDS Payable (Demo)', groupName: 'Duties & Taxes', role: 'tds_payable' }),
    tdsRec: await ledgerOf({ name: 'TDS Receivable (Demo)', groupName: 'Loans & Advances (Asset)', role: 'tds_receivable' }),
    tcsPay: await ledgerOf({ name: 'TCS Payable (Demo)', groupName: 'Duties & Taxes', role: 'tcs_payable' }),
    round: await ledgerOf({ name: 'Round Off (Demo)', groupName: 'Indirect Expenses' }),
    sales: await ledgerOf({ name: 'Sales — Printed Cartons (Demo)', groupName: 'Sales Accounts' }),
    returns: await ledgerOf({ name: 'Sales Returns — Cartons (Demo)', groupName: 'Sales Accounts' }),
    board: await ledgerOf({ name: 'Purchase — Board (Demo)', groupName: 'Purchase Accounts' }),
    inks: await ledgerOf({ name: 'Purchase — Inks & Coatings (Demo)', groupName: 'Purchase Accounts' }),
    freight: await ledgerOf({ name: 'Freight Inward (Demo)', groupName: 'Direct Expenses' }),
    interest: await ledgerOf({ name: 'Interest on Delayed Payments (Demo)', groupName: 'Indirect Incomes' }),
    bank: await ledgerOf({ name: 'Demo Bank — Current A/c ••1234', groupName: 'Bank Accounts' }),
  };

  // Dates. The spread (the local preview: its books begin on 1 April) puts each entry `back` days before today, in the order the
  // entries happened, and is used only when every month from GA_ARAP_DEMO_REACH days back to today is open; otherwise each falls `n`
  // days into the book's first open month, as it always has (a test boot whose books begin after today). As on 20 Nov 2026 the
  // spread makes the receivables 105, 70, 45 and 18 days overdue (Bluepeak, Corala, Sunvale, Northwind's second), the board supplier
  // an MSME bill past its 45 days and the ink supplier one inside them, and the transporter's bill just overdue.
  const month = await oc(`SELECT start_date FROM ga_periods WHERE book_id = $1 AND status = 'open' ORDER BY start_date LIMIT 1`, [bookId]);
  if (!month) throw new Error('gaSeedArapDemo: the book has no open month');
  const reach = gaArapAddDays(today, -GA_ARAP_DEMO_REACH);
  const spread = reach >= month.start_date && (await oc(
    `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*)::int AS months FROM ga_periods
      WHERE book_id = $1 AND end_date >= $2 AND start_date <= $3`, [bookId, reach, today]).then(r => r.months > 0 && r.open === r.months));
  const at = (back, n) => (spread ? gaArapAddDays(today, -back) : gaArapAddDays(month.start_date, n));
  const first = at(160, 4);
  const rules = await gaActiveRules(qc, bookId, { date: first });
  const activeKey = key => rules.some(r => r.rule_key === key);
  // The GST rate of a line: the active rule's (sent as no rate at all), else the demo user's confirmed choice.
  const gst = (hsn, rate) => (gaArapGstRuleFor(rules, hsn, first) ? {} : { gst_rate: rate, rate_confirmed: true });

  const entry = async (step, kind, form, who = acct) => {
    const out = await gaArapCreateEntry(qc, oc, { book_id: bookId, kind, form, client_key: gaArapDemoKey(bookId, step) }, who);
    made.vouchers[step] = out.voucher.id;
    return out.voucher;
  };
  const post = async (voucher, who = acct, approver = null) => {
    const v = await oc('SELECT id, status FROM ga_vouchers WHERE id = $1', [voucher.id]);
    if (v.status === 'draft') {
      const sent = await gaSubmitVoucher(qc, oc, v.id, who);
      if (sent.status === 'submitted' && approver) return gaApproveVoucher(qc, oc, v.id, approver);
      return sent;
    }
    return v;
  };
  const carton = (qty, rate, desc) => ({ ledger_id: L.sales, description: desc, hsn_sac: '48192010', qty, unit: 'pcs', rate, ...gst('48192010', '5') });
  const billOf = async voucher => oc('SELECT id FROM ga_bills WHERE voucher_id = $1 ORDER BY id LIMIT 1', [voucher.id]);

  // In the order they happened. Northwind's first invoice, paid late in full (Auto, its TDS deducted); Bluepeak's, part paid (Pick);
  // Corala's, with a credit note the accountant raises and an Approver approves.
  const inv1 = await post(await entry('inv1', 'sales_invoice', {
    party_ledger_id: party['Northwind Remedies Pvt Ltd (Demo)'], date: at(160, 4), narration: 'Printed cartons, PO NW-DEMO-118 (Demo)',
    lines: [carton('25000', '2.35', 'Mono carton 4-colour + aqueous coat (Demo)'), carton('12000', '1.4', 'Outer shipper (Demo)')],
  }));
  const inv2 = await post(await entry('inv2', 'sales_invoice', {
    party_ledger_id: party['Bluepeak Pharma LLP (Demo)'], date: at(150, 6), narration: 'Cartons, PO BP-DEMO-77 (Demo)',
    lines: [carton('40000', '1.85', 'Pharma carton with braille (Demo)')],
  }));
  const inv4 = await post(await entry('inv4', 'sales_invoice', {
    party_ledger_id: party['Corala Healthcare (Demo)'], date: at(130, 9), narration: 'Healthcare cartons (Demo)',
    lines: [carton('18000', '2.5', 'Carton with foil and emboss (Demo)')],
  }));
  const inv1Total = (await oc('SELECT total FROM ga_vouchers WHERE id = $1', [inv1.id])).total;
  const r1 = await post(await entry('r1', 'receipt', {
    party_ledger_id: party['Northwind Remedies Pvt Ltd (Demo)'], date: at(122, 20), bank_ledger_id: L.bank,
    amount_paise: gaToPaise(inv1Total) - 7555, tds_paise: 7555, tds_base_paise: 7555000, tds_section: '393(1) 8(ii)', tds_rule_key: 'IN.TDS.393.GOODS',
    settlement: { mode: 'auto' }, instrument: { kind: 'neft', number: 'NEFT-DEMO-0091' },
  }));
  const cn = await post(await entry('cn1', 'credit_note', {
    party_ledger_id: party['Corala Healthcare (Demo)'], date: at(118, 16), against_voucher_id: inv4.id, narration: '600 cartons returned, print fault (Demo)',
    lines: [{ ledger_id: L.returns, description: 'Carton with foil and emboss — returned (Demo)', hsn_sac: '48192010', qty: '600', unit: 'pcs', rate: '2.5', ...gst('48192010', '5') }],
  }), acct, md);
  const inv2Bill = await billOf(inv2);
  const r2 = await post(await entry('r2', 'receipt', {
    party_ledger_id: party['Bluepeak Pharma LLP (Demo)'], date: at(95, 22), bank_ledger_id: L.bank, amount_paise: 5000000,
    settlement: { mode: 'pick', bills: inv2Bill ? [{ bill_id: inv2Bill.id, amount_paise: 5000000 }] : [] }, instrument: { kind: 'cheque', number: '004512' },
  }));

  // The board supplier's bill (inter-state, IGST; an MSME), an advance from Sunvale and then its invoice, a part payment of the board.
  const bill1 = await post(await entry('bill1', 'purchase_bill', {
    party_ledger_id: party['Greyleaf Boards Pvt Ltd (Demo)'], date: at(80, 3), bill_ref: 'GB/DEMO/2207', bill_date: at(81, 2),
    narration: 'Board for the month\'s runs (Demo)',
    lines: [{ ledger_id: L.board, description: 'Coated duplex board 300 gsm (Demo)', hsn_sac: '48109200', qty: '18500', unit: 'kg', rate: '10', itc: 'eligible', ...gst('48109200', '18') }],
  }));
  const r3 = await post(await entry('r3', 'receipt', {
    party_ledger_id: party['Sunvale Foods Pvt Ltd (Demo)'], date: at(79, 5), bank_ledger_id: L.bank, amount_paise: 2500000,
    settlement: { mode: 'advance' }, narration: 'Advance against the next order (Demo)', instrument: { kind: 'upi', number: 'UPI-DEMO-55' },
  }));
  const inv3 = await post(await entry('inv3', 'sales_invoice', {
    party_ledger_id: party['Sunvale Foods Pvt Ltd (Demo)'], date: at(75, 8), narration: 'Food cartons (Demo)',
    lines: [carton('60000', '1.95', 'Food-grade carton (Demo)')],
  }));
  const bill1Bill = await billOf(bill1);
  const p1 = await post(await entry('p1', 'payment', {
    party_ledger_id: party['Greyleaf Boards Pvt Ltd (Demo)'], date: at(62, 18), bank_ledger_id: L.bank, amount_paise: 6000000,
    settlement: { mode: 'pick', bills: bill1Bill ? [{ bill_id: bill1Bill.id, amount_paise: 6000000 }] : [] }, instrument: { kind: 'rtgs', number: 'RTGS-DEMO-31' },
  }));

  // Northwind's second invoice (inter-state, IGST), the ink supplier's bill (an MSME, intra-state), the transporter's (a contractor:
  // TDS, and GST under reverse charge).
  const inv5 = await post(await entry('inv5', 'sales_invoice', {
    party_ledger_id: party['Northwind Remedies Pvt Ltd (Demo)'], date: at(48, 12), narration: 'Printed cartons, PO NW-DEMO-131 (Demo)',
    lines: [carton('20000', '2.1', 'Mono carton, reprint (Demo)')],
  }));
  const bill3 = await post(await entry('bill3', 'purchase_bill', {
    party_ledger_id: party['Inkwell Colours (Demo)'], date: at(30, 14), bill_ref: 'IC/DEMO/0912', bill_date: at(31, 13),
    narration: 'Process inks and coating (Demo)',
    lines: [{ ledger_id: L.inks, description: 'Process inks CMYK and aqueous coating (Demo)', hsn_sac: '32151990', qty: '120', unit: 'kg', rate: '450', itc: 'eligible', ...gst('32151990', '18') }],
  }));
  const tdsRule = activeKey('IN.TDS.393.CONTRACT') ? {} : { rate: '1', rate_confirmed: true };
  const bill2 = await post(await entry('bill2', 'purchase_bill', {
    party_ledger_id: party['Rapid Roadways Transport (Demo)'], date: at(24, 10), bill_ref: 'RRT/DEMO/045', bill_date: at(24, 10),
    narration: 'Freight, the month\'s dispatches (Demo)', reverse_charge: true,
    lines: [{ ledger_id: L.freight, description: 'Goods transport, 14 trips (Demo)', hsn_sac: '996511', amount_paise: 4200000, itc: 'eligible', ...gst('996511', '5') }],
    tds: { apply: true, ...tdsRule },
  }));

  // A payment above the approval limit, left waiting for an Approver.
  const p2 = await post(await entry('p2', 'payment', {
    party_ledger_id: party['Greyleaf Boards Pvt Ltd (Demo)'], date: at(1, 25), bank_ledger_id: L.bank, amount_paise: 12500000,
    settlement: { mode: 'auto' }, narration: 'Balance of GB/DEMO/2207 and an advance for the next board order (Demo)', instrument: { kind: 'rtgs', number: 'RTGS-DEMO-44' },
  }));

  // Own invoicing (design 2026-11-21 own invoicing; plan 2026-11-23 Task 23), last, so the entries above keep their numbers and months: through
  // the screens' own functions, on the ERP seed's own products (read, never written). The cartons' HSN, unit and UQC by kind; the posting
  // rules (a sale to the carton sales ledger, a return to its returns ledger); freight outward, whose GST follows the goods; Northwind's head
  // office and its plant; its PO for two cartons, billed in part from the order with freight and transport, shipped to the plant; and a
  // value-only credit note on that invoice (a rate agreed lower after the bill). Each is made once: a second run finds it.
  const trade = await gaSeedTradeDemo(qc, oc, { bookId, sys, acct, md, nw: party['Northwind Remedies Pvt Ltd (Demo)'], L, at, gst, entry, post, ledgerOf });

  return {
    ledgers: made.ledgers, vouchers: made.vouchers, spread,
    posted: [inv1, inv2, inv3, inv4, bill1, bill2, r1, r2, r3, cn, p1].map(v => v.id), more: [inv5, bill3].map(v => v.id),
    waiting: p2.status === 'submitted' ? p2.id : null,
    parties: party, accounts: L, trade,
  };
}

// The own-invoicing part of the demo (gaSeedArapDemo's last step). Null when the ERP holds fewer than two active products to bill.
async function gaSeedTradeDemo(qc, oc, { bookId, sys, acct, md, nw, L, at, gst, entry, post, ledgerOf }) {
  const products = await qc(`SELECT id, COALESCE(btrim(product_type), '') AS kind FROM products WHERE active <> 0 ORDER BY id LIMIT 2`);
  if (products.length < 2) return null;
  const { gaCreateLedgerRule, gaCreatePartyAddress, gaSaveItemDefault, gaSetFollowsGoods } = await import('./ga-trade-masters.js');
  const { gaCreateOrder } = await import('./ga-sales-orders.js');
  for (const kind of new Set(products.map(p => p.kind))) {
    if (!(await oc(`SELECT id FROM ga_item_defaults WHERE book_id = $1 AND item_source = 'product' AND item_kind = $2`, [bookId, kind]))) {
      await gaSaveItemDefault(qc, oc, { book_id: bookId, item_source: 'product', item_kind: kind, hsn_sac: '48192010', unit: 'pcs', uqc: 'NOS' }, sys);
    }
  }
  for (const [purpose, ledgerId] of [['sales', L.sales], ['sales_return', L.returns]]) {
    if (!(await oc('SELECT id FROM ga_item_ledger_rules WHERE book_id = $1 AND purpose = $2 AND supply IS NULL AND gst_rate IS NULL AND active', [bookId, purpose]))) {
      await gaCreateLedgerRule(qc, oc, { book_id: bookId, purpose, supply: null, gst_rate: null, ledger_id: ledgerId, notes: 'Every carton line (Demo)' }, sys);
    }
  }
  const freightOut = await ledgerOf({ name: 'Freight Outward (Demo)', groupName: 'Indirect Incomes' });
  if (!(await oc('SELECT gst_follows_goods FROM ga_ledgers WHERE id = $1', [freightOut])).gst_follows_goods) {
    await gaSetFollowsGoods(qc, oc, { book_id: bookId, ledger_id: freightOut, on: true }, sys);
  }
  if (!(await oc('SELECT id FROM ga_party_addresses WHERE ledger_id = $1 LIMIT 1', [nw]))) {
    await gaCreatePartyAddress(qc, oc, { book_id: bookId, ledger_id: nw, label: 'Head office', line1: 'Plot 12, Demo Industrial Area', place: 'Baddi', pin: '173205',
      default_billing: true }, sys);
    await gaCreatePartyAddress(qc, oc, { book_id: bookId, ledger_id: nw, label: 'Plant 2', print_name: 'Northwind Remedies Pvt Ltd, Plant 2 (Demo)',
      line1: 'Khasra 41, Demo Road', place: 'Nalagarh', pin: '174101', default_shipping: true }, sys);
  }
  const addresses = await qc('SELECT * FROM ga_party_addresses WHERE ledger_id = $1 ORDER BY id', [nw]);
  const head = addresses.find(a => a.default_billing) ?? addresses[0];
  const plant = addresses.find(a => a.default_shipping && a.id !== head.id) ?? null;
  const copy = a => (a ? { address_id: a.id, name: a.print_name ?? null, line1: a.line1, line2: a.line2, place: a.place, pin: a.pin, state_code: a.state_code, gstin: a.gstin } : null);

  const orderNo = 'NW-DEMO-PO-140';
  const orderDate = at(12, 20);
  let order = await oc('SELECT id FROM ga_sales_orders WHERE book_id = $1 AND party_ledger_id = $2 AND order_no = $3', [bookId, nw, orderNo]);
  if (!order) {
    order = (await gaCreateOrder(qc, oc, {
      book_id: bookId, party_ledger_id: nw, order_no: orderNo, order_date: orderDate, due_date: gaArapAddDays(orderDate, 30), our_ref: 'Q-DEMO-0140',
      payment_terms: '30 days from the invoice',
      lines: [{ item: { source: 'product', id: products[0].id }, qty: '30000', rate: '2.40' }, { item: { source: 'product', id: products[1].id }, qty: '20000', rate: '1.95' }],
    }, sys)).order.order;
  }
  const [l1, l2] = await qc('SELECT id, item_source, item_id FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY line_no', [order.id]);
  const date = at(5, 26);
  const invoice = await post(await entry('tinv1', 'sales_invoice', {
    party_ledger_id: nw, date, narration: `Cartons against PO ${orderNo}, the first lot (Demo)`, bill_to: copy(head), ship_to: copy(plant),
    details: { dispatched_through: 'Rapid Roadways Transport (Demo)', transport_mode: 'road', vehicle_no: 'HP12DM4321', lr_no: 'LR-DEMO-301', lr_date: date,
      distance_km: 85, destination: 'Nalagarh', payment_terms: '30 days from the invoice' },
    lines: [
      { item: { source: l1.item_source, id: l1.item_id }, qty: '18000', rate: '2.40', order_line_id: l1.id, ...gst('48192010', '5') },
      { item: { source: l2.item_source, id: l2.item_id }, qty: '12000', rate: '1.95', order_line_id: l2.id, ...gst('48192010', '5') },
      { ledger_id: freightOut, description: 'Freight outward (Demo)', hsn_sac: '996791', amount_paise: 250000 },
    ],
  }), acct, md);
  const [row1] = await qc('SELECT id, item_source, item_id FROM ga_arap_lines WHERE voucher_id = $1 ORDER BY line_no LIMIT 1', [invoice.id]);
  const note = await post(await entry('tcn1', 'credit_note', {
    party_ledger_id: nw, date: at(2, 27), against_voucher_id: invoice.id, narration: 'Rate agreed lower on the first lot, 5 paise a carton (Demo)',
    lines: [{ item: { source: row1.item_source, id: row1.item_id }, amount_paise: 90000, against_line_id: row1.id, ...gst('48192010', '5') }],
  }), acct, md);
  return { order: order.id, invoice: invoice.id, credit_note: note.id };
}

export { GA_ARAP_ITEM_KINDS };
