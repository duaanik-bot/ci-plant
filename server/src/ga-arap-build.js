// General Accounting — receivables and payables: the entry forms' arithmetic (design 2026-11-20 §8.2; master design rows B5–B7, B29,
// B30, B46). PURE, as ga-tax.js is: a form as a person typed it and the book's facts (its state, its ledgers, the tax rules in force,
// the party) in, and out the draft that form makes, its lines and its tax rows, ready for gaCreateTaxedDraft, with every figure the
// form shows and the warnings and problems it should say. No pg, no await: ga-arap.js reads the facts (gaArapContext) and hands them
// in, the preview route answers what this says without saving, and the save routes save it.
//
//   gaArapCleanForm(kind, raw)    the form, checked for shape (a 400 for something that is not even the right kind of value) and
//                                 put in one spelling; a missing value is left null, for gaArapBuild to say as a problem
//   gaArapBuild(kind, form, ctx)  { voucher_type, voucher_date, narration, reference, lines, taxes, party_ledger_id,
//                                   allocation_plan, settlement, against_voucher_id, certificate, totals, items, warnings, problems }
//
// The kinds (lib/general-accounting/arap.js GA_ARAP_KINDS): a sales invoice, a credit note or debit note to a customer, a purchase
// bill, a debit note to a vendor, a receipt, a payment.
//
// GST (ga-tax.js does the sums): each taxable line takes the rate of the ACTIVE gst_rate rule whose params name the longest prefix
// of its HSN/SAC (params { hsn_prefixes: ['4819', …], rate }). No rule: the person picks the rate and confirms it ("No active rule
// for this HSN — confirm the rate"); a rate other than the rule's needs the same confirmation. A rate is never written here. The
// supply is intra-state (CGST + SGST) when the supplier's state is the place of supply, else inter-state (IGST); exports and SEZ
// supplies are IGST, zero-rated under LUT unless the form says the tax is paid. Reverse charge: on a sale the buyer pays (the tax
// rows say how much, no output tax is booked); on a purchase the business pays (RCM payable is credited, input tax debited when
// the credit is eligible). Input tax that is ineligible or blocked is part of the line's cost.
// TDS (purchase bills and payments): the vendor ledger's rule (tds_rule_key) or one picked, its rate by the deductee's kind from the
// PAN, the rule's no-PAN rate without one; a lower-deduction certificate in force covers what is left of its limit at its own rate.
// The thresholds come back as information; whether to deduct is the person's choice, said in a warning when it looks unneeded.
// TCS (sales invoices): only when the person applies an active tcs_rate rule (scrap sales, say) — "Confirm with your CA".
// GST on an advance received for services: on the receipt, at the rate of the SAC's rule (or one confirmed), tax-inclusive.
//
// Money is whole paise; rates are percentages with at most four decimals, read through gaRateE4. Round-off: the party's amount is
// rounded half up to the rupee and the difference goes to the round-off ledger (none found: nothing is rounded, and a warning says so).
//
// Lines come out in Tally's order: the party first, then the items, then the taxes, TCS/TDS and the round-off; a receipt or payment
// leads with the bank. Each tax row names the line that carries its value (line_no, 1-based).
//
// The tax rows as the Compliance slice's returns read them (GSTR-1/3B, ITC, TDS): every figure POSITIVE, the voucher type saying
// which way it counts (a credit note takes away, a debit note to a vendor takes credit away); a GST row carries party_gstin,
// place_of_supply, supply_type and hsn_sac, and on a purchase itc_eligibility and reverse_charge; a TDS or TCS row carries rule_key,
// section_code, party_pan, deductee_kind (the kind its rate was worked out for: 'other' without a PAN; on TDS a customer deducted,
// the business's own), rate, the base in taxable_value and the amount in withheld. A purchase bill's reference IS the vendor's bill
// number, which its party line also carries as bill_ref, with the vendor's bill date as bill_date.

import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaActiveRule, gaGstSplit, gaHalves, gaRateE4, gaRateText, gaTaxOn, gaTdsAmount } from './ga-tax.js';
import { gaDeducteeKind, gaInStateName, gaIsGstin, gaIsPan, gaPanFromGstin, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { gaBillDate, gaVoucherDate } from './ga-vouchers.js';
import {
  GA_ARAP_SETTLEMENTS, GA_ARAP_TAX_TYPES, gaArapAddDays, gaArapKindOf, gaArapLineValue, gaArapPlanPick, gaArapQtyE3, gaArapUnitRateE4,
} from '../../client/src/lib/general-accounting/arap.js';
import { GA_MAX_PAISE, gaFormatINR } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_ITEM_SOURCES, gaGoodsRate, gaItemKey, gaItemTaxFill, gaLedgerRuleFor, gaPurposeOfKind,
} from '../../client/src/lib/general-accounting/trade.js';

const GA_ITEMS_MAX = 100;
const GA_PICKS_MAX = 200;
const ITEM_KINDS = Object.freeze(['sales_invoice', 'credit_note', 'debit_note', 'purchase_bill', 'vendor_debit_note']);
const MONEY_KINDS = Object.freeze(['receipt', 'payment']);
const ITC = Object.freeze(['eligible', 'ineligible', 'blocked']);
const SUPPLIES = Object.freeze(['b2b', 'b2c', 'export', 'sez']);
const INSTRUMENTS = Object.freeze(['cheque', 'neft', 'rtgs', 'imps', 'upi', 'cash', 'card', 'other']);
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const inr = p => gaFormatINR(p);
const pct = e4 => `${gaRateText(e4).replace(/\.?0+$/, '')}%`;

// ── Cleaning: one spelling, and a 400 for a value of the wrong kind ──────────────────────────

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function flagOf(value, field, otherwise = false) {
  if (value == null) return otherwise;
  if (typeof value !== 'boolean') throw gaBad(`${field} is true or false.`, field);
  return value;
}
function idOf(value, field, what) {
  if (value == null || value === '') return null;
  const id = gaIdOf(value);
  if (id == null) throw gaBad(`${what} isn't one of this book's.`, field);
  return id;
}
function paiseOf(value, field, where) {
  if (value == null || value === '') return null;
  if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${where}: an amount is a whole number of paise, from zero to under ₹1 lakh crore.`, { field });
  }
  return value;
}
function stateOf(value, field) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9]{2}$/.test(value)) throw gaBad('A state is its two-digit GST code, like 03.', field);
  return value;
}
function hsnOf(value, field) {
  if (value == null || value === '') return null;
  const digits = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\s.]/g, '') : '';
  if (!/^[0-9]{2,8}$/.test(digits)) throw gaBad('An HSN or SAC code is 2 to 8 digits, like 4819 or 48192010.', field);
  return digits;
}
function rateE4Of(value, field) {
  if (value == null || value === '') return null;
  return gaRateE4(value, field);
}
function wordOf(value, allowed, field, what, otherwise = null) {
  if (value == null || value === '') return otherwise;
  if (typeof value !== 'string' || !allowed.includes(value)) throw gaBad(`${what} is one of ${allowed.join(', ')}.`, field);
  return value;
}
function textOf(value, field, max) { return gaOptionalText(value, field, max); }
function numberTextOf(value, field, read, what) {
  if (value == null || value === '') return null;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null;
  if (text == null) throw gaBad(`${what} is a number.`, field);
  if (text === '') return null;
  if (read(text) == null) throw gaBad(`${what} isn't a number this form can read.`, field);
  return text;
}

// An address on a form or a party's ledger (design 2026-11-21 own invoicing §8.5), in one spelling: { address_id, name, line1, line2,
// place, pin, state_code, gstin }, every runs of spaces one space, the PIN six digits not starting with 0, the state its two-digit code, the
// GSTIN in capitals. null for none. `field` names where it sits ('bill_to'), so a refusal names the key ('bill_to.pin'); without it, the key.
export function gaCleanAddress(raw, field = null) {
  const at = key => (field ? `${field}.${key}` : key);
  if (raw == null) return null;
  if (!isObject(raw)) throw gaBad('An address is { name, line1, line2, place, pin, state_code, gstin }.', field ?? 'address');
  const line = (key, max) => { const t = textOf(raw[key], at(key), max); return t == null ? null : t.replace(/\s+/g, ' '); };
  const pinText = raw.pin == null || raw.pin === '' ? null : String(raw.pin).replace(/\s/g, '');
  if (pinText != null && !/^[1-9][0-9]{5}$/.test(pinText)) throw gaBad('A PIN code is six digits, and does not start with 0.', at('pin'));
  let gstin = null;
  if (raw.gstin != null && raw.gstin !== '') {
    gstin = typeof raw.gstin === 'string' ? gaTaxId(raw.gstin) : '';
    if (!gaIsGstin(gstin)) throw gaBad("That isn't a GSTIN.", at('gstin'));
  }
  return {
    address_id: idOf(raw.address_id, at('address_id'), 'The address'),
    name: line('name', 200), line1: line('line1', 100), line2: line('line2', 100), place: line('place', 50),
    pin: pinText, state_code: stateOf(raw.state_code, at('state_code')), gstin,
  };
}

function cleanSettlement(raw, field) {
  if (raw == null) return { mode: 'auto', bills: [] };
  if (!isObject(raw)) throw gaBad('The settlement is { mode, bills }.', field);
  const mode = wordOf(raw.mode, Object.keys(GA_ARAP_SETTLEMENTS), `${field}.mode`, 'The settlement', 'auto');
  let bills = [];
  if (mode === 'pick') {
    if (!Array.isArray(raw.bills) || raw.bills.length > GA_PICKS_MAX) throw gaBad(`Pick lists the bills, at most ${GA_PICKS_MAX}.`, `${field}.bills`);
    bills = raw.bills.map((b, i) => {
      if (!isObject(b)) throw gaBad(`Bill ${i + 1} of the pick must be an object.`, `${field}.bills[${i}]`);
      const billId = idOf(b.bill_id, `${field}.bills[${i}].bill_id`, `Bill ${i + 1} of the pick`);
      return { bill_id: billId, amount_paise: paiseOf(b.amount_paise, `${field}.bills[${i}].amount_paise`, `Bill ${i + 1} of the pick`) ?? 0 };
    }).filter(b => b.bill_id != null && b.amount_paise > 0);
    if (new Set(bills.map(b => b.bill_id)).size !== bills.length) throw gaBad('Pick names each bill once.', `${field}.bills`);
  }
  return { mode, bills };
}

function cleanTds(raw, field) {
  if (raw == null) return { apply: false, rule_id: null, variant: null, base_paise: null, use_certificate: true, rate_e4: null, rate_confirmed: false };
  if (!isObject(raw)) throw gaBad('TDS is { apply, rule_id, base_paise }.', field);
  return {
    apply: flagOf(raw.apply, `${field}.apply`),
    rule_id: idOf(raw.rule_id, `${field}.rule_id`, 'The TDS rule'),
    variant: textOf(raw.variant, `${field}.variant`, 50),
    base_paise: paiseOf(raw.base_paise, `${field}.base_paise`, 'The TDS base'),
    use_certificate: flagOf(raw.use_certificate, `${field}.use_certificate`, true),
    rate_e4: rateE4Of(raw.rate, `${field}.rate`),
    rate_confirmed: flagOf(raw.rate_confirmed, `${field}.rate_confirmed`),
  };
}

// The ERP item a line names (design 2026-11-21 own invoicing §8.2): its source and id, and the code, name and party item code it was
// picked under — gaArapStampItems writes those from the ERP at every save. null for a ledger line.
function cleanLineItem(raw, field, where) {
  if (raw == null) return null;
  if (!isObject(raw)) throw gaBad(`${where}: the item is { source, id }.`, field);
  if (typeof raw.source !== 'string' || !GA_ITEM_SOURCES.includes(raw.source)) throw gaBad(`${where}: an item is a product, a material or a tool.`, field);
  const id = gaIdOf(raw.id);
  if (id == null) throw gaBad(`${where}: that item isn't one of the ERP's.`, field);
  return {
    source: raw.source, id, code: textOf(raw.code, `${field}.code`, 60), name: textOf(raw.name, `${field}.name`, 200),
    party_code: textOf(raw.party_code, `${field}.party_code`, 60),
  };
}
function uqcOf(value, field) {
  if (value == null || value === '') return null;
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(text)) throw gaBad('A UQC is the GST unit code of three letters, like NOS or KGS.', field);
  return text;
}
const NOTE_KINDS = Object.freeze(['credit_note', 'debit_note', 'vendor_debit_note']);
// The documents the book issues, which the switch from Tally hands to General Accounting (design 2026-11-21 own invoicing §8.11).
const SWITCH_KINDS = Object.freeze(['sales_invoice', 'credit_note', 'debit_note', 'vendor_debit_note']);
const FILL_FIELDS = Object.freeze(['hsn_sac', 'unit', 'uqc']);
const FILL_LABELS = Object.freeze({ hsn_sac: 'HSN/SAC', unit: 'unit', uqc: 'UQC' });

function cleanItem(raw, i, purchase, kind) {
  const at = `lines[${i}]`;
  const where = `Line ${i + 1}`;
  if (!isObject(raw)) throw gaBad(`${where} must be an object.`, at);
  const item = cleanLineItem(raw.item, `${at}.item`, where);
  const erpMissing = flagOf(raw.erp_missing, `${at}.erp_missing`);
  if (item && erpMissing) throw gaBad(`${where}: a line that names an ERP item is not one the ERP lacks.`, `${at}.erp_missing`);
  const orderLine = idOf(raw.order_line_id, `${at}.order_line_id`, `${where}'s order line`);
  if (orderLine != null && kind !== 'sales_invoice') throw gaBad(`${where}: only a sales invoice bills an order line.`, `${at}.order_line_id`);
  const againstLine = idOf(raw.against_line_id, `${at}.against_line_id`, `${where}'s line it is against`);
  if (againstLine != null && !NOTE_KINDS.includes(kind)) throw gaBad(`${where}: only a note is against a line of an invoice or a bill.`, `${at}.against_line_id`);
  return {
    ledger_id: idOf(raw.ledger_id, `${at}.ledger_id`, `${where}'s ledger`),
    item,
    description: textOf(raw.description, `${at}.description`, 500),
    hsn_sac: hsnOf(raw.hsn_sac, `${at}.hsn_sac`),
    qty: numberTextOf(raw.qty, `${at}.qty`, gaArapQtyE3, `${where}'s quantity`),
    unit: textOf(raw.unit, `${at}.unit`, 20),
    uqc: uqcOf(raw.uqc, `${at}.uqc`),
    rate: numberTextOf(raw.rate, `${at}.rate`, gaArapUnitRateE4, `${where}'s rate`),
    amount_paise: paiseOf(raw.amount_paise, `${at}.amount_paise`, where),
    tax_type: wordOf(raw.tax_type, Object.keys(GA_ARAP_TAX_TYPES), `${at}.tax_type`, `${where}'s GST`, 'taxable'),
    gst_rate_e4: rateE4Of(raw.gst_rate, `${at}.gst_rate`),
    rate_confirmed: flagOf(raw.rate_confirmed, `${at}.rate_confirmed`),
    itc: purchase ? wordOf(raw.itc, ITC, `${at}.itc`, `${where}'s input tax credit`, 'eligible') : null,
    dims: raw.dims == null ? {} : (isObject(raw.dims) ? raw.dims : (() => { throw gaBad(`${where}: dimensions are an object.`, `${at}.dims`); })()),
    packages: textOf(raw.packages, `${at}.packages`, 50),
    erp_missing: erpMissing,
    order_line_id: orderLine,
    against_line_id: againstLine,
  };
}

// A form's details (design 2026-11-21 own invoicing §8.7): the references and the transport, keyed exactly as ga_arap_details' columns, each
// optional, in one spelling; a key it does not know, or a value of the wrong kind, is a 400 at `<field>.<key>`. null for none.
const TRANSPORT_MODES = Object.freeze(['road', 'rail', 'air', 'ship']);
const VEHICLE_TYPES = Object.freeze(['regular', 'odc']);
const DETAIL_TEXTS = Object.freeze({
  buyer_order_no: 60, other_references: 200, payment_terms: 200, dispatch_doc_no: 60, dispatched_through: 100, transporter_id: 15,
  lr_no: 30, destination: 100, delivery_terms: 200,
});
export const GA_DETAIL_KEYS = Object.freeze(['buyer_order_no', 'buyer_order_date', 'other_references', 'payment_terms', 'dispatch_doc_no',
  'dispatched_through', 'transporter_id', 'transport_mode', 'vehicle_no', 'vehicle_type', 'lr_no', 'lr_date', 'distance_km', 'destination',
  'delivery_terms']);
export function gaCleanDetails(raw, field = 'details') {
  if (raw == null) return null;
  if (!isObject(raw)) throw gaBad('The details are an object of the references and the transport.', field);
  for (const key of Object.keys(raw)) if (!GA_DETAIL_KEYS.includes(key)) throw gaBad(`The details hold no ${key}.`, `${field}.${key}`);
  const out = {};
  for (const key of GA_DETAIL_KEYS) {
    const at = `${field}.${key}`;
    const v = raw[key];
    if (Object.prototype.hasOwnProperty.call(DETAIL_TEXTS, key)) out[key] = textOf(v, at, DETAIL_TEXTS[key]);
    else if (key === 'buyer_order_date' || key === 'lr_date') out[key] = gaBillDate(v, at, key === 'lr_date' ? 'The LR/RR date' : "The buyer's order date");
    else if (key === 'transport_mode') out[key] = wordOf(v, TRANSPORT_MODES, at, 'The mode of transport');
    else if (key === 'vehicle_type') out[key] = wordOf(v, VEHICLE_TYPES, at, 'The vehicle type');
    else if (key === 'vehicle_no') {
      const t = textOf(v, at, 30);
      const plate = t == null ? null : t.replace(/[\s-]/g, '').toUpperCase();
      if (plate != null && !/^[A-Z0-9]{1,20}$/.test(plate)) throw gaBad('A vehicle number is letters and digits, like PB01AB1234.', at);
      out[key] = plate;
    } else if (key === 'distance_km') {
      if (v == null || v === '') out[key] = null;
      else {
        const n = typeof v === 'number' ? v : (typeof v === 'string' && /^[0-9]{1,4}$/.test(v.trim()) ? Number(v.trim()) : NaN);
        if (!Number.isInteger(n) || n < 0 || n > 4000) throw gaBad('The distance is whole kilometres, from 0 to 4,000.', at);
        out[key] = n;
      }
    }
  }
  return out;
}

// The form of a kind, in one spelling. Shape is checked here (a 400 for a value of the wrong kind); what is missing stays null.
export function gaArapCleanForm(kind, raw) {
  const meta = gaArapKindOf(kind);
  if (!meta) throw gaBad(`A receivables or payables entry is one of: ${[...ITEM_KINDS, ...MONEY_KINDS].join(', ')}.`, 'kind');
  if (!isObject(raw)) throw gaBad('Send the form as an object.', 'form');
  const f = {
    kind,
    party_ledger_id: idOf(raw.party_ledger_id, 'party_ledger_id', 'The party'),
    date: raw.date == null || raw.date === '' ? null : gaVoucherDate(raw.date, 'date'),
    narration: textOf(raw.narration, 'narration', 2000),
    reference: textOf(raw.reference, 'reference', 255),
  };
  if (ITEM_KINDS.includes(kind)) {
    const purchase = meta.side === 'payable';
    if (raw.lines != null && !Array.isArray(raw.lines)) throw gaBad('The lines must be a list.', 'lines');
    const lines = raw.lines ?? [];
    if (lines.length > GA_ITEMS_MAX) throw gaBad(`A form takes ${GA_ITEMS_MAX} lines at most.`, 'lines');
    f.lines = lines.map((line, i) => cleanItem(line, i, purchase, kind));
    f.place_of_supply = stateOf(raw.place_of_supply, 'place_of_supply');
    f.supply_type = purchase ? null : wordOf(raw.supply_type, SUPPLIES, 'supply_type', 'The supply');
    f.export_with_tax = flagOf(raw.export_with_tax, 'export_with_tax');
    f.reverse_charge = flagOf(raw.reverse_charge, 'reverse_charge');
    f.bill_ref = textOf(raw.bill_ref, 'bill_ref', 100);
    f.bill_date = gaBillDate(raw.bill_date, 'bill_date', purchase ? "The vendor's bill date" : 'The bill date');
    f.due_date = gaBillDate(raw.due_date, 'due_date', 'The due date');
    f.against_voucher_id = idOf(raw.against_voucher_id, 'against_voucher_id', 'The entry it is against');
    f.adjust_on_account = flagOf(raw.adjust_on_account, 'adjust_on_account');
    f.round_off = flagOf(raw.round_off, 'round_off', true);
    f.round_off_ledger_id = idOf(raw.round_off_ledger_id, 'round_off_ledger_id', 'The round-off ledger');
    f.supplier_state = purchase ? stateOf(raw.supplier_state, 'supplier_state') : null;
    // The parties' addresses and the details (design 2026-11-21 own invoicing §8.5, §8.7): copied onto the form, for this document only.
    f.bill_to = purchase ? null : gaCleanAddress(raw.bill_to, 'bill_to');
    f.ship_to = purchase ? null : gaCleanAddress(raw.ship_to, 'ship_to');
    f.supplier_address = purchase ? gaCleanAddress(raw.supplier_address, 'supplier_address') : null;
    f.dispatch_from = kind === 'sales_invoice' || kind === 'debit_note' ? gaCleanAddress(raw.dispatch_from, 'dispatch_from') : null;
    f.details = gaCleanDetails(raw.details, 'details');
    if (kind === 'sales_invoice') {
      const tcs = raw.tcs == null ? {} : (isObject(raw.tcs) ? raw.tcs : (() => { throw gaBad('TCS is { apply, rule_id, base }.', 'tcs'); })());
      f.tcs = {
        apply: flagOf(tcs.apply, 'tcs.apply'),
        rule_id: idOf(tcs.rule_id, 'tcs.rule_id', 'The TCS rule'),
        base: wordOf(tcs.base, ['invoice_value', 'taxable'], 'tcs.base', 'The TCS base', 'invoice_value'),
      };
    }
    if (kind === 'purchase_bill') f.tds = cleanTds(raw.tds, 'tds');
  } else {
    f.bank_ledger_id = idOf(raw.bank_ledger_id, 'bank_ledger_id', 'The bank or cash ledger');
    f.amount_paise = paiseOf(raw.amount_paise, 'amount_paise', 'The amount');
    f.settlement = cleanSettlement(raw.settlement, 'settlement');
    const instrument = raw.instrument == null ? {} : (isObject(raw.instrument) ? raw.instrument : (() => { throw gaBad('The instrument is { kind, number, date }.', 'instrument'); })());
    f.instrument = {
      kind: wordOf(instrument.kind, INSTRUMENTS, 'instrument.kind', 'The instrument'),
      number: textOf(instrument.number, 'instrument.number', 50),
      date: gaBillDate(instrument.date, 'instrument.date', "The instrument's date"),
    };
    if (kind === 'receipt') {
      f.tds_paise = paiseOf(raw.tds_paise, 'tds_paise', 'The TDS the customer deducted');
      f.tds_base_paise = paiseOf(raw.tds_base_paise, 'tds_base_paise', 'The TDS base');
      f.tds_section = textOf(raw.tds_section, 'tds_section', 50);
      // The rule the section stands for, when the person picked it from the book's TDS codes or rules (it rides on the tax row).
      f.tds_rule_key = textOf(raw.tds_rule_key, 'tds_rule_key', 100);
      if (f.tds_rule_key != null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.tds_rule_key)) throw gaBad('A TDS rule key is letters, digits, dots, dashes and underscores.', 'tds_rule_key');
      const g = raw.advance_gst == null ? {} : (isObject(raw.advance_gst) ? raw.advance_gst : (() => { throw gaBad('GST on the advance is an object.', 'advance_gst'); })());
      f.advance_gst = {
        apply: flagOf(g.apply, 'advance_gst.apply'),
        hsn_sac: hsnOf(g.hsn_sac, 'advance_gst.hsn_sac'),
        gst_rate_e4: rateE4Of(g.gst_rate, 'advance_gst.gst_rate'),
        rate_confirmed: flagOf(g.rate_confirmed, 'advance_gst.rate_confirmed'),
        place_of_supply: stateOf(g.place_of_supply, 'advance_gst.place_of_supply'),
        adjust_ledger_id: idOf(g.adjust_ledger_id, 'advance_gst.adjust_ledger_id', 'The GST-on-advances ledger'),
      };
    } else {
      f.tds = cleanTds(raw.tds, 'tds');
    }
  }
  return f;
}

// The form with its item lines stamped from the ERP as it is at this save (design 2026-11-21 own invoicing §8.2, §8.3): each item's code,
// name and party item code from ctx.items, and a blank HSN/SAC, unit or UQC from the item's fill (its override in the book, the ERP's own,
// its kind's default). PURE. A line whose item the ERP doesn't hold is left as it came, for the build to refuse. The save stores this form,
// so the record says what the ERP said when it was entered, and a later rename in the ERP never changes a posted document.
export function gaArapStampItems(form, ctx) {
  if (!Array.isArray(form?.lines)) return form;
  const facts = ctx?.trade ?? {};
  return {
    ...form,
    lines: form.lines.map(line => {
      if (!line.item) return line;
      const key = gaItemKey(line.item.source, line.item.id);
      const erp = ctx?.items?.get(key) ?? null;
      if (!erp) return line;
      const fill = gaItemTaxFill({ item: erp, override: facts.overrides?.get(key) ?? null, defaults: facts.defaults ?? [], hsnUqc: facts.hsnUqc });
      return {
        ...line,
        item: { source: line.item.source, id: line.item.id, code: erp.code ?? null, name: erp.name ?? null, party_code: erp.party_item_code ?? null },
        hsn_sac: line.hsn_sac ?? fill.hsn_sac, unit: line.unit ?? fill.unit, uqc: line.uqc ?? fill.uqc,
      };
    }),
  };
}

// ── The rules ──────────────────────────────────────────────────────────────────────────────

// The prefixes a gst_rate rule's params name: hsn_prefixes (a list), or hsn_prefix / hsn / sac / sac_prefixes, as digits.
function prefixesOf(rule) {
  const p = isObject(rule?.params) ? rule.params : {};
  return [p.hsn_prefixes, p.hsn_prefix, p.hsn, p.sac_prefixes, p.sac].flat()
    .filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).replace(/[^0-9]/g, '')).filter(Boolean);
}

// The active gst_rate rule for an HSN/SAC code on a day: of the rules in force whose params name a prefix of the code, the one with
// the longest prefix (the most particular), then the highest version, then the highest id; null for none. A rule whose rate
// cannot be read is no rule. PURE.
export function gaArapGstRuleFor(rules, hsn, date) {
  if (!hsn || !Array.isArray(rules)) return null;
  let best = null;
  for (const rule of rules) {
    if (rule?.area !== 'gst_rate' || (rule.status !== undefined && rule.status !== 'active')) continue;
    if (!(typeof rule.effective_from === 'string' && rule.effective_from <= date && (rule.effective_to == null || rule.effective_to >= date))) continue;
    let rate;
    try { rate = gaRateE4(rule.params?.rate); } catch { continue; }
    const longest = prefixesOf(rule).filter(prefix => hsn.startsWith(prefix)).reduce((n, prefix) => Math.max(n, prefix.length), 0);
    if (!longest) continue;
    const key = [longest, rule.version ?? 0, rule.id ?? 0];
    if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])))) {
      best = { rule, rate, key };
    }
  }
  return best ? { rule: best.rule, rate_e4: best.rate } : null;
}

// The section a TDS or TCS row names: the rule's section and Table item, spelt as the Compliance slice spells them ('393(1) 6(i)'),
// or whichever of the two it gives.
function sectionOf(rule) {
  const p = isObject(rule?.params) ? rule.params : {};
  if (p.section && p.table_item) return `${p.section} ${p.table_item}`;
  return p.section ?? p.table_item ?? null;
}

// A rule of an area in force on the day, by id: the one a form picked. null when it is not one (not active, another area, out of window).
function ruleById(rules, area, id, date) {
  if (id == null) return null;
  const rule = (rules ?? []).find(r => r?.id === id && r.area === area);
  if (!rule) return null;
  return rule.effective_from <= date && (rule.effective_to == null || rule.effective_to >= date) ? rule : null;
}

// A TCS rule's rate for a buyer: params.rate, or params.rates by kind ('other' when the rule names none for it, 'no_pan' without a
// PAN). null when it names none.
function tcsRateE4(rule, kind, hasPan) {
  const p = isObject(rule?.params) ? rule.params : {};
  const pick = !hasPan && isObject(p.rates) && p.rates.no_pan != null ? p.rates.no_pan
    : isObject(p.rates) ? (p.rates[kind] ?? p.rates.other ?? null) : p.rate;
  try { return pick == null ? null : gaRateE4(pick); } catch { return null; }
}

// ── The build ──────────────────────────────────────────────────────────────────────────────

// The rupee nearest to an amount in paise, half up: 12345.50 → 12346.00.
const roundRupee = paise => Math.floor((paise + 50) / 100) * 100;

// The GST inside a tax-inclusive amount at a rate (ten-thousandths of a percent): amount × rate / (100% + rate), half up to the paisa.
// An advance's GST on the first `part` paise of it: whole × part / of, half up, in BigInt (all three whole paise, none below
// nothing). Worked on running totals, the shares of every slice of the advance add up to its GST exactly.
export function gaArapAdvanceShare(wholePaise, partPaise, ofPaise) {
  if (!(ofPaise > 0) || !(partPaise > 0) || !(wholePaise > 0)) return 0;
  const part = BigInt(Math.min(partPaise, ofPaise));
  return Number((BigInt(wholePaise) * part * 2n + BigInt(ofPaise)) / (2n * BigInt(ofPaise)));
}

export function gaInclusiveTax(amountPaise, e4) {
  const num = BigInt(amountPaise) * BigInt(e4);
  const den = 1000000n + BigInt(e4);
  return Number((num * 2n + den) / (2n * den));
}

// The GST rate of an item line, by the rules and the person's choice (see the header): { e4, rule } or a problem said through `need`.
// As in Tally (the migration's own way in, ctx.asInTally), a rate the line carries is Tally's, taken as confirmed with no warning: it
// carries the rule when it is the rule's rate (`tally` marks it, for the entry's one note).
function itemRate(line, i, ctx, date, need, warn) {
  const at = `lines[${i}]`;
  const where = `Line ${i + 1}`;
  const found = gaArapGstRuleFor(ctx.rules.gst, line.hsn_sac, date);
  const own = line.gst_rate_e4;
  if (ctx.asInTally && own != null) return { e4: own, rule: found && found.rate_e4 === own ? found.rule : null, tally: true };
  if (found && (own == null || own === found.rate_e4)) return { e4: found.rate_e4, rule: found.rule };
  if (found) {
    if (!line.rate_confirmed) {
      need(false, `${at}.rate_confirmed`, `${where}: the active rule ${found.rule.rule_key} (v${found.rule.version ?? 1}) says ${pct(found.rate_e4)} for HSN ${line.hsn_sac}. Leave the rate to the rule, or confirm ${pct(own)}.`);
      return null;
    }
    warn('rate_overridden', `${where}: ${pct(own)} is used as you confirmed it; the active rule ${found.rule.rule_key} says ${pct(found.rate_e4)}.`, { line: i + 1 });
    return { e4: own, rule: null };
  }
  const code = line.hsn_sac ? `HSN ${line.hsn_sac}` : 'a line with no HSN/SAC code';
  if (own == null) {
    need(false, `${at}.gst_rate`, `${where}: No active rule for ${code} — pick the rate and confirm it.`);
    return null;
  }
  if (!line.rate_confirmed) {
    need(false, `${at}.rate_confirmed`, `${where}: No active rule for ${code} — confirm the rate (${pct(own)}).`);
    return null;
  }
  warn('rate_confirmed', `${where}: No active rule for ${code}; ${pct(own)} is used as you confirmed it.`, { line: i + 1 });
  return { e4: own, rule: null };
}

// A ledger a line may book an item to: this book's, switched on, not a party's and not a bank's or cash.
function itemLedgerProblem(ledger, where) {
  if (!ledger) return `${where}: that ledger isn't one of this book's.`;
  if (!ledger.active) return `${where}: ${ledger.name} is switched off.`;
  if (ledger.side) return `${where}: ${ledger.name} is a party's ledger. Book the item to a sales, purchase or expense ledger.`;
  if (ledger.is_bank_cash) return `${where}: ${ledger.name} is a bank or cash ledger.`;
  if (!ledger.manual_entry) return `${where}: ${ledger.name} is kept for system entries only.`;
  return null;
}

// The ledger of a tax role, or a problem naming the role.
const ROLE_NAMES = Object.freeze({
  output_cgst: 'Output CGST', output_sgst: 'Output SGST', output_igst: 'Output IGST', input_cgst: 'Input CGST', input_sgst: 'Input SGST',
  input_igst: 'Input IGST', rcm_payable: 'GST payable on reverse charge', tds_payable: 'TDS payable', tds_receivable: 'TDS receivable',
  tcs_payable: 'TCS payable', tcs_receivable: 'TCS receivable',
});

// TDS on a base for a vendor (purchase bills and payments): the certificate's share at its rate and the rest at the rule's, as
// [{ base_paise, rate_e4, amount_paise, certificate }], with the warnings. `need` and `warn` say what is missing or worth knowing.
function tdsParts({ f, ctx, party, date, base, need, warn }) {
  const t = f.tds;
  const rule = t.rule_id != null ? ruleById(ctx.rules.tds, 'tds_rate', t.rule_id, date)
    : party?.tds_rule_key ? gaActiveRule(ctx.rules.tds.filter(r => r.area === 'tds_rate'), party.tds_rule_key, date) : null;
  const pan = party ? (gaIsPan(party.pan) ? gaTaxId(party.pan) : gaPanFromGstin(party.gstin)) : null;
  const kind = pan ? gaDeducteeKind(pan) : 'other';
  if (t.rule_id != null && !rule) { need(false, 'tds.rule_id', 'That TDS rule is not active on this date. Pick another, or leave TDS off.'); return null; }
  if (!rule) {
    if (t.rate_e4 == null) {
      need(false, 'tds.rule_id', party?.tds_rule_key
        ? `No active TDS rule ${party.tds_rule_key} on ${date}. Pick an active rule, or type the rate and confirm it.`
        : 'Pick the TDS section (an active rule), or type the rate and confirm it.');
      return null;
    }
    if (!t.rate_confirmed) { need(false, 'tds.rate_confirmed', `No active TDS rule — confirm the rate (${pct(t.rate_e4)}).`); return null; }
    warn('tds_rate_confirmed', `No active TDS rule: ${pct(t.rate_e4)} is used as you confirmed it.`);
    // The section is still the one the vendor's ledger names, so the tax row keeps that rule's key.
    return { rule: null, rule_key: party?.tds_rule_key ?? null, pan, kind,
      parts: [{ base_paise: base, rate_e4: t.rate_e4, amount_paise: gaTaxOn(base, gaRateText(t.rate_e4)), certificate: null }] };
  }
  // A rule may name variants with rates of their own (fees for technical services, say); the form picks one by name.
  const variants = isObject(rule.params?.variants) ? rule.params.variants : {};
  if (t.variant && !has(variants, t.variant)) { need(false, 'tds.variant', `The rule ${rule.rule_key} has no "${t.variant}".`); return null; }
  const params = t.variant ? { ...rule.params, ...variants[t.variant] } : rule.params;
  let normal;
  try {
    normal = gaTdsAmount({ base_paise: base, params, deductee_kind: kind, has_pan: Boolean(pan) });
  } catch (e) {
    need(false, 'tds.rule_id', `The TDS rule ${rule.rule_key} can't be used: ${e.message}`);
    return null;
  }
  if (!pan) warn('tds_no_pan', `${party?.name ?? 'The vendor'} has no PAN on its ledger: the rule's no-PAN rate of ${normal.rate}% applies.`);
  // Thresholds, as information.
  const ytd = ctx.party?.tds_ytd?.[rule.rule_key] ?? 0;
  const single = normal.threshold_single_paise;
  const aggregate = normal.threshold_aggregate_paise;
  const overSingle = single != null && base > single;
  const overAggregate = aggregate != null && ytd + base > aggregate;
  if ((single != null || aggregate != null) && !overSingle && !overAggregate) {
    warn('tds_below_threshold', `Below the ${rule.rule_key} thresholds (${single != null ? `${inr(single)} a bill` : ''}${single != null && aggregate != null ? '; ' : ''}${aggregate != null ? `${inr(aggregate)} in the year, ${inr(ytd)} so far` : ''}): TDS may not be due. Confirm before deducting.`);
  }
  // A lower-deduction certificate in force.
  const parts = [];
  let rest = base;
  if (t.use_certificate) {
    const cert = (ctx.certificates ?? []).find(c => c.ledger_id === party?.id && c.rule_key === rule.rule_key && c.active
      && c.valid_from <= date && c.valid_to >= date && c.amount_limit_paise - c.consumed_paise > 0);
    if (cert) {
      const covered = Math.min(rest, cert.amount_limit_paise - cert.consumed_paise);
      parts.push({ base_paise: covered, rate_e4: cert.rate_e4, amount_paise: gaTaxOn(covered, gaRateText(cert.rate_e4)), certificate: cert });
      rest -= covered;
      warn('tds_certificate', `Lower-deduction certificate ${cert.certificate_no}: ${inr(covered)} at ${pct(cert.rate_e4)}${rest > 0 ? `; the remaining ${inr(rest)} at the rule's rate (the certificate's limit is used up)` : ''}.`);
    }
  }
  if (rest > 0) {
    const e4 = gaRateE4(normal.rate);
    parts.push({ base_paise: rest, rate_e4: e4, amount_paise: gaTaxOn(rest, gaRateText(e4)), certificate: null });
  }
  return { rule, pan, kind, parts, rate_key: normal.rate_key };
}

// Lines are built as { ledger_id, side: 'dr' | 'cr', paise, … }; this makes them the API's lines, dropping any of nothing.
function apiLines(built) {
  return built.filter(l => l.paise > 0).map(l => ({
    ledger_id: l.ledger_id,
    debit_paise: l.side === 'dr' ? l.paise : 0,
    credit_paise: l.side === 'cr' ? l.paise : 0,
    narration: l.narration ?? null,
    bill_ref: l.bill_ref ?? null,
    bill_date: l.bill_date ?? null,
    due_date: l.due_date ?? null,
    dims: l.dims ?? {},
    role: l.role,
    key: l.key ?? null,
  }));
}

// The form of a kind, built (see the header). `ctx` is gaArapContext's: { book, ledgers (Map), parties (Map), taxLedgers, roundOffLedgerId,
// rules: { gst, tds, tcs }, certificates, party (the chosen party's position: balance, open bills, money on account, TDS so far,
// vendor bill refs), against (the entry a note is against, or null) }.
export function gaArapBuild(kind, f, ctx) {
  const meta = gaArapKindOf(kind);
  const problems = [];
  const warnings = [];
  const need = (ok, field, message) => { if (!ok) problems.push({ field, message }); return ok; };
  const warn = (k, message, extra = {}) => warnings.push({ kind: k, message, ...extra });
  const party = f.party_ledger_id == null ? null : ctx.ledgers.get(f.party_ledger_id) ?? null;
  const who = meta.side === 'receivable' ? 'customer' : 'vendor';
  if (need(f.party_ledger_id != null, 'party_ledger_id', `Choose the ${who}.`)) {
    if (!party) need(false, 'party_ledger_id', "That party isn't one of this book's ledgers.");
    else if (!party.side) need(false, 'party_ledger_id', `${party.name} isn't a party's ledger: choose the ${who}'s ledger.`);
    else if (party.side !== meta.side) {
      need(false, 'party_ledger_id', `${party.name} is a ${party.side === 'receivable' ? "customer's" : "vendor's"} ledger; a ${meta.label.toLowerCase()} is for a ${who}.`);
    } else if (!party.active) need(false, 'party_ledger_id', `${party.name} is switched off and takes no new entries.`);
  }
  need(f.date != null, 'date', 'Give the date.');
  const date = f.date;
  // A purchase bill's reference is the vendor's bill number: the GST returns read the supplier's invoice number from the reference
  // first, so it never says anything else.
  const billNo = kind === 'purchase_bill' ? f.bill_ref : null;
  if (billNo && f.reference && f.reference !== billNo && !ctx.asInTally) {
    warn('reference_is_bill_no', `A purchase bill's reference is the vendor's bill number, ${billNo}: "${f.reference}" is not kept. Put it in the narration if it matters.`);
  }
  const out = {
    kind, voucher_type: meta.type, voucher_date: date, narration: f.narration, reference: billNo ?? f.reference, party_ledger_id: f.party_ledger_id,
    allocation_plan: null, settlement: meta.raises ? 'new_ref' : 'none', against_voucher_id: f.against_voucher_id ?? null, certificate: null,
    lines: [], taxes: [], items: [], totals: {}, warnings, problems,
    // what an entry made as in Tally says of itself (R10, R11): empty for a person's form
    notes: [],
  };
  if (problems.length && (!party || !date)) return out;
  if (ITEM_KINDS.includes(kind)) gaArapBuildItems(kind, meta, f, ctx, party, out, need, warn);
  else gaArapBuildMoney(kind, meta, f, ctx, party, out, need, warn);
  return out;
}

// What an entry made as in Tally adds once its lines are worked (R10, R11; design 2026-11-27 §8.8): the notes it says of itself — the
// rates are Tally's, the quantity × rate that differs from Tally's amount, another customer's products — and Tally's GST, head by head.
// A difference from the GST worked out per line of at most tolerance_paise (₹1) in all goes on each head's tax row of the line with the
// largest taxable value (ties: the lowest line number), and is noted; more is the problem tax_differs (field 'taxes'): the form can't say
// what Tally says, so the entry comes in as a voucher.
function gaArapAsInTally(asIn, { read, taxRows, items, sums, rc, problems, note, otherCustomer, qtyRateOff }) {
  const listed = ns => (ns.length === 1 ? `line ${ns[0]}` : `lines ${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]}`);
  if (read.some(r => r.rate?.tally)) note('rates_from_tally', "The GST rates are Tally's, taken as they were charged.");
  if (qtyRateOff.length) note('qty_rate_differs', `On ${listed(qtyRateOff)}, quantity × rate isn't Tally's amount: Tally's amount is the value, and the quantity and rate are kept as Tally had them.`);
  if (otherCustomer.length) note('items_of_another_customer', `${otherCustomer.length} ${otherCustomer.length === 1 ? 'line names' : 'lines name'} another customer's product (${listed(otherCustomer)}), as Tally's entry did.`);
  const heads = ['cgst', 'sgst', 'igst'];
  const want = Object.fromEntries(heads.map(h => [h, asIn.taxes?.[`${h}_paise`] ?? 0]));
  const diff = Object.fromEntries(heads.map(h => [h, want[h] - sums[h]]));
  const total = heads.reduce((s, h) => s + Math.abs(diff[h]), 0);
  if (!total) return;
  const tolerance = asIn.tolerance_paise ?? 100;
  let at = -1;
  items.forEach((it, i) => { if (it.tax_type === 'taxable' && (at < 0 || it.taxable_paise > items[at].taxable_paise)) at = i; });
  const fits = at >= 0 && heads.every(h => taxRows[at][`${h}_paise`] + diff[h] >= 0);
  if (total > tolerance || !fits) {
    problems.push({ field: 'taxes', kind: 'tax_differs', message: `Tally's GST (${heads.map(h => `${h.toUpperCase()} ${inr(want[h])}`).join(', ')}) is `
      + `${inr(total)} from what the lines work out to, more than ${inr(tolerance)}: the form can't say what Tally says.` });
    return;
  }
  const said = [];
  for (const h of heads) {
    if (!diff[h]) continue;
    taxRows[at][`${h}_paise`] += diff[h];
    items[at][`${h}_paise`] += diff[h];
    sums[h] += diff[h];
    if (!rc) { sums.charged += diff[h]; items[at].total_paise += diff[h]; }
    said.push(`${Math.abs(diff[h])} ${Math.abs(diff[h]) === 1 ? 'paisa' : 'paise'} ${diff[h] > 0 ? 'more' : 'less'} ${h.toUpperCase()}`);
  }
  note('tax_from_tally', `The GST is Tally's: ${said.join(', ')} than worked out, on line ${at + 1}'s tax.`);
}

// A sales invoice, a credit or debit note, a purchase bill or a debit note to a vendor.
function gaArapBuildItems(kind, meta, f, ctx, party, out, need, warn) {
  const date = f.date;
  const sales = meta.side === 'receivable';
  // Which way the party goes: debited for an invoice, a customer's debit note and a debit note to a vendor; credited otherwise.
  const partyDr = kind === 'sales_invoice' || kind === 'debit_note' || kind === 'vendor_debit_note';
  const itemSide = partyDr ? 'cr' : 'dr';
  const partySide = partyDr ? 'dr' : 'cr';
  const bookState = ctx.book.state_code;
  need(Boolean(bookState), 'place_of_supply', "This book's state isn't known: set it in Compliance › Tax profile, or on its billing entity.");
  const partyState = party.state_code || gaStateOfGstin(party.gstin);

  // The entry a note is against.
  const against = ctx.against;
  if (kind === 'credit_note' || kind === 'vendor_debit_note') {
    need(f.against_voucher_id != null, 'against_voucher_id', `Choose the ${sales ? 'invoice' : 'bill'} this note is against.`);
  }
  if (f.against_voucher_id != null) {
    const wanted = sales ? 'sales' : 'purchase';
    if (!against) need(false, 'against_voucher_id', "That entry isn't one of this book's.");
    else if (against.status !== 'posted' || against.reversed) need(false, 'against_voucher_id', `${against.number ?? 'That entry'} isn't a posted ${sales ? 'invoice' : 'bill'} in the books.`);
    else if (against.voucher_type !== wanted) need(false, 'against_voucher_id', `${against.number} isn't a ${sales ? 'sales invoice' : 'purchase bill'}.`);
    else if (against.party_ledger_id !== party.id) need(false, 'against_voucher_id', `${against.number} is another party's.`);
  }

  // Before General Accounting took over the book's invoicing from Tally (design 2026-11-21 own invoicing §8.11): that month's documents were
  // issued from Tally. A warning, never a refusal.
  const asIn = ctx.asInTally ?? null;
  const note = (k, message) => out.notes.push({ kind: k, message });
  if (!asIn && ctx.switchFrom && date && date < ctx.switchFrom && SWITCH_KINDS.includes(kind)) {
    warn('before_switch', `This is dated ${date}, before General Accounting took over invoicing on ${ctx.switchFrom}. This month's documents were issued from Tally, and its GSTR-1 may already be filed.`);
  }

  // Where the supply is, and what kind. The party's tax identity on this document is its bill-to's (a sale) or its supplier address's (a
  // purchase) when that carries a GSTIN, else its ledger's (design 2026-11-21 own invoicing §8.5, §8.10).
  const validGstin = g => (typeof g === 'string' && gaIsGstin(gaTaxId(g)) ? gaTaxId(g) : null);
  const docAddress = sales ? f.bill_to : f.supplier_address;
  let docGstin = validGstin(docAddress?.gstin) ?? validGstin(party.gstin);
  const docState = docAddress ? (docAddress.state_code || gaStateOfGstin(docAddress.gstin) || null) : null;
  // A note follows the invoice or bill it is against (final review C1): the invoice's place of supply (a sale), the bill's supplier state (a
  // purchase) and the GSTIN its tax rows carried are the note's, whatever the note's own address says — a note to another registration
  // would be reported in GSTR-1 against a GSTIN that never had the invoice. An address that says otherwise is warned, never refused.
  const followed = NOTE_KINDS.includes(kind) && against && against.status === 'posted' && !against.reversed && against.party_ledger_id === party.id
    ? against : null;
  if (followed) {
    const was = validGstin(followed.party_gstin);
    const typedState = sales ? (f.place_of_supply || docState) : (f.supplier_state || docState);
    const itsState = sales ? followed.place_of_supply : followed.supplier_state;
    if ((was && validGstin(docAddress?.gstin) && validGstin(docAddress.gstin) !== was) || (typedState && itsState && typedState !== itsState)) {
      warn('note_follows_invoice', `This note follows ${followed.number ?? (sales ? 'its invoice' : 'its bill')}: ${sales ? 'the place of supply' : "the supplier's state"} ${gaInStateName(itsState) ?? itsState ?? '—'}${was ? ` and GSTIN ${was}` : ''}, as ${sales ? 'invoiced' : 'billed'}, not the ${sales ? 'bill-to' : 'supplier address'} on this note.`);
    }
    if (was) docGstin = was;
  }
  let supplierState;
  let placeOfSupply;
  if (sales) {
    supplierState = bookState;
    placeOfSupply = followed?.place_of_supply || f.place_of_supply || docState || against?.place_of_supply || partyState || null;
    if (!placeOfSupply && bookState) {
      placeOfSupply = bookState;
      warn('place_of_supply_assumed', `No state is recorded for ${party.name}: the place of supply is taken as ${gaInStateName(bookState) ?? bookState}, this book's state. Check where the goods go.`);
    }
  } else {
    supplierState = followed?.supplier_state || f.supplier_state || docState || partyState || null;
    placeOfSupply = f.place_of_supply || bookState;
    if (!supplierState && bookState) {
      supplierState = bookState;
      warn('supplier_state_assumed', `No state is recorded for ${party.name}: it is taken as ${gaInStateName(bookState) ?? bookState}, so the tax is CGST and SGST. An unregistered vendor charges no GST: mark the lines non-GST, or reverse charge.`);
    }
  }
  const supply = sales ? (f.supply_type || (docGstin ? 'b2b' : 'b2c')) : (docGstin ? 'b2b' : 'b2c');
  if (sales && supply === 'b2b' && !docGstin) warn('no_gstin', `${party.name} has no GSTIN on its ledger: a B2B invoice needs the buyer's GSTIN.`);
  const zeroRated = sales && (supply === 'export' || supply === 'sez');
  if (zeroRated && !f.export_with_tax) warn('zero_rated', `${supply === 'export' ? 'An export' : 'A supply to an SEZ'} without tax (under LUT): no IGST is charged. Confirm the LUT is in force.`);
  if (zeroRated) placeOfSupply = supply === 'export' ? '96' : (placeOfSupply ?? bookState);
  const rc = f.reverse_charge;
  if (rc && sales) warn('reverse_charge_sale', 'Reverse charge: the buyer pays this GST to the government. The invoice shows it; no output tax is booked.');
  if (rc && !sales) warn('reverse_charge_purchase', 'Reverse charge: the business pays this GST itself (GST payable on reverse charge), and takes the credit where it is eligible.');

  // The items, their GST (design 2026-11-21 own invoicing §8.2–§8.4). Each line is read first — its ERP item, its ledger (an item line naming
  // none takes the item posting rule's, once its rate is known), its value, its rate — and a charge whose ledger's GST follows the goods takes
  // the goods' rate once every other line's is known. Then each line's tax is worked, and its voucher line, tax row and item are made, in the
  // form's order.
  const lines = [];
  if (!f.lines.length) need(false, 'lines', 'Add at least one line.');
  const roles = { cgst: sales ? 'output_cgst' : 'input_cgst', sgst: sales ? 'output_sgst' : 'input_sgst', igst: sales ? 'output_igst' : 'input_igst' };
  const sums = { taxable: 0, cgst: 0, sgst: 0, igst: 0, charged: 0, rcm: 0, blocked: 0 };
  const taxRows = [];
  const intraSupply = Boolean(supplierState && placeOfSupply && supplierState === placeOfSupply);
  const purpose = gaPurposeOfKind(kind);
  const partyCustomer = party.party_type === 'customer' ? party.party_id ?? null : null;
  const facts = ctx.trade ?? {};
  // A sales invoice's line that bills an order line (§8.6): refused only when the record would point at another party's order, a cancelled
  // order or nothing; billing over what is pending, another rate, unit or item, a closed line, no quantity and other drafts each warn. Lines
  // of one invoice billing the same order line are summed.
  const orderUse = new Map();
  const qtyText = e3 => String(e3 / 1000);
  // A note's line against a line of its invoice or bill (§8.9): refused only when that line isn't the entry's. A note that takes away (a
  // credit note, a debit note to a vendor) warns when it takes back more than is left after earlier notes: by quantity, or, for a line with
  // no quantity (a rate difference), by value. Lines of one note against the same line are summed.
  const reducing = kind === 'credit_note' || kind === 'vendor_debit_note';
  const noteUse = new Map();
  const checkAgainstLine = (line, i, where, at, amount) => {
    const al = ctx.againstLines?.get(line.against_line_id) ?? null;
    if (!need(al != null, `${at}.against_line_id`, `${where}: that isn't a line of ${against?.number ?? 'the entry this note is against'}.`)) return;
    if (!reducing) return;
    const extra = { line: i + 1, against_line_id: al.id };
    const qty = line.qty == null ? null : gaArapQtyE3(line.qty);
    const used = noteUse.get(al.id) ?? { qty: 0, value: 0 };
    used.qty += qty ?? 0;
    used.value += amount;
    noteUse.set(al.id, used);
    if (qty != null && al.qty_e3 != null) {
      const left = al.qty_e3 - al.noted_e3;
      if (used.qty > left && used.qty - qty <= left) {
        warn('note_over_qty', `${where}: this takes back ${qtyText(used.qty)} of line ${al.line_no}, which has ${qtyText(Math.max(0, left))} left after earlier notes.`, extra);
      }
    } else if (qty == null) {
      const left = al.taxable_paise - al.noted_paise;
      if (used.value > left && used.value - amount <= left) {
        warn('note_over_value', `${where}: this takes back ${inr(used.value)} of line ${al.line_no}, worth ${inr(Math.max(0, left))} after earlier notes.`, extra);
      }
    }
  };
  const checkOrderLine = (line, i, where, at) => {
    const ol = ctx.orderLines?.get(line.order_line_id) ?? null;
    if (!need(ol != null, `${at}.order_line_id`, `${where}: that isn't a line of this book's sales orders.`)) return;
    if (!need(ol.party_ledger_id === party.id, `${at}.order_line_id`, `${where}: order ${ol.order_no} is another party's.`)) return;
    if (!need(ol.order_status !== 'cancelled', `${at}.order_line_id`, `${where}: order ${ol.order_no} is cancelled.`)) return;
    const extra = { line: i + 1, order_line_id: ol.id };
    const of = `order ${ol.order_no} line ${ol.line_no}`;
    if (ol.order_status === 'closed' || ol.closed_e3 > 0) warn('order_closed', `${where}: ${of} is closed short.`, extra);
    if (!line.item || line.item.source !== ol.item_source || line.item.id !== ol.item_id) warn('order_item', `${where}: ${of} is for ${ol.item_name}.`, extra);
    const qty = line.qty == null ? null : gaArapQtyE3(line.qty);
    if (qty == null) warn('order_no_qty', `${where}: no quantity, so nothing is billed against ${of}.`, extra);
    else {
      const used = (orderUse.get(ol.id) ?? 0) + qty;
      orderUse.set(ol.id, used);
      if (used > ol.pending_e3 && used - qty <= ol.pending_e3) {
        warn('order_over', `${where}: this bills ${qtyText(used - ol.pending_e3)} over the ${qtyText(ol.pending_e3)} pending on ${of}.`, extra);
      }
    }
    if (line.rate != null && ol.rate != null && gaArapUnitRateE4(line.rate) !== gaArapUnitRateE4(String(ol.rate))) {
      warn('order_rate', `${where}: the rate ${line.rate} is not the ${ol.rate} of ${of}.`, extra);
    }
    if (line.unit && ol.unit && line.unit.toLowerCase() !== String(ol.unit).toLowerCase()) warn('order_unit', `${where}: the unit ${line.unit} is not the ${ol.unit} of ${of}.`, extra);
    if (ol.drafts_e3 > 0) warn('order_on_drafts', `${where}: invoices not yet posted bill ${qtyText(ol.drafts_e3)} of ${of} too.`, extra);
  };
  // As in Tally (R11): a line's value is Tally's amount, its quantity and rate kept as Tally had them; where they differ, one note says so.
  const otherCustomer = [];
  const qtyRateOff = [];
  const read = f.lines.map((line, i) => {
    const where = `Line ${i + 1}`;
    const at = `lines[${i}]`;
    // The ERP item, as the ERP holds it now: warned of, never refused — unless the ERP doesn't hold it at all.
    if (line.item) {
      const key = gaItemKey(line.item.source, line.item.id);
      const erp = ctx.items?.get(key) ?? null;
      if (need(erp != null, `${at}.item`, `${where}: that item isn't one of the ERP's.`)) {
        if (erp.active === false) warn('item_inactive', `${where}: ${erp.name} is switched off in the ERP.`, { line: i + 1 });
        if (sales && erp.source === 'product' && erp.customer_id !== partyCustomer) {
          if (asIn) otherCustomer.push(i + 1);
          else warn('item_other_customer', `${where}: ${erp.name} is another customer's product.`, { line: i + 1 });
        }
        const fill = gaItemTaxFill({ item: erp, override: facts.overrides?.get(key) ?? null, defaults: facts.defaults ?? [], hsnUqc: facts.hsnUqc });
        const changed = FILL_FIELDS.filter(k => fill[k] != null && line[k] != null && String(line[k]).toUpperCase() !== String(fill[k]).toUpperCase());
        if (changed.length) {
          warn('item_default_changed', `${where}: ${changed.map(k => `the ${FILL_LABELS[k]} ${line[k]} is not ${erp.name}'s ${fill[k]}`).join('; ')}. Check it is right.`,
            { line: i + 1, fields: changed });
        }
        if (!line.uqc && !(line.hsn_sac ?? '').startsWith('99')) warn('no_uqc', `${where} has no UQC: an e-invoice needs a UQC.`, { line: i + 1 });
      }
    }
    if (line.order_line_id != null) checkOrderLine(line, i, where, at);
    let ledgerId = line.ledger_id;
    const byRule = line.item != null && ledgerId == null;
    const checkLedger = () => {
      const ledger = ledgerId == null ? null : ctx.ledgers.get(ledgerId) ?? null;
      if (need(ledgerId != null, `${at}.ledger_id`, `${where}: choose the ${sales ? 'sales' : 'purchase or expense'} ledger.`)) {
        const why = itemLedgerProblem(ledger, where);
        need(!why, `${at}.ledger_id`, why);
      }
    };
    if (!byRule) checkLedger();
    const worked = line.qty != null && line.rate != null ? gaArapLineValue(line.qty, line.rate) : null;
    const value = asIn && line.amount_paise != null ? line.amount_paise : (line.qty != null && line.rate != null ? worked : line.amount_paise);
    if (asIn && line.amount_paise != null && worked != null && worked !== line.amount_paise) qtyRateOff.push(i + 1);
    if (line.qty != null && line.rate != null && value == null) need(false, `${at}.amount_paise`, `${where}: quantity × rate is past what a voucher holds.`);
    // a zero-value line is Tally's to have (R11); a person's form gives every line a value
    need(value != null && (asIn ? value >= 0 : value > 0), `${at}.amount_paise`, `${where}: give the amount, or the quantity and the rate.`);
    const amount = value ?? 0;
    if (line.against_line_id != null) checkAgainstLine(line, i, where, at, amount);
    if (NOTE_KINDS.includes(kind) && against && ctx.againstHasRows === false && line.qty != null) {
      warn('note_qty_no_line', `${where}: ${against.number ?? 'that entry'} has no item lines in General Accounting (it was entered before them, or imported), so this quantity is against no line of it. Check it.`, { line: i + 1 });
    }
    // as in Tally, a charge's own rate is Tally's and wins over the goods'
    const follows = line.item == null && line.tax_type === 'taxable' && ledgerId != null && ctx.ledgers.get(ledgerId)?.gst_follows_goods === true
      && !(asIn && line.gst_rate_e4 != null);
    let rate = null;
    if (line.tax_type === 'taxable' && !follows) {
      rate = itemRate(line, i, ctx, date, need, warn);
      if (!line.hsn_sac) warn('no_hsn', `${where} has no HSN/SAC code: a tax invoice carries one.`, { line: i + 1 });
    }
    if (byRule) {
      const rule = gaLedgerRuleFor(facts.rules ?? [], { purpose, supply: intraSupply ? 'intra' : 'inter', rate_e4: line.tax_type === 'taxable' ? (rate?.e4 ?? null) : 0 });
      ledgerId = rule?.ledger_id ?? null;
      checkLedger();
    }
    return { line, i, where, ledgerId, amount, rate, follows };
  });
  // A charge whose GST follows the goods (§8.4): the goods' one rate; with goods at several rates, the largest goods line's, with a warning;
  // with no goods, its own rule's, as any ledger line. Goods are the other taxable lines that are items, or that carry an HSN (not a SAC).
  const goods = read.filter(r => r.line.tax_type === 'taxable' && !r.follows && r.rate && (r.line.item != null || !(r.line.hsn_sac ?? '').startsWith('99')));
  const goodsRate = gaGoodsRate(goods.map(r => ({ kind: 'item', tax_type: 'taxable', taxable_paise: r.amount, gst_rate_e4: r.rate.e4 })));
  for (const r of read) {
    if (!r.follows) continue;
    const name = ctx.ledgers.get(r.ledgerId)?.name ?? 'This charge';
    if (goodsRate) {
      r.rate = { e4: goodsRate.rate_e4, rule: null };
      if (goodsRate.mixed) {
        warn('charge_mixed_rates', `${r.where}: the goods on this invoice carry different rates, so ${name} takes ${pct(goodsRate.rate_e4)}, the rate of its largest goods line. The CA should confirm the rate for an invoice of mixed rates.`, { line: r.i + 1 });
      }
      if (r.line.gst_rate_e4 != null && r.line.gst_rate_e4 !== goodsRate.rate_e4) {
        warn('charge_rate_follows_goods', `${r.where}: the GST on ${name} follows the goods, so it takes ${pct(goodsRate.rate_e4)}, not the ${pct(r.line.gst_rate_e4)} typed.`, { line: r.i + 1 });
      }
    } else {
      r.rate = itemRate(r.line, r.i, ctx, date, need, warn);
      if (!r.line.hsn_sac) warn('no_hsn', `${r.where} has no HSN/SAC code: a tax invoice carries one.`, { line: r.i + 1 });
    }
  }
  read.forEach(({ line, i, ledgerId, amount, rate }) => {
    const ledger = ledgerId == null ? null : ctx.ledgers.get(ledgerId) ?? null;
    const e4 = line.tax_type === 'taxable' ? (rate?.e4 ?? 0) : 0;
    const rule = line.tax_type === 'taxable' ? (rate?.rule ?? null) : null;
    let supplyType = line.tax_type === 'taxable' ? supply : line.tax_type;
    let tax = { cgst_paise: 0, sgst_paise: 0, igst_paise: 0, tax_paise: 0, supply: 'intra' };
    if (line.tax_type === 'taxable' && amount > 0 && e4 > 0 && supplierState && placeOfSupply) {
      if (zeroRated) {
        const t = f.export_with_tax ? gaTaxOn(amount, gaRateText(e4)) : 0;
        tax = { cgst_paise: 0, sgst_paise: 0, igst_paise: t, tax_paise: t, supply: 'inter' };
      } else {
        tax = gaGstSplit({ taxable_paise: amount, rate: gaRateText(e4), supplier_state: supplierState, place_of_supply: placeOfSupply });
      }
    }
    if (rc && !sales) supplyType = 'rcm';
    const itc = sales ? 'not_applicable' : (line.tax_type === 'taxable' ? line.itc : 'not_applicable');
    const dims = Object.keys(line.dims ?? {}).length ? line.dims : (ledger?.default_dims ?? {});
    // What the line says on the voucher and the tax row: an item's name, with its line text; a ledger line's own text.
    const text = line.item ? ([line.item.name, line.description].filter(Boolean).join(' — ').slice(0, 500) || null) : line.description;
    // The item's own line: its value, and, for a purchase whose credit is lost, the tax as part of its cost.
    const costTax = !sales && line.tax_type === 'taxable' && itc !== 'eligible' ? tax.tax_paise : 0;
    lines.push({ ledger_id: ledgerId, side: itemSide, paise: amount + costTax, narration: text, dims, role: 'item', key: `item:${i}` });
    sums.taxable += amount;
    const charged = !rc;                          // the supplier charges the GST on the invoice
    if (line.tax_type === 'taxable') {
      if (sales) {
        if (charged) { sums.cgst += tax.cgst_paise; sums.sgst += tax.sgst_paise; sums.igst += tax.igst_paise; sums.charged += tax.tax_paise; }
      } else {
        if (charged) sums.charged += tax.tax_paise;
        else sums.rcm += tax.tax_paise;
        if (itc === 'eligible') { sums.cgst += tax.cgst_paise; sums.sgst += tax.sgst_paise; sums.igst += tax.igst_paise; }
        else sums.blocked += tax.tax_paise;
      }
    }
    taxRows.push({
      key: `item:${i}`, tax_kind: 'gst', direction: sales ? 'outward' : 'inward', rule_id: rule?.id ?? null, rule_key: rule?.rule_key ?? null,
      hsn_sac: line.hsn_sac, description: text, taxable_value_paise: amount, rate: gaRateText(e4),
      cgst_paise: tax.cgst_paise, sgst_paise: tax.sgst_paise, igst_paise: tax.igst_paise,
      place_of_supply: placeOfSupply, supply_type: supplyType, party_gstin: docGstin, reverse_charge: rc, itc_eligibility: itc,
    });
    out.items.push({
      line: i + 1, ledger_id: ledgerId, description: line.description, hsn_sac: line.hsn_sac, qty: line.qty, unit: line.unit, rate: line.rate,
      taxable_paise: amount, gst_rate: e4 ? Number(gaRateText(e4)) : 0, rule_key: rule?.rule_key ?? null, rule_version: rule?.version ?? null,
      tax_type: line.tax_type, itc, cgst_paise: tax.cgst_paise, sgst_paise: tax.sgst_paise, igst_paise: tax.igst_paise,
      total_paise: amount + (charged ? tax.tax_paise : 0),
      kind: line.item ? 'item' : 'ledger', item: line.item ?? null, uqc: line.uqc ?? null, packages: line.packages ?? null,
      erp_missing: line.erp_missing === true, order_line_id: line.order_line_id ?? null, against_line_id: line.against_line_id ?? null,
      gst_rate_e4: e4, voucher_line_no: null,
    });
  });
  if (asIn) gaArapAsInTally(asIn, { read, taxRows, items: out.items, sums, rc, problems: out.problems, note, otherCustomer, qtyRateOff });
  if (!sales && sums.blocked > 0) warn('itc_lost', `${inr(sums.blocked)} of GST is ineligible or blocked as input tax credit, so it is booked as part of the cost.`);

  // The tax ledgers each line of tax goes to.
  const taxLedger = role => {
    const id = ctx.taxLedgers[role] ?? null;
    need(id != null, 'tax_ledgers', `No ledger has the tax role ${ROLE_NAMES[role]}: give one that role in Setup › Chart of accounts.`);
    return id;
  };
  const taxSide = itemSide;                                   // input or output tax goes with the items
  if (sums.cgst) lines.push({ ledger_id: taxLedger(roles.cgst), side: taxSide, paise: sums.cgst, narration: null, role: 'tax', key: 'cgst' });
  if (sums.sgst) lines.push({ ledger_id: taxLedger(roles.sgst), side: taxSide, paise: sums.sgst, narration: null, role: 'tax', key: 'sgst' });
  if (sums.igst) lines.push({ ledger_id: taxLedger(roles.igst), side: taxSide, paise: sums.igst, narration: null, role: 'tax', key: 'igst' });
  if (!sales && sums.rcm) lines.push({ ledger_id: taxLedger('rcm_payable'), side: partySide, paise: sums.rcm, narration: 'GST payable on reverse charge', role: 'tax', key: 'rcm' });

  // TCS on a sales invoice, when a rule is applied.
  let tcs = 0;
  if (kind === 'sales_invoice') {
    const applied = f.tcs?.apply;
    const suggested = (ctx.rules.tcs ?? []).filter(r => prefixesOf(r).length && f.lines.some(l => l.hsn_sac && prefixesOf(r).some(p => l.hsn_sac.startsWith(p))));
    if (!applied && suggested.length) warn('tcs_suggested', `TCS rule ${suggested[0].rule_key} names goods on this invoice (${suggested[0].title}). Apply it if TCS is due — confirm with your CA.`);
    if (applied) {
      const rule = ruleById(ctx.rules.tcs, 'tcs_rate', f.tcs.rule_id, date);
      if (need(rule != null, 'tcs.rule_id', 'Pick the TCS rule in force (an active rule), or leave TCS off.')) {
        const pan = gaIsPan(party.pan) ? gaTaxId(party.pan) : gaPanFromGstin(party.gstin);
        const kindOf = pan ? gaDeducteeKind(pan) : 'other';
        const e4 = tcsRateE4(rule, kindOf, Boolean(pan));
        if (need(e4 != null, 'tcs.rule_id', `The TCS rule ${rule.rule_key} names no rate.`)) {
          const base = f.tcs.base === 'taxable' || rule.params?.base === 'taxable' ? sums.taxable : sums.taxable + sums.charged;
          tcs = gaTaxOn(base, gaRateText(e4));
          lines.push({ ledger_id: taxLedger('tcs_payable'), side: itemSide, paise: tcs, narration: `TCS ${rule.rule_key}`, role: 'tcs', key: 'tcs' });
          taxRows.push({
            key: 'tcs', tax_kind: 'tcs', direction: 'payable', rule_id: rule.id, rule_key: rule.rule_key, section_code: sectionOf(rule),
            description: rule.title ?? null, taxable_value_paise: base, rate: gaRateText(e4), withheld_paise: tcs,
            party_pan: pan, deductee_kind: kindOf,
          });
          warn('tcs_confirm', `TCS of ${inr(tcs)} at ${pct(e4)} on ${inr(base)} under ${rule.rule_key}. Confirm with your CA that TCS is due on this sale.`);
        }
      }
    }
  }

  // The party's amount, rounded to the rupee.
  const gross = sums.taxable + sums.charged + tcs;
  let partyAmount = gross;
  if (asIn) {
    // Tally's round-off, on the form's round-off ledger, never worked out (R11)
    const diff = asIn.round_off_paise ?? 0;
    const ledgerId = f.round_off_ledger_id ?? ctx.roundOffLedgerId;
    if (diff !== 0 && need(ledgerId != null, 'round_off_ledger_id', "Tally's entry has a round-off, and no round-off ledger is known.")) {
      partyAmount = gross + diff;
      lines.push({ ledger_id: ledgerId, side: diff > 0 ? itemSide : partySide, paise: Math.abs(diff), narration: 'Round off', role: 'round_off', key: 'round' });
    }
  } else if (f.round_off && gross % 100 !== 0) {
    const ledgerId = f.round_off_ledger_id ?? ctx.roundOffLedgerId;
    if (ledgerId == null) warn('round_off_skipped', 'No round-off ledger (one named like "Round Off"): the amount is not rounded to the rupee.');
    else {
      partyAmount = roundRupee(gross);
      const diff = partyAmount - gross;
      // Rounded up: the extra is on the items' side; rounded down: the shortfall is on the party's.
      lines.push({ ledger_id: ledgerId, side: diff > 0 ? itemSide : partySide, paise: Math.abs(diff), narration: 'Round off', role: 'round_off', key: 'round' });
    }
  }

  // TDS on a purchase bill.
  let tdsTotal = 0;
  if (kind === 'purchase_bill' && f.tds?.apply) {
    const base = f.tds.base_paise ?? sums.taxable;
    if (need(base > 0, 'tds.base_paise', 'TDS needs a base above nothing.')) {
      const tds = tdsParts({ f, ctx, party, date, base, need, warn });
      if (tds) {
        const ledgerId = taxLedger('tds_payable');
        tds.parts.forEach((part, n) => {
          tdsTotal += part.amount_paise;
          lines.push({ ledger_id: ledgerId, side: 'cr', paise: part.amount_paise, narration: `TDS ${tds.rule?.rule_key ?? ''}${part.certificate ? ` (certificate ${part.certificate.certificate_no})` : ''}`.trim(), role: 'tds', key: `tds:${n}` });
          taxRows.push({
            key: `tds:${n}`, tax_kind: 'tds', direction: 'payable', rule_id: tds.rule?.id ?? null, rule_key: tds.rule?.rule_key ?? tds.rule_key ?? null,
            section_code: sectionOf(tds.rule),
            description: part.certificate ? `Lower deduction certificate ${part.certificate.certificate_no}` : (tds.rule?.title ?? 'TDS'),
            taxable_value_paise: part.base_paise, rate: gaRateText(part.rate_e4), withheld_paise: part.amount_paise,
            party_pan: tds.pan, deductee_kind: tds.kind,
          });
          if (part.certificate) out.certificate = { id: part.certificate.id, base_paise: part.base_paise };
        });
      }
    }
  } else if (kind === 'purchase_bill' && party.tds_rule_key) {
    warn('tds_not_applied', `${party.name}'s ledger names TDS rule ${party.tds_rule_key}: tick Deduct TDS if it is due on this bill.`);
  }
  need(partyAmount - tdsTotal > 0, 'lines', 'The amount for the party comes to nothing.');

  // GST on the advances this invoice takes (master design row B30, "Confirm"). An advance for services carried its GST when it was
  // received: the receipt debited the GST-on-advances ledger and credited output tax (GSTR-1 Table 11A). An invoice set against it
  // (Adjust money on account: the posting takes the party's money on account, the oldest entry first, ctx.party.credits in the very
  // order gaArapCreditsOf reads them) charges its own GST in full, so the advance's GST on the money it takes comes back: Dr output
  // tax, Cr the GST-on-advances ledger, and a tax row that says so for Table 11B (section_code 'advance_adjustment', its figures
  // positive like every tax row's: the Compliance slice's convention). The share of an advance's GST is worked on the advance's running
  // total (gaArapAdvanceShare), so the shares of every invoice that takes from it add up to its GST exactly.
  if (kind === 'sales_invoice' && f.adjust_on_account) {
    let left = partyAmount - tdsTotal;
    (ctx.party?.credits ?? []).forEach((credit, n) => {
      const take = Math.min(left, credit.left_paise);
      if (take <= 0) return;
      left -= take;
      const g = credit.gst;
      if (!g) return;
      const before = g.advance_paise - credit.left_paise;
      const tax = gaArapAdvanceShare(g.tax_paise, before + take, g.advance_paise) - gaArapAdvanceShare(g.tax_paise, before, g.advance_paise);
      if (tax <= 0) return;
      const adjust = g.adjust_ledger_id == null ? null : ctx.ledgers.get(g.adjust_ledger_id) ?? null;
      if (!adjust) {
        warn('advance_gst_unknown', `Advance ${credit.number || `#${credit.voucher_id}`} carried GST, but its GST-on-advances ledger is not known: move its ${inr(tax)} back by a journal (confirm with your CA).`);
        return;
      }
      const intra = g.igst_paise === 0 && g.cgst_paise + g.sgst_paise > 0;
      const halves = intra ? gaHalves(tax) : { cgst_paise: 0, sgst_paise: 0 };
      const key = `advadj:${n}`;
      if (intra) {
        lines.push({ ledger_id: taxLedger('output_cgst'), side: 'dr', paise: halves.cgst_paise, narration: null, role: 'tax', key: `${key}:cgst` });
        lines.push({ ledger_id: taxLedger('output_sgst'), side: 'dr', paise: halves.sgst_paise, narration: null, role: 'tax', key: `${key}:sgst` });
      } else {
        lines.push({ ledger_id: taxLedger('output_igst'), side: 'dr', paise: tax, narration: null, role: 'tax', key: `${key}:igst` });
      }
      const ref = credit.number || `#${credit.voucher_id}`;
      lines.push({ ledger_id: adjust.id, side: 'cr', paise: tax, narration: `GST on advance ${ref} adjusted`, role: 'advance_gst', key });
      taxRows.push({
        key, tax_kind: 'gst', direction: 'outward', section_code: 'advance_adjustment', rule_id: g.rule_id ?? null, rule_key: g.rule_key ?? null,
        hsn_sac: g.hsn_sac ?? null, description: `GST on advance ${ref} adjusted against this invoice`, taxable_value_paise: take - tax, rate: g.rate,
        cgst_paise: halves.cgst_paise, sgst_paise: halves.sgst_paise, igst_paise: intra ? 0 : tax, place_of_supply: g.place_of_supply ?? null,
        supply_type: g.supply_type ?? null, party_gstin: g.party_gstin ?? null,
      });
      warn('advance_gst_adjusted', `${inr(tax)} of GST paid on advance ${ref} comes back from ${adjust.name} against this invoice (GSTR-1 Table 11B). Confirm the treatment with your CA.`);
    });
  }

  // The party's line, first.
  const credit = party.credit_days ?? ctx.party?.credit_days ?? null;
  const billDate = sales ? date : (f.bill_date ?? date);
  const due = f.due_date ?? (meta.raises && Number.isInteger(credit) && credit > 0 ? gaArapAddDays(billDate, credit) : (meta.raises ? billDate : null));
  if (kind === 'purchase_bill') need(Boolean(f.bill_ref), 'bill_ref', "Give the vendor's bill number.");
  if (kind === 'purchase_bill' && f.bill_ref && ctx.party?.bill_refs?.has(f.bill_ref.toLowerCase())) {
    warn('duplicate_bill', `${party.name} already has a bill ${f.bill_ref} in the books. Is this the same bill twice?`);
  }
  const partyLine = {
    ledger_id: party.id, side: partySide, paise: partyAmount - tdsTotal, role: 'party', key: 'party',
    narration: kind === 'purchase_bill' && f.bill_ref ? `Bill ${f.bill_ref}${f.bill_date ? ` of ${f.bill_date}` : ''}` : null,
    bill_ref: meta.raises ? (f.bill_ref ?? null) : (against?.bill_ref ?? null),
    bill_date: meta.raises ? billDate : null,
    due_date: meta.raises ? due : null,
  };
  const all = apiLines([partyLine, ...lines]);
  // Tax rows name the line that carries them.
  const lineOf = new Map(all.map((l, i) => [l.key, i + 1]));
  out.taxes = taxRows.map(({ key, ...row }) => ({ line_no: lineOf.get(key) ?? null, ...row }));
  for (const it of out.items) it.voucher_line_no = lineOf.get(`item:${it.line - 1}`) ?? null;
  out.lines = all;

  // The settlement: a note against a bill picks it; an invoice or a bill may take money on account.
  if (kind === 'credit_note' || kind === 'vendor_debit_note') {
    const open = (against?.bills ?? []).filter(b => b.status === 'open' && b.outstanding_paise > 0);
    if (against && !open.length) {
      warn('against_settled', `${against.number} is settled already: this note stays on account, to refund or to set against another bill.`);
      out.settlement = 'on_account';
    } else if (open.length) {
      out.allocation_plan = { mode: 'pick', bills: open.map(b => ({ bill_id: b.id, amount_paise: Math.min(b.outstanding_paise, partyAmount) })).slice(0, 1) };
      out.settlement = 'pick';
      if (open[0].outstanding_paise < partyAmount) warn('note_over_bill', `${against.number} owes ${inr(open[0].outstanding_paise)}; the rest of this note stays on account.`);
    }
    if (kind === 'vendor_debit_note' && against?.tds_paise > 0) warn('note_tds', `${against.number} had TDS deducted: a debit note does not adjust it. Adjust TDS by a journal if it is due (confirm with your CA).`);
  } else if (f.adjust_on_account) {
    out.allocation_plan = { mode: 'auto' };
    out.settlement = 'auto';
    const left = ctx.party?.on_account_paise ?? 0;
    if (left > 0) warn('on_account_used', `${party.name} has ${inr(left)} on account (advances or unallocated money): it is set against this ${meta.label.toLowerCase()} when it posts, the oldest first.`);
  } else if ((ctx.party?.on_account_paise ?? 0) > 0) {
    warn('on_account_available', `${party.name} has ${inr(ctx.party.on_account_paise)} on account. Tick "Adjust money on account" to set it against this ${meta.label.toLowerCase()}.`);
  }

  // Credit limit (warn, never block), MSME terms.
  if (kind === 'sales_invoice' || kind === 'debit_note') {
    const limit = party.credit_limit_paise;
    const now = ctx.party?.balance_paise ?? 0;
    if (limit != null && limit >= 0 && now + partyAmount > limit) {
      warn('credit_limit', `This takes ${party.name} to ${inr(now + partyAmount)}, over its credit limit of ${inr(limit)} by ${inr(now + partyAmount - limit)}.`);
    }
  }
  if (!sales && ctx.party?.msme?.is_msme && kind === 'purchase_bill') {
    const days = Number.isInteger(credit) ? Math.min(credit, 45) : 15;
    warn('msme', `${party.name} is an MSME${ctx.party.msme.category ? ` (${ctx.party.msme.category})` : ''}: pay by ${gaArapAddDays(billDate, days)} (${days} days, MSMED Act s.15) to keep the deduction under s.43B(h) — confirm with your CA.`);
  }

  out.totals = {
    taxable_paise: sums.taxable, cgst_paise: sums.cgst, sgst_paise: sums.sgst, igst_paise: sums.igst, tax_paise: sums.charged + sums.rcm,
    charged_tax_paise: sums.charged, rcm_paise: sums.rcm, itc_lost_paise: sums.blocked, tcs_paise: tcs, tds_paise: tdsTotal,
    round_off_paise: partyAmount - gross, invoice_total_paise: partyAmount, party_paise: partyAmount - tdsTotal,
    supply, place_of_supply: placeOfSupply, supplier_state: supplierState, intra: Boolean(supplierState && placeOfSupply && supplierState === placeOfSupply),
    due_date: meta.raises ? due : null,
  };
}

// A receipt or a payment.
function gaArapBuildMoney(kind, meta, f, ctx, party, out, need, warn) {
  const date = f.date;
  const receipt = kind === 'receipt';
  const bank = f.bank_ledger_id == null ? null : ctx.ledgers.get(f.bank_ledger_id) ?? null;
  if (need(f.bank_ledger_id != null, 'bank_ledger_id', `Choose the bank or cash ledger the money ${receipt ? 'came into' : 'went out of'}.`)) {
    if (!bank) need(false, 'bank_ledger_id', "That ledger isn't one of this book's.");
    else if (!bank.is_bank_cash) need(false, 'bank_ledger_id', `${bank.name} isn't a bank or cash ledger.`);
    else if (!bank.active) need(false, 'bank_ledger_id', `${bank.name} is switched off.`);
  }
  need(f.amount_paise != null && f.amount_paise > 0, 'amount_paise', 'Give the amount.');
  const amount = f.amount_paise ?? 0;
  const lines = [];
  const taxRows = [];
  let partyAmount;
  let tdsTotal = 0;
  const taxLedger = role => {
    const id = ctx.taxLedgers[role] ?? null;
    need(id != null, 'tax_ledgers', `No ledger has the tax role ${ROLE_NAMES[role]}: give one that role in Setup › Chart of accounts.`);
    return id;
  };
  const pan = gaIsPan(party.pan) ? gaTaxId(party.pan) : gaPanFromGstin(party.gstin);

  if (receipt) {
    const tds = f.tds_paise ?? 0;
    partyAmount = amount + tds;
    lines.push({ ledger_id: f.bank_ledger_id, side: 'dr', paise: amount, narration: null, role: 'bank', key: 'bank' });
    if (tds > 0) {
      lines.push({ ledger_id: taxLedger('tds_receivable'), side: 'dr', paise: tds, narration: `TDS deducted by ${party.name}`, role: 'tds', key: 'tds' });
      const base = f.tds_base_paise ?? null;
      let rate = null;
      if (base) {
        const e4 = Number((BigInt(tds) * 2000000n + BigInt(base)) / (2n * BigInt(base)));   // tds / base as a percentage, half up
        rate = e4 <= 9999999 ? gaRateText(e4) : null;
      }
      // The deductee is the business itself: its kind from its own PAN (the tax profile's, else its GSTIN's).
      const ownPan = ctx.book.pan ?? gaPanFromGstin(ctx.book.gstin) ?? null;
      taxRows.push({
        key: 'tds', tax_kind: 'tds', direction: 'receivable', rule_key: f.tds_rule_key ?? null, section_code: f.tds_section ?? null,
        description: `TDS deducted by ${party.name}`, taxable_value_paise: base ?? 0, rate, withheld_paise: tds, party_pan: pan,
        deductee_kind: ownPan ? gaDeducteeKind(ownPan) : null, party_gstin: gaIsGstin(party.gstin) ? gaTaxId(party.gstin) : null,
      });
      tdsTotal = tds;
    }
  } else {
    partyAmount = amount;
    let tds = null;
    if (f.tds?.apply) {
      const base = f.tds.base_paise ?? amount;
      if (need(base > 0, 'tds.base_paise', 'TDS needs a base above nothing.')) tds = tdsParts({ f, ctx, party, date, base, need, warn });
    }
    if (tds) {
      tds.parts.forEach((part, n) => {
        tdsTotal += part.amount_paise;
        lines.push({ ledger_id: taxLedger('tds_payable'), side: 'cr', paise: part.amount_paise, narration: `TDS ${tds.rule?.rule_key ?? ''}`.trim(), role: 'tds', key: `tds:${n}` });
        taxRows.push({
          key: `tds:${n}`, tax_kind: 'tds', direction: 'payable', rule_id: tds.rule?.id ?? null, rule_key: tds.rule?.rule_key ?? tds.rule_key ?? null,
          section_code: sectionOf(tds.rule),
          description: part.certificate ? `Lower deduction certificate ${part.certificate.certificate_no}` : (tds.rule?.title ?? 'TDS'),
          taxable_value_paise: part.base_paise, rate: gaRateText(part.rate_e4), withheld_paise: part.amount_paise, party_pan: tds.pan,
          deductee_kind: tds.kind,
        });
        if (part.certificate) out.certificate = { id: part.certificate.id, base_paise: part.base_paise };
      });
    }
    need(amount - tdsTotal > 0, 'amount_paise', 'After TDS nothing would be paid.');
    lines.unshift({ ledger_id: f.bank_ledger_id, side: 'cr', paise: amount - tdsTotal, narration: null, role: 'bank', key: 'bank' });
  }

  // The settlement (Tally's bill-wise types): Agst Ref auto or picked, Advance, On Account.
  const s = f.settlement;
  out.settlement = s.mode;
  const open = ctx.party?.open_bills ?? [];
  if (s.mode === 'auto') {
    out.allocation_plan = { mode: 'auto' };
    if (!open.length) warn('nothing_open', `${party.name} has no open bills: the money stays on account.`);
    else {
      const owed = open.reduce((sum, b) => sum + b.outstanding_paise, 0);
      if (partyAmount > owed) warn('more_than_owed', `${party.name} owes ${inr(owed)}: ${inr(partyAmount - owed)} stays on account.`);
    }
  } else if (s.mode === 'pick') {
    need(s.bills.length > 0, 'settlement.bills', 'Pick the bills, with an amount against each, or choose another settlement.');
    const bills = new Map(open.map(b => [b.id, b]));
    const plan = gaArapPlanPick(partyAmount, s.bills, bills);
    for (const skip of plan.skipped) {
      const bill = bills.get(skip.bill_id);
      warn('pick_skipped', bill ? `${bill.bill_ref} is left out: ${skip.why === 'no_money' ? 'the money runs out before it' : 'it owes nothing'}.` : `A picked bill isn't one of ${party.name}'s open bills, so it is left out.`, { bill_id: skip.bill_id });
    }
    for (const t of plan.trimmed) {
      const bill = bills.get(t.bill_id);
      warn('pick_trimmed', t.why === 'bill_owes_less' ? `${bill.bill_ref} owes ${inr(t.given_paise)}: it takes that, not ${inr(t.asked_paise)}.`
        : `${bill.bill_ref} takes ${inr(t.given_paise)}, all the money that is left.`, { bill_id: t.bill_id });
    }
    if (plan.left_paise > 0) warn('pick_left', `${inr(plan.left_paise)} isn't set against any bill and stays on account.`);
    out.allocation_plan = s.bills.length ? { mode: 'pick', bills: s.bills } : null;
  } else {
    out.allocation_plan = null;
    if (s.mode === 'advance') warn('advance', `An advance of ${inr(partyAmount)}: it stays on account, to set against ${receipt ? 'an invoice' : 'a bill'} to come.`);
  }

  // GST on an advance received for services (Confirm with CA).
  if (receipt && f.advance_gst?.apply) {
    const g = f.advance_gst;
    if (s.mode !== 'advance' && s.mode !== 'on_account') {
      warn('advance_gst_ignored', 'GST on an advance applies only to money kept as an advance: choose Advance (or On Account) to book it.');
    } else {
      const fake = { hsn_sac: g.hsn_sac, gst_rate_e4: g.gst_rate_e4, rate_confirmed: g.rate_confirmed };
      const rate = itemRate(fake, 0, ctx, date, (ok, field, message) => need(ok, `advance_gst.${field.split('.').pop()}`, message.replace(/^Line 1: /, 'GST on the advance: ')), warn);
      const adjust = g.adjust_ledger_id == null ? null : ctx.ledgers.get(g.adjust_ledger_id) ?? null;
      if (need(adjust != null, 'advance_gst.adjust_ledger_id', 'Choose the ledger that holds GST paid on advances until the invoice.') && rate && rate.e4 > 0) {
        const pos = g.place_of_supply || party.state_code || gaStateOfGstin(party.gstin) || ctx.book.state_code;
        // Tax-inclusive: the advance carries its own GST, tax = advance × rate / (100 + rate), half up, in BigInt.
        const inclusive = gaInclusiveTax(partyAmount, rate.e4);
        const intra = pos === ctx.book.state_code;
        const halves = intra ? gaHalves(inclusive) : { cgst_paise: 0, sgst_paise: 0 };
        lines.push({ ledger_id: adjust.id, side: 'dr', paise: inclusive, narration: 'GST on advance received', role: 'advance_gst', key: 'adv' });
        if (intra) {
          lines.push({ ledger_id: taxLedger('output_cgst'), side: 'cr', paise: halves.cgst_paise, narration: null, role: 'tax', key: 'adv_cgst' });
          lines.push({ ledger_id: taxLedger('output_sgst'), side: 'cr', paise: halves.sgst_paise, narration: null, role: 'tax', key: 'adv_sgst' });
        } else {
          lines.push({ ledger_id: taxLedger('output_igst'), side: 'cr', paise: inclusive, narration: null, role: 'tax', key: 'adv_igst' });
        }
        taxRows.push({
          key: 'adv', tax_kind: 'gst', direction: 'outward', rule_id: rate.rule?.id ?? null, rule_key: rate.rule?.rule_key ?? null, hsn_sac: g.hsn_sac,
          description: 'GST on advance received (services)', taxable_value_paise: partyAmount - inclusive, rate: gaRateText(rate.e4),
          cgst_paise: halves.cgst_paise, sgst_paise: halves.sgst_paise, igst_paise: intra ? 0 : inclusive, place_of_supply: pos,
          supply_type: gaIsGstin(party.gstin) ? 'b2b' : 'b2c', party_gstin: gaIsGstin(party.gstin) ? gaTaxId(party.gstin) : null,
        });
        warn('advance_gst_confirm', `GST of ${inr(inclusive)} on this advance (services). Adjust it on the invoice when it is raised. Confirm the treatment with your CA.`);
      }
    }
  }

  const instrument = f.instrument?.kind || f.instrument?.number
    ? [f.instrument.kind ? f.instrument.kind.toUpperCase() : null, f.instrument.number, f.instrument.date ? `of ${f.instrument.date}` : null].filter(Boolean).join(' ')
    : null;
  const partyLine = {
    ledger_id: party.id, side: receipt ? 'cr' : 'dr', paise: partyAmount, role: 'party', key: 'party',
    narration: s.mode === 'advance' ? 'Advance' : s.mode === 'on_account' ? 'On account' : null,
  };
  const ordered = receipt ? [lines[0], ...lines.slice(1).filter(l => l.role === 'tds'), partyLine, ...lines.slice(1).filter(l => l.role !== 'tds')]
    : [partyLine, ...lines];
  const all = apiLines(ordered);
  const lineOf = new Map(all.map((l, i) => [l.key, i + 1]));
  out.taxes = taxRows.map(({ key, ...row }) => ({ line_no: lineOf.get(key) ?? null, ...row }));
  out.lines = all;
  if (!out.reference && instrument) out.reference = instrument;
  out.totals = {
    amount_paise: amount, party_paise: partyAmount, tds_paise: tdsTotal, bank_paise: receipt ? amount : amount - tdsTotal,
    open_paise: open.reduce((sum, b) => sum + b.outstanding_paise, 0),
  };
}

// What the API says of a build: the lines with their ledgers' names, without the keys the build used to tie tax rows to lines.
export function gaArapShownBuild(built, ledgers) {
  return {
    kind: built.kind, voucher_type: built.voucher_type, voucher_date: built.voucher_date, narration: built.narration, reference: built.reference,
    party_ledger_id: built.party_ledger_id, allocation_plan: built.allocation_plan, settlement: built.settlement,
    against_voucher_id: built.against_voucher_id, certificate: built.certificate,
    lines: built.lines.map((l, i) => ({
      line_no: i + 1, ledger_id: l.ledger_id, ledger_name: ledgers.get(l.ledger_id)?.name ?? null, role: l.role,
      debit_paise: l.debit_paise, credit_paise: l.credit_paise, narration: l.narration, bill_ref: l.bill_ref, bill_date: l.bill_date, due_date: l.due_date,
    })),
    taxes: built.taxes, items: built.items.map(it => ({ ...it, ledger_name: ledgers.get(it.ledger_id)?.name ?? null })), totals: built.totals,
    warnings: built.warnings, problems: built.problems,
    debit_paise: built.lines.reduce((s, l) => s + l.debit_paise, 0), credit_paise: built.lines.reduce((s, l) => s + l.credit_paise, 0),
  };
}

// The spec gaCreateTaxedDraft takes, from a build with no problems. `identity` (an entry made as in Tally: gaArapCreateEntry's asInTally)
// is the voucher's identity as a plain import gives it — its source_type, source_key, source_fingerprint, issued_number and reference win.
export function gaArapSpecOf(bookId, built, clientKey, identity = null) {
  return {
    book_id: bookId, voucher_type: built.voucher_type, voucher_date: built.voucher_date, narration: built.narration, reference: built.reference,
    lines: built.lines.map(({ role, key, ...line }) => line),
    taxes: built.taxes, party_ledger_id: built.party_ledger_id, allocation_plan: built.allocation_plan, client_key: clientKey ?? null,
    ...(identity ? {
      source_type: identity.source_type ?? null, source_key: identity.source_key ?? null, source_fingerprint: identity.source_fingerprint ?? null,
      issued_number: identity.issued_number ?? null, reference: has(identity, 'reference') ? identity.reference : built.reference,
    } : {}),
  };
}

export const GA_ARAP_ITEM_KINDS = ITEM_KINDS;
// Whether a line may book an item to a ledger (this book's, switched on, not a party's, not a bank's or cash, open to entries): the
// sentence that says why not, or null. The item posting ledgers (ga-trade-masters.js) are held to the same rule.
export const gaItemLedgerProblem = itemLedgerProblem;
export const GA_ARAP_MONEY_KINDS = MONEY_KINDS;
export const gaArapHas = has;
