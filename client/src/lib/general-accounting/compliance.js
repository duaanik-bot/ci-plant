// General Accounting — Compliance, the pure half (design 2026-11-20 §8.3; master design W1 rows A, B3, B15–B21, B29, B33–B38, B57).
// Everything here is arithmetic and arrangement: plain values in, an answer out. The server (ga-compliance*.js) reads the books
// and the rules and hands them here; the Compliance page uses the same functions to label and lay out what it was sent. So a
// calendar date, a GSTR-1 section or an interest figure is worked out in ONE place.
//
// Pure ESM, no React, no DOM, no imports: the server tests import this file by relative path and the browser bundles it as
// written. Own-property checks are Object.prototype.hasOwnProperty.call (never Object.hasOwn: the ERP's browser baseline).
//
// Money is WHOLE PAISE, as everywhere in General Accounting's JS; a product with a rate or a ratio is worked out in BigInt and
// rounded half up to the paisa, so no amount ever passes through a float. Dates are 'YYYY-MM-DD' text.
//
// Nothing here knows a rate, a due day or a threshold of its own: each comes from a rule's params (ga_tax_rules, ACTIVE only,
// picked by gaRuleOn), and a function that needs a rule says so when it was given none.

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const pad = n => String(n).padStart(2, '0');
const DAY = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

// ── Dates and periods ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const gaIsDay = s => typeof s === 'string' && DAY.test(s) && gaDayOk(s);
function gaDayOk(s) {
  const [, y, m, d] = DAY.exec(s).map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= gaDaysIn(y, m);
}
export const gaDaysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
export const gaDayOf = (year, month, day) => `${year}-${pad(month)}-${pad(Math.min(day, gaDaysIn(year, month)))}`;
const ymd = s => s.split('-').map(Number);

// A month moved by n months: { year, month }.
export function gaAddMonths(year, month, n) {
  const index = year * 12 + (month - 1) + n;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

// Days between two days (b − a), whole days.
export function gaDaysBetween(a, b) {
  const [ay, am, ad] = ymd(a);
  const [by, bm, bd] = ymd(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}
export function gaAddDays(day, n) {
  const [y, m, d] = ymd(day);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// The Indian financial year (1 April – 31 March) of a day: { start: 2026, label: '2026-27' }.
export function gaFyOfDay(day) {
  const [y, m] = ymd(day);
  const start = m >= 4 ? y : y - 1;
  return { start, label: `${start}-${pad((start + 1) % 100)}` };
}
export const gaFyStart = label => (typeof label === 'string' && /^[0-9]{4}-[0-9]{2}$/.test(label) ? Number(label.slice(0, 4)) : null);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A financial year's quarter: Q1 April–June … Q4 January–March of the next calendar year.
const QUARTER_MONTHS = { 1: [4, 5, 6], 2: [7, 8, 9], 3: [10, 11, 12], 4: [1, 2, 3] };

// The period keys General Accounting uses: '2027-01' a month, '2026-27-Q4' a quarter of a financial year, '2026-27' a year.
export const gaMonthKey = day => day.slice(0, 7);
export function gaQuarterKeyOf(day) {
  const [, m] = ymd(day);
  const q = m >= 4 && m <= 6 ? 1 : m <= 9 && m >= 7 ? 2 : m >= 10 ? 3 : 4;
  return `${gaFyOfDay(day).label}-Q${q}`;
}

// What a period key covers: { kind: 'month' | 'quarter' | 'year', from, to, label, months: ['YYYY-MM', …] }, or null for a key that
// is none of the three.
export function gaPeriodOf(key) {
  if (typeof key !== 'string') return null;
  let m = /^([0-9]{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    return { kind: 'month', key, from: gaDayOf(year, month, 1), to: gaDayOf(year, month, 31), label: `${MONTHS[month - 1]} ${year}`, months: [key] };
  }
  m = /^([0-9]{4})-([0-9]{2})-Q([1-4])$/.exec(key);
  if (m && Number(m[2]) === (Number(m[1]) + 1) % 100) {
    const start = Number(m[1]);
    const q = Number(m[3]);
    const months = QUARTER_MONTHS[q].map(month => ({ year: q === 4 ? start + 1 : start, month }));
    const first = months[0];
    const last = months[2];
    return {
      kind: 'quarter', key, quarter: q, fy: `${m[1]}-${m[2]}`,
      from: gaDayOf(first.year, first.month, 1), to: gaDayOf(last.year, last.month, 31),
      label: `Q${q} ${m[1]}-${m[2]} (${SHORT[first.month - 1]}–${SHORT[last.month - 1]} ${last.year})`,
      months: months.map(x => `${x.year}-${pad(x.month)}`),
    };
  }
  m = /^([0-9]{4})-([0-9]{2})$/.exec(key);
  if (m && Number(m[2]) === (Number(m[1]) + 1) % 100) {
    const start = Number(m[1]);
    const months = [];
    for (let i = 0; i < 12; i += 1) { const x = gaAddMonths(start, 4, i); months.push(`${x.year}-${pad(x.month)}`); }
    return { kind: 'year', key, fy: key, from: `${start}-04-01`, to: `${start + 1}-03-31`, label: `FY ${key}`, months };
  }
  return null;
}
export const gaPeriodLabel = key => gaPeriodOf(key)?.label ?? key;

// 'DD-MM-YYYY' (the GST returns' JSON) and 'DD/MM/YYYY' (the IRP's and the e-way bill's).
export const gaDmy = (day, sep = '-') => (gaIsDay(day) ? `${day.slice(8, 10)}${sep}${day.slice(5, 7)}${sep}${day.slice(0, 4)}` : '');
// The other way, for files people bring in: 'DD-MM-YYYY', 'DD/MM/YYYY', 'DD.MM.YYYY', 'YYYY-MM-DD', or an Excel serial day. '' for
// anything else.
export function gaReadDay(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 80000) {
    const t = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  let m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(text);
  if (m) return gaIsDay(`${m[1]}-${m[2]}-${m[3]}`) ? `${m[1]}-${m[2]}-${m[3]}` : '';
  m = /^([0-9]{1,2})[-/.]([0-9]{1,2})[-/.]([0-9]{4})$/.exec(text);
  if (m) { const d = `${m[3]}-${pad(m[2])}-${pad(m[1])}`; return gaIsDay(d) ? d : ''; }
  m = /^([0-9]{1,2})[-/ ]([A-Za-z]{3})[-/ ]([0-9]{4})$/.exec(text);
  if (m) {
    const month = SHORT.findIndex(s => s.toLowerCase() === m[2].toLowerCase()) + 1;
    if (month > 0) { const d = `${m[3]}-${pad(month)}-${pad(m[1])}`; return gaIsDay(d) ? d : ''; }
  }
  return '';
}

// ── Money in paise ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

// num / den rounded half up, both BigInt, den > 0; a negative num rounds away from zero at the half, as a refund would.
function divHalfUp(num, den) {
  const neg = num < 0n;
  const n = neg ? -num : num;
  const whole = n / den;
  const out = (n % den) * 2n >= den ? whole + 1n : whole;
  return neg ? -out : out;
}
// A rate (a percentage, up to four decimals) as ten-thousandths: 1.5 → 15000. null for anything that is not one.
export function gaRateE4Of(rate) {
  const text = typeof rate === 'number' ? (Number.isFinite(rate) ? String(rate) : '') : typeof rate === 'string' ? rate.trim() : '';
  const m = /^([0-9]{1,3})(?:\.([0-9]{1,4}))?$/.exec(text);
  return m ? Number(m[1]) * 10000 + Number((m[2] ?? '').padEnd(4, '0')) : null;
}
// paise × rate% (half up to the paisa).
export function gaPercentOf(paise, rate) {
  const e4 = gaRateE4Of(rate);
  if (e4 == null || !Number.isSafeInteger(paise)) return null;
  return Number(divHalfUp(BigInt(paise) * BigInt(e4), 1000000n));
}
// paise × a / b (half up), for the ratio workings; null when b is zero.
export function gaRatioOf(paise, a, b) {
  if (!Number.isSafeInteger(paise) || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b === 0) return null;
  const den = BigInt(b);
  return Number(divHalfUp(BigInt(paise) * BigInt(a) * (den < 0n ? -1n : 1n), den < 0n ? -den : den));
}
// Paise as the rupees a JSON file carries: 123456 → 1234.56 (a number; the text it prints as is exact).
export const gaRupees = paise => Number(`${paise < 0 ? '-' : ''}${Math.floor(Math.abs(paise) / 100)}.${pad(Math.abs(paise) % 100)}`);
// Rupees read from a file (a number, or text with commas) to paise; null when it is not an amount.
export function gaPaiseFromFile(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) + 0 : null;
  const text = String(value).replace(/[₹,\s]/g, '');
  if (!/^-?[0-9]+(\.[0-9]+)?$/.test(text)) return null;
  return Math.round(Number(text) * 100) + 0;
}

// ── Rules ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The rule in force for a key on a day, from a list of active rules: the highest version whose window holds the day (as
// ga-tax.js gaActiveRule, which the server uses; this one is for the code that runs in both places).
export function gaRuleOn(rules, ruleKey, day) {
  const inForce = (Array.isArray(rules) ? rules : []).filter(r => r && r.rule_key === ruleKey && (r.status === undefined || r.status === 'active')
    && typeof r.effective_from === 'string' && r.effective_from <= day && (r.effective_to == null || r.effective_to >= day));
  inForce.sort((a, b) => (b.version ?? 0) - (a.version ?? 0) || (b.id ?? 0) - (a.id ?? 0));
  return inForce[0] ?? null;
}

// Whether two windows [from, to] (to null = open) share a day.
export function gaWindowsOverlap(a, b) {
  const aTo = a.effective_to ?? '9999-12-31';
  const bTo = b.effective_to ?? '9999-12-31';
  return a.effective_from <= bTo && b.effective_from <= aTo;
}

// The GST rate rule for an HSN code on a day: the active gst_rate rule whose hsn_prefixes hold the longest prefix of the code.
export function gaGstRateRuleFor(rules, hsn, day) {
  const code = String(hsn ?? '').replace(/\s+/g, '');
  if (!/^[0-9]{2,8}$/.test(code)) return null;
  let best = null;
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || r.area !== 'gst_rate' || (r.status !== undefined && r.status !== 'active')) continue;
    if (!(r.effective_from <= day && (r.effective_to == null || r.effective_to >= day))) continue;
    const prefixes = Array.isArray(r.params?.hsn_prefixes) ? r.params.hsn_prefixes : [];
    for (const p of prefixes) {
      if (typeof p === 'string' && code.startsWith(p) && (!best || p.length > best.len || (p.length === best.len && (r.version ?? 0) > (best.rule.version ?? 0)))) {
        best = { rule: r, len: p.length };
      }
    }
  }
  return best ? best.rule : null;
}

export const GA_RULE_AREAS = Object.freeze({
  gst_rate: 'GST rates', gst_supply: 'GST supply', gst_return: 'GST returns', einvoice: 'e-Invoice', ewaybill: 'e-Way bill', itc: 'Input tax credit',
  tds_rate: 'TDS rates', tds_return: 'TDS returns', tds_deposit: 'TDS deposit', tcs_rate: 'TCS', calendar: 'Calendar', other: 'Other',
});
export const GA_RULE_STATUSES = Object.freeze({ proposed: 'Proposed', active: 'Active', rejected: 'Rejected', retired: 'Retired' });
export const GA_CONFIDENCE = Object.freeze({
  verified: 'Verified — official source', needs_professional_confirmation: 'Needs professional confirmation',
});
export const gaAreaLabel = area => (has(GA_RULE_AREAS, area) ? GA_RULE_AREAS[area] : area);

// ── The compliance calendar ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_ITEM_STATUSES = Object.freeze({
  upcoming: 'Upcoming', in_preparation: 'In preparation', prepared: 'Prepared', filed_outside: 'Filed outside (recorded)',
  filed_confirmed: 'Filed — confirmed by integration', not_applicable: 'Not applicable',
});
// The moves a person makes on an item (filed_confirmed is never one: only a configured integration confirms a filing).
export const GA_ITEM_MOVES = Object.freeze({
  upcoming: ['in_preparation', 'prepared', 'not_applicable'],
  in_preparation: ['upcoming', 'prepared', 'not_applicable'],
  prepared: ['in_preparation', 'upcoming', 'not_applicable'],
  filed_outside: ['prepared'],
  not_applicable: ['upcoming'],
  filed_confirmed: [],
});
export const gaCanMoveItem = (from, to) => has(GA_ITEM_MOVES, from) && GA_ITEM_MOVES[from].includes(to);

// "Recorded by <name> — not confirmed by an integration": what a filing recorded by a person always says, wherever it is shown.
export function gaFiledText(item) {
  if (!item) return '';
  if (item.status === 'filed_confirmed') return `Confirmed by ${item.confirmed_by_integration}`;
  if (item.status !== 'filed_outside') return '';
  return `Recorded by ${item.filed_recorded_by || 'someone'} — not confirmed by an integration`;
}

// Whether an item is overdue on `today`: due before it, and not filed or set aside.
export const gaItemOverdue = (item, today) => ['upcoming', 'in_preparation', 'prepared'].includes(item.status) && item.due_on < today;

// The items the calendar should hold between `from` and `to` (by due date), from the ACTIVE rules whose params name a `return`
// and the book's tax profile (see ga-tax-rules-seed.js for the params' shape). Answers { items, notes }:
//   items  [{ kind, period_key, title, due_on, rule_key, rule_id }] in due-date order, one per (kind, period_key)
//   notes  [{ code, message }] what kept something off the calendar (a filing frequency to confirm, a state the rule has no day for…)
// profile: { gstin, state_code, gst_filing: 'monthly' | 'qrmp' | 'unknown', tds_deductor: 'yes' | 'no' | 'unknown' }. A rule is
// taken as in force on the last day of the period it covers.
export function gaCalendarItems({ rules = [], profile = {}, from, to } = {}) {
  const items = [];
  const notes = [];
  const note = (code, message) => { if (!notes.some(n => n.code === code)) notes.push({ code, message }); };
  const calendarRules = (Array.isArray(rules) ? rules : []).filter(r => r && r.params && typeof r.params.return === 'string');
  const keys = [...new Set(calendarRules.map(r => r.rule_key))].sort();
  const gstOn = Boolean(profile.gstin);
  const filing = profile.gst_filing;
  const tdsOn = profile.tds_deductor === 'yes';
  if (!gstOn) note('no_gstin', 'The tax profile has no GSTIN, so no GST return is on the calendar. Add it in Tax profile.');
  else if (filing !== 'monthly' && filing !== 'qrmp') note('filing_unknown', 'The GST filing frequency is To confirm, so no GST return is on the calendar. Set it in Tax profile.');
  if (profile.tds_deductor !== 'yes') {
    note('tds_off', profile.tds_deductor === 'no'
      ? 'The tax profile says this book does not deduct TDS, so no TDS or TCS deposit, statement or certificate is on the calendar.'
      : 'Whether this book deducts TDS is To confirm, so no TDS or TCS deposit, statement or certificate is on the calendar. Set it in Tax profile.');
  }
  // The months, quarters and years whose due dates may fall in [from, to]: from a year before `from` to `to`.
  const [fy, fm] = ymd(from);
  const months = [];
  for (let i = -14; ; i += 1) {
    const x = gaAddMonths(fy, fm, i);
    const key = `${x.year}-${pad(x.month)}`;
    if (`${key}-01` > to) break;
    months.push(key);
  }
  const quarters = [...new Set(months.map(k => gaQuarterKeyOf(`${k}-01`)))];
  const years = [...new Set(months.map(k => gaFyOfDay(`${k}-01`).label))];
  const add = (rule, kind, periodKey, dueOn, title) => {
    if (dueOn < from || dueOn > to) return;
    if (items.some(i => i.kind === kind && i.period_key === periodKey)) return;
    items.push({ kind, period_key: periodKey, title, due_on: dueOn, rule_key: rule.rule_key, rule_id: rule.id ?? null });
  };
  const monthDue = (periodKey, day, offset = 1) => {
    const [y, m] = ymd(`${periodKey}-01`);
    const x = gaAddMonths(y, m, offset);
    return gaDayOf(x.year, x.month, day);
  };
  for (const ruleKey of keys) {
    const ruleFor = periodTo => gaRuleOn(calendarRules, ruleKey, periodTo);
    for (const periodKey of months) {
      const p = gaPeriodOf(periodKey);
      const rule = ruleFor(p.to);
      if (!rule) continue;
      const c = rule.params;
      const needsOk = c.needs === 'gst' ? gstOn && (filing === 'monthly' || filing === 'qrmp') : c.needs === 'tds' ? tdsOn : true;
      if (!needsOk) continue;
      if (c.frequency === 'monthly' && Number.isInteger(c.monthly?.due_day)) {
        const march = /^[0-9]{4}-03$/.test(periodKey) && typeof c.march_due === 'string' && /^[0-9]{2}-[0-9]{2}$/.test(c.march_due);
        const due = march ? `${periodKey.slice(0, 4)}-${c.march_due}` : monthDue(periodKey, c.monthly.due_day);
        add(rule, c.return, periodKey, due, `${c.return} for ${p.label}`);
      } else if (c.frequency === 'by_filing' && filing === 'monthly' && Number.isInteger(c.monthly?.due_day)) {
        add(rule, c.return, periodKey, monthDue(periodKey, c.monthly.due_day), `${c.return} for ${p.label}`);
      } else if (c.frequency === 'by_filing' && filing === 'qrmp' && c.qrmp_payment && Number.isInteger(c.qrmp_payment.due_day)) {
        // Under QRMP, the first two months of a quarter carry a payment (PMT-06), and the quarter carries the return (below).
        const q = gaPeriodOf(gaQuarterKeyOf(p.from));
        if (q.months.indexOf(periodKey) < 2) {
          add(rule, c.qrmp_payment.return, periodKey, monthDue(periodKey, c.qrmp_payment.due_day), `${c.qrmp_payment.return} (tax for ${p.label}, QRMP)`);
        }
      }
    }
    for (const periodKey of quarters) {
      const p = gaPeriodOf(periodKey);
      const rule = ruleFor(p.to);
      if (!rule) continue;
      const c = rule.params;
      const lastMonth = p.months[2];
      if (c.frequency === 'quarterly') {
        const needsOk = c.needs === 'gst' ? gstOn : c.needs === 'tds' ? tdsOn : true;
        if (!needsOk) continue;
        const mmdd = c.quarterly?.due?.[`Q${p.quarter}`];
        if (typeof mmdd !== 'string' || !/^[0-9]{2}-[0-9]{2}$/.test(mmdd)) continue;
        const start = gaFyStart(p.fy);
        const year = p.quarter === 4 || Number(mmdd.slice(0, 2)) <= 3 ? start + 1 : start;
        add(rule, c.return, periodKey, `${year}-${mmdd}`, `${c.return} for ${p.label}`);
      } else if (c.frequency === 'by_filing' && gstOn && filing === 'qrmp') {
        let day = Number.isInteger(c.qrmp?.due_day) ? c.qrmp.due_day : null;
        if (day == null && c.qrmp?.qrmp_due_day_by_state) {
          const state = profile.state_code;
          day = state && has(c.qrmp.qrmp_due_day_by_state, state) ? c.qrmp.qrmp_due_day_by_state[state] : null;
          if (day == null) {
            note(`qrmp_state_${rule.rule_key}`, `${c.return} under QRMP: the rule gives no due day for state ${state || '(none set)'}. `
              + 'Set the state in Tax profile, or confirm the day with the CA.');
            continue;
          }
        }
        if (!Number.isInteger(day)) continue;
        add(rule, c.return, periodKey, monthDue(lastMonth, day), `${c.return} for ${p.label} (QRMP)`);
      }
    }
    for (const fyLabel of years) {
      const p = gaPeriodOf(fyLabel);
      const rule = ruleFor(p.to);
      if (!rule) continue;
      const c = rule.params;
      if (c.frequency !== 'annual' || typeof c.annual?.due !== 'string') continue;
      const needsOk = c.needs === 'gst' ? gstOn : c.needs === 'tds' ? tdsOn : true;
      if (!needsOk) continue;
      add(rule, c.return, fyLabel, `${gaFyStart(fyLabel) + 1}-${c.annual.due}`, `${c.return} for FY ${fyLabel}`);
    }
  }
  items.sort((a, b) => (a.due_on < b.due_on ? -1 : a.due_on > b.due_on ? 1 : a.kind.localeCompare(b.kind)));
  return { items, notes };
}

// ── Documents and identities ─────────────────────────────────────────────────────────────────────────────────────────────────────

// A document number as two lists are matched on: capitals, letters and digits only, leading zeros of its last run of digits
// dropped ('INV/0012' and 'inv-12' are one document). '' for none.
export function gaDocKey(no) {
  const text = String(no ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  return text.replace(/(^|[^0-9])0+([0-9]+)$/, '$1$2');
}

// Who made a voucher, by its source_type: the ERP (an adapter's '<module>.<document>', 'sales.invoice', 'sales.receipt': the server's
// ga-sources) or an import ('tally', 'sheet': ga-migration.js) made it outside; anything else — keyed by hand (no source_type), or one of
// General Accounting's own workings, each a single word ('recurring', 'assets', 'pdc', 'yearend', …) — was made here.
export const GA_IMPORT_SOURCES = Object.freeze(['tally', 'sheet']);
export const gaMadeOutside = sourceType => typeof sourceType === 'string'
  && (/^[a-z][a-z0-9_-]*\.[a-z0-9_.-]+$/.test(sourceType) || GA_IMPORT_SOURCES.includes(sourceType));

// The number a document carries as it was issued — the one GSTR-1, its documents-issued table, the IRP and the e-way bill system are
// told (design 2026-11-21, "Settled after the design check"): a voucher the ERP or an import made reports its `reference`, which holds
// the ERP's or Tally's own invoice number (the one on the paper the buyer holds); an invoice made here reports its voucher number, whatever
// its reference says (a buyer's order number, say). A voucher made outside with no reference reports its voucher number too.
export function gaDocNoOf(voucher) {
  const ref = typeof voucher?.reference === 'string' ? voucher.reference.trim() : '';
  if (ref && gaMadeOutside(voucher?.source_type)) return ref;
  return voucher?.number == null ? '' : String(voucher.number);
}
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAN_SHAPE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
export const gaLooksGstin = v => typeof v === 'string' && GSTIN_SHAPE.test(v.trim().toUpperCase());
export const gaLooksPan = v => typeof v === 'string' && PAN_SHAPE.test(v.trim().toUpperCase());
export const gaLooksTan = v => typeof v === 'string' && TAN_SHAPE.test(v.trim().toUpperCase());
// What a PAN's 4th letter says its holder is (as ga-tax-in.js gaDeducteeKind).
export function gaKindOfPan(pan) {
  if (!gaLooksPan(pan)) return null;
  const letter = pan.trim().toUpperCase()[3];
  return letter === 'P' || letter === 'H' ? 'individual_huf' : letter === 'C' ? 'company' : letter === 'F' ? 'firm' : 'other';
}
export const gaIsService = hsn => /^99/.test(String(hsn ?? ''));

// ── GSTR-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// How a voucher type reads in a GST return: an invoice, a credit note (C) or a debit note (D), and the sign it takes in a sum.
export function gaGstDocOf(voucherType) {
  if (voucherType === 'credit_note') return { doc: 'note', note: 'C', sign: -1 };
  if (voucherType === 'debit_note') return { doc: 'note', note: 'D', sign: 1 };
  return { doc: 'invoice', note: null, sign: 1 };
}
// The sign of an INWARD tax row in a sum of credit: a purchase (or a journal) adds it; our debit note to a vendor (a purchase
// return) and a vendor's credit note entered as a credit note take it away. (Tax rows carry positive figures; the voucher type
// says which way they count.)
export const gaInwardSign = voucherType => (voucherType === 'credit_note' || voucherType === 'debit_note' ? -1 : 1);
const TAX_HEADS = ['taxable_value_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise'];
// A sum of the five tax heads, which also keeps the vouchers behind it (voucher_ids), so every figure on a return can drill to its
// entries.
export const gaZeroHeads = () => ({ taxable_value_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, voucher_ids: [] });
const zeroHeads = gaZeroHeads;
function keepIds(into, row) {
  if (!Array.isArray(into.voucher_ids)) return;
  const ids = row.voucher_id != null ? [row.voucher_id] : Array.isArray(row.voucher_ids) ? row.voucher_ids : [];
  for (const id of ids) if (!into.voucher_ids.includes(id)) into.voucher_ids.push(id);
}
export const gaAddHeads = (into, row, sign = 1) => { for (const h of TAX_HEADS) into[h] += sign * (row[h] || 0); keepIds(into, row); return into; };
const addHeads = gaAddHeads;
const rateText = r => (r == null || r === '' ? null : Number(r));

// Which side of an advance an outward GST row is on (GSTR-1 Table 11; GST tutorial, "Creation of Outward Supplies Return in
// GSTR-1", tutorial.gst.gov.in/contextualhelp/Einv/Creation_of_Outward_Supplies_Return_in_GSTR-1.htm, read 2026-11-20):
//   'received'  tax on an advance received for which no invoice is issued in the period (11A(1) intra-State, 11A(2)
//               inter-State): an outward GST row on a RECEIPT voucher (Receivables books GST on an advance for services that
//               way), or one whose section code says 'advance' or '11A';
//   'adjusted'  an earlier advance's tax set against this period's invoices (11B(1), 11B(2)): section code 'advance_adjustment'
//               (or '11B'), its figures positive like every tax row's, and taken away from the liability;
//   null        a supply, for the invoice and note tables.
// Neither kind of advance is a supply: no B2B, B2CL, B2CS, notes, HSN summary, e-invoice or e-way bill.
export function gaAdvanceOf(row) {
  const code = typeof row?.section_code === 'string' ? row.section_code.trim().toLowerCase().replace(/[\s()]/g, '') : '';
  if (/^(advance_?adjust(ment|ed)?|11b[12]?)$/.test(code)) return 'adjusted';
  if (/^(advance|11a[12]?)$/.test(code) || row?.voucher_type === 'receipt') return 'received';
  return null;
}

// The outward tax rows of a period arranged as GSTR-1's sections. `rows` are the outward GST tax rows of the period's posted,
// unreversed vouchers, each with its voucher: { voucher_id, voucher_type, number, source_type, reference, voucher_date, total_paise,
// party_name, party_gstin, place_of_supply, supply_type, section_code, hsn_sac, description, rate, reverse_charge, uqc,
// taxable_value_paise, igst_paise, cgst_paise, sgst_paise, cess_paise }. A document keeps its voucher's `number` (the screen opens the
// voucher by it, and a problem names it) and its `doc_no`, the number as issued (gaDocNoOf), which the JSON reports. `bookState` is the
// supplier's state code; `b2clOver` the invoice value (in
// rupees, from the active GSTR-1 rule) above which an inter-State invoice to an unregistered buyer is reported on its own. `docs`
// the document series (gaDocSeries).
//
// Each ROW is placed by itself, by its own supply type, place of supply and the buyer's registration: an invoice with a taxable
// line and an exempt one puts the first in B2B (or B2CL, B2CS) and the second in Table 8; a document is one voucher's rows within
// one table. An invoice's value is the whole voucher's, whichever table a row lands in. Advances (gaAdvanceOf) go to Table 11 only.
// Answers { b2b, b2cl, b2cs, cdnr, cdnur, exp, nil, at (11A), txpd (11B), hsn_b2b, hsn_b2c, docs, totals, problems }; totals is
// the liability: invoices, plus debit and less credit notes, plus tax on advances received, less advances adjusted.
export function gaGstr1({ rows = [], docs = [], bookState = null, b2clOver = null } = {}) {
  const problems = [];
  const say = (code, r, message) => problems.push({ code, voucher_id: r.voucher_id, number: r.number, message });
  const tables = { b2b: new Map(), b2cl: new Map(), exp: new Map(), cdnr: new Map(), cdnur: new Map() };
  const b2csMap = new Map();
  const nilMap = new Map();
  const advMaps = { received: new Map(), adjusted: new Map() };
  const hsnMaps = { b2b: new Map(), b2c: new Map() };
  const noLine = new Set();      // the entries whose goods rows have no bill-form line, and so no quantity (Table 12)
  const thresholdPaise = Number.isFinite(b2clOver) ? b2clOver * 100 : null;
  if (thresholdPaise == null) problems.push({ code: 'no_rule', message: 'No active GSTR-1 rule gives the B2CL limit: B2CL is left empty and every unregistered sale counts as B2CS.' });
  const large = r => thresholdPaise != null && (r.total_paise ?? 0) > thresholdPaise;

  for (const r of rows) {
    const kind = gaGstDocOf(r.voucher_type);
    const gstin = r.party_gstin || null;
    const pos = r.place_of_supply || null;
    const inter = pos && bookState ? pos !== bookState : Boolean(r.igst_paise);
    const rate = rateText(r.rate);
    if (!pos) say('no_pos', r, `${r.number}: no place of supply.`);
    if (r.rate == null) say('no_rate', r, `${r.number}: a line has no GST rate.`);
    if (gstin && !gaLooksGstin(gstin)) say('bad_gstin', r, `${r.number}: ${gstin} is not a GSTIN.`);
    const advance = gaAdvanceOf(r);
    if (advance) { b2csAdd(advMaps[advance], { inter, pos, rate }, r, 1, false); continue; }
    if (!r.hsn_sac) say('no_hsn', r, `${r.number}: a line has no HSN/SAC.`);
    const supply = r.supply_type || (gstin ? 'b2b' : 'b2c');
    // HSN summary: every outward row of a supply, net of notes, split by whether the buyer is registered (Table 12's two tabs).
    const tab = gstin && supply !== 'export' ? 'b2b' : 'b2c';
    const hKey = `${r.hsn_sac || ''}|${rate}|${r.uqc || ''}`;
    if (!hsnMaps[tab].has(hKey)) hsnMaps[tab].set(hKey, { hsn_sac: r.hsn_sac || '', description: r.description || '', uqc: r.uqc || 'NOS', rate, qty_e3: 0, ...zeroHeads() });
    addHeads(hsnMaps[tab].get(hKey), r, kind.sign);
    // its quantity is its line row's (own invoicing), signed as its document: a credit note takes it away
    hsnMaps[tab].get(hKey).qty_e3 += kind.sign * (Number.isFinite(r.qty_e3) ? r.qty_e3 : 0);
    if (r.has_row === false && r.hsn_sac && !gaIsService(r.hsn_sac)) noLine.add(r.voucher_id);
    if (supply === 'nil' || supply === 'exempt' || supply === 'non_gst') {
      const nKey = `${inter ? 'INTER' : 'INTRA'}|${gstin ? 'REG' : 'UNREG'}`;
      if (!nilMap.has(nKey)) nilMap.set(nKey, { supply: inter ? 'Inter-State' : 'Intra-State', recipient: gstin ? 'Registered' : 'Unregistered', nil_paise: 0, exempt_paise: 0, non_gst_paise: 0, voucher_ids: [] });
      const n = nilMap.get(nKey);
      n[supply === 'nil' ? 'nil_paise' : supply === 'exempt' ? 'exempt_paise' : 'non_gst_paise'] += kind.sign * (r.taxable_value_paise || 0);
      keepIds(n, r);
      continue;
    }
    const at = { inter, pos, rate, gstin, supply };
    if (supply === 'export') { docAdd(tables.exp, r, at, { note: kind.note }); continue; }
    if (kind.doc === 'note') {
      if (gstin) docAdd(tables.cdnr, r, at, { note_type: kind.note });
      else if (inter && large(r)) docAdd(tables.cdnur, r, at, { note_type: kind.note });
      else b2csAdd(b2csMap, at, r, kind.sign);
      continue;
    }
    if (gstin) docAdd(tables.b2b, r, at, {});
    else if (inter && large(r)) docAdd(tables.b2cl, r, at, {});
    else b2csAdd(b2csMap, at, r, 1);
  }

  const finish = (map, more = () => ({})) => [...map.values()].map(d => {
    const { places, supplies, items, ...doc } = d;
    if (places.length > 1) say('mixed_pos', d, `${d.number}: its lines have different places of supply (${places.join(', ')}); a GSTR-1 document has one.`);
    return { ...doc, items: [...items.values()], ...more(d, supplies) };
  });
  const b2b = finish(tables.b2b, (d, supplies) => {
    if (supplies.includes('sez') && supplies.length > 1) say('mixed_sez', d, `${d.number}: SEZ and other lines on one invoice; GSTR-1 gives an invoice one type.`);
    return { invoice_type: supplies.includes('sez') ? (d.igst_paise > 0 ? 'SEZ with payment' : 'SEZ without payment') : 'Regular' };
  });
  const b2cl = finish(tables.b2cl);
  const exp = finish(tables.exp, d => ({ with_tax: d.igst_paise > 0 }));
  const cdnr = finish(tables.cdnr);
  const cdnur = finish(tables.cdnur);
  // The portal knows a document by its number (an invoice's among the invoices, a note's among the notes): two of the period under one
  // number is said, by the later voucher, naming the first — the portal would keep one of them.
  for (const list of [[...b2b, ...b2cl, ...exp.filter(d => !d.note)], [...cdnr, ...cdnur, ...exp.filter(d => d.note)]]) {
    const seen = new Map();
    for (const d of list) {
      const k = String(d.doc_no ?? '').trim().toUpperCase();
      if (!k) continue;
      const first = seen.get(k);
      if (first && first.voucher_id !== d.voucher_id) {
        say('dup_doc_no', d, `${d.doc_no}: two documents of the period carry this number (vouchers ${first.number} and ${d.number}); the portal keeps one document a number.`);
      } else if (!first) seen.set(k, d);
    }
  }
  const byPlaceRate = (a, b) => (a.place_of_supply || '').localeCompare(b.place_of_supply || '') || (a.rate ?? 0) - (b.rate ?? 0);
  const b2cs = [...b2csMap.values()].sort(byPlaceRate);
  const at = [...advMaps.received.values()].sort(byPlaceRate);
  const txpd = [...advMaps.adjusted.values()].sort(byPlaceRate);
  const hsn = tab => [...hsnMaps[tab].values()].map(h => ({ ...h, qty: h.qty_e3 / 1000 }))
    .sort((a, b) => a.hsn_sac.localeCompare(b.hsn_sac) || (a.rate ?? 0) - (b.rate ?? 0));
  if (noLine.size) {
    const n = noLine.size;
    problems.push({ code: 'hsn_qty', voucher_ids: [...noLine].sort((a, b) => a - b), message: `${n} ${n === 1 ? 'entry has' : 'entries have'} no item lines in General `
      + `Accounting (made before own invoicing, or imported): fill ${n === 1 ? 'its' : 'their'} quantities in the HSN summary from ${n === 1 ? 'that invoice' : 'those invoices'} `
      + 'before uploading.' });
  }
  const totals = zeroHeads();
  for (const d of [...b2b, ...b2cl]) addHeads(totals, d);
  for (const d of exp) addHeads(totals, d, d.note === 'C' ? -1 : 1);
  for (const n of [...cdnr, ...cdnur]) addHeads(totals, n, n.note_type === 'C' ? -1 : 1);
  for (const s of b2cs) addHeads(totals, s);
  for (const a of at) addHeads(totals, a);
  for (const a of txpd) addHeads(totals, a, -1);
  return {
    b2b, b2cl, b2cs, cdnr, cdnur, exp, nil: [...nilMap.values()], at, txpd, hsn_b2b: hsn('b2b'), hsn_b2c: hsn('b2c'), docs, totals,
    problems: dedupeProblems(problems),
  };
}
// One voucher's rows within one table, as a document: its rows' heads, and its items by rate.
function docAdd(map, r, { inter, pos, rate, gstin, supply }, extra) {
  if (!map.has(r.voucher_id)) {
    map.set(r.voucher_id, {
      voucher_id: r.voucher_id, number: r.number, doc_no: gaDocNoOf(r), date: r.voucher_date, value_paise: r.total_paise ?? 0, party_name: r.party_name || '', gstin,
      place_of_supply: pos, reverse_charge: false, inter_state: inter, supply_type: supply, ...zeroHeads(), ...extra,
      places: [], supplies: [], items: new Map(),
    });
  }
  const d = map.get(r.voucher_id);
  if (r.reverse_charge) d.reverse_charge = true;
  if (pos && !d.places.includes(pos)) d.places.push(pos);
  if (!d.supplies.includes(supply)) d.supplies.push(supply);
  const key = String(rate);
  if (!d.items.has(key)) d.items.set(key, { rate, ...zeroHeads() });
  addHeads(d.items.get(key), r);
  addHeads(d, r);
}
// A consolidated figure by inter- or intra-State, place of supply and rate (B2CS, and the two advance tables), keeping its vouchers.
function b2csAdd(map, { inter, pos, rate }, heads, sign, withType = true) {
  const key = `${inter ? 'INTER' : 'INTRA'}|${pos || ''}|${rate}`;
  if (!map.has(key)) map.set(key, { supply: inter ? 'INTER' : 'INTRA', place_of_supply: pos, rate, ...(withType ? { type: 'OE' } : {}), ...zeroHeads() });
  addHeads(map.get(key), heads, sign);
}
function dedupeProblems(list) {
  const seen = new Set();
  return list.filter(p => { const k = `${p.code}|${p.voucher_id ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// The document series of a period (GSTR-1 Table 13): documents grouped by their number as issued (gaDocNoOf: the ERP's or Tally's
// for what they made, the voucher number for what was made here) less its last run of digits. `vouchers` [{ voucher_type, number,
// source_type, reference, reversed }]: a reversed voucher counts as a cancelled document. A receipt is listed when it carries GST on an
// advance: the receipt voucher issued for it (CGST Act s.31(3)(d)).
export function gaDocSeries(vouchers = []) {
  const NAMES = { sales: 'Invoices for outward supply', credit_note: 'Credit Note', debit_note: 'Debit Note', receipt: 'Receipt voucher' };
  const groups = new Map();
  for (const v of vouchers) {
    const no = gaDocNoOf(v);
    if (!no || !has(NAMES, v.voucher_type)) continue;
    const m = /^(.*?)([0-9]+)$/.exec(no);
    const series = m ? m[1] : no;
    const seq = m ? Number(m[2]) : 0;
    const key = `${v.voucher_type}|${series}`;
    if (!groups.has(key)) groups.set(key, { doc_type: NAMES[v.voucher_type], series, from: no, to: no, from_seq: seq, to_seq: seq, total: 0, cancelled: 0 });
    const g = groups.get(key);
    g.total += 1;
    if (v.reversed) g.cancelled += 1;
    if (seq < g.from_seq) { g.from_seq = seq; g.from = no; }
    if (seq > g.to_seq) { g.to_seq = seq; g.to = no; }
  }
  return [...groups.values()].map(g => ({ doc_type: g.doc_type, series: g.series, from: g.from, to: g.to, total: g.total, cancelled: g.cancelled, net_issued: g.total - g.cancelled }))
    .sort((a, b) => a.doc_type.localeCompare(b.doc_type) || a.series.localeCompare(b.series));
}

const itmDet = it => ({
  txval: gaRupees(it.taxable_value_paise), rt: it.rate ?? 0, iamt: gaRupees(it.igst_paise), camt: gaRupees(it.cgst_paise),
  samt: gaRupees(it.sgst_paise), csamt: gaRupees(it.cess_paise),
});
const itms = items => items.map((it, i) => ({ num: i + 1, itm_det: itmDet(it) }));

// GSTR-1 as JSON in the shape of the GST portal's returns offline tool — FORMAT TO CONFIRM: the official schema (the "Save GSTR1"
// payload on the GST developer portal) could not be read in this build, so the file is labelled as such and must be checked against
// it, or the Excel used instead. `gstin` the book's, `periodKey` a month or a quarter ('fp' is its last month, MMYYYY). A document is
// reported by its number as issued (its doc_no, gaDocNoOf), never by a voucher number the buyer has never seen.
export function gaGstr1Json({ gstin, periodKey, sections }) {
  const p = gaPeriodOf(periodKey);
  const last = p ? p.months[p.months.length - 1] : '';
  const fp = last ? `${last.slice(5, 7)}${last.slice(0, 4)}` : '';
  const byCtin = list => {
    const m = new Map();
    for (const d of list) { if (!m.has(d.gstin)) m.set(d.gstin, []); m.get(d.gstin).push(d); }
    return [...m.entries()];
  };
  const out = { gstin, fp, format_note: 'FORMAT TO CONFIRM against the GST portal\'s published GSTR-1 schema before upload. Prepared by General Accounting — upload and filing are done on the government portal.' };
  const noOf = d => d.doc_no || d.number;
  out.b2b = byCtin(sections.b2b).map(([ctin, list]) => ({ ctin, inv: list.map(d => ({
    inum: noOf(d), idt: gaDmy(d.date), val: gaRupees(d.value_paise), pos: d.place_of_supply, rchrg: d.reverse_charge ? 'Y' : 'N',
    inv_typ: d.invoice_type === 'Regular' ? 'R' : d.invoice_type === 'SEZ with payment' ? 'SEWP' : 'SEWOP', itms: itms(d.items),
  })) }));
  const byPos = new Map();
  for (const d of sections.b2cl) { if (!byPos.has(d.place_of_supply)) byPos.set(d.place_of_supply, []); byPos.get(d.place_of_supply).push(d); }
  out.b2cl = [...byPos.entries()].map(([pos, list]) => ({ pos, inv: list.map(d => ({ inum: noOf(d), idt: gaDmy(d.date), val: gaRupees(d.value_paise), itms: itms(d.items) })) }));
  out.b2cs = sections.b2cs.map(s => ({
    sply_ty: s.supply, pos: s.place_of_supply, typ: s.type, rt: s.rate ?? 0, txval: gaRupees(s.taxable_value_paise),
    iamt: gaRupees(s.igst_paise), camt: gaRupees(s.cgst_paise), samt: gaRupees(s.sgst_paise), csamt: gaRupees(s.cess_paise),
  }));
  // Table 11: advances received (11A, 'at') and adjusted (11B, 'txpd'), by place of supply and rate. ad_amt is the advance less
  // its tax, so the tool's tax at the rate is the books' — whether the tool's "Gross Advance Received" wants that figure or the
  // advance with its tax is to CONFIRM with the CA.
  const advances = list => {
    const m = new Map();
    for (const a of list ?? []) {
      const k = `${a.place_of_supply}|${a.supply}`;
      if (!m.has(k)) m.set(k, { pos: a.place_of_supply, sply_ty: a.supply, itms: [] });
      m.get(k).itms.push({ rt: a.rate ?? 0, ad_amt: gaRupees(a.taxable_value_paise), iamt: gaRupees(a.igst_paise), camt: gaRupees(a.cgst_paise),
        samt: gaRupees(a.sgst_paise), csamt: gaRupees(a.cess_paise) });
    }
    return [...m.values()];
  };
  out.at = advances(sections.at);
  out.txpd = advances(sections.txpd);
  out.cdnr = byCtin(sections.cdnr).map(([ctin, list]) => ({ ctin, nt: list.map(n => ({
    ntty: n.note_type, nt_num: noOf(n), nt_dt: gaDmy(n.date), val: gaRupees(n.value_paise), pos: n.place_of_supply,
    rchrg: n.reverse_charge ? 'Y' : 'N', inv_typ: 'R', itms: itms(n.items),
  })) }));
  // Table 6A, exports: the invoices (gaGstr1's `exp` holds the notes on exports too, which go in 9B below) grouped by whether IGST was paid
  // (WPAY) or the export went under bond or LUT (WOPAY), each item flat. The shipping bill's port, number and date only when the document
  // carries them (`shipping_bill`): General Accounting holds none today, and none is made up.
  const expTypes = new Map();
  for (const d of (sections.exp ?? []).filter(x => !x.note)) {
    const typ = d.with_tax ? 'WPAY' : 'WOPAY';
    if (!expTypes.has(typ)) expTypes.set(typ, []);
    expTypes.get(typ).push(d);
  }
  const shippingBill = sb => (sb && typeof sb === 'object' ? {
    ...(sb.port_code ? { sbpcode: String(sb.port_code) } : {}), ...(sb.number ? { sbnum: String(sb.number) } : {}), ...(gaIsDay(sb.date) ? { sbdt: gaDmy(sb.date) } : {}),
  } : {});
  out.exp = [...expTypes.entries()].map(([exp_typ, list]) => ({ exp_typ, inv: list.map(d => ({
    inum: noOf(d), idt: gaDmy(d.date), val: gaRupees(d.value_paise), ...shippingBill(d.shipping_bill),
    itms: d.items.map(it => ({ txval: gaRupees(it.taxable_value_paise), rt: it.rate ?? 0, iamt: gaRupees(it.igst_paise), csamt: gaRupees(it.cess_paise) })),
  })) }));
  // Table 9B, credit and debit notes to unregistered buyers: against an inter-State invoice above the B2CL limit (B2CL, with its place of
  // supply), and the notes on exports (EXPWP with IGST, EXPWOP without), one list of notes.
  const nurItems = items => items.map((it, i) => ({
    num: i + 1, itm_det: { rt: it.rate ?? 0, txval: gaRupees(it.taxable_value_paise), iamt: gaRupees(it.igst_paise), csamt: gaRupees(it.cess_paise) },
  }));
  out.cdnur = [
    ...(sections.cdnur ?? []).map(n => ({
      typ: 'B2CL', ntty: n.note_type, nt_num: noOf(n), nt_dt: gaDmy(n.date), val: gaRupees(n.value_paise), pos: n.place_of_supply, itms: nurItems(n.items),
    })),
    ...(sections.exp ?? []).filter(x => x.note).map(n => ({
      typ: n.with_tax ? 'EXPWP' : 'EXPWOP', ntty: n.note, nt_num: noOf(n), nt_dt: gaDmy(n.date), val: gaRupees(n.value_paise), itms: nurItems(n.items),
    })),
  ];
  const hsnRow = (h, i) => ({
    num: i + 1, hsn_sc: h.hsn_sac, desc: h.description, uqc: h.uqc, qty: h.qty, rt: h.rate ?? 0, txval: gaRupees(h.taxable_value_paise),
    iamt: gaRupees(h.igst_paise), camt: gaRupees(h.cgst_paise), samt: gaRupees(h.sgst_paise), csamt: gaRupees(h.cess_paise),
  });
  // Table 8: nil-rated, exempt and non-GST supplies, by inter- or intra-State and registered or unregistered buyer (GSTR-3B's 3.1(c)
  // and (e) report the same supplies), in GSTN's order.
  const nilRows = (sections.nil ?? []).map(n => ({
    sply_ty: `${n.supply === 'Inter-State' ? 'INTR' : 'INTRA'}${n.recipient === 'Registered' ? 'B2B' : 'B2C'}`,
    nil_amt: gaRupees(n.nil_paise), expt_amt: gaRupees(n.exempt_paise), ngsup_amt: gaRupees(n.non_gst_paise),
  }));
  out.nil = { inv: GA_GSTR1_NIL_ORDER.flatMap(t => nilRows.filter(r => r.sply_ty === t)) };
  out.hsn = { hsn_b2b: sections.hsn_b2b.map(hsnRow), hsn_b2c: sections.hsn_b2c.map(hsnRow) };
  // Table 13: each nature of document under GSTN's own number for it (1 invoices for outward supply, 4 debit notes, 5 credit notes,
  // 6 receipt vouchers, …), in that order — never its place in a list.
  const docTypes = new Map();
  for (const d of sections.docs) { if (!docTypes.has(d.doc_type)) docTypes.set(d.doc_type, []); docTypes.get(d.doc_type).push(d); }
  out.doc_issue = { doc_det: [...docTypes.entries()].filter(([type]) => has(GA_GSTR1_DOC_NUM, type))
    .sort(([a], [b]) => GA_GSTR1_DOC_NUM[a] - GA_GSTR1_DOC_NUM[b])
    .map(([type, list]) => ({ doc_num: GA_GSTR1_DOC_NUM[type], doc_typ: type, docs: list.map((d, j) => ({
      num: j + 1, from: d.from, to: d.to, totnum: d.total, cancel: d.cancelled, net_issue: d.net_issued,
    })) })) };
  return out;
}
// GSTR-1 Table 13's nature-of-document numbers, as GSTN numbers them.
export const GA_GSTR1_DOC_NUM = Object.freeze({
  'Invoices for outward supply': 1, 'Invoices for inward supply from unregistered person': 2, 'Revised Invoice': 3, 'Debit Note': 4,
  'Credit Note': 5, 'Receipt voucher': 6, 'Payment Voucher': 7, 'Refund voucher': 8,
});
const GA_GSTR1_NIL_ORDER = Object.freeze(['INTRB2B', 'INTRAB2B', 'INTRB2C', 'INTRAB2C']);

// ── GSTR-3B ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// GSTR-3B tables 3.1, 3.2 and 4 from the books. `outward` the outward GST rows and `inward` the inward GST rows of the period (as
// gaGstr1's rows, inward ones with itc_eligibility), each signed by its voucher type; `bookState` the supplier's state;
// `reversals180_paise` the r.37 reversals the ITC register worked out for the period (or zeros). The liability of 3.1 is what
// GSTR-1 holds; the ITC of table 4 is what the books hold, which GSTR-2B decides on the portal. Tax on advances received (GSTR-1
// 11A) is in 3.1(a), and advances adjusted (11B) come off it; neither is put in 3.2 — whether the portal carries inter-State
// advances from unregistered persons into 3.2 is to CONFIRM. `advances` shows both, inside 3.1(a).
export function gaGstr3b({ outward = [], inward = [], bookState = null, reversals180 = null } = {}) {
  const t31 = { a: zeroHeads(), b: zeroHeads(), c: zeroHeads(), d: zeroHeads(), e: zeroHeads() };
  const t32 = new Map();
  const advances = { received: zeroHeads(), adjusted: zeroHeads() };
  for (const r of outward) {
    const advance = gaAdvanceOf(r);
    if (advance) {
      addHeads(t31.a, r, advance === 'adjusted' ? -1 : 1);
      addHeads(advances[advance], r);
      continue;
    }
    const s = gaGstDocOf(r.voucher_type).sign;
    const st = r.supply_type || (r.party_gstin ? 'b2b' : 'b2c');
    const box = st === 'export' || st === 'sez' ? 'b' : st === 'nil' || st === 'exempt' ? 'c' : st === 'non_gst' ? 'e' : 'a';
    addHeads(t31[box], r, s);
    const inter = r.place_of_supply && bookState ? r.place_of_supply !== bookState : r.igst_paise > 0;
    if (box === 'a' && !r.party_gstin && inter) {
      const k = r.place_of_supply || '';
      if (!t32.has(k)) t32.set(k, { place_of_supply: k, taxable_value_paise: 0, igst_paise: 0, voucher_ids: [] });
      const x = t32.get(k);
      x.taxable_value_paise += s * (r.taxable_value_paise || 0);
      x.igst_paise += s * (r.igst_paise || 0);
      keepIds(x, r);
    }
  }
  const t4 = {
    a1_import_goods: zeroHeads(), a2_import_services: zeroHeads(), a3_reverse_charge: zeroHeads(), a4_isd: zeroHeads(), a5_all_other: zeroHeads(),
    b1_rules_and_17_5: zeroHeads(), b2_others: zeroHeads(), d2_ineligible: zeroHeads(),
  };
  for (const r of inward) {
    const sign = gaInwardSign(r.voucher_type);
    const rc = r.reverse_charge || r.supply_type === 'rcm';
    if (rc) addHeads(t31.d, r, sign);
    if (r.itc_eligibility === 'ineligible') { addHeads(t4.d2_ineligible, r, sign); continue; }
    if (r.itc_eligibility !== 'eligible' && r.itc_eligibility !== 'blocked') continue;
    const box = r.supply_type === 'import' ? (gaIsService(r.hsn_sac) ? 'a2_import_services' : 'a1_import_goods') : rc ? 'a3_reverse_charge' : 'a5_all_other';
    addHeads(t4[box], r, sign);
    if (r.itc_eligibility === 'blocked') addHeads(t4.b1_rules_and_17_5, r, sign);
  }
  if (reversals180) addHeads(t4.b2_others, reversals180);
  const a = zeroHeads();
  for (const k of ['a1_import_goods', 'a2_import_services', 'a3_reverse_charge', 'a4_isd', 'a5_all_other']) addHeads(a, t4[k]);
  const b = zeroHeads();
  addHeads(b, t4.b1_rules_and_17_5);
  addHeads(b, t4.b2_others);
  const c = addHeads(addHeads(zeroHeads(), a), b, -1);
  return { t31, t32: [...t32.values()], t4: { ...t4, a_total: a, b_total: b, c_net: c }, advances };
}

// GSTR-3B as the GST portal's JSON, in the keys of GSTN's returns API — FORMAT TO CONFIRM against the published schema — from gaGstr3b's
// working (gaGstr3bData's answer carries it): 3.1 (a) to (e) as sup_details, 3.2's supplies to unregistered persons as inter_sup, and table
// 4 as itc_elg (4A by kind, 4B, 4C the net, 4D). Table 5 (exempt, nil and non-GST inward supplies) and table 5.1 (interest and late fee)
// are not worked from the books, so they are left out; the portal works out the payment. Amounts in rupees; `periodKey` a month or a
// quarter (ret_period is its last month, MMYYYY).
export function gaGstr3bJson({ gstin, periodKey, working }) {
  const p = gaPeriodOf(periodKey);
  const last = p ? p.months[p.months.length - 1] : '';
  const w = working ?? {};
  const t31 = w.t31 ?? {};
  const t4 = w.t4 ?? {};
  const z = zeroHeads();
  const of = h => h ?? z;
  const all = h => ({ txval: gaRupees(of(h).taxable_value_paise), iamt: gaRupees(of(h).igst_paise), camt: gaRupees(of(h).cgst_paise), samt: gaRupees(of(h).sgst_paise), csamt: gaRupees(of(h).cess_paise) });
  const tax = h => ({ iamt: gaRupees(of(h).igst_paise), camt: gaRupees(of(h).cgst_paise), samt: gaRupees(of(h).sgst_paise), csamt: gaRupees(of(h).cess_paise) });
  return {
    gstin, ret_period: last ? `${last.slice(5, 7)}${last.slice(0, 4)}` : '',
    sup_details: {
      osup_det: all(t31.a),
      osup_zero: { txval: gaRupees(of(t31.b).taxable_value_paise), iamt: gaRupees(of(t31.b).igst_paise), csamt: gaRupees(of(t31.b).cess_paise) },
      osup_nil_exmp: { txval: gaRupees(of(t31.c).taxable_value_paise) },
      isup_rev: all(t31.d),
      osup_nongst: { txval: gaRupees(of(t31.e).taxable_value_paise) },
    },
    inter_sup: {
      unreg_details: (Array.isArray(w.t32) ? w.t32 : []).map(x => ({ pos: x.place_of_supply, txval: gaRupees(x.taxable_value_paise), iamt: gaRupees(x.igst_paise) })),
      comp_details: [], uin_details: [],
    },
    itc_elg: {
      itc_avl: [['IMPG', t4.a1_import_goods], ['IMPS', t4.a2_import_services], ['ISRC', t4.a3_reverse_charge], ['ISD', t4.a4_isd], ['OTH', t4.a5_all_other]]
        .map(([ty, h]) => ({ ty, ...tax(h) })),
      itc_rev: [['RUL', t4.b1_rules_and_17_5], ['OTH', t4.b2_others]].map(([ty, h]) => ({ ty, ...tax(h) })),
      itc_net: tax(t4.c_net),
      itc_inelg: [['RUL', null], ['OTH', t4.d2_ineligible]].map(([ty, h]) => ({ ty, ...tax(h) })),
    },
  };
}

// ── GSTR-2B against the purchase register ────────────────────────────────────────────────────────────────────────────────────────

const TOLERANCE_PAISE = 100;   // ₹1 a tax head: rounding on the two sides
const headsDiffer = (a, b) => ['igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise', 'taxable_value_paise']
  .some(h => Math.abs((a[h] || 0) - (b[h] || 0)) > TOLERANCE_PAISE);

// Match the books' inward documents against a GSTR-2B file's. books: [{ key, voucher_id, number, supplier_gstin, supplier_name,
// doc_type, doc_no, doc_date, …heads }]; portal: [{ id, supplier_gstin, supplier_name, doc_type, doc_no, doc_date, itc_available,
// …heads }]; ims: [{ supplier_gstin, doc_type, doc_key, action }]. Answers rows of
//   matched         the same supplier and document number, the figures within ₹1 a head
//   amount_differs  the same supplier and number, a figure apart by more than ₹1
//   probable        the same supplier and figures, a different number (a note numbered by the other side)
//   books_only      in the books, not in GSTR-2B: ITC at risk until the supplier reports it
//   portal_only     in GSTR-2B, not in the books: a purchase not yet entered, or not ours
// each with `at_risk` (paise of tax the books claim that GSTR-2B does not support) and its IMS action.
export function gaMatch2b({ books = [], portal = [], ims = [] } = {}) {
  const imsOf = (gstin, type, no) => ims.find(a => a.supplier_gstin === gstin && a.doc_type === type && a.doc_key === gaDocKey(no))?.action ?? null;
  const taxOf = x => (x.igst_paise || 0) + (x.cgst_paise || 0) + (x.sgst_paise || 0) + (x.cess_paise || 0);
  const free = new Set(portal.map((_, i) => i));
  const out = [];
  const pick = (pred) => { for (const i of free) if (pred(portal[i])) { free.delete(i); return portal[i]; } return null; };
  for (const b of books) {
    const key = gaDocKey(b.doc_no);
    let p = key ? pick(x => x.supplier_gstin === b.supplier_gstin && x.doc_type === b.doc_type && gaDocKey(x.doc_no) === key) : null;
    let status = p ? (headsDiffer(b, p) ? 'amount_differs' : 'matched') : null;
    if (!p) {
      p = pick(x => x.supplier_gstin === b.supplier_gstin && x.doc_type === b.doc_type && !headsDiffer(b, x));
      if (p) status = 'probable';
    }
    const action = imsOf(b.supplier_gstin, b.doc_type, p ? p.doc_no : b.doc_no);
    let atRisk = 0;
    if (!p) atRisk = taxOf(b);
    else if (status === 'amount_differs') atRisk = Math.max(0, taxOf(b) - taxOf(p));
    if (p && (p.itc_available === 'no' || action === 'reject')) atRisk = taxOf(b);
    out.push({ status: p ? status : 'books_only', books: b, portal: p, ims: action, at_risk_paise: atRisk });
  }
  for (const i of free) {
    const p = portal[i];
    out.push({ status: 'portal_only', books: null, portal: p, ims: imsOf(p.supplier_gstin, p.doc_type, p.doc_no), at_risk_paise: 0 });
  }
  const count = s => out.filter(r => r.status === s).length;
  return {
    rows: out,
    summary: {
      matched: count('matched'), amount_differs: count('amount_differs'), probable: count('probable'), books_only: count('books_only'),
      portal_only: count('portal_only'), at_risk_paise: out.reduce((s, r) => s + r.at_risk_paise, 0),
    },
  };
}
export const GA_MATCH_LABELS = Object.freeze({
  matched: 'Matched', amount_differs: 'Amounts differ', probable: 'Probable match', books_only: 'In books only — ITC at risk',
  portal_only: 'In GSTR-2B only',
});

// A GSTR-2B file the user downloaded, read into documents. JSON in the shape the portal's download has been seen in
// ({ data: { docdata: { b2b: [{ ctin, trdnm, supprd, inv: [{ inum, dt, val, pos, rev, itcavl, rsn, txval, igst, cgst, sgst, cess }] }],
// cdnr: [{ ctin, trdnm, nt: [{ ntnum, typ: 'C' | 'D', dt, … }] }] } } }) — FORMAT TO CONFIRM — or rows of a sheet with headed
// columns (the portal's Excel, or one made from it): GSTIN of supplier, Trade/Legal name, Invoice number (or Note number), Invoice
// type / Note type, Invoice date, Invoice value, Place of supply, Reverse charge, Taxable value, Integrated tax, Central tax,
// State/UT tax, Cess, ITC availability, Reason. Answers { lines, problems, format }.
export function gaRead2b(input) {
  const problems = [];
  const lines = [];
  const push = (section, doc_type, src) => {
    const doc_no = String(src.doc_no ?? '').trim();
    if (!doc_no) { problems.push(`Row ${lines.length + problems.length + 1}: no document number.`); return; }
    const heads = {};
    for (const [field, value] of [['doc_value_paise', src.val], ['taxable_value_paise', src.txval], ['igst_paise', src.igst], ['cgst_paise', src.cgst], ['sgst_paise', src.sgst], ['cess_paise', src.cess]]) {
      const p = gaPaiseFromFile(value);
      if (p === null) { problems.push(`${doc_no}: ${String(value)} is not an amount.`); return; }
      heads[field] = p;
    }
    const pos = String(src.pos ?? '').trim();
    lines.push({
      section, doc_type, doc_no, supplier_gstin: String(src.gstin ?? '').trim().toUpperCase() || null, supplier_name: String(src.name ?? '').trim() || null,
      doc_date: gaReadDay(src.dt) || null, place_of_supply: /^[0-9]{1,2}$/.test(pos) ? pad(pos) : /^[0-9]{2}-/.test(pos) ? pos.slice(0, 2) : null,
      reverse_charge: /^(y|yes|true)$/i.test(String(src.rev ?? '')), itc_available: /^(y|yes)$/i.test(String(src.itc ?? '')) ? 'yes' : /^(n|no)$/i.test(String(src.itc ?? '')) ? 'no' : 'unknown',
      reason: String(src.rsn ?? '').trim() || null, supplier_period: String(src.period ?? '').trim() || null, ...heads,
    });
  };
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const docdata = input.data?.docdata ?? input.docdata ?? null;
    if (!docdata) return { lines, problems: ['This JSON has no data.docdata: it does not look like a GSTR-2B download (format to confirm).'], format: 'json' };
    for (const s of Array.isArray(docdata.b2b) ? docdata.b2b : []) {
      for (const inv of Array.isArray(s.inv) ? s.inv : []) {
        push('b2b', 'invoice', { gstin: s.ctin, name: s.trdnm, period: s.supprd, doc_no: inv.inum, dt: inv.dt, val: inv.val, pos: inv.pos, rev: inv.rev, itc: inv.itcavl, rsn: inv.rsn, txval: inv.txval, igst: inv.igst, cgst: inv.cgst, sgst: inv.sgst, cess: inv.cess });
      }
    }
    for (const s of Array.isArray(docdata.cdnr) ? docdata.cdnr : []) {
      for (const nt of Array.isArray(s.nt) ? s.nt : []) {
        push('cdnr', nt.typ === 'D' ? 'debit_note' : 'credit_note', { gstin: s.ctin, name: s.trdnm, period: s.supprd, doc_no: nt.ntnum, dt: nt.dt, val: nt.val, pos: nt.pos, rev: nt.rev, itc: nt.itcavl, rsn: nt.rsn, txval: nt.txval, igst: nt.igst, cgst: nt.cgst, sgst: nt.sgst, cess: nt.cess });
      }
    }
    return { lines, problems, format: 'json' };
  }
  if (Array.isArray(input)) {
    // Rows of a sheet: the first row that names a supplier GSTIN column is the heading.
    const norm = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const want = {
      gstin: ['gstinofsupplier', 'suppliergstin', 'gstin', 'ctin'], name: ['tradelegalname', 'tradename', 'legalname', 'suppliername', 'name'],
      doc_no: ['invoicenumber', 'notenumber', 'documentnumber', 'invoiceno', 'noteno', 'docno', 'inum'],
      type: ['invoicetype', 'notetype', 'documenttype', 'type'], dt: ['invoicedate', 'notedate', 'documentdate', 'date'],
      val: ['invoicevalue', 'notevalue', 'documentvalue', 'value'], pos: ['placeofsupply', 'pos'],
      rev: ['supplyattractreversecharge', 'reversecharge', 'rcm'], txval: ['taxablevalue', 'taxable'],
      igst: ['integratedtax', 'igst'], cgst: ['centraltax', 'cgst'], sgst: ['stateuttax', 'statetax', 'sgst'], cess: ['cess'],
      itc: ['itcavailability', 'itcavailable'], rsn: ['reason'], period: ['gstr1iffgstr5period', 'period'],
    };
    const headAt = input.findIndex(row => Array.isArray(row) && row.some(c => want.gstin.includes(norm(c))));
    if (headAt < 0) return { lines, problems: ['No heading row with a "GSTIN of supplier" column was found.'], format: 'sheet' };
    const head = input[headAt].map(norm);
    const col = {};
    for (const [field, names] of Object.entries(want)) {
      const i = head.findIndex(h => names.includes(h));
      if (i >= 0) col[field] = i;
    }
    for (const required of ['gstin', 'doc_no']) if (col[required] == null) problems.push(`The sheet has no ${required === 'gstin' ? 'supplier GSTIN' : 'document number'} column.`);
    if (problems.length) return { lines, problems, format: 'sheet' };
    for (const row of input.slice(headAt + 1)) {
      if (!Array.isArray(row) || row.every(c => c == null || String(c).trim() === '')) continue;
      const get = f => (col[f] == null ? undefined : row[col[f]]);
      const t = norm(get('type'));
      const docType = /credit|^c$/.test(t) ? 'credit_note' : /debit|^d$/.test(t) ? 'debit_note' : 'invoice';
      push(docType === 'invoice' ? 'b2b' : 'cdnr', docType, Object.fromEntries(Object.keys(want).map(f => [f, get(f)])));
    }
    return { lines, problems, format: 'sheet' };
  }
  return { lines, problems: ['Nothing to read.'], format: null };
}

// ── Input tax credit ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

// Rule 37: a purchase bill not paid in full within `days` of its date, as on `asOn`: the share of its ITC to reverse. bill:
// { bill_date, amount_paise, outstanding_paise, itc_paise }. null when nothing is to be reversed.
export function gaItc180(bill, asOn, days = 180) {
  if (!bill || !gaIsDay(bill.bill_date) || !gaIsDay(asOn)) return null;
  if (!(bill.outstanding_paise > 0) || !(bill.amount_paise > 0)) return null;
  const age = gaDaysBetween(bill.bill_date, asOn);
  if (age <= days) return null;
  return { days: age, deadline: gaAddDays(bill.bill_date, days), reverse_paise: gaRatioOf(bill.itc_paise, bill.outstanding_paise, bill.amount_paise) };
}

// Rule 42's working (CGST Rules r.42(1)), every figure in paise: T, T1, T2, T3, T4, E, F; `nonBusiness` true when common credit is
// also used for non-business purposes (D2 = 5% of C2 then, else 0).
export function gaRule42({ T = 0, T1 = 0, T2 = 0, T3 = 0, T4 = 0, E = 0, F = 0, nonBusiness = false, share = 5 } = {}) {
  const C1 = T - (T1 + T2 + T3);
  const C2 = C1 - T4;
  const D1 = F > 0 ? gaRatioOf(C2, E, F) : 0;
  const D2 = nonBusiness ? gaPercentOf(C2, share) : 0;
  const C3 = C2 - (D1 + D2);
  return { C1, C2, D1, D2, C3, reverse_paise: D1 + D2 };
}

// Rule 89(5)'s maximum refund for an inverted duty structure, every figure in paise. null when a divisor is nil.
export function gaInvertedRefund({ turnover_inverted = 0, net_itc = 0, adjusted_total_turnover = 0, tax_payable_inverted = 0, itc_inputs_and_services = 0 } = {}) {
  if (adjusted_total_turnover <= 0 || itc_inputs_and_services <= 0) return null;
  const first = gaRatioOf(turnover_inverted, net_itc, adjusted_total_turnover);
  const second = gaRatioOf(tax_payable_inverted, net_itc, itc_inputs_and_services);
  const amount = first - second;
  return { first_paise: first, second_paise: second, max_refund_paise: amount > 0 ? amount : 0 };
}

// ── TDS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// When TDS deducted on a day is due to be deposited, from the active deposit rule's params ({ monthly: { due_day }, march_due }).
export function gaTdsDueOn(deductedOn, params) {
  if (!gaIsDay(deductedOn) || !params) return null;
  const [y, m] = ymd(deductedOn);
  if (m === 3 && typeof params.march_due === 'string') return `${y}-${params.march_due}`;
  const day = params.monthly?.due_day;
  if (!Number.isInteger(day)) return null;
  const x = gaAddMonths(y, m, 1);
  return gaDayOf(x.year, x.month, day);
}

// The months interest runs for, from one day to another, "every month or part of a month" counted the calendar way: each calendar
// month touched counts once (deducted 15 January, paid 10 February: 2). 0 when `to` is not after `from`.
export function gaMonthsTouched(from, to) {
  if (!gaIsDay(from) || !gaIsDay(to) || to <= from) return 0;
  const [fy, fm] = ymd(from);
  const [ty, tm] = ymd(to);
  return (ty - fy) * 12 + (tm - fm) + 1;
}

// Interest on TDS paid late (s.398(3)(a)(ii) of the Income-tax Act 2025, the rule's params): when it was paid (or, unpaid, as on
// `asOn`) after its due day, `late_payment_rate_pm` % for every month or part of a month from the date of deduction. Answers
// { due_on, paid_on, late, months, interest_paise }.
export function gaTdsLateInterest({ amount_paise, deducted_on, paid_on = null, asOn, deposit, interest }) {
  const due = gaTdsDueOn(deducted_on, deposit);
  const until = paid_on || asOn;
  if (!due || !gaIsDay(until)) return { due_on: due, paid_on, late: false, months: 0, interest_paise: 0 };
  const late = until > due;
  const months = late ? gaMonthsTouched(deducted_on, until) : 0;
  const rate = interest?.late_payment_rate_pm;
  const worked = late && rate != null && Number.isSafeInteger(amount_paise * months) ? gaPercentOf(amount_paise * months, rate) : 0;
  return { due_on: due, paid_on, late, months, interest_paise: worked ?? 0 };
}

// What is wrong, or worth a look, in a TDS deduction before it goes into Form 140. row: { party_pan, deductee_kind, rate,
// taxable_value_paise, withheld_paise, challan, rule_key }; rule: the active rule of row.rule_key (or null); noPan: the active no-PAN
// rule's params; aggregate_paise: the year's total to this deductee under this rule. Answers [{ level: 'error' | 'warning' | 'info',
// code, message }].
export function gaForm140Checks(row, { rule = null, noPan = null, aggregate_paise = null } = {}) {
  const out = [];
  const pan = typeof row.party_pan === 'string' ? row.party_pan.trim().toUpperCase() : '';
  if (!pan) out.push({ level: 'warning', code: 'no_pan', message: 'No PAN: the higher rate of s.397(2) applies and the row is reported without a PAN.' });
  else if (!gaLooksPan(pan)) out.push({ level: 'error', code: 'bad_pan', message: `${pan} is not a PAN.` });
  const panKind = gaKindOfPan(pan);
  if (panKind && row.deductee_kind && panKind !== row.deductee_kind) {
    out.push({ level: 'warning', code: 'kind_mismatch', message: `The PAN says ${panKind.replace('_', '/')}, the deduction says ${row.deductee_kind.replace('_', '/')}.` });
  }
  if (!row.challan) out.push({ level: 'error', code: 'no_challan', message: 'Not mapped to a challan: deposit it, record the challan and link it.' });
  if (!rule) {
    out.push({ level: 'warning', code: 'no_rule', message: `No active rule ${row.rule_key || '(none named)'}: the rate cannot be checked.` });
    return out;
  }
  const rates = rule.params?.rates || {};
  const kind = row.deductee_kind || panKind || 'other';
  let expected = pan && gaLooksPan(pan) ? (has(rates, kind) ? rates[kind] : rates.other) : rates.no_pan;
  if ((!pan || !gaLooksPan(pan)) && expected == null && noPan) expected = noPan.no_pan_rate;
  if (expected != null && row.rate != null && gaRateE4Of(row.rate) !== gaRateE4Of(expected)) {
    out.push({ level: 'warning', code: 'rate_mismatch', message: `Deducted at ${row.rate}%; the rule gives ${expected}%.` });
  }
  if (row.rate != null && Number.isSafeInteger(row.taxable_value_paise)) {
    const worked = gaPercentOf(row.taxable_value_paise, row.rate);
    if (worked != null && Math.abs(worked - (row.withheld_paise || 0)) > 100) {
      out.push({ level: 'warning', code: 'amount_mismatch', message: 'The tax deducted is not the rate on the amount paid or credited.' });
    }
  }
  const single = rule.params?.threshold_single;
  const yearly = rule.params?.threshold_aggregate;
  const underSingle = single == null || (row.taxable_value_paise || 0) <= single * 100;
  const underYear = yearly == null || (aggregate_paise != null && aggregate_paise <= yearly * 100);
  if ((single != null || yearly != null) && underSingle && underYear) {
    out.push({ level: 'info', code: 'under_threshold', message: 'Within the rule\'s thresholds so far this year: the deduction may not have been required.' });
  }
  return out;
}

// TDS the books say customers deducted, matched against a Form 26AS / AIS file. books: [{ id, party_name, section_code,
// voucher_date, withheld_paise }]; credits: [{ id, deductor_name, deductor_tan, section_code, txn_date, tds_deducted_paise }].
// A pair is the same TDS amount (within ₹1) and dates within 45 days: 'matched' when a word of the names is shared, 'probable'
// otherwise. Books rows left over are 'not_in_26as' (a credit at risk); file rows left over 'not_in_books'.
const NAME_NOISE = new Set(['PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LLP', 'AND', 'THE', 'CO', 'COMPANY', 'INDIA', 'DEMO', 'M/S', 'MS', 'OF', 'INDUSTRIES']);
const nameWords = s => new Set(String(s ?? '').toUpperCase().split(/[^A-Z0-9]+/).filter(w => w.length >= 3 && !NAME_NOISE.has(w)));
export function gaMatch26as({ books = [], credits = [] } = {}) {
  const free = new Set(credits.map((_, i) => i));
  const rows = [];
  const sorted = [...books].sort((a, b) => (a.voucher_date < b.voucher_date ? -1 : 1));
  for (const b of sorted) {
    let best = null;
    for (const i of free) {
      const c = credits[i];
      if (Math.abs((c.tds_deducted_paise || 0) - (b.withheld_paise || 0)) > 100) continue;
      if (!gaIsDay(c.txn_date) || !gaIsDay(b.voucher_date) || Math.abs(gaDaysBetween(b.voucher_date, c.txn_date)) > 45) continue;
      const shared = [...nameWords(b.party_name)].some(w => nameWords(c.deductor_name).has(w));
      const score = (shared ? 2 : 0) + (b.section_code && c.section_code && b.section_code === c.section_code ? 1 : 0);
      if (!best || score > best.score) best = { i, score, shared };
    }
    if (best) { free.delete(best.i); rows.push({ status: best.shared ? 'matched' : 'probable', books: b, credit: credits[best.i] }); }
    else rows.push({ status: 'not_in_26as', books: b, credit: null });
  }
  for (const i of free) rows.push({ status: 'not_in_books', books: null, credit: credits[i] });
  const sum = (s, side) => rows.filter(r => r.status === s).reduce((t, r) => t + (side === 'b' ? r.books.withheld_paise : r.credit.tds_deducted_paise), 0);
  return {
    rows,
    summary: {
      matched: rows.filter(r => r.status === 'matched').length, probable: rows.filter(r => r.status === 'probable').length,
      not_in_26as: rows.filter(r => r.status === 'not_in_26as').length, not_in_books: rows.filter(r => r.status === 'not_in_books').length,
      at_risk_paise: sum('not_in_26as', 'b'), unclaimed_paise: sum('not_in_books', 'c'),
    },
  };
}
export const GA_26AS_LABELS = Object.freeze({
  matched: 'Matched', probable: 'Probable match', not_in_26as: 'Not in 26AS — credit at risk', not_in_books: 'In 26AS, not in the books',
});

// A Form 26AS / AIS sheet read into credits: a heading row naming the deductor's TAN, then rows. Columns: Name of deductor, TAN of
// deductor, Section, Transaction date, Amount paid / credited, Tax deducted, TDS deposited, Status of booking. FORMAT TO CONFIRM.
export function gaRead26as(rows) {
  const problems = [];
  const credits = [];
  if (!Array.isArray(rows)) return { credits, problems: ['Nothing to read.'] };
  const norm = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = {
    name: ['nameofdeductor', 'deductorname', 'deductor', 'name'], tan: ['tanofdeductor', 'deductortan', 'tan'], section: ['section', 'sectioncode', 'section1'],
    dt: ['transactiondate', 'dateofpaymentcredit', 'date'], paid: ['amountpaidcredited', 'amountpaid', 'amount'],
    tds: ['taxdeducted', 'tdsdeducted', 'tds'], deposited: ['tdsdeposited', 'taxdeposited', 'deposited'], status: ['statusofbooking', 'bookingstatus', 'status'],
  };
  const headAt = rows.findIndex(row => Array.isArray(row) && row.some(c => want.tan.includes(norm(c))));
  if (headAt < 0) return { credits, problems: ['No heading row with a "TAN of deductor" column was found.'] };
  const head = rows[headAt].map(norm);
  const col = {};
  for (const [field, names] of Object.entries(want)) { const i = head.findIndex(h => names.includes(h)); if (i >= 0) col[field] = i; }
  if (col.tds == null) return { credits, problems: ['The sheet has no "Tax deducted" column.'] };
  rows.slice(headAt + 1).forEach((row, n) => {
    if (!Array.isArray(row) || row.every(c => c == null || String(c).trim() === '')) return;
    const get = f => (col[f] == null ? undefined : row[col[f]]);
    const tds = gaPaiseFromFile(get('tds'));
    const paid = gaPaiseFromFile(get('paid'));
    const dep = gaPaiseFromFile(get('deposited'));
    if (tds === null || paid === null || dep === null) { problems.push(`Row ${headAt + n + 2}: an amount cannot be read.`); return; }
    credits.push({
      deductor_name: String(get('name') ?? '').trim() || null, deductor_tan: String(get('tan') ?? '').trim().toUpperCase() || null,
      section_code: String(get('section') ?? '').trim() || null, txn_date: gaReadDay(get('dt')) || null,
      amount_paid_paise: paid, tds_deducted_paise: tds, tds_deposited_paise: dep, booking_status: String(get('status') ?? '').trim() || null,
    });
  });
  return { credits, problems };
}

// ── e-Invoice and e-way bill ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_AATO_BANDS = Object.freeze({
  upto_5cr: 'Up to ₹5 crore', '5_to_10cr': 'Above ₹5 crore, below ₹10 crore', '10cr_plus': '₹10 crore and above',
});

// Whether e-invoicing applies to the book: { state: 'required' | 'not_required' | 'to_confirm' | 'no_rule', why }, from the active
// threshold rule and the tax profile (its own answer first; otherwise the turnover band, the highest of any year since 2017-18).
export function gaEinvoiceApplies({ rules = [], profile = {}, day }) {
  const rule = gaRuleOn(rules, 'IN.GST.EINV.THRESHOLD', day);
  if (!rule) return { state: 'no_rule', why: 'The e-invoice threshold rule (IN.GST.EINV.THRESHOLD) is not active: review it in Rules.' };
  if (profile.einvoice === 'required') return { state: 'required', why: 'The tax profile says e-invoicing is required for this book.' };
  if (profile.einvoice === 'not_required') return { state: 'not_required', why: 'The tax profile says e-invoicing is not required for this book.' };
  const over = rule.params?.aato_over;
  if (profile.aato_band === '5_to_10cr' || profile.aato_band === '10cr_plus') {
    return { state: 'required', why: `Would be required: the turnover band is above ₹${(over / 10000000).toLocaleString('en-IN')} crore (rule ${rule.rule_key}). Confirm the turnover.` };
  }
  if (profile.aato_band === 'upto_5cr') return { state: 'not_required', why: 'Would not be required on the turnover band given. Confirm the turnover of every year since 2017-18.' };
  return { state: 'to_confirm', why: 'Whether e-invoicing applies is To confirm: set the turnover band, or the answer, in Tax profile.' };
}

// Whether one document needs an IRN, and its reporting window: { needs, window_ends, past_window }.
export function gaEinvoiceDoc(doc, { applies, rules = [], profile = {}, today }) {
  const registered = Boolean(doc.party_gstin) || doc.supply_type === 'export' || doc.supply_type === 'sez';
  const needs = applies.state === 'required' && registered && ['sales', 'credit_note', 'debit_note'].includes(doc.voucher_type);
  const rule30 = gaRuleOn(rules, 'IN.GST.EINV.30DAY', doc.voucher_date);
  const big = profile.aato_band === '10cr_plus';
  const windowEnds = needs && rule30 && big ? gaAddDays(doc.voucher_date, rule30.params?.max_days ?? 30) : null;
  return { needs, window_ends: windowEnds, past_window: Boolean(windowEnds && today > windowEnds) };
}

// One document as the IRP's e-invoice JSON (schema 1.1) — FORMAT TO CONFIRM against the notified schema (the IRP portal's
// EINVOICE_SCHEMA file). Fields the books do not hold (addresses, places, PIN codes, quantities) come out as "" or 0 and are listed in
// `to_fill`, for the person uploading to complete — or for the GST link to be handed with the request (server/src/ga-gst-docs.js: the
// buyer's `party_address`, `party_place` and `party_pin`, and a `qty` and `unit` on each line, filled from what the request gives). A
// buyer with no GSTIN is listed too, unless the supply is an export (the IRP takes URP): an IRN is for a registered buyer, an export or a
// supply to an SEZ. The document number is the one it was issued with (gaDocNoOf).
export function gaIrpJson(doc, seller) {
  const toFill = [];
  const typ = doc.voucher_type === 'credit_note' ? 'CRN' : doc.voucher_type === 'debit_note' ? 'DBN' : 'INV';
  const supTyp = doc.supply_type === 'export' ? (doc.igst_paise > 0 ? 'EXPWP' : 'EXPWOP') : doc.supply_type === 'sez' ? (doc.igst_paise > 0 ? 'SEZWP' : 'SEZWOP') : 'B2B';
  const qtyOf = l => (Number.isFinite(l.qty) && l.qty > 0 ? l.qty : null);
  // A quantity is asked of a goods line of an invoice; a service line, and a note's value-only line, send Qty 0 with the value as one
  // unit's price, as Tally e-invoices a value-only credit note (plan 2026-11-23-ga-own-invoicing ruling R11).
  const needsQty = l => typ === 'INV' && !gaIsService(l.hsn_sac);
  const items = doc.lines.map((l, i) => {
    const total = l.taxable_value_paise + l.igst_paise + l.cgst_paise + l.sgst_paise + l.cess_paise;
    const qty = qtyOf(l);
    if (!l.hsn_sac) toFill.push(`Item ${i + 1}: HSN/SAC`);
    const price = qty && Number.isFinite(l.price) && l.price > 0 ? l.price : null;
    return {
      SlNo: String(i + 1), PrdDesc: l.description || '', IsServc: gaIsService(l.hsn_sac) ? 'Y' : 'N', HsnCd: l.hsn_sac || '', Qty: qty ?? 0, Unit: l.unit || l.uqc || 'NOS',
      // with a quantity, the line's own rate where the document holds it (its row), else the price of one to three decimals (the value over
      // the quantity); without one, the value as one unit's
      UnitPrice: price ?? (qty ? Math.round((l.taxable_value_paise * 10) / qty) / 1000 : gaRupees(l.taxable_value_paise)), TotAmt: gaRupees(l.taxable_value_paise), Discount: 0,
      AssAmt: gaRupees(l.taxable_value_paise),
      GstRt: l.rate ?? 0, IgstAmt: gaRupees(l.igst_paise), CgstAmt: gaRupees(l.cgst_paise), SgstAmt: gaRupees(l.sgst_paise), CesRt: 0,
      CesAmt: gaRupees(l.cess_paise), CesNonAdvlAmt: 0, StateCesRt: 0, StateCesAmt: 0, StateCesNonAdvlAmt: 0, OthChrg: 0, TotItemVal: gaRupees(total),
    };
  });
  if (doc.lines.some(l => needsQty(l) && !qtyOf(l))) toFill.push('Quantity and unit price of each item (the books hold the value only)');
  const unregistered = !doc.party_gstin && doc.supply_type !== 'export';
  for (const [what, missing] of [
    ['Seller address', !seller?.address], ['Seller place', !seller?.city], ['Seller PIN code', !seller?.pin],
    ["Buyer GSTIN (the IRP takes an invoice to a registered buyer, an export or a supply to an SEZ; this buyer's ledger has none)", unregistered],
    ['Buyer address', !doc.party_address], ['Buyer place', !doc.party_place], ['Buyer PIN code', !doc.party_pin],
  ]) {
    if (missing) toFill.push(what);
  }
  // Where the goods go and leave from, when not the buyer's and the seller's own address (the document's ship-to and dispatch-from).
  const ship = doc.ship_to ?? null;
  const from = doc.dispatch_from ?? null;
  for (const [who, a] of [['Ship-to', ship], ['Dispatch-from', from]]) {
    if (!a) continue;
    for (const [what, missing] of [['address', !a.line1], ['place', !a.place], ['PIN code', !a.pin], ['state', !a.state_code]]) if (missing) toFill.push(`${who} ${what}`);
  }
  const heads = doc.lines.reduce((s, l) => addHeads(s, l), zeroHeads());
  const taxTotal = heads.taxable_value_paise + heads.igst_paise + heads.cgst_paise + heads.sgst_paise + heads.cess_paise;
  return {
    json: {
      Version: '1.1',
      TranDtls: { TaxSch: 'GST', SupTyp: supTyp, RegRev: doc.reverse_charge ? 'Y' : 'N', EcmGstin: null, IgstOnIntra: 'N' },
      DocDtls: { Typ: typ, No: gaDocNoOf(doc), Dt: gaDmy(doc.voucher_date, '/') },
      SellerDtls: { Gstin: seller?.gstin || '', LglNm: seller?.legal_name || '', Addr1: seller?.address || '', Loc: seller?.city || '', Pin: Number(seller?.pin) || 0, Stcd: seller?.state_code || '' },
      BuyerDtls: { Gstin: doc.party_gstin || (doc.supply_type === 'export' ? 'URP' : ''), LglNm: doc.party_name || '', Pos: doc.place_of_supply || '', Addr1: doc.party_address || '', Loc: doc.party_place || '', Pin: Number(doc.party_pin) || 0, Stcd: doc.party_state || doc.place_of_supply || '' },
      ...(from ? { DispDtls: { Nm: from.name || seller?.legal_name || '', Addr1: from.line1 || '', ...(from.line2 ? { Addr2: from.line2 } : {}), Loc: from.place || '', Pin: Number(from.pin) || 0, Stcd: from.state_code || '' } } : {}),
      ...(ship ? { ShipDtls: { Gstin: ship.gstin || doc.party_gstin || 'URP', LglNm: ship.name || doc.party_name || '', Addr1: ship.line1 || '', ...(ship.line2 ? { Addr2: ship.line2 } : {}), Loc: ship.place || '', Pin: Number(ship.pin) || 0, Stcd: ship.state_code || '' } } : {}),
      ItemList: items,
      ValDtls: {
        AssVal: gaRupees(heads.taxable_value_paise), CgstVal: gaRupees(heads.cgst_paise), SgstVal: gaRupees(heads.sgst_paise), IgstVal: gaRupees(heads.igst_paise),
        CesVal: gaRupees(heads.cess_paise), StCesVal: 0, Discount: 0, OthChrg: 0, RndOffAmt: gaRupees((doc.total_paise ?? taxTotal) - taxTotal), TotInvVal: gaRupees(doc.total_paise ?? taxTotal),
      },
    },
    to_fill: toFill,
  };
}

// Whether an outward invoice of goods needs an e-way bill on the active threshold rule: its value (tax included) above the rule's
// consignment value. Services (SAC 99…) never do.
export function gaEwbNeeded(doc, rule) {
  if (!rule) return { needs: null, why: 'The e-way bill threshold rule (IN.GST.EWB.THRESHOLD) is not active.' };
  const goods = doc.lines.some(l => !gaIsService(l.hsn_sac));
  const over = rule.params?.consignment_value_over;
  if (!goods) return { needs: false, why: 'Services only.' };
  if (!Number.isFinite(over)) return { needs: null, why: 'The rule gives no threshold.' };
  const needs = (doc.total_paise ?? 0) > over * 100;
  return { needs, why: needs ? `Value above ₹${over.toLocaleString('en-IN')}.` : `Value up to ₹${over.toLocaleString('en-IN')}.` };
}

// Invoices as the e-way bill portal's bulk-generation JSON — FORMAT TO CONFIRM against the portal's published schema
// (EWAY_BILL_SCHEMA). Transport details (vehicle, distance, transporter) are blank: the person generating fills them in the tool (the GST
// link's e-way bill fills them from its request: server/src/ga-gst-docs.js). The buyer's address, place and PIN, and an item's quantity,
// are the document's where it carries them (`party_address`, `party_place`, `party_pin`; a line's `qty` and `unit`). Each invoice goes by
// the number it was issued with (gaDocNoOf).
export function gaEwbJson(docs, seller) {
  const stateNo = s => (s && /^[0-9]{2}$/.test(s) ? Number(s) : 0);
  return {
    version: '1.0.0621',
    format_note: 'FORMAT TO CONFIRM against the e-way bill portal\'s bulk-generation schema. Transport details are left for the tool.',
    billLists: docs.map(doc => {
      const heads = doc.lines.reduce((s, l) => addHeads(s, l), zeroHeads());
      // Where the goods go and leave from (final review I6): a ship-to of its own is the destination and a dispatch-from of its own the origin,
      // each with its actual state; the buyer (toGstin, toStateCode) stays the bill-to and the supplier the book. Transaction type 1 regular,
      // 2 bill-to/ship-to, 3 bill-from/dispatch-from, 4 both.
      const ship = doc.ship_to ?? null;
      const from = doc.dispatch_from ?? null;
      return {
        userGstin: seller?.gstin || '', supplyType: 'O', subSupplyType: 1, subSupplyDesc: '', docType: 'INV', docNo: gaDocNoOf(doc), docDate: gaDmy(doc.voucher_date, '/'),
        fromGstin: seller?.gstin || '', fromTrdName: seller?.legal_name || '', fromAddr1: (from ? from.line1 : seller?.address) || '', fromAddr2: (from && from.line2) || '',
        fromPlace: (from ? from.place : seller?.city) || '', fromPincode: Number(from ? from.pin : seller?.pin) || 0, fromStateCode: stateNo(seller?.state_code),
        actFromStateCode: stateNo((from && from.state_code) || seller?.state_code),
        toGstin: doc.party_gstin || 'URP', toTrdName: doc.party_name || '', toAddr1: (ship ? ship.line1 : doc.party_address) || '', toAddr2: (ship && ship.line2) || '',
        toPlace: (ship ? ship.place : doc.party_place) || '', toPincode: Number(ship ? ship.pin : doc.party_pin) || 0,
        toStateCode: stateNo(doc.place_of_supply), actToStateCode: stateNo((ship && ship.state_code) || doc.place_of_supply),
        transactionType: ship && from ? 4 : ship ? 2 : from ? 3 : 1, otherValue: 0,
        totalValue: gaRupees(heads.taxable_value_paise), cgstValue: gaRupees(heads.cgst_paise), sgstValue: gaRupees(heads.sgst_paise), igstValue: gaRupees(heads.igst_paise),
        cessValue: gaRupees(heads.cess_paise), cessNonAdvolValue: 0, totInvValue: gaRupees(doc.total_paise ?? 0),
        transMode: '', transDistance: '', transporterName: '', transporterId: '', transDocNo: '', transDocDate: '', vehicleNo: '', vehicleType: '',
        itemList: doc.lines.map((l, i) => ({
          itemNo: i + 1, productName: l.description || '', productDesc: l.description || '', hsnCode: Number(l.hsn_sac) || 0,
          quantity: Number.isFinite(l.qty) && l.qty > 0 ? l.qty : 0, qtyUnit: l.unit || l.uqc || 'NOS',
          taxableAmount: gaRupees(l.taxable_value_paise), cgstRate: l.cgst_paise ? (l.rate ?? 0) / 2 : 0, sgstRate: l.sgst_paise ? (l.rate ?? 0) / 2 : 0,
          igstRate: l.igst_paise ? (l.rate ?? 0) : 0, cessRate: 0, cessNonAdvol: 0,
        })),
      };
    }),
  };
}

// ── Connectors (design §11): what each would need. The server says whether the variables are set, never what they hold. ─────────

export const GA_CONNECTORS = Object.freeze([
  // The GST portal link (server/src/ga-gst-link.js, design 2026-11-21): one GSP for the GST portal, the IRP and the e-way bill system,
  // so the three rows need the same five variables. The logins themselves (an OTP session; the IRP's and the e-way bill system's API
  // user) are made from the Connectors page and kept sealed in the database, never in a variable.
  {
    code: 'gsp', label: 'GST Suvidha Provider (GSP)',
    does: 'Send and file GSTR-1 and GSTR-3B, pull GSTR-2B and IMS, and send IMS actions on the GST portal; the IRP and the e-way bill system go through the same GSP.',
    needs: 'A contract with a GSP licensed by GSTN (Quicko, chosen 2026-11-21), the book\'s API access switched on in the GST portal, the GSP\'s sandbox for testing first, and the key that seals logins at rest (GA_GSP_TOKEN_KEY, 64 hexadecimal characters). Test mode needs none of it: a stand-in on this server answers instead.',
    env: ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'],
    local: 'Download GSTR-1 here (Excel, or JSON in the offline tool\'s shape) and upload it on the GST portal; download GSTR-2B from the portal and bring it in under GST returns › GSTR-2B; record each filing as filed outside.',
  },
  {
    code: 'irp_einvoice', label: 'IRP e-invoice', does: 'Report invoices to the Invoice Registration Portal and receive the IRN and signed QR code.',
    needs: 'Through the GSP (one link for the GST portal, the IRP and the e-way bill system): its variables, and the IRP API user the taxpayer makes for the GSP on the e-invoice portal.',
    env: ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'],
    local: 'Download the IRP JSON of the invoices that need an IRN (GST returns › e-Invoice) and upload it on the IRP\'s bulk upload.',
  },
  {
    code: 'ewaybill', label: 'e-Way bill', does: 'Generate, extend and cancel e-way bills, and change their vehicle.',
    needs: 'Through the GSP (one link for the GST portal, the IRP and the e-way bill system): its variables, and the e-way bill API user the taxpayer makes for the GSP on the e-way bill portal.',
    env: ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'],
    local: 'Download the bulk-generation JSON (GST returns › e-Way bill), complete the transport details in the portal\'s tool and generate there; cancel on the portal.',
  },
  {
    code: 'traces', label: 'TRACES / e-filing (TDS)', does: 'Furnish TDS statements, download Form 26AS/AIS and TDS certificates.',
    needs: 'An authorised intermediary or the department\'s own channel, the deductor\'s TAN login, and a test channel.',
    env: ['GA_TRACES_PROVIDER', 'GA_TRACES_USERNAME', 'GA_TRACES_PASSWORD'],
    local: 'Take the Form 140 data (TDS › Form 140) into the department\'s return preparation utility; download Form 26AS/AIS and bring it in under TDS › Receivable.',
  },
  {
    code: 'bank_feed', label: 'Bank feeds', does: 'Bring bank statement lines in automatically.',
    needs: 'A bank\'s or an aggregator\'s API agreement, its credentials and sandbox.',
    env: ['GA_BANK_FEED_PROVIDER', 'GA_BANK_FEED_API_KEY'],
    local: 'Upload statements in Banking.',
  },
  {
    code: 'email', label: 'E-mail delivery', does: 'Send statements, reminders and returns working by e-mail from General Accounting.',
    needs: 'A mail service account (SMTP or an API), a sending domain set up, and a test mailbox.',
    env: ['GA_SMTP_HOST', 'GA_SMTP_USER', 'GA_SMTP_PASSWORD'],
    local: 'Download the PDF or Excel and send it from your own mail.',
  },
  {
    code: 'cloud_storage', label: 'Cloud storage', does: 'Keep documents in a storage bucket instead of the database.',
    needs: 'A storage account and bucket, its keys, and a test bucket.',
    env: ['GA_STORAGE_BUCKET', 'GA_STORAGE_KEY_ID', 'GA_STORAGE_SECRET'],
    local: 'Documents are kept in the database (15 MB a file at most).',
  },
  {
    code: 'ai_extraction', label: 'AI extraction', does: 'Read bills and invoices with an AI service.',
    needs: 'An AI provider account and its key; a review of what data may leave the machine.',
    env: ['GA_AI_EXTRACTION_PROVIDER', 'GA_AI_EXTRACTION_API_KEY'],
    local: 'The Inbox reads PDFs and images in the browser (text layer and OCR) and a person checks every field.',
  },
]);

// ── Labels the page and the server share ─────────────────────────────────────────────────────────────────────────────────────────

export const GA_FILING = Object.freeze({ monthly: 'Monthly', qrmp: 'Quarterly (QRMP)', unknown: 'To confirm' });
export const GA_YES_NO = Object.freeze({ yes: 'Yes', no: 'No', unknown: 'To confirm' });
export const GA_EINVOICE = Object.freeze({ required: 'Required', not_required: 'Not required', unknown: 'To confirm' });
export const GA_ITC = Object.freeze({ eligible: 'Eligible', ineligible: 'Ineligible', blocked: 'Blocked (s.17(5))', not_applicable: '—' });
export const GA_IMS = Object.freeze({ accept: 'Accepted', reject: 'Rejected', pending: 'Pending' });
export const GA_PREPARED_NOTE = 'Prepared by General Accounting — upload and filing are done on the government portal.';
export const gaLabelOf = (map, key, otherwise = '—') => (has(map, key) ? map[key] : otherwise);
