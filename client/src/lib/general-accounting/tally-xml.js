// Tally's XML exports, read in the browser (design 2026-11-20 §8.8; master design rows A "Migration", B53, C1): the masters (groups,
// ledgers with their GSTIN, PAN, state and opening balance, voucher types) and the Day Book (vouchers with their lines, bill
// allocations and GUIDs), as the rows the Migration screen sends to POST /general-accounting/migration/imports. The server checks every
// row again (server/src/ga-migration.js): this file reads; it decides nothing about the books.
//
// A dependency-free XML reader, written for Tally's files:
//   • streaming-safe: gaTallyXmlReader() takes the text in pieces (feed(chunk) … end()), holds only the record it is in the middle of
//     (one VOUCHER, LEDGER, GROUP or VOUCHERTYPE) and keeps what each record says in a few small fields, so a year's Day Book of
//     hundreds of megabytes is read in pieces without building a tree of the whole file; gaReadTallyXmlFile(blob) does that for a File.
//   • lenient where Tally is: an '&' that starts no entity is the character itself ("Duties & Taxes" is written raw by some exports),
//     the control characters Tally writes as &#4; are dropped, a stray closing tag is ignored, and CDATA, comments, processing
//     instructions and a DOCTYPE are understood. UTF-8, UTF-16 (little or big endian, with or without a byte-order mark) are told
//     apart by the first bytes (gaXmlEncodingOf), since Tally's own export writes UTF-16.
//
// Tally's sign (TallyPrime's XML): a ledger entry's AMOUNT is NEGATIVE for a debit, with ISDEEMEDPOSITIVE Yes, and positive for a
// credit, with ISDEEMEDPOSITIVE No. The AMOUNT's sign is taken as the truth; an ISDEEMEDPOSITIVE that disagrees (Tally writes it so on
// many a round-off line) is said as a note of the voucher, not a problem: nothing is left for a person to fix.
//
// Tally's third decimal: Tally keeps a figure it works out (a tax, a quantity times a rate) to a thousandth of a rupee, and each
// voucher balances to it. The books here keep whole paise, so each amount is read to the paisa, half away from zero (gaTallyAmount),
// and a voucher that balanced to the thousandth but is a paisa or two out once its lines are rounded has that left over put on its
// round-off line, or else on its largest line that had a third decimal and carries no bills (a party's bills stay Tally's): said as a
// note. A voucher that did not balance to the thousandth is left as it is, for the check to say so. An opening balance follows the same sign: OPENINGBALANCE -1,18,000 is ₹1,18,000 Dr. Here a debit is a positive number
// of paise (opening_paise, a bill's signed amount: Dr positive, Cr negative, as the opening import's bills are).
//
// What a record becomes:
//   group         { row_no, name, parent }
//   ledger        { row_no, name, parent, gstin, pan, state_name, gst_registration_type, bill_wise, credit_days, opening_paise,
//                   opening_bills: [{ name, bill_date, due_date, amount_paise }], mailing_name, address, pincode, email, phone, aliases,
//                   problems: [sentence], notes: [sentence] }
//   voucher_type  { row_no, name, parent }
//   voucher       { row_no, source_key (the GUID), remote_id, tally_type, number, date, narration, reference, reference_date,
//                   party_name, cancelled, optional, lines: [{ ledger_name, debit_paise, credit_paise,
//                   bills: [{ name, type, amount_paise, due_date, credit_days, side }], gst?, inv? }], inventory, header,
//                   problems: [sentence], notes: [sentence] }
//                   A ledger entry that carries GST of its own (an expense or freight line) has gst: { igst, cgst, sgst, cess, taxability,
//                   hsn_sac, from: 'entry' }; an inventory entry's accounting allocation line has inv, the index of its entry in inventory.
//   inventory     [{ item_name, ledger_name, descriptions, hsn, taxability, gst: { igst, cgst, sgst, cess }, qty_e3, unit, actual_qty_e3,
//                   alternate: { qty_e3, unit } | null, rate, rate_per, amount_line, packages, order, more_orders, problems }]: a voucher's
//                   item lines, with amount_line the index in lines of its allocation (its paise are the balanced figure), and order
//                   { no, due_date, preclosure_qty_e3, preclosure_date, closure_reason } | null from its first batch allocation. Tally's
//                   empty entry (no stock item, no amount: an accounting invoice carries one) is no item line and is left out.
//   header        { bill_to, ship_to, dispatch_from (each { name, lines, place, state, pin, gstin } | null), shipped_by, vehicle_no,
//                   destination, buyer_order_no, buyer_order_date, lr_no, lr_date, delivery_terms, payment_due, irn, ewb } | null: an
//                   invoice's, a bill's or a note's own details as Tally keeps them. ship_to is the consignee (BASICBUYERADDRESS.LIST,
//                   CONSIGNEE*), which is what Tally's e-way bill names where the two blocks differ; irn { irn, ack_no, ack_date, signed_qr,
//                   cancelled, cancel_date, cancel_reason, cancel_code } | null; ewb [{ number, date, valid_upto, cancelled, mode, vehicle_no,
//                   vehicle_type, transporter_id, distance_km, from_place, from_pin, to_place, to_pin }]
//   stock_item    { row_no, guid, name, aliases, parent, category, base_unit, description, hsn, gst_rate, taxability, problems, notes }
//   stock_group   { row_no, guid, name, parent, base_unit, hsn, gst_rate, taxability }
//   unit          { row_no, guid, name, decimals, uqc, notes }
// A ledger also carries gst: { applicable, rate, taxability, hsn_sac, type_of_supply } | null, its own GST settings (a freight ledger's).
// A problem is something the file says that a person must look at (the check stages it as an error); a note is what the reading did
// to a figure, or a word of Tally's it read past (staged as a warning).
// A bill allocation's type is new_ref, agst_ref, advance or on_account (Tally's New Ref, Agst Ref, Advance, On Account); its
// amount is positive paise and `side` says whether it is on the line's side ('dr' or 'cr').
//
// Pure ESM, no React, no DOM, no bare imports: the server tests import this file by relative path and the browser bundles it as
// written. Own-property checks are Object.prototype.hasOwnProperty.call, never Object.hasOwn (the ERP's browser baseline).

import { gaIsValidDate } from './fy.js';
import { GA_MAX_PAISE } from './money.js';

// The records this reader keeps, and the ones it only counts (a cost centre, a godown: not the books' business here). Stock items,
// stock groups and units are kept since the items import (design 2026-11-27 §8.2).
const GA_TALLY_KEPT = Object.freeze(['VOUCHER', 'LEDGER', 'GROUP', 'VOUCHERTYPE', 'STOCKITEM', 'STOCKGROUP', 'UNIT']);
const GA_TALLY_COUNTED = Object.freeze(['COSTCENTRE', 'COSTCATEGORY', 'STOCKCATEGORY', 'GODOWN',
  'CURRENCY', 'BUDGET', 'EMPLOYEE', 'ATTENDANCETYPE', 'PAYHEAD', 'TAXUNIT', 'TAXCLASSIFICATION', 'COMPANY']);
const GA_RECORD = new Set([...GA_TALLY_KEPT, ...GA_TALLY_COUNTED]);

// What one file may hold before the reader stops: far past a real year's export, short of what a browser tab can carry. `lines` and
// `inventory` are per voucher.
export const GA_TALLY_LIMITS = Object.freeze({
  vouchers: 50000, ledgers: 20000, groups: 5000, voucher_types: 2000, nodes: 200000, lines: 500,
  stock_items: 20000, stock_groups: 5000, units: 2000, inventory: 500,
});

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

// ── Text ─────────────────────────────────────────────────────────────────────────────────────

const GA_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' });

// XML text with its entities read: the five of XML (and &nbsp;), and numeric ones. An '&' that starts nothing it knows stays as
// it is. The control characters a numeric entity can carry (Tally writes &#4; in some exports) are dropped, but for tab, line feed
// and carriage return.
export function gaXmlText(raw) {
  if (typeof raw !== 'string' || raw.indexOf('&') === -1) return typeof raw === 'string' ? raw : '';
  return raw.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,8});/g, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (!Number.isInteger(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return '';
      return String.fromCodePoint(code);
    }
    return has(GA_ENTITIES, name) ? GA_ENTITIES[name] : whole;
  });
}

// The encoding of a file from its first bytes: a byte-order mark if there is one, else UTF-16 when every other byte of the first
// few is zero (an XML file starts with '<'), else UTF-8. `bytes` is a Uint8Array (or anything indexable with a length).
export function gaXmlEncodingOf(bytes) {
  const b = bytes ?? [];
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  if (b.length >= 4 && b[0] !== 0 && b[1] === 0 && b[2] !== 0 && b[3] === 0) return 'utf-16le';
  if (b.length >= 4 && b[0] === 0 && b[1] !== 0 && b[2] === 0 && b[3] !== 0) return 'utf-16be';
  return 'utf-8';
}

// ── The tokenizer ────────────────────────────────────────────────────────────────────────────

// Where a tag ends: the first '>' outside quotes, from `from`; -1 when the text so far does not hold it.
function gaTagEnd(s, from) {
  let quote = '';
  for (let i = from; i < s.length; i += 1) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '>') return i;
  }
  return -1;
}

const GA_ATTR = /([^\s=/]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;

function gaAttrsOf(text) {
  const attrs = {};
  GA_ATTR.lastIndex = 0;
  let m;
  while ((m = GA_ATTR.exec(text)) !== null) {
    const name = m[1].toUpperCase();
    const value = m[2] ?? m[3] ?? m[4];
    attrs[name] = value == null ? '' : gaXmlText(value);
  }
  return attrs;
}

// A push tokenizer: feed(chunk) as the text arrives, end() when it is all in. It calls open(name, attrs), text(text) and
// close(name), the names in capitals. Text is handed over with its entities read; whitespace between tags is handed over too, and
// the record builder ignores what it does not need. Nothing is lost at a chunk's edge: a tag, a comment or an entity cut in two is
// kept until the next chunk completes it.
export function gaXmlTokenizer({ open, text, close }) {
  let buf = '';
  const emitText = t => { if (t) text(gaXmlText(t)); };
  function tag(inner) {
    if (inner[0] === '/') { close(inner.slice(1).trim().toUpperCase()); return; }
    const self = inner.endsWith('/');
    const body = self ? inner.slice(0, -1) : inner;
    const m = /^\s*([^\s/>]+)/.exec(body);
    if (!m) return;
    const name = m[1].toUpperCase();
    open(name, gaAttrsOf(body.slice(m[0].length)));
    if (self) close(name);
  }
  function pump(final) {
    const s = buf;
    let i = 0;
    while (i < s.length) {
      const lt = s.indexOf('<', i);
      if (lt === -1) {
        // Text to the end: keep a trailing '&…' that may be an entity cut in two, unless this is the last of it.
        let cut = s.length;
        if (!final) {
          const amp = s.lastIndexOf('&');
          if (amp >= i && s.indexOf(';', amp) === -1 && s.length - amp < 12) cut = amp;
        }
        emitText(s.slice(i, cut));
        i = cut;
        break;
      }
      if (lt > i) emitText(s.slice(i, lt));
      if (!final && s.length - lt < 12 && gaTagEnd(s, lt + 1) === -1) { i = lt; break; }
      if (s.startsWith('<!--', lt)) {
        const end = s.indexOf('-->', lt + 4);
        if (end === -1) { i = final ? s.length : lt; break; }
        i = end + 3; continue;
      }
      if (s.startsWith('<![CDATA[', lt)) {
        const end = s.indexOf(']]>', lt + 9);
        if (end === -1) { if (final) { text(s.slice(lt + 9)); i = s.length; } else i = lt; break; }
        text(s.slice(lt + 9, end));
        i = end + 3; continue;
      }
      if (s.startsWith('<?', lt)) {
        const end = s.indexOf('?>', lt + 2);
        if (end === -1) { i = final ? s.length : lt; break; }
        i = end + 2; continue;
      }
      if (s.startsWith('<!', lt)) {
        const end = s.indexOf('>', lt + 2);
        if (end === -1) { i = final ? s.length : lt; break; }
        i = end + 1; continue;
      }
      const end = gaTagEnd(s, lt + 1);
      if (end === -1) { i = final ? s.length : lt; break; }
      tag(s.slice(lt + 1, end));
      i = end + 1;
    }
    buf = s.slice(i);
  }
  return {
    feed(chunk) {
      if (typeof chunk !== 'string' || chunk === '') return;
      buf += chunk;
      pump(false);
    },
    end() { pump(true); buf = ''; },
  };
}

// ── Values ───────────────────────────────────────────────────────────────────────────────────

const yes = v => /^\s*yes\s*$/i.test(String(v ?? ''));
const no = v => /^\s*no\s*$/i.test(String(v ?? ''));
const clean = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// A Tally amount to signed paise (as Tally signs it: a debit negative), or null when it cannot be read. Plain "-105000.00", grouped
// "1,05,000.00", with a currency sign, or a foreign-currency entry "-$1,000.00 @ ₹ 82.00/$ = -₹ 82,000.00", whose figure in the
// books' own currency is the one after the last '='. Tally's third decimal is read to the paisa, half away from zero ("12.345" is
// 1235 paise, "-12.345" is -1235); a fourth decimal that is not zero is no figure of the books. Whole paise by integer arithmetic: a
// figure is never made a float.
export function gaTallyAmount(raw) {
  const milli = gaTallyMilli(raw);
  return milli === null ? null : gaPaiseOfMilli(milli);
}

// The same amount in thousandths of a rupee, signed as Tally signs it, or null: what a voucher is balanced to before its lines are
// rounded (gaTallyVoucherOf).
function gaTallyMilli(raw) {
  let s = typeof raw === 'number' ? String(raw) : clean(raw);
  if (s === '') return 0;
  if (s.includes('=')) s = s.slice(s.lastIndexOf('=') + 1);
  s = s.replace(/[₹$€£]|\bRs\.?|\bINR\b|\s/gi, '').replace(/[a-z/@]+$/i, '');
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) { negative = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  s = s.replace(/,/g, '');
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const decimals = m[2] ?? '';
  if (/[1-9]/.test(decimals.slice(3))) return null;   // a fourth decimal that is not zero: not a figure of the books
  const milli = Number(m[1]) * 1000 + Number(decimals.slice(0, 3).padEnd(3, '0'));
  if (!Number.isSafeInteger(milli) || Math.floor(milli / 10) >= GA_MAX_PAISE) return null;
  return negative ? 0 - milli : milli;
}

// Thousandths of a rupee to paise, half away from zero, in whole numbers.
function gaPaiseOfMilli(milli) {
  const abs = Math.abs(milli);
  const paise = Math.floor(abs / 10) + (abs % 10 >= 5 ? 1 : 0);
  return milli < 0 ? 0 - paise : paise;
}
const gaHasThird = milli => milli !== null && milli % 10 !== 0;

// A Tally date (YYYYMMDD, as its XML writes every date) as 'YYYY-MM-DD', or null. A date already written YYYY-MM-DD, or
// D-Mon-YYYY (as some reports print it), is taken too.
const GA_MONTHS = Object.freeze({ jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 });
const pad2 = n => String(n).padStart(2, '0');
export function gaTallyXmlDate(raw) {
  const s = clean(raw);
  let m;
  let iso = null;
  if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) iso = `${m[1]}-${m[2]}-${m[3]}`;
  else if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) iso = s;
  else if ((m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(s)) && has(GA_MONTHS, m[2].toLowerCase())) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    iso = `${year}-${pad2(GA_MONTHS[m[2].toLowerCase()])}-${pad2(Number(m[1]))}`;
  }
  return iso && gaIsValidDate(iso) ? iso : null;
}

// A day plus whole days, 'YYYY-MM-DD' in and out (the calendar's own arithmetic, in UTC so no clock change moves it).
export function gaTallyAddDays(day, days) {
  if (!gaIsValidDate(day) || !Number.isInteger(days)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

// A credit period as Tally writes it ("30 Days", "30", "45 days") to whole days, or null. A date written there ("20261210") is a
// due date, not a period: gaTallyDueOf reads that.
export function gaTallyCreditDays(raw) {
  const m = /^\s*(\d{1,4})\s*(day|days)?\s*$/i.exec(String(raw ?? ''));
  return m ? Number(m[1]) : null;
}

// A bill's due date: the credit period after the bill's date, or the date the period field names itself.
export function gaTallyDueOf(billDate, creditPeriod) {
  const named = gaTallyXmlDate(creditPeriod);
  if (named && /^\d{8}$/.test(clean(creditPeriod))) return named;
  const days = gaTallyCreditDays(creditPeriod);
  return days != null && billDate ? gaTallyAddDays(billDate, days) : null;
}

// Tally's bill types, in one spelling.
const GA_BILL_TYPES = Object.freeze({ 'new ref': 'new_ref', 'agst ref': 'agst_ref', 'against ref': 'agst_ref', advance: 'advance', 'on account': 'on_account' });
export const GA_TALLY_BILL_TYPES = Object.freeze(['new_ref', 'agst_ref', 'advance', 'on_account']);
export const GA_TALLY_BILL_LABELS = Object.freeze({ new_ref: 'New Ref', agst_ref: 'Agst Ref', advance: 'Advance', on_account: 'On Account' });
export function gaTallyBillType(raw) {
  const key = clean(raw).toLowerCase().replace(/\./g, '');
  return has(GA_BILL_TYPES, key) ? GA_BILL_TYPES[key] : null;
}

// Tally's word for "none" ("Not Applicable", written with a control character Tally's export drops) as nothing.
const notApplicable = v => /^not\s+applicable$/i.test(v);
const orNone = v => (v && !notApplicable(v) ? v : null);

// One side of a Tally quantity ("5,000.000 Nos") to { qty_e3, unit }: thousandths, signed, and the unit as written; null when the number
// can't be read or has a fourth decimal that is not zero.
function gaQtyPart(part) {
  const m = /^([+-]?)(\d[\d,]*)(?:\.(\d+))?\s*(.*)$/.exec(clean(part));
  if (!m) return null;
  const decimals = m[3] ?? '';
  if (/[1-9]/.test(decimals.slice(3))) return null;
  const e3 = Number(m[2].replace(/,/g, '')) * 1000 + Number(decimals.slice(0, 3).padEnd(3, '0'));
  if (!Number.isSafeInteger(e3)) return null;
  return { qty_e3: m[1] === '-' && e3 !== 0 ? 0 - e3 : e3, unit: clean(m[4]) || null };
}

// A Tally quantity as its XML writes it (' 5000 NOS', '5,000.000 Nos', and '500.00 KGS =  1000.00 SHT': the billed quantity in the item's
// unit, = the same in its alternate unit) to { qty_e3, unit, alternate: { qty_e3, unit } | null }, or null when it can't be read.
export function gaTallyQty(raw) {
  const s = clean(raw);
  if (!s) return null;
  const at = s.indexOf('=');
  const main = gaQtyPart(at === -1 ? s : s.slice(0, at));
  if (!main) return null;
  const alt = at === -1 ? null : gaQtyPart(s.slice(at + 1));
  return { qty_e3: main.qty_e3, unit: main.unit, alternate: alt ? { qty_e3: alt.qty_e3, unit: alt.unit } : null };
}

// A Tally rate ('2.45/NOS', '₹ 1,250.50/KGS', a foreign one '$1.00 = ₹ 82.00/NOS') to { rate, per, rounded }: the rate a decimal string
// of at most four decimals (a fifth is rounded half away from zero, and `rounded` says so), and the unit it is per; null when unreadable.
export function gaTallyRate(raw) {
  let s = clean(raw);
  if (!s) return null;
  if (s.includes('=')) s = s.slice(s.lastIndexOf('=') + 1);
  const slash = s.indexOf('/');
  const per = slash === -1 ? null : clean(s.slice(slash + 1)) || null;
  const figure = (slash === -1 ? s : s.slice(0, slash)).replace(/[₹$€£]|\bRs\.?|\bINR\b|\s/gi, '').replace(/,/g, '');
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(figure);
  if (!m) return null;
  const sign = m[1] === '-' ? '-' : '';
  const decimals = m[3] ?? '';
  if (decimals.length <= 4) return { rate: `${sign}${m[2]}${decimals ? `.${decimals}` : ''}`, per, rounded: false };
  const e4 = Number(m[2]) * 10000 + Number(decimals.slice(0, 4)) + (Number(decimals[4]) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(e4)) return null;
  return { rate: `${sign}${Math.floor(e4 / 10000)}.${String(e4 % 10000).padStart(4, '0')}`, per, rounded: true };
}

// A due date as Tally writes one on an order line or an invoice ('30 Days' counted from `fromDate`, '5-Dec-26', '15-Jan-2027',
// '20270115') as 'YYYY-MM-DD', or null: "Not Applicable", a period with no date to count from, words.
export function gaTallyDueText(raw, fromDate) {
  const s = clean(raw);
  if (!s || notApplicable(s)) return null;
  const named = gaTallyXmlDate(s);
  if (named) return named;
  const days = gaTallyCreditDays(s);
  return days != null && gaIsValidDate(fromDate) ? gaTallyAddDays(fromDate, days) : null;
}

// An e-way bill's transport mode as Tally writes it ("1 - Road") to the portal's word: 1 road, 2 rail, 3 air, 4 ship; else null.
const GA_TRANSPORT_MODES = Object.freeze({ 1: 'road', 2: 'rail', 3: 'air', 4: 'ship' });
function gaTallyTransportMode(raw) {
  const m = /^\s*([1-4])\b/.exec(String(raw ?? ''));
  return m ? GA_TRANSPORT_MODES[m[1]] : null;
}

// ── Records ──────────────────────────────────────────────────────────────────────────────────

// A record's tree: { name, attrs, text, kids }, built while the record is open and let go once it is read.
const node = (name, attrs) => ({ name, attrs, text: '', kids: [] });
const kidsOf = (n, ...names) => n.kids.filter(k => names.includes(k.name));
const kidOf = (n, ...names) => n.kids.find(k => names.includes(k.name)) ?? null;
// The text of the first child of one of these names, trimmed and spaced once; '' when none.
const textOf = (n, ...names) => {
  const k = kidOf(n, ...names);
  return k ? clean(k.text) : '';
};
// The text of a child list's first entry: <ADDRESS.LIST><ADDRESS>…</ADDRESS><ADDRESS>…</ADDRESS></ADDRESS.LIST> → each line.
const listTexts = (n, list, item) => kidsOf(n, list).flatMap(l => kidsOf(l, item).map(k => clean(k.text))).filter(Boolean);

// A record's name: its NAME attribute, a NAME child, or the first name of its LANGUAGENAME.LIST.
function nameOf(n) {
  const attr = clean(n.attrs.NAME);
  if (attr) return attr;
  const own = textOf(n, 'NAME');
  if (own) return own;
  const names = kidsOf(n, 'LANGUAGENAME.LIST').flatMap(l => kidsOf(l, 'NAME.LIST').flatMap(x => kidsOf(x, 'NAME').map(k => clean(k.text))));
  return names.find(Boolean) ?? '';
}
const aliasesOf = (n, name) => [...new Set(kidsOf(n, 'LANGUAGENAME.LIST')
  .flatMap(l => kidsOf(l, 'NAME.LIST').flatMap(x => kidsOf(x, 'NAME').map(k => clean(k.text)))))].filter(a => a && a !== name);

export function gaTallyGroupOf(n, rowNo) {
  return { row_no: rowNo, name: nameOf(n), parent: textOf(n, 'PARENT') };
}

export function gaTallyVoucherTypeOf(n, rowNo) {
  return { row_no: rowNo, name: nameOf(n), parent: textOf(n, 'PARENT') };
}

// ── GST settings, as a master or an entry keeps them ─────────────────────────────────────────

// A GST rate as Tally writes one (' 18', '0.25') as a number, or null.
const gaRateNum = raw => { const s = clean(raw); return /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : null; };
// Tally's duty heads, in one spelling: CGST, SGST/UTGST, IGST and Cess (and the names a Duties & Taxes ledger uses for them).
const GA_DUTY_HEADS = Object.freeze({
  cgst: 'cgst', 'central tax': 'cgst', sgst: 'sgst', utgst: 'sgst', 'sgst/utgst': 'sgst', 'state tax': 'sgst', igst: 'igst', 'integrated tax': 'igst',
  cess: 'cess',
});
// The rates of the RATEDETAILS.LIST entries under a node, by head: { igst, cgst, sgst, cess }, each a number or null.
function gaRatesOf(parent) {
  const out = { igst: null, cgst: null, sgst: null, cess: null };
  for (const r of kidsOf(parent, 'RATEDETAILS.LIST')) {
    const head = textOf(r, 'GSTRATEDUTYHEAD').toLowerCase();
    const rate = gaRateNum(textOf(r, 'GSTRATE'));
    if (has(GA_DUTY_HEADS, head) && rate !== null && out[GA_DUTY_HEADS[head]] === null) out[GA_DUTY_HEADS[head]] = rate;
  }
  return out;
}
const gaAnyRate = r => r.igst !== null || r.cgst !== null || r.sgst !== null || r.cess !== null;
// The whole rate: IGST's, else CGST's and SGST's together.
const gaIgstOf = r => r.igst ?? (r.cgst !== null && r.sgst !== null ? r.cgst + r.sgst : null);
const newestFirst = (a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : 0);
// The latest of a master's dated GST settings (GSTDETAILS.LIST, by APPLICABLEFROM): { rates, taxability }, or null when it has none. An
// item or group whose latest settings say "as per the stock group" has no rate of its own there.
function gaLatestGst(n) {
  const none = { igst: null, cgst: null, sgst: null, cess: null };
  const sets = kidsOf(n, 'GSTDETAILS.LIST').map(g => ({
    from: gaTallyXmlDate(textOf(g, 'APPLICABLEFROM')) ?? '',
    taxability: orNone(textOf(g, 'TAXABILITY')),
    rates: kidsOf(g, 'STATEWISEDETAILS.LIST').map(gaRatesOf).find(gaAnyRate) ?? none,
  })).sort(newestFirst);
  return sets[0] ?? null;
}
// The HSN or SAC of a master: its latest dated HSNDETAILS.LIST that names a code, or null.
function gaLatestHsn(n) {
  const sets = kidsOf(n, 'HSNDETAILS.LIST').map(h => ({ from: gaTallyXmlDate(textOf(h, 'APPLICABLEFROM')) ?? '', code: textOf(h, 'HSNCODE').replace(/\s+/g, '') }))
    .filter(h => h.code).sort(newestFirst);
  return sets[0]?.code ?? null;
}
// A ledger's own GST settings (a freight or expense ledger's: GSTAPPLICABLE, the latest GSTDETAILS.LIST and HSNDETAILS.LIST,
// GSTTYPEOFSUPPLY), or null when it keeps none.
function gaLedgerGst(n) {
  const said = textOf(n, 'GSTAPPLICABLE');
  const latest = gaLatestGst(n);
  const gst = {
    applicable: notApplicable(said) ? false : /applicable/i.test(said) ? true : null,
    rate: latest ? gaIgstOf(latest.rates) : null,
    taxability: latest?.taxability ?? null,
    hsn_sac: gaLatestHsn(n),
    type_of_supply: orNone(textOf(n, 'GSTTYPEOFSUPPLY')),
  };
  return Object.values(gst).some(v => v !== null) ? gst : null;
}

// ── Stock items, stock groups and units ──────────────────────────────────────────────────────

export function gaTallyStockItemOf(n, rowNo) {
  const name = nameOf(n);
  const gst = gaLatestGst(n);
  return {
    row_no: rowNo,
    guid: textOf(n, 'GUID'),
    name,
    aliases: aliasesOf(n, name),
    parent: orNone(textOf(n, 'PARENT')) ?? '',
    category: orNone(textOf(n, 'CATEGORY')) ?? '',
    base_unit: orNone(textOf(n, 'BASEUNITS')) ?? '',
    description: textOf(n, 'DESCRIPTION'),
    hsn: gaLatestHsn(n),
    gst_rate: gst ? gaIgstOf(gst.rates) : null,
    taxability: gst?.taxability ?? null,
    problems: name ? [] : ['A stock item has no name.'],
    notes: [],
  };
}

export function gaTallyStockGroupOf(n, rowNo) {
  const gst = gaLatestGst(n);
  return {
    row_no: rowNo, guid: textOf(n, 'GUID'), name: nameOf(n), parent: orNone(textOf(n, 'PARENT')) ?? '', base_unit: orNone(textOf(n, 'BASEUNITS')) ?? '',
    hsn: gaLatestHsn(n), gst_rate: gst ? gaIgstOf(gst.rates) : null, taxability: gst?.taxability ?? null,
  };
}

// A unit's UQC: the three letters before the '-' of Tally's GST reporting unit ("NOS-NUMBERS"), from its latest REPORTINGUQCDETAILS.LIST,
// else GSTREPUOM; null (and a note) when neither names one.
const gaUqcOf = raw => { const m = /^([A-Z]{3})-/.exec(clean(raw).toUpperCase()); return m ? m[1] : null; };
export function gaTallyUnitOf(n, rowNo) {
  const name = nameOf(n);
  const latest = kidsOf(n, 'REPORTINGUQCDETAILS.LIST').map(r => ({ from: gaTallyXmlDate(textOf(r, 'APPLICABLEFROM')) ?? '', name: textOf(r, 'REPORTINGUQCNAME') }))
    .sort(newestFirst)[0];
  const uqc = gaUqcOf(latest?.name ?? '') ?? gaUqcOf(textOf(n, 'GSTREPUOM'));
  const decimals = /^\d+$/.test(textOf(n, 'DECIMALPLACES')) ? Number(textOf(n, 'DECIMALPLACES')) : null;
  return {
    row_no: rowNo, guid: textOf(n, 'GUID'), name, decimals, uqc,
    notes: uqc ? [] : [`The unit ${name || '(no name)'} names no UQC for GST in Tally: its lines take the item's own UQC, or the book's default.`],
  };
}

// The latest of a ledger's GST registrations (TallyPrime keeps them dated, in LEDGSTREGDETAILS.LIST), or null.
function latestGst(n) {
  const regs = kidsOf(n, 'LEDGSTREGDETAILS.LIST').map(r => ({
    from: gaTallyXmlDate(textOf(r, 'APPLICABLEFROM')) ?? '', gstin: textOf(r, 'GSTIN'), type: textOf(r, 'GSTREGISTRATIONTYPE'), state: textOf(r, 'STATE'),
  }));
  if (!regs.length) return null;
  return regs.sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : 0))[0];
}
function latestMailing(n) {
  const rows = kidsOf(n, 'LEDMAILINGDETAILS.LIST').map(r => ({
    from: gaTallyXmlDate(textOf(r, 'APPLICABLEFROM')) ?? '', state: textOf(r, 'STATE'), pincode: textOf(r, 'PINCODE'), name: textOf(r, 'MAILINGNAME'),
    address: listTexts(r, 'ADDRESS.LIST', 'ADDRESS'),
  }));
  if (!rows.length) return null;
  return rows.sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : 0))[0];
}

// Every dated set of a ledger's mailing details and of its GST registrations, oldest first (design 2026-11-21-ga-own-invoicing §8.17):
// the import proposes an address from each mailing set. An undated set counts as the oldest. Tally.ERP 9 keeps one set, on the ledger
// itself (ADDRESS.LIST, LEDSTATENAME, PINCODE, MAILINGNAME): read as the one set when the ledger has address lines and no dated sets.
const oldestFirst = (a, b) => (a.applicable_from < b.applicable_from ? -1 : a.applicable_from > b.applicable_from ? 1 : 0);
function mailingSets(n) {
  const sets = kidsOf(n, 'LEDMAILINGDETAILS.LIST').map(r => ({
    applicable_from: gaTallyXmlDate(textOf(r, 'APPLICABLEFROM')) ?? '', name: textOf(r, 'MAILINGNAME'), lines: listTexts(r, 'ADDRESS.LIST', 'ADDRESS'),
    state: textOf(r, 'STATE'), pin: textOf(r, 'PINCODE'),
  })).sort(oldestFirst);
  if (sets.length) return sets;
  const lines = listTexts(n, 'ADDRESS.LIST', 'ADDRESS');
  return lines.length ? [{ applicable_from: '', name: textOf(n, 'MAILINGNAME'), lines, state: textOf(n, 'LEDSTATENAME', 'STATENAME'), pin: textOf(n, 'PINCODE') }] : [];
}
const registrationSets = n => kidsOf(n, 'LEDGSTREGDETAILS.LIST').map(r => ({
  applicable_from: gaTallyXmlDate(textOf(r, 'APPLICABLEFROM')) ?? '', gstin: textOf(r, 'GSTIN').toUpperCase().replace(/\s+/g, ''), state: textOf(r, 'STATE'),
})).sort(oldestFirst);

export function gaTallyLedgerOf(n, rowNo) {
  const name = nameOf(n);
  const gst = latestGst(n);
  const mail = latestMailing(n);
  const openingMilli = gaTallyMilli(textOf(n, 'OPENINGBALANCE'));
  const opening = openingMilli === null ? null : gaPaiseOfMilli(openingMilli);
  const problems = [];
  const notes = [];
  let third = gaHasThird(openingMilli);
  if (opening === null) problems.push(`The opening balance "${textOf(n, 'OPENINGBALANCE')}" can't be read as an amount.`);
  const billWise = textOf(n, 'ISBILLWISEON');
  const creditPeriod = textOf(n, 'BILLCREDITPERIOD');
  const openingBills = kidsOf(n, 'BILLALLOCATIONS.LIST').map(b => {
    const billMilli = gaTallyMilli(textOf(b, 'OPENINGBALANCE', 'AMOUNT'));
    if (gaHasThird(billMilli)) third = true;
    const amount = billMilli === null ? null : gaPaiseOfMilli(billMilli);
    const billDate = gaTallyXmlDate(textOf(b, 'BILLDATE'));
    if (amount === null) problems.push(`An opening bill of ${name} has an amount that can't be read.`);
    return {
      name: textOf(b, 'NAME'), bill_date: billDate, due_date: gaTallyDueOf(billDate, textOf(b, 'BILLCREDITPERIOD')),
      amount_paise: amount == null ? 0 : 0 - amount,
    };
  }).filter(b => b.name || b.amount_paise);
  if (third) notes.push('Tally keeps the opening to a third decimal: it is read to the paisa.');
  return {
    row_no: rowNo,
    name,
    parent: textOf(n, 'PARENT'),
    gstin: (gst?.gstin || textOf(n, 'PARTYGSTIN', 'GSTIN')).toUpperCase().replace(/\s+/g, ''),
    pan: textOf(n, 'INCOMETAXNUMBER', 'PANNUMBER', 'PAN').toUpperCase().replace(/\s+/g, ''),
    state_name: gst?.state || mail?.state || textOf(n, 'LEDSTATENAME', 'STATENAME', 'PRIORSTATENAME'),
    gst_registration_type: gst?.type || textOf(n, 'GSTREGISTRATIONTYPE'),
    bill_wise: yes(billWise) ? true : no(billWise) ? false : null,
    credit_days: gaTallyCreditDays(creditPeriod),
    opening_paise: opening == null ? 0 : 0 - opening,
    opening_bills: openingBills,
    mailing_name: mail?.name || textOf(n, 'MAILINGNAME'),
    address: mail?.address?.length ? mail.address : listTexts(n, 'ADDRESS.LIST', 'ADDRESS'),
    pincode: mail?.pincode || textOf(n, 'PINCODE'),
    email: textOf(n, 'EMAIL'),
    phone: textOf(n, 'LEDGERPHONE', 'LEDGERMOBILE'),
    aliases: aliasesOf(n, name),
    mailing: mailingSets(n),
    registrations: registrationSets(n),
    // A Duties & Taxes ledger's tax and duty head (TAXTYPE GST, GSTDUTYHEAD Integrated Tax / Central Tax / State Tax; TAXTYPE TDS):
    // what the import's tax role of the ledger is worked out from, with its name.
    tax_type: textOf(n, 'TAXTYPE'),
    gst_duty_head: textOf(n, 'GSTDUTYHEAD'),
    // A freight or expense ledger's own GST settings: what a line on it without GST of its own takes (design 2026-11-27 §8.2, call 18).
    gst: gaLedgerGst(n),
    problems,
    notes,
  };
}

// One accounting line of a voucher: a ledger entry, or an inventory entry's accounting allocation (the sales or purchase ledger of
// a voucher in invoice mode). `date` is the voucher's, for a New Ref's due date. Answers { line, milli, third, billThird }: the line in
// paise, its amount in thousandths as Tally signs it (null when unreadable), and whether the line's or a bill's amount had a third decimal.
// A line of nothing with no ledger (Tally writes one now and then) is said nothing of: it carries no money and is left out.
function lineOf(entry, date, said, where) {
  const ledger = textOf(entry, 'LEDGERNAME');
  const raw = textOf(entry, 'AMOUNT');
  const milli = gaTallyMilli(raw);
  const deemed = textOf(entry, 'ISDEEMEDPOSITIVE');
  if (milli === null) {
    said.problems.push(`${where} (${ledger || 'no ledger'}): the amount "${raw}" can't be read.`);
    return { line: { ledger_name: ledger, debit_paise: 0, credit_paise: 0, bills: [] }, milli: null, third: false, billThird: false };
  }
  const amount = gaPaiseOfMilli(milli);
  const debit = milli < 0;
  if (milli !== 0 && ((yes(deemed) && !debit) || (no(deemed) && debit))) {
    said.notes.push(`${where} (${ledger}): ISDEEMEDPOSITIVE says ${deemed} but the amount ${raw} is a ${debit ? 'debit' : 'credit'}; read by the amount's sign.`);
  }
  let billThird = false;
  const bills = kidsOf(entry, 'BILLALLOCATIONS.LIST').map(b => {
    const billMilli = gaTallyMilli(textOf(b, 'AMOUNT'));
    if (gaHasThird(billMilli)) billThird = true;
    const billAmount = billMilli === null ? null : gaPaiseOfMilli(billMilli);
    const typeText = textOf(b, 'BILLTYPE');
    const type = gaTallyBillType(typeText);
    if (typeText && !type) said.problems.push(`${where} (${ledger}): the bill type "${typeText}" isn't one Tally uses (New Ref, Agst Ref, Advance, On Account).`);
    if (billAmount === null) said.problems.push(`${where} (${ledger}): a bill allocation's amount can't be read.`);
    const period = textOf(b, 'BILLCREDITPERIOD');
    return {
      name: textOf(b, 'NAME'), type: type ?? (typeText ? null : 'on_account'),
      amount_paise: billAmount == null ? 0 : Math.abs(billAmount),
      side: billAmount == null || billAmount === 0 ? (debit ? 'dr' : 'cr') : billAmount < 0 ? 'dr' : 'cr',
      due_date: gaTallyDueOf(date, period), credit_days: gaTallyCreditDays(period),
    };
  }).filter(b => b.name || b.amount_paise);
  if (!ledger && (milli !== 0 || bills.length)) said.problems.push(`${where} has no ledger.`);
  return {
    line: { ledger_name: ledger, debit_paise: debit ? 0 - amount : 0, credit_paise: debit ? 0 : amount, bills },
    milli, third: gaHasThird(milli), billThird,
  };
}

// A round-off ledger as Tally's books name it: Round Off, Rounding Off, Rounded off A/c.
const GA_ROUND_OFF = /\bround(?:ed|ing)?[\s_-]*off\b/i;

// Rounding a voucher's lines to the paisa (Tally's third decimal, above) can leave it a paisa or two out. When the file's own figures
// balance to the thousandth, that left over goes on one line, in this order: the round-off line; else the largest line that had a
// third decimal and carries no bills; else the largest line that had a third decimal. Answers the note to say, or null.
function gaBalanceThirds(parts) {
  if (!parts.some(p => p.third || p.billThird)) return null;
  const said = 'Tally keeps amounts to a third decimal: each is read to the paisa';
  if (parts.some(p => p.milli === null) || parts.reduce((sum, p) => sum + p.milli, 0) !== 0) return `${said}.`;
  const left = parts.reduce((sum, p) => sum + p.line.debit_paise - p.line.credit_paise, 0);
  if (left === 0) return `${said}.`;
  const size = p => p.line.debit_paise + p.line.credit_paise;
  const largest = list => list.reduce((best, p) => (best === null || size(p) > size(best) ? p : best), null);
  const target = parts.find(p => GA_ROUND_OFF.test(p.line.ledger_name) && !p.line.bills.length)
    ?? largest(parts.filter(p => p.third && !p.line.bills.length))
    ?? largest(parts.filter(p => p.third));
  if (!target) return `${said}.`;
  const signed = target.line.debit_paise - target.line.credit_paise - left;
  target.line.debit_paise = signed > 0 ? signed : 0;
  target.line.credit_paise = signed < 0 ? 0 - signed : 0;
  const n = Math.abs(left);
  return `${said}, and the ${n} ${n === 1 ? 'paisa' : 'paise'} this leaves goes on ${target.where} (${target.line.ledger_name || 'no ledger'}).`;
}

// The GST a voucher's ledger entry carries itself (an expense or freight line: its RATEDETAILS.LIST, GSTHSNNAME or GSTOVRDNTAXABILITY
// with something in them), or null: the party, tax and round-off lines carry none.
function gaEntryGst(e) {
  const rates = gaRatesOf(e);
  const hsn = textOf(e, 'GSTHSNNAME').replace(/\s+/g, '');
  const taxability = orNone(textOf(e, 'GSTOVRDNTAXABILITY'));
  if (!hsn && !taxability && !gaAnyRate(rates)) return null;
  return { ...rates, taxability, hsn_sac: hsn || null, from: 'entry' };
}

// One inventory entry as an item line (see `inventory` above; amount_line is set once the voucher's lines are kept), or null for Tally's
// empty entry: no stock item and no amount.
function gaInventoryOf(inv, date, said, where) {
  const itemName = textOf(inv, 'STOCKITEMNAME');
  const amountText = textOf(inv, 'AMOUNT');
  if (!itemName && (!amountText || gaTallyMilli(amountText) === 0)) return null;
  const problems = [];
  const qtyOf = tag => {
    const raw = textOf(inv, tag);
    const q = gaTallyQty(raw);
    if (raw && !q) problems.push(`${where} (${itemName || 'no stock item'}): the quantity "${raw}" can't be read.`);
    return q;
  };
  const billed = qtyOf('BILLEDQTY');
  const actual = qtyOf('ACTUALQTY');
  const rateText = textOf(inv, 'RATE');
  const rate = gaTallyRate(rateText);
  if (rateText && !rate) problems.push(`${where} (${itemName || 'no stock item'}): the rate "${rateText}" can't be read.`);
  if (rate?.rounded) said.notes.push(`${where} (${itemName}): the rate ${rateText} has more than four decimals: read as ${rate.rate}.`);
  if (!itemName) problems.push(`${where} has an amount but names no stock item.`);
  const orderOf = b => {
    const no = orNone(textOf(b, 'ORDERNO'));
    if (!no) return null;
    return {
      no,
      due_date: gaTallyDueText(textOf(b, 'ORDERDUEDATE'), date),
      preclosure_qty_e3: gaTallyQty(textOf(b, 'ORDERPRECLOSUREQTY'))?.qty_e3 ?? null,
      preclosure_date: gaTallyXmlDate(textOf(b, 'ORDERPRECLOSUREDATE')),
      closure_reason: textOf(b, 'ORDERCLOSUREREASON') || null,
    };
  };
  const orders = kidsOf(inv, 'BATCHALLOCATIONS.LIST').map(orderOf);
  const order = orders[0] ?? null;
  const more = [...new Set(orders.slice(1).filter(Boolean).map(o => o.no))].filter(no => no !== order?.no);
  if (more.length) said.notes.push(`${where} (${itemName}): it names more than one order (${[order?.no ?? 'none', ...more].join(', ')}): the first is read.`);
  const allocations = kidsOf(inv, 'ACCOUNTINGALLOCATIONS.LIST');
  return {
    item_name: itemName,
    ledger_name: allocations.length ? textOf(allocations[0], 'LEDGERNAME') : '',
    descriptions: listTexts(inv, 'BASICUSERDESCRIPTION.LIST', 'BASICUSERDESCRIPTION'),
    hsn: textOf(inv, 'GSTHSNNAME').replace(/\s+/g, '') || null,
    taxability: orNone(textOf(inv, 'GSTOVRDNTAXABILITY')),
    gst: gaRatesOf(inv),
    qty_e3: billed?.qty_e3 ?? null,
    unit: billed?.unit ?? null,
    actual_qty_e3: actual?.qty_e3 ?? null,
    alternate: billed?.alternate ?? null,
    rate: rate?.rate ?? null,
    rate_per: rate?.per ?? null,
    amount_line: null,
    packages: textOf(inv, 'BASICNUMPACKAGES') || null,
    order,
    more_orders: more,
    problems,
  };
}

// An invoice's, a bill's or a note's own details (see `header` above), or null when the voucher keeps none (a receipt, a journal).
function gaHeaderOf(n) {
  const block = (name, lines, place, state, pin, gstin) => {
    const b = { name: name || null, lines, place: place || null, state: state || null, pin: pin || null, gstin: gstin.toUpperCase().replace(/\s+/g, '') || null };
    return b.name || b.lines.length || b.place || b.state || b.pin || b.gstin ? b : null;
  };
  const irnText = textOf(n, 'IRN');
  const header = {
    bill_to: block(textOf(n, 'PARTYMAILINGNAME'), listTexts(n, 'ADDRESS.LIST', 'ADDRESS'), textOf(n, 'BILLTOPLACE'), textOf(n, 'STATENAME'),
      textOf(n, 'PARTYPINCODE'), textOf(n, 'PARTYGSTIN')),
    ship_to: block(textOf(n, 'CONSIGNEEMAILINGNAME') || textOf(n, 'BASICBUYERNAME'), listTexts(n, 'BASICBUYERADDRESS.LIST', 'BASICBUYERADDRESS'),
      textOf(n, 'SHIPTOPLACE'), textOf(n, 'CONSIGNEESTATENAME'), textOf(n, 'CONSIGNEEPINCODE'), textOf(n, 'CONSIGNEEGSTIN')),
    dispatch_from: block(textOf(n, 'DISPATCHFROMNAME'), listTexts(n, 'DISPATCHFROMADDRESS.LIST', 'DISPATCHFROMADDRESS'), textOf(n, 'DISPATCHFROMPLACE'),
      textOf(n, 'DISPATCHFROMSTATENAME'), textOf(n, 'DISPATCHFROMPINCODE'), ''),
    shipped_by: textOf(n, 'BASICSHIPPEDBY') || null,
    vehicle_no: textOf(n, 'BASICSHIPVESSELNO') || null,
    destination: textOf(n, 'BASICFINALDESTINATION') || null,
    buyer_order_no: textOf(n, 'BASICORDERREF') || null,
    buyer_order_date: gaTallyXmlDate(kidsOf(n, 'INVOICEORDERLIST.LIST').map(o => textOf(o, 'BASICORDERDATE')).find(Boolean) ?? ''),
    lr_no: textOf(n, 'BILLOFLADINGNO') || null,
    lr_date: gaTallyXmlDate(textOf(n, 'BILLOFLADINGDATE')),
    delivery_terms: listTexts(n, 'BASICORDERTERMS.LIST', 'BASICORDERTERMS').join('; ') || null,
    payment_due: orNone(textOf(n, 'BASICDUEDATEOFPYMT')),
    irn: irnText ? {
      irn: irnText, ack_no: textOf(n, 'IRNACKNO') || null, ack_date: gaTallyXmlDate(textOf(n, 'IRNACKDATE')), signed_qr: textOf(n, 'IRNQRCODE') || null,
      cancelled: yes(textOf(n, 'IRNCANCELLED')), cancel_date: gaTallyXmlDate(textOf(n, 'IRNCANCELDATE')), cancel_reason: textOf(n, 'IRNCANCELREASON') || null,
      cancel_code: textOf(n, 'IRNCANCELCODE') || null,
    } : null,
    // An e-way bill's transport is its last TRANSPORTDETAILS.LIST: a vehicle changed on the way is the latest one.
    ewb: kidsOf(n, 'EWAYBILLDETAILS.LIST').map(e => {
      const td = kidsOf(e, 'TRANSPORTDETAILS.LIST').pop() ?? null;
      const tt = name => (td ? textOf(td, name) : '');
      const km = tt('DISTANCE');
      return {
        number: textOf(e, 'BILLNUMBER').replace(/\s+/g, '') || null, date: gaTallyXmlDate(textOf(e, 'BILLDATE')), valid_upto: gaTallyXmlDate(textOf(e, 'VALIDUPTO')),
        cancelled: yes(textOf(e, 'ISCANCELLED')), mode: gaTallyTransportMode(tt('TRANSPORTMODE')), vehicle_no: tt('VEHICLENUMBER') || null,
        vehicle_type: orNone(tt('VEHICLETYPE')), transporter_id: tt('TRANSPORTERID') || null, distance_km: /^\d+(?:\.\d+)?$/.test(km) ? Number(km) : null,
        from_place: textOf(e, 'CONSIGNORPLACE') || null, from_pin: textOf(e, 'CONSIGNORPINCODE') || null, to_place: textOf(e, 'CONSIGNEEPLACE') || null,
        to_pin: textOf(e, 'CONSIGNEEPINCODE') || null,
      };
    }).filter(e => e.number || e.vehicle_no || e.distance_km !== null || e.transporter_id),
  };
  const kept = Object.entries(header).some(([k, v]) => (k === 'ewb' ? v.length > 0 : v !== null));
  return kept ? header : null;
}

export function gaTallyVoucherOf(n, rowNo) {
  const problems = [];
  const notes = [];
  const said = { problems, notes };
  const date = gaTallyXmlDate(textOf(n, 'DATE'));
  if (!date) problems.push(`The date "${textOf(n, 'DATE')}" isn't a date.`);
  const all = kidsOf(n, 'ALLLEDGERENTRIES.LIST');
  const entries = all.length ? all : kidsOf(n, 'LEDGERENTRIES.LIST');
  const parts = [];
  const add = (e, inv = null) => {
    const where = `Line ${parts.length + 1}`;
    const part = { ...lineOf(e, date, said, where), where, inv };
    if (inv === null) {
      const gst = gaEntryGst(e);
      if (gst) part.line.gst = gst;
    } else part.line.inv = inv;
    parts.push(part);
  };
  entries.forEach(e => add(e));
  const inventory = [];
  for (const inv of kidsOf(n, 'ALLINVENTORYENTRIES.LIST', 'INVENTORYENTRIES.LIST', 'INVENTORYENTRIESIN.LIST', 'INVENTORYENTRIESOUT.LIST')) {
    const entry = gaInventoryOf(inv, date, said, `Item line ${inventory.length + 1}`);
    if (entry) inventory.push(entry);
    kidsOf(inv, 'ACCOUNTINGALLOCATIONS.LIST').forEach(a => add(a, entry ? inventory.length - 1 : null));
  }
  const balanced = gaBalanceThirds(parts);
  if (balanced) notes.push(balanced);
  // A line of nothing (Tally keeps a round-off of 0.00, say) is left out: it carries no money.
  const keptParts = parts.filter(p => p.line.debit_paise > 0 || p.line.credit_paise > 0 || p.line.bills.length);
  const kept = keptParts.map(p => p.line);
  inventory.forEach((e, i) => {
    const at = keptParts.findIndex(p => p.inv === i);
    e.amount_line = at === -1 ? null : at;
  });
  const guid = textOf(n, 'GUID') || clean(n.attrs.REMOTEID) || textOf(n, 'REMOTEID') || clean(n.attrs.VCHKEY);
  return {
    row_no: rowNo,
    source_key: guid,
    remote_id: clean(n.attrs.REMOTEID),
    tally_type: textOf(n, 'VOUCHERTYPENAME') || clean(n.attrs.VCHTYPE),
    number: textOf(n, 'VOUCHERNUMBER'),
    date,
    narration: textOf(n, 'NARRATION'),
    reference: textOf(n, 'REFERENCE'),
    reference_date: gaTallyXmlDate(textOf(n, 'REFERENCEDATE')),
    party_name: textOf(n, 'PARTYLEDGERNAME', 'PARTYNAME'),
    cancelled: yes(textOf(n, 'ISCANCELLED')) || clean(n.attrs.ACTION).toLowerCase() === 'cancel',
    optional: yes(textOf(n, 'ISOPTIONAL')),
    deleted: yes(textOf(n, 'ISDELETED')) || clean(n.attrs.ACTION).toLowerCase() === 'delete',
    lines: kept,
    inventory,
    header: gaHeaderOf(n),
    problems,
    notes,
  };
}

// ── The reader ───────────────────────────────────────────────────────────────────────────────

// Reads a Tally XML export as it arrives: feed(text) as often as there is text, end() for the result:
//   { company, report, kind, groups, ledgers, voucher_types, vouchers, stock_items, stock_groups, units, counted: { GODOWN: n, … },
//     problems: [sentence], stopped }
// `kind` is 'masters' (groups, ledgers, voucher types, stock items, stock groups or units, and no vouchers), 'vouchers' (vouchers and no
// masters), 'both', or 'empty'.
// `onRecord(kind, row)` hears each record as it is read (a progress count, say). `limits` caps each list (GA_TALLY_LIMITS): past
// one the reader stops keeping that kind and says so in `stopped` and `problems`, never silently.
export function gaTallyXmlReader({ onRecord = null, limits = GA_TALLY_LIMITS } = {}) {
  const out = {
    company: '', report: '', groups: [], ledgers: [], voucher_types: [], vouchers: [], stock_items: [], stock_groups: [], units: [], counted: {},
    problems: [], stopped: false,
  };
  let stack = [];          // the open elements of the current record
  let nodes = 0;
  let outside = [];        // the open elements outside any record, for the company and the report name
  let capturing = null;    // 'company' | 'report' while that element's text is read
  const full = (list, kind) => {
    if (out[list].length < limits[list]) return false;
    if (!out.stopped) {
      out.stopped = true;
      out.problems.push(`The file has more ${kind} than one import takes (${limits[list].toLocaleString('en-IN')}). Export a shorter period and import it in parts.`);
    }
    return true;
  };
  const finish = rec => {
    const name = rec.name;
    if (name === 'VOUCHER') {
      if (full('vouchers', 'vouchers')) return;
      const row = gaTallyVoucherOf(rec, out.vouchers.length + 1);
      if (row.lines.length > limits.lines) row.problems.push(`It has ${row.lines.length} lines, more than an import reads (${limits.lines}).`);
      if (row.inventory.length > limits.inventory) row.problems.push(`It has ${row.inventory.length} item lines, more than an import reads (${limits.inventory}).`);
      out.vouchers.push(row);
      onRecord?.('voucher', row);
    } else if (name === 'LEDGER') {
      if (full('ledgers', 'ledgers')) return;
      const row = gaTallyLedgerOf(rec, out.ledgers.length + 1);
      out.ledgers.push(row);
      onRecord?.('ledger', row);
    } else if (name === 'GROUP') {
      if (full('groups', 'groups')) return;
      const row = gaTallyGroupOf(rec, out.groups.length + 1);
      out.groups.push(row);
      onRecord?.('group', row);
    } else if (name === 'VOUCHERTYPE') {
      if (full('voucher_types', 'voucher types')) return;
      const row = gaTallyVoucherTypeOf(rec, out.voucher_types.length + 1);
      out.voucher_types.push(row);
      onRecord?.('voucher_type', row);
    } else if (name === 'STOCKITEM') {
      if (full('stock_items', 'stock items')) return;
      const row = gaTallyStockItemOf(rec, out.stock_items.length + 1);
      out.stock_items.push(row);
      onRecord?.('stock_item', row);
    } else if (name === 'STOCKGROUP') {
      if (full('stock_groups', 'stock groups')) return;
      const row = gaTallyStockGroupOf(rec, out.stock_groups.length + 1);
      out.stock_groups.push(row);
      onRecord?.('stock_group', row);
    } else if (name === 'UNIT') {
      if (full('units', 'units')) return;
      const row = gaTallyUnitOf(rec, out.units.length + 1);
      out.units.push(row);
      onRecord?.('unit', row);
    } else {
      out.counted[name] = (out.counted[name] ?? 0) + 1;
    }
  };
  const tokens = gaXmlTokenizer({
    open(name, attrs) {
      if (stack.length) {
        nodes += 1;
        if (nodes > limits.nodes) return;          // a runaway record: what follows is not kept
        const n = node(name, attrs);
        stack[stack.length - 1].kids.push(n);
        stack.push(n);
        return;
      }
      if (GA_RECORD.has(name)) {
        nodes = 0;
        stack = [node(name, attrs)];
        return;
      }
      outside.push(name);
      capturing = name === 'SVCURRENTCOMPANY' ? 'company' : name === 'REPORTNAME' ? 'report' : null;
    },
    text(t) {
      if (stack.length) {
        const top = stack[stack.length - 1];
        if (top.text.length < 20000) top.text += t;
        return;
      }
      if (capturing === 'company' && out.company.length < 255) out.company += t;
      else if (capturing === 'report' && out.report.length < 255) out.report += t;
    },
    close(name) {
      if (stack.length) {
        // A stray closing tag (one that closes nothing open) is ignored; one that closes an outer element closes what is inside it.
        const at = stack.map(n => n.name).lastIndexOf(name);
        if (at === -1) return;
        const rec = stack[0];
        stack = stack.slice(0, at);
        if (!stack.length) finish(rec);
        return;
      }
      const at = outside.lastIndexOf(name);
      if (at !== -1) outside = outside.slice(0, at);
      capturing = null;
    },
  });
  return {
    feed: text => tokens.feed(text),
    end() {
      tokens.end();
      if (stack.length) out.problems.push('The file ends in the middle of a record: it may have been cut short. The record was left out.');
      stack = [];
      out.company = clean(out.company);
      out.report = clean(out.report);
      const masters = out.groups.length + out.ledgers.length + out.voucher_types.length + out.stock_items.length + out.stock_groups.length + out.units.length;
      out.kind = masters && out.vouchers.length ? 'both' : masters ? 'masters' : out.vouchers.length ? 'vouchers' : 'empty';
      return out;
    },
  };
}

// The whole text at once (a test, a small file).
export function gaReadTallyXml(text, options) {
  const reader = gaTallyXmlReader(options);
  reader.feed(typeof text === 'string' ? text.replace(/^﻿/, '') : '');
  return reader.end();
}

// A File (or any Blob) read in pieces of `chunkBytes`, decoded with the encoding its first bytes say (gaXmlEncodingOf), so a file of
// hundreds of megabytes is never in memory as one string. `onProgress({ read, total })` hears each piece. Browsers and Node 18+ both
// have Blob.slice, arrayBuffer and TextDecoder.
export async function gaReadTallyXmlFile(blob, { chunkBytes = 1 << 20, onProgress = null, ...options } = {}) {
  const total = blob.size;
  const head = new Uint8Array(await blob.slice(0, Math.min(4, total)).arrayBuffer());
  const encoding = gaXmlEncodingOf(head);
  const decoder = new TextDecoder(encoding);
  const reader = gaTallyXmlReader(options);
  let first = true;
  for (let at = 0; at < total; at += chunkBytes) {
    const piece = new Uint8Array(await blob.slice(at, Math.min(total, at + chunkBytes)).arrayBuffer());
    let text = decoder.decode(piece, { stream: true });
    if (first) { text = text.replace(/^﻿/, ''); first = false; }
    reader.feed(text);
    onProgress?.({ read: Math.min(total, at + chunkBytes), total });
  }
  reader.feed(decoder.decode());
  return { ...reader.end(), encoding };
}

// ── For the upload ───────────────────────────────────────────────────────────────────────────

// What a voucher type is used for, to count an item's use (design 2026-11-27 §8.5, plan R21, R26): 'orders' (a Sales Order, by its own
// name or its parent type's), 'sales', 'purchase', 'credit_note' or 'debit_note'; null for anything else (a receipt, a journal, a
// purchase order). The server maps a type for the books; this only says which side of the business a line was on.
const GA_TALLY_USES = Object.freeze([
  [/\bsales?\s+order\b/i, 'orders'],
  [/\b(sales?|purchase)\s+(order|quotation|enquiry)\b|\b(delivery|receipt)\s+note\b|\brejections?\b|\bstock\s+journal\b/i, null],
  [/\bsales?\s+return\b|\bcredit\s+note\b/i, 'credit_note'],
  [/\bpurchase\s+return\b|\bdebit\s+note\b/i, 'debit_note'],
  [/\bsales?\b|\binvoice\b/i, 'sales'],
  [/\bpurchase\b/i, 'purchase'],
]);
const gaUseOfName = name => {
  for (const [re, use] of GA_TALLY_USES) if (re.test(name ?? '')) return { use };
  return null;
};
export function gaTallyUseOf(tallyType, parents = new Map()) {
  const own = gaUseOfName(tallyType);
  if (own) return own.use;
  const parent = parents.get(clean(tallyType).toLowerCase());
  return parent ? gaUseOfName(parent)?.use ?? null : null;
}

// Each stock item's use in the file's vouchers (plan R21): lines on sales, purchases, credit and debit notes and Sales Orders, and the
// parties it was sold to or bought from with their lines (most first). A cancelled, optional or deleted voucher is no use.
function gaItemUsage(read) {
  const parents = new Map((read?.voucher_types ?? []).map(t => [clean(t.name).toLowerCase(), t.parent]));
  const uses = new Map();
  const of = name => {
    const key = clean(name).toLowerCase();
    if (!uses.has(key)) uses.set(key, { sales: 0, purchase: 0, credit_note: 0, debit_note: 0, orders: 0, parties: new Map() });
    return uses.get(key);
  };
  for (const v of read?.vouchers ?? []) {
    if (v.cancelled || v.optional || v.deleted) continue;
    const use = gaTallyUseOf(v.tally_type, parents);
    if (!use) continue;
    const side = use === 'purchase' || use === 'debit_note' ? 'purchase' : 'sales';
    for (const e of v.inventory ?? []) {
      if (!e.item_name) continue;
      const u = of(e.item_name);
      u[use] += 1;
      if (v.party_name) {
        const pk = `${side}|${clean(v.party_name).toLowerCase()}`;
        const p = u.parties.get(pk) ?? { name: v.party_name, side, lines: 0 };
        p.lines += 1;
        u.parties.set(pk, p);
      }
    }
  }
  return name => {
    const u = uses.get(clean(name).toLowerCase());
    if (!u) return { sales: 0, purchase: 0, credit_note: 0, debit_note: 0, orders: 0, parties: [] };
    const parties = [...u.parties.values()].sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name));
    return { sales: u.sales, purchase: u.purchase, credit_note: u.credit_note, debit_note: u.debit_note, orders: u.orders, parties };
  };
}

// The body of POST /general-accounting/migration/imports for what a Tally file held. `purpose` is 'masters', 'vouchers', 'items' or
// 'orders': a file with several is sent once for each, masters first (the screen offers each). What the reader could not read rides along
// as parse_problems, and each voucher's own problems with it, so the error report names them.
//   items     the stock groups, units and stock items, each item with its use in the same file's vouchers (gaItemUsage)
//   orders    the Sales Orders alone (R26: a voucher whose type, or that type's parent in the file's voucher types, says Sales Order), each
//             with its item lines and header; the server groups them into orders (ga-mig-orders.js)
//   vouchers  each voucher with its item lines and header, and every line's GST: a line with none of its own takes its ledger master's
//             settings from the same file ({ ...gst, from: 'ledger' }, call 18), so the server needs no second file
export function gaTallyUploadBody({ bookId, read, purpose, fileName }) {
  const base = { book_id: bookId, source: 'tally', purpose, file_name: fileName ?? null, company: read?.company || null, parse_problems: read?.problems ?? [] };
  switch (purpose) {
    case 'masters':
      return {
        ...base,
        groups: (read?.groups ?? []).map(g => ({ name: g.name, parent: g.parent })),
        ledgers: (read?.ledgers ?? []).map(l => ({
          name: l.name, parent: l.parent, gstin: l.gstin, pan: l.pan, state_name: l.state_name, gst_registration_type: l.gst_registration_type,
          bill_wise: l.bill_wise, credit_days: l.credit_days, opening_paise: l.opening_paise, opening_bills: l.opening_bills,
          mailing_name: l.mailing_name, address: l.address, pincode: l.pincode, email: l.email, phone: l.phone, aliases: l.aliases,
          mailing: l.mailing, registrations: l.registrations,
          tax_type: l.tax_type, gst_duty_head: l.gst_duty_head, problems: l.problems, notes: l.notes,
        })),
        voucher_types: (read?.voucher_types ?? []).map(t => ({ name: t.name, parent: t.parent })),
      };
    case 'items': {
      const usage = gaItemUsage(read);
      return {
        ...base,
        stock_groups: (read?.stock_groups ?? []).map(g => ({ ...g })),
        units: (read?.units ?? []).map(u => ({ ...u })),
        stock_items: (read?.stock_items ?? []).map(i => ({ ...i, usage: usage(i.name) })),
      };
    }
    case 'orders': {
      const parents = new Map((read?.voucher_types ?? []).map(t => [clean(t.name).toLowerCase(), t.parent]));
      return {
        ...base,
        vouchers: (read?.vouchers ?? []).filter(v => !v.deleted && gaTallyUseOf(v.tally_type, parents) === 'orders').map(v => ({
          source_key: v.source_key, tally_type: v.tally_type, number: v.number, date: v.date, narration: v.narration, reference: v.reference,
          reference_date: v.reference_date, party_name: v.party_name, cancelled: v.cancelled, optional: v.optional, lines: v.lines,
          inventory: v.inventory ?? [], header: v.header ?? null, problems: v.problems, notes: v.notes,
        })),
      };
    }
    default: {
      const ledgerGst = new Map((read?.ledgers ?? []).filter(l => l.gst).map(l => [clean(l.name).toLowerCase(), l.gst]));
      return {
        ...base,
        vouchers: (read?.vouchers ?? []).filter(v => !v.deleted).map(v => ({
          source_key: v.source_key, tally_type: v.tally_type, number: v.number, date: v.date, narration: v.narration, reference: v.reference,
          reference_date: v.reference_date, party_name: v.party_name, cancelled: v.cancelled, optional: v.optional,
          lines: v.lines.map(l => {
            if (l.gst) return l;
            const own = ledgerGst.get(clean(l.ledger_name).toLowerCase());
            return own ? { ...l, gst: { ...own, from: 'ledger' } } : l;
          }),
          inventory: v.inventory ?? [], header: v.header ?? null, problems: v.problems, notes: v.notes,
        })),
      };
    }
  }
}
