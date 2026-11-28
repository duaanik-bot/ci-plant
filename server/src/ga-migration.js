// General Accounting — migration from Tally and spreadsheets (design 2026-11-20 §8.8; master design rows A "Migration", B53, C1): masters
// (groups, ledgers with GSTIN, PAN, state and opening balance, voucher types) and vouchers (the Day Book with its bill allocations and
// GUIDs), from Tally's XML or from the two spreadsheet templates, through one path:
//
//   upload → mapping → validation → duplicates → dry run → error report → commit → reconciliation
//
//   upload      the browser reads the file (lib/general-accounting/tally-xml.js, components/general-accounting/intake/sheet.js) and
//               sends its rows; gaMigCreateImport stages them (ga_imports purpose 'masters' or 'vouchers', ga_import_masters,
//               ga_import_vouchers) and checks them at once
//   mapping     every Tally voucher type to a General Accounting type (or Skip), every ledger name to a ledger (or "create under
//               <group>"), every Tally group to a group: proposed from the book's saved maps (ga_import_maps), the ledgers' Tally names
//               and names, and Tally's own words; the person's choices are kept on the import and remembered for the book
//   validation  each voucher balanced, its ledgers known or to be made, its date inside the books and in a month that takes it, its
//               type's shape; each master's parent found, its GSTIN, PAN and state checked
//   duplicates  a GUID twice in the file, a GUID already in the books (a live voucher of source 'tally' or 'sheet'), the same type,
//               number and date imported before, and (a warning) a voucher of the same type, date and reference entered by hand
//   dry run     counts and totals by type and by ledger of what a commit would bring in, and the ledgers and groups it would make
//   commit      masters through ga-masters.js (gaCreateGroup, gaCreateLedger); vouchers through gaCreateTaxedDraft with source_type
//               'tally' or 'sheet' and source_key (the GUID), then gaSubmitVoucher in the committing person's name — who holds the
//               approve capability, so each one posts (self-approved where the book's rule asks for an Approver), with every lock, month
//               and audit row of the normal path. One voucher a transaction, oldest first (gaMigCommitRow): a refusal marks that row
//               with its sentence and the rest go on. Idempotent: a row imported stays imported, and gaCreateTaxedDraft finds a voucher
//               already live for its source and answers it, so a second commit posts nothing twice.
//   reconcile   voucher counts by type, file against books, and each ledger's Dr and Cr in the file against what is in the books from
//               this import, with every difference listed and why
//
// Bill allocations (Tally's New Ref, Agst Ref, Advance, On Account) ride on the voucher lines: a party line is split by its allocations,
// each part carrying its bill's ref (and a New Ref its due date), so the receivables and payables post hooks (ga-post-hooks.js) raise the
// bills; an Agst Ref becomes the voucher's allocation plan { mode: 'pick', bills: [{ bill_id, amount_paise }] } with the bill found in
// the books when the voucher is committed (vouchers are committed oldest first, so an invoice's bill is there before its receipt). The
// allocations' Tally types stay on the staged row (ga_import_vouchers.lines[].bills[].type).
//
// GST and TDS rows (ga_voucher_taxes, the conventions the Compliance slice's returns read, ga-arap-build.js's header): an imported sales,
// purchase, credit or debit note voucher whose lines use GST ledgers (by the ledger's tax role, or its name) gets ONE GST row: the taxable
// value (its item lines), the rate worked out from the tax over it, CGST/SGST/IGST, party_gstin, place_of_supply, supply_type, and on a
// purchase itc_eligibility 'eligible' and reverse_charge false; a voucher with a TDS ledger gets a TDS row (rule_key from the party's
// ledger, party_pan, deductee_kind, rate, taxable_value, withheld). Every figure positive. A Tally Day Book carries no HSN, so these rows
// carry none: the dry run says so ("Confirm with your CA before filing from imported entries").
//
// Opening balances in a masters file are Tally's openings as at its own books' start. They are staged, shown, and on request handed to
// Setup › Opening Balances as an opening import (gaMigSendOpenings → ga-import.js gaCreateImport), where they tie out and become the
// Opening voucher; the opening import itself is untouched.
//
// The writes take the `qc` / `oc` of the transaction their route opened and nothing else (the pool is one client on Vercel). Every
// write is audited: the import's own (entity 'import': upload, map, check, commit, discard, openings), with source 'import'; the groups,
// ledgers and vouchers a commit makes write their own rows where they are made (the voucher's create row with source 'import').

import { createHash } from 'node:crypto';
import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { GA_PARTY_GROUPS } from './ga-groups.js';
import { gaCreateImport, gaImportBookOf, gaNormName, gaProposeMatches } from './ga-import.js';
import { GA_NAME_MAX, gaCreateGroup, gaCreateLedger, gaIdOf, gaOptionalText } from './ga-masters.js';
import { GA_VOUCHER_TYPES, gaBalanceProblem, gaCan, gaShapeProblem } from './ga-rules.js';
import {
  GA_IN_STATES, gaDeducteeKind, gaGstinProblem, gaIsInStateCode, gaPanFromGstin, gaPanProblem, gaStateOfGstin, gaTaxId,
} from './ga-tax-in.js';
import { gaCreateTaxedDraft, gaGroupKinds, gaSubmitVoucher } from './ga-vouchers.js';
import { gaMigCheckItem, gaMigUseUnchecked, gaMigWriteUnchecked } from './ga-mig-items.js';
import {
  gaMigCheckOrder, gaMigCommitOrder, gaMigOrderContext, gaMigOrderGroups, gaMigOrderLineFor, gaMigOrderReconciliation, gaMigOrderRow, gaMigOrderRows, gaMigOrderStage,
} from './ga-mig-orders.js';
import { gaMigAccountsOf, gaMigFormOf, gaMigSameAccounts } from './ga-mig-forms.js';
import { gaMigItemChoicesOf, gaMigItemKeysOf, gaMigItemTarget, gaMigUnitUqcOf } from './ga-mig-items.js';
import { gaArapBuildAsInTally, gaArapCreateEntry } from './ga-arap.js';
import { gaArapPartySides } from './ga-post-hooks.js';
import { gaRecordTallyDocs } from './ga-gst-docs.js';
import { plantDateStr } from './plant-calendar.js';
import { gaArapFyStart } from '../../client/src/lib/general-accounting/arap.js';
import { gaDocNoOf } from '../../client/src/lib/general-accounting/compliance.js';
import { GA_GST_NUMBER_MAX, gaGstNumberOk } from '../../client/src/lib/general-accounting/core.js';
import { gaDayBefore, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_TALLY_BILL_TYPES } from '../../client/src/lib/general-accounting/tally-xml.js';

// ── Limits and words ─────────────────────────────────────────────────────────────────────────

export const GA_MIG_MAX = Object.freeze({
  vouchers: 20000, groups: 5000, ledgers: 20000, voucher_types: 2000, lines: 500, bills: 200, problems: 200,
  // the items import (design 2026-11-27 §8.5), and a voucher's item lines
  stock_items: 20000, stock_groups: 5000, units: 2000, inventory: 500,
});
const GA_MIG_VOUCHER_LINES = 200;          // what gaCreateTaxedDraft takes (gaCleanLines): a voucher's lines once its bills are split
const GA_MIG_BATCH = 100;                  // rows a commit request works through at most
const GA_MIG_BATCH_MS = 8000;              // and for at most this long: the browser asks again for the rest
const GA_SOURCES = ['tally', 'sheet'];
const GA_PURPOSES = ['masters', 'vouchers', 'items', 'orders'];
export const GA_MIG_TYPES = Object.freeze(['journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'credit_note', 'debit_note']);
const GA_TYPE_LABEL = type => (type === 'skip' ? 'Skip' : GA_VOUCHER_TYPES[type]?.label ?? type);
const GA_IMPORT_COLS = 'id, book_id, purpose, as_at, status, file_names, uploaded_by, uploaded_at, summary';
const GA_GST_ROLES = ['output_cgst', 'output_sgst', 'output_igst', 'input_cgst', 'input_sgst', 'input_igst'];
// The voucher types a Tally entry comes through the bill form as (design 2026-11-27 §8.8): sales, credit notes, purchases, debit notes.
const GA_FORM_TYPES = ['sales', 'credit_note', 'purchase', 'debit_note'];

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// The purpose of an import of this slice: 'masters', 'vouchers', 'items' or 'orders'. Anything else is no import of this slice (an
// opening import is Setup's): a 404. Every branch on the purpose has a case for each.
export function gaMigPurpose(imp) {
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) throw gaMissing();
  return imp.purpose;
}
// The table an import's rows are staged in.
const gaRowsTable = imp => {
  switch (gaMigPurpose(imp)) {
    case 'vouchers': return 'ga_import_vouchers';
    case 'items': return 'ga_import_items';
    case 'orders': return 'ga_import_orders';
    default: return 'ga_import_masters';
  }
};
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const inr = p => gaFormatINR(p);
const drcr = p => gaFormatINR(p, { drcr: true });
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? word : many}`;
const sha = text => createHash('sha256').update(text).digest('hex');
const problem = (level, code, message, extra = {}) => ({ level, code, message, ...extra });

// Who is acting. A write with nobody to blame is a bug in the caller.
function gaActing(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A migration write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}

// ── Tally's words ────────────────────────────────────────────────────────────────────────────

// What a Tally voucher type is in General Accounting, from its name: [pattern, type or 'skip', why]. A type of the user's own ("Sales
// GST", "Bank Payment") is read by the words in it; Tally's non-accounting types are skipped with the reason. The person confirms.
const GA_TYPE_WORDS = Object.freeze([
  [/\b(sales?|purchase)\s+(order|quotation|enquiry)\b/, 'skip', 'an order books nothing: it lives in the ERP (Orders, Purchase orders)'],
  [/\b(delivery|receipt)\s+note\b|\bmaterial\s+(in|out)\b|\bjob\s*work\b/, 'skip', 'a goods note books nothing: dispatches and GRNs are the ERP\'s'],
  [/\brejections?\b/, 'skip', 'a rejection note books nothing: QC is the ERP\'s'],
  [/\bstock\s+journal\b|\bphysical\s+stock\b|\bmanufactur/, 'skip', 'stock vouchers are the ERP\'s (warehouse and production)'],
  [/\battendance\b|\bpayroll\b/, 'skip', 'payroll posts from HR & Payroll (Integrations); map it to Journal to bring Tally\'s entries over instead'],
  [/\bmemo(randum)?\b|\breversing\s+journal\b|\boptional\b/, 'skip', 'a memorandum or reversing journal is not in the books'],
  [/\bsales?\s+return\b|\bcredit\s+note\b/, 'credit_note', null],
  [/\bpurchase\s+return\b|\bdebit\s+note\b/, 'debit_note', null],
  [/\bsales?\b|\binvoice\b/, 'sales', null],
  [/\bpurchase\b/, 'purchase', null],
  [/\breceipt\b/, 'receipt', null],
  [/\bpayment\b/, 'payment', null],
  [/\bcontra\b/, 'contra', null],
  [/\bjournal\b|\bjv\b/, 'journal', null],
]);
export function gaMigTypeOfName(name) {
  const key = gaNormName(name);
  if (!key) return null;
  for (const [re, type, why] of GA_TYPE_WORDS) if (re.test(key)) return { type, why };
  if (GA_MIG_TYPES.includes(key.replace(/\s+/g, '_'))) return { type: key.replace(/\s+/g, '_'), why: null };
  return null;
}

// Tally's GST registration types, as the ledger master spells them (ga-masters.js / planning.js GA_GST_REGISTRATIONS).
const GA_REGISTRATION_OF = Object.freeze({
  regular: 'regular', composition: 'composition', unregistered: 'unregistered', consumer: 'consumer', overseas: 'overseas',
  'regular - sez': 'sez', sez: 'sez', 'sez unit': 'sez', 'deemed export': 'deemed_export', 'unregistered/consumer': 'unregistered',
});
export const gaMigRegistrationOf = text => {
  const key = gaNormName(text);
  return has(GA_REGISTRATION_OF, key) ? GA_REGISTRATION_OF[key] : null;
};

// A state as a ledger names it (its name, or its two-digit code) to the GST code, or null. '&' reads as 'and'; Andhra Pradesh is
// today's (37), and New Delhi is Delhi.
const GA_STATE_BY_NAME = new Map([
  ...Object.entries(GA_IN_STATES).map(([code, name]) => [gaNormName(name), code]),
  ['andhra pradesh', '37'], ['new delhi', '07'], ['nct of delhi', '07'],
]);
export function gaMigStateCode(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (/^[0-9]{2}$/.test(raw)) return gaIsInStateCode(raw) ? raw : null;
  const key = gaNormName(raw.replace(/&/g, ' and '));
  if (!key) return null;
  return GA_STATE_BY_NAME.get(key) ?? null;
}

// A ledger's tax role, from what Tally says of it (TAXTYPE, GSTDUTYHEAD) and its name: output or input CGST, SGST, IGST, TDS payable
// or receivable, or null. Input and output are told apart by the name ("Input IGST", "Output CGST"); a GST ledger named for neither
// gets none (Tally lets one IGST ledger take both, which General Accounting keeps apart).
export function gaMigTaxRoleOf({ name, tax_type: taxType, gst_duty_head: head } = {}) {
  const n = gaNormName(name);
  const h = gaNormName(head);
  const tax = gaNormName(taxType);
  const duty = /\bigst\b|integrated/.test(n) || /integrated/.test(h) ? 'igst'
    : /\bcgst\b|central\s+tax/.test(n) || /central/.test(h) ? 'cgst'
      : /\b(sgst|utgst)\b|state\s+tax|\but\s+tax\b/.test(n) || /state|union/.test(h) ? 'sgst' : null;
  if (duty && (tax === '' || tax === 'gst')) {
    if (/\b(input|itc|in)\b/.test(n)) return `input_${duty}`;
    if (/\b(output|out)\b/.test(n)) return `output_${duty}`;
    return null;
  }
  if (/\btds\b/.test(n) || tax === 'tds') return /receivable|deducted\s+by|recoverable|advance/.test(n) ? 'tds_receivable' : 'tds_payable';
  if (/\btcs\b/.test(n) || tax === 'tcs') return /receivable|collected\s+by|paid/.test(n) ? 'tcs_receivable' : 'tcs_payable';
  return null;
}
// The groups that hold tax ledgers: Duties & Taxes and every group beneath it, as ids. A tax ledger is filed there (Tally asks it of a
// GST or TDS ledger), so only a ledger there has its tax guessed from its name: a sales or purchase account named for a tax ("SALES
// IGST", "PURCHASE LGST", as Tally books split sales by the tax they carry) is an item line, never a tax. `groups` are { id, parent_id,
// name }. PURE.
export function gaMigDutiesIds(groups) {
  const list = [...(groups ?? [])];
  const isDuties = g => ['duties & taxes', 'duties and taxes'].includes(gaNormName(g?.name));
  const byId = new Map(list.map(g => [g.id, g]));
  const out = new Set();
  for (const g of list) {
    for (let at = g, hops = 0; at && hops < 50; at = byId.get(at.parent_id), hops += 1) {
      if (isDuties(at)) { out.add(g.id); break; }
    }
  }
  return out;
}
// A round-off ledger as Tally's books name it (Round Off, Rounding Off, Rounded off A/c): the same words the reader balances a voucher on.
const GA_MIG_ROUND_OFF = /\bround(?:ed|ing)?[\s_-]*off\b/i;
// The GST head a ledger's name says ('cgst', 'sgst', 'igst'), or null: the words a tax ledger's name is read by.
export function gaMigDutyOfName(name) {
  const n = gaNormName(name);
  return /\bigst\b|integrated/.test(n) ? 'igst' : /\bcgst\b|central\s+tax/.test(n) ? 'cgst' : /\b(sgst|utgst)\b|state\s+tax/.test(n) ? 'sgst' : null;
}
// Tally's single GST ledger (design 2026-11-27 §8.8, R16; PURE): filed under Duties & Taxes (`in_duties`), naming a head but no direction
// ("CGST", not "Input CGST"). Answers the head, or null.
export function gaMigIsSingleGst(ledger) {
  if (!ledger?.in_duties || gaMigTaxRoleOf({ name: ledger.name })) return null;
  return gaMigDutyOfName(ledger.name);
}
// The head a masters import splits a ledger on: a single GST ledger whose head has no active input ledger in the book yet (`inputRoles`, the
// book's active input roles). A head that has one is left as it is.
export function gaMigSplitHead(ledger, { inputRoles = new Set() } = {}) {
  const head = gaMigIsSingleGst(ledger);
  return head && !inputRoles.has(`input_${head}`) ? head : null;
}
const gaRoleFromName = (name, voucherType) => {
  const role = gaMigTaxRoleOf({ name });
  if (role) return role;
  const duty = gaMigDutyOfName(name);
  if (!duty) return null;
  const outward = voucherType === 'sales' || voucherType === 'credit_note';
  return `${outward ? 'output' : 'input'}_${duty}`;
};

// ── The upload, checked (PURE) ───────────────────────────────────────────────────────────────

const text = (value, field, max) => gaOptionalText(value == null ? null : (typeof value === 'number' ? String(value) : value), field, max) ?? '';
const nameOf = (value, field) => {
  const t = text(value, field, GA_NAME_MAX).replace(/\s+/g, ' ');
  if (/[\u0000-\u001f\u007f]/.test(t)) throw gaBad("A name has a character that can't be used.", field);
  return t;
};
const listOf = (value, field, max, what) => {
  if (value == null) return [];
  if (!Array.isArray(value)) throw gaBad(`${what} must be a list.`, field);
  if (value.length > max) throw gaBad(`${what} has ${value.length.toLocaleString('en-IN')} rows; an import takes ${max.toLocaleString('en-IN')} at most. Import the file in parts.`, field);
  return value;
};
const objectAt = (raw, field) => {
  if (!isObject(raw)) throw gaBad(`${field} must be an object.`, field);
  return raw;
};
const paiseAt = (value, field, { signed = false } = {}) => {
  if (value == null) return 0;
  if (!Number.isSafeInteger(value) || Math.abs(value) >= GA_MAX_PAISE || (!signed && value < 0)) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${field}: an amount is a whole number of paise${signed ? '' : ', not below zero,'} under ₹1 lakh crore.`, { field });
  }
  return value + 0;
};
const dayAt = (value, field) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !gaIsValidDate(value)) throw gaError(400, 'GA_BAD_DATE', `${field} isn't a date written YYYY-MM-DD.`, { field });
  return value;
};
const flagAt = value => value === true;
const sentences = (value, field) => listOf(value, field, GA_MIG_MAX.problems, 'The problems').map((p, i) => text(p, `${field}[${i}]`, 500)).filter(Boolean);

// What the inventory side of a file carries is cut to what the rows keep, never refused: a person can't fix a name Tally wrote too long.
const capText = (value, max) => {
  if (value == null) return '';
  const s = (typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, max);
};
const capOr = (value, max) => capText(value, max) || null;
const intOr = (value, { min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) => (Number.isSafeInteger(value) && value >= min && value <= max ? value : null);
const numOr = (value, { min = 0, max = 100 } = {}) => (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null);
const dayOr = value => (typeof value === 'string' && gaIsValidDate(value) ? value : null);
const GA_TAX_HEADS = ['igst', 'cgst', 'sgst', 'cess'];
const GA_EWB_MODES = ['road', 'rail', 'air', 'ship'];

// A line's GST as the reader sends it, in one shape: { from: 'entry' | 'ledger', rate (the whole rate: IGST's, else CGST + SGST), igst,
// cgst, sgst, cess, taxability, hsn_sac, applicable }, or null (design 2026-11-27 §8.2, call 18).
function gaCleanLineGst(raw) {
  if (!isObject(raw)) return null;
  const heads = Object.fromEntries(GA_TAX_HEADS.map(k => [k, numOr(raw[k])]));
  const rate = numOr(raw.rate) ?? heads.igst ?? (heads.cgst !== null && heads.sgst !== null ? heads.cgst + heads.sgst : null);
  return {
    from: raw.from === 'ledger' ? 'ledger' : 'entry', rate, ...heads, taxability: capOr(raw.taxability, 50), hsn_sac: capOr(raw.hsn_sac, 20),
    applicable: raw.applicable === true ? true : raw.applicable === false ? false : null,
  };
}

// A voucher's item lines as the reader sends them (tally-xml.js `inventory`), cut to what a row keeps: { entries, problem }. More of them
// than an import reads is the row's problem, said, and none is kept.
function gaCleanInventory(raw, lineCount) {
  if (!Array.isArray(raw)) return { entries: [], problem: null };
  if (raw.length > GA_MIG_MAX.inventory) {
    return { entries: [], problem: `It has ${raw.length.toLocaleString('en-IN')} item lines, more than an import reads (${GA_MIG_MAX.inventory}).` };
  }
  const entries = raw.filter(isObject).map(e => {
    const gst = isObject(e.gst) ? e.gst : {};
    const o = isObject(e.order) ? e.order : null;
    const alt = isObject(e.alternate) && intOr(e.alternate.qty_e3) !== null ? { qty_e3: e.alternate.qty_e3, unit: capOr(e.alternate.unit, 20) } : null;
    return {
      item_name: capText(e.item_name, 200),
      ledger_name: capText(e.ledger_name, 200),
      descriptions: (Array.isArray(e.descriptions) ? e.descriptions : []).slice(0, 10).map(d => capText(d, 500)).filter(Boolean),
      hsn: capOr(e.hsn, 20),
      taxability: capOr(e.taxability, 50),
      gst: Object.fromEntries(GA_TAX_HEADS.map(k => [k, numOr(gst[k])])),
      qty_e3: intOr(e.qty_e3),
      unit: capOr(e.unit, 20),
      actual_qty_e3: intOr(e.actual_qty_e3),
      alternate: alt,
      rate: typeof e.rate === 'string' && /^-?\d{1,14}(?:\.\d{1,4})?$/.test(e.rate) ? e.rate : null,
      rate_per: capOr(e.rate_per, 20),
      amount_line: intOr(e.amount_line, { min: 0, max: lineCount - 1 }),
      packages: capOr(e.packages, 50),
      order: o && capText(o.no, 60) ? {
        no: capText(o.no, 60), due_date: dayOr(o.due_date), preclosure_qty_e3: intOr(o.preclosure_qty_e3, { min: 0 }),
        preclosure_date: dayOr(o.preclosure_date), closure_reason: capOr(o.closure_reason, 200),
      } : null,
      more_orders: (Array.isArray(e.more_orders) ? e.more_orders : []).slice(0, 20).map(x => capText(x, 60)).filter(Boolean),
      problems: (Array.isArray(e.problems) ? e.problems : []).slice(0, 20).map(x => capText(x, 500)).filter(Boolean),
    };
  });
  return { entries, problem: null };
}

// An invoice's, a bill's or a note's own details as the reader sends them (tally-xml.js `header`), cut to what a row keeps, or null:
// names ≤200, address lines ≤100 each and six at most, an IRN ≤64, its signed QR ≤4000.
function gaCleanBlock(raw) {
  if (!isObject(raw)) return null;
  const b = {
    name: capOr(raw.name, 200), lines: (Array.isArray(raw.lines) ? raw.lines : []).map(l => capText(l, 100)).filter(Boolean).slice(0, 6),
    place: capOr(raw.place, 100), state: capOr(raw.state, 100), pin: capOr(raw.pin, 20), gstin: capOr(raw.gstin, 20),
  };
  return b.name || b.lines.length || b.place || b.state || b.pin || b.gstin ? b : null;
}
function gaCleanHeader(raw) {
  if (!isObject(raw)) return null;
  const i = isObject(raw.irn) ? raw.irn : null;
  const header = {
    bill_to: gaCleanBlock(raw.bill_to), ship_to: gaCleanBlock(raw.ship_to), dispatch_from: gaCleanBlock(raw.dispatch_from),
    shipped_by: capOr(raw.shipped_by, 200), vehicle_no: capOr(raw.vehicle_no, 30), destination: capOr(raw.destination, 100),
    buyer_order_no: capOr(raw.buyer_order_no, 100), buyer_order_date: dayOr(raw.buyer_order_date), lr_no: capOr(raw.lr_no, 50), lr_date: dayOr(raw.lr_date),
    delivery_terms: capOr(raw.delivery_terms, 200), payment_due: capOr(raw.payment_due, 50),
    irn: i && capText(i.irn, 64) ? {
      irn: capText(i.irn, 64), ack_no: capOr(i.ack_no, 30), ack_date: dayOr(i.ack_date), signed_qr: capOr(i.signed_qr, 4000), cancelled: i.cancelled === true,
      cancel_date: dayOr(i.cancel_date), cancel_reason: capOr(i.cancel_reason, 200), cancel_code: capOr(i.cancel_code, 20),
    } : null,
    ewb: (Array.isArray(raw.ewb) ? raw.ewb : []).filter(isObject).slice(0, 10).map(e => ({
      number: capOr(e.number, 20), date: dayOr(e.date), valid_upto: dayOr(e.valid_upto), cancelled: e.cancelled === true,
      mode: GA_EWB_MODES.includes(e.mode) ? e.mode : null, vehicle_no: capOr(e.vehicle_no, 30), vehicle_type: capOr(e.vehicle_type, 50),
      transporter_id: capOr(e.transporter_id, 20), distance_km: numOr(e.distance_km, { min: 0, max: 100000 }), from_place: capOr(e.from_place, 100),
      from_pin: capOr(e.from_pin, 10), to_place: capOr(e.to_place, 100), to_pin: capOr(e.to_pin, 10),
    })),
  };
  return Object.entries(header).some(([k, v]) => (k === 'ewb' ? v.length > 0 : v !== null)) ? header : null;
}

// An item's use in the file (tally-xml.js gaItemUsage, plan R21): lines by kind of voucher, and the parties with their side and lines.
function gaCleanUsage(raw) {
  const u = isObject(raw) ? raw : {};
  const n = k => intOr(u[k], { min: 0 }) ?? 0;
  return {
    sales: n('sales'), purchase: n('purchase'), credit_note: n('credit_note'), debit_note: n('debit_note'), orders: n('orders'),
    parties: (Array.isArray(u.parties) ? u.parties : []).filter(isObject).slice(0, 500)
      .map(p => ({ name: capText(p.name, 200), side: p.side === 'purchase' ? 'purchase' : 'sales', lines: intOr(p.lines, { min: 0 }) ?? 0 })).filter(p => p.name),
  };
}

// The rows of an items upload for ga_import_items, in the order they are staged: the stock groups, the units, then the stock items. A
// row is found again by Tally's GUID, else by its name ('name:' + the name as matching reads it).
export function gaCleanItemRows(body) {
  const groups = listOf(body.stock_groups, 'stock_groups', GA_MIG_MAX.stock_groups, 'The stock groups');
  const units = listOf(body.units, 'units', GA_MIG_MAX.units, 'The units');
  const items = listOf(body.stock_items, 'stock_items', GA_MIG_MAX.stock_items, 'The stock items');
  const rows = [];
  const keyOf = (raw, name) => capText(raw.guid, 100) || (gaNormName(name) ? `name:${gaNormName(name)}`.slice(0, 100) : `row:${rows.length + 1}`);
  groups.forEach((g, i) => {
    objectAt(g, `stock_groups[${i}]`);
    const name = capText(g.name, 200);
    rows.push({ kind: 'stock_group', source_key: keyOf(g, name), name, parent_name: capText(g.parent, 200), usage: {},
      details: { base_unit: capOr(g.base_unit, 20), hsn: capOr(g.hsn, 20), gst_rate: numOr(g.gst_rate), taxability: capOr(g.taxability, 50) } });
  });
  units.forEach((u, i) => {
    objectAt(u, `units[${i}]`);
    const name = capText(u.name, 200);
    rows.push({ kind: 'unit', source_key: keyOf(u, name), name, parent_name: '', usage: {},
      details: { decimals: intOr(u.decimals, { min: 0, max: 6 }), uqc: typeof u.uqc === 'string' && /^[A-Z]{3}$/.test(u.uqc) ? u.uqc : null,
        file_notes: sentences(u.notes, `units[${i}].notes`) } });
  });
  items.forEach((it, i) => {
    objectAt(it, `stock_items[${i}]`);
    const name = capText(it.name, 200);
    rows.push({ kind: 'stock_item', source_key: keyOf(it, name), name, parent_name: capText(it.parent, 200), usage: gaCleanUsage(it.usage),
      details: {
        aliases: (Array.isArray(it.aliases) ? it.aliases : []).slice(0, 20).map(a => capText(a, 200)).filter(Boolean),
        category: capOr(it.category, 200), base_unit: capOr(it.base_unit, 20), description: capOr(it.description, 500), hsn: capOr(it.hsn, 20),
        gst_rate: numOr(it.gst_rate), taxability: capOr(it.taxability, 50),
        file_problems: sentences(it.problems, `stock_items[${i}].problems`), file_notes: sentences(it.notes, `stock_items[${i}].notes`),
      } });
  });
  return rows;
}

function gaCleanBill(raw, field) {
  objectAt(raw, field);
  const type = raw.type == null || raw.type === '' ? null : raw.type;
  if (type !== null && !GA_TALLY_BILL_TYPES.includes(type)) throw gaBad(`${field}.type is one of ${GA_TALLY_BILL_TYPES.join(', ')}.`, `${field}.type`);
  const side = raw.side === 'dr' || raw.side === 'cr' ? raw.side : null;
  return {
    name: text(raw.name, `${field}.name`, 255),
    type,
    amount_paise: paiseAt(raw.amount_paise, `${field}.amount_paise`),
    side,
    due_date: dayAt(raw.due_date, `${field}.due_date`),
  };
}

function gaCleanVoucherRow(raw, i) {
  const at = `vouchers[${i}]`;
  objectAt(raw, at);
  const lines = listOf(raw.lines, `${at}.lines`, GA_MIG_MAX.lines, `Voucher ${i + 1}'s lines`).map((l, j) => {
    const lat = `${at}.lines[${j}]`;
    objectAt(l, lat);
    const inv = intOr(l.inv, { min: 0, max: GA_MIG_MAX.inventory - 1 });
    const gst = gaCleanLineGst(l.gst);
    return {
      ledger_name: nameOf(l.ledger_name, `${lat}.ledger_name`),
      debit_paise: paiseAt(l.debit_paise, `${lat}.debit_paise`),
      credit_paise: paiseAt(l.credit_paise, `${lat}.credit_paise`),
      bills: listOf(l.bills, `${lat}.bills`, GA_MIG_MAX.bills, 'The bill allocations').map((b, k) => gaCleanBill(b, `${lat}.bills[${k}]`)),
      // an inventory entry's allocation line names its entry; a line with GST of its own (or its ledger's) carries it
      ...(inv !== null ? { inv } : {}),
      ...(gst ? { gst } : {}),
    };
  });
  const inventory = gaCleanInventory(raw.inventory, lines.length);
  if (inventory.problem) for (const l of lines) delete l.inv;
  const rows = Array.isArray(raw.sheet_rows) && raw.sheet_rows.length === 2 && raw.sheet_rows.every(n => Number.isInteger(n) && n > 0) ? raw.sheet_rows : null;
  return {
    source_key: text(raw.source_key, `${at}.source_key`, 200),
    tally_type: text(raw.tally_type, `${at}.tally_type`, 100),
    number: text(raw.number, `${at}.number`, 100),
    date: raw.date == null || raw.date === '' ? null : (typeof raw.date === 'string' && gaIsValidDate(raw.date) ? raw.date : null),
    date_text: typeof raw.date === 'string' && !gaIsValidDate(raw.date) ? raw.date.slice(0, 40) : null,
    narration: text(raw.narration, `${at}.narration`, 2000),
    reference: text(raw.reference, `${at}.reference`, 255),
    reference_date: dayAt(raw.reference_date, `${at}.reference_date`),
    party_name: nameOf(raw.party_name, `${at}.party_name`),
    cancelled: flagAt(raw.cancelled),
    optional: flagAt(raw.optional),
    lines,
    inventory: inventory.entries,
    header: gaCleanHeader(raw.header),
    file_problems: [...sentences(raw.problems, `${at}.problems`), ...(inventory.problem ? [inventory.problem] : [])],
    file_notes: sentences(raw.notes, `${at}.notes`),
    sheet_rows: rows,
  };
}

// The addresses a Tally ledger's mailing sets propose (design 2026-11-21-ga-own-invoicing §8.17; plan 2026-11-23 Task 13), oldest first:
// { addresses, notes }. Each is 'Tally address 1', '2' …: its printed name the set's mailing name; line1 its first address line, line2 the
// lines between (joined by ', '), place its last line when there are two or more; its state and PIN the set's; its GSTIN the latest
// registration of the same state (a registration's state being its GSTIN's, whatever state Tally names on it), else the ledger's own
// when that is of the same state (or the set names no state, which then takes the GSTIN's). The latest set is the billing and shipping default. What an address can't keep (a PIN that isn't one, a state that
// isn't a GST state) is left off and a line past its length is cut, each said in `notes`.
export function gaMigTallyAddresses({ mailing = [], registrations = [], gstin = '' } = {}) {
  const notes = [];
  const fit = (value, max, what, label) => {
    if (!value) return null;
    if (value.length <= max) return value;
    notes.push(`${label}: its ${what} is cut to ${max} characters.`);
    return value.slice(0, max);
  };
  const gstinOf = g => (typeof g === 'string' && g && !gaGstinProblem(g) ? gaTaxId(g) : null);
  // A registration's state is its GSTIN's (the GSTIN's first two digits are the state): Tally can name another state on the row, and an
  // address in that state must not take a GSTIN of a state it isn't in.
  const regs = registrations.map(r => {
    const g = gstinOf(r.gstin);
    if (!g) return { gstin: null, state: null };
    const named = gaMigStateCode(r.state);
    if (named && named !== gaStateOfGstin(g)) notes.push(`A GST registration in Tally: ${g} is registered in state ${gaStateOfGstin(g)}, not ${r.state}, so it is taken as state ${gaStateOfGstin(g)}.`);
    return { gstin: g, state: gaStateOfGstin(g) };
  }).filter(r => r.gstin);
  const own = gstinOf(gstin);
  const sets = mailing.filter(m => m.lines.length || m.name || m.pin || m.state);
  const addresses = sets.map((m, i) => {
    const label = `Tally address ${i + 1}`;
    const [first = null, ...rest] = m.lines;
    let state = null;
    if (m.state) {
      state = gaMigStateCode(m.state);
      if (!state) notes.push(`${label}: the state "${m.state}" isn't one of the GST states, so it is left off.`);
    }
    const pinText = m.pin.replace(/\s+/g, '');
    const pin = /^[1-9][0-9]{5}$/.test(pinText) ? pinText : null;
    if (pinText && !pin) notes.push(`${label}: the PIN "${m.pin}" isn't a PIN code, so it is left off.`);
    let gst = (state ? regs.filter(r => r.state === state).pop()?.gstin : null) ?? null;
    if (!gst && own && (!state || gaStateOfGstin(own) === state)) gst = own;
    if (!state && gst) state = gaStateOfGstin(gst);
    const latest = i === sets.length - 1;
    return {
      label, print_name: fit(m.name, 200, 'name', label), line1: fit(first, 100, 'first line', label),
      line2: fit(rest.slice(0, -1).join(', '), 100, 'middle lines', label), place: fit(rest.length ? rest[rest.length - 1] : null, 50, 'last line', label),
      pin, state_code: state, gstin: gst, default_billing: latest, default_shipping: latest,
    };
  });
  return { addresses, notes };
}

function gaCleanLedgerRow(raw, i) {
  const at = `ledgers[${i}]`;
  objectAt(raw, at);
  const mailing = listOf(raw.mailing, `${at}.mailing`, 20, 'The mailing details').map((m, k) => {
    const mat = `${at}.mailing[${k}]`;
    objectAt(m, mat);
    return {
      applicable_from: dayAt(m.applicable_from, `${mat}.applicable_from`) ?? '', name: text(m.name, `${mat}.name`, 255),
      lines: listOf(m.lines, `${mat}.lines`, 10, 'An address').map((l, j) => text(l, `${mat}.lines[${j}]`, 255)).filter(Boolean),
      state: text(m.state, `${mat}.state`, 100), pin: text(m.pin, `${mat}.pin`, 20),
    };
  });
  const registrations = listOf(raw.registrations, `${at}.registrations`, 20, 'The GST registrations').map((r, k) => {
    const rat = `${at}.registrations[${k}]`;
    objectAt(r, rat);
    return { applicable_from: dayAt(r.applicable_from, `${rat}.applicable_from`) ?? '', gstin: text(r.gstin, `${rat}.gstin`, 50).toUpperCase().replace(/\s+/g, ''),
      state: text(r.state, `${rat}.state`, 100) };
  });
  const gstin = text(raw.gstin, `${at}.gstin`, 50).toUpperCase().replace(/\s+/g, '');
  const { addresses, notes } = gaMigTallyAddresses({ mailing, registrations, gstin });
  return {
    name: nameOf(raw.name, `${at}.name`),
    parent: nameOf(raw.parent, `${at}.parent`),
    gstin,
    pan: text(raw.pan, `${at}.pan`, 50).toUpperCase().replace(/\s+/g, ''),
    state_name: text(raw.state_name, `${at}.state_name`, 100),
    gst_registration_type: text(raw.gst_registration_type, `${at}.gst_registration_type`, 100),
    bill_wise: raw.bill_wise === true ? true : raw.bill_wise === false ? false : null,
    credit_days: Number.isInteger(raw.credit_days) && raw.credit_days >= 0 && raw.credit_days <= 3650 ? raw.credit_days : null,
    opening_paise: paiseAt(raw.opening_paise, `${at}.opening_paise`, { signed: true }),
    opening_bills: listOf(raw.opening_bills, `${at}.opening_bills`, GA_MIG_MAX.bills, 'The opening bills').map((b, k) => {
      const bat = `${at}.opening_bills[${k}]`;
      objectAt(b, bat);
      return {
        name: text(b.name, `${bat}.name`, 255), bill_date: dayAt(b.bill_date, `${bat}.bill_date`), due_date: dayAt(b.due_date, `${bat}.due_date`),
        amount_paise: paiseAt(b.amount_paise, `${bat}.amount_paise`, { signed: true }),
      };
    }),
    mailing_name: text(raw.mailing_name, `${at}.mailing_name`, 255),
    address: listOf(raw.address, `${at}.address`, 10, 'The address').map((a, k) => text(a, `${at}.address[${k}]`, 255)).filter(Boolean),
    pincode: text(raw.pincode, `${at}.pincode`, 20),
    email: text(raw.email, `${at}.email`, 255),
    phone: text(raw.phone, `${at}.phone`, 50),
    tax_type: text(raw.tax_type, `${at}.tax_type`, 50),
    gst_duty_head: text(raw.gst_duty_head, `${at}.gst_duty_head`, 50),
    addresses, address_notes: notes,
    file_problems: sentences(raw.problems, `${at}.problems`),
    file_notes: sentences(raw.notes, `${at}.notes`),
  };
}

// The upload as the browser sent it, checked and cleaned. A row that cannot even be read (not an object, an amount that is no
// whole number of paise) refuses the upload: it is not a file this reader made. Everything a person can fix (a date that is not one,
// a ledger unknown, a voucher that does not balance) is staged, and said on the row.
export function gaMigCleanUpload(input) {
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this import is for.', 'book_id');
  if (!GA_SOURCES.includes(body.source)) throw gaBad('An import comes from Tally (tally) or a spreadsheet (sheet).', 'source');
  if (!GA_PURPOSES.includes(body.purpose)) {
    throw gaBad('An import is of masters (masters), of vouchers (vouchers), of stock items (items) or of Sales Orders (orders).', 'purpose');
  }
  const out = {
    bookId, source: body.source, purpose: body.purpose,
    fileName: text(body.file_name, 'file_name', 255) || null,
    company: text(body.company, 'company', 255) || null,
    parseProblems: sentences(body.parse_problems, 'parse_problems'),
  };
  const none = (key, message) => {
    if (body[key] != null && (!Array.isArray(body[key]) || body[key].length)) throw gaBad(message, key);
  };
  switch (body.purpose) {
  case 'items':
    for (const key of ['vouchers', 'groups', 'ledgers']) none(key, 'An items import takes no vouchers or accounts masters: import them on their own.');
    out.items = gaCleanItemRows(body);
    if (!out.items.length) throw gaBad('The file holds no stock items, stock groups or units.', 'stock_items');
    break;
  case 'masters':
    if (body.vouchers != null && (!Array.isArray(body.vouchers) || body.vouchers.length)) throw gaBad('A masters import takes no vouchers: import them on their own.', 'vouchers');
    out.groups = listOf(body.groups, 'groups', GA_MIG_MAX.groups, 'The groups').map((g, i) => {
      objectAt(g, `groups[${i}]`);
      return { name: nameOf(g.name, `groups[${i}].name`), parent: nameOf(g.parent, `groups[${i}].parent`) };
    });
    out.ledgers = listOf(body.ledgers, 'ledgers', GA_MIG_MAX.ledgers, 'The ledgers').map(gaCleanLedgerRow);
    out.voucherTypes = listOf(body.voucher_types, 'voucher_types', GA_MIG_MAX.voucher_types, 'The voucher types').map((t, i) => {
      objectAt(t, `voucher_types[${i}]`);
      return { name: nameOf(t.name, `voucher_types[${i}].name`), parent: nameOf(t.parent, `voucher_types[${i}].parent`) };
    }).filter(t => t.name);
    if (!out.groups.length && !out.ledgers.length && !out.voucherTypes.length) throw gaBad('The file holds no groups, ledgers or voucher types.', 'ledgers');
    break;
  case 'orders':
    for (const key of ['groups', 'ledgers']) none(key, 'An orders import takes no masters: import them first, on their own.');
    out.vouchers = listOf(body.vouchers, 'vouchers', GA_MIG_MAX.vouchers, 'The Sales Orders').map(gaCleanVoucherRow);
    if (!out.vouchers.length) throw gaBad('The file holds no Sales Orders.', 'vouchers');
    break;
  default:
    for (const key of ['groups', 'ledgers']) none(key, 'A vouchers import takes no masters: import them first, on their own.');
    out.vouchers = listOf(body.vouchers, 'vouchers', GA_MIG_MAX.vouchers, 'The vouchers').map(gaCleanVoucherRow);
    if (!out.vouchers.length) throw gaBad('The file holds no vouchers.', 'vouchers');
  }
  return out;
}

// The key a voucher is found by again, in a later upload of the same file: Tally's GUID; else (a spreadsheet, an old export without
// GUIDs) one made of its type, number and date, or of its lines when it has no number. Never more than 200 characters.
export function gaMigSourceKey(source, row) {
  if (source === 'tally' && row.source_key) return row.source_key.slice(0, 200);
  const type = gaNormName(row.tally_type);
  const base = row.number
    ? `${type}|${gaNormName(row.number)}|${row.date ?? row.date_text ?? ''}`
    : `${type}|${row.date ?? row.date_text ?? ''}|${row.lines.map(l => `${gaNormName(l.ledger_name)}:${l.debit_paise}:${l.credit_paise}`).join(';')}`;
  return `${source}:${sha(base).slice(0, 40)}`;
}

// Groups put in the order they can be made: a parent before its sub-groups (a group whose parent is in the file comes after it). A
// loop among the file's groups is left in file order; its rows are refused by validation.
export function gaMigGroupOrder(groups) {
  const byKey = new Map(groups.map(g => [gaNormName(g.name), g]));
  const out = [];
  const placed = new Set();
  const visiting = new Set();
  const place = g => {
    const key = gaNormName(g.name);
    if (placed.has(key) || visiting.has(key)) return;
    visiting.add(key);
    const parent = byKey.get(gaNormName(g.parent));
    if (parent && parent !== g) place(parent);
    visiting.delete(key);
    if (!placed.has(key)) { placed.add(key); out.push(g); }
  };
  groups.forEach(place);
  return out;
}

// ── The book, as validation reads it ─────────────────────────────────────────────────────────

// Everything a check of an import's rows needs, read through `rd` (the pool's q for a view, the transaction's qc for a write).
// `light`: leave out what only the duplicate checks read (the live keys, the earlier imports, the hand-entered references): a commit
// asks gaCreateTaxedDraft for those, under its source lock. `numbers`: the voucher numbers of the rows to be checked, for the clash guard
// (numbersHeld, docNumbersHeld); and switchFrom, the first day General Accounting issues the book's invoices (plan 2026-11-23 Task 12).
export async function gaMigContext(rd, bookId, { sources = GA_SOURCES, dateFrom = null, dateTo = null, excludeImport = null, light = false, numbers = [] } = {}) {
  const [book] = await rd('SELECT id, code, name, books_begin FROM ga_books WHERE id = $1', [bookId]);
  if (!book) throw gaMissing();
  const [profile] = await rd('SELECT gstin, state_code FROM ga_tax_profiles WHERE book_id = $1', [bookId]);
  const periods = await rd('SELECT id, label, start_date, end_date, status FROM ga_periods WHERE book_id = $1 ORDER BY start_date', [bookId]);
  const groups = await rd('SELECT id, parent_id, name, nature, is_system FROM ga_groups WHERE book_id = $1 ORDER BY sort_order, id', [bookId]);
  const kinds = await gaGroupKinds(rd, bookId);
  const ledgers = await rd(
    `SELECT id, name, tally_name, group_id, active, manual_entry, is_system, party_type, party_id, gstin, pan, state_code, tax_role, tds_rule_key, credit_days
       FROM ga_ledgers WHERE book_id = $1 ORDER BY id`, [bookId]);
  const maps = await rd(
    `SELECT id, kind, source_key, source_name, target_type, target_ledger_id, target_group_id, decision, target_party_type, target_party_id, checked
       FROM ga_import_maps WHERE book_id = $1`, [bookId]);
  const live = light ? [] : await rd(
    `SELECT id, number, status, source_type, source_key FROM ga_vouchers
      WHERE book_id = $1 AND source_type = ANY($2::text[]) AND source_key IS NOT NULL AND status IN ('draft', 'submitted', 'posted')
        AND reversed_by_id IS NULL AND reversal_of_id IS NULL`, [bookId, sources]);
  const imported = light ? [] : await rd(
    `SELECT r.import_id, r.row_no, r.tally_type, r.voucher_number, r.voucher_date, v.id AS voucher_id, v.number
       FROM ga_import_vouchers r JOIN ga_vouchers v ON v.id = r.voucher_id
      WHERE r.book_id = $1 AND r.status = 'imported' AND r.import_id IS DISTINCT FROM $2::int
        AND v.status IN ('submitted', 'posted') AND v.reversed_by_id IS NULL`, [bookId, excludeImport]);
  const handed = !light && dateFrom && dateTo ? await rd(
    `SELECT id, number, voucher_type, voucher_date, reference, source_type FROM ga_vouchers
      WHERE book_id = $1 AND status IN ('submitted', 'posted') AND reversed_by_id IS NULL AND reversal_of_id IS NULL
        AND reference IS NOT NULL AND voucher_date BETWEEN $2 AND $3 AND (source_type IS NULL OR source_type <> ALL($4::text[]))`,
    [bookId, dateFrom, dateTo, sources]) : [];
  // The rows' numbers as the books hold them (design §8.11, §8.17): every voucher of any book that carries one as its number (a voucher
  // number is used once across the books) or is to be issued with one (an imported Tally invoice not yet posted: its issued_number); and
  // this book's credit notes whose document number (gaDocNoOf: an imported one's reference, else its number) is one. Capitals and small
  // letters alike.
  const wanted = new Set(numbers.map(n => (typeof n === 'string' ? n.trim().toUpperCase() : '')).filter(Boolean));
  const held = wanted.size ? await rd(
    `SELECT v.id, v.number, v.issued_number, v.voucher_type, v.voucher_date, v.status, v.book_id, b.code AS book_code, v.source_type, v.source_key
       FROM ga_vouchers v JOIN ga_books b ON b.id = v.book_id
      WHERE upper(v.number) = ANY($1::text[]) OR (v.status IN ('draft', 'submitted') AND upper(v.issued_number) = ANY($1::text[]))`, [[...wanted]]) : [];
  const notes = wanted.size ? await rd(
    `SELECT id, number, reference, voucher_type, voucher_date, status, book_id, source_type, source_key FROM ga_vouchers
      WHERE book_id = $1 AND voucher_type = 'credit_note' AND reversal_of_id IS NULL AND status IN ('draft', 'submitted', 'posted')
        AND (upper(number) = ANY($2::text[]) OR upper(btrim(reference)) = ANY($2::text[]))`, [bookId, [...wanted]]) : [];
  const [arap] = await rd('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1', [bookId]);
  const heldBy = (rows, numbersOf, yearOf = null) => {
    const map = new Map();
    for (const row of rows) {
      for (const n of new Set(numbersOf(row).map(x => (typeof x === 'string' ? x.trim().toUpperCase() : '')).filter(x => wanted.has(x)))) {
        const k = yearOf ? `${yearOf(row)}|${n}` : n;
        map.set(k, [...(map.get(k) ?? []), row]);
      }
    }
    return map;
  };

  const groupById = new Map(groups.map(g => [g.id, { ...g, is_party: kinds.get(g.id)?.is_party === true, is_bank_cash: kinds.get(g.id)?.is_bank_cash === true }]));
  const duties = gaMigDutiesIds(groups);
  const ledgerById = new Map(ledgers.map(l => {
    const g = groupById.get(l.group_id);
    return [l.id, { ...l, is_party: l.party_type != null || g?.is_party === true, is_bank_cash: g?.is_bank_cash === true, group_name: g?.name ?? null,
      in_duties: duties.has(l.group_id) }];
  }));
  // The GST split (R16): each output-role ledger whose Input ledger the split made, found by its role, its group and its name.
  const splitInputOf = new Map();
  for (const l of ledgerById.values()) {
    const head = /^output_(cgst|sgst|igst)$/.exec(l.tax_role ?? '')?.[1];
    if (!head || !l.active) continue;
    const input = [...ledgerById.values()].find(x => x.active && x.group_id === l.group_id && x.tax_role === `input_${head}` && gaNormName(x.name) === gaNormName(`Input ${l.name}`));
    if (input) splitInputOf.set(l.id, input.id);
  }
  const index = (rows, keyOf) => {
    const map = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };
  const savedOf = kind => new Map(maps.filter(m => m.kind === kind).map(m => [m.source_key, m]));
  return {
    book, profile: profile ?? null, periods,
    groupById, groupByKey: index([...groupById.values()], g => gaNormName(g.name)),
    ledgerById, ledgerByTally: index([...ledgerById.values()], l => gaNormName(l.tally_name)), ledgerByName: index([...ledgerById.values()], l => gaNormName(l.name)),
    splitInputOf,
    saved: { voucher_type: savedOf('voucher_type'), ledger: savedOf('ledger'), group: savedOf('group'), party: savedOf('party') },
    live: new Map(live.map(v => [`${v.source_type}|${v.source_key}`, v])),
    imported: new Map(imported.map(r => [`${gaNormName(r.tally_type)}|${gaNormName(r.voucher_number)}|${r.voucher_date}`, r])),
    handed: index(handed, v => `${v.voucher_type}|${v.voucher_date}|${gaNormName(v.reference)}`),
    numbersHeld: heldBy(held, v => [v.number, v.status === 'draft' || v.status === 'submitted' ? v.issued_number : null]),
    docNumbersHeld: heldBy(notes.map(n => ({ ...n, book_code: book.code })), n => [gaDocNoOf(n)], n => gaArapFyStart(n.voucher_date)),
    switchFrom: arap?.own_invoicing_from ?? null,
  };
}

// A name with only its letters and digits left, lower case: 'Purchase - Board' and 'Purchase — Board', 'Current A/c 1234' and
// 'Current A/c ••1234' are one loose name. For a warning only (LOOKS_LIKE): two names a dash apart may still be two ledgers, so
// nothing is matched on it; the person maps the row, or a new ledger is made.
const gaLooseName = s => (typeof s === 'string' ? s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '');
const gaLooseIndexes = new WeakMap();
function gaLedgersLike(ctx, name) {
  const loose = gaLooseName(name);
  if (!loose || !(ctx?.ledgerById instanceof Map)) return [];
  let kept = gaLooseIndexes.get(ctx.ledgerById);
  if (!kept || kept.size !== ctx.ledgerById.size) {
    const idx = new Map();
    for (const l of ctx.ledgerById.values()) {
      const k = gaLooseName(l.name);
      if (k) idx.set(k, [...(idx.get(k) ?? []), l]);
    }
    kept = { size: ctx.ledgerById.size, idx };
    gaLooseIndexes.set(ctx.ledgerById, kept);
  }
  return kept.idx.get(loose) ?? [];
}

// The one ledger a name points at: a saved map that still names a ledger of the book, else the one ledger whose Tally name is it, else
// the one whose name is it. { ledger, source } or null.
function gaLedgerByName(ctx, key) {
  const saved = ctx.saved.ledger.get(key);
  if (saved && ctx.ledgerById.has(saved.target_ledger_id)) return { ledger: ctx.ledgerById.get(saved.target_ledger_id), source: 'saved' };
  const byTally = ctx.ledgerByTally.get(key) ?? [];
  if (byTally.length === 1) return { ledger: byTally[0], source: 'tally_name' };
  const byName = ctx.ledgerByName.get(key) ?? [];
  if (byName.length === 1) return { ledger: byName[0], source: 'name' };
  return null;
}

// An orders import's party ledgers are found as a voucher's ledgers are (gaLedgerByName): the resolver ga-mig-orders.js is handed.
async function gaOrderLedgerOf(rd, bookId) {
  const ctx = await gaMigContext(rd, bookId, { light: true });
  return name => gaLedgerByName(ctx, gaNormName(name))?.ledger ?? null;
}

// ── Mapping: proposals and the person's choices ──────────────────────────────────────────────

// A voucher type's proposal: a saved map, else Tally's words (gaMigTypeOfName). { type, source, why } or null.
function gaTypeProposal(ctx, key, name) {
  const saved = ctx.saved.voucher_type.get(key);
  if (saved) return { type: saved.target_type, source: 'saved', why: null };
  const read = gaMigTypeOfName(name);
  return read ? { type: read.type, source: 'name', why: read.why } : null;
}

// What every name of a vouchers import maps to: the proposals and, over them, the choices kept on the import (summary.mapping).
//   voucher_types  [{ key, name, count, proposal, chosen }]: chosen is a type or 'skip', or null (to be mapped)
//   ledgers        [{ key, name, count, proposal, chosen }]: chosen is { action: 'match', ledger_id } or { action: 'create', group_id }
//                  or null (to be mapped)
export function gaMigVoucherMapping(ctx, rows, mapping = {}) {
  const types = new Map();
  const ledgers = new Map();
  const bump = (map, name) => {
    const key = gaNormName(name);
    if (!key) return;
    if (!map.has(key)) map.set(key, { key, name, count: 0 });
    map.get(key).count += 1;
  };
  for (const r of rows) {
    bump(types, r.tally_type);
    for (const l of r.lines ?? []) bump(ledgers, l.ledger_name);
  }
  const chosenType = (key, proposal) => {
    if (has(mapping.voucher_types, key)) return mapping.voucher_types[key];
    return proposal?.type ?? null;
  };
  const chosenLedger = (key, proposal) => {
    const picked = has(mapping.ledgers, key) ? mapping.ledgers[key] : null;
    if (picked?.action === 'match' && ctx.ledgerById.has(picked.ledger_id)) return { action: 'match', ledger_id: picked.ledger_id };
    if (picked?.action === 'create' && ctx.groupById.has(picked.group_id)) {
      // Made since: the ledger now stands under the name, and the choice is that ledger.
      const now = gaLedgerByName(ctx, key);
      return now ? { action: 'match', ledger_id: now.ledger.id } : { action: 'create', group_id: picked.group_id };
    }
    return proposal ? { action: 'match', ledger_id: proposal.ledger_id } : null;
  };
  return {
    voucher_types: [...types.values()].map(t => {
      const proposal = gaTypeProposal(ctx, t.key, t.name);
      return { ...t, proposal, chosen: chosenType(t.key, proposal) };
    }).sort((a, b) => a.name.localeCompare(b.name)),
    ledgers: [...ledgers.values()].map(l => {
      const found = gaLedgerByName(ctx, l.key);
      const proposal = found ? { action: 'match', ledger_id: found.ledger.id, ledger_name: found.ledger.name, source: found.source } : null;
      return { ...l, proposal, chosen: chosenLedger(l.key, proposal) };
    }).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// The groups gaProposeMatches takes (ga-import.js): each with is_party and, for a party group, the side its ledgers' ERP parties are on.
// `extra` are groups to be made by this import: { id (negative), name, parent_key }, whose kinds follow their parent's.
const [GA_DEBTORS, GA_CREDITORS] = GA_PARTY_GROUPS.map(n => n.toLowerCase());
function gaProposalGroupsOf(ctx, extra = []) {
  const sideOf = group => {
    for (let at = group, seen = new Set(); at && !seen.has(at.id); seen.add(at.id), at = ctx.groupById.get(at.parent_id) ?? at.virtualParent) {
      const n = at.name.toLowerCase();
      if (n === GA_DEBTORS) return 'customer';
      if (n === GA_CREDITORS) return 'vendor';
    }
    return null;
  };
  const real = [...ctx.groupById.values()].map(g => ({ id: g.id, name: g.name, is_party: g.is_party, party_type: g.is_party ? sideOf(g) : null }));
  return [...real, ...extra.map(g => ({ id: g.id, name: g.name, is_party: g.is_party, party_type: g.is_party ? g.party_type : null }))];
}

// What every row of a masters import is to become, and how its parent is found (PURE but for `ctx`):
//   groups   [{ key, name, parent, row_id, proposal: { action: 'match', group_id } | { action: 'create', parent: … } | null, chosen }]
//   parties  for each ledger to be made under a party group: { key, name, proposal: { party_type, party_id, party_name } | null, chosen }
export function gaMigMasterMapping(ctx, rows, mapping = {}, parties = []) {
  const groupRows = rows.filter(r => r.kind === 'group');
  const groupRowByKey = new Map(groupRows.map(r => [gaNormName(r.name), r]));
  const groups = groupRows.map(r => {
    const key = gaNormName(r.name);
    const saved = ctx.saved.group.get(key);
    const existing = (ctx.groupByKey.get(key) ?? [])[0] ?? null;
    const proposal = existing ? { action: 'match', group_id: existing.id, group_name: existing.name, source: 'name' }
      : saved && ctx.groupById.has(saved.target_group_id) ? { action: 'match', group_id: saved.target_group_id, group_name: ctx.groupById.get(saved.target_group_id).name, source: 'saved' }
        : { action: 'create' };
    const picked = has(mapping.groups, key) ? mapping.groups[key] : null;
    const chosen = existing ? { action: 'match', group_id: existing.id }
      : picked?.action === 'match' && ctx.groupById.has(picked.group_id) ? { action: 'match', group_id: picked.group_id }
        : picked?.action === 'skip' ? { action: 'skip' } : proposal.action === 'match' ? { action: 'match', group_id: proposal.group_id } : { action: 'create' };
    return { key, name: r.name, parent: r.parent_name, row_id: r.id, proposal, chosen };
  });
  const groupChoice = new Map(groups.map(g => [g.key, g.chosen]));

  // Where a name of a group leads: a group of the book (directly, or through a choice that maps a file group onto one), a group this
  // import makes, or nowhere. { group_id } | { create_key } | null.
  const resolve = (name, seen = new Set()) => {
    const key = gaNormName(name);
    if (!key || seen.has(key)) return null;
    seen.add(key);
    const choice = groupChoice.get(key);
    if (choice?.action === 'match') return { group_id: choice.group_id };
    // A parent the file names but does not hold, mapped by the person onto a group of the book.
    const mapped = !choice && has(mapping.groups, key) ? mapping.groups[key] : null;
    if (mapped?.action === 'match' && ctx.groupById.has(mapped.group_id)) return { group_id: mapped.group_id };
    if (choice?.action === 'create') {
      const row = groupRowByKey.get(key);
      const parent = resolve(row.parent_name, seen);
      return parent ? { create_key: key, parent } : null;
    }
    if (choice?.action === 'skip') return null;
    const real = (ctx.groupByKey.get(key) ?? [])[0];
    if (real) return { group_id: real.id };
    const saved = ctx.saved.group.get(key);
    return saved && ctx.groupById.has(saved.target_group_id) ? { group_id: saved.target_group_id } : null;
  };
  // A place resolved as far as a group of the book: is it a party group, and on which side.
  const kindOf = place => {
    let at = place;
    while (at && at.create_key) at = at.parent;
    const g = at ? ctx.groupById.get(at.group_id) : null;
    return g ? { is_party: g.is_party, is_bank_cash: g.is_bank_cash, top: g } : { is_party: false, is_bank_cash: false, top: null };
  };

  // The party proposals, through the opening import's own matcher, for the ledgers to be made under a party group.
  const ledgerRows = rows.filter(r => r.kind === 'ledger');
  const virtual = [];
  let nextVirtual = -1;
  const virtualOf = new Map();
  const toMake = ledgerRows.filter(r => !gaLedgerByName(ctx, gaNormName(r.name)));
  const rowsForMatch = toMake.map(r => {
    const place = resolve(r.parent_name);
    let groupName = r.parent_name;
    if (place?.create_key) {
      if (!virtualOf.has(place.create_key)) {
        const k = kindOf(place);
        const side = k.top ? gaProposalGroupsOf(ctx).find(g => g.id === k.top.id)?.party_type ?? null : null;
        virtualOf.set(place.create_key, nextVirtual);
        virtual.push({ id: nextVirtual, name: groupRowByKey.get(place.create_key).name, is_party: k.is_party, party_type: side });
        nextVirtual -= 1;
      }
    } else if (place?.group_id) groupName = ctx.groupById.get(place.group_id)?.name ?? groupName;
    return { tally_name: r.name, tally_group: groupName, gstin: r.gstin };
  });
  const proposals = gaProposeMatches({
    rows: rowsForMatch,
    ledgers: [...ctx.ledgerById.values()].map(l => ({ id: l.id, name: l.name, tally_name: l.tally_name, party_type: l.party_type, party_id: l.party_id })),
    groups: gaProposalGroupsOf(ctx, virtual),
    parties,
  });
  const partyName = (type, id) => parties.find(p => p.party_type === type && p.id === id)?.name ?? null;
  const gstinKey = g => (typeof g === 'string' ? g.toUpperCase().replace(/\s+/g, '') : '');
  // A party's proposal: the book's remembered choice first (design 2026-11-27 §8.4, plan Task 6), else today's GSTIN or name match. Each
  // says whether it was remembered, and whether a person checked it; `decision` is what the ledger becomes (match: linked; add, ledger_lines
  // or unlinked: no link), and `picked` whether the person chose it on this import.
  const partyRows = toMake.map((r, i) => {
    const key = gaNormName(r.name);
    const p = proposals[i];
    const remembered = ctx.saved.party?.get(key) ?? null;
    const link = (type, id, source) => ({ party_type: type, party_id: id, party_name: partyName(type, id), source });
    let proposal;
    if (remembered) {
      proposal = (remembered.decision === 'match' || remembered.decision === 'add') && remembered.target_party_type && remembered.target_party_id != null
        ? link(remembered.target_party_type, remembered.target_party_id, 'remembered') : null;
    } else if (p?.party_type) {
      const byGstin = gstinKey(r.gstin) && parties.some(x => x.party_type === p.party_type && x.id === p.party_id && gstinKey(x.gstin) === gstinKey(r.gstin));
      proposal = link(p.party_type, p.party_id, byGstin ? 'gstin' : 'name');
    } else proposal = null;
    const picked = has(mapping.parties, key) ? mapping.parties[key] : undefined;
    let chosen;
    let decision;
    if (picked === undefined) {
      chosen = proposal;
      decision = remembered ? (proposal ? 'match' : remembered.decision) : (proposal ? 'match' : null);
    } else if (picked && (picked.party_type === 'customer' || picked.party_type === 'vendor') && gaIdOf(picked.party_id) != null) {
      chosen = link(picked.party_type, gaIdOf(picked.party_id), 'picked');
      decision = 'match';
    } else {
      chosen = null;
      decision = picked?.action === 'add' || picked?.action === 'ledger_lines' ? picked.action : 'unlinked';
    }
    return { key, name: r.name, row_id: r.id, proposal, chosen, decision, picked: picked !== undefined, remembered: Boolean(remembered),
      checked: remembered ? remembered.checked !== false : null, is_party: kindOf(resolve(r.parent_name)).is_party };
  }).filter(p => p.is_party);
  return { groups, parties: partyRows, resolve, kindOf };
}

// ── Validation (PURE but for `ctx`) ──────────────────────────────────────────────────────────

// The month a date falls in, and what that month and every later month allow (rulings R73 and R70 of the voucher engine): a posting is
// judged by the strictest of them. Answers problems for the row.
function gaDateProblems(ctx, date) {
  if (!date) return [problem('error', 'BAD_DATE', 'The date is not a date.')];
  const month = ctx.periods.find(p => p.start_date <= date && p.end_date >= date);
  if (!month) return [problem('error', 'NO_PERIOD', `No financial year covers ${date}: add it in Setup › Months & Years, or import vouchers of the years the books keep.`)];
  if (month.status === 'before_books') {
    return [problem('error', 'BEFORE_BOOKS', `${date} comes before the books begin on ${ctx.book.books_begin}: its effect belongs in the Opening voucher (Setup › Opening Balances), not in an imported voucher.`)];
  }
  const later = ctx.periods.filter(p => p.start_date >= month.start_date);
  const locked = later.find(p => p.status === 'locked');
  if (locked) {
    return [problem('error', 'LOCKED', locked.start_date === month.start_date ? `${month.label} is locked: nothing more can be posted to it.`
      : `${locked.label} is locked, and an entry in ${month.label} carries into it: unlock it, or leave this voucher out.`)];
  }
  const closing = later.find(p => p.status === 'closing');
  if (closing) return [problem('warning', 'CLOSING', `${closing.label} is closing: the voucher posts only because whoever commits is an Approver, and is marked self-approved.`)];
  return [];
}

// "<number> is already <the voucher holding it> (<its type>, <its date>[, book <its book>]): …", for NUMBER_TAKEN.
const gaTakenSentence = (number, h, ctx) => `${number} is already ${h.number ?? h.issued_number ?? `entry #${h.id}`} `
  + `(${GA_TYPE_LABEL(h.voucher_type).toLowerCase()}, ${h.voucher_date}${h.book_id != null && h.book_id !== ctx.book?.id ? `, book ${h.book_code}` : ''}): `
  + "two documents can't share a number. Cancel one of them where it was made, then check again.";

// A vouchers row checked against the book and the import's mapping: { status, problems, plan }. The plan is what a commit makes of
// it: { voucher_type, voucher_date, narration, reference, issued_number, party, lines: [{ key, ledger_id, create_group_id, debit_paise, credit_paise,
// bill_ref, bill_date, due_date, narration }], picks: [{ key, ref, amount_paise }], total_paise }. `seen` holds the source keys already
// met earlier in the file. `skips` are the rows the person chose to leave out.
// Whether a voucher's party is a vendor (PURE but for `ctx`): its ledger linked to an ERP vendor, else filed under Sundry Creditors (as
// the masters mapping decides a side), the ledger to be made judged by the group it is made under.
function gaMigVendorParty(ctx, map, row) {
  const pick = map.ledgers.get(gaNormName(row.party_name)) ?? null;
  let groupId = null;
  if (pick?.action === 'match') {
    const l = ctx.ledgerById.get(pick.ledger_id);
    if (l?.party_type) return l.party_type === 'vendor';
    groupId = l?.group_id ?? null;
  } else if (pick?.action === 'create') groupId = pick.group_id;
  for (let g = ctx.groupById.get(groupId), hops = 0; g && hops < 50; g = ctx.groupById.get(g.parent_id), hops += 1) {
    const n = String(g.name).toLowerCase();
    if (n === GA_CREDITORS) return true;
    if (n === GA_DEBTORS) return false;
  }
  return false;
}

export function gaMigCheckVoucher(row, ctx, map, { seen = new Set(), skips = {}, source = 'tally' } = {}) {
  const problems = [];
  const fileProblems = (row.file_problems ?? []).map(p => problem('error', 'FILE', p));
  const fileNotes = (row.file_notes ?? []).map(p => problem('warning', 'FILE_NOTE', p));
  const typeKey = gaNormName(row.tally_type);
  const chosen = map.types.get(typeKey) ?? null;
  const out = (status, plan = null) => ({ status, problems, plan });
  if (has(skips, String(row.id))) { problems.push(problem('info', 'ROW_SKIPPED', 'Left out by you.')); return out('skipped'); }
  if (row.cancelled) { problems.push(problem('info', 'CANCELLED', 'Cancelled in Tally: nothing to post.')); return out('skipped'); }
  if (row.optional) { problems.push(problem('info', 'OPTIONAL', 'An optional (memorandum) voucher in Tally: not in the books.')); return out('skipped'); }
  if (chosen === 'skip') { problems.push(problem('info', 'TYPE_SKIPPED', `${row.tally_type || 'This type'} is mapped to Skip.`)); return out('skipped'); }
  if (!chosen) problems.push(problem('error', 'TYPE_UNMAPPED', `The Tally voucher type "${row.tally_type || '(none)'}" isn't mapped: choose a General Accounting type for it, or Skip.`));

  // Duplicates first: a voucher already in the books is a duplicate whatever else it is.
  const key = row.source_key;
  if (key && seen.has(key)) {
    problems.push(problem('error', 'DUP_IN_FILE', source === 'tally' ? 'The same GUID is on an earlier voucher of this file: only the first is imported.'
      : 'The same type, number and date are on an earlier voucher of this file: only the first is imported.'));
    return out('duplicate');
  }
  if (key) seen.add(key);
  const live = key ? ctx.live.get(`${source}|${key}`) : null;
  if (live) {
    problems.push(problem('info', 'DUP_IN_BOOKS', `Already in the books as ${live.number ?? `a ${live.status} entry`}${live.status === 'posted' ? '' : ` (${live.status})`}.`, { voucher_id: live.id }));
    return { ...out('duplicate'), voucher_id: live.id };
  }
  const before = ctx.imported.get(`${typeKey}|${gaNormName(row.number)}|${row.date}`);
  if (row.number && before) {
    problems.push(problem('info', 'DUP_IMPORTED', `${row.tally_type} ${row.number} of ${row.date} was imported before (import ${before.import_id}, row ${before.row_no}) as ${before.number}.`, { voucher_id: before.voucher_id }));
    return { ...out('duplicate'), voucher_id: before.voucher_id };
  }
  // The number it keeps, and whether the books hold it already (plan 2026-11-23-ga-own-invoicing Task 12; design §8.11, §8.17). Tally's
  // rows only: a spreadsheet's numbers go in as references, as before. A sales invoice keeps Tally's number as its voucher number
  // (issued_number), so no voucher of any book may carry it; a credit note keeps it as its reference, its document number, which no other
  // credit note of the book may carry in the same financial year; a debit note is not checked (Tally's share their numbers with its credit
  // notes). The row's own voucher, found again by its GUID, is no clash. An invoice or note Tally issued after the switch still goes in.
  let issued = null;
  if (source === 'tally') {
    const number = typeof row.number === 'string' ? row.number.trim() : '';
    const notMine = h => !(h.source_type === source && h.source_key === key);
    const holder = !number ? null
      : chosen === 'sales' ? (ctx.numbersHeld?.get(number.toUpperCase()) ?? []).find(notMine)
        : chosen === 'credit_note' ? (ctx.docNumbersHeld?.get(`${gaArapFyStart(row.date)}|${number.toUpperCase()}`) ?? []).find(notMine) : null;
    if (holder) problems.push(problem('error', 'NUMBER_TAKEN', gaTakenSentence(number, holder, ctx)));
    else if (chosen === 'sales' && number) {
      if (gaGstNumberOk(number)) issued = number;
      else {
        problems.push(problem('warning', 'NUMBER_NOT_GST', `Tally's number ${number} isn't one a GST invoice may carry (${GA_GST_NUMBER_MAX} characters at most, of `
          + `letters, numerals, "-" and "/"), so this invoice takes General Accounting's own number and keeps ${number} as its reference.`));
      }
    }
    if (ctx.switchFrom && row.date && row.date >= ctx.switchFrom && ['sales', 'credit_note', 'debit_note'].includes(chosen)) {
      problems.push(problem('warning', 'AFTER_SWITCH', `Tally issued this on ${row.date}, after General Accounting took over on ${ctx.switchFrom}. It is imported `
        + 'because it was really issued: check why it was made in Tally.'));
    }
  }
  problems.push(...fileProblems, ...fileNotes);
  problems.push(...gaDateProblems(ctx, row.date));

  // The lines: each ledger known (or to be made), the bills split onto the party lines. On a purchase, and a debit note to a vendor, a line
  // on Tally's single GST ledger goes to its Input ledger (the GST split, R16): so the plan, and the GST row, are the purchase side's.
  const lines = [];
  const picks = [];
  const purchaseSide = chosen === 'purchase' || (chosen === 'debit_note' && gaMigVendorParty(ctx, map, row));
  let partyKey = null;
  (row.lines ?? []).forEach((l, i) => {
    const where = `Line ${i + 1} (${l.ledger_name || 'no ledger'})`;
    const lkey = gaNormName(l.ledger_name);
    const pick = map.ledgers.get(lkey) ?? null;
    let ledger = null;
    let createGroup = null;
    if (!lkey) problems.push(problem('error', 'LEDGER_MISSING', `${where} names no ledger.`));
    else if (!pick) problems.push(problem('error', 'LEDGER_UNMAPPED', `"${l.ledger_name}" isn't a ledger of the books: map it to one, or choose a group to create it under.`));
    else if (pick.action === 'match') {
      ledger = ctx.ledgerById.get(pick.ledger_id) ?? null;
      if (ledger && purchaseSide && ctx.splitInputOf?.has(ledger.id)) ledger = ctx.ledgerById.get(ctx.splitInputOf.get(ledger.id)) ?? ledger;
      if (!ledger) problems.push(problem('error', 'LEDGER_UNMAPPED', `"${l.ledger_name}" is mapped to a ledger that isn't in the books any more.`));
      else if (!ledger.active) problems.push(problem('error', 'LEDGER_INACTIVE', `${where}: ${ledger.name} is switched off and takes no new postings.`));
    } else if (pick.action === 'create') {
      createGroup = ctx.groupById.get(pick.group_id) ?? null;
      if (!createGroup) problems.push(problem('error', 'LEDGER_UNMAPPED', `"${l.ledger_name}" is to be created under a group that isn't in the books.`));
    }
    const isParty = ledger ? ledger.is_party : createGroup ? createGroup.is_party : false;
    const isBankCash = ledger ? ledger.is_bank_cash : createGroup ? createGroup.is_bank_cash : false;
    const debit = l.debit_paise > 0;
    const amount = debit ? l.debit_paise : l.credit_paise;
    if ((l.debit_paise > 0) === (l.credit_paise > 0)) problems.push(problem('error', 'BAD_LINE', `${where} needs a debit or a credit, not both and not neither.`));
    const base = { key: lkey, ledger_id: ledger?.id ?? null, create_group_id: createGroup?.id ?? null, is_bank_cash: isBankCash, is_party: isParty };
    if (isParty && !partyKey) partyKey = lkey;
    const bills = l.bills ?? [];
    if (bills.length && !isParty) {
      problems.push(problem('warning', 'BILLS_NOT_PARTY', `${where} has bill allocations, which General Accounting keeps on party ledgers only: they are left out, and the line goes in whole.`));
    }
    const side = debit ? 'dr' : 'cr';
    let left = amount;
    if (isParty) {
      for (const b of bills) {
        if (!b.type) { problems.push(problem('warning', 'BILL_TYPE_UNKNOWN', `${where}: the bill "${b.name}" has a type Tally does not use: it goes on account.`)); continue; }
        if (b.type === 'on_account' || !b.name || b.amount_paise <= 0) continue;
        if (b.side && b.side !== side) {
          problems.push(problem('warning', 'BILL_OTHER_SIDE', `${where}: the bill "${b.name}" is on the other side of the line: it is left on account.`));
          continue;
        }
        const part = Math.min(b.amount_paise, left);
        if (part < b.amount_paise) problems.push(problem('warning', 'BILLS_EXCEED', `${where}: the bills add up to more than the line; "${b.name}" takes ${inr(part)} of ${inr(b.amount_paise)}.`));
        if (part <= 0) continue;
        left -= part;
        const ref = b.name.slice(0, 100);
        if (b.name.length > 100) problems.push(problem('warning', 'BILL_REF_LONG', `${where}: the bill "${b.name.slice(0, 40)}…" is cut to 100 characters.`));
        const raising = b.type === 'new_ref';
        // A purchase's bill is dated the supplier's invoice date (Tally's reference date), else the voucher's (the Compliance slice's
        // convention); any other raising line takes the voucher's date from the post hook.
        const purchaseLike = chosen === 'purchase' || chosen === 'debit_note';
        lines.push({
          ...base, debit_paise: debit ? part : 0, credit_paise: debit ? 0 : part, bill_ref: ref,
          bill_date: raising ? (row.reference_date ?? (purchaseLike ? row.date : null)) : null,
          due_date: raising ? b.due_date ?? null : null, bill_type: b.type,
        });
        if (b.type === 'agst_ref') picks.push({ key: lkey, ref, amount_paise: part });
      }
    }
    if (left > 0 || amount === 0) {
      lines.push({ ...base, debit_paise: debit ? left : 0, credit_paise: debit ? 0 : left, bill_ref: null, bill_date: null, due_date: null, bill_type: null });
    }
  });
  if (lines.length > GA_MIG_VOUCHER_LINES) {
    problems.push(problem('error', 'TOO_MANY_LINES', `With its bills split out it has ${lines.length} lines; a voucher takes ${GA_MIG_VOUCHER_LINES}. Split it in Tally, or import it from a spreadsheet in parts.`));
  }
  const balance = gaBalanceProblem(lines);
  if (balance) problems.push(problem('error', balance.code === 'GA_UNBALANCED' ? 'UNBALANCED' : balance.code === 'GA_TOO_FEW_LINES' ? 'TOO_FEW_LINES' : 'BAD_LINE', balance.message));
  else if (chosen && GA_MIG_TYPES.includes(chosen)) {
    const shape = gaShapeProblem(chosen, lines);
    if (shape) {
      const hint = chosen === 'journal' ? ' Map this type to Payment, Receipt or Contra, or leave the voucher out.' : ' Map the type to the one these lines are.';
      problems.push(problem('error', 'SHAPE', `${shape.message}${hint}`));
    }
  }
  // A voucher entered by hand with the same type, date and reference may be this one.
  const ref = row.reference || row.number;
  if (chosen && ref) {
    const hand = ctx.handed.get(`${chosen}|${row.date}|${gaNormName(ref)}`) ?? [];
    if (hand.length) problems.push(problem('warning', 'DUP_LIKELY', `A ${GA_TYPE_LABEL(chosen).toLowerCase()} of ${row.date} with reference ${ref} is already in the books (${hand.map(h => h.number).join(', ')}): leave this row out if it is the same entry.`, { voucher_id: hand[0].id }));
  }
  const errors = problems.some(p => p.level === 'error');
  const total = lines.reduce((s, l) => s + l.debit_paise, 0);
  const plan = errors ? null : {
    voucher_type: chosen, voucher_date: row.date,
    narration: row.narration || null,
    reference: (chosen === 'purchase' || chosen === 'debit_note') && row.reference ? row.reference : (row.number || row.reference || null),
    issued_number: issued,
    party_key: gaNormName(row.party_name) && map.ledgers.has(gaNormName(row.party_name)) ? gaNormName(row.party_name) : partyKey,
    lines, picks, total_paise: total,
  };
  return { status: errors ? 'error' : 'ok', problems, plan, total_paise: total };
}

// A masters row checked: { status, problems, plan }. The plan of a group is { kind: 'group', name, parent }; of a ledger { kind:
// 'ledger', name, parent, master: { gstin, pan, state_code, gst_registration, credit_days, tax_role }, party }. `parent` is
// { group_id } or { create_key }.
export function gaMigCheckMaster(row, ctx, mm, { seen = new Set(), skips = {} } = {}) {
  const problems = [
    ...(row.details?.file_problems ?? []).map(p => problem('warning', 'FILE', p)),
    ...(row.details?.file_notes ?? []).map(p => problem('warning', 'FILE_NOTE', p)),
  ];
  const out = (status, plan = null, extra = {}) => ({ status, problems, plan, ...extra });
  const key = gaNormName(row.name);
  if (skips[row.id] === 'skip') { problems.push(problem('info', 'ROW_SKIPPED', 'Left out by you.')); return out('skipped'); }
  if (!key || row.details?.no_name) { problems.push(problem('error', 'NAME_MISSING', 'No name.')); return out('error'); }
  const twiceKey = `${row.kind}|${key}`;
  if (seen.has(twiceKey)) { problems.push(problem('error', 'DUP_IN_FILE', `"${row.name}" is in the file twice: only the first is imported.`)); return out('duplicate'); }
  seen.add(twiceKey);

  if (row.kind === 'group') {
    const g = mm.groups.find(x => x.row_id === row.id);
    if (g?.chosen.action === 'skip') { problems.push(problem('info', 'ROW_SKIPPED', 'Left out by you.')); return out('skipped'); }
    if (g?.chosen.action === 'match') {
      const target = ctx.groupById.get(g.chosen.group_id);
      problems.push(problem('info', 'EXISTS', target && gaNormName(target.name) === key ? `Already in the books as ${target.name}.` : `Mapped to the group ${target?.name ?? '?'}: nothing is made.`));
      return out('duplicate', null, { created_id: target?.id ?? null });
    }
    if (!gaNormName(row.parent_name)) {
      problems.push(problem('error', 'PRIMARY', `"${row.name}" is a primary group in Tally. General Accounting keeps Tally's primary groups and adds sub-groups under them: map it to one of the book's groups, or leave it out.`));
      return out('error');
    }
    const parent = mm.resolve(row.parent_name);
    if (!parent) {
      problems.push(problem('error', 'PARENT_UNKNOWN', `Its parent "${row.parent_name}" isn't a group of the books, nor one this file makes: map the parent to a group, or leave it out.`));
      return out('error');
    }
    if (parent.create_key === key) { problems.push(problem('error', 'LOOP', `"${row.name}" would sit under itself.`)); return out('error'); }
    return out('ok', { kind: 'group', name: row.name, parent });
  }

  // A ledger.
  const existing = gaLedgerByName(ctx, key);
  if (existing) {
    problems.push(problem('info', 'EXISTS', `Already in the books as ${existing.ledger.name}${existing.source === 'saved' ? ' (mapped before)' : ''}.`));
    return out('duplicate', null, { created_id: existing.ledger.id });
  }
  // Tally names often drift by a dash or a dot from what the books already hold ('Purchase - Board' beside 'Purchase — Board'):
  // said at the dry run, so the person maps it before a second ledger is made. Never a refusal.
  const like = gaLedgersLike(ctx, row.name);
  if (like.length) {
    problems.push(problem('warning', 'LOOKS_LIKE', `"${row.name}" looks like ${like.map(l => `"${l.name}"`).join(', ')} in the books: the names differ only in `
      + 'punctuation or spacing. Map it to that ledger if it is the same one; left as it is, a new ledger is made.'));
  }
  const parent = mm.resolve(row.parent_name);
  if (!parent) {
    problems.push(problem('error', 'PARENT_UNKNOWN', gaNormName(row.parent_name)
      ? `Its group "${row.parent_name}" isn't a group of the books, nor one this file makes: map that group, or leave the ledger out.`
      : 'It names no group to sit under.'));
    return out('error');
  }
  const d = row.details ?? {};
  const master = {};
  // GSTIN, PAN and state: what the ledger master would refuse is left off, with a warning; the GSTIN's PAN and state are its own.
  if (row.gstin) {
    const p = gaGstinProblem(row.gstin);
    if (p) problems.push(problem('warning', 'GSTIN_BAD', `${p} It is not saved on the ledger.`));
    else master.gstin = gaTaxId(row.gstin);
  }
  if (row.pan) {
    const p = gaPanProblem(row.pan);
    if (p) problems.push(problem('warning', 'PAN_BAD', `${p} It is not saved on the ledger.`));
    else if (master.gstin && gaPanFromGstin(master.gstin) !== gaTaxId(row.pan)) {
      problems.push(problem('warning', 'PAN_MISMATCH', `The PAN ${gaTaxId(row.pan)} isn't the one in the GSTIN (${gaPanFromGstin(master.gstin)}): the GSTIN's is kept.`));
    } else master.pan = gaTaxId(row.pan);
  }
  const stateText = d.state_name || row.state_code || '';
  if (stateText) {
    const code = gaMigStateCode(stateText);
    if (!code) problems.push(problem('warning', 'STATE_UNKNOWN', `The state "${stateText}" isn't one of the GST states: it is not saved.`));
    else if (master.gstin && gaStateOfGstin(master.gstin) !== code) {
      problems.push(problem('warning', 'STATE_MISMATCH', `The state ${stateText} isn't the GSTIN's (${GA_IN_STATES[gaStateOfGstin(master.gstin)]}): the GSTIN's is kept.`));
    } else master.state_code = code;
  }
  const registration = d.gst_registration_type ? gaMigRegistrationOf(d.gst_registration_type) : null;
  if (d.gst_registration_type && !registration && gaNormName(d.gst_registration_type) !== 'unknown') {
    problems.push(problem('warning', 'REGISTRATION_UNKNOWN', `The GST registration "${d.gst_registration_type}" isn't one the ledger master knows: it is not saved.`));
  }
  if (registration) {
    const holds = !['unregistered', 'consumer', 'overseas'].includes(registration);
    if (master.gstin && !holds) problems.push(problem('warning', 'REGISTRATION_MISMATCH', `A ledger registered as ${registration} has no GSTIN: the registration is not saved.`));
    else master.gst_registration = registration;
  }
  if (Number.isInteger(d.credit_days)) master.credit_days = d.credit_days;
  const role = gaMigTaxRoleOf({ name: row.name, tax_type: d.tax_type, gst_duty_head: d.gst_duty_head });
  if (role) master.tax_role = role;
  if (d.opening_paise) {
    problems.push(problem('info', 'OPENING', `Opening balance ${drcr(d.opening_paise)}${(d.opening_bills ?? []).length ? ` in ${plural(d.opening_bills.length, 'bill')}` : ''}: send the openings to Setup › Opening Balances.`));
  }
  const partyRow = mm.parties.find(p => p.row_id === row.id) ?? null;
  const party = partyRow?.chosen ?? null;
  if (party) problems.push(problem('info', 'PARTY_LINK', `Linked to the ERP ${party.party_type} ${party.party_name ?? `#${party.party_id}`}.`));
  else if (partyRow?.decision === 'add') problems.push(problem('info', 'PARTY_ADD', 'To be added to the ERP (the additions list): the ledger is linked once the ERP has it.'));
  else if (partyRow?.decision === 'ledger_lines') problems.push(problem('info', 'PARTY_LEDGER_LINES', 'Never an ERP party: its item lines come in as ledger lines.'));
  // Its Tally mailing sets, proposed as its addresses (design §8.17): a party's ledger only.
  const staged = Array.isArray(d.addresses) ? d.addresses : [];
  const addresses = staged.length && mm.kindOf?.(parent)?.is_party ? staged : [];
  if (addresses.length) {
    for (const note of d.address_notes ?? []) problems.push(problem('warning', 'ADDRESS', note));
    const main = addresses[addresses.length - 1];
    problems.push(problem('info', 'ADDRESSES', `${plural(addresses.length, 'address', 'addresses')} from Tally: ${main.label}`
      + `${main.state_code ? ` (${GA_IN_STATES[main.state_code]})` : ''} is its billing and shipping address.`));
  }
  return out('ok', { kind: 'ledger', name: row.name, parent, master, party, addresses });
}

// ── Staging an upload ────────────────────────────────────────────────────────────────────────

const gaImportOut = row => ({
  id: row.id, book_id: row.book_id, purpose: row.purpose, as_at: row.as_at, status: row.status, file_names: row.file_names,
  uploaded_by: row.uploaded_by, uploaded_at: row.uploaded_at, summary: row.summary,
});

// Stage an upload and check it (POST /general-accounting/migration/imports). Returns the import's id. The rows go in one statement each
// list (column arrays, so no count meets Postgres' limit on parameters), in the file's order (masters: groups parents first, then the
// ledgers), and are checked at once (gaMigRevalidate), so the view that answers says what each is.
export async function gaMigCreateImport(qc, oc, input, actor) {
  const by = gaActing(actor);
  const up = gaMigCleanUpload(input);
  const book = await oc('SELECT id, code, books_begin FROM ga_books WHERE id = $1', [up.bookId]);
  if (!book) throw gaBad("That book couldn't be found.", 'book_id');
  const dates = up.purpose === 'vouchers' || up.purpose === 'orders' ? up.vouchers.map(v => v.date).filter(Boolean).sort() : [];
  // An orders upload's entries keep the key a voucher is found by (its GUID), and are grouped into orders (R6).
  const orderEntries = up.purpose === 'orders' ? up.vouchers.map(v => ({ ...v, source_key: gaMigSourceKey(up.source, v) })) : null;
  const orderGroups = orderEntries ? gaMigOrderGroups(orderEntries) : null;
  // What the grouping leaves out of orders is said on the import: an entry with no date it can be read on, a line with no order number.
  const orderNotes = [];
  if (orderEntries) {
    const live = orderEntries.filter(v => !v.cancelled && !v.optional);
    const undated = live.filter(v => !v.date).length;
    const loose = live.filter(v => v.date).reduce((n, v) => n + v.inventory.length, 0) - orderGroups.reduce((n, g) => n + g.lines.length, 0);
    if (undated) orderNotes.push(`${plural(undated, 'Sales Order entry', 'Sales Order entries')} ${undated === 1 ? 'has' : 'have'} no date that can be read, so ${undated === 1 ? 'it is' : 'they are'} left out.`);
    if (loose) orderNotes.push(`${plural(loose, 'Sales Order line')} ${loose === 1 ? 'names' : 'name'} no order number, so ${loose === 1 ? 'it belongs' : 'they belong'} to no order and ${loose === 1 ? 'is' : 'are'} left out.`);
  }
  let asAt;
  let counts;
  switch (up.purpose) {
    case 'masters':
      asAt = gaDayBefore(book.books_begin);
      counts = { groups: up.groups.length, ledgers: up.ledgers.length, voucher_types: up.voucherTypes.length };
      break;
    case 'items': {
      asAt = plantDateStr();
      const n = kind => up.items.filter(r => r.kind === kind).length;
      counts = { stock_items: n('stock_item'), stock_groups: n('stock_group'), units: n('unit') };
      break;
    }
    case 'orders':
      asAt = dates[dates.length - 1] ?? plantDateStr();
      counts = { entries: up.vouchers.length, orders: orderGroups.length, order_lines: orderGroups.reduce((n, g) => n + g.lines.length, 0) };
      break;
    default:
      asAt = dates[dates.length - 1] ?? plantDateStr();
      counts = { vouchers: up.vouchers.length, lines: up.vouchers.reduce((n, v) => n + v.lines.length, 0),
        item_lines: up.vouchers.reduce((n, v) => n + v.inventory.length, 0) };
  }
  const summary = {
    source: up.source, company: up.company, stage: 'staged', parse_problems: [...up.parseProblems, ...orderNotes], uploaded_by_id: by.id, mapping: {},
    counts, date_from: dates[0] ?? null, date_to: dates[dates.length - 1] ?? null,
    voucher_types: up.purpose === 'masters' ? up.voucherTypes : undefined,
  };
  const imp = await oc(
    `INSERT INTO ga_imports (book_id, purpose, as_at, file_names, uploaded_by, summary)
     VALUES ($1, $2, $3, $4::text[], $5, $6::jsonb) RETURNING ${GA_IMPORT_COLS}`,
    [book.id, up.purpose, asAt, up.fileName ? [up.fileName] : [], by.name, JSON.stringify(summary)]);

  if (up.purpose === 'items') {
    await qc(
      `INSERT INTO ga_import_items (book_id, import_id, row_no, kind, source_key, name, parent_name, details, usage, created_by_id, created_by)
       SELECT $1, $2, u.n::int, u.kind, u.source_key, NULLIF(u.name, ''), NULLIF(u.parent, ''), u.details::jsonb, u.usage::jsonb, $3, $4
         FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[]) WITH ORDINALITY AS u(kind, source_key, name, parent, details, usage, n)`,
      [book.id, imp.id, by.id, by.name, up.items.map(r => r.kind), up.items.map(r => r.source_key), up.items.map(r => r.name),
        up.items.map(r => r.parent_name ?? ''), up.items.map(r => JSON.stringify(r.details)), up.items.map(r => JSON.stringify(r.usage))]);
  } else if (up.purpose === 'orders') {
    await gaMigOrderStage(qc, oc, imp, orderEntries);
  } else if (up.purpose === 'masters') {
    const groups = gaMigGroupOrder(up.groups);
    const rows = [
      ...groups.map(g => ({ kind: 'group', name: g.name, parent: g.parent, gstin: null, pan: null, state: null, details: g.name ? {} : { no_name: true } })),
      ...up.ledgers.map(l => ({
        kind: 'ledger', name: l.name, parent: l.parent, gstin: l.gstin || null, pan: l.pan || null, state: gaMigStateCode(l.state_name) ?? null,
        details: {
          state_name: l.state_name || null, gst_registration_type: l.gst_registration_type || null, bill_wise: l.bill_wise, credit_days: l.credit_days,
          opening_paise: l.opening_paise, opening_bills: l.opening_bills, mailing_name: l.mailing_name || null, address: l.address,
          pincode: l.pincode || null, email: l.email || null, phone: l.phone || null, tax_type: l.tax_type || null, gst_duty_head: l.gst_duty_head || null,
          addresses: l.addresses, address_notes: l.address_notes,
          file_problems: l.file_problems, file_notes: l.file_notes, ...(l.name ? {} : { no_name: true }),
        },
      })),
    ];
    if (rows.length) {
      await qc(
        `INSERT INTO ga_import_masters (book_id, import_id, row_no, kind, name, parent_name, gstin, pan, state_code, details, created_by_id, created_by)
         SELECT $1, $2, u.n::int, u.kind, u.name, NULLIF(u.parent, ''), u.gstin, u.pan, u.state, u.details::jsonb, $3, $4
           FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[]) WITH ORDINALITY
                AS u(kind, name, parent, gstin, pan, state, details, n)`,
        [book.id, imp.id, by.id, by.name, rows.map(r => r.kind), rows.map(r => r.name || '(no name)'), rows.map(r => r.parent ?? ''),
          rows.map(r => r.gstin), rows.map(r => r.pan), rows.map(r => r.state), rows.map(r => JSON.stringify(r.details))]);
    }
  } else {
    const rows = up.vouchers.map(v => ({ ...v, source_key: gaMigSourceKey(up.source, v) }));
    await qc(
      `INSERT INTO ga_import_vouchers (book_id, import_id, row_no, source_key, tally_type, voucher_number, voucher_date, narration, reference,
                                       party_name, lines, inventory, header, problems, created_by_id, created_by)
       SELECT $1, $2, u.n::int, u.source_key, NULLIF(u.tally_type, ''), NULLIF(u.number, ''), u.date, NULLIF(u.narration, ''), NULLIF(u.reference, ''),
              NULLIF(u.party, ''), u.lines::jsonb, u.inventory::jsonb, NULLIF(u.header, 'null')::jsonb, u.extra::jsonb, $3, $4
         FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[])
              WITH ORDINALITY AS u(source_key, tally_type, number, date, narration, reference, party, lines, inventory, header, extra, n)`,
      [book.id, imp.id, by.id, by.name, rows.map(r => r.source_key), rows.map(r => r.tally_type), rows.map(r => r.number), rows.map(r => r.date),
        rows.map(r => r.narration), rows.map(r => r.reference), rows.map(r => r.party_name),
        rows.map(r => JSON.stringify(r.lines)), rows.map(r => JSON.stringify(r.inventory ?? [])), rows.map(r => JSON.stringify(r.header ?? null)),
        // The file's own facts the check needs and the table has no column for ride as the row's first, informational problem:
        rows.map(r => JSON.stringify([{ level: 'info', code: 'FILE_FACTS', message: 'As read from the file.', facts: {
          cancelled: r.cancelled, optional: r.optional, reference_date: r.reference_date, date_text: r.date_text, sheet_rows: r.sheet_rows,
          file_problems: r.file_problems, file_notes: r.file_notes,
        } }]))]);
  }
  await gaAudit(qc, {
    bookId: book.id, entity: 'import', entityId: imp.id, action: 'upload', userId: by.id, userName: by.name, source: 'import',
    after: { purpose: up.purpose, source: up.source, file_names: imp.file_names, counts: summary.counts, company: up.company },
  });
  await gaMigRevalidate(qc, oc, imp.id, by, { audit: false });
  return imp.id;
}

// ── Reading staged rows ──────────────────────────────────────────────────────────────────────

// The columns a staged voucher row is read with.
const GA_VOUCHER_ROW_COLS = 'id, row_no, source_key, tally_type, voucher_number, voucher_date, narration, reference, party_name, lines, inventory, header, came_as, '
  + 'status, problems, voucher_id';

// A staged voucher row with the file's facts lifted off its first problem (gaMigCreateImport keeps them there).
function gaVoucherRowOf(r) {
  const problems = Array.isArray(r.problems) ? r.problems : [];
  const factsRow = problems.find(p => p?.code === 'FILE_FACTS');
  const facts = factsRow?.facts ?? {};
  return {
    id: r.id, row_no: r.row_no, source_key: r.source_key, tally_type: r.tally_type ?? '', number: r.voucher_number ?? '', date: r.voucher_date,
    narration: r.narration ?? '', reference: r.reference ?? '', party_name: r.party_name ?? '', lines: Array.isArray(r.lines) ? r.lines : [],
    inventory: Array.isArray(r.inventory) ? r.inventory : [], header: isObject(r.header) ? r.header : null, came_as: r.came_as ?? null,
    status: r.status, voucher_id: r.voucher_id, problems: problems.filter(p => p?.code !== 'FILE_FACTS'), facts,
    cancelled: facts.cancelled === true, optional: facts.optional === true, reference_date: facts.reference_date ?? null,
    date_text: facts.date_text ?? null, sheet_rows: facts.sheet_rows ?? null, file_problems: facts.file_problems ?? [],
    file_notes: facts.file_notes ?? [],
  };
}
const gaKeepFacts = (row, problems) => [{ level: 'info', code: 'FILE_FACTS', message: 'As read from the file.', facts: row.facts }, ...problems];

async function gaVoucherRows(rd, importId) {
  return (await rd(
    `SELECT ${GA_VOUCHER_ROW_COLS}
       FROM ga_import_vouchers WHERE import_id = $1 ORDER BY row_no`, [importId])).map(gaVoucherRowOf);
}
async function gaMasterRows(rd, importId) {
  return rd(
    `SELECT id, row_no, kind, name, parent_name, gstin, pan, state_code, details, status, problems, created_id
       FROM ga_import_masters WHERE import_id = $1 ORDER BY row_no`, [importId]);
}
async function gaItemRows(rd, importId) {
  return rd(
    `SELECT id, row_no, kind, source_key, name, parent_name, details, usage, status, problems
       FROM ga_import_items WHERE import_id = $1 ORDER BY row_no`, [importId]);
}

// The ERP's customers and vendors, for a masters import's party proposals (active ones only, as the opening import proposes them).
const gaErpParties = rd => rd(`SELECT 'customer' AS party_type, id, name, gstin, active = 1 AS active FROM customers
                               UNION ALL SELECT 'vendor' AS party_type, id, name, gstin, active = 1 AS active FROM vendors`);

// The import a route names, its book, and that it is one of this slice's (purpose masters or vouchers): an opening import is Setup's.
export async function gaMigImportOf(value, req) {
  const { id, bookId } = await gaImportBookOf(value, req);
  const imp = await one(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1`, [id]);
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) throw gaMissing();
  return { id, bookId, imp };
}

// The maps of a vouchers import as the checks read them: types and ledgers by key.
function gaMapsOf(mapping) {
  return {
    types: new Map(mapping.voucher_types.map(t => [t.key, t.chosen])),
    ledgers: new Map(mapping.ledgers.filter(l => l.chosen).map(l => [l.key, l.chosen])),
  };
}

// Check every row of an import again and write what each is (status, problems). Rows already imported are left as they are. Takes the
// import FOR UPDATE first, so a commit and a check of one import go one after the other. `audit`: write a 'check' row (an explicit
// check does; the upload and a mapping write their own).
export async function gaMigRevalidate(qc, oc, importId, actor, { audit = true } = {}) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) throw gaMissing();
  if (imp.status === 'discarded') throw gaError(409, 'GA_BAD_INPUT', 'This import was discarded. Upload the file again.');
  const mapping = imp.summary?.mapping ?? {};
  const skips = mapping.rows ?? {};
  const updates = [];
  switch (gaMigPurpose(imp)) {
  case 'vouchers': {
    const rows = await gaVoucherRows(qc, imp.id);
    const source = imp.summary?.source === 'sheet' ? 'sheet' : 'tally';
    const ctx = await gaMigContext(qc, imp.book_id, { sources: [source], dateFrom: imp.summary?.date_from, dateTo: imp.summary?.date_to, excludeImport: imp.id,
      numbers: rows.map(r => r.number) });
    const map = gaMapsOf(gaMigVoucherMapping(ctx, rows, mapping));
    const seen = new Set(rows.filter(r => r.status === 'imported').map(r => r.source_key));
    for (const r of rows) {
      if (r.status === 'imported') continue;
      const checked = gaMigCheckVoucher(r, ctx, map, { seen, skips, source });
      updates.push({ id: r.id, status: checked.status, problems: gaKeepFacts(r, checked.problems), voucher_id: checked.voucher_id ?? null });
    }
    if (updates.length) {
      await qc(
        `UPDATE ga_import_vouchers t SET status = u.status, problems = u.problems::jsonb, voucher_id = COALESCE(u.voucher_id, t.voucher_id)
           FROM unnest($1::int[], $2::text[], $3::text[], $4::int[]) AS u(id, status, problems, voucher_id)
          WHERE t.id = u.id AND t.status <> 'imported'`,
        [updates.map(u => u.id), updates.map(u => u.status), updates.map(u => JSON.stringify(u.problems)), updates.map(u => u.voucher_id)]);
    }
    break;
  }
  case 'items': {
    const rows = await gaItemRows(qc, imp.id);
    for (const r of rows) {
      if (r.status === 'imported') continue;
      const checked = gaMigCheckItem(r, { rows, skips });
      updates.push({ id: r.id, status: checked.status, problems: checked.problems });
    }
    if (updates.length) {
      await qc(
        `UPDATE ga_import_items t SET status = u.status, problems = u.problems::jsonb
           FROM unnest($1::int[], $2::text[], $3::text[]) AS u(id, status, problems) WHERE t.id = u.id AND t.status <> 'imported'`,
        [updates.map(u => u.id), updates.map(u => u.status), updates.map(u => JSON.stringify(u.problems))]);
    }
    break;
  }
  case 'orders': {
    const rows = await gaMigOrderRows(qc, imp.id);
    const open = rows.filter(r => r.status !== 'imported');
    const ctx = await gaMigOrderContext(qc, imp.book_id, open, { ledgerOf: await gaOrderLedgerOf(qc, imp.book_id), skips });
    for (const r of open) {
      const checked = gaMigCheckOrder(r, ctx);
      updates.push({ id: r.id, status: checked.status, problems: checked.problems, order_id: checked.order_id ?? null });
    }
    if (updates.length) {
      await qc(
        `UPDATE ga_import_orders t SET status = u.status, problems = u.problems::jsonb, order_id = u.order_id
           FROM unnest($1::int[], $2::text[], $3::text[], $4::int[]) AS u(id, status, problems, order_id) WHERE t.id = u.id AND t.status <> 'imported'`,
        [updates.map(u => u.id), updates.map(u => u.status), updates.map(u => JSON.stringify(u.problems)), updates.map(u => u.order_id)]);
    }
    break;
  }
  default: {
    const rows = await gaMasterRows(qc, imp.id);
    const ctx = await gaMigContext(qc, imp.book_id);
    const mm = gaMigMasterMapping(ctx, rows, mapping, await gaErpParties(qc));
    const seen = new Set(rows.filter(r => r.status === 'imported').map(r => `${r.kind}|${gaNormName(r.name)}`));
    for (const r of rows) {
      if (r.status === 'imported') continue;
      const checked = gaMigCheckMaster(r, ctx, mm, { seen, skips });
      updates.push({ id: r.id, status: checked.status, problems: checked.problems, created_id: checked.created_id ?? null });
    }
    if (updates.length) {
      await qc(
        `UPDATE ga_import_masters t SET status = u.status, problems = u.problems::jsonb, created_id = u.created_id
           FROM unnest($1::int[], $2::text[], $3::text[], $4::int[]) AS u(id, status, problems, created_id)
          WHERE t.id = u.id AND t.status <> 'imported'`,
        [updates.map(u => u.id), updates.map(u => u.status), updates.map(u => JSON.stringify(u.problems)), updates.map(u => u.created_id)]);
    }
  }
  }
  const counts = await gaMigStatusCounts(qc, imp);
  const summary = { ...(imp.summary ?? {}), stage: imp.summary?.stage === 'committed' ? 'committed' : (imp.summary?.stage === 'committing' ? 'committing' : 'checked'), status_counts: counts, checked_at: new Date().toISOString() };
  await qc('UPDATE ga_imports SET summary = $2::jsonb WHERE id = $1', [imp.id, JSON.stringify(summary)]);
  if (audit) {
    await gaAudit(qc, { bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'check', userId: by.id, userName: by.name, source: 'import', after: { status_counts: counts } });
  }
  return counts;
}

async function gaMigStatusCounts(rd, imp) {
  const table = gaRowsTable(imp);
  const rows = await rd(`SELECT status, COUNT(*)::int AS n FROM ${table} WHERE import_id = $1 GROUP BY status`, [imp.id]);
  const out = { ok: 0, error: 0, duplicate: 0, skipped: 0, imported: 0 };
  for (const r of rows) out[r.status] = r.n;
  return out;
}

// ── Mapping, saved ───────────────────────────────────────────────────────────────────────────

const GA_LEDGER_ACTIONS = ['match', 'create'];
// The person's mapping (PUT …/mapping), checked: { voucher_types: { key: type | 'skip' | null }, ledgers: { key: { action, ledger_id |
// group_id } | null }, groups: { key: { action: 'match', group_id } | { action: 'create' } | { action: 'skip' } }, parties: { key:
// { party_type, party_id } | null }, rows: { rowId: 'skip' | 'include' } }. A null forgets the choice (the proposal stands again).
export function gaMigCleanMapping(raw) {
  const body = isObject(raw) ? raw : {};
  const out = {};
  const keyed = (value, field, clean) => {
    if (value == null) return undefined;
    if (!isObject(value)) throw gaBad(`${field} is an object of name to choice.`, field);
    const entries = Object.entries(value);
    if (entries.length > GA_MIG_MAX.ledgers) throw gaBad(`${field} names too many.`, field);
    return Object.fromEntries(entries.map(([k, v]) => [gaNormName(k), v == null ? null : clean(v, `${field}.${k}`)]).filter(([k]) => k));
  };
  out.voucher_types = keyed(body.voucher_types, 'voucher_types', (v, f) => {
    if (v !== 'skip' && !GA_MIG_TYPES.includes(v)) throw gaBad(`${f} is one of ${[...GA_MIG_TYPES, 'skip'].join(', ')}.`, f);
    return v;
  });
  out.ledgers = keyed(body.ledgers, 'ledgers', (v, f) => {
    if (!isObject(v) || !GA_LEDGER_ACTIONS.includes(v.action)) throw gaBad(`${f} is { action: 'match', ledger_id } or { action: 'create', group_id }.`, f);
    if (v.action === 'match') {
      const id = gaIdOf(v.ledger_id);
      if (id == null) throw gaBad(`${f} names no ledger.`, f);
      return { action: 'match', ledger_id: id };
    }
    const id = gaIdOf(v.group_id);
    if (id == null) throw gaBad(`${f} names no group to create the ledger under.`, f);
    return { action: 'create', group_id: id };
  });
  out.groups = keyed(body.groups, 'groups', (v, f) => {
    if (!isObject(v) || !['match', 'create', 'skip'].includes(v.action)) throw gaBad(`${f} is { action: 'match', group_id }, { action: 'create' } or { action: 'skip' }.`, f);
    if (v.action === 'match') {
      const id = gaIdOf(v.group_id);
      if (id == null) throw gaBad(`${f} names no group.`, f);
      return { action: 'match', group_id: id };
    }
    return { action: v.action };
  });
  out.parties = keyed(body.parties, 'parties', (v, f) => {
    if (!isObject(v)) throw gaBad(`${f} is { party_type, party_id }, { action: 'add' }, { action: 'ledger_lines' }, or null for no link.`, f);
    if (v.party_type === 'none' || v.action === 'unlinked') return { party_type: 'none' };
    // the two more ways out (design 2026-11-27 §8.4): added to the ERP's list, or never an ERP party (its item lines as ledger lines)
    if (v.action === 'add' || v.action === 'ledger_lines') return { action: v.action };
    if (v.action != null) throw gaBad(`${f}'s action is add, ledger_lines or unlinked.`, f);
    if (!['customer', 'vendor'].includes(v.party_type) || gaIdOf(v.party_id) == null) throw gaBad(`${f} is a customer or a vendor of the ERP, by id.`, f);
    return { party_type: v.party_type, party_id: gaIdOf(v.party_id) };
  });
  if (body.rows != null) {
    if (!isObject(body.rows)) throw gaBad('rows is an object of row id to skip or include.', 'rows');
    out.rows = Object.fromEntries(Object.entries(body.rows).map(([k, v]) => {
      if (gaIdOf(k) == null || !['skip', 'include'].includes(v)) throw gaBad('rows is an object of row id to skip or include.', 'rows');
      return [String(gaIdOf(k)), v];
    }));
  }
  return out;
}

// Save the person's mapping on the import (laid over what was kept), remember it for the book (ga_import_maps: a type, a matched ledger,
// a matched group), and check every row again. The ledger and group ids named must be the book's (409 GA_WRONG_BOOK otherwise).
export async function gaMigSaveMapping(qc, oc, importId, input, actor) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) throw gaMissing();
  if (imp.status !== 'draft') throw gaError(409, 'GA_BAD_INPUT', imp.status === 'used' ? 'This import is committed: its mapping is what it was.' : 'This import was discarded.');
  const asked = gaMigCleanMapping(input);
  const ledgerIds = Object.values(asked.ledgers ?? {}).filter(v => v?.action === 'match').map(v => v.ledger_id);
  const groupIds = [...Object.values(asked.ledgers ?? {}).filter(v => v?.action === 'create').map(v => v.group_id),
    ...Object.values(asked.groups ?? {}).filter(v => v?.action === 'match').map(v => v.group_id)];
  if (ledgerIds.length) {
    const found = new Set((await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])', [imp.book_id, ledgerIds])).map(r => r.id));
    if (ledgerIds.some(id => !found.has(id))) throw gaError(409, 'GA_WRONG_BOOK', "A ledger in the mapping isn't one of this book's ledgers.");
  }
  if (groupIds.length) {
    const found = new Set((await qc('SELECT id FROM ga_groups WHERE book_id = $1 AND id = ANY($2::int[])', [imp.book_id, groupIds])).map(r => r.id));
    if (groupIds.some(id => !found.has(id))) throw gaError(409, 'GA_WRONG_BOOK', "A group in the mapping isn't one of this book's groups.");
  }
  const before = imp.summary?.mapping ?? {};
  const merged = { ...before };
  for (const part of ['voucher_types', 'ledgers', 'groups', 'parties', 'rows']) {
    if (asked[part] === undefined) continue;
    const next = { ...(before[part] ?? {}) };
    for (const [k, v] of Object.entries(asked[part])) {
      if (v == null || v === 'include') delete next[k]; else next[k] = v;
    }
    merged[part] = next;
  }
  // The names the file spells, for the maps the book keeps.
  const names = new Map();
  switch (gaMigPurpose(imp)) {
    case 'vouchers':
      for (const r of await gaVoucherRows(qc, imp.id)) {
        names.set(`t|${gaNormName(r.tally_type)}`, r.tally_type);
        for (const l of r.lines) names.set(`l|${gaNormName(l.ledger_name)}`, l.ledger_name);
      }
      break;
    case 'items':
      break;      // an items import's choices are remembered by their own routes (Migration › Items)
    case 'orders':
      break;      // an orders import maps nothing of its own: its parties are the masters', its items Migration › Items'
    default:
      for (const r of await gaMasterRows(qc, imp.id)) {
        names.set(`${r.kind === 'group' ? 'g' : 'l'}|${gaNormName(r.name)}`, r.name);
        if (r.parent_name && !names.has(`g|${gaNormName(r.parent_name)}`)) names.set(`g|${gaNormName(r.parent_name)}`, r.parent_name);
      }
  }
  const remember = async (kind, key, name, target) => {
    if (!name) return;
    await qc(
      `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_type, target_ledger_id, target_group_id, created_by_id, created_by, updated_by_id, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9)
       ON CONFLICT (book_id, kind, source_key) DO UPDATE SET source_name = EXCLUDED.source_name, target_type = EXCLUDED.target_type,
         target_ledger_id = EXCLUDED.target_ledger_id, target_group_id = EXCLUDED.target_group_id, updated_by_id = $8, updated_by = $9, updated_at = now()`,
      [imp.book_id, kind, name, key, target.type ?? null, target.ledger_id ?? null, target.group_id ?? null, by.id, by.name]);
  };
  for (const [k, v] of Object.entries(asked.voucher_types ?? {})) if (v) await remember('voucher_type', k, names.get(`t|${k}`), { type: v });
  for (const [k, v] of Object.entries(asked.ledgers ?? {})) if (v?.action === 'match') await remember('ledger', k, names.get(`l|${k}`), { ledger_id: v.ledger_id });
  for (const [k, v] of Object.entries(asked.groups ?? {})) if (v?.action === 'match') await remember('group', k, names.get(`g|${k}`), { group_id: v.group_id });
  // A party's choice is the book's too (kind 'party', checked: a person made it), so the next import of the same masters proposes it.
  for (const [k, v] of Object.entries(asked.parties ?? {})) {
    if (!v || !names.get(`l|${k}`)) continue;
    const decision = v.action === 'add' || v.action === 'ledger_lines' ? v.action : v.party_type === 'none' ? 'unlinked' : 'match';
    await gaRememberParty(qc, imp.book_id, k, names.get(`l|${k}`), { decision, party_type: decision === 'match' ? v.party_type : null,
      party_id: decision === 'match' ? v.party_id : null, checked: true }, by);
  }

  await qc('UPDATE ga_imports SET summary = $2::jsonb WHERE id = $1', [imp.id, JSON.stringify({ ...(imp.summary ?? {}), mapping: merged })]);
  await gaAudit(qc, {
    bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'map', userId: by.id, userName: by.name, source: 'import',
    before: before, after: merged,
  });
  return gaMigRevalidate(qc, oc, imp.id, by, { audit: false });
}

// ── The view ─────────────────────────────────────────────────────────────────────────────────

// A staged row as a list shows it (no lines: GET …/rows/:rowId has them).
const gaVoucherRowOut = (r, ctx, map) => {
  const total = r.lines.reduce((s, l) => s + (l.debit_paise ?? 0), 0);
  const type = map?.types.get(gaNormName(r.tally_type)) ?? null;
  return {
    id: r.id, row_no: r.row_no, kind: 'voucher', status: r.status, voucher_date: r.date, date_text: r.date_text, tally_type: r.tally_type,
    voucher_type: type, voucher_number: r.number, reference: r.reference, party_name: r.party_name, narration: r.narration,
    total_paise: total, lines: r.lines.length, bills: r.lines.reduce((n, l) => n + (l.bills?.length ?? 0), 0), sheet_rows: r.sheet_rows,
    problems: r.problems, voucher: r.voucher_id ? ctx.vouchers.get(r.voucher_id) ?? { id: r.voucher_id } : null,
    // how it came in: through the bill form ('form'), or as a voucher with its accounts only ('voucher', a fallback); null for the rest
    came_as: r.came_as ?? null,
  };
};
// A staged items row as a list shows it: its use counted in lines.
const gaItemUse = u => (u ? (u.sales ?? 0) + (u.purchase ?? 0) + (u.credit_note ?? 0) + (u.debit_note ?? 0) + (u.orders ?? 0) : 0);
const gaItemRowOut = r => ({
  id: r.id, row_no: r.row_no, kind: r.kind, status: r.status, name: r.name, parent_name: r.parent_name, source_key: r.source_key,
  used: gaItemUse(r.usage), problems: Array.isArray(r.problems) ? r.problems : [],
});
// A staged orders row as a list shows it: its lines and entries counted (GET …/rows/:rowId has them).
const gaOrderRowOut = r => ({
  id: r.id, row_no: r.row_no, kind: 'order', status: r.status, party_name: r.party_name, order_no: r.order_no, order_date: r.order_date,
  due_date: r.due_date, our_ref: r.our_ref, source_key: r.source_key, entries: r.entries.length, lines: r.lines.length,
  preclosures: r.lines.filter(l => l.preclosure).length, problems: r.problems, order_id: r.order_id,
});
const gaMasterRowOut = r => ({
  id: r.id, row_no: r.row_no, kind: r.kind, status: r.status, name: r.name, parent_name: r.parent_name, gstin: r.gstin, pan: r.pan,
  state_code: r.state_code, opening_paise: r.details?.opening_paise ?? 0, opening_bills: (r.details?.opening_bills ?? []).length,
  problems: Array.isArray(r.problems) ? r.problems : [], created_id: r.created_id,
  addresses: Array.isArray(r.details?.addresses) ? r.details.addresses : [],
});

// The dry run of a vouchers import (PURE): what a commit would bring in now.
export function gaMigVoucherDryRun(rows, ctx, map, { source = 'tally', formCtx = null } = {}) {
  const byType = new Map();
  // what comes through the bill form, and what falls back and why (step 1 of the commit: the form's own, pure fallbacks)
  const forms = { through_form: 0, fallback: {} };
  const byLedger = new Map();
  const toCreate = new Map();
  let dr = 0;
  let count = 0;
  let taxRows = 0;
  for (const r of rows) {
    if (r.status !== 'ok') continue;
    const checked = gaMigCheckVoucher(r, ctx, map, { seen: new Set(), skips: {}, source });
    if (!checked.plan) continue;
    const p = checked.plan;
    count += 1;
    dr += p.total_paise;
    if (formCtx && source === 'tally' && GA_FORM_TYPES.includes(p.voucher_type)) {
      const f = gaMigFormOf(r, p, formCtx);
      if (f?.fallback) forms.fallback[f.fallback.code] = (forms.fallback[f.fallback.code] ?? 0) + 1;
      else if (f) forms.through_form += 1;
    }
    const t = byType.get(p.voucher_type) ?? { voucher_type: p.voucher_type, label: GA_TYPE_LABEL(p.voucher_type), count: 0, total_paise: 0 };
    t.count += 1; t.total_paise += p.total_paise;
    byType.set(p.voucher_type, t);
    for (const l of p.lines) {
      const ledger = l.ledger_id ? ctx.ledgerById.get(l.ledger_id) : null;
      const name = ledger?.name ?? (r.lines.find(x => gaNormName(x.ledger_name) === l.key)?.ledger_name ?? l.key);
      const key = l.ledger_id ? `id:${l.ledger_id}` : `new:${l.key}`;
      const e = byLedger.get(key) ?? { ledger_id: l.ledger_id, name, to_create: !l.ledger_id, debit_paise: 0, credit_paise: 0 };
      e.debit_paise += l.debit_paise; e.credit_paise += l.credit_paise;
      byLedger.set(key, e);
      if (!l.ledger_id && l.create_group_id) toCreate.set(l.key, { name, group: ctx.groupById.get(l.create_group_id)?.name ?? null });
    }
    if (['sales', 'purchase', 'credit_note', 'debit_note'].includes(p.voucher_type) && p.lines.some(l => {
      const ledger = l.ledger_id ? ctx.ledgerById.get(l.ledger_id) : null;
      return (ledger?.tax_role && GA_GST_ROLES.includes(ledger.tax_role)) || (ledger?.in_duties === false ? null : gaRoleFromName(ledger?.name ?? l.key, p.voucher_type));
    })) taxRows += 1;
  }
  return {
    vouchers: count, total_paise: dr,
    by_type: [...byType.values()].sort((a, b) => GA_MIG_TYPES.indexOf(a.voucher_type) - GA_MIG_TYPES.indexOf(b.voucher_type)),
    by_ledger: [...byLedger.values()].sort((a, b) => a.name.localeCompare(b.name)),
    ledgers_to_create: [...toCreate.values()],
    gst_rows: taxRows,
    ...(formCtx ? { forms } : {}),
    notes: taxRows ? [`${plural(taxRows, 'voucher')} get a GST row worked out from their tax ledgers (rate = tax ÷ taxable value). A Tally Day Book carries no HSN, so those rows have none: confirm with your CA before filing returns from imported entries.`] : [],
  };
}

// The dry run of a masters import (PURE).
export function gaMigMasterDryRun(rows) {
  const ok = rows.filter(r => r.status === 'ok');
  const openings = rows.filter(r => r.kind === 'ledger' && (r.details?.opening_paise ?? 0) !== 0);
  const dr = openings.reduce((s, r) => s + Math.max(r.details.opening_paise, 0), 0);
  const cr = openings.reduce((s, r) => s + Math.max(-r.details.opening_paise, 0), 0);
  return {
    groups_to_create: ok.filter(r => r.kind === 'group').map(r => ({ name: r.name, parent: r.parent_name })),
    ledgers_to_create: ok.filter(r => r.kind === 'ledger').map(r => ({ name: r.name, parent: r.parent_name, gstin: r.gstin })),
    openings: { ledgers: openings.length, dr_paise: dr, cr_paise: cr, difference_paise: dr - cr,
      bills: rows.reduce((n, r) => n + (r.details?.opening_bills ?? []).length, 0) },
  };
}

// One import for its screen: { import, mapping, rows, dry_run, reconciliation, needs }. A pool read; the route asked who may.
export async function gaMigView(importId) {
  const imp = await one(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1`, [importId]);
  const purpose = gaMigPurpose(imp);
  const mappingKept = imp.summary?.mapping ?? {};
  if (purpose === 'items') {
    const out = (await gaItemRows(q, imp.id)).map(gaItemRowOut);
    return {
      import: gaImportOut(imp),
      mapping: { rows: mappingKept.rows ?? {} },
      rows: out,
      counts: gaCountOf(out),
      dry_run: { stock_items: out.filter(r => r.kind === 'stock_item').length, stock_groups: out.filter(r => r.kind === 'stock_group').length,
        units: out.filter(r => r.kind === 'unit').length, used: out.filter(r => r.kind === 'stock_item' && r.used > 0).length },
      reconciliation: null,
      needs: {},
    };
  }
  if (purpose === 'orders') {
    const out = (await gaMigOrderRows(q, imp.id)).map(gaOrderRowOut);
    // pending by order line, Tally's against the books', over this import and the book's vouchers imports (plan Task 15)
    const vouchers = (await q(`SELECT id FROM ga_imports WHERE book_id = $1 AND purpose = 'vouchers' AND status <> 'discarded' ORDER BY id`, [imp.book_id])).map(r => r.id);
    return {
      import: gaImportOut(imp),
      mapping: { rows: mappingKept.rows ?? {} },
      rows: out,
      counts: gaCountOf(out),
      dry_run: { orders: out.length, lines: out.reduce((n, r) => n + r.lines, 0), to_make: out.filter(r => r.status === 'ok').length },
      reconciliation: out.some(r => r.order_id) ? await gaMigOrderReconciliation(q, imp.book_id, [imp.id, ...vouchers]) : null,
      needs: {},
    };
  }
  if (purpose === 'vouchers') {
    const rows = await gaVoucherRows(q, imp.id);
    const source = imp.summary?.source === 'sheet' ? 'sheet' : 'tally';
    const ctx = await gaMigContext(q, imp.book_id, { sources: [source], dateFrom: imp.summary?.date_from, dateTo: imp.summary?.date_to, excludeImport: imp.id,
      numbers: rows.map(r => r.number) });
    const ids = rows.map(r => r.voucher_id).filter(Boolean);
    ctx.vouchers = new Map(ids.length ? (await q('SELECT id, number, status, voucher_type, voucher_date, reversed_by_id FROM ga_vouchers WHERE id = ANY($1::int[])', [ids]))
      .map(v => [v.id, v]) : []);
    const mapping = gaMigVoucherMapping(ctx, rows, mappingKept);
    const map = gaMapsOf(mapping);
    const out = rows.map(r => gaVoucherRowOut(r, ctx, map));
    return {
      import: gaImportOut(imp),
      mapping: {
        voucher_types: mapping.voucher_types,
        ledgers: mapping.ledgers.map(l => ({ ...l, chosen_name: l.chosen?.action === 'match' ? ctx.ledgerById.get(l.chosen.ledger_id)?.name ?? null : null,
          chosen_group: l.chosen?.action === 'create' ? ctx.groupById.get(l.chosen.group_id)?.name ?? null : null })),
        rows: mappingKept.rows ?? {},
      },
      rows: out,
      counts: gaCountOf(out),
      dry_run: gaMigVoucherDryRun(rows, ctx, map, { source, formCtx: source === 'tally' ? await gaMigFormContext(q, imp.book_id, ctx, map) : null }),
      reconciliation: out.some(r => r.voucher) ? await gaMigReconciliation(q, imp, rows, ctx, map) : null,
      needs: { approve: true, ledger: mapping.ledgers.some(l => l.chosen?.action === 'create') },
    };
  }
  const rows = await gaMasterRows(q, imp.id);
  const ctx = await gaMigContext(q, imp.book_id);
  const parties = await gaErpParties(q);
  const mm = gaMigMasterMapping(ctx, rows, mappingKept, parties);
  const out = rows.map(gaMasterRowOut);
  return {
    import: gaImportOut(imp),
    mapping: {
      groups: mm.groups.map(g => ({ key: g.key, name: g.name, parent: g.parent, proposal: g.proposal, chosen: g.chosen,
        chosen_name: g.chosen.action === 'match' ? ctx.groupById.get(g.chosen.group_id)?.name ?? null : null })),
      parents: gaParentsOf(rows, mm, ctx),
      parties: mm.parties.map(p => ({ key: p.key, name: p.name, proposal: p.proposal, chosen: p.chosen })),
      voucher_types: (imp.summary?.voucher_types ?? []).map(t => ({ ...t, proposal: gaMigTypeOfName(t.parent) ?? gaMigTypeOfName(t.name) })),
      rows: mappingKept.rows ?? {},
    },
    rows: out,
    counts: gaCountOf(out),
    dry_run: gaMigMasterDryRun(rows),
    reconciliation: out.some(r => r.status === 'imported') ? gaMigMasterReconciliation(rows, ctx) : null,
    needs: { admin: rows.some(r => r.kind === 'group' && r.status === 'ok'), ledger: rows.some(r => r.kind === 'ledger' && r.status === 'ok') },
  };
}

// The parent groups a masters file names that are neither the book's nor its own: the ones a person maps onto a group of the book.
function gaParentsOf(rows, mm, ctx) {
  const out = new Map();
  for (const r of rows) {
    const key = gaNormName(r.parent_name);
    if (!key || out.has(key)) continue;
    if (rows.some(x => x.kind === 'group' && gaNormName(x.name) === key)) continue;
    const place = mm.resolve(r.parent_name);
    out.set(key, { key, name: r.parent_name, resolved: Boolean(place), group_id: place?.group_id ?? null,
      group_name: place?.group_id ? ctx.groupById.get(place.group_id)?.name ?? null : null, count: 0 });
  }
  for (const r of rows) { const e = out.get(gaNormName(r.parent_name)); if (e) e.count += 1; }
  return [...out.values()];
}

const gaCountOf = rows => {
  const out = { total: rows.length, ok: 0, error: 0, duplicate: 0, skipped: 0, imported: 0, warnings: 0 };
  for (const r of rows) {
    out[r.status] = (out[r.status] ?? 0) + 1;
    if (r.problems.some(p => p.level === 'warning')) out.warnings += 1;
  }
  return out;
};

// One staged row with its lines and what a commit would make of it (GET …/rows/:rowId).
export async function gaMigRowView(importId, rowId) {
  const imp = await one(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1`, [importId]);
  const purpose = gaMigPurpose(imp);
  const id = gaIdOf(rowId);
  if (purpose === 'items') {
    const r = (await q('SELECT id, row_no, kind, source_key, name, parent_name, details, usage, status, problems FROM ga_import_items WHERE id = $1 AND import_id = $2',
      [id, imp.id]))[0];
    if (!r) throw gaMissing();
    return { row: { ...gaItemRowOut(r), details: r.details, usage: r.usage } };
  }
  if (purpose === 'orders') {
    const r = id == null ? null : await gaMigOrderRow(q, imp.id, id);
    if (!r) throw gaMissing();
    return { row: { ...gaOrderRowOut(r), entries: r.entries, lines: r.lines, narration: r.narration, fingerprint: r.fingerprint } };
  }
  if (purpose === 'masters') {
    const r = (await q('SELECT id, row_no, kind, name, parent_name, gstin, pan, state_code, details, status, problems, created_id FROM ga_import_masters WHERE id = $1 AND import_id = $2', [id, imp.id]))[0];
    if (!r) throw gaMissing();
    return { row: { ...gaMasterRowOut(r), details: r.details } };
  }
  const raw = (await q(
    `SELECT ${GA_VOUCHER_ROW_COLS}
       FROM ga_import_vouchers WHERE id = $1 AND import_id = $2`, [id, imp.id]))[0];
  if (!raw) throw gaMissing();
  const r = gaVoucherRowOf(raw);
  const source = imp.summary?.source === 'sheet' ? 'sheet' : 'tally';
  const ctx = await gaMigContext(q, imp.book_id, { sources: [source], numbers: [r.number] });
  const map = gaMapsOf(gaMigVoucherMapping(ctx, [r], imp.summary?.mapping ?? {}));
  const checked = r.status === 'ok' ? gaMigCheckVoucher(r, ctx, map, { source }) : null;
  const voucher = r.voucher_id ? (await q('SELECT id, number, status, voucher_type, voucher_date FROM ga_vouchers WHERE id = $1', [r.voucher_id]))[0] ?? null : null;
  return {
    row: { ...gaVoucherRowOut(r, { vouchers: new Map(voucher ? [[voucher.id, voucher]] : []) }, map), source_key: r.source_key, lines: r.lines,
      inventory: r.inventory, header: r.header, came_as: r.came_as },
    plan: checked?.plan ? { ...checked.plan, lines: checked.plan.lines.map(l => ({ ...l, ledger_name: l.ledger_id ? ctx.ledgerById.get(l.ledger_id)?.name ?? null : null })) } : null,
  };
}

// The book's imports of this slice, newest first, with their counts.
export async function gaMigList(bookId) {
  const rows = await q(
    `SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE book_id = $1 AND purpose = ANY($2::text[]) ORDER BY id DESC LIMIT 200`, [bookId, GA_PURPOSES]);
  return {
    imports: rows.map(r => ({
      ...gaImportOut(r),
      summary: {
        source: r.summary?.source ?? null, company: r.summary?.company ?? null, stage: r.summary?.stage ?? null, counts: r.summary?.counts ?? {},
        status_counts: r.summary?.status_counts ?? {}, date_from: r.summary?.date_from ?? null, date_to: r.summary?.date_to ?? null,
        committed_at: r.summary?.committed_at ?? null, openings_import_id: r.summary?.openings_import_id ?? null,
      },
    })),
  };
}

// ── Commit ───────────────────────────────────────────────────────────────────────────────────

// The GST and TDS rows an imported voucher carries (PURE): the conventions of the Compliance slice (ga-arap-build.js's header). `lines`
// are the voucher's lines with their ledgers ({ ledger, debit_paise, credit_paise }); `book` the book's own state. Answers { taxes,
// warnings }.
export function gaMigTaxRows(voucherType, lines, { party = null, bookState = null } = {}) {
  const taxes = [];
  const warnings = [];
  // Its own tax role, else (filed under Duties & Taxes, or where it is filed isn't known) the one its name says (gaMigDutiesIds).
  const roleOf = l => l.ledger?.tax_role || (l.ledger?.in_duties === false ? null : gaRoleFromName(l.ledger?.name, voucherType));
  // A debit note is the purchase side's (inward) unless its tax lines are output ledgers: a customer debit note, once Tally's single GST
  // ledgers are split (R16), is a supply.
  const outward = voucherType === 'sales' || voucherType === 'credit_note'
    || (voucherType === 'debit_note' && lines.some(l => /^output_(cgst|sgst|igst)$/.test(roleOf(l) ?? '')));
  const gstTypes = ['sales', 'purchase', 'credit_note', 'debit_note'];
  const value = l => l.debit_paise || l.credit_paise;
  // The item lines: not the party's, not a tax's, not bank or cash, and not a round-off (a rupee's rounding is no supply).
  const items = lines.map((l, i) => ({ ...l, line_no: i + 1 }))
    .filter(l => !l.ledger?.is_party && !roleOf(l) && !l.ledger?.is_bank_cash && !GA_MIG_ROUND_OFF.test(l.ledger?.name ?? ''));
  if (gstTypes.includes(voucherType)) {
    const gst = { cgst: 0, sgst: 0, igst: 0 };
    for (const l of lines) {
      const role = roleOf(l);
      if (role && GA_GST_ROLES.includes(role)) gst[role.slice(role.indexOf('_') + 1)] += value(l);
    }
    const tax = gst.cgst + gst.sgst + gst.igst;
    if (tax > 0) {
      // The taxable value is the item lines on the goods' side: a sale's credits, a purchase's debits, a credit note's debits (the
      // goods coming back), a debit note's credits (the goods going back).
      const goodsDebit = voucherType === 'purchase' || voucherType === 'credit_note';
      const taxable = items.filter(l => (goodsDebit ? l.debit_paise > 0 : l.credit_paise > 0)).reduce((s, l) => s + value(l), 0)
        || items.reduce((s, l) => s + value(l), 0);
      let rate = null;
      if (taxable > 0) {
        const worked = Math.round((tax * 1000000) / taxable) / 10000;   // four decimals, from integers
        const known = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 12, 18, 28, 40].find(r => Math.abs(r - worked) <= 0.05);
        rate = known ?? worked;
        if (known == null) warnings.push(`The GST works out at ${worked}% of the taxable value, which is no rate in the schedule: check the entry.`);
      }
      const gstin = party?.gstin && !gaGstinProblem(party.gstin) ? party.gstin : null;
      const partyState = party?.state_code || (gstin ? gaStateOfGstin(gstin) : null);
      const place = outward ? (partyState ?? (gst.igst ? null : bookState)) : (bookState ?? (gst.igst ? null : partyState));
      taxes.push({
        line_no: items[0]?.line_no ?? 1, tax_kind: 'gst', direction: outward ? 'outward' : 'inward',
        taxable_value_paise: taxable, rate, cgst_paise: gst.cgst, sgst_paise: gst.sgst, igst_paise: gst.igst,
        place_of_supply: place && /^[0-9]{2}$/.test(place) ? place : null,
        supply_type: gstin ? 'b2b' : (outward ? 'b2c' : null),
        party_gstin: gstin,
        description: 'Worked out on import from the tax ledgers (no HSN in a Tally Day Book)',
        ...(outward ? {} : { itc_eligibility: 'eligible', reverse_charge: false }),
      });
    }
  }
  // TDS deducted on the entry (a payable): its base is the expense lines.
  const tdsLines = lines.filter(l => roleOf(l) === 'tds_payable' && l.credit_paise > 0);
  if (tdsLines.length && party) {
    const withheld = tdsLines.reduce((s, l) => s + l.credit_paise, 0);
    const base = items.filter(l => l.debit_paise > 0).reduce((s, l) => s + l.debit_paise, 0);
    const pan = party.pan && !gaPanProblem(party.pan) ? party.pan : (party.gstin ? gaPanFromGstin(party.gstin) : null);
    const rate = base > 0 ? Math.round((withheld * 1000000) / base) / 10000 : null;
    taxes.push({
      line_no: (lines.findIndex(l => tdsLines.includes(l)) + 1) || null, tax_kind: 'tds', direction: 'payable',
      rule_key: party.tds_rule_key ?? null, section_code: null, taxable_value_paise: base, rate, withheld_paise: withheld,
      party_pan: pan, deductee_kind: pan ? gaDeducteeKind(pan) : 'other',
      description: 'Worked out on import from the TDS ledger',
    });
    if (!party.tds_rule_key) warnings.push(`${party.name} has no TDS section on its ledger: the TDS row carries none. Set the ledger's TDS rule, then the TDS reports name the section.`);
  }
  return { taxes, warnings };
}

// The open bills a voucher's Agst Ref allocations name, as an allocation plan: { mode: 'pick', bills } or null, and the refs not found.
async function gaMigPickPlan(qc, bookId, picks, ledgerIdOf) {
  if (!picks.length) return { plan: null, missing: [] };
  const bills = [];
  const missing = [];
  for (const p of picks) {
    const ledgerId = ledgerIdOf(p.key);
    const bill = ledgerId == null ? null : await qc(
      `SELECT id FROM ga_bills WHERE book_id = $1 AND ledger_id = $2 AND lower(bill_ref) = lower($3) AND status = 'open' ORDER BY id LIMIT 1`,
      [bookId, ledgerId, p.ref]).then(rows => rows[0] ?? null);
    if (!bill) { missing.push(p.ref); continue; }
    const already = bills.find(b => b.bill_id === bill.id);
    if (already) already.amount_paise += p.amount_paise; else bills.push({ bill_id: bill.id, amount_paise: p.amount_paise });
  }
  return { plan: bills.length ? { mode: 'pick', bills } : null, missing };
}

// Commit ONE staged row in this transaction (the route gives each row its own; the demo seed runs them in its one). Answers
// { row_id, status, voucher_id | created_id, message }. A row that is not 'ok' (imported meanwhile, re-checked into an error) is left
// alone and answered as it is. A refusal (a month locked since the check, a ledger switched off) throws, and the route marks the row.
export async function gaMigCommitRow(qc, oc, importId, rowId, actor) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  const purpose = gaMigPurpose(imp);
  if (imp.status === 'discarded') throw gaError(409, 'GA_BAD_INPUT', 'This import was discarded.');
  switch (purpose) {
    case 'masters': return gaMigCommitMaster(qc, oc, imp, rowId, by, actor);
    case 'items': return gaMigCommitItem(qc, oc, imp, rowId);
    case 'orders': return gaMigCommitOrder(qc, oc, imp, rowId, actor, { ledgerOf: await gaOrderLedgerOf(qc, imp.book_id) });
    default: break;
  }

  const raw = await oc(
    `SELECT ${GA_VOUCHER_ROW_COLS}
       FROM ga_import_vouchers WHERE id = $1 AND import_id = $2 FOR UPDATE`, [rowId, imp.id]);
  if (!raw) throw gaMissing();
  const row = gaVoucherRowOf(raw);
  if (row.status !== 'ok') return { row_id: row.id, status: row.status, voucher_id: row.voucher_id };
  const source = imp.summary?.source === 'sheet' ? 'sheet' : 'tally';
  const ctx = await gaMigContext(qc, imp.book_id, { sources: [source], light: true, numbers: [row.number] });
  const mapping = gaMigVoucherMapping(ctx, [row], imp.summary?.mapping ?? {});
  const map = gaMapsOf(mapping);
  const checked = gaMigCheckVoucher(row, ctx, map, { source });
  if (!checked.plan) {
    await qc('UPDATE ga_import_vouchers SET status = $2, problems = $3::jsonb, voucher_id = COALESCE($4, voucher_id) WHERE id = $1',
      [row.id, checked.status, JSON.stringify(gaKeepFacts(row, checked.problems)), checked.voucher_id ?? null]);
    return { row_id: row.id, status: checked.status, voucher_id: checked.voucher_id ?? null, message: checked.problems.find(p => p.level === 'error')?.message ?? null };
  }
  const plan = checked.plan;

  // The ledgers this voucher needs that the import is to make: made now, remembered for the book and on the import.
  const made = new Map();
  for (const l of plan.lines) {
    if (l.ledger_id != null || made.has(l.key)) continue;
    const name = row.lines.find(x => gaNormName(x.ledger_name) === l.key)?.ledger_name ?? l.key;
    if (!gaCan(actor.roles, 'ledger')) throw gaError(403, 'GA_FORBIDDEN', `Making the ledger ${name} needs the right to keep the chart of accounts. Ask the MD.`);
    const ledger = await gaCreateLedger(qc, oc, { book_id: imp.book_id, group_id: l.create_group_id, name, tally_name: name }, by);
    made.set(l.key, ledger.id);
    await gaRememberLedger(qc, imp, l.key, name, ledger.id, by);
  }
  const ledgerIdOf = key => made.get(key) ?? map.ledgers.get(key)?.ledger_id ?? null;
  const lines = plan.lines.map(l => ({
    ledger_id: l.ledger_id ?? made.get(l.key), debit_paise: l.debit_paise, credit_paise: l.credit_paise,
    bill_ref: l.bill_ref, bill_date: l.bill_date, due_date: l.due_date,
  }));
  const partyId = plan.party_key ? ledgerIdOf(plan.party_key) : null;
  const { plan: allocation, missing } = await gaMigPickPlan(qc, imp.book_id, plan.picks, ledgerIdOf);
  // The ledgers as the tax rows read them, made ones included.
  const ledgerRows = new Map((await qc(
    `SELECT l.id, l.name, l.party_type, l.gstin, l.pan, l.state_code, l.tax_role, l.tds_rule_key, l.group_id FROM ga_ledgers l
      WHERE l.book_id = $1 AND l.id = ANY($2::int[])`, [imp.book_id, [...new Set(lines.map(l => l.ledger_id))]])).map(l => [l.id, l]));
  const kinds = await gaGroupKinds(qc, imp.book_id);
  const duties = gaMigDutiesIds(await qc('SELECT id, parent_id, name FROM ga_groups WHERE book_id = $1', [imp.book_id]));
  const withLedgers = lines.map(l => {
    const lr = ledgerRows.get(l.ledger_id);
    return { ...l, ledger: lr ? { ...lr, is_party: lr.party_type != null || kinds.get(lr.group_id)?.is_party === true, is_bank_cash: kinds.get(lr.group_id)?.is_bank_cash === true,
      in_duties: duties.has(lr.group_id) } : null };
  });
  const partyLedger = partyId != null ? withLedgers.find(l => l.ledger_id === partyId)?.ledger ?? ledgerRows.get(partyId) ?? null : null;
  const bookState = ctx.profile?.state_code ?? (ctx.profile?.gstin ? gaStateOfGstin(ctx.profile.gstin) : null);

  // Through the bill form (design 2026-11-27 §8.8; plan Task 13): a Tally sale, purchase or note, built as in Tally and checked against
  // this plain voucher; posted through the form when its accounts are the same, else it falls back to this voucher, said on the row.
  let fallback = null;
  let orderLinks = [];
  if (source === 'tally' && GA_FORM_TYPES.includes(plan.voucher_type)) {
    const through = await gaMigCommitForm(qc, oc, { imp, row, plan, ctx, map, made, lines, allocation, partyId, actor });
    if (through.done) return through.done;
    fallback = through.fallback ?? null;
    orderLinks = through.orderLinks ?? [];
  }

  const { taxes, warnings: taxWarnings } = gaMigTaxRows(plan.voucher_type, withLedgers, { party: partyLedger, bookState });

  const draft = await gaCreateTaxedDraft(qc, oc, {
    book_id: imp.book_id, voucher_type: plan.voucher_type, voucher_date: plan.voucher_date, narration: plan.narration, reference: plan.reference,
    issued_number: plan.issued_number, lines, taxes, party_ledger_id: partyId, allocation_plan: allocation,
    source_type: source, source_key: row.source_key, source_fingerprint: sha(JSON.stringify(row.lines)).slice(0, 64),
  }, actor, { source: 'import' });
  let voucher = draft;
  const notes = [...taxWarnings.map(m => problem('warning', 'TAX_ROW', m)), ...missing.map(ref => problem('warning', 'BILL_NOT_FOUND',
    `Agst Ref ${ref}: no open bill of that name in the books, so that money stays on account until it is allocated in Receivables or Payables.`))];
  if (draft.existing) {
    if (draft.status === 'draft' && draft.created_by_id === by.id) voucher = await gaSubmitVoucher(qc, oc, draft.id, actor, { source: 'import' });
    else if (draft.status !== 'posted') {
      notes.push(problem('info', 'WAITING', `Already in the books as an entry waiting for approval (#${draft.id}).`));
    } else notes.push(problem('info', 'DUP_IN_BOOKS', `Already in the books as ${draft.number}.`));
  } else {
    voucher = await gaSubmitVoucher(qc, oc, draft.id, actor, { source: 'import' });
  }
  const done = draft.existing && draft.status !== 'draft' ? 'duplicate' : 'imported';
  if (done === 'imported' && !draft.existing && source === 'tally') notes.push(...await gaMigTallyDocs(qc, oc, imp.book_id, row, plan, voucher, actor));
  if (fallback) {
    notes.push(problem('warning', 'FORM_FALLBACK', `It came in as a voucher, with its accounts only: ${fallback.message}`, { reason: fallback.code }));
    // A sale that came in without its lines bills nothing of its orders: the order lines it would have billed are closed short by its
    // quantities (call 15), so what Tally billed is not pending here.
    if (done === 'imported' && voucher.status === 'posted') {
      await gaMigCloseShort(qc, imp.book_id, orderLinks, voucher, by);
      await gaMigInvoicePreclosures(qc, imp.book_id, row, orderLinks, voucher, by);
    }
  }
  await qc('UPDATE ga_import_vouchers SET status = $2, voucher_id = $3, problems = $4::jsonb, came_as = $5 WHERE id = $1',
    [row.id, done, voucher.id, JSON.stringify(gaKeepFacts(row, [...row.problems.filter(p => p.level !== 'error'), ...notes])), fallback ? 'voucher' : null]);
  return { row_id: row.id, status: done, voucher_id: voucher.id, number: voucher.number ?? null, voucher_status: voucher.status, ...(fallback ? { came_as: 'voucher' } : {}) };
}

// What the bill form reads of the book for an imported entry (gaMigFormOf's ctx; ga-mig-forms.js): each Tally ledger as the vouchers import
// maps it (made ones included), the party sides, the item and party choices (the copy's unchecked ones where GA_MIG_UNCHECKED=use), the
// units' UQCs, the state names, the GST split.
async function gaMigFormContext(rd, bookId, ctx, map, made = new Map()) {
  const madeIds = [...made.values()];
  const madeRows = madeIds.length ? await rd('SELECT id, name, group_id, tax_role, party_type FROM ga_ledgers WHERE id = ANY($1::int[])', [madeIds]) : [];
  const madeById = new Map(madeRows.map(l => [l.id, { ...l, is_party: l.party_type != null || ctx.groupById.get(l.group_id)?.is_party === true, in_duties: false }]));
  const partyIds = [...ctx.ledgerById.values(), ...madeById.values()].filter(l => l.is_party).map(l => l.id);
  const sides = partyIds.length ? await gaArapPartySides(rd, bookId, partyIds) : new Map();
  const keys = await gaMigItemKeysOf(rd, bookId);
  const items = await gaMigItemChoicesOf(rd, bookId, 'item');
  const parties = await gaMigItemChoicesOf(rd, bookId, 'party');
  const units = await gaMigUnitUqcOf(rd, bookId);
  const useUnchecked = gaMigUseUnchecked();
  return {
    ledgerOf: key => {
      const pick = map.ledgers.get(key);
      const id = pick?.action === 'match' ? pick.ledger_id : made.get(key) ?? null;
      const l = id == null ? null : ctx.ledgerById.get(id) ?? madeById.get(id) ?? null;
      if (!l) return null;
      return { id: l.id, is_party: Boolean(l.is_party), side: sides.get(l.id) ?? null, tax_role: l.tax_role ?? null, in_duties: Boolean(l.in_duties),
        is_round_off: GA_MIG_ROUND_OFF.test(l.name ?? ''), tds_tcs: /^(?:tds|tcs)_/.test(l.tax_role ?? '') };
    },
    partyChoice: name => {
      const c = parties.get(gaNormName(name));
      return c?.decision === 'ledger_lines' && (c.checked || useUnchecked) ? 'ledger_lines' : null;
    },
    itemTarget: name => gaMigItemTarget(items.get(keys.get(gaNormName(name)) ?? `name:${gaNormName(name)}`) ?? null, { useUnchecked }),
    unitUqc: unit => units.get(gaNormName(unit)) ?? null,
    stateCodeOf: gaMigStateCode,
    splitInputOf: ctx.splitInputOf ?? new Map(),
  };
}

// The invoice or bill a note is against (R9): a credit note's, the posted sales invoice of the party whose number Tally issued is the note's
// Agst Ref name; a debit note to a vendor's, the posted purchase bill of the party whose bill bears that name. { voucher_id, lines: [{ id,
// line_no, item_source, item_id, qty_e3, noted_e3 }] } — its line rows, each with what posted notes already took of it — or null.
export async function gaMigAgainstFor(rd, bookId, kind, partyLedgerId, agstRef) {
  const ref = typeof agstRef === 'string' ? agstRef.trim() : '';
  if (!ref || partyLedgerId == null) return null;
  const live = "v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL";
  let found = null;
  if (kind === 'credit_note') {
    found = (await rd(`SELECT v.id FROM ga_vouchers v WHERE v.book_id = $1 AND v.voucher_type = 'sales' AND v.party_ledger_id = $2 AND ${live}
                         AND (upper(v.issued_number) = upper($3) OR upper(v.number) = upper($3)) ORDER BY v.id LIMIT 1`, [bookId, partyLedgerId, ref]))[0] ?? null;
  } else if (kind === 'vendor_debit_note') {
    found = (await rd(`SELECT v.id FROM ga_bills b JOIN ga_vouchers v ON v.id = b.voucher_id WHERE b.book_id = $1 AND b.ledger_id = $2 AND upper(b.bill_ref) = upper($3)
                         AND v.voucher_type = 'purchase' AND ${live} ORDER BY b.id LIMIT 1`, [bookId, partyLedgerId, ref]))[0] ?? null;
  }
  if (!found) return null;
  const lines = await rd(
    `SELECT l.id, l.line_no, l.item_source, l.item_id, ROUND(l.qty * 1000)::float8 AS qty_e3,
            COALESCE((SELECT ROUND(SUM(n.qty) * 1000) FROM ga_arap_lines n JOIN ga_vouchers v ON v.id = n.voucher_id
                       WHERE n.against_line_id = l.id AND ${live}), 0)::float8 AS noted_e3
       FROM ga_arap_lines l WHERE l.voucher_id = $1 ORDER BY l.line_no`, [found.id]);
  return { voucher_id: found.id, lines: lines.map(l => ({ ...l, qty_e3: l.qty_e3 == null ? null : Number(l.qty_e3), noted_e3: Number(l.noted_e3) })) };
}

// Tally's IRN and e-way bills of an imported sales invoice or credit note, recorded as Tally made them (ga-gst-docs.js gaRecordTallyDocs;
// design 2026-11-27 §8.10), whether it came through the form or as a voucher: what could not be recorded, as the row's warnings (GST_DOC).
async function gaMigTallyDocs(qc, oc, bookId, row, plan, voucher, actor) {
  if (!['sales', 'credit_note'].includes(plan.voucher_type) || !(row.header?.irn || row.header?.ewb?.length)) return [];
  const out = await gaRecordTallyDocs(qc, oc, { bookId, voucherId: voucher.id, guid: row.source_key, header: row.header }, actor);
  return out.notes.map(m => problem('warning', 'GST_DOC', m));
}

// The bills' names, by id: Map id → bill_ref.
async function gaBillRefsOf(rd, ids) {
  const want = [...new Set(ids.filter(id => id != null))];
  return new Map(want.length ? (await rd('SELECT id, bill_ref FROM ga_bills WHERE id = ANY($1::int[])', [want])).map(b => [b.id, b.bill_ref]) : []);
}

// One entry through the bill form (plan Task 13, steps 1–4), in the row's transaction: { done } when it posted through the form, else
// { fallback: { code, message }, orderLinks }. orderLinks are a sale's R8 links ({ at, order_line_id, qty_e3 }), worked out whether or not
// it comes through the form: a sale that falls back closes them short. The check and the post run under a savepoint, so a refusal leaves
// nothing of the form behind.
async function gaMigCommitForm(qc, oc, { imp, row, plan, ctx, map, made, lines, allocation, partyId, actor }) {
  const fctx = await gaMigFormContext(qc, imp.book_id, ctx, map, made);
  const built = gaMigFormOf(row, plan, fctx);
  if (!built) return {};
  // R8: a sale's item lines and the order lines they bill.
  const orderLinks = [];
  const missingOrders = [];
  if (plan.voucher_type === 'sales' && partyId != null) {
    const taken = new Map();
    for (const [at, e] of (row.inventory ?? []).entries()) {
      const no = e.order?.no ?? null;
      const target = e.item_name ? fctx.itemTarget(e.item_name) : null;
      if (!no || !target || target === 'ledger_lines') continue;
      const id = await gaMigOrderLineFor(qc, imp.book_id, partyId, no, target, taken);
      if (id == null) { missingOrders.push(`${no} (line ${at + 1})`); continue; }
      taken.set(id, (taken.get(id) ?? 0) + (e.qty_e3 ?? 0));
      orderLinks.push({ at, order_line_id: id, qty_e3: e.qty_e3 ?? 0 });
    }
  }
  if (built.fallback) return { fallback: built.fallback, orderLinks };
  const { kind, as_in_tally: asInTally } = built;
  const form = { ...built.form, lines: built.form.lines.map(({ _order_no, _item_key, ...l }) => l) };
  for (const link of orderLinks) if (form.lines[link.at]?.item) form.lines[link.at].order_line_id = link.order_line_id;
  // R9: a note's invoice or bill, and the lines it is against.
  if (kind === 'credit_note' || kind === 'vendor_debit_note') {
    const what = kind === 'credit_note' ? 'invoice' : 'bill';
    const against = await gaMigAgainstFor(qc, imp.book_id, kind, partyId, built.against_ref);
    if (!against) {
      return { fallback: { code: 'NOTE_INVOICE_MISSING', message: built.against_ref
        ? `The ${what} it is against, ${built.against_ref}, isn't a posted ${what} of this party in the books.` : `It names no ${what} it is against.` }, orderLinks };
    }
    form.against_voucher_id = against.voucher_id;
    const used = new Map();
    for (const l of form.lines) {
      if (!l.item) continue;
      const qty = l.qty == null ? 0 : Math.round(Number(l.qty) * 1000);
      const al = against.lines.find(a => a.item_source === l.item.source && a.item_id === l.item.id
        && !(a.qty_e3 != null && a.noted_e3 + (used.get(a.id) ?? 0) >= a.qty_e3));
      if (!al) continue;
      l.against_line_id = al.id;
      used.set(al.id, (used.get(al.id) ?? 0) + qty);
    }
  }
  await qc('SAVEPOINT ga_mig_form');
  try {
    // Step 3, the check: the form's build, and its accounts against this plain voucher's (R12).
    const { built: b } = await gaArapBuildAsInTally(qc, imp.book_id, kind, form, asInTally);
    let refused = null;
    if (b.problems.length) {
      const tax = b.problems.find(p => p.kind === 'tax_differs');
      refused = tax ? { code: 'TAX_DIFFERS', message: tax.message } : { code: 'FORM_REFUSED', message: b.problems.map(p => p.message).join(' ') };
    } else {
      const refs = await gaBillRefsOf(qc, [...(allocation?.bills ?? []), ...(b.allocation_plan?.bills ?? [])].map(x => x.bill_id));
      const named = plan2 => (plan2?.bills ?? []).map(x => ({ ref: refs.get(x.bill_id) ?? `#${x.bill_id}`, amount_paise: x.amount_paise }));
      const same = gaMigSameAccounts(gaMigAccountsOf({ lines, allocation: named(allocation) }), gaMigAccountsOf({ lines: b.lines, allocation: named(b.allocation_plan) }));
      if (!same.same) refused = { code: 'ACCOUNTS_DIFFER', message: `The bill form's accounts aren't Tally's: ${same.differences.map(d => d.message).join(' ')}` };
    }
    if (refused) {
      await qc('ROLLBACK TO SAVEPOINT ga_mig_form');
      return { fallback: refused, orderLinks };
    }
    // Step 4, the post: the entry made through the form, as in Tally, and submitted as today's import submits.
    const out = await gaArapCreateEntry(qc, oc, { book_id: imp.book_id, kind, form }, actor, { asInTally });
    let voucher = out.voucher;
    const said = [];
    if (voucher.existing) {
      if (voucher.status === 'draft' && voucher.created_by_id === actor.id) voucher = await gaSubmitVoucher(qc, oc, voucher.id, actor, { source: 'import' });
      else if (voucher.status !== 'posted') said.push(problem('info', 'WAITING', `Already in the books as an entry waiting for approval (#${voucher.id}).`));
      else said.push(problem('info', 'DUP_IN_BOOKS', `Already in the books as ${voucher.number}.`));
    } else {
      voucher = await gaSubmitVoucher(qc, oc, voucher.id, actor, { source: 'import' });
    }
    await qc('RELEASE SAVEPOINT ga_mig_form');
    const docs = out.voucher.existing ? [] : await gaMigTallyDocs(qc, oc, imp.book_id, row, plan, voucher, actor);
    if (!out.voucher.existing && voucher.status === 'posted') await gaMigInvoicePreclosures(qc, imp.book_id, row, orderLinks, voucher, gaActing(actor));
    const notes = [
      ...built.notes.map(n => problem('info', 'FORM_NOTE', n.message, { kind: n.kind })),
      ...(out.notes ?? []).map(n => problem('info', 'FORM_NOTE', n.message, { kind: n.kind })),
      ...(missingOrders.length ? [problem('info', 'FORM_NOTE', `Order ${missingOrders.join(', ')} isn't among the orders imported from Tally, so ${missingOrders.length === 1 ? 'that line bills' : 'those lines bill'} no order line.`,
        { kind: 'order_not_in_books' })] : []),
      ...gaMigFormWarnings(out.warnings ?? []),
      ...docs,
      ...said,
    ];
    const status = out.voucher.existing && voucher.status !== 'draft' ? 'duplicate' : 'imported';
    await qc(`UPDATE ga_import_vouchers SET status = $2, voucher_id = $3, came_as = 'form', problems = $4::jsonb WHERE id = $1`,
      [row.id, status, voucher.id, JSON.stringify(gaKeepFacts(row, [...row.problems.filter(p => p.level !== 'error'), ...notes]))]);
    return { done: { row_id: row.id, status, voucher_id: voucher.id, number: voucher.number ?? null, voucher_status: voucher.status, came_as: 'form' } };
  } catch (e) {
    await qc('ROLLBACK TO SAVEPOINT ga_mig_form');
    if (e?.status === 403) throw e;
    return { fallback: { code: 'FORM_REFUSED', message: e?.message || 'The bill form refused it.' }, orderLinks };
  }
}

// A sale that came in without its lines (a fallback): each order line it would have billed (R8) is closed short by the quantity it billed
// (call 15), never past the line's own quantity, "Billed by <number> in Tally, which came in without its lines", by the committing user;
// each audited 'sales_order' 'close' { line_id, from: 'tally', voucher_id }, source 'import'.
async function gaMigCloseShort(qc, bookId, links, voucher, by) {
  for (const link of links) {
    if (!(link.qty_e3 > 0)) continue;
    const reason = `Billed by ${voucher.number ?? `entry #${voucher.id}`} in Tally, which came in without its lines`;
    const line = (await qc(
      `UPDATE ga_sales_order_lines SET closed_qty = LEAST(qty, closed_qty + $2::numeric),
              closed_reason = CASE WHEN closed_reason IS NULL OR btrim(closed_reason) = '' THEN $3 ELSE closed_reason || '; ' || $3 END,
              closed_by_id = $4, closed_by = $5, closed_at = now()
        WHERE id = $1 RETURNING id, order_id`, [link.order_line_id, link.qty_e3 / 1000, reason, by.id, by.name]))[0];
    if (!line) continue;
    await gaAudit(qc, { bookId, entity: 'sales_order', entityId: line.order_id, action: 'close', userId: by.id, userName: by.name, reason, source: 'import',
      after: { line_id: line.id, from: 'tally', voucher_id: voucher.id } });
  }
}

// The bill form's warnings on an entry that came through it, as the row keeps them (final review I4). Advice a person can't act on for a
// document Tally already made — money on account it could adjust, a credit limit, an item's HSN, unit or UQC unlike the ERP item's (Tally's
// KGS against the ERP's kg among them), a line with no HSN or no UQC — would otherwise be a warning a line and bury the ones that matter. So
// each such kind is one FORM_NOTE for the entry, naming its lines. What a person may act on stays a FORM_WARNING: an order line billed over,
// closed or at another rate, a note's figures against its invoice.
const GA_MIG_ADVICE = new Set(['on_account_available', 'credit_limit', 'item_default_changed', 'no_hsn', 'no_uqc']);
function gaMigFormWarnings(warnings) {
  const out = [];
  const folded = new Map();
  for (const w of warnings) {
    if (!GA_MIG_ADVICE.has(w.kind)) { out.push(problem('warning', 'FORM_WARNING', w.message, { kind: w.kind })); continue; }
    const f = folded.get(w.kind) ?? { lines: [], messages: [] };
    if (Number.isInteger(w.line)) f.lines.push(w.line);
    f.messages.push(w.message);
    folded.set(w.kind, f);
  }
  for (const [kind, f] of folded) out.push(problem('info', 'FORM_NOTE', f.messages.join(' '), { kind, lines: f.lines }));
  return out;
}

// R7's second half: Tally can record the pre-closure of an order line on the invoice line that bills it (ORDERPRECLOSUREQTY on the
// invoice's batch allocation), not only on the order entry. Once the sale is posted, through the form or not, each order line it bills
// (R8) is closed short by its entry's pre-closure, "Closed in Tally on <date>: <reason>", never past the line's own quantity — unless the
// order entry pre-closed that line itself: the order entry's stands, never both.
async function gaMigInvoicePreclosures(qc, bookId, row, links, voucher, by) {
  for (const link of links) {
    const o = row.inventory?.[link.at]?.order ?? null;
    if (!(o?.preclosure_qty_e3 > 0)) continue;
    const own = (await qc(
      `SELECT 1 FROM ga_import_orders io JOIN ga_imports i ON i.id = io.import_id AND i.status <> 'discarded',
              jsonb_array_elements(io.lines) AS l
        WHERE io.book_id = $1 AND (l->>'order_line_id')::int = $2 AND jsonb_typeof(l->'preclosure') = 'object' LIMIT 1`, [bookId, link.order_line_id]))[0];
    if (own) continue;
    const reason = `Closed in Tally${o.preclosure_date ? ` on ${o.preclosure_date}` : ''}${o.closure_reason ? `: ${o.closure_reason}` : ''}`;
    const line = (await qc(
      `UPDATE ga_sales_order_lines SET closed_qty = LEAST(qty, closed_qty + $2::numeric),
              closed_reason = CASE WHEN closed_reason IS NULL OR btrim(closed_reason) = '' THEN $3 ELSE closed_reason || '; ' || $3 END,
              closed_by_id = $4, closed_by = $5, closed_at = COALESCE($6::date::timestamptz, now())
        WHERE id = $1 RETURNING id, order_id`, [link.order_line_id, o.preclosure_qty_e3 / 1000, reason, by.id, by.name, o.preclosure_date ?? null]))[0];
    if (!line) continue;
    await gaAudit(qc, { bookId, entity: 'sales_order', entityId: line.order_id, action: 'close', userId: by.id, userName: by.name, reason, source: 'import',
      after: { line_id: line.id, from: 'tally', voucher_id: voucher.id } });
  }
}

// Commit one items row: it is read in (status imported). Nothing is written to the ERP: an item's choice is the book's map, made on
// Migration › Items, and once the import has nothing left to commit the copy's unchecked choices are written (gaMigCommitDone).
async function gaMigCommitItem(qc, oc, imp, rowId) {
  const row = await oc('SELECT id, status FROM ga_import_items WHERE id = $1 AND import_id = $2 FOR UPDATE', [rowId, imp.id]);
  if (!row) throw gaMissing();
  if (row.status !== 'ok') return { row_id: row.id, status: row.status };
  await qc("UPDATE ga_import_items SET status = 'imported' WHERE id = $1", [row.id]);
  return { row_id: row.id, status: 'imported' };
}

// A party's choice remembered for the book (ga_import_maps kind 'party', keyed by its Tally name as matching reads it): { decision,
// party_type, party_id, checked, reason }. A person's choice is checked, with who and when; the import's own (a link it made from a
// GSTIN or name match) is unchecked, with why. An add saved again keeps the ERP party its result named.
async function gaRememberParty(qc, bookId, key, name, { decision, party_type = null, party_id = null, checked = true, reason = null }, by) {
  await qc(
    `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_party_type, target_party_id, checked, checked_by_id, checked_by,
                                 checked_at, reason, created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, 'party', $2, $3, $4, $5, $6, $7::boolean, CASE WHEN $7::boolean THEN $9::int END, CASE WHEN $7::boolean THEN $10::text END,
             CASE WHEN $7::boolean THEN now() END, $8, $9, $10, $9, $10)
     ON CONFLICT (book_id, kind, source_key) DO UPDATE SET source_name = EXCLUDED.source_name, decision = EXCLUDED.decision,
       target_party_type = CASE WHEN EXCLUDED.decision = 'add' AND ga_import_maps.decision = 'add' THEN ga_import_maps.target_party_type ELSE EXCLUDED.target_party_type END,
       target_party_id = CASE WHEN EXCLUDED.decision = 'add' AND ga_import_maps.decision = 'add' THEN ga_import_maps.target_party_id ELSE EXCLUDED.target_party_id END,
       checked = EXCLUDED.checked, checked_by_id = EXCLUDED.checked_by_id, checked_by = EXCLUDED.checked_by, checked_at = EXCLUDED.checked_at,
       reason = EXCLUDED.reason, updated_by_id = $9, updated_by = $10, updated_at = now()`,
    [bookId, name, key, decision, party_type, party_id, checked, reason, by.id, by.name]);
}

// A ledger the import made, remembered: on the book (ga_import_maps) and on the import's mapping, so the rest of the import uses it.
async function gaRememberLedger(qc, imp, key, name, ledgerId, by) {
  await qc(
    `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_ledger_id, created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, 'ledger', $2, $3, $4, $5, $6, $5, $6)
     ON CONFLICT (book_id, kind, source_key) DO UPDATE SET target_ledger_id = EXCLUDED.target_ledger_id, target_type = NULL, target_group_id = NULL,
       updated_by_id = $5, updated_by = $6, updated_at = now()`, [imp.book_id, name, key, ledgerId, by.id, by.name]);
  const mapping = { ...(imp.summary?.mapping ?? {}) };
  mapping.ledgers = { ...(mapping.ledgers ?? {}), [key]: { action: 'match', ledger_id: ledgerId } };
  imp.summary = { ...(imp.summary ?? {}), mapping };
  await qc('UPDATE ga_imports SET summary = $2::jsonb WHERE id = $1', [imp.id, JSON.stringify(imp.summary)]);
}

// Commit one masters row: a group through gaCreateGroup, a ledger through gaCreateLedger (with its GSTIN, PAN, state, registration,
// credit days and tax role, and the ERP party it is linked to), each remembered for the book.
async function gaMigCommitMaster(qc, oc, imp, rowId, by, actor) {
  const row = await oc(
    `SELECT id, row_no, kind, name, parent_name, gstin, pan, state_code, details, status, problems, created_id
       FROM ga_import_masters WHERE id = $1 AND import_id = $2 FOR UPDATE`, [rowId, imp.id]);
  if (!row) throw gaMissing();
  if (row.status !== 'ok') return { row_id: row.id, status: row.status, created_id: row.created_id };
  const rows = await gaMasterRows(qc, imp.id);
  const ctx = await gaMigContext(qc, imp.book_id, { light: true });
  const mm = gaMigMasterMapping(ctx, rows, imp.summary?.mapping ?? {}, await gaErpParties(qc));
  const checked = gaMigCheckMaster(row, ctx, mm, {});
  if (!checked.plan) {
    await qc('UPDATE ga_import_masters SET status = $2, problems = $3::jsonb, created_id = $4 WHERE id = $1',
      [row.id, checked.status, JSON.stringify(checked.problems), checked.created_id ?? null]);
    return { row_id: row.id, status: checked.status, created_id: checked.created_id ?? null };
  }
  // The parent as the book holds it now: a group of the book, or one this import made (found by its name, made by an earlier row).
  const groupIdOf = place => {
    if (place.group_id) return place.group_id;
    const g = (ctx.groupByKey.get(place.create_key) ?? [])[0];
    return g?.id ?? null;
  };
  const parentId = groupIdOf(checked.plan.parent);
  if (parentId == null) {
    throw gaError(409, 'GA_BAD_INPUT', `${row.name} sits under ${row.parent_name}, which this import has not made yet (its own row did not go in).`);
  }
  let made;
  if (row.kind === 'group') {
    if (!gaCan(actor.roles, 'admin')) throw gaError(403, 'GA_FORBIDDEN', 'Making groups needs a General Accounting Admin. Ask the MD, or map the groups to ones the book has.');
    made = await gaCreateGroup(qc, oc, { book_id: imp.book_id, parent_id: parentId, name: row.name }, by);
    await qc(
      `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_group_id, created_by_id, created_by, updated_by_id, updated_by)
       VALUES ($1, 'group', $2, $3, $4, $5, $6, $5, $6) ON CONFLICT (book_id, kind, source_key) DO UPDATE SET target_group_id = EXCLUDED.target_group_id,
         target_type = NULL, target_ledger_id = NULL, updated_by_id = $5, updated_by = $6, updated_at = now()`,
      [imp.book_id, row.name, gaNormName(row.name), made.id, by.id, by.name]);
  } else {
    if (!gaCan(actor.roles, 'ledger')) throw gaError(403, 'GA_FORBIDDEN', 'Making ledgers needs the right to keep the chart of accounts. Ask the MD.');
    const party = checked.plan.party;
    // Tally's single GST ledger (R16): it takes the output role, and an Input ledger is made beside it for purchases — once per head.
    const master = { ...checked.plan.master };
    const inDuties = gaMigDutiesIds([...ctx.groupById.values()]).has(parentId);
    const inputRoles = new Set((await qc(`SELECT tax_role FROM ga_ledgers WHERE book_id = $1 AND active AND tax_role LIKE 'input\\_%'`, [imp.book_id])).map(r => r.tax_role));
    const head = gaMigSplitHead({ name: row.name, in_duties: inDuties }, { inputRoles });
    const inputName = head ? `Input ${row.name}`.slice(0, GA_NAME_MAX) : null;
    const nameTaken = head ? (await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [imp.book_id, inputName])).length > 0 : false;
    if (head && !nameTaken) master.tax_role = `output_${head}`;
    made = await gaCreateLedger(qc, oc, {
      book_id: imp.book_id, group_id: parentId, name: row.name, tally_name: row.name,
      party_type: party?.party_type ?? null, party_id: party?.party_id ?? null,
      ...master,
    }, by);
    if (head && !nameTaken) {
      await gaCreateLedger(qc, oc, { book_id: imp.book_id, group_id: parentId, name: inputName, tax_role: `input_${head}` }, by);
      checked.problems.push(problem('info', 'GST_SPLIT', `${row.name} takes sales; ${inputName} is added for purchases.`));
    } else if (head) {
      checked.problems.push(problem('warning', 'GST_SPLIT', `${inputName} is already a ledger of the book, so ${row.name} isn't split: give ${inputName} the input role in Setup to split it.`));
    }
    await gaRememberLedger(qc, imp, gaNormName(row.name), row.name, made.id, by);
    const partyRow = mm.parties.find(p => p.row_id === row.id);
    if (party && partyRow && !partyRow.picked && !partyRow.remembered && (partyRow.proposal?.source === 'gstin' || partyRow.proposal?.source === 'name')) {
      await gaRememberParty(qc, imp.book_id, gaNormName(row.name), row.name, { decision: 'match', party_type: party.party_type, party_id: party.party_id,
        checked: false, reason: partyRow.proposal.source === 'gstin' ? 'the same GSTIN' : 'the same name' }, by);
    }
    if (checked.plan.addresses?.length) {
      const { gaCreatePartyAddress } = await import('./ga-trade-masters.js');      // a literal dynamic import: ga-trade-masters reads this module
      for (const a of checked.plan.addresses) await gaCreatePartyAddress(qc, oc, { book_id: imp.book_id, ledger_id: made.id, ...a }, by, { source: 'tally' });
    }
  }
  await qc(`UPDATE ga_import_masters SET status = 'imported', created_id = $2, problems = $3::jsonb WHERE id = $1`,
    [row.id, made.id, JSON.stringify(checked.problems)]);
  return { row_id: row.id, status: 'imported', created_id: made.id };
}

// A row that refused to commit: marked 'error' with the refusal's sentence, in a transaction of its own after the row's rolled back.
export async function gaMigFailRow(qc, oc, importId, rowId, refusal) {
  const imp = await oc('SELECT purpose FROM ga_imports WHERE id = $1', [importId]);
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) return;
  const table = gaRowsTable(imp);
  const row = await oc(`SELECT id, status, problems FROM ${table} WHERE id = $1 AND import_id = $2 FOR UPDATE`, [rowId, importId]);
  if (!row || row.status !== 'ok') return;
  const kept = (Array.isArray(row.problems) ? row.problems : []).filter(p => p.code === 'FILE_FACTS' || p.level !== 'error');
  const message = refusal?.message || 'It could not be committed.';
  await qc(`UPDATE ${table} SET status = 'error', problems = $2::jsonb WHERE id = $1`,
    [rowId, JSON.stringify([...kept, problem('error', 'COMMIT', `It could not be committed: ${message}`, { code_from: refusal?.body?.code ?? null })])]);
}

// The rows a commit works through next, oldest first (vouchers by date; masters groups first, parents before children).
export async function gaMigPendingRows(rd, imp, limit = GA_MIG_BATCH) {
  switch (gaMigPurpose(imp)) {
    case 'vouchers':
      return (await rd(`SELECT id FROM ga_import_vouchers WHERE import_id = $1 AND status = 'ok' ORDER BY voucher_date, row_no LIMIT $2`, [imp.id, limit])).map(r => r.id);
    case 'items':
      return (await rd(`SELECT id FROM ga_import_items WHERE import_id = $1 AND status = 'ok' ORDER BY row_no LIMIT $2`, [imp.id, limit])).map(r => r.id);
    case 'orders':
      return (await rd(`SELECT id FROM ga_import_orders WHERE import_id = $1 AND status = 'ok' ORDER BY order_date, row_no LIMIT $2`, [imp.id, limit])).map(r => r.id);
    default:
      return (await rd(`SELECT id FROM ga_import_masters WHERE import_id = $1 AND status = 'ok' ORDER BY (kind = 'ledger'), row_no LIMIT $2`, [imp.id, limit])).map(r => r.id);
  }
}

// After a batch: the import's counts, its stage (and status 'used' once nothing is left to commit), the voucher types a masters file
// named remembered for the book, and ONE audit row for the batch.
export async function gaMigCommitDone(qc, oc, importId, actor, { committed = 0, failed = 0 } = {}) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  if (!imp) throw gaMissing();
  const counts = await gaMigStatusCounts(qc, imp);
  const finished = counts.ok === 0;
  // The real-books copy takes its unchecked choices as made (R1, R4): written once, as the items import's last row comes in.
  let unchecked = null;
  if (imp.purpose === 'items' && finished && imp.summary?.stage !== 'committed' && gaMigUseUnchecked()) {
    unchecked = await gaMigWriteUnchecked(qc, oc, imp, actor);
  }
  if (imp.purpose === 'masters' && finished) {
    for (const t of imp.summary?.voucher_types ?? []) {
      const read = gaMigTypeOfName(t.parent) ?? gaMigTypeOfName(t.name);
      if (!read || !t.name) continue;
      await qc(
        `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_type, created_by_id, created_by, updated_by_id, updated_by)
         VALUES ($1, 'voucher_type', $2, $3, $4, $5, $6, $5, $6) ON CONFLICT (book_id, kind, source_key) DO NOTHING`,
        [imp.book_id, t.name, gaNormName(t.name), read.type, by.id, by.name]);
    }
  }
  const summary = {
    ...(imp.summary ?? {}), status_counts: counts, stage: finished ? 'committed' : 'committing',
    committed_at: finished ? new Date().toISOString() : imp.summary?.committed_at ?? null,
    committed_by: by.name,
    ...(unchecked ? { unchecked_choices: unchecked } : {}),
  };
  await qc('UPDATE ga_imports SET summary = $2::jsonb, status = $3 WHERE id = $1', [imp.id, JSON.stringify(summary), finished && (counts.imported > 0 || counts.duplicate > 0) ? 'used' : imp.status]);
  if (committed || failed) {
    await gaAudit(qc, {
      bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'commit', userId: by.id, userName: by.name, source: 'import',
      after: { committed, failed, status_counts: counts, finished },
    });
  }
  return { status_counts: counts, finished, ...(unchecked ? { unchecked_choices: unchecked } : {}) };
}

// Every 'ok' row of an import committed in THIS transaction, one after another: the demo seed's way (one transaction, nothing left
// half done) and a test's. The route works row by row instead (routes/ga-intake.js).
export async function gaMigCommitAll(qc, oc, importId, actor) {
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1`, [importId]);
  const results = [];
  for (;;) {
    const ids = await gaMigPendingRows(qc, imp, GA_MIG_BATCH);
    if (!ids.length) break;
    for (const id of ids) results.push(await gaMigCommitRow(qc, oc, importId, id, actor));
    if (results.length > GA_MIG_MAX.vouchers + GA_MIG_MAX.ledgers) break;
  }
  const done = await gaMigCommitDone(qc, oc, importId, actor, { committed: results.length });
  return { results, ...done };
}

export const GA_MIG_COMMIT = Object.freeze({ batch: GA_MIG_BATCH, ms: GA_MIG_BATCH_MS });

// ── Reconciliation ───────────────────────────────────────────────────────────────────────────

// A vouchers import's figures, file against books: by type (count and the Dr total), and per ledger (Dr and Cr) with each difference
// and the rows behind it. "The file" is every voucher of the file that is in the books' business (not cancelled, not optional, not a
// type mapped to Skip); "the books" is what is posted and not reversed among the vouchers this import brought in or found already in.
export async function gaMigReconciliation(rd, imp, rows, ctx, map) {
  const inBooks = rows.filter(r => r.voucher_id);
  const ids = [...new Set(inBooks.map(r => r.voucher_id))];
  const vouchers = new Map(ids.length ? (await rd(
    `SELECT id, number, status, voucher_type, total, reversed_by_id FROM ga_vouchers WHERE id = ANY($1::int[])`, [ids])).map(v => [v.id, v]) : []);
  const lines = ids.length ? await rd(
    `SELECT l.voucher_id, l.ledger_id, l.debit, l.credit FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
      WHERE l.voucher_id = ANY($1::int[]) AND v.status = 'posted' AND v.reversed_by_id IS NULL`, [ids]) : [];
  const live = v => v && v.status === 'posted' && v.reversed_by_id == null;
  const typeOf = r => map.types.get(gaNormName(r.tally_type)) ?? null;
  const inFile = r => !r.cancelled && !r.optional && typeOf(r) !== 'skip';

  const types = new Map();
  const entry = key => {
    if (!types.has(key)) types.set(key, { voucher_type: key, label: key ? GA_TYPE_LABEL(key) : 'Not mapped', file_count: 0, file_paise: 0, books_count: 0, books_paise: 0, not_in: { error: 0, duplicate: 0, skipped: 0, ok: 0 } });
    return types.get(key);
  };
  for (const r of rows) {
    if (!inFile(r)) continue;
    const e = entry(typeOf(r));
    e.file_count += 1;
    e.file_paise += r.lines.reduce((s, l) => s + (l.debit_paise ?? 0), 0);
    const v = r.voucher_id ? vouchers.get(r.voucher_id) : null;
    if (live(v)) { e.books_count += 1; e.books_paise += gaToPaise(v.total); } else e.not_in[r.status] = (e.not_in[r.status] ?? 0) + 1;
  }

  const ledgers = new Map();
  const ledgerEntry = (key, name, ledgerId) => {
    if (!ledgers.has(key)) ledgers.set(key, { key, name, ledger_id: ledgerId, file_dr_paise: 0, file_cr_paise: 0, books_dr_paise: 0, books_cr_paise: 0, rows_not_in: [] });
    return ledgers.get(key);
  };
  for (const r of rows) {
    if (!inFile(r)) continue;
    const v = r.voucher_id ? vouchers.get(r.voucher_id) : null;
    for (const l of r.lines) {
      const key = gaNormName(l.ledger_name);
      const mapped = map.ledgers.get(key);
      const e = ledgerEntry(mapped?.action === 'match' ? `id:${mapped.ledger_id}` : `name:${key}`, mapped?.action === 'match' ? (ctx.ledgerById.get(mapped.ledger_id)?.name ?? l.ledger_name) : l.ledger_name, mapped?.action === 'match' ? mapped.ledger_id : null);
      e.file_dr_paise += l.debit_paise ?? 0;
      e.file_cr_paise += l.credit_paise ?? 0;
      if (!live(v) && !e.rows_not_in.includes(r.row_no)) e.rows_not_in.push(r.row_no);
    }
  }
  // A split pair (R16) is one row: Tally's one ledger against the pair's total.
  const pairOf = new Map([...(ctx.splitInputOf ?? new Map())].map(([out, input]) => [input, out]));
  for (const l of lines) {
    const id = pairOf.get(l.ledger_id) ?? l.ledger_id;
    const e = ledgerEntry(`id:${id}`, ctx.ledgerById.get(id)?.name ?? `Ledger ${id}`, id);
    e.books_dr_paise += gaToPaise(l.debit);
    e.books_cr_paise += gaToPaise(l.credit);
  }
  for (const [out, input] of ctx.splitInputOf ?? new Map()) {
    const e = ledgers.get(`id:${out}`);
    if (e) e.name = `${ctx.ledgerById.get(out)?.name ?? e.name} (with ${ctx.ledgerById.get(input)?.name ?? 'its Input ledger'})`;
  }
  const perLedger = [...ledgers.values()].map(e => ({
    ...e, difference_paise: (e.file_dr_paise - e.file_cr_paise) - (e.books_dr_paise - e.books_cr_paise),
    rows_not_in: e.rows_not_in.slice(0, 50),
  })).sort((a, b) => a.name.localeCompare(b.name));
  const byType = [...types.values()].map(t => ({ ...t, difference_count: t.file_count - t.books_count, difference_paise: t.file_paise - t.books_paise }));
  const differences = [
    ...byType.filter(t => t.difference_count || t.difference_paise).map(t => ({ kind: 'type', label: t.label,
      message: `${t.label}: ${plural(t.file_count, 'voucher')} in the file (${inr(t.file_paise)}), ${plural(t.books_count, 'voucher')} in the books (${inr(t.books_paise)}).`
        + (t.not_in.error ? ` ${t.not_in.error} with errors.` : '') + (t.not_in.ok ? ` ${t.not_in.ok} not committed yet.` : '') + (t.not_in.duplicate ? ` ${t.not_in.duplicate} duplicates of entries not in the books.` : '') })),
    ...perLedger.filter(e => e.difference_paise !== 0).map(e => ({ kind: 'ledger', label: e.name,
      message: `${e.name}: the file nets ${drcr(e.file_dr_paise - e.file_cr_paise)}, the books ${drcr(e.books_dr_paise - e.books_cr_paise)} — a difference of ${drcr(e.difference_paise)}${e.rows_not_in.length ? ` (rows ${e.rows_not_in.slice(0, 10).join(', ')}${e.rows_not_in.length > 10 ? '…' : ''} not in the books)` : ''}.` })),
  ];
  return { by_type: byType, per_ledger: perLedger, differences, ties: differences.length === 0,
    by_document: await gaMigByDocument(rd, rows.filter(r => inFile(r) && GA_FORM_TYPES.includes(typeOf(r))), vouchers, live),
    by_item: await gaMigByItem(rd, imp.book_id, rows.filter(inFile)) };
}

// By document (plan Task 15): each sale, purchase and note of the file, its item lines against the books' — their count, quantity and
// value. The bill form puts an entry's item lines first, in the file's order, so the books' side is its form's first lines; a row that fell
// back (or isn't in the books) has none. { checked, same, rows }: only the rows that differ are listed. The figures are informational: the
// books' own tie is the per-ledger one.
async function gaMigByDocument(rd, rows, vouchers, live) {
  const inBooks = rows.filter(r => r.voucher_id && live(vouchers.get(r.voucher_id)));
  const arap = inBooks.length ? await rd('SELECT voucher_id, line_no, qty, taxable FROM ga_arap_lines WHERE voucher_id = ANY($1::int[])',
    [[...new Set(inBooks.map(r => r.voucher_id))]]) : [];
  const out = { checked: 0, same: 0, rows: [] };
  for (const r of rows) {
    const n = (r.inventory ?? []).length;
    const file = {
      lines: n, qty_e3: (r.inventory ?? []).reduce((s, e) => s + (e.qty_e3 ?? 0), 0),
      paise: (r.inventory ?? []).reduce((s, e) => {
        const l = Number.isInteger(e.amount_line) ? r.lines[e.amount_line] : null;
        return s + (l ? Math.abs((l.debit_paise ?? 0) - (l.credit_paise ?? 0)) : 0);
      }, 0),
    };
    const mine = r.voucher_id && live(vouchers.get(r.voucher_id)) ? arap.filter(a => a.voucher_id === r.voucher_id && a.line_no <= n) : [];
    const books = { lines: mine.length, qty_e3: mine.reduce((s, a) => s + (a.qty == null ? 0 : Math.round(Number(a.qty) * 1000)), 0),
      paise: mine.reduce((s, a) => s + gaToPaise(a.taxable), 0) };
    out.checked += 1;
    if (file.lines === books.lines && file.qty_e3 === books.qty_e3 && file.paise === books.paise) out.same += 1;
    else out.rows.push({ row_id: r.id, number: r.number || null, came_as: r.came_as ?? null, file, books });
  }
  return out;
}

// By item (plan Task 15): each Tally item of the file, its lines as the item map takes them now — an ERP item's lines, flagged lines (no
// item decided: they come in as ledger lines marked "the ERP lacks it"), and ledger lines (kept so, the item's or its party's choice). The
// copy's unchecked choices count where GA_MIG_UNCHECKED=use (R1). [{ item, item_lines, flagged_lines, ledger_lines }], by name.
async function gaMigByItem(rd, bookId, rows) {
  const withItems = rows.filter(r => (r.inventory ?? []).length);
  if (!withItems.length) return [];
  const keys = await gaMigItemKeysOf(rd, bookId);
  const items = await gaMigItemChoicesOf(rd, bookId, 'item');
  const parties = await gaMigItemChoicesOf(rd, bookId, 'party');
  const useUnchecked = gaMigUseUnchecked();
  const by = new Map();
  for (const r of withItems) {
    const p = parties.get(gaNormName(r.party_name));
    const partyLines = p?.decision === 'ledger_lines' && (p.checked || useUnchecked);
    for (const e of r.inventory) {
      const name = e.item_name || '(no stock item)';
      const t = partyLines ? 'ledger_lines'
        : (e.item_name ? gaMigItemTarget(items.get(keys.get(gaNormName(e.item_name)) ?? `name:${gaNormName(e.item_name)}`) ?? null, { useUnchecked }) : null);
      const b = by.get(name) ?? { item: name, item_lines: 0, flagged_lines: 0, ledger_lines: 0 };
      if (t === 'ledger_lines') b.ledger_lines += 1; else if (t) b.item_lines += 1; else b.flagged_lines += 1;
      by.set(name, b);
    }
  }
  return [...by.values()].sort((a, b) => a.item.localeCompare(b.item));
}

// A masters import's reconciliation: each group and ledger of the file, in the books now or not.
export function gaMigMasterReconciliation(rows, ctx) {
  const found = r => (r.kind === 'group' ? (ctx.groupByKey.get(gaNormName(r.name)) ?? []).length > 0
    : (ctx.ledgerByTally.get(gaNormName(r.name)) ?? ctx.ledgerByName.get(gaNormName(r.name)) ?? []).length > 0);
  const out = { groups: { file: 0, books: 0 }, ledgers: { file: 0, books: 0 }, missing: [] };
  for (const r of rows) {
    if (r.status === 'skipped') continue;
    const bucket = r.kind === 'group' ? out.groups : out.ledgers;
    bucket.file += 1;
    if (found(r)) bucket.books += 1; else out.missing.push({ kind: r.kind, name: r.name, status: r.status });
  }
  out.ties = out.missing.length === 0;
  return out;
}

// ── Openings, discard, maps ──────────────────────────────────────────────────────────────────

// Hand a masters import's opening balances to Setup › Opening Balances (POST …/openings): an opening import (ga-import.js gaCreateImport),
// as at the day before the books begin, of every ledger of the file as the List of Accounts, the ledgers with an opening as the trial
// balance, and the opening bills. The opening import ties out and builds the Opening voucher on its own screen, as it always has.
export async function gaMigSendOpenings(qc, oc, importId, actor) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  if (!imp || imp.purpose !== 'masters') throw gaMissing();
  const book = await oc('SELECT id, books_begin FROM ga_books WHERE id = $1', [imp.book_id]);
  const rows = (await gaMasterRows(qc, imp.id)).filter(r => r.kind === 'ledger' && r.status !== 'skipped');
  const seen = new Set();
  const ledgers = rows.filter(r => { const k = gaNormName(r.name); return k && !seen.has(k) && seen.add(k); });
  const tb = ledgers.filter(r => (r.details?.opening_paise ?? 0) !== 0).map(r => ({
    tally_name: r.name, debit_paise: Math.max(r.details.opening_paise, 0), credit_paise: Math.max(-r.details.opening_paise, 0),
  }));
  if (!tb.length) throw gaError(409, 'GA_BAD_INPUT', 'The file holds no opening balances to send.');
  const bills = ledgers.flatMap(r => (r.details?.opening_bills ?? []).filter(b => b.amount_paise).map(b => ({
    tally_ledger_name: r.name, bill_ref: b.name || null, bill_date: b.bill_date, due_date: b.due_date, amount_paise: b.amount_paise,
    side: b.amount_paise > 0 ? 'dr' : 'cr',
  })));
  // The rows are ledgers, not a printed trial balance: a ledger named like a group is kept (gaCreateImport's rowsAreLedgers).
  const openingId = await gaCreateImport(qc, oc, {
    book_id: imp.book_id, purpose: 'opening', as_at: gaDayBefore(book.books_begin), file_names: imp.file_names,
    accounts: ledgers.map(r => ({ tally_name: r.name, tally_group: r.parent_name, gstin: r.gstin })), tb, bills,
  }, by, { rowsAreLedgers: true });
  await qc('UPDATE ga_imports SET summary = $2::jsonb WHERE id = $1', [imp.id, JSON.stringify({ ...(imp.summary ?? {}), openings_import_id: openingId })]);
  await gaAudit(qc, {
    bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'openings', userId: by.id, userName: by.name, source: 'import',
    after: { opening_import_id: openingId, ledgers: tb.length, bills: bills.length },
  });
  return { opening_import_id: openingId };
}

// Discard an import (POST …/discard): nothing more is committed from it. What it brought in stays in the books (reverse a voucher from
// Vouchers if it should not be there); the reason is in the log.
export async function gaMigDiscard(qc, oc, importId, reason, actor) {
  const by = gaActing(actor);
  const imp = await oc(`SELECT ${GA_IMPORT_COLS} FROM ga_imports WHERE id = $1 FOR UPDATE`, [importId]);
  if (!imp || !GA_PURPOSES.includes(imp.purpose)) throw gaMissing();
  if (imp.status === 'discarded') return gaImportOut(imp);
  const why = gaOptionalText(reason, 'reason', 500);
  const after = await oc(`UPDATE ga_imports SET status = 'discarded', summary = summary || $2::jsonb WHERE id = $1 RETURNING ${GA_IMPORT_COLS}`,
    [imp.id, JSON.stringify({ stage: 'discarded', discarded_by: by.name })]);
  await gaAudit(qc, { bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'discard', userId: by.id, userName: by.name, reason: why, source: 'import',
    before: { status: imp.status }, after: { status: 'discarded' } });
  return gaImportOut(after);
}

// The maps a book remembers (GET /general-accounting/migration/maps), with what they point at.
export async function gaMigMaps(bookId) {
  const rows = await q(
    `SELECT m.id, m.kind, m.source_name, m.target_type, m.target_ledger_id, l.name AS ledger_name, m.target_group_id, g.name AS group_name,
            m.updated_by, m.updated_at
       FROM ga_import_maps m LEFT JOIN ga_ledgers l ON l.id = m.target_ledger_id LEFT JOIN ga_groups g ON g.id = m.target_group_id
      WHERE m.book_id = $1 AND m.kind IN ('voucher_type', 'ledger', 'group') ORDER BY m.kind, lower(m.source_name)`, [bookId]);
  // (an item's or a party's choice is kept on Migration › Items, design 2026-11-27 §8.5)
  return { maps: rows };
}

// Forget a map (DELETE …/maps/:id): the next import proposes afresh. Audited.
export async function gaMigForgetMap(qc, oc, mapId, actor) {
  const by = gaActing(actor);
  const row = await oc('DELETE FROM ga_import_maps WHERE id = $1 RETURNING id, book_id, kind, source_name, target_type, target_ledger_id, target_group_id', [mapId]);
  if (!row) throw gaMissing();
  await gaAudit(qc, { bookId: row.book_id, entity: 'import_map', entityId: row.id, action: 'delete', userId: by.id, userName: by.name, source: 'ui', before: row });
  return { ok: true };
}

export const gaMigMapBookOf = async id => (await q('SELECT book_id FROM ga_import_maps WHERE id = $1', [gaIdOf(id)]))[0]?.book_id ?? null;
