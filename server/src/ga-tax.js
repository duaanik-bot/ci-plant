// General Accounting — the tax arithmetic (design 2026-11-20 §5, §8.0 item 4). PURE, as ga-rules.js is: plain values in, an
// answer out, no pg, no await, nothing to mock. It does sums and nothing else: which rate applies, to what, from when, is a
// rule's (ga_tax_rules, read with gaActiveRules in ga-tax-rules.js, only once a person has reviewed it), and what is
// particular to a country (India's state codes, the GSTIN and the PAN) is that country's module (ga-tax-in.js).
//
// Money is WHOLE PAISE in and out, as everywhere in General Accounting's JS. A rate is a percentage with at most four decimals
// (18, 2.5, 0.1, '12.25'), the scale of ga_voucher_taxes.rate (NUMERIC(7,4)); it is read into ten-thousandths of a percent
// (18 → 180000) and every product is worked out in BigInt, so no amount ever passes through a float.
//
// Rounding (the one rule, every tax here): half up to the paisa. 0.5 paisa and more goes up, less goes down: the tax on
// ₹10.01 at 5% is 50.05 paise, so 50; on ₹10.10 at 5% it is 50.5 paise, so 51.
//
// GST between states (gaGstSplit): a supply whose place of supply is the supplier's own state is intra-state and carries CGST
// and SGST; any other is inter-state and carries IGST. The tax is worked out ONCE, on the whole taxable value at the full rate,
// and rounded; intra-state it is then cut in two halves, and when it comes to an odd number of paise the odd paisa goes to
// CGST, always: CGST is SGST or SGST + 1 paisa, never less. So CGST + SGST is always exactly the IGST the same supply would
// carry between states, and a voucher's tax never depends on where its buyer is.
//
// TDS (gaTdsAmount): a rule's params are { rates: { individual_huf, company, firm, other, no_pan }, threshold_single,
// threshold_aggregate }, the rates in percent and the thresholds in whole RUPEES, as the law states them (30000, not
// 3000000). A deductee with no PAN takes `no_pan`; otherwise the rate of its kind, or `other` when the rule names none for
// that kind (the law's "others"). The thresholds come back in paise, as information: whether the year's aggregate passes one
// is the caller's to know, and whether to deduct is the caller's to decide.

import { gaError } from './ga-errors.js';
import { GA_MAX_PAISE } from '../../client/src/lib/general-accounting/money.js';

const GA_RATE_SCALE = 10000n;          // a rate in ten-thousandths of a percent
const GA_PERCENT = 100n;
const GA_RATE_MAX_E4 = 9999999;        // 999.9999%, what NUMERIC(7,4) holds
const GA_STATE = /^[0-9]{2}$/;
export const GA_TDS_KINDS = Object.freeze(['individual_huf', 'company', 'firm', 'other']);

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// An amount: whole paise, from zero to under GA_MAX_PAISE (₹1 lakh crore), as a line's amount is.
function gaPaiseOf(value, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE) {
    throw gaError(400, 'GA_BAD_AMOUNT', 'An amount is a whole number of paise, from zero to under ₹1 lakh crore.', { field });
  }
  return value;
}

// A rate as ten-thousandths of a percent: 18 → 180000, 2.5 → 25000, '0.1' → 1000. A number or its text, from 0 to 999.9999,
// with at most four decimals. A float that is not what it prints as (0.1 + 0.2) is refused, not rounded: a rate is typed.
export function gaRateE4(rate, field = 'rate') {
  const text = typeof rate === 'number' ? (Number.isFinite(rate) ? String(rate) : '') : typeof rate === 'string' ? rate.trim() : '';
  const m = /^([0-9]{1,3})(?:\.([0-9]{1,4}))?$/.exec(text);
  if (!m) throw gaBad('A rate is a percentage from 0 to 999.9999, with at most four decimals.', field);
  const e4 = Number(m[1]) * 10000 + Number((m[2] ?? '').padEnd(4, '0'));
  if (e4 > GA_RATE_MAX_E4) throw gaBad('A rate is a percentage from 0 to 999.9999, with at most four decimals.', field);
  return e4;
}

// A rate in ten-thousandths of a percent, back as the decimal text NUMERIC(7,4) takes: 180000 → '18.0000'.
export const gaRateText = e4 => `${Math.floor(e4 / 10000)}.${String(e4 % 10000).padStart(4, '0')}`;

// num / den, rounded half up, for a BigInt num >= 0 and den > 0.
function gaDivHalfUp(num, den) {
  const whole = num / den;
  return (num % den) * 2n >= den ? whole + 1n : whole;
}

// The tax on an amount at a rate: whole paise, rounded half up to the paisa.
export function gaTaxOn(taxable_paise, rate) {
  const base = gaPaiseOf(taxable_paise, 'taxable_paise');
  const e4 = gaRateE4(rate);
  return Number(gaDivHalfUp(BigInt(base) * BigInt(e4), GA_PERCENT * GA_RATE_SCALE));
}

// A tax cut in two for an intra-state supply: the odd paisa, if there is one, to CGST (see the header).
export function gaHalves(tax_paise) {
  const tax = gaPaiseOf(tax_paise, 'tax_paise');
  const sgst = Math.floor(tax / 2);
  return { cgst_paise: tax - sgst, sgst_paise: sgst };
}

// GST on a supply: { supply: 'intra' | 'inter', tax_paise, cgst_paise, sgst_paise, igst_paise }. `supplier_state` and
// `place_of_supply` are two-digit state codes ('03'); equal codes are intra-state, any others inter-state. Which codes are
// real is the country's module to say (ga-tax-in.js gaIsInStateCode); this compares them. See the header for the rounding
// and for where the odd paisa goes.
export function gaGstSplit({ taxable_paise, rate, supplier_state, place_of_supply } = {}) {
  for (const [field, code] of [['supplier_state', supplier_state], ['place_of_supply', place_of_supply]]) {
    if (typeof code !== 'string' || !GA_STATE.test(code)) throw gaBad('A state is named by its two-digit code, like 03.', field);
  }
  const tax_paise = gaTaxOn(taxable_paise, rate);
  if (supplier_state === place_of_supply) {
    return { supply: 'intra', tax_paise, ...gaHalves(tax_paise), igst_paise: 0 };
  }
  return { supply: 'inter', tax_paise, cgst_paise: 0, sgst_paise: 0, igst_paise: tax_paise };
}

// A threshold in a rule's params: whole rupees, or nothing. Back in paise.
function gaThresholdPaise(value, field) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value * 100 >= GA_MAX_PAISE) {
    throw gaBad(`The rule's ${field} is a whole number of rupees.`, `params.${field}`);
  }
  return value * 100;
}

// TDS on a payment or credit: { amount_paise, rate, rate_key, threshold_single_paise, threshold_aggregate_paise, over_single }.
//   base_paise     what the tax is on, in paise
//   params         the active rule's params (see the header)
//   deductee_kind  'individual_huf' | 'company' | 'firm' | 'other' (ga-tax-in.js gaDeducteeKind reads it from a PAN)
//   has_pan        false when the deductee gave no PAN: the `no_pan` rate then applies, whatever its kind
// rate_key says which of the rule's rates applied; over_single says whether the base passes the single-payment threshold
// (null when the rule has none). Nothing here decides whether to deduct.
export function gaTdsAmount({ base_paise, params, deductee_kind = 'other', has_pan = true } = {}) {
  const base = gaPaiseOf(base_paise, 'base_paise');
  if (params === null || typeof params !== 'object' || params.rates === null || typeof params.rates !== 'object') {
    throw gaBad("The rule's params have no rates.", 'params.rates');
  }
  if (!GA_TDS_KINDS.includes(deductee_kind)) throw gaBad(`A deductee is one of ${GA_TDS_KINDS.join(', ')}.`, 'deductee_kind');
  const has = key => Object.prototype.hasOwnProperty.call(params.rates, key) && params.rates[key] != null;
  const rate_key = has_pan === false ? 'no_pan' : has(deductee_kind) ? deductee_kind : 'other';
  if (!has(rate_key)) throw gaBad(`The rule has no ${rate_key} rate.`, `params.rates.${rate_key}`);
  const e4 = gaRateE4(params.rates[rate_key], `params.rates.${rate_key}`);
  const threshold_single_paise = gaThresholdPaise(params.threshold_single, 'threshold_single');
  const threshold_aggregate_paise = gaThresholdPaise(params.threshold_aggregate, 'threshold_aggregate');
  return {
    amount_paise: Number(gaDivHalfUp(BigInt(base) * BigInt(e4), GA_PERCENT * GA_RATE_SCALE)),
    rate: e4 / 10000,
    rate_key,
    threshold_single_paise,
    threshold_aggregate_paise,
    over_single: threshold_single_paise == null ? null : base > threshold_single_paise,
  };
}

// The rule in force for a key on a day, from a list of rules (gaActiveRules' rows, say): one with that rule_key, active (a row
// that carries no status is taken as one already filtered to the active), whose window holds the day, effective_from and
// effective_to both inclusive, effective_to null for open-ended. The highest version wins where two windows overlap, then the
// highest id; none is null.
export function gaActiveRule(rules, rule_key, date) {
  if (!Array.isArray(rules)) return null;
  const inForce = rules.filter(r => r && r.rule_key === rule_key && (r.status === undefined || r.status === 'active')
    && typeof r.effective_from === 'string' && r.effective_from <= date && (r.effective_to == null || r.effective_to >= date));
  inForce.sort((a, b) => (b.version ?? 0) - (a.version ?? 0) || (b.id ?? 0) - (a.id ?? 0));
  return inForce[0] ?? null;
}
