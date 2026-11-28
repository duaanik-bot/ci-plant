// The document inbox's reading of a bill or an invoice (design 2026-11-20 §8.8; master design rows A "Assisted entry", B56, C11).
// The browser turns a document into lines of text — pdf.js's text layer for a text PDF, Tesseract's words for an image or a scan
// (components/general-accounting/intake/extract.js) — and this file reads the lines for the fields a purchase bill needs: the party
// (the supplier), its GSTIN, the invoice number and date, the taxable value, CGST, SGST and IGST, the total, the HSN/SAC code, the GST
// rate and the place of supply. Each field comes with
//   value       what was read (an amount in whole paise, a date as YYYY-MM-DD, a GSTIN in capitals)
//   confidence  0 to 1: how sure the reading is (a value found by its own label, checked against the others, is near 1)
//   page        the page it was read on
//   snippet     the line of text it was read from, so a person can see where it came from
//   how         a few words on how it was found ("its label", "the HSN column", "worked out: total less tax")
// It never posts and never decides: the person reviews every field and makes the draft. An AI reader is a connector of its own
// (ai_extraction), "Not connected" until a provider and a key exist; this is the local reading.
//
// Pure ESM, no React, no DOM, no bare imports: server tests import it by relative path, the demo seed reads the sample invoice with
// it, and the browser bundles it as written. Own-property checks are Object.prototype.hasOwnProperty.call, never Object.hasOwn.

import { gaIsValidDate } from './fy.js';
import { GA_MAX_PAISE } from './money.js';

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const round2 = n => Math.round(n * 100) / 100;
const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim();

// The fields, in the order a review shows them, and what each holds.
export const GA_INTAKE_FIELDS = Object.freeze([
  Object.freeze({ key: 'party_name', label: 'Party', kind: 'text' }),
  Object.freeze({ key: 'party_gstin', label: 'Party GSTIN', kind: 'gstin' }),
  Object.freeze({ key: 'invoice_no', label: 'Invoice no.', kind: 'text' }),
  Object.freeze({ key: 'invoice_date', label: 'Invoice date', kind: 'date' }),
  Object.freeze({ key: 'due_date', label: 'Due date', kind: 'date' }),
  Object.freeze({ key: 'taxable_paise', label: 'Taxable value', kind: 'paise' }),
  Object.freeze({ key: 'cgst_paise', label: 'CGST', kind: 'paise' }),
  Object.freeze({ key: 'sgst_paise', label: 'SGST / UTGST', kind: 'paise' }),
  Object.freeze({ key: 'igst_paise', label: 'IGST', kind: 'paise' }),
  Object.freeze({ key: 'total_paise', label: 'Total', kind: 'paise' }),
  Object.freeze({ key: 'hsn', label: 'HSN / SAC', kind: 'hsn' }),
  Object.freeze({ key: 'gst_rate', label: 'GST rate %', kind: 'rate' }),
  Object.freeze({ key: 'place_of_supply', label: 'Place of supply', kind: 'state' }),
]);
export const GA_INTAKE_FIELD_KEYS = Object.freeze(GA_INTAKE_FIELDS.map(f => f.key));

// How sure is "sure": the review colours a field by these.
export const gaIntakeConfidenceBand = c => (typeof c !== 'number' ? 'none' : c >= 0.8 ? 'high' : c >= 0.5 ? 'medium' : 'low');

// ── GSTIN (the browser's own check: the same mod-36 sum as server/src/ga-tax-in.js, which the server applies again) ──────────
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const STATE_CODES = new Set(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18',
  '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '97', '99']);
export function gaIntakeGstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = GSTIN_CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}
export function gaIntakeGstinOk(value) {
  const g = String(value ?? '').trim().toUpperCase();
  return GSTIN_SHAPE.test(g) && STATE_CODES.has(g.slice(0, 2)) && gaIntakeGstinCheckChar(g.slice(0, 14)) === g[14];
}
// What an OCR engine mistakes for what, by the kind of character a GSTIN has at each place: two digits, five letters, four digits,
// a letter, the entity number, Z, the check character.
const AS_DIGIT = { O: '0', D: '0', Q: '0', I: '1', L: '1', T: '1', Z: '2', S: '5', B: '8', G: '6' };
const AS_LETTER = { 0: 'O', 1: 'I', 2: 'Z', 5: 'S', 8: 'B', 6: 'G', 4: 'A' };
const GSTIN_PLACES = 'DDLLLLLDDDDLXZX';
function gaGstinMended(raw) {
  if (raw.length !== 15) return null;
  let out = '';
  for (let i = 0; i < 15; i += 1) {
    const c = raw[i];
    const want = GSTIN_PLACES[i];
    if (want === 'D') out += /[0-9]/.test(c) ? c : (AS_DIGIT[c] ?? c);
    else if (want === 'L') out += /[A-Z]/.test(c) ? c : (AS_LETTER[c] ?? c);
    else if (want === 'Z') out += c === '2' ? 'Z' : c;
    else out += c;
  }
  return gaIntakeGstinOk(out) ? out : null;
}
// The GSTINs in a line of text: [{ gstin, mended }], each one that checks (as written, or once an OCR slip is mended).
export function gaIntakeGstinsIn(text) {
  const found = [];
  const upper = String(text ?? '').toUpperCase();
  const runs = upper.match(/[A-Z0-9]{15}/g) ?? [];
  // A GSTIN written with spaces in it ("03 AAKFB 5678 R1ZQ") is joined first.
  const spaced = upper.match(/\b[0-9OIL]{2}\s?[A-Z0-9]{5}\s?[A-Z0-9]{4}\s?[A-Z0-9]{4}\b/g) ?? [];
  for (const run of [...runs, ...spaced.map(s => s.replace(/\s/g, ''))]) {
    if (gaIntakeGstinOk(run)) found.push({ gstin: run, mended: false });
    else {
      const mended = gaGstinMended(run);
      if (mended) found.push({ gstin: mended, mended: true });
    }
  }
  const seen = new Set();
  return found.filter(f => (seen.has(f.gstin) ? false : (seen.add(f.gstin), true)));
}

// ── Lines of text from what the readers give ─────────────────────────────────────────────────

// pdf.js text runs ({ page, str, x, y, w }: points, y counting up from the foot of the page) as lines, top to bottom: runs whose y
// are within 2.5 points are one line, as the purchase-order reader does it (server/src/poparse.js), each line's cells left to right.
export function gaIntakeLinesFromItems(items) {
  const byPage = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const str = squash(it?.str);
    if (!str) continue;
    const p = Number.isInteger(it.page) && it.page > 0 ? it.page : 1;
    if (!byPage.has(p)) byPage.set(p, []);
    byPage.get(p).push({ str, x: Number(it.x) || 0, y: Number(it.y) || 0, w: Number(it.w) || 0 });
  }
  return [...byPage.keys()].sort((a, b) => a - b).map(page => {
    const buckets = [];
    for (const it of byPage.get(page)) {
      const b = buckets.find(k => Math.abs(k.y - it.y) < 2.5);
      if (b) b.cells.push(it); else buckets.push({ y: it.y, cells: [it] });
    }
    const lines = buckets.sort((a, b) => b.y - a.y).map(b => {
      const cells = b.cells.sort((a, c) => a.x - c.x).map(c => ({ str: c.str, x: c.x, w: c.w }));
      return { text: cells.map(c => c.str).join(' '), y: b.y, cells };
    });
    return { page, lines };
  });
}

// Tesseract's words ({ text, x0, y0, x1, y1 }: pixels, y counting down) of one page as lines: words that overlap in height by more
// than half the shorter one are one line.
export function gaIntakeLinesFromWords(words, page = 1) {
  const rows = [];
  for (const w of Array.isArray(words) ? words : []) {
    const str = squash(w?.text);
    if (!str) continue;
    const top = Number(w.y0) || 0;
    const bottom = Number(w.y1) || top + 1;
    const row = rows.find(r => {
      const overlap = Math.min(r.bottom, bottom) - Math.max(r.top, top);
      return overlap > 0.5 * Math.min(r.bottom - r.top, bottom - top);
    });
    const cell = { str, x: Number(w.x0) || 0, w: (Number(w.x1) || 0) - (Number(w.x0) || 0) };
    if (row) { row.cells.push(cell); row.top = Math.min(row.top, top); row.bottom = Math.max(row.bottom, bottom); } else rows.push({ top, bottom, cells: [cell] });
  }
  const lines = rows.sort((a, b) => a.top - b.top).map(r => {
    const cells = r.cells.sort((a, b) => a.x - b.x);
    return { text: cells.map(c => c.str).join(' '), y: -r.top, cells };
  });
  return { page, lines };
}

// Plain text as pages of lines: pages split at form feeds, lines at line breaks; a run of two spaces or more splits a line into cells.
export function gaIntakePagesFromText(text) {
  return String(text ?? '').split('\f').map((pageText, i) => ({
    page: i + 1,
    lines: pageText.split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(l => l.trim()).map((l, n) => {
      const cells = [];
      const re = /\S+(?: \S+)*/g;
      let m;
      while ((m = re.exec(l)) !== null) cells.push({ str: m[0], x: m.index * 6, w: m[0].length * 6 });
      return { text: squash(l), y: -n, cells };
    }),
  }));
}

// ── Values ───────────────────────────────────────────────────────────────────────────────────

// Indian and Western grouping, two decimals at most; an amount in whole paise (integer arithmetic), or null.
const AMOUNT_TOKEN = /(?:₹|rs\.?|inr)?\s*((?:\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?!\d)(\s*%)?/gi;
function paiseOfText(text) {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).replace(/,/g, ''));
  if (!m) return null;
  const paise = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(paise) && paise < GA_MAX_PAISE ? paise : null;
}
// Every figure in a line, in order: { paise, percent, decimals, at }. A figure inside a date or a GSTIN is not one.
export function gaIntakeAmountsIn(text) {
  const s = String(text ?? '');
  const masked = s
    .replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, m => ' '.repeat(m.length))
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, m => ' '.repeat(m.length))
    .replace(/[A-Z0-9]{15}/gi, m => (gaIntakeGstinOk(m.toUpperCase()) ? ' '.repeat(m.length) : m));
  const out = [];
  AMOUNT_TOKEN.lastIndex = 0;
  let m;
  while ((m = AMOUNT_TOKEN.exec(masked)) !== null) {
    const paise = paiseOfText(m[1]);
    if (paise == null) continue;
    out.push({ paise, percent: Boolean(m[2]), decimals: /\.\d{2}$/.test(m[1]), grouped: m[1].includes(','), at: m.index });
  }
  return out;
}
// The money figure a labelled line gives: the last figure on it that is not a percentage, preferring one written with paise or with
// grouping (₹1,25,000.00) over a bare number that may be a quantity or a rate.
function lineMoney(text) {
  const all = gaIntakeAmountsIn(text).filter(a => !a.percent);
  if (!all.length) return null;
  const money = all.filter(a => a.decimals || a.grouped);
  return (money.length ? money : all)[(money.length ? money : all).length - 1].paise;
}
// The first percentage on a line, as a number (18, 2.5), or null.
function linePercent(text) {
  const m = /(\d{1,2}(?:\.\d{1,3})?)\s*%/.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const pad2 = n => String(n).padStart(2, '0');
const isoOf = (y, m, d) => {
  const year = y < 100 ? 2000 + y : y;
  const iso = `${String(year).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
  return gaIsValidDate(iso) && year >= 2000 && year <= 2099 ? iso : null;
};
// The first date in a text, day first as Indian invoices write it: 19/11/2026, 19-11-26, 19.11.2026, 19-Nov-2026, 19 November 2026,
// Nov 19, 2026, 2026-11-19. 'YYYY-MM-DD' or null.
export function gaIntakeDateIn(text) {
  const s = String(text ?? '');
  let m;
  const found = [];
  const push = (at, iso) => { if (iso) found.push({ at, iso }); };
  for (const re of [/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/g]) {
    while ((m = re.exec(s)) !== null) push(m.index, isoOf(Number(m[3]), Number(m[2]), Number(m[1])));
  }
  const named = /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})[\s,.-]+(\d{4}|\d{2})\b/g;
  while ((m = named.exec(s)) !== null) {
    const month = MONTHS[m[2].toLowerCase()];
    if (month) push(m.index, isoOf(Number(m[3]), month, Number(m[1])));
  }
  const us = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/g;
  while ((m = us.exec(s)) !== null) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month) push(m.index, isoOf(Number(m[3]), month, Number(m[2])));
  }
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(s)) !== null) push(m.index, isoOf(Number(m[1]), Number(m[2]), Number(m[3])));
  found.sort((a, b) => a.at - b.at);
  return found.length ? found[0].iso : null;
}

// An invoice number as duplicates are found by it: capitals, no spaces. '' for none.
export const gaIntakeInvoiceKey = value => String(value ?? '').toUpperCase().replace(/\s+/g, '');

// ── The labels ───────────────────────────────────────────────────────────────────────────────

const TITLE = /^(tax\s+invoice|invoice|bill\s+of\s+supply|retail\s+invoice|cash\s+memo|proforma(\s+invoice)?|credit\s+note|debit\s+note|receipt|payment\s+receipt|delivery\s+challan|original(\s+for\s+(recipient|buyer))?|duplicate(\s+for\s+(transporter|supplier))?|triplicate(\s+for\s+supplier)?|page\s+\d+(\s+of\s+\d+)?)$/i;
const BUYER = /\b(bill(ed)?\s*to|buyer|recipient|ship(ped)?\s*to|consignee|customer|sold\s*to|deliver\s*to|details\s+of\s+receiver)\b/i;
const SELLER = /\b(from|supplier|seller|sold\s*by|vendor|billed\s*by|bill\s*from|details\s+of\s+supplier)\b\s*[:\-]/i;
const ADDRESS = /\b(\d{6}|plot|road|rd\.|street|st\.|sector|phase|area|nagar|marg|lane|floor|building|bldg|near|opp\.?|opposite|village|district|dist\.|tehsil|p\.?\s?o\.?|post|city|chowk|bazar|bazaar|colony|estate|park|complex|tower|block|industrial|gali|mohalla)\b/i;
const NOT_A_NAME = /\b(gstin|gst\s*no|pan|cin|phone|ph\.|mob|mobile|tel|email|e-mail|www\.|http|invoice|date|state\s*code|place\s+of\s+supply|hsn|sac|qty|amount|total|rate)\b|@/i;
const COMPANY = /\b(pvt|private|ltd|limited|llp|co\.|&\s*co|and\s+co|industries|enterprises|traders|trading|corporation|corp|company|associates|agency|agencies|brothers|bros|sons|works|mills|udyog|packaging|packers|prints|printers|transport|roadways|logistics|chemicals|pharma|pharmaceuticals|foods|solutions|services|exports|imports|boards|papers|colours|colors|inks|foils)\b/i;

const INVOICE_NO = /\b(?:tax\s+)?(?:invoice|inv|bill|document|doc|voucher)\s*(?:no|number|num|#)\b\.?\s*[:\-#]?\s*/i;
const INVOICE_NO_LOOSE = /\b(?:invoice|bill)\s*[:#]\s*/i;
const INVOICE_DATE = /\b(?:invoice|inv|bill|document|doc)\s*(?:date|dt|dated)\b\.?\s*[:\-]?\s*/i;
const ANY_DATE = /\b(?:date|dated|dt)\b\.?\s*[:\-]?\s*/i;
const DUE_DATE = /\bdue\s*(?:date|on|by)\b\.?\s*[:\-]?\s*/i;

const TOTAL_LABELS = [
  [/\bgrand\s+total\b/i, 0.92], [/\binvoice\s+(?:total|value)\b|\btotal\s+invoice\s+(?:value|amount)\b/i, 0.92],
  [/\btotal\s+amount\s+after\s+tax\b/i, 0.9], [/\b(?:net\s+)?amount\s+payable\b|\bnet\s+payable\b|\bbalance\s+(?:due|payable)\b|\bamount\s+due\b/i, 0.85],
  [/\bnet\s+amount\b|\btotal\s+amount\b/i, 0.75], [/^\s*total\b/i, 0.6],
];
const TAXABLE_LABELS = [
  [/\btotal\s+taxable\s+(?:value|amount)\b|\btaxable\s+(?:value|amount)\b|\bassessable\s+value\b/i, 0.88],
  [/\bamount\s+before\s+tax\b|\btotal\s+before\s+tax\b/i, 0.85], [/\bsub[\s-]?total\b/i, 0.7],
];

// ── Reading ──────────────────────────────────────────────────────────────────────────────────

const fieldOf = (value, confidence, line, how) => ({
  value, confidence: round2(Math.max(0, Math.min(1, confidence))), page: line?.page ?? null, snippet: line ? squash(line.text).slice(0, 160) : null, how,
});

// The text after a label in a line, from the label's end.
const afterLabel = (text, re) => {
  const m = re.exec(text);
  return m ? text.slice(m.index + m[0].length) : null;
};

// Read a document's lines (pages as gaIntakeLinesFromItems, gaIntakeLinesFromWords or gaIntakePagesFromText give them).
//   ownGstins  the book's own GSTINs (its tax profile): never the party's
//   ownNames   the book's own names: never the party's
//   states     { '03': 'Punjab', … } to read a place of supply written as a state's name (optional)
// Answers { fields: { <key>: field | null }, warnings: [sentence], text_chars, lines }. A field not found is null.
export function gaIntakeRead(pages, { ownGstins = [], ownNames = [], states = null } = {}) {
  const lines = [];
  for (const p of Array.isArray(pages) ? pages : []) {
    for (const l of Array.isArray(p?.lines) ? p.lines : []) {
      const text = squash(l?.text);
      if (text) lines.push({ page: p.page ?? 1, text, cells: Array.isArray(l.cells) ? l.cells : [] });
    }
  }
  const warnings = [];
  const fields = Object.fromEntries(GA_INTAKE_FIELD_KEYS.map(k => [k, null]));
  const own = new Set(ownGstins.map(g => String(g ?? '').toUpperCase()).filter(Boolean));
  const ownNameKeys = ownNames.map(n => squash(n).toLowerCase()).filter(Boolean);
  const isOwnName = text => ownNameKeys.some(n => n && squash(text).toLowerCase().includes(n));

  // 1. Blocks: the seller's (the letterhead at the top, or after a "From:" label) and the buyer's (after "Bill To:" and the like).
  let block = 'top';
  const blocks = lines.map(l => {
    if (BUYER.test(l.text)) block = 'buyer';
    else if (SELLER.test(l.text)) block = 'seller';
    return block;
  });

  // 2. The party's GSTIN.
  const candidates = [];
  lines.forEach((l, i) => {
    for (const g of gaIntakeGstinsIn(l.text)) candidates.push({ ...g, index: i, line: l, block: blocks[i], labelled: /gst/i.test(l.text) });
  });
  const others = candidates.filter(c => !own.has(c.gstin));
  const distinct = [...new Set(others.map(c => c.gstin))];
  let party = null;
  if (distinct.length) {
    const sellerSide = others.filter(c => c.block !== 'buyer');
    const pick = sellerSide[0] ?? others[0];
    let confidence = sellerSide.length && new Set(sellerSide.map(c => c.gstin)).size === 1 ? (pick.labelled ? 0.95 : 0.85) : 0.55;
    if (!sellerSide.length) { confidence = 0.4; warnings.push('Every GSTIN on the document sits in the buyer\'s details: check which one is the supplier\'s.'); }
    if (pick.mended) confidence = Math.min(confidence, 0.6);
    party = pick;
    fields.party_gstin = fieldOf(pick.gstin, confidence, pick.line, pick.mended ? 'a GSTIN, once a misread character was mended' : 'a GSTIN that checks');
  }

  // 3. The party's name: after a seller label, else the name-like line nearest above the party's GSTIN in its block, else the
  //    first name-like line of the top.
  const nameLike = l => {
    const t = l.text.replace(/^m\/s\.?\s*/i, '');
    return /[a-z]{3,}/i.test(t) && t.length <= 90 && !TITLE.test(t) && !ADDRESS.test(t) && !NOT_A_NAME.test(t) && !/^\W/.test(t)
      && (t.replace(/[^0-9]/g, '').length < t.length / 3) && !isOwnName(t);
  };
  let nameField = null;
  for (const l of lines) {
    const after = afterLabel(l.text, SELLER);
    if (after != null) {
      const value = squash(after.replace(/^m\/s\.?\s*/i, '').replace(/\bgstin\b.*$/i, ''));
      if (value && /[a-z]{3,}/i.test(value) && !isOwnName(value)) { nameField = fieldOf(value, 0.85, l, 'its label'); break; }
    }
  }
  if (!nameField) {
    const end = party ? party.index : lines.findIndex((l, i) => blocks[i] === 'buyer');
    const top = lines.slice(0, end > 0 ? end : Math.min(lines.length, 12)).map((l, i) => ({ l, i })).filter(({ l, i }) => blocks[i] !== 'buyer' && nameLike(l));
    if (top.length) {
      const company = top.filter(({ l }) => COMPANY.test(l.text));
      const nearest = (company.length ? company : top)[party ? (company.length ? company : top).length - 1 : 0];
      nameField = fieldOf(nearest.l.text.replace(/^m\/s\.?\s*/i, ''), company.length ? 0.85 : 0.55, nearest.l,
        company.length ? 'the company name above its GSTIN' : 'the first name on the page');
    }
  }
  fields.party_name = nameField;

  // 4. The invoice number and the dates.
  for (const l of lines) {
    if (fields.invoice_no) break;
    for (const [re, conf] of [[INVOICE_NO, 0.9], [INVOICE_NO_LOOSE, 0.65]]) {
      const after = afterLabel(l.text, re);
      if (after == null) continue;
      const m = /^([A-Za-z0-9][A-Za-z0-9/\-_.]{0,40})/.exec(after.trim());
      if (m && /\d/.test(m[1]) && !/^date$/i.test(m[1])) { fields.invoice_no = fieldOf(m[1].replace(/[.,]$/, ''), conf, l, 'its label'); break; }
    }
  }
  const dateAfter = (re, conf, how) => {
    for (const l of lines) {
      const after = afterLabel(l.text, re);
      if (after == null) continue;
      const iso = gaIntakeDateIn(after);
      if (iso) return fieldOf(iso, conf, l, how);
    }
    return null;
  };
  fields.invoice_date = dateAfter(INVOICE_DATE, 0.92, 'its label') ?? dateAfter(ANY_DATE, 0.7, 'a "Date" label');
  if (!fields.invoice_date) {
    const first = lines.find(l => gaIntakeDateIn(l.text));
    if (first) fields.invoice_date = fieldOf(gaIntakeDateIn(first.text), 0.4, first, 'the first date on the page');
  }
  fields.due_date = dateAfter(DUE_DATE, 0.85, 'its label');

  // 5. Amounts on labelled lines: the taxes, the taxable value, the total.
  let rateSeen = null;
  const taxes = { cgst: [], sgst: [], igst: [] };
  for (const l of lines) {
    const t = l.text;
    const kind = /\bigst\b/i.test(t) ? 'igst' : /\bcgst\b/i.test(t) ? 'cgst' : /\b(sgst|utgst)\b/i.test(t) ? 'sgst' : null;
    if (!kind || /\btotal\b.*\b(cgst|sgst|igst)\b.*\b(cgst|sgst|igst)\b/i.test(t)) continue;
    const paise = lineMoney(t);
    if (paise == null) continue;
    taxes[kind].push({ paise, line: l, rate: linePercent(t) });
  }
  for (const [kind, key] of [['cgst', 'cgst_paise'], ['sgst', 'sgst_paise'], ['igst', 'igst_paise']]) {
    const found = taxes[kind];
    if (!found.length) continue;
    // A summary line usually comes last; several item lines with the tax add up to it, or stand alone.
    const last = found[found.length - 1];
    const sum = found.reduce((s, f) => s + f.paise, 0);
    const pick = found.length > 1 && found.slice(0, -1).reduce((s, f) => s + f.paise, 0) === last.paise ? last : found.length > 1 ? null : last;
    fields[key] = pick ? fieldOf(pick.paise, 0.82, pick.line, 'its label') : fieldOf(sum, 0.55, last.line, 'the tax lines added up');
    if (rateSeen == null && last.rate != null) rateSeen = { rate: kind === 'igst' ? last.rate : last.rate * 2, line: last.line };
  }
  const labelled = labels => {
    let best = null;
    for (const l of lines) {
      for (const [re, conf] of labels) {
        if (!re.test(l.text)) continue;
        const paise = lineMoney(l.text);
        if (paise == null) continue;
        if (!best || conf > best.confidence || (conf === best.confidence && paise > best.value)) best = fieldOf(paise, conf, l, 'its label');
        break;
      }
    }
    return best;
  };
  fields.taxable_paise = labelled(TAXABLE_LABELS);
  fields.total_paise = labelled(TOTAL_LABELS);
  const tax = ['cgst_paise', 'sgst_paise', 'igst_paise'].reduce((s, k) => s + (fields[k]?.value ?? 0), 0);
  if (!fields.taxable_paise && fields.total_paise && tax > 0) {
    fields.taxable_paise = { ...fieldOf(fields.total_paise.value - tax, 0.5, null, 'worked out: total less tax'), page: fields.total_paise.page, snippet: fields.total_paise.snippet };
  }

  // 6. HSN / SAC: on its own label, or in the column under an HSN heading.
  for (const l of lines) {
    const m = /\b(?:hsn|sac)(?:\s*\/\s*sac)?(?:\s*code)?\s*[:\-]?\s*(\d{4,8})\b/i.exec(l.text);
    if (m) { fields.hsn = fieldOf(m[1], 0.85, l, 'its label'); break; }
  }
  if (!fields.hsn) {
    const headAt = lines.findIndex(l => l.cells.some(c => /^(hsn|sac|hsn\s*\/\s*sac|hsn\s*code|hsn\/sac\s*code)$/i.test(squash(c.str))));
    if (headAt >= 0) {
      const head = lines[headAt].cells.find(c => /^(hsn|sac|hsn\s*\/\s*sac|hsn\s*code|hsn\/sac\s*code)$/i.test(squash(c.str)));
      const codes = [];
      for (const l of lines.slice(headAt + 1, headAt + 40)) {
        if (/\b(total|taxable|cgst|sgst|igst)\b/i.test(l.text) && !l.cells.some(c => Math.abs(c.x - head.x) <= 25 && /^\d{4,8}$/.test(c.str))) break;
        const cell = l.cells.find(c => Math.abs(c.x - head.x) <= 25 && /^\d{4,8}$/.test(squash(c.str)));
        if (cell) codes.push({ code: squash(cell.str), line: l });
      }
      if (codes.length) {
        fields.hsn = fieldOf(codes[0].code, 0.8, codes[0].line, 'the HSN column');
        const more = [...new Set(codes.map(c => c.code))];
        if (more.length > 1) warnings.push(`The invoice has more than one HSN/SAC code (${more.join(', ')}): the draft takes the first; split the lines in the bill form.`);
      }
    }
  }

  // 7. The GST rate and the place of supply.
  if (rateSeen) fields.gst_rate = fieldOf(rateSeen.rate, 0.8, rateSeen.line, 'the tax line');
  else if (fields.taxable_paise?.value > 0 && tax > 0) {
    const worked = round2((tax * 100) / fields.taxable_paise.value);
    const known = [0.25, 1.5, 3, 5, 12, 18, 28, 40].find(r => Math.abs(r - worked) < 0.05);
    if (known != null) fields.gst_rate = { ...fieldOf(known, 0.6, null, 'worked out: tax over the taxable value'), page: fields.taxable_paise.page };
  }
  for (const l of lines) {
    const after = afterLabel(l.text, /\bplace\s+of\s+supply\b\s*[:\-]?\s*/i);
    if (after == null) continue;
    const code = /\((\d{2})\)/.exec(after)?.[1] ?? /^\s*(\d{2})\b/.exec(after)?.[1];
    let value = code && STATE_CODES.has(code) ? code : null;
    if (!value && states) {
      const name = squash(after).toLowerCase();
      for (const [c, n] of Object.entries(states)) if (n && name.startsWith(String(n).toLowerCase())) { value = c; break; }
    }
    if (value) { fields.place_of_supply = fieldOf(value, 0.85, l, 'its label'); break; }
  }
  if (!fields.place_of_supply) {
    const buyer = others.find(c => c.block === 'buyer') ?? candidates.find(c => own.has(c.gstin));
    if (buyer) fields.place_of_supply = fieldOf(buyer.gstin.slice(0, 2), 0.5, buyer.line, "the buyer's GSTIN");
  }

  // 8. Do the figures agree with one another? They raise or lower each other's confidence, and a disagreement is said.
  const total = fields.total_paise?.value;
  const taxable = fields.taxable_paise?.value;
  if (total != null && taxable != null) {
    const diff = total - (taxable + tax);
    if (Math.abs(diff) <= 100) {
      for (const k of ['taxable_paise', 'cgst_paise', 'sgst_paise', 'igst_paise', 'total_paise']) {
        if (fields[k]) fields[k] = { ...fields[k], confidence: round2(Math.max(fields[k].confidence, 0.93)) };
      }
    } else {
      warnings.push(`Taxable value plus tax is ${(taxable + tax) / 100} and the total reads ${total / 100}: check both before the draft is made.`);
      fields.total_paise = { ...fields.total_paise, confidence: round2(fields.total_paise.confidence * 0.8) };
    }
  }
  if (fields.cgst_paise && fields.sgst_paise && Math.abs(fields.cgst_paise.value - fields.sgst_paise.value) > 1) {
    warnings.push('CGST and SGST should be equal halves, and they read differently.');
  }
  if (fields.igst_paise?.value > 0 && (fields.cgst_paise?.value > 0 || fields.sgst_paise?.value > 0)) {
    warnings.push('The document reads both IGST and CGST/SGST: an invoice carries one or the other.');
  }
  if (fields.gst_rate && taxable > 0 && tax > 0) {
    const expected = Math.round((taxable * fields.gst_rate.value) / 100);
    if (Math.abs(expected - tax) <= 100) fields.gst_rate = { ...fields.gst_rate, confidence: round2(Math.max(fields.gst_rate.confidence, 0.9)) };
  }
  if (party && fields.place_of_supply) {
    // Intra-state is CGST + SGST; inter-state is IGST: a document that says otherwise is worth a look.
    const intra = party.gstin.slice(0, 2) === fields.place_of_supply.value;
    if (intra && fields.igst_paise?.value > 0) warnings.push('The supplier and the place of supply are in the same state, yet the document charges IGST.');
    if (!intra && (fields.cgst_paise?.value > 0)) warnings.push('The supplier and the place of supply are in different states, yet the document charges CGST and SGST.');
  }
  return { fields, warnings, text_chars: lines.reduce((n, l) => n + l.text.length, 0), lines: lines.length };
}

// The mean confidence of the fields found, for a list (null when none was found).
export function gaIntakeConfidence(fields) {
  const found = Object.values(fields ?? {}).filter(f => f && typeof f.confidence === 'number');
  return found.length ? round2(found.reduce((s, f) => s + f.confidence, 0) / found.length) : null;
}

// ── From the reading to a purchase bill (S2's form, lib arap.js) ─────────────────────────────

// The value of a field, or null.
export const gaIntakeValue = (fields, key) => (fields && has(fields, key) && fields[key] ? fields[key].value : null);

// The party ledger a reading points at: the one ledger with the party's GSTIN, else the one whose name is the party's name (any
// capitals and spacing). `parties` are { id, name, gstin }. null when none, or when two answer.
export function gaIntakePartyOf(fields, parties) {
  const list = Array.isArray(parties) ? parties : [];
  const gstin = String(gaIntakeValue(fields, 'party_gstin') ?? '').toUpperCase();
  if (gstin) {
    const hits = list.filter(p => String(p.gstin ?? '').toUpperCase() === gstin);
    if (hits.length === 1) return { ledger_id: hits[0].id, how: 'gstin' };
  }
  const name = squash(gaIntakeValue(fields, 'party_name')).toLowerCase().replace(/[.\s]+$/, '');
  if (name) {
    const hits = list.filter(p => squash(p.name).toLowerCase().replace(/[.\s]+$/, '') === name);
    if (hits.length === 1) return { ledger_id: hits[0].id, how: 'name' };
  }
  return null;
}

// The review form a reading fills (the inbox's own fields, which the server turns into S2's purchase bill or receipt):
//   { kind, party_ledger_id, date, bill_no, bill_date, due_date, place_of_supply, ledger_id, hsn_sac, taxable_paise, gst_rate,
//     total_paise, narration }
// `kind` is 'purchase' (a supplier's tax invoice), 'expense' (an expense bill) or 'receipt'. `today` is the date to fall back on.
export function gaIntakeFormFrom(fields, { kind = 'purchase', parties = [], today = null, lastLedgerOf = null } = {}) {
  const party = gaIntakePartyOf(fields, parties);
  const billDate = gaIntakeValue(fields, 'invoice_date');
  const taxable = gaIntakeValue(fields, 'taxable_paise');
  const tax = ['cgst_paise', 'sgst_paise', 'igst_paise'].reduce((s, k) => s + (gaIntakeValue(fields, k) ?? 0), 0);
  const total = gaIntakeValue(fields, 'total_paise') ?? (taxable != null ? taxable + tax : null);
  const partyName = gaIntakeValue(fields, 'party_name');
  const billNo = gaIntakeValue(fields, 'invoice_no');
  return {
    kind,
    party_ledger_id: party?.ledger_id ?? null,
    party_how: party?.how ?? null,
    date: billDate || today,
    bill_no: billNo ?? '',
    bill_date: billDate ?? '',
    due_date: gaIntakeValue(fields, 'due_date') ?? '',
    place_of_supply: gaIntakeValue(fields, 'place_of_supply') ?? '',
    ledger_id: party && typeof lastLedgerOf === 'function' ? lastLedgerOf(party.ledger_id) ?? null : null,
    hsn_sac: gaIntakeValue(fields, 'hsn') ?? '',
    taxable_paise: kind === 'receipt' ? null : taxable,
    gst_rate: gaIntakeValue(fields, 'gst_rate'),
    total_paise: total,
    amount_paise: kind === 'receipt' ? total : null,
    narration: [kind === 'receipt' ? 'Receipt' : 'Bill', billNo, partyName ? `from ${partyName}` : null].filter(Boolean).join(' '),
  };
}
