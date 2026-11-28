// General Accounting — fixed assets, the pure half (S10, master design rows B39–B41): the depreciation arithmetic the server books
// and the screens preview, and the words the screens use. The server (server/src/ga-assets.js) imports this file by relative path
// for every figure it writes, so a preview on screen and the journal the server drafts can never disagree.
//
// Money is WHOLE PAISE, as everywhere in General Accounting. A rate is ten-thousandths of a percent (15% → 150000, as ga-tax.js
// reads one); every product of money, rate and days is worked out in BigInt and rounded once, half up to the paisa.
//
// ── Book depreciation ──────────────────────────────────────────────────────────────────────────────────────────────
// The policy is the business's (a proprietorship is bound by no schedule of lives: "Policy: confirm with CA"). An asset is
// depreciated from the day it is put to use to the day before it leaves the business, by days:
//   • SLM (straight line): what is left to depreciate (cost − salvage − what was charged before the register) spread evenly over the
//     days left of its useful life, so the last day of the life lands exactly on the salvage value.
//   • WDV (written-down value): financial year by financial year (1 April to 31 March), the rate on the written-down value at the
//     start of the year (the cost in the year it is put to use), for the days of the year it is in use; never below the salvage.
//     When what was charged before the register stops part-way through a year, the year's own base is worked back from it, so the
//     rest of that year is charged at exactly the rate the earlier part was.
// gaAccumAt(terms, day) is the depreciation that policy has accumulated by the end of `day`, rounded once per year. Every charge is
// a difference of two of its answers, so runs by month, by quarter and by year add up to the same paisa (they telescope).
//
// ── Income tax (Income-tax Act, 2025 s.33 and s.41(1)(c); Income-tax Rules, 2026 rule 25 and Appendix I) ──────────────
// gaItYear works one tax year of one block: opening WDV, additions (used 180 days or more in the year, less than 180 days, not
// put to use), moneys payable on assets sold or discarded (never more than the block holds), depreciation at the rate (half the rate
// on additions used under 180 days), closing WDV. The rate and the half-rate rule are rules of the registry, given to it only once
// reviewed; with none, the depreciation is not worked out at all.
//
// Pure ESM, no React, no DOM: the server tests import this file by relative path and the browser bundles it as written. The relative
// imports are fy.js and money.js (this folder), which import nothing. No Object.hasOwn (the ERP's browser baseline predates it).
import { gaFyOf, gaIsValidDate } from './fy.js';
import { gaFormatINR } from './money.js';

const pad = (n, width = 2) => String(n).padStart(width, '0');
const DAY_MS = 86400000;
const big = n => BigInt(n);
const ZERO = big(0);
const ONE = big(1);
const TWO = big(2);
const RATE_SCALE = big(1000000);   // a rate in ten-thousandths of a percent, as a fraction: e4 / 1,000,000

// The tables the fixed-asset screens listen to for live refresh (useRealtimeRefresh): this slice's own seven, and the books' tables
// whose changes move a run's or a disposal's status (a journal posted, discarded or reversed) and the rules the tax schedule reads.
export const GA_ASSET_OWN_TABLES = Object.freeze([
  'ga_asset_categories', 'ga_assets', 'ga_asset_transfers', 'ga_dep_runs', 'ga_dep_run_lines', 'ga_asset_disposals', 'ga_asset_it_openings',
]);
export const GA_ASSET_TABLES = Object.freeze([...GA_ASSET_OWN_TABLES, 'ga_vouchers', 'ga_voucher_lines', 'ga_ledgers', 'ga_tax_rules']);

export const GA_ASSET_METHODS = Object.freeze(['slm', 'wdv']);
export const GA_ASSET_METHOD_LABELS = Object.freeze({ slm: 'Straight line (SLM)', wdv: 'Written-down value (WDV)' });
export const GA_DISPOSAL_KINDS = Object.freeze(['sale', 'discard', 'destroyed']);
export const GA_DISPOSAL_KIND_LABELS = Object.freeze({ sale: 'Sold', discard: 'Discarded', destroyed: 'Destroyed or lost' });
export const GA_RUN_FREQUENCIES = Object.freeze(['month', 'quarter', 'half_year', 'year', 'custom']);
export const GA_RUN_FREQUENCY_LABELS = Object.freeze({ month: 'Month', quarter: 'Quarter', half_year: 'Half year', year: 'Year', custom: 'Period' });

// A run's or a disposal's journal, as its status: the voucher's, said in the register's words. Live is "in force or on its way".
export const GA_ENTRY_STATUS_LABELS = Object.freeze({
  draft: 'Draft journal', waiting: 'Waiting for approval', posted: 'Posted', reversed: 'Reversed', discarded: 'Discarded',
});
export const GA_LIVE_ENTRY_STATUSES = Object.freeze(['draft', 'waiting', 'posted']);
export const gaEntryLive = status => GA_LIVE_ENTRY_STATUSES.includes(status);

// The label the screens put on the book policy, wherever its figures show.
export const GA_BOOK_POLICY_NOTE = 'Policy: confirm with CA. Book depreciation for a proprietorship is the business\'s own choice.';

// ── Days ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// A calendar day as a whole number (days since 1970-01-01, UTC), and back. Read on UTC Dates, so no timezone can move a day.

export function gaDayNo(date) {
  const [y, m, d] = String(date).split('-').map(Number);
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  return Math.round(t.getTime() / DAY_MS);
}

export function gaDateOfNo(n) {
  const t = new Date(n * DAY_MS);
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export const gaAddDays = (date, n) => gaDateOfNo(gaDayNo(date) + n);

// Days from one day to another, both counted: 1 Apr to 30 Apr is 30.
export const gaDaysIn = (from, to) => gaDayNo(to) - gaDayNo(from) + 1;

// The same day `months` months on, held to the month's last day: 31 Jan + 1 month is 28 (or 29) Feb.
export function gaAddMonths(date, months) {
  const [y, m, d] = String(date).split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month0 = index - year * 12;
  const t = new Date(0);
  t.setUTCFullYear(year, month0 + 1, 0);
  return `${pad(year, 4)}-${pad(month0 + 1)}-${pad(Math.min(d, t.getUTCDate()))}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// '20 Apr 2026', or '—' for anything that is not a day.
export function gaAssetDay(date) {
  if (!gaIsValidDate(date)) return '—';
  const [y, m, d] = date.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

// '1 Apr 2026 – 30 Sep 2026'.
export const gaSpanText = (from, to) => (from === to ? gaAssetDay(from) : `${gaAssetDay(from)} – ${gaAssetDay(to)}`);

// ── Rates and lives ───────────────────────────────────────────────────────────────────────────────────────────────

// A rate typed as a percentage (15, '15', '13.91') in ten-thousandths of a percent, or null for anything else: at most four
// decimals, from above 0 to 100. A float that is not what it prints as (0.1 + 0.2) is refused, not rounded: a rate is typed.
export function gaRateE4Of(value) {
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : typeof value === 'string' ? value.trim() : '';
  const m = /^([0-9]{1,3})(?:\.([0-9]{1,4}))?$/.exec(text);
  if (!m) return null;
  const e4 = Number(m[1]) * 10000 + Number((m[2] ?? '').padEnd(4, '0'));
  return e4 > 0 && e4 <= 1000000 ? e4 : null;
}

// Ten-thousandths of a percent back as the shortest decimal: 150000 → '15', 139100 → '13.91'.
export function gaRateText(e4) {
  if (!Number.isInteger(e4)) return '';
  const whole = Math.floor(e4 / 10000);
  const frac = String(e4 % 10000).padStart(4, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

// '15 years', '3 years 6 months', '18 months'.
export function gaLifeText(months) {
  if (!Number.isInteger(months) || months < 1) return '—';
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const y = years ? `${years} ${years === 1 ? 'year' : 'years'}` : '';
  const m = rest ? `${rest} ${rest === 1 ? 'month' : 'months'}` : '';
  return [y, m].filter(Boolean).join(' ');
}

// 'SLM · 15 years' or 'WDV · 15%'.
export function gaMethodText(item) {
  if (!item) return '—';
  if (item.method === 'slm') return `SLM · ${gaLifeText(item.life_months)}`;
  const e4 = gaRateE4Of(item.rate);
  return `WDV · ${e4 == null ? '—' : gaRateText(e4)}%`;
}

// ── The terms an asset is depreciated on ─────────────────────────────────────────────────────────────────────────

// An asset as the API says it (money in paise: cost_paise, salvage_paise, opening_accum_paise), as the terms the arithmetic reads.
// `disposal_date` is the first day the asset is no longer the business's; the day before is its last day in use.
export function gaTermsOf(asset, { disposal_date } = {}) {
  const leaves = disposal_date !== undefined ? disposal_date : asset?.disposal_date ?? null;
  return {
    cost: asset.cost_paise,
    salvage: asset.salvage_paise ?? 0,
    method: asset.method,
    rateE4: asset.method === 'wdv' ? gaRateE4Of(asset.rate) : null,
    lifeMonths: asset.life_months ?? null,
    putToUse: asset.put_to_use_date ?? null,
    openingAccum: asset.opening_accum_paise ?? 0,
    chargedTo: asset.dep_charged_to ?? null,
    disposal: leaves ?? null,
  };
}

// What is wrong with an asset's terms, as a sentence, or '' when they can be depreciated on. The server says the same in its
// refusals; the form says it as it is typed.
export function gaTermsProblem(asset) {
  const cost = asset?.cost_paise;
  const salvage = asset?.salvage_paise ?? 0;
  const opening = asset?.opening_accum_paise ?? 0;
  if (!Number.isSafeInteger(cost) || cost <= 0) return 'The cost is an amount above nil.';
  if (!Number.isSafeInteger(salvage) || salvage < 0) return 'The salvage value is an amount, nil or more.';
  if (salvage > cost) return 'The salvage value can\'t be more than the cost.';
  if (!GA_ASSET_METHODS.includes(asset.method)) return 'Pick the method: straight line (SLM) or written-down value (WDV).';
  if (asset.method === 'slm' && !(Number.isInteger(asset.life_months) && asset.life_months >= 1 && asset.life_months <= 1200)) {
    return 'A straight-line asset needs its useful life, in months (1 to 1,200).';
  }
  if (asset.method === 'wdv' && gaRateE4Of(asset.rate) == null) return 'A written-down-value asset needs its rate: a percentage above 0, up to 100.';
  if (!gaIsValidDate(asset.purchase_date)) return 'The purchase date isn\'t a valid date.';
  if (asset.put_to_use_date != null && !gaIsValidDate(asset.put_to_use_date)) return 'The date it was put to use isn\'t a valid date.';
  if (asset.put_to_use_date != null && asset.put_to_use_date < asset.purchase_date) return 'An asset can\'t be put to use before it was bought.';
  if (!Number.isSafeInteger(opening) || opening < 0) return 'The depreciation charged before the register is an amount, nil or more.';
  if (opening > cost - salvage) return 'The depreciation charged before the register can\'t be more than the cost less the salvage value.';
  if (opening > 0 && !gaIsValidDate(asset.dep_charged_to)) return 'Say the day the earlier depreciation was charged up to.';
  if (asset.dep_charged_to != null && !gaIsValidDate(asset.dep_charged_to)) return 'The day depreciation was charged up to isn\'t a valid date.';
  if (opening > 0 && asset.put_to_use_date == null) return 'Depreciation was charged before the register, so the asset was in use: say when it was put to use.';
  if (opening > 0 && asset.dep_charged_to < asset.put_to_use_date) return 'Depreciation can\'t have been charged up to a day before the asset was put to use.';
  return '';
}

// num / den rounded half up, for BigInt num >= 0 and den > 0.
function divHalfUp(num, den) {
  const whole = num / den;
  return (num % den) * TWO >= den ? whole + ONE : whole;
}

const startNoOf = t => {
  const use = gaDayNo(t.putToUse);
  return t.chargedTo ? Math.max(use, gaDayNo(t.chargedTo) + 1) : use;
};
const lastNoOf = t => (t.disposal ? gaDayNo(t.disposal) - 1 : Infinity);
// SLM: the last day of the useful life.
const lifeEndNoOf = t => gaDayNo(gaAddMonths(t.putToUse, t.lifeMonths)) - 1;

// The depreciation the policy has accumulated by the end of `date`, in paise, with what was charged before the register. Before the
// asset is in use, or before the day the earlier charge runs to, it is that earlier charge. After the asset leaves, it stays where
// it stood on its last day.
export function gaAccumAt(t, date) {
  const opening = t.openingAccum || 0;
  if (!t.putToUse) return opening;
  const startNo = startNoOf(t);
  const dNo = Math.min(gaDayNo(date), lastNoOf(t));
  if (dNo < startNo) return opening;
  const room = t.cost - t.salvage - opening;
  if (room <= 0) return opening;
  if (t.method === 'slm') {
    const endNo = lifeEndNoOf(t);
    if (endNo < startNo) return opening;            // the life was over by the time the register took the asset on
    const span = endNo - startNo + 1;
    const n = Math.min(dNo, endNo) - startNo + 1;
    return opening + Number(divHalfUp(big(room) * big(n), big(span)));
  }
  // WDV, a financial year at a time, each closed year rounded once.
  const chargedNo = t.chargedTo ? gaDayNo(t.chargedTo) : null;
  const useNo = gaDayNo(t.putToUse);
  let accum = opening;
  let cursor = startNo;
  for (let guard = 0; guard < 400; guard += 1) {
    const fy = gaFyOf(gaDateOfNo(cursor));
    const fyS = gaDayNo(fy.start);
    const fyE = gaDayNo(fy.end);
    const upto = Math.min(dNo, fyE);
    const n = upto - cursor + 1;
    const wdv = t.cost - accum;
    const left = wdv - t.salvage;
    if (left <= 0) return accum;
    let den = RATE_SCALE * big(fyE - fyS + 1);
    // The earlier charge stops inside this year: the year's base is worked back from it (see the header).
    if (chargedNo != null && chargedNo >= fyS && chargedNo < cursor) {
      const done = chargedNo - Math.max(fyS, useNo) + 1;
      if (done > 0) den -= big(t.rateE4) * big(done);
    }
    let dep = den > ZERO ? divHalfUp(big(wdv) * big(t.rateE4) * big(n), den) : big(left);
    if (dep > big(left)) dep = big(left);
    accum += Number(dep);
    if (upto >= dNo) return accum;
    cursor = fyE + 1;
  }
  return accum;
}

// The depreciation the policy charges for the days from `from` to `to`, both counted, in paise.
export const gaDepFor = (t, from, to) => Math.max(0, gaAccumAt(t, to) - gaAccumAt(t, gaAddDays(from, -1)));

// The days from `from` to `to` that the asset is in use and depreciating ({ from, to, days }), or null for none.
export function gaServiceSpan(t, from, to) {
  if (!t.putToUse) return null;
  const s = Math.max(gaDayNo(from), startNoOf(t));
  let e = Math.min(gaDayNo(to), lastNoOf(t));
  if (t.method === 'slm') e = Math.min(e, lifeEndNoOf(t));
  if (e < s) return null;
  return { from: gaDateOfNo(s), to: gaDateOfNo(e), days: e - s + 1 };
}

// The policy's schedule, a financial year to a row, from the year the asset is put to use (or the year after the earlier charge) to
// the year holding `upto`: { year, from, to, days, opening_paise, depreciation_paise, closing_paise } with the written-down (net)
// value at each end. An asset not in use has none.
export function gaPolicySchedule(t, upto) {
  if (!t.putToUse) return [];
  const rows = [];
  const endNo = Math.min(gaDayNo(upto), lastNoOf(t));
  let cursor = startNoOf(t);
  for (let guard = 0; guard < 120 && cursor <= endNo; guard += 1) {
    const fy = gaFyOf(gaDateOfNo(cursor));
    const to = gaDateOfNo(Math.min(gaDayNo(fy.end), endNo));
    const from = gaDateOfNo(cursor);
    const before = gaAccumAt(t, gaAddDays(from, -1));
    const after = gaAccumAt(t, to);
    const span = gaServiceSpan(t, from, to);
    rows.push({
      year: fy.label, from, to, days: span ? span.days : 0,
      opening_paise: t.cost - before, depreciation_paise: after - before, closing_paise: t.cost - after,
    });
    cursor = gaDayNo(fy.end) + 1;
  }
  return rows;
}

// ── Departments over time, and a charge split between them ───────────────────────────────────────────────────────

// Dimensions in one spelling, so two can be compared: keys in order.
export function gaDimsKey(dims) {
  const d = dims && typeof dims === 'object' ? dims : {};
  return JSON.stringify(Object.keys(d).sort().reduce((o, k) => { o[k] = d[k]; return o; }, {}));
}

// Where an asset sat over time, from its transfers ({ transfer_date, from_dims, to_dims, from_location, to_location }): the first
// segment runs from the beginning with the first move's `from`, or the asset's own dims when it never moved.
export function gaDimsTimeline(asset, transfers = []) {
  const moves = [...(transfers ?? [])].sort((a, b) => (a.transfer_date < b.transfer_date ? -1 : a.transfer_date > b.transfer_date ? 1 : 0));
  const timeline = [{
    fromNo: -Infinity,
    dims: moves.length ? moves[0].from_dims ?? {} : asset?.dims ?? {},
    location: moves.length ? moves[0].from_location ?? null : asset?.location ?? null,
  }];
  for (const m of moves) timeline.push({ fromNo: gaDayNo(m.transfer_date), dims: m.to_dims ?? {}, location: m.to_location ?? null });
  return timeline;
}

// The dims an asset had on a day.
export function gaDimsOn(timeline, date) {
  const n = gaDayNo(date);
  let found = timeline[0];
  for (const seg of timeline) if (seg.fromNo <= n) found = seg;
  return found?.dims ?? {};
}

// A span cut where the asset moved: [{ from, to, days, dims }], neighbours with the same dims joined.
export function gaSegments(timeline, span) {
  const s = gaDayNo(span.from);
  const e = gaDayNo(span.to);
  const out = [];
  timeline.forEach((seg, i) => {
    const next = timeline[i + 1];
    const segS = Math.max(s, seg.fromNo);
    const segE = Math.min(e, next ? next.fromNo - 1 : Infinity);
    if (segE < segS) return;
    const last = out[out.length - 1];
    if (last && gaDimsKey(last.dims) === gaDimsKey(seg.dims) && gaDayNo(last.to) + 1 === segS) {
      last.to = gaDateOfNo(segE);
      last.days += segE - segS + 1;
    } else {
      out.push({ from: gaDateOfNo(segS), to: gaDateOfNo(segE), days: segE - segS + 1, dims: seg.dims ?? {} });
    }
  });
  return out;
}

// An amount shared between parts in proportion to their days, in whole paise that add up to it exactly: each part takes its share
// rounded down, and the paise left over go one each to the parts with the largest remainders (the earlier part on a tie).
export function gaSplitByDays(amount, parts) {
  const total = parts.reduce((sum, p) => sum + p.days, 0);
  if (!parts.length || total <= 0) return [];
  const exact = parts.map((p, i) => {
    const num = big(amount) * big(p.days);
    return { i, base: num / big(total), rem: num % big(total) };
  });
  let left = big(amount) - exact.reduce((sum, x) => sum + x.base, ZERO);
  const order = [...exact].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  const extra = new Set();
  for (const x of order) {
    if (left <= ZERO) break;
    extra.add(x.i);
    left -= ONE;
  }
  return parts.map((p, i) => ({ ...p, amount: Number(exact[i].base + (extra.has(i) ? ONE : ZERO)) }));
}

// What a run for `from` to `to` charges one asset: { amount, span, segments: [{ from, to, days, dims, amount }] } — the policy's charge
// for the period, cut by department for the days it sat in each. Nothing (amount 0) for an asset not in use in the period.
export function gaAssetCharge(asset, transfers, from, to) {
  const t = gaTermsOf(asset);
  const amount = gaDepFor(t, from, to);
  const span = gaServiceSpan(t, from, to);
  if (amount <= 0 || !span) return { amount: 0, span: null, segments: [] };
  const segments = gaSplitByDays(amount, gaSegments(gaDimsTimeline(asset, transfers), span)).filter(s => s.amount > 0);
  return { amount, span, segments };
}

// ── Periods of a run ───────────────────────────────────────────────────────────────────────────────────────────────

// The periods a run is usually for, around a day: its month, its quarter and half of the financial year, and the year.
export function gaRunPresets(date) {
  if (!gaIsValidDate(date)) return [];
  const fy = gaFyOf(date);
  const [y, m] = date.split('-').map(Number);
  const monthFrom = `${pad(y, 4)}-${pad(m)}-01`;
  const monthTo = gaAddDays(gaAddMonths(monthFrom, 1), -1);
  const fyMonth = (m + 8) % 12;                          // April 0 … March 11
  const qStart = gaAddMonths(fy.start, Math.floor(fyMonth / 3) * 3);
  const hStart = gaAddMonths(fy.start, Math.floor(fyMonth / 6) * 6);
  const q = Math.floor(fyMonth / 3) + 1;
  const h = Math.floor(fyMonth / 6) + 1;
  const range = (a, b) => `${MONTHS[Number(a.slice(5, 7)) - 1]}–${MONTHS[Number(b.slice(5, 7)) - 1]}`;
  const qTo = gaAddDays(gaAddMonths(qStart, 3), -1);
  const hTo = gaAddDays(gaAddMonths(hStart, 6), -1);
  return [
    { key: 'month', label: `${MONTH_NAMES[m - 1]} ${y}`, from: monthFrom, to: monthTo },
    { key: 'quarter', label: `Q${q} ${fy.label} (${range(qStart, qTo)})`, from: qStart, to: qTo },
    { key: 'half_year', label: `H${h} ${fy.label} (${range(hStart, hTo)})`, from: hStart, to: hTo },
    { key: 'year', label: `FY ${fy.label}`, from: fy.start, to: fy.end },
  ];
}

// What a period is: a whole month, quarter or half of a financial year, the year, or any other run of days.
export function gaPeriodKind(from, to) {
  if (!gaIsValidDate(from) || !gaIsValidDate(to)) return 'custom';
  const match = gaRunPresets(from).find(p => p.from === from && p.to === to);
  return match ? match.key : 'custom';
}

// Why a run can't be made for a period, as a sentence, or '' when it can. A run stays inside one financial year: its journal is
// dated on its last day, and depreciation of one year is never booked in another.
export function gaRunProblem(from, to) {
  if (!gaIsValidDate(from) || !gaIsValidDate(to)) return 'Choose the first and the last day of the period.';
  if (from > to) return 'The period ends before it starts.';
  const fy = gaFyOf(from);
  if (to > fy.end) {
    return `A run stays inside one financial year: ${gaSpanText(from, to)} runs past ${gaAssetDay(fy.end)}. `
      + `Run up to ${gaAssetDay(fy.end)}, then from ${gaAssetDay(gaAddDays(fy.end, 1))}.`;
  }
  return '';
}

// ── The journals ──────────────────────────────────────────────────────────────────────────────────────────────────

const lineKey = (ledgerId, dims) => `${ledgerId}|${gaDimsKey(dims)}`;

// A run's journal from its charges ([{ code, expense_ledger_id, credit_ledger_id, segments }]): one debit line per expense ledger and
// department, one credit line per accumulated-depreciation (or asset) ledger and department, debits first. Each line names the assets
// it carries, as far as 500 characters go.
export function gaRunJournal(charges, { label = 'Depreciation' } = {}) {
  const debits = new Map();
  const credits = new Map();
  const add = (map, ledgerId, dims, amount, code) => {
    const key = lineKey(ledgerId, dims);
    const at = map.get(key) ?? { ledger_id: ledgerId, dims: dims ?? {}, amount: 0, codes: [] };
    at.amount += amount;
    if (!at.codes.includes(code)) at.codes.push(code);
    map.set(key, at);
  };
  for (const c of charges) {
    for (const s of c.segments) {
      add(debits, c.expense_ledger_id, s.dims, s.amount, c.code);
      add(credits, c.credit_ledger_id, s.dims, s.amount, c.code);
    }
  }
  const narration = codes => {
    const text = `${label}: ${codes.join(', ')}`;
    return text.length > 500 ? `${text.slice(0, 497)}…` : text;
  };
  const out = (map, side) => [...map.values()].map(v => ({
    ledger_id: v.ledger_id, debit_paise: side === 'dr' ? v.amount : 0, credit_paise: side === 'cr' ? v.amount : 0,
    dims: v.dims, narration: narration(v.codes),
  }));
  return [...out(debits, 'dr'), ...out(credits, 'cr')];
}

// A journal's lines in one spelling, to tell later whether it was edited: ledger, sides and dims of every line, in order.
export function gaLinesFingerprint(lines) {
  return (lines ?? [])
    .map(l => `${l.ledger_id}:${l.debit_paise ?? 0}:${l.credit_paise ?? 0}:${gaDimsKey(l.dims)}`)
    .sort()
    .join(';');
}

// A disposal, worked out: the depreciation no run has charged up to the day before it leaves (catch_up_paise), the accumulated
// depreciation it takes away, its book value then (nbv_paise), the profit (+) or loss (−) against what it brings in, and the draft
// journal's lines:
//   Dr Depreciation          the catch-up                      (the asset's departments)
//   Dr Accumulated dep.      what the books hold for it        (none when the category credits the asset ledger itself)
//   Dr Proceeds ledger       what it brings in, with any scrap
//   Dr Loss on disposal      when the book value is more than that
//   Cr Asset ledger          its cost                          (its cost less what the books hold, when there is no accumulated ledger)
//   Cr Profit on disposal    when it brings in more than its book value
// `booked_paise` is what the books hold for it: what was charged before the register and every POSTED run. A ledger the plan needs and
// is not given is said in `missing` (the sentence a refusal says), and no lines are made.
export function gaDisposalPlan({ asset, date, proceeds_paise = 0, booked_paise = 0, ledgers = {}, dims = {} }) {
  const t = gaTermsOf(asset, { disposal_date: date });
  const theoretical = gaAccumAt(t, gaAddDays(date, -1));
  const catchUp = Math.max(0, theoretical - booked_paise);
  const accum = booked_paise + catchUp;
  const nbv = asset.cost_paise - accum;
  const gainLoss = proceeds_paise - nbv;
  const { asset_ledger_id, accum_ledger_id, expense_ledger_id, proceeds_ledger_id, gain_ledger_id, loss_ledger_id } = ledgers;
  const plan = { catch_up_paise: catchUp, booked_paise, accum_paise: accum, nbv_paise: nbv, gain_loss_paise: gainLoss, lines: [], missing: '' };
  const need = [
    [proceeds_paise > 0 && !proceeds_ledger_id, 'Pick the ledger the sale money goes to (the bank, the buyer, or a sale clearing ledger).'],
    [gainLoss > 0 && !gain_ledger_id, 'Pick the ledger for the profit on this disposal.'],
    [gainLoss < 0 && !loss_ledger_id, 'Pick the ledger for the loss on this disposal.'],
    [!asset_ledger_id || !expense_ledger_id, 'The asset\'s category needs its asset and depreciation ledgers.'],
  ].find(([missing]) => missing);
  if (need) { plan.missing = need[1]; return plan; }
  const line = (ledgerId, dr, cr, lineDims, narration) => ({ ledger_id: ledgerId, debit_paise: dr, credit_paise: cr, dims: lineDims, narration });
  const name = `${asset.code} ${asset.name}`.slice(0, 400);
  // The catch-up would be Dr Depreciation / Cr Accumulated, and taking the asset out Dr Accumulated (booked + catch-up) / Cr Cost:
  // the journal carries the two netted, so the accumulated ledger is debited with what it holds (booked) and the expense with the
  // catch-up. With no accumulated ledger the asset ledger holds cost less booked, and that net is what it is credited with.
  const separate = Boolean(accum_ledger_id) && accum_ledger_id !== asset_ledger_id;
  if (catchUp > 0) plan.lines.push(line(expense_ledger_id, catchUp, 0, dims, `Depreciation to ${gaAssetDay(gaAddDays(date, -1))}: ${name}`));
  if (separate && booked_paise > 0) plan.lines.push(line(accum_ledger_id, booked_paise, 0, dims, `Accumulated depreciation taken out: ${name}`));
  if (proceeds_paise > 0) plan.lines.push(line(proceeds_ledger_id, proceeds_paise, 0, {}, `Proceeds: ${name}`));
  if (gainLoss < 0) plan.lines.push(line(loss_ledger_id, -gainLoss, 0, dims, `Loss on disposal: ${name}`));
  const assetCredit = separate ? asset.cost_paise : asset.cost_paise - booked_paise;
  if (assetCredit > 0) plan.lines.push(line(asset_ledger_id, 0, assetCredit, dims, `Cost taken out: ${name}`));
  if (gainLoss > 0) plan.lines.push(line(gain_ledger_id, 0, gainLoss, dims, `Profit on disposal: ${name}`));
  return plan;
}

// ── Income tax: one tax year of one block ─────────────────────────────────────────────────────────────────────────

// One tax year (1 April to 31 March) of a block of assets:
//   opening_paise   the block's written-down value at the start of the year
//   additions       [{ code, cost_paise, put_to_use_date }] acquired in the year
//   sales           [{ code, proceeds_paise }] sold, discarded, demolished or destroyed in the year (moneys payable with scrap)
//   ceased          every asset of the block is gone by the year's end
//   rate_e4         the block's rate (an active rule), or null
//   half            the half-rate rule ({ min_days, factor_pct }, an active rule), or null
// Answers the schedule row. Additions used `min_days` or more in the year take the full rate; fewer, `factor_pct` of it; not put to use
// in the year, none (Rule 25(1): depreciation is on assets used at any time in the year). Moneys payable never take the block below
// nil (s.41(1)(c), C ≤ (A − D) + B); what is left over is `excess_paise`. They are taken first from the part at the full rate, then the
// part at the half rate, then what was not used (the usual computation: Confirm with CA). Without the rules it needs, the depreciation
// is null and `missing` says which.
export function gaItYear({ year, opening_paise = 0, additions = [], sales = [], ceased = false, rate_e4 = null, half = null }) {
  const yS = gaDayNo(year.start);
  const yE = gaDayNo(year.end);
  const minDays = half?.min_days ?? 180;
  let full = 0;
  let short = 0;
  let unused = 0;
  const added = additions.map(a => {
    const useNo = a.put_to_use_date ? gaDayNo(a.put_to_use_date) : null;
    const used = useNo != null && useNo <= yE ? yE - Math.max(useNo, yS) + 1 : 0;
    const kind = used === 0 ? 'unused' : used < minDays ? 'short' : 'full';
    if (kind === 'full') full += a.cost_paise; else if (kind === 'short') short += a.cost_paise; else unused += a.cost_paise;
    return { ...a, days_used: used, kind };
  });
  const additionsTotal = full + short + unused;
  const moneys = sales.reduce((sum, s) => sum + s.proceeds_paise, 0);
  const cap = opening_paise + additionsTotal;
  const counted = Math.min(moneys, cap);
  const before = cap - counted;
  const fullBase = Math.max(0, opening_paise + full - counted);
  let rest = Math.max(0, counted - (opening_paise + full));
  const shortBase = Math.max(0, short - rest);
  rest = Math.max(0, rest - short);
  const unusedLeft = Math.max(0, unused - rest);
  const row = {
    year: gaFyOf(year.start).label, opening_paise, additions: added,
    additions_full_paise: full, additions_short_paise: short, additions_unused_paise: unused, additions_paise: additionsTotal,
    sales, moneys_paise: moneys, moneys_counted_paise: counted, excess_paise: moneys - counted, wdv_before_paise: before,
    full_base_paise: fullBase, short_base_paise: shortBase, unused_paise: unusedLeft,
    rate_e4, half_factor_pct: half?.factor_pct ?? null, ceased,
    dep_full_paise: null, dep_short_paise: null, depreciation_paise: null, closing_paise: null, ceased_left_paise: 0, missing: '',
  };
  if (ceased) {
    // Nothing of the block is left: no depreciation, and what remains of its value is not carried on (Confirm with CA: a loss).
    return { ...row, dep_full_paise: 0, dep_short_paise: 0, depreciation_paise: 0, closing_paise: 0, ceased_left_paise: before };
  }
  if (rate_e4 == null) return { ...row, missing: 'rate' };
  if (shortBase > 0 && half == null) return { ...row, missing: 'half' };
  const depFull = Number(divHalfUp(big(fullBase) * big(rate_e4), RATE_SCALE));
  const depShort = shortBase > 0
    ? Number(divHalfUp(big(shortBase) * big(rate_e4) * big(half.factor_pct), RATE_SCALE * big(100)))
    : 0;
  const dep = depFull + depShort;
  return { ...row, dep_full_paise: depFull, dep_short_paise: depShort, depreciation_paise: dep, closing_paise: before - dep };
}

// ── Words for the screens ─────────────────────────────────────────────────────────────────────────────────────────

// '₹1,23,456.00', or '—' for nothing.
export const gaAssetMoney = paise => (Number.isFinite(paise) ? gaFormatINR(paise) : '—');

// The tax years a picker offers around a day: three before its year, its year, and the next.
export function gaTaxYearsAround(date) {
  const fy = gaFyOf(gaIsValidDate(date) ? date : '2026-04-01');
  const start = Number(fy.start.slice(0, 4));
  return [-3, -2, -1, 0, 1].map(n => gaFyOf(`${pad(start + n, 4)}-04-01`));
}

// The tax year a label names ('2026-27'), or null.
export function gaTaxYearOf(label) {
  const m = /^([0-9]{4})-([0-9]{2})$/.exec(String(label ?? ''));
  if (!m || Number(m[2]) !== (Number(m[1]) + 1) % 100) return null;
  return gaFyOf(`${m[1]}-04-01`);
}

// A short line for an asset's status in the register.
export function gaAssetStatusText(asset) {
  if (asset?.status === 'disposed') return 'Disposed';
  if (asset?.status === 'disposing') return 'Disposal in progress';
  if (!asset?.put_to_use_date) return 'Not in use yet';
  return 'In use';
}

