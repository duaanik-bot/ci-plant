// General Accounting — receivables and payables, the pure half (design 2026-11-20 §8.2; master design rows B5–B10, B45, B46, B61, B62,
// C6). What the screens and the server both need to say the same way: days between two dates, the order bills are settled in,
// how money is spread over bills (Auto and Pick), the aging buckets, interest on an overdue bill, quantities and rates, the kinds
// of entry, and the text of a reminder or a balance confirmation with its wa.me and mailto links.
//
// Pure ESM, no React, no DOM, no bare imports: the server imports this file by relative path (ga-post-hooks.js, ga-arap.js) and
// the browser bundles it as written. Own-property checks are Object.prototype.hasOwnProperty.call, never Object.hasOwn, and the
// last of a list is list[list.length - 1], never .at() (ga-wiring.test.js holds all General Accounting client code to both).
//
// Money is WHOLE PAISE, as everywhere in General Accounting. Interest and quantity × rate are worked out in BigInt and rounded
// half up to the paisa once, so no amount ever passes through a float.

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const DAY_MS = 86400000;
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

// ── Dates ───────────────────────────────────────────────────────────────────────────────────

// A YYYY-MM-DD day as a UTC instant, or NaN for anything that is not a real day.
function dayMs(day) {
  const m = typeof day === 'string' ? ISO.exec(day) : null;
  if (!m) return NaN;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(ms);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? ms : NaN;
}
export const gaArapIsDay = day => Number.isFinite(dayMs(day));

// `day` plus `n` days (n may be negative), as YYYY-MM-DD; null for a day that is not one or an n that is not a whole number.
export function gaArapAddDays(day, n) {
  const ms = dayMs(day);
  if (!Number.isFinite(ms) || !Number.isInteger(n)) return null;
  return new Date(ms + n * DAY_MS).toISOString().slice(0, 10);
}

// How many days `to` is after `from` (negative when it is before); null when either is not a day.
export function gaArapDaysBetween(from, to) {
  const a = dayMs(from);
  const b = dayMs(to);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / DAY_MS) : null;
}

// The last day of the Indian financial year (31 March) that holds a day.
export function gaArapFyEnd(day) {
  const m = typeof day === 'string' ? ISO.exec(day) : null;
  if (!m) return null;
  const y = Number(m[1]);
  return `${Number(m[2]) >= 4 ? y + 1 : y}-03-31`;
}
// The first day of the Indian financial year (1 April) that holds a day.
export function gaArapFyStart(day) {
  const m = typeof day === 'string' ? ISO.exec(day) : null;
  if (!m) return null;
  const y = Number(m[1]);
  return `${Number(m[2]) >= 4 ? y : y - 1}-04-01`;
}

// ── Bills: the order they are settled in, and how money is spread over them ─────────────────

// Auto settles the oldest first (design §8.2): the earliest due date, then the earliest bill date, then the reference (capitals
// ignored), then the bill's id. A bill with no due date (or no bill date) goes after those that have one.
export function gaArapBillOrder(a, b) {
  const by = (x, y) => (x === y ? 0 : x == null ? 1 : y == null ? -1 : x < y ? -1 : 1);
  return by(a.due_date ?? null, b.due_date ?? null)
    || by(a.bill_date ?? null, b.bill_date ?? null)
    || by(String(a.bill_ref ?? '').toLowerCase(), String(b.bill_ref ?? '').toLowerCase())
    || (a.id ?? 0) - (b.id ?? 0);
}

const paiseOk = p => Number.isSafeInteger(p) && p >= 0;

// Auto: `amount_paise` spread over `bills` ({ id, outstanding_paise, due_date, bill_date, bill_ref }) oldest first, each bill taking
// what it still owes, until the money runs out. Answers { allocations: [{ bill_id, amount_paise }], left_paise }: the last bill
// reached may be part-paid, and money left over stays on account. Bills that owe nothing are passed over.
export function gaArapPlanAuto(amount_paise, bills) {
  let left = paiseOk(amount_paise) ? amount_paise : 0;
  const allocations = [];
  for (const bill of [...(bills ?? [])].sort(gaArapBillOrder)) {
    if (left <= 0) break;
    const owed = paiseOk(bill.outstanding_paise) ? bill.outstanding_paise : 0;
    if (owed <= 0) continue;
    const take = Math.min(left, owed);
    allocations.push({ bill_id: bill.id, amount_paise: take });
    left -= take;
  }
  return { allocations, left_paise: left };
}

// Pick: the bills a person chose, each with the amount they put against it, trimmed to what the bill still owes and to the money
// there is, in the order they were listed (never a hard block: an amount too large is cut down, not refused). `bills` is a Map of
// bill id -> { id, outstanding_paise } holding only the bills this money MAY settle; one picked that is not in it is skipped.
// Answers { allocations, trimmed: [{ bill_id, asked_paise, given_paise, why }], skipped: [{ bill_id, why }], left_paise }.
export function gaArapPlanPick(amount_paise, picks, bills) {
  let left = paiseOk(amount_paise) ? amount_paise : 0;
  const allocations = [];
  const trimmed = [];
  const skipped = [];
  const owedNow = new Map();
  for (const pick of picks ?? []) {
    const bill = bills?.get(pick.bill_id);
    if (!bill) { skipped.push({ bill_id: pick.bill_id, why: 'not_open' }); continue; }
    const owed = owedNow.has(bill.id) ? owedNow.get(bill.id) : (paiseOk(bill.outstanding_paise) ? bill.outstanding_paise : 0);
    const asked = paiseOk(pick.amount_paise) ? pick.amount_paise : 0;
    const given = Math.min(asked, owed, left);
    if (given <= 0) {
      skipped.push({ bill_id: bill.id, why: left <= 0 ? 'no_money' : 'nothing_owed' });
      continue;
    }
    if (given < asked) trimmed.push({ bill_id: bill.id, asked_paise: asked, given_paise: given, why: given === owed ? 'bill_owes_less' : 'money_ran_out' });
    allocations.push({ bill_id: bill.id, amount_paise: given });
    owedNow.set(bill.id, owed - given);
    left -= given;
  }
  return { allocations, trimmed, skipped, left_paise: left };
}

// ── Aging ───────────────────────────────────────────────────────────────────────────────────

// The default buckets, as their upper limits in days: 0–30, 31–60, 61–90 and over 90 (design §8.2).
export const GA_ARAP_DEFAULT_BUCKETS = Object.freeze([30, 60, 90]);
const GA_ARAP_BUCKETS_MAX = 12;

// The buckets a person set, as their upper limits: '30, 60, 90', '0-30,31-60,61-90,90+' and [30, 60, 90] all read as [30, 60, 90].
// Each limit is a whole number of days, rising, at most 12 of them, the last bucket open-ended above the last limit. Answers
// { limits } or { problem } with a sentence; nothing (absent or blank) is the default.
export function gaArapBucketsOf(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return { limits: [...GA_ARAP_DEFAULT_BUCKETS] };
  const parts = Array.isArray(value) ? value.map(String) : String(value).split(',');
  const limits = [];
  for (const raw of parts) {
    const text = raw.trim();
    if (!text) continue;
    let m;
    if ((m = /^(\d{1,4})\s*[-–]\s*(\d{1,4})$/.exec(text))) limits.push(Number(m[2]));
    // "N+" is the open-ended last bucket, from N: it closes the list, and adds a limit only to fill a gap before it (0-30, 60+).
    else if ((m = /^(\d{1,4})\s*\+$/.exec(text))) { const upto = Number(m[1]) - 1; if (upto >= 1 && (limits.length === 0 || upto > limits[limits.length - 1])) limits.push(upto); }
    else if ((m = /^(\d{1,4})$/.exec(text))) limits.push(Number(m[1]));
    else return { problem: `"${text}" isn't a bucket. Write the buckets like 0-30, 31-60, 61-90, 90+ or as their limits: 30, 60, 90.` };
  }
  if (limits.length === 0) return { limits: [...GA_ARAP_DEFAULT_BUCKETS] };
  if (limits.length > GA_ARAP_BUCKETS_MAX) return { problem: `At most ${GA_ARAP_BUCKETS_MAX} buckets.` };
  for (let i = 0; i < limits.length; i++) {
    if (limits[i] < 1 || (i > 0 && limits[i] <= limits[i - 1])) {
      return { problem: 'Each bucket must end after the one before it, in whole days: 30, 60, 90.' };
    }
  }
  return { limits };
}

// The buckets' labels, in order: '0–30', '31–60', '61–90', 'Over 90'.
export function gaArapBucketLabels(limits) {
  const labels = [];
  let from = 0;
  for (const to of limits) { labels.push(`${from}–${to}`); from = to + 1; }
  labels.push(`Over ${limits[limits.length - 1]}`);
  return labels;
}

// Which bucket `days` (0 or more) falls in: 0 for the first, limits.length for the open-ended last.
export function gaArapBucketIndex(days, limits) {
  for (let i = 0; i < limits.length; i++) if (days <= limits[i]) return i;
  return limits.length;
}

// ── Interest on an overdue bill ─────────────────────────────────────────────────────────────

// A percentage with at most four decimals, as ten-thousandths of a percent (18 → 180000), or null when it is not one.
export function gaArapRateE4(rate) {
  const text = typeof rate === 'number' ? (Number.isFinite(rate) ? String(rate) : '') : typeof rate === 'string' ? rate.trim() : '';
  const m = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(text);
  return m ? Number(m[1]) * 10000 + Number((m[2] ?? '').padEnd(4, '0')) : null;
}

const GA_COMPOUND_PERIODS = Object.freeze({ monthly: 12, quarterly: 4, yearly: 1 });

// num / den rounded half up, for BigInt num >= 0, den > 0.
const divHalfUp = (num, den) => { const q = num / den; return (num % den) * 2n >= den ? q + 1n : q; };

// Interest on `principal_paise` for `days` days at `rate` percent a year (a 365-day year), whole paise:
//   simple     principal × rate × days / 36500
//   compound   compounded `compounding` (monthly, quarterly or yearly): each whole period adds its interest to the principal,
//              rounded to the paisa, and the part of a period left over earns simple interest on what the principal has grown to.
// Nothing for no days, no rate or no principal. Answers null when an input cannot be read.
export function gaArapInterest({ principal_paise, rate, days, basis = 'simple', compounding = 'monthly' } = {}) {
  const e4 = gaArapRateE4(rate);
  if (!paiseOk(principal_paise) || e4 == null || !Number.isInteger(days)) return null;
  if (days <= 0 || e4 === 0 || principal_paise === 0) return 0;
  const P = BigInt(principal_paise);
  const R = BigInt(e4);
  const YEAR = 365n;
  const PCT = 1000000n;                         // 100% in ten-thousandths of a percent
  if (basis !== 'compound') return Number(divHalfUp(P * R * BigInt(days), PCT * YEAR));
  if (!has(GA_COMPOUND_PERIODS, compounding)) return null;
  const n = BigInt(GA_COMPOUND_PERIODS[compounding]);
  const units = BigInt(days) * n;               // the days, in 1/n-day units, so a period is exactly 365 units
  const whole = units / YEAR;
  const rest = units % YEAR;
  let grown = P;
  for (let k = 0n; k < whole; k += 1n) grown += divHalfUp(grown * R, PCT * n);
  grown += divHalfUp(grown * R * rest, PCT * YEAR * n);
  return Number(grown - P);
}

// ── Quantities, rates and line values ──────────────────────────────────────────────────────

// A quantity as typed: digits with at most three decimals ('2500', '12.5'), as thousandths (2500000, 12500); null otherwise.
export function gaArapQtyE3(text) {
  const t = typeof text === 'number' ? (Number.isFinite(text) ? String(text) : '') : typeof text === 'string' ? text.trim().replace(/,/g, '') : '';
  const m = /^(\d{1,9})(?:\.(\d{1,3}))?$/.exec(t);
  return m ? Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0')) : null;
}

// A rate per unit as typed, in rupees with at most four decimals ('2.375'), as ten-thousandths of a rupee; null otherwise.
export function gaArapUnitRateE4(text) {
  const t = typeof text === 'number' ? (Number.isFinite(text) ? String(text) : '') : typeof text === 'string' ? text.trim().replace(/,/g, '') : '';
  const m = /^(\d{1,10})(?:\.(\d{1,4}))?$/.exec(t);
  return m ? Number(m[1]) * 10000 + Number((m[2] ?? '').padEnd(4, '0')) : null;
}

// Quantity × rate, in whole paise, rounded half up once: 2,500 at ₹2.375 is ₹5,937.50. null when either cannot be read, or the
// value would be past what a voucher holds.
export function gaArapLineValue(qtyText, rateText) {
  const q = gaArapQtyE3(qtyText);
  const r = gaArapUnitRateE4(rateText);
  if (q == null || r == null) return null;
  // thousandths × ten-thousandths of a rupee = 1e-7 rupee = 1e-5 paise
  const paise = divHalfUp(BigInt(q) * BigInt(r), 100000n);
  return paise < 100000000000000n ? Number(paise) : null;
}

// ── The kinds of entry the receivables and payables forms make ───────────────────────────────

// kind -> { label, type (the voucher type), side (whose ledger it is for), raises (a bill, on posting) or settles }.
export const GA_ARAP_KINDS = Object.freeze({
  sales_invoice: Object.freeze({ label: 'Sales invoice', type: 'sales', side: 'receivable', raises: true }),
  credit_note: Object.freeze({ label: 'Credit note', type: 'credit_note', side: 'receivable', raises: false }),
  debit_note: Object.freeze({ label: 'Debit note', type: 'debit_note', side: 'receivable', raises: true }),
  receipt: Object.freeze({ label: 'Receipt', type: 'receipt', side: 'receivable', raises: false }),
  purchase_bill: Object.freeze({ label: 'Purchase bill', type: 'purchase', side: 'payable', raises: true }),
  vendor_debit_note: Object.freeze({ label: 'Debit note to vendor', type: 'debit_note', side: 'payable', raises: false }),
  payment: Object.freeze({ label: 'Payment', type: 'payment', side: 'payable', raises: false }),
});
export const gaArapKindOf = kind => (typeof kind === 'string' && has(GA_ARAP_KINDS, kind) ? GA_ARAP_KINDS[kind] : null);

// The settlement a receipt or a payment brings to the party's bills: Tally's bill-wise types, mapped onto bills and allocations.
//   auto        Agst Ref, the oldest bills first
//   pick        Agst Ref, the bills chosen, with an amount against each
//   advance     Advance: kept on account as an advance, against a bill to come
//   on_account  On Account: kept on account, against nothing yet
// A sales invoice or a purchase bill is always a New Ref (its own bill), and may take the party's money on account against it.
export const GA_ARAP_SETTLEMENTS = Object.freeze({
  auto: 'Agst Ref — oldest bills first',
  pick: 'Agst Ref — the bills I pick',
  advance: 'Advance',
  on_account: 'On Account',
});

// The kinds of a GST line: taxable at a rate, or one of the three that carry no tax.
export const GA_ARAP_TAX_TYPES = Object.freeze({ taxable: 'Taxable', exempt: 'Exempt', nil: 'Nil rated', non_gst: 'Non-GST' });

// ── Words for a row ─────────────────────────────────────────────────────────────────────────

// How a raising document stands on `today`: { key, label, tone } from its total, what is still open and its due date.
export function gaArapRaisedStatus({ status, outstanding_paise, total_paise, due_date, cancelled }, today) {
  if (status === 'draft') return { key: 'draft', label: 'Draft', tone: 'draft' };
  if (status === 'submitted') return { key: 'waiting', label: 'Waiting approval', tone: 'warn' };
  if (status === 'discarded') return { key: 'discarded', label: 'Discarded', tone: 'neutral' };
  if (cancelled) return { key: 'reversed', label: 'Reversed', tone: 'neutral' };
  if (!(outstanding_paise > 0)) return { key: 'settled', label: 'Settled', tone: 'good' };
  if (due_date && today && due_date < today) return { key: 'overdue', label: 'Overdue', tone: 'danger' };
  return outstanding_paise < total_paise ? { key: 'part', label: 'Part settled', tone: 'info' } : { key: 'open', label: 'Open', tone: 'info' };
}

// How a receipt or a payment stands: { key, label, tone } from what it settled and what is left on account.
export function gaArapSettledStatus({ status, on_account_paise, allocated_paise, reversed }) {
  if (status === 'draft') return { key: 'draft', label: 'Draft', tone: 'draft' };
  if (status === 'submitted') return { key: 'waiting', label: 'Waiting approval', tone: 'warn' };
  if (status === 'discarded') return { key: 'discarded', label: 'Discarded', tone: 'neutral' };
  if (reversed) return { key: 'reversed', label: 'Reversed', tone: 'neutral' };
  if (on_account_paise > 0 && allocated_paise > 0) return { key: 'part', label: 'Part on account', tone: 'warn' };
  if (on_account_paise > 0) return { key: 'on_account', label: 'On account', tone: 'warn' };
  return { key: 'allocated', label: 'Allocated', tone: 'good' };
}

// ── Letters and links (master design B45, B62, C6): text only, nothing is ever sent ──────────────

// Rupees for a letter: ₹1,23,456.00. (money.js formats the screens; a letter is plain text.)
function rupees(p) {
  if (!Number.isFinite(p)) return '—';
  const n = Math.round(p);
  const abs = Math.abs(n);
  const paise = String(abs % 100).padStart(2, '0');
  const whole = new Intl.NumberFormat('en-IN').format((abs - (abs % 100)) / 100);
  return `${n < 0 ? '-' : ''}₹${whole}.${paise}`;
}
const dmy = day => (typeof day === 'string' && ISO.test(day) ? `${day.slice(8, 10)}-${day.slice(5, 7)}-${day.slice(0, 4)}` : '—');

// The reminder for a party's overdue bills: { subject, body }. `bills` are { bill_ref, bill_date, due_date, outstanding_paise,
// days_overdue }; `total_paise` what is overdue in all; `from` the book's name; `asOn` the day it speaks of.
export function gaArapReminderText({ party, from, asOn, bills = [], total_paise, side = 'receivable' }) {
  const lines = bills.map(b => `• ${b.bill_ref} dated ${dmy(b.bill_date)}, due ${dmy(b.due_date)}: ${rupees(b.outstanding_paise)} (${b.days_overdue} days overdue)`);
  const subject = side === 'receivable'
    ? `Payment reminder — ${rupees(total_paise)} overdue as on ${dmy(asOn)}`
    : `Our payment to you — ${rupees(total_paise)} as on ${dmy(asOn)}`;
  const body = side === 'receivable'
    ? [`Dear ${party},`, '',
      `As per our books, the following bills are overdue as on ${dmy(asOn)}:`, ...lines, '',
      `Total overdue: ${rupees(total_paise)}.`, '',
      'We request you to arrange the payment at the earliest. If it has already been made, please share the payment details so we can',
      'match it in our books, and accept our thanks.', '', 'Regards,', from].join('\n')
    : [`Dear ${party},`, '', `As per our books, these bills of yours are due for payment as on ${dmy(asOn)}:`, ...lines, '',
      `Total: ${rupees(total_paise)}.`, '', 'Regards,', from].join('\n');
  return { subject, body };
}

// The balance confirmation for a party: { subject, body }. `balance_paise` is the ledger balance signed the ledger way (Dr positive).
export function gaArapConfirmationText({ party, from, asOn, balance_paise }) {
  const side = balance_paise > 0 ? 'debit' : balance_paise < 0 ? 'credit' : null;
  const subject = `Balance confirmation as on ${dmy(asOn)}`;
  const figure = side ? `${rupees(Math.abs(balance_paise))} ${side === 'debit' ? 'Dr' : 'Cr'} (${side === 'debit' ? 'due from you' : 'due to you'})` : 'nil';
  const body = [`Dear ${party},`, '',
    `As per our books of account, the balance of your account with us as on ${dmy(asOn)} is ${figure}.`, '',
    'Please confirm the balance by signing and returning a copy of this letter. If your books show a different figure, please send us',
    'your statement of account so the difference can be reconciled. If we do not hear from you within 15 days, we will take the',
    'balance as confirmed.', '', 'Regards,', from].join('\n');
  return { subject, body };
}

// A WhatsApp link that opens the person's own WhatsApp with the text typed in (nothing is sent by General Accounting). A phone is
// digits with the country code (91…); without one the link lets the person pick the chat.
export function gaArapWaLink(phone, text) {
  const digits = typeof phone === 'string' ? phone.replace(/\D/g, '') : '';
  return `https://wa.me/${digits.length >= 10 ? digits : ''}?text=${encodeURIComponent(text ?? '')}`;
}

// A mailto link that opens the person's own mail with the subject and body filled in.
export function gaArapMailto(email, subject, body) {
  const to = typeof email === 'string' && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email.trim()) ? email.trim() : '';
  return `mailto:${encodeURIComponent(to).replace(/%40/g, '@')}?subject=${encodeURIComponent(subject ?? '')}&body=${encodeURIComponent(body ?? '')}`;
}

// ── What the screens build from what is typed ───────────────────────────────────────────────

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// The weekday of a YYYY-MM-DD day ('Tuesday'), '' for anything else: Tally shows it beside the voucher date.
export function gaArapWeekday(day) {
  const ms = dayMs(day);
  return Number.isFinite(ms) ? WEEKDAYS[new Date(ms).getUTCDay()] : '';
}

// Each side's screen: its lists, its forms, and the keys that open them (master design §5; Tally's own for the vouchers).
export const GA_ARAP_SIDES = Object.freeze({
  receivable: Object.freeze({
    title: 'Receivables', party: 'customer', parties: 'customers',
    lists: Object.freeze({ raise: 'invoices', settle: 'receipts' }),
    forms: Object.freeze([
      Object.freeze({ kind: 'sales_invoice', label: 'Sales invoice', key: 'F8' }),
      Object.freeze({ kind: 'receipt', label: 'Receipt', key: 'F6' }),
      Object.freeze({ kind: 'credit_note', label: 'Credit note', key: 'Alt+F6' }),
      Object.freeze({ kind: 'debit_note', label: 'Debit note to a customer', key: null }),
    ]),
  }),
  payable: Object.freeze({
    title: 'Payables', party: 'vendor', parties: 'vendors',
    lists: Object.freeze({ raise: 'bills', settle: 'payments' }),
    forms: Object.freeze([
      Object.freeze({ kind: 'purchase_bill', label: 'Purchase bill', key: 'F9' }),
      Object.freeze({ kind: 'payment', label: 'Payment', key: 'F5' }),
      Object.freeze({ kind: 'vendor_debit_note', label: 'Debit note', key: 'Alt+F5' }),
    ]),
  }),
});

// Typed money: paise, or null for nothing typed, or NaN for something that is not an amount (the field says so).
export function gaArapTypedPaise(text, parse) {
  const t = typeof text === 'string' ? text.trim() : text == null ? '' : String(text);
  if (t === '') return null;
  try { return parse(t); } catch { return NaN; }
}

const blankText = v => (typeof v === 'string' ? v.trim() === '' : v == null);
// An item line nobody has filled in: no ledger and nothing typed in it.
export const gaArapEmptyItem = line => line.ledger_id == null && line.item == null
  && [line.description, line.hsn_sac, line.qty, line.rate, line.amount_text].every(blankText);

// The form an items kind sends (sales invoice, notes, purchase bill), from what is on screen. `parse` turns typed rupees into paise
// (money.js gaToPaiseTyped). Answers { form, bad: [field] }: a field that cannot be read is left out of the form and named in bad.
export function gaArapItemsForm(state, parse) {
  const bad = [];
  const paise = (text, field) => {
    const p = gaArapTypedPaise(text, parse);
    if (Number.isNaN(p)) { bad.push(field); return null; }
    return p;
  };
  const lines = [];
  (state.lines ?? []).forEach((l, i) => {
    if (gaArapEmptyItem(l)) return;
    const qty = blankText(l.qty) ? null : String(l.qty).trim();
    const rate = blankText(l.rate) ? null : String(l.rate).trim();
    if (qty != null && gaArapQtyE3(qty) == null) bad.push(`lines[${i}].qty`);
    if (rate != null && gaArapUnitRateE4(rate) == null) bad.push(`lines[${i}].rate`);
    lines.push({
      ledger_id: l.ledger_id ?? null, description: blankText(l.description) ? null : l.description, hsn_sac: blankText(l.hsn_sac) ? null : String(l.hsn_sac).replace(/[\s.]/g, ''),
      qty: qty != null && gaArapQtyE3(qty) != null ? qty : null, unit: blankText(l.unit) ? null : l.unit,
      rate: rate != null && gaArapUnitRateE4(rate) != null ? rate : null,
      amount_paise: qty != null && rate != null ? null : paise(l.amount_text, `lines[${i}].amount_paise`),
      tax_type: l.tax_type || 'taxable', gst_rate: blankText(l.gst_rate) ? null : String(l.gst_rate), rate_confirmed: Boolean(l.rate_confirmed),
      ...(l.itc ? { itc: l.itc } : {}), ...(l.dims && Object.keys(l.dims).length ? { dims: l.dims } : {}),
      // own invoicing (design 2026-11-21): the ERP item, the UQC, packages, the "not in the ERP yet" flag, the order or note line
      item: l.item ? { source: l.item.source, id: l.item.id, code: l.item.code ?? null, name: l.item.name ?? null, party_code: l.item.party_code ?? null } : null,
      uqc: blankText(l.uqc) ? null : String(l.uqc).trim().toUpperCase(), packages: blankText(l.packages) ? null : l.packages,
      erp_missing: Boolean(l.erp_missing), order_line_id: l.order_line_id ?? null, against_line_id: l.against_line_id ?? null,
    });
  });
  const form = {
    party_ledger_id: state.party_ledger_id ?? null, date: state.date || null, narration: blankText(state.narration) ? null : state.narration,
    reference: blankText(state.reference) ? null : state.reference, bill_ref: blankText(state.bill_ref) ? null : state.bill_ref.trim(),
    bill_date: state.bill_date || null, due_date: state.due_date || null, place_of_supply: state.place_of_supply || null,
    supply_type: state.supply_type || null, export_with_tax: Boolean(state.export_with_tax), reverse_charge: Boolean(state.reverse_charge),
    against_voucher_id: state.against_voucher_id ?? null, adjust_on_account: Boolean(state.adjust_on_account), round_off: state.round_off !== false,
    lines,
  };
  if (state.supplier_state) form.supplier_state = state.supplier_state;
  // own invoicing (design 2026-11-21 §8.5, §8.7): the addresses copied onto this document, and its details
  for (const key of ['bill_to', 'ship_to', 'supplier_address', 'dispatch_from']) if (state[key]) form[key] = gaArapAddressOut(state[key]);
  if (state.details) form.details = gaArapDetailsOut(state.details);
  if (state.tcs?.apply) form.tcs = { apply: true, rule_id: state.tcs.rule_id ?? null, base: state.tcs.base || 'invoice_value' };
  if (state.tds?.apply) {
    form.tds = {
      apply: true, rule_id: state.tds.rule_id ?? null, use_certificate: state.tds.use_certificate !== false,
      base_paise: paise(state.tds.base_text, 'tds.base_paise'),
      ...(blankText(state.tds.rate) ? {} : { rate: String(state.tds.rate), rate_confirmed: Boolean(state.tds.rate_confirmed) }),
    };
  }
  return { form, bad };
}

// An address as a form sends it: its fields, blank ones left out as null.
const ADDRESS_KEYS = Object.freeze(['address_id', 'name', 'line1', 'line2', 'place', 'pin', 'state_code', 'gstin']);
function gaArapAddressOut(a) {
  const out = {};
  for (const k of ADDRESS_KEYS) out[k] = blankText(a?.[k]) ? null : (k === 'address_id' ? a[k] : String(a[k]).trim());
  return out;
}
// The details as a form sends them: each typed one, blank ones null; the distance a whole number.
function gaArapDetailsOut(d) {
  const out = {};
  for (const [k, v] of Object.entries(d ?? {})) out[k] = blankText(v) ? null : (k === 'distance_km' ? Number(v) : String(v).trim());
  return out;
}

// The form a receipt or a payment sends, from what is on screen (see gaArapItemsForm).
export function gaArapMoneyForm(kind, state, parse) {
  const bad = [];
  const paise = (text, field) => {
    const p = gaArapTypedPaise(text, parse);
    if (Number.isNaN(p)) { bad.push(field); return null; }
    return p;
  };
  const mode = state.settlement?.mode || 'auto';
  const picks = mode === 'pick'
    ? Object.entries(state.settlement?.picks ?? {}).map(([billId, text]) => ({ bill_id: Number(billId), amount_paise: paise(text, `settlement.bills.${billId}`) }))
      .filter(p => p.amount_paise != null && p.amount_paise > 0)
    : [];
  const form = {
    party_ledger_id: state.party_ledger_id ?? null, date: state.date || null, narration: blankText(state.narration) ? null : state.narration,
    reference: blankText(state.reference) ? null : state.reference, bank_ledger_id: state.bank_ledger_id ?? null,
    amount_paise: paise(state.amount_text, 'amount_paise'),
    settlement: { mode, ...(mode === 'pick' ? { bills: picks } : {}) },
    instrument: { kind: state.instrument?.kind || null, number: blankText(state.instrument?.number) ? null : state.instrument.number, date: state.instrument?.date || null },
  };
  if (kind === 'receipt') {
    if (state.tds_on) {
      form.tds_paise = paise(state.tds_text, 'tds_paise');
      form.tds_base_paise = paise(state.tds_base_text, 'tds_base_paise');
      form.tds_section = blankText(state.tds_section) ? null : state.tds_section;
      form.tds_rule_key = blankText(state.tds_rule_key) ? null : state.tds_rule_key;
    }
    if (state.advance_gst?.apply) {
      form.advance_gst = {
        apply: true, hsn_sac: blankText(state.advance_gst.hsn_sac) ? null : state.advance_gst.hsn_sac, gst_rate: blankText(state.advance_gst.gst_rate) ? null : String(state.advance_gst.gst_rate),
        rate_confirmed: Boolean(state.advance_gst.rate_confirmed), adjust_ledger_id: state.advance_gst.adjust_ledger_id ?? null,
      };
    }
  } else if (state.tds?.apply) {
    form.tds = {
      apply: true, rule_id: state.tds.rule_id ?? null, use_certificate: state.tds.use_certificate !== false, base_paise: paise(state.tds.base_text, 'tds.base_paise'),
      ...(blankText(state.tds.rate) ? {} : { rate: String(state.tds.rate), rate_confirmed: Boolean(state.tds.rate_confirmed) }),
    };
  }
  return { form, bad };
}

// What is on screen for a saved form (ga_arap_forms.form), so a draft reopens as it was typed.
export function gaArapStateFromForm(kind, form, paiseText) {
  const f = form ?? {};
  const text = p => (p == null ? '' : paiseText(p));
  const base = { party_ledger_id: f.party_ledger_id ?? null, date: f.date ?? '', narration: f.narration ?? '', reference: f.reference ?? '' };
  if (kind === 'receipt' || kind === 'payment') {
    const picks = {};
    for (const b of f.settlement?.bills ?? []) picks[b.bill_id] = text(b.amount_paise);
    return {
      ...base, bank_ledger_id: f.bank_ledger_id ?? null, amount_text: text(f.amount_paise),
      settlement: { mode: f.settlement?.mode ?? 'auto', picks }, instrument: { kind: f.instrument?.kind ?? '', number: f.instrument?.number ?? '', date: f.instrument?.date ?? '' },
      tds_on: f.tds_paise != null, tds_text: text(f.tds_paise), tds_base_text: text(f.tds_base_paise), tds_section: f.tds_section ?? '',
      tds_rule_key: f.tds_rule_key ?? '',
      advance_gst: f.advance_gst ? { ...f.advance_gst, gst_rate: f.advance_gst.gst_rate_e4 != null ? String(f.advance_gst.gst_rate_e4 / 10000) : '' } : { apply: false },
      tds: f.tds ? { apply: f.tds.apply, rule_id: f.tds.rule_id, use_certificate: f.tds.use_certificate, base_text: text(f.tds.base_paise), rate: f.tds.rate_e4 != null ? String(f.tds.rate_e4 / 10000) : '', rate_confirmed: f.tds.rate_confirmed } : { apply: false },
    };
  }
  return {
    ...base, bill_ref: f.bill_ref ?? '', bill_date: f.bill_date ?? '', due_date: f.due_date ?? '', place_of_supply: f.place_of_supply ?? '',
    supply_type: f.supply_type ?? '', export_with_tax: Boolean(f.export_with_tax), reverse_charge: Boolean(f.reverse_charge),
    against_voucher_id: f.against_voucher_id ?? null, adjust_on_account: Boolean(f.adjust_on_account), round_off: f.round_off !== false,
    supplier_state: f.supplier_state ?? '',
    lines: (f.lines ?? []).map(l => ({
      ledger_id: l.ledger_id ?? null, description: l.description ?? '', hsn_sac: l.hsn_sac ?? '', qty: l.qty ?? '', unit: l.unit ?? '', rate: l.rate ?? '',
      amount_text: l.qty != null && l.rate != null ? '' : text(l.amount_paise), tax_type: l.tax_type ?? 'taxable',
      gst_rate: l.gst_rate_e4 != null ? String(l.gst_rate_e4 / 10000) : '', rate_confirmed: Boolean(l.rate_confirmed), itc: l.itc ?? undefined, dims: l.dims ?? {},
      item: l.item ?? null, uqc: l.uqc ?? '', packages: l.packages ?? '', erp_missing: Boolean(l.erp_missing), order_line_id: l.order_line_id ?? null,
      against_line_id: l.against_line_id ?? null,
    })),
    bill_to: f.bill_to ?? null, ship_to: f.ship_to ?? null, supplier_address: f.supplier_address ?? null, dispatch_from: f.dispatch_from ?? null,
    details: f.details ?? {},
    tcs: f.tcs ?? { apply: false },
    tds: f.tds ? { apply: f.tds.apply, rule_id: f.tds.rule_id, use_certificate: f.tds.use_certificate, base_text: text(f.tds.base_paise), rate: f.tds.rate_e4 != null ? String(f.tds.rate_e4 / 10000) : '', rate_confirmed: f.tds.rate_confirmed } : { apply: false },
  };
}

// ── The pickers' lists, from the Compliance slice's masters ─────────────────────────────────

// What the forms' pickers offer, from GET /general-accounting/tax-codes (taxCodes: { codes }) and /hsn-codes (hsnCodes: { codes }):
// the active HSN/SAC codes with the rate in force today, the active GST codes that name a rate (not nil, exempt or non-GST: the
// line's GST type says those), and the active TDS codes.
// Answers { hsn: [{ code, description, kind, rate_today }], gst: [{ code, label, rate, supply_type }],
// tds: [{ code, label, rule_key, rate, section_code }] }. Either answer missing (not loaded, refused): its lists are empty.
export function gaArapTaxLists(taxCodes, hsnCodes) {
  const codes = (Array.isArray(taxCodes?.codes) ? taxCodes.codes : []).filter(c => c && c.code && c.active !== false);
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    hsn: (Array.isArray(hsnCodes?.codes) ? hsnCodes.codes : []).filter(c => c && c.code && c.active !== false)
      .map(c => ({ code: String(c.code), description: c.description ?? '', kind: c.kind ?? null, rate_today: num(c.rate_today) })),
    gst: codes.filter(c => c.kind === 'gst' && num(c.rate) != null && !['nil', 'exempt', 'non_gst'].includes(c.supply_type))
      .map(c => ({ code: c.code, label: c.label ?? '', rate: num(c.rate), supply_type: c.supply_type ?? null })),
    tds: codes.filter(c => c.kind === 'tds')
      .map(c => ({ code: c.code, label: c.label ?? '', rule_key: c.rule_key ?? null, rate: num(c.rate), section_code: c.section_code ?? null })),
  };
}

// The sections "TDS the customer deducted" offers: the book's TDS codes that name a section or a rule (by the section, else the
// code), then each active
// tds_rate rule no code names (by its section and table item, as the tax rows and the Compliance slice spell it: '393(1) 6(i)'). Each { value, label, rule_key }; a value
// appears once, the first spelling kept.
export function gaArapTdsSections(tdsCodes = [], tdsRules = []) {
  const out = [];
  const seen = new Set();
  const add = (value, label, ruleKey) => {
    const v = String(value ?? '').trim();
    if (!v || seen.has(v.toLowerCase())) return;
    seen.add(v.toLowerCase());
    out.push({ value: v, label: label || v, rule_key: ruleKey ?? null });
  };
  for (const c of tdsCodes) if (c.section_code || c.rule_key) add(c.section_code || c.code, `${c.code}${c.label ? ` — ${c.label}` : ''}`, c.rule_key);
  const named = new Set(tdsCodes.map(c => c.rule_key).filter(Boolean));
  for (const r of tdsRules) {
    if (!r || named.has(r.rule_key)) continue;
    const p = r.params && typeof r.params === 'object' ? r.params : {};
    const section = p.section && p.table_item ? `${p.section} ${p.table_item}` : (p.section ?? p.table_item ?? r.rule_key);
    add(section, r.title || r.rule_key, r.rule_key);
  }
  return out;
}

// The rule a typed section stands for: the rule of the offered section it spells (case aside), else none.
export function gaArapTdsRuleOf(sections, text) {
  const t = String(text ?? '').trim().toLowerCase();
  if (!t) return null;
  const hit = sections.find(s => s.value.toLowerCase() === t);
  return hit ? hit.rule_key : null;
}
