// General Accounting — IRNs and e-way bills through the GST portal link (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 4): a posted invoice's IRN from the IRP — got, cancelled, its copy fetched — and a posted sale's e-way bill — generated, extended,
// cancelled, its vehicle changed — in the book's mode, each kept on ga_einvoices / ga_ewaybills with its audit row. Server only: the screens
// come with General Accounting's own invoice (the owner's answer to the design's open question 2). The routes are routes/ga-gst-link.js's.
//
//   Which vouchers   an IRN for a posted, unreversed sales invoice, credit note or debit note with outward GST on a supply; an e-way bill
//                    for such a sales invoice. Anything else is refused plainly (GA_GST_DOC_KIND, GA_NOT_POSTED, GA_ALREADY_REVERSED), and
//                    a voucher of another book is not found.
//   The number       the one the document was issued with (gaDocNoOf). The IRP takes at most 16 characters, from a letter or a digit 1 to 9,
//                    then letters, digits, / and -; the e-way bill system 1 to 16 of letters, digits, / and -. A number that breaks its
//                    system's rule is refused before anything is sent (GA_GST_DOC_NO), the rule and the number in the sentence, and the
//                    view lists it among what is missing.
//   What is missing  the IRP's JSON (lib gaIrpJson) lists what the books do not hold: the buyer's address, place and PIN, each item's
//                    quantity, an item's HSN, the seller's address, place and PIN, a buyer with no GSTIN; an e-way bill needs the places
//                    and PINs. A request may bring the buyer's and the quantities (`details`: { buyer: { address, place, pin }, items: [{
//                    qty, unit }] }, an item for each the view lists); an action is refused while anything is still missing
//                    (GA_GST_DOC_MISSING, the list with it). The view lists what the books alone leave missing.
//   The document     a voucher keyed on a bill form has its rows (ga-trade-rows.js): its bill-to, ship-to and dispatch-from, each item's
//                    quantity, UQC and rate, its transport, with the latest dispatch update on top. The request takes them from there
//                    (gaDocDetailsFromRows), what the request body brings winning field by field (gaMergeDetails); a voucher without rows
//                    asks as before (design 2026-11-21-ga-own-invoicing §8.13). An imported voucher (Tally, a spreadsheet) gets neither:
//                    the system it came from made them, or chose not to (GA_GST_DOC_IMPORTED).
//   Warn, don't      an IRN while e-invoicing is not shown as required for the book, and an e-way bill not needed (under the threshold,
//   refuse           services only), go ahead: the answer carries the warning (gaEinvoiceData's `applies`, gaEwbData's `needs`).
//   One active       a voucher has one active IRN and one active e-way bill in each mode: asked again while one is active, refused
//                    GA_EXISTS before anything is sent (ga_einvoices_one_active and ga_ewaybills_one_active are the last stop). A row is
//                    written in the mode of the request that made it, and the database holds it there ((request_id, mode) onto
//                    ga_gst_requests): a test IRN or e-way bill never stands in the live slot, and a live one stands beside it.
//   The duplicate    the IRP's 2150, for a document it gave an IRN already (one General Accounting did not keep, or one made on the IRP
//                    itself): its answer names the IRN, which is kept as the voucher's IRN in that mode, and the action answers with it.
//   Keys             every action but a fetch carries its idempotency key (GA_BAD_INPUT without one), and the same key answers what the
//                    first did. Each keep step writes on the transaction it is handed and does nothing a second time — by the request that
//                    made the row, by the IRN or number it holds, by the row's status, or by the audit row of the same request — so an IRN
//                    or an e-way bill the system gave and General Accounting could not keep (GA_NOT_KEPT) is kept by the same key, from
//                    what the system answered then, and the system is never asked again. The view lists what is not kept, with its key.
//   Windows          an IRN is cancelled within 24 hours of its acknowledgement, an e-way bill within 24 hours of being made; an e-way bill
//                    is valid to the end of its last day (valid_upto, at midnight IST), extended from 8 hours before that to 8 hours after,
//                    and its vehicle changed while it runs. The view says each by the clock — an active e-way bill past its last day reads
//                    as expired, and nothing is written — and the systems judge: an action past its window goes to them and they refuse it.
//   The stand-in     what it forgets when the server restarts and General Accounting holds — an IRN's acknowledgement, an e-way bill's
//                    moment and validity, the last e-way bill number the book holds — is handed to it with the call, in test mode alone
//                    (decided inside the run), so its windows and its numbers hold across a restart. No real provider is handed them.
//
// Every call goes through ga-gst-returns.js gaReturnCall (the link's gaLinkCall: the provider called with no transaction open, then one
// transaction for the request, the keep step and the audit row). The view reads the rows, the books and the request log, and calls no
// provider. Nothing here opens a transaction of its own. None of the routes mints a number of General Accounting's (an IRN and an e-way bill
// number are the government's), so none is on writeOnce.js MINTING_POSTS: a double press is answered by the idempotency key.
import { q } from './db.js';
import { markUncacheable } from './data-tables.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { gaActorOf, gaBad, gaBodyOf, gaTaxProfileView } from './ga-compliance.js';
import { gaEinvoiceData, gaEwbData, gaSellerOf } from './ga-compliance-gst.js';
import { GA_LINK_MODE_INFO, GA_LINK_OPERATIONS, gaIdempotencyKey, gaLinkModeOf, gaPublicRequest } from './ga-gst-link.js';
import { gaKeyUsed, gaNeedKey, gaReturnCall, gaReturnMode } from './ga-gst-returns.js';
import { gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { gaArapRowsOf } from './ga-trade-rows.js';
import { GA_IMPORT_SOURCES, gaDmy, gaDocNoOf, gaEwbJson, gaIrpJson, gaIsDay } from '../../client/src/lib/general-accounting/compliance.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { gaSameAddress } from '../../client/src/lib/general-accounting/trade.js';

const HOUR = 3600000;
const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const iso = v => (v == null ? null : new Date(v).toISOString());
const isMoment = v => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const nowOf = opts => (typeof opts?.now === 'function' ? opts.now() : new Date());
const inMode = mode => (mode === 'live' ? 'live' : `${mode} mode`);

export const GA_DOC_CANCEL_HOURS = 24;
export const GA_EWB_EXTEND_HOURS = 8;
// The reasons and modes the portals take, in their codes (the stand-in keeps the same: ga-gst-docs.test.js holds them together).
export const GA_IRN_CANCEL_REASONS = Object.freeze({ 1: 'Duplicate', 2: 'Data entry mistake', 3: 'Order cancelled', 4: 'Others' });
export const GA_EWB_CANCEL_REASONS = Object.freeze({ 1: 'Duplicate', 2: 'Order cancelled', 3: 'Data entry mistake', 4: 'Others' });
export const GA_EWB_EXTEND_REASONS = Object.freeze({ 1: 'Natural calamity', 2: 'Law and order', 4: 'Transshipment', 5: 'Accident', 99: 'Others' });
export const GA_EWB_VEHICLE_REASONS = Object.freeze({ 1: 'Break down', 2: 'Transshipment', 3: 'Others', 4: 'First time' });
export const GA_TRANSPORT_MODES = Object.freeze({ 1: 'Road', 2: 'Rail', 3: 'Air', 4: 'Ship' });
const MODE_WORDS = Object.freeze({ road: '1', rail: '2', air: '3', ship: '4' });

// ── The document number (pure) ──────────────────────────────────────────────────────────────────────────────────────

const IRP_DOC_NO = /^[A-Z1-9][A-Z0-9/-]{0,15}$/;
const EWB_DOC_NO = /^[A-Z0-9/-]{1,16}$/;
const IRP_RULE = 'at most 16 characters, starting with a letter or a digit 1 to 9, then letters, digits, / and - only';
const EWB_RULE = '1 to 16 characters, in letters, digits, / and - only';
const docNoText = no => (no == null ? '' : String(no).trim());

// Why the IRP would not take a document number as issued, in a sentence with its rule and the number; null when it would.
export function gaIrpDocNoProblem(no) {
  const text = docNoText(no);
  if (IRP_DOC_NO.test(text.toUpperCase())) return null;
  return text ? `The document number ${text} is not one the IRP takes: ${IRP_RULE}.` : `This document has no number to report: the IRP takes one of ${IRP_RULE}.`;
}
// The same for the e-way bill system.
export function gaEwbDocNoProblem(no) {
  const text = docNoText(no);
  if (EWB_DOC_NO.test(text.toUpperCase())) return null;
  return text ? `The document number ${text} is not one the e-way bill system takes: ${EWB_RULE}.`
    : `This document has no number to report: the e-way bill system takes one of ${EWB_RULE}.`;
}

// ── What a request brings that the books do not hold (pure) ────────────────────────────────────────────────────────

function gaTextOf(value, field, what, min, max) {
  const t = typeof value === 'string' ? value.trim() : '';
  if (t.length < min || t.length > max || /[\u0000-\u001f\u007f]/.test(t)) throw gaBad(`Give ${what}: ${min} to ${max} characters.`, field);
  return t;
}
function gaOptionalOf(value, field, what, max) {
  if (value == null || value === '') return null;
  const t = typeof value === 'string' ? value.trim() : '';
  if (!t || t.length > max || /[\u0000-\u001f\u007f]/.test(t)) throw gaBad(`Give ${what} as text, ${max} characters at most.`, field);
  return t;
}

// A request's `details`: the buyer's address, place (the city or town) and PIN, and a quantity (and, if not the books', a unit) for each item
// in the order the view lists them. Null when none came. Refused plainly, field by field.
export function gaDocDetailsOf(value, lineCount) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw gaBad('The details are what the books do not hold: { buyer: { address, place, pin }, items: [{ qty, unit }] }.', 'details');
  }
  let buyer = null;
  if (value.buyer != null) {
    const b = value.buyer;
    if (typeof b !== 'object' || Array.isArray(b)) throw gaBad("The buyer's details are { address, place, pin }.", 'details.buyer');
    const address = gaTextOf(b.address, 'details.buyer.address', "the buyer's address", 3, 100);
    const place = gaTextOf(b.place, 'details.buyer.place', "the buyer's place (the city or town)", 3, 50);
    const pin = b.pin == null ? '' : String(b.pin).trim();
    if (!/^[1-9][0-9]{5}$/.test(pin)) throw gaBad("The buyer's PIN code is six digits, not starting with 0.", 'details.buyer.pin');
    buyer = { address, place, pin };
  }
  let items = null;
  if (value.items != null) {
    if (!Array.isArray(value.items) || value.items.length !== lineCount) {
      throw gaBad(`Give the quantity of each of the ${lineCount} ${lineCount === 1 ? 'item' : 'items'}, in the order they are listed.`, 'details.items');
    }
    items = value.items.map((it, i) => {
      const raw = it?.qty;
      const qty = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
      if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0 || qty > 1e9 || Math.abs(Math.round(qty * 1000) - qty * 1000) > 1e-6) {
        throw gaBad(`Item ${i + 1}'s quantity is a number above zero, with three decimals at most.`, `details.items[${i}].qty`);
      }
      const unit = it?.unit == null || it.unit === '' ? null : String(it.unit).trim().toUpperCase();
      if (unit && !/^[A-Z]{3}$/.test(unit)) throw gaBad(`Item ${i + 1}'s unit is a three-letter unit code, like NOS, KGS or BOX.`, `details.items[${i}].unit`);
      return { qty, unit };
    });
  }
  return { buyer, items };
}

// A document (gaEinvoiceData's, gaEwbData's) with a request's details on it, as the lib's builders read them: the buyer's address, place
// and PIN (each that is given), each item's quantity, unit and price, and a ship-to and dispatch-from where the document has its own.
export function gaWithDetails(doc, details) {
  if (!details) return doc;
  const b = details.buyer ?? null;
  const item = (l, it) => ({
    ...l, qty: it?.qty ?? null, ...(it?.unit ? { unit: it.unit } : {}), ...(Number.isFinite(it?.price) ? { price: it.price } : {}),
  });
  return {
    ...doc,
    ...(b?.address ? { party_address: b.address } : {}), ...(b?.place ? { party_place: b.place } : {}), ...(b?.pin ? { party_pin: b.pin } : {}),
    // the bill-to's state, which a registration in another state than the ledger's carries (final review I2)
    ...(b?.state ? { party_state: b.state } : {}),
    ...(details.items ? { lines: doc.lines.map((l, i) => item(l, details.items[i])) } : {}),
    ...(details.ship_to ? { ship_to: details.ship_to } : {}), ...(details.dispatch_from ? { dispatch_from: details.dispatch_from } : {}),
  };
}

// ── The document's own details (pure): a voucher keyed on a bill form ──────────────────────────────────────────────────

// What a voucher's rows (ga-trade-rows.js gaArapRowsOf: its line rows and its details with the latest dispatch update on top, `effective`)
// hold for its IRN and e-way bill, in gaDocDetailsOf's shape and more: { buyer, items, ship_to, dispatch_from }. The buyer from the
// bill-to: its address lines joined (the first alone when the two pass the IRP's 100 characters), its place and PIN, each as far as it
// is held. Each of the document's lines (doc.lines, its tax rows) matched to the row on the same voucher line: its quantity, its UQC and
// its rate. The ship-to only when it is not the bill-to; the dispatch-from only when it is not the seller's own address. Null for a voucher
// with no details row (an entry keyed without items, or made before), which asks as before.
export function gaDocDetailsFromRows(rows, doc, seller = null) {
  const eff = rows?.effective ?? null;
  if (!eff) return null;
  const bill = eff.bill_to ?? null;
  const joined = bill ? [bill.line1, bill.line2].filter(Boolean).join(', ') : '';
  const buyer = bill ? {
    address: (joined.length <= 100 ? joined : bill.line1) || null, place: bill.place || null, pin: bill.pin || null,
    state: bill.state_code || (bill.gstin ? gaStateOfGstin(gaTaxId(bill.gstin)) : null) || null,
  } : null;
  const byLine = new Map((rows.lines ?? []).filter(r => r.voucher_line_no != null).map(r => [r.voucher_line_no, r]));
  const items = (doc?.lines ?? []).map(l => {
    const r = l.line_no == null ? null : byLine.get(l.line_no);
    const qty = r?.qty == null ? null : Number(r.qty);
    const price = r?.rate == null ? null : Number(r.rate);
    return { qty: Number.isFinite(qty) && qty > 0 ? qty : null, unit: r?.uqc || null, price: Number.isFinite(price) && price > 0 ? price : null };
  });
  const ship = eff.ship_to && !gaSameAddress(eff.ship_to, bill) ? eff.ship_to : null;
  const home = seller ? { line1: seller.address ?? null, line2: null, place: seller.city ?? null, pin: seller.pin ?? null, state_code: seller.state_code ?? null } : null;
  const from = eff.dispatch_from && !(home && gaSameAddress({ ...eff.dispatch_from, gstin: null }, { ...home, gstin: null })) ? eff.dispatch_from : null;
  return { buyer: buyer && (buyer.address || buyer.place || buyer.pin) ? buyer : null, items, ship_to: ship, dispatch_from: from };
}

// The details a request goes with: what the request body brought (gaDocDetailsOf's), winning field by field over the rows' — the buyer as
// it was asked, each item's quantity and unit as asked with the rows' price — and the rows' alone when nothing was asked.
export function gaMergeDetails(fromRows, asked) {
  if (!asked) return fromRows ?? null;
  if (!fromRows) return asked;
  const given = it => Object.fromEntries(Object.entries(it ?? {}).filter(([, v]) => v != null));
  return {
    // the buyer as asked; its state the rows', which no screen asks for (final review I2)
    ...fromRows, buyer: asked.buyer ? { ...(fromRows.buyer?.state ? { state: fromRows.buyer.state } : {}), ...asked.buyer } : fromRows.buyer,
    items: asked.items ? asked.items.map((it, i) => ({ ...(fromRows.items?.[i] ?? {}), ...given(it) })) : fromRows.items,
  };
}

// Whether the IRP's record of an IRN (`named`: its 2150 answer's details) is this invoice: the signed QR's middle part, base64url JSON (and
// the `data` string inside it, as NIC signs it), naming the invoice's date (DocDt, DD/MM/YYYY), its buyer's GSTIN (capitals and small letters
// alike) and its value (TotInvVal, to the paisa). False whenever the QR can't be read.
export function gaIrpRecordMatches(named, { date, buyer_gstin, total_paise } = {}) {
  const part = typeof named?.signed_qr === 'string' ? named.signed_qr.split('.')[1] : null;
  if (!part) return false;
  let body;
  try {
    body = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (typeof body?.data === 'string') body = JSON.parse(body.data);
  } catch { return false; }
  if (!body || typeof body !== 'object') return false;
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(body.DocDt ?? ''));
  const value = Number(body.TotInvVal);
  return Boolean(dmy) && `${dmy[3]}-${dmy[2]}-${dmy[1]}` === date
    && typeof body.BuyerGstin === 'string' && typeof buyer_gstin === 'string' && body.BuyerGstin.trim().toUpperCase() === buyer_gstin.trim().toUpperCase()
    && Number.isFinite(value) && Math.round(value * 100) === total_paise;
}

// The IRP's JSON for a document and what is still missing: { json, number_problem, to_fill } — the number's problem first among it.
export function gaIrnBuild(doc, seller, details) {
  const { json, to_fill: gaps } = gaIrpJson(gaWithDetails(doc, details), seller);
  const numberProblem = gaIrpDocNoProblem(gaDocNoOf(doc));
  return { json, number_problem: numberProblem, to_fill: numberProblem ? [numberProblem, ...gaps] : gaps };
}

// A vehicle number as the portals write it: capitals and digits, the spaces and dashes a person types taken out. Null for none.
function gaVehicleOf(value, field) {
  if (value == null || value === '') return null;
  const v = String(value).toUpperCase().replace(/[\s-]+/g, '');
  if (!/^[A-Z0-9]{4,15}$/.test(v)) throw gaBad('A vehicle number is 4 to 15 letters and digits, like PB10AB1234.', field);
  return v;
}

// The transport an e-way bill is asked for: { mode (road, rail, air, ship, or their codes 1 to 4), distance_km (whole, 1 to 4,000),
// vehicle_no, transporter_id (a GSTIN or TRANSIN), transporter_name, doc_no and doc_date (the transport document) }. By road it needs the
// vehicle, or the transporter who will enter it. Refused plainly, field by field.
export function gaTransportOf(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw gaBad('Say how the goods move: transport { mode, distance_km, vehicle_no, transporter_id, transporter_name, doc_no, doc_date }.', 'transport');
  }
  const word = String(value.mode ?? '').trim().toLowerCase();
  const mode = own(MODE_WORDS, word) ? MODE_WORDS[word] : own(GA_TRANSPORT_MODES, word) ? word : null;
  if (!mode) throw gaBad('The mode of transport is road, rail, air or ship (1 to 4).', 'transport.mode');
  const raw = value.distance_km;
  const km = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (!Number.isInteger(km) || km < 1 || km > 4000) throw gaBad('The distance is a whole number of kilometres, 1 to 4,000.', 'transport.distance_km');
  const vehicle = gaVehicleOf(value.vehicle_no, 'transport.vehicle_no');
  const transporter = value.transporter_id == null || value.transporter_id === '' ? null : gaTaxId(String(value.transporter_id));
  if (transporter && !/^[0-9]{2}[0-9A-Z]{13}$/.test(transporter)) {
    throw gaBad("The transporter's id is their GSTIN or TRANSIN: fifteen letters and digits.", 'transport.transporter_id');
  }
  const name = gaOptionalOf(value.transporter_name, 'transport.transporter_name', "the transporter's name", 100);
  const docNo = gaOptionalOf(value.doc_no, 'transport.doc_no', 'the transport document number', 15);
  const docDate = value.doc_date == null || value.doc_date === '' ? null : value.doc_date;
  if (docDate != null && !gaIsDay(docDate)) throw gaBad("The transport document's date is written YYYY-MM-DD.", 'transport.doc_date');
  if (mode === '1' && !vehicle && !transporter) throw gaBad('A movement by road needs the vehicle number, or the transporter who will enter it.', 'transport.vehicle_no');
  return { mode, mode_label: GA_TRANSPORT_MODES[mode], distance_km: km, vehicle_no: vehicle, transporter_id: transporter, transporter_name: name, doc_no: docNo, doc_date: docDate };
}

// The e-way bill system's JSON for a sale and what is still missing: { json, number_problem, to_fill }. The lib's bulk-generation bill
// (gaEwbJson) with the transport filled in; the seller's place and PIN are the tax profile's, the buyer's the request's details.
export function gaEwbBuild(doc, seller, { transport = null, details = null } = {}) {
  const shown = gaWithDetails(doc, details);
  const bill = gaEwbJson([shown], seller).billLists[0];
  const json = transport ? {
    ...bill, transMode: transport.mode, transDistance: String(transport.distance_km), vehicleNo: transport.vehicle_no ?? '', vehicleType: transport.vehicle_no ? 'R' : '',
    transporterId: transport.transporter_id ?? '', transporterName: transport.transporter_name ?? '', transDocNo: transport.doc_no ?? '',
    transDocDate: transport.doc_date ? gaDmy(transport.doc_date, '/') : '',
  } : bill;
  const numberProblem = gaEwbDocNoProblem(gaDocNoOf(doc));
  // the destination is the ship-to's when the goods go elsewhere (final review I6)
  const to = shown.ship_to ?? null;
  const gaps = [['Seller place', !seller?.city], ['Seller PIN code', !seller?.pin],
    to ? ['Ship-to place', !to.place] : ['Buyer place', !shown.party_place], to ? ['Ship-to PIN code', !to.pin] : ['Buyer PIN code', !shown.party_pin]]
    .filter(([, missing]) => missing).map(([what]) => what);
  return { json, number_problem: numberProblem, to_fill: numberProblem ? [numberProblem, ...gaps] : gaps };
}

// ── Rows as a screen reads them (pure) ─────────────────────────────────────────────────────────────────────────────

const modeLabelOf = mode => GA_LINK_MODE_INFO[mode]?.label ?? mode;

// An IRN, labelled TEST unless live, with its cancel window: 24 hours from its acknowledgement, by `now`.
export function gaEinvoiceOut(row, now = new Date()) {
  if (!row) return null;
  const ackAt = row.ack_at ? new Date(row.ack_at) : null;
  const until = ackAt ? new Date(ackAt.getTime() + GA_DOC_CANCEL_HOURS * HOUR) : null;
  return {
    id: row.id, voucher_id: row.voucher_id, mode: row.mode, mode_label: modeLabelOf(row.mode), test: row.mode !== 'live', irn: row.irn, ack_no: row.ack_no ?? null,
    ack_date: row.ack_date ?? null, ack_at: iso(row.ack_at), signed_qr: row.signed_qr ?? null, signed_invoice: row.signed_invoice ?? null, status: row.status,
    cancel_reason: row.cancel_reason ?? null, cancelled_at: iso(row.cancelled_at), cancelled_by: row.cancelled_by ?? null, request_id: row.request_id,
    created_by: row.created_by ?? null, created_at: iso(row.created_at),
    cancel_until: iso(until), can_cancel: row.status === 'active' && until != null && now.getTime() < until.getTime(),
  };
}

// The moment an e-way bill lapses: the end of its last valid day, at the plant (IST). Null for no day.
export const gaEwbLapsesAt = day => (gaIsDay(day) ? new Date(`${day}T23:59:59+05:30`) : null);

// An e-way bill, labelled TEST unless live: its `state` by the clock (an active one past its lapse reads 'expired'; the row keeps its status,
// for a read writes nothing), and its windows: cancelled within 24 hours of being made, extended from 8 hours before its lapse to 8 hours
// after, its vehicle changed until it lapses.
export function gaEwaybillOut(row, now = new Date()) {
  if (!row) return null;
  const t = now.getTime();
  const lapse = gaEwbLapsesAt(row.valid_upto);
  const made = row.ewb_at ? new Date(row.ewb_at) : null;
  const cancelUntil = made ? new Date(made.getTime() + GA_DOC_CANCEL_HOURS * HOUR) : null;
  const from = lapse ? new Date(lapse.getTime() - GA_EWB_EXTEND_HOURS * HOUR) : null;
  const until = lapse ? new Date(lapse.getTime() + GA_EWB_EXTEND_HOURS * HOUR) : null;
  const active = row.status === 'active';
  return {
    id: row.id, voucher_id: row.voucher_id, mode: row.mode, mode_label: modeLabelOf(row.mode), test: row.mode !== 'live', ewb_no: row.ewb_no, ewb_date: row.ewb_date ?? null,
    ewb_at: iso(row.ewb_at), valid_upto: row.valid_upto ?? null, lapses_at: iso(lapse), status: row.status,
    state: active && lapse && t > lapse.getTime() ? 'expired' : row.status, transport: row.transport ?? {}, cancel_reason: row.cancel_reason ?? null,
    cancelled_at: iso(row.cancelled_at), cancelled_by: row.cancelled_by ?? null, updated_by: row.updated_by ?? null, updated_at: iso(row.updated_at),
    request_id: row.request_id, created_by: row.created_by ?? null, created_at: iso(row.created_at),
    cancel_until: iso(cancelUntil), can_cancel: active && cancelUntil != null && t < cancelUntil.getTime(),
    extend_from: iso(from), extend_until: iso(until), can_extend: active && from != null && t >= from.getTime() && t <= until.getTime(),
    can_change_vehicle: active && (lapse == null || t <= lapse.getTime()),
  };
}

// What an audit row keeps of each: never the signed invoice or QR.
const gaEinvoiceAudit = r => ({
  id: r.id, voucher_id: r.voucher_id, mode: r.mode, irn: r.irn, ack_no: r.ack_no ?? null, ack_date: r.ack_date ?? null, status: r.status, cancel_reason: r.cancel_reason ?? null,
  label: `IRN ${String(r.irn).slice(0, 12)}…${r.mode === 'live' ? '' : ` (${r.mode})`}`,
});
const gaEwaybillAudit = r => ({
  id: r.id, voucher_id: r.voucher_id, mode: r.mode, ewb_no: r.ewb_no, valid_upto: r.valid_upto ?? null, status: r.status, transport: r.transport ?? {},
  cancel_reason: r.cancel_reason ?? null, label: `e-way bill ${r.ewb_no}${r.mode === 'live' ? '' : ` (${r.mode})`}`,
});

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const VOUCHER_COLS = `v.id, v.book_id, v.voucher_type, v.number, v.voucher_date, v.status, v.reference, v.source_type, v.reversed_by_id, v.reversal_of_id, v.total,
  pl.name AS party_name, pl.gstin AS party_gstin`;
const EINV_COLS = `id, book_id, voucher_id, mode, irn, ack_no, ack_date, ack_at, signed_qr, signed_invoice, status, cancel_reason, cancelled_at, cancelled_by_id,
  cancelled_by, request_id, created_by_id, created_by, created_at`;
const EWB_COLS = `id, book_id, voucher_id, mode, ewb_no, ewb_date, ewb_at, valid_upto, transport, status, cancel_reason, cancelled_at, cancelled_by_id, cancelled_by,
  request_id, updated_by_id, updated_by, updated_at, created_by_id, created_by, created_at`;
const REQ_COLS = 'id, gstin, system, operation, subject, mode, provider, status, reference, error, error_code, portal_code, made_by, created_at, finished_at';

// The voucher a path names, in this book: another book's, or none at all, is not found.
async function gaDocVoucher(rd, bookId, voucherId) {
  const id = gaIdOf(voucherId);
  const v = id == null ? null : (await rd(`SELECT ${VOUCHER_COLS} FROM ga_vouchers v LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id AND pl.book_id = v.book_id
                                            WHERE v.id = $1 AND v.book_id = $2`, [id, bookId]))[0];
  if (!v) throw gaError(404, 'GA_NOT_FOUND', 'This book has no such voucher.');
  return v;
}
const gaVoucherOut = v => ({
  id: v.id, voucher_type: v.voucher_type, number: v.number ?? null, doc_no: gaDocNoOf(v) || null, voucher_date: v.voucher_date, status: v.status,
  reversed: v.reversed_by_id != null, party_name: v.party_name ?? null, party_gstin: v.party_gstin ?? null, total_paise: gaToPaise(v.total),
});
// What the request log lists a voucher's calls by: its number as issued, with the voucher's own when they differ (a voucher number is unique).
const gaDocSubject = v => {
  const no = gaDocNoOf(v);
  return no && no !== v.number ? `${no} (voucher ${v.number})` : String(v.number ?? `voucher ${v.id}`);
};

const KINDS = Object.freeze({
  irn: { types: ['sales', 'credit_note', 'debit_note'], what: 'An IRN is got for a posted sales invoice, a credit note or a debit note', thing: 'IRN' },
  ewb: { types: ['sales'], what: 'An e-way bill is made for a posted sales invoice', thing: 'e-way bill' },
});
const TYPE_WORDS = Object.freeze({
  journal: 'a journal', receipt: 'a receipt', payment: 'a payment', contra: 'a contra entry', opening: 'the Opening voucher', sales: 'a sales invoice', purchase: 'a purchase',
  credit_note: 'a credit note', debit_note: 'a debit note',
});
const NO_GST = Object.freeze({
  irn: 'This voucher carries no outward GST on a supply, so the IRP has nothing to take.',
  ewb: 'This voucher carries no outward GST on a supply of goods to move, so there is no e-way bill to make for it.',
});
// An imported voucher's refusal (GA_GST_DOC_IMPORTED), or null: imported from Tally or a spreadsheet, what it came from made its IRN and
// e-way bill, or chose not to (design §8.11). Every operation that would reach the portal asks this before anything (plan 2026-11-27 Task 14).
function gaImported(v, kind) {
  if (!GA_IMPORT_SOURCES.includes(v.source_type)) return null;
  const k = KINDS[kind];
  return { code: 'GA_GST_DOC_IMPORTED', text: `${k.what}: this voucher was imported from ${v.source_type === 'sheet' ? 'a spreadsheet' : 'Tally'}, which made its `
    + `${k.thing} or chose not to. A second request would put a second document on the GST portal.` };
}
// Why a voucher can have no IRN ('irn') or e-way bill ('ewb'): the code and the sentence of the refusal (a 409) that says it; null when it can.
function gaWhyNot(v, kind) {
  const k = KINDS[kind];
  if (!k.types.includes(v.voucher_type) || v.reversal_of_id != null) {
    return { code: 'GA_GST_DOC_KIND', text: `${k.what}: this voucher is ${own(TYPE_WORDS, v.voucher_type) ? TYPE_WORDS[v.voucher_type] : 'another kind'}.` };
  }
  const imported = gaImported(v, kind);
  if (imported) return imported;
  if (v.status !== 'posted') return { code: 'GA_NOT_POSTED', text: `${k.what}: this voucher is not posted yet.` };
  if (v.reversed_by_id != null) return { code: 'GA_ALREADY_REVERSED', text: `This voucher has been reversed, so it gets no ${k.thing}.` };
  return null;
}
const gaRefuse = why => { if (why) throw gaError(409, why.code, why.text); };

// The voucher as gaEinvoiceData / gaEwbData see it: one day's documents read, this voucher's taken (none: no outward GST on a supply).
async function gaEinvoiceDocOf(rd, bookId, v, today) {
  const data = await gaEinvoiceData(rd, bookId, { from: v.voucher_date, to: v.voucher_date, today });
  return { applies: data.applies, doc: data.docs.find(d => d.voucher_id === v.id) ?? null };
}
async function gaEwbDocOf(rd, bookId, v) {
  return (await gaEwbData(rd, bookId, { from: v.voucher_date, to: v.voucher_date })).docs.find(d => d.voucher_id === v.id) ?? null;
}
const gaActiveEinvoice = async (rd, bookId, voucherId, mode) => (await rd(
  `SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND voucher_id = $2 AND mode = $3 AND status = 'active'`, [bookId, voucherId, mode]))[0] ?? null;
const gaActiveEwaybill = async (rd, bookId, voucherId, mode) => (await rd(
  `SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND voucher_id = $2 AND mode = $3 AND status = 'active'`, [bookId, voucherId, mode]))[0] ?? null;
const gaEinvoiceByIrn = async (rd, bookId, mode, irn) => (await rd(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND mode = $2 AND irn = $3`,
  [bookId, mode, String(irn ?? '').toLowerCase()]))[0] ?? null;
const gaEwaybillByNo = async (rd, bookId, mode, no) => (await rd(`SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND ewb_no = $3`,
  [bookId, mode, String(no ?? '')]))[0] ?? null;

// A refusal for what the books do not hold, or a number the system will not take: before anything is sent.
function gaRefuseGaps(built, system, docNo) {
  if (built.number_problem) throw gaError(409, 'GA_GST_DOC_NO', built.number_problem, { doc_no: docNo || null });
  if (built.to_fill.length) {
    throw gaError(409, 'GA_GST_DOC_MISSING', `${system} needs what the books do not hold for ${docNo}: ${built.to_fill.join('; ')}. Send it with the request's details, `
      + 'or fill it in where the books keep it, then ask again.', { missing: built.to_fill });
  }
}

// Warn, don't refuse.
function gaIrnWarnings(applies, doc) {
  const out = [];
  if (applies?.state !== 'required') out.push(`E-invoicing is not shown as required for this book, so the IRN is asked for all the same. ${applies?.why ?? ''}`.trim());
  if (doc.past_window) out.push(`The IRP takes an invoice only within its reporting window at this turnover, which ended on ${doc.window_ends}: it may refuse this one.`);
  return out;
}
function gaEwbWarnings(doc) {
  const why = typeof doc.why === 'string' && doc.why ? `${doc.why[0].toLowerCase()}${doc.why.slice(1).replace(/\.$/, '')}` : '';
  if (doc.needs === false) return [`An e-way bill is not needed for this invoice${why ? ` (${why})` : ''}, so it is made all the same.`];
  if (doc.needs == null) return [`Whether this invoice needs an e-way bill is not known${why ? ` (${why})` : ''}; it is made all the same.`];
  return [];
}

function gaReasonOf(value, reasons, what) {
  const code = value == null ? '' : String(value).trim();
  if (!own(reasons, code)) throw gaBad(`${what} is ${Object.entries(reasons).map(([c, w]) => `${c} (${w.toLowerCase()})`).join(', ')}.`, 'reason_code');
  return code;
}
const gaRemarkOf = value => gaTextOf(value, 'remark', 'a remark the portal keeps with the change', 1, 100);
const gaPlaceOf = value => gaTextOf(value, 'from_place', 'the place the goods are now', 1, 100);
function gaKmOf(value) {
  const km = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(km) || km < 1 || km > 4000) throw gaBad('The distance left is a whole number of kilometres, 1 to 4,000.', 'remaining_km');
  return km;
}
const reasonText = (reasons, asked) => {
  const code = String(asked?.reason_code ?? '');
  return `${code} ${own(reasons, code) ? reasons[code] : 'Other'}${asked?.remark ? `: ${asked.remark}` : ''}`.slice(0, 200);
};
const gaAskedOf = async (oc, bookId, request) => (await oc('SELECT payload FROM ga_gst_requests WHERE id = $1 AND book_id = $2', [request.id, bookId]))?.payload ?? {};
// Whether this request's change of an e-way bill is kept: its audit row is there (each is written with the change, in one transaction).
const gaKeptBy = async (oc, bookId, entityId, action, requestId) => Boolean(await oc(
  `SELECT 1 AS kept FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_ewaybill' AND entity_id = $2 AND action = $3 AND after->>'request_id' = $4 LIMIT 1`,
  [bookId, entityId, action, String(requestId)]));

// ── The keep steps: on the transaction they are handed, and doing nothing a second time ────────────────────────────

// An IRN the IRP gave (or, `duplicate`, named in its 2150): the voucher's in this mode. Already kept — by this request, or the IRN itself in
// this mode — it is the answer; kept for another voucher (two vouchers issued under one number), a refusal.
async function gaKeepIrn(qc, oc, { bookId, voucherId, request, result, mode, actor, duplicate = false, why = null }) {
  const by = gaActorOf(actor);
  const irn = typeof result?.irn === 'string' ? result.irn.trim().toLowerCase() : '';
  const was = await oc(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND (request_id = $2 OR (irn = $3 AND mode = $4)) ORDER BY id LIMIT 1`,
    [bookId, request.id, irn, mode]);
  if (was) {
    if (was.voucher_id !== voucherId) {
      throw gaError(409, 'GA_EXISTS', `The IRP gave this document the IRN kept for another voucher already (${was.irn.slice(0, 12)}…): two vouchers carry the same number as issued.`);
    }
    return { einvoice: was, kept: false };
  }
  if (!/^[0-9a-f]{64}$/.test(irn)) throw gaError(502, 'GA_GSP_FAILED', 'The IRP said yes but gave no IRN, so nothing was kept. Fetch it, or ask again.');
  const ackNo = /^[0-9]{1,20}$/.test(String(result.ack_no ?? '')) ? String(result.ack_no) : null;
  const row = await oc(
    `INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, ack_no, ack_date, ack_at, signed_qr, signed_invoice, request_id, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${EINV_COLS}`,
    [bookId, voucherId, mode, irn, ackNo, gaIsDay(result.ack_date) ? result.ack_date : null, isMoment(result.ack_at) ? new Date(result.ack_at) : null,
      typeof result.signed_qr === 'string' && result.signed_qr ? result.signed_qr : null,
      typeof result.signed_invoice === 'string' && result.signed_invoice ? result.signed_invoice : null, request.id, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'gst_einvoice', entityId: row.id, action: duplicate ? 'duplicate' : 'generate', userId: by.id, userName: by.name, source: 'integration',
    reason: duplicate ? `The IRP had an IRN for this document already (its 2150): kept as the voucher's IRN${mode === 'live' ? '' : ` (${mode})`}, because `
      + `${why === 'lost' ? "General Accounting's own earlier request for it had lost its answer" : "the IRP's record of it carries this invoice's date, buyer GSTIN and value"}.` : null,
    after: { ...gaEinvoiceAudit(row), request_id: request.id },
  });
  return { einvoice: row, kept: true };
}

// Whether General Accounting asked the IRP for this document's IRN before and lost the answer: an earlier irnGenerate of the same subject
// and mode that is still 'sent', 'failed', or accepted and not kept (an accepted request carries an error code only then, as gaUnkept
// reads it). Its IRN is then the one the IRP names.
async function gaLostAnswer(oc, { bookId, requestId, subject, mode }) {
  return Boolean(await oc(
    `SELECT 1 AS lost FROM ga_gst_requests
      WHERE book_id = $1 AND system = 'irp' AND operation = 'irnGenerate' AND subject IS NOT DISTINCT FROM $2 AND mode = $3 AND id < $4
        AND (status IN ('sent', 'failed') OR (status = 'accepted' AND error_code IS NOT NULL))
      LIMIT 1`, [bookId, subject ?? null, mode, requestId]));
}

// What is kept of the IRP's refusal: its duplicate (2150) names the IRN it already gave the document number, which becomes the voucher's
// only when it is this invoice's (design §8.11) — General Accounting's own earlier request for it lost its answer (gaLostAnswer), or the
// IRP's record of the IRN carries this invoice's date, buyer GSTIN (as this request sent it) and value (gaIrpRecordMatches). Otherwise,
// and for any other refusal or a duplicate that names no IRN, it keeps nothing (gaIrnGenerate then says the number was used).
async function gaKeepDuplicateIrn(qc, oc, { bookId, voucherId, request, failure, mode, actor }) {
  if (!(failure?.code === 'GSP_DUPLICATE_IRN' || failure?.portal_code === '2150')) return null;
  const named = failure.details && typeof failure.details === 'object' ? failure.details : {};
  if (!/^[0-9a-f]{64}$/i.test(String(named.irn ?? ''))) return null;
  let why = (await gaLostAnswer(oc, { bookId, requestId: request.id, subject: request.subject, mode })) ? 'lost' : null;
  if (!why) {
    const v = await oc('SELECT voucher_date, total FROM ga_vouchers WHERE id = $1 AND book_id = $2', [voucherId, bookId]);
    const sent = (await gaAskedOf(oc, bookId, request)).einvoice ?? {};
    if (v && gaIrpRecordMatches(named, { date: v.voucher_date, buyer_gstin: sent.BuyerDtls?.Gstin ?? null, total_paise: gaToPaise(v.total) })) why = 'record';
  }
  if (!why) return null;
  return gaKeepIrn(qc, oc, { bookId, voucherId, request, result: named, mode, actor, duplicate: true, why });
}

// An IRN the IRP cancelled: marked cancelled, with the reason asked, once.
async function gaKeepIrnCancel(qc, oc, { bookId, request, result, mode, actor }) {
  const by = gaActorOf(actor);
  const asked = await gaAskedOf(oc, bookId, request);
  const irn = String(result?.irn ?? asked.irn ?? '').toLowerCase();
  const before = await oc(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND mode = $2 AND irn = $3 FOR UPDATE`, [bookId, mode, irn]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND', 'General Accounting holds no such IRN in this mode to mark cancelled.');
  if (before.status === 'cancelled') return { einvoice: before, kept: false };
  const reason = reasonText(GA_IRN_CANCEL_REASONS, asked);
  const after = await oc(
    `UPDATE ga_einvoices SET status = 'cancelled', cancel_reason = $2, cancelled_at = $3, cancelled_by_id = $4, cancelled_by = $5 WHERE id = $1 RETURNING ${EINV_COLS}`,
    [before.id, reason, isMoment(result?.cancelled_at) ? new Date(result.cancelled_at) : new Date(), by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'gst_einvoice', entityId: after.id, action: 'cancel', userId: by.id, userName: by.name, source: 'integration', reason,
    before: gaEinvoiceAudit(before), after: { ...gaEinvoiceAudit(after), request_id: request.id },
  });
  return { einvoice: after, kept: true };
}

// The IRP's copy of an IRN: what General Accounting lacks of it (a duplicate kept from a 2150 may come without its signed QR) filled in, and
// nothing it holds overwritten. Filled once: only what is still empty.
async function gaKeepIrnFetch(qc, oc, { bookId, request, result, mode, actor }) {
  const by = gaActorOf(actor);
  const irn = String(result?.irn ?? '').toLowerCase();
  const before = await oc(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND mode = $2 AND irn = $3 FOR UPDATE`, [bookId, mode, irn]);
  if (!before) return { einvoice: null, filled: [] };
  const text = v => (typeof v === 'string' && v ? v : null);
  const fill = {
    signed_qr: before.signed_qr ? null : text(result.signed_qr), signed_invoice: before.signed_invoice ? null : text(result.signed_invoice),
    ack_no: before.ack_no || !/^[0-9]{1,20}$/.test(String(result.ack_no ?? '')) ? null : String(result.ack_no),
    ack_date: before.ack_date || !gaIsDay(result.ack_date) ? null : result.ack_date, ack_at: before.ack_at || !isMoment(result.ack_at) ? null : new Date(result.ack_at),
  };
  const filled = Object.keys(fill).filter(k => fill[k] != null);
  if (!filled.length) return { einvoice: before, filled };
  const after = await oc(
    `UPDATE ga_einvoices SET signed_qr = COALESCE(signed_qr, $2), signed_invoice = COALESCE(signed_invoice, $3), ack_no = COALESCE(ack_no, $4),
            ack_date = COALESCE(ack_date, $5), ack_at = COALESCE(ack_at, $6)
      WHERE id = $1 RETURNING ${EINV_COLS}`, [before.id, fill.signed_qr, fill.signed_invoice, fill.ack_no, fill.ack_date, fill.ack_at]);
  await gaAudit(qc, {
    bookId, entity: 'gst_einvoice', entityId: after.id, action: 'fetch', userId: by.id, userName: by.name, source: 'integration',
    reason: `Filled from the IRP's copy: ${filled.join(', ')}`, before: gaEinvoiceAudit(before), after: { ...gaEinvoiceAudit(after), request_id: request.id, filled },
  });
  return { einvoice: after, filled };
}

// An e-way bill the system made: the voucher's in this mode, with the transport asked. Already kept — by this request, or its number in this
// mode — it is the answer.
async function gaKeepEwb(qc, oc, { bookId, voucherId, request, result, mode, actor }) {
  const by = gaActorOf(actor);
  const no = String(result?.ewb_no ?? '').trim();
  const was = await oc(`SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND (request_id = $2 OR (ewb_no = $3 AND mode = $4)) ORDER BY id LIMIT 1`,
    [bookId, request.id, no, mode]);
  if (was) {
    if (was.voucher_id !== voucherId) throw gaError(409, 'GA_EXISTS', `E-way bill ${no} is kept for another voucher already.`);
    return { ewaybill: was, kept: false };
  }
  if (!/^[0-9]{12}$/.test(no)) {
    throw gaError(502, 'GA_GSP_FAILED', 'The e-way bill system said yes but gave no e-way bill number, so nothing was kept. Look the e-way bill up on the portal.');
  }
  const asked = await gaAskedOf(oc, bookId, request);
  const transport = asked.transport && typeof asked.transport === 'object' && !Array.isArray(asked.transport) ? asked.transport : {};
  const row = await oc(
    `INSERT INTO ga_ewaybills (book_id, voucher_id, mode, ewb_no, ewb_date, ewb_at, valid_upto, transport, request_id, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11) RETURNING ${EWB_COLS}`,
    [bookId, voucherId, mode, no, gaIsDay(result.ewb_date) ? result.ewb_date : null, isMoment(result.ewb_at) ? new Date(result.ewb_at) : null,
      gaIsDay(result.valid_upto) ? result.valid_upto : null, JSON.stringify(transport), request.id, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'gst_ewaybill', entityId: row.id, action: 'generate', userId: by.id, userName: by.name, source: 'integration',
    after: { ...gaEwaybillAudit(row), request_id: request.id },
  });
  return { ewaybill: row, kept: true };
}

// An e-way bill the system extended ('extend': its new last day) or moved to another vehicle ('vehicle'): kept once, by this request's
// audit row, written with the change.
async function gaKeepEwbChange(qc, oc, { bookId, request, result, mode, actor, change }) {
  const by = gaActorOf(actor);
  const asked = await gaAskedOf(oc, bookId, request);
  const no = String(result?.ewb_no ?? asked.ewb_no ?? '').trim();
  const before = await oc(`SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND ewb_no = $3 FOR UPDATE`, [bookId, mode, no]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND', `General Accounting holds no e-way bill ${no} in this mode to change.`);
  if (await gaKeptBy(oc, bookId, before.id, change, request.id)) return { ewaybill: before, kept: false };
  let after;
  if (change === 'extend') {
    if (!gaIsDay(result?.valid_upto)) throw gaError(502, 'GA_GSP_FAILED', 'The e-way bill system said yes but gave no new last day, so nothing was kept.');
    after = await oc(`UPDATE ga_ewaybills SET valid_upto = $2, updated_by_id = $3, updated_by = $4, updated_at = now() WHERE id = $1 RETURNING ${EWB_COLS}`,
      [before.id, result.valid_upto, by.id, by.name]);
  } else {
    const vehicle = String(result?.vehicle_no ?? asked.vehicle_no ?? '').toUpperCase();
    after = await oc(`UPDATE ga_ewaybills SET transport = transport || $2::jsonb, updated_by_id = $3, updated_by = $4, updated_at = now() WHERE id = $1 RETURNING ${EWB_COLS}`,
      [before.id, JSON.stringify({ vehicle_no: vehicle }), by.id, by.name]);
    // so the print and the e-way bill agree: a dispatch update of the voucher's details, where it has them (design §8.12)
    const rows = await gaArapRowsOf(qc, before.voucher_id);
    if (rows.details) {
      await oc(
        `INSERT INTO ga_arap_detail_updates (book_id, voucher_id, changes, before, reason, source, created_by_id, created_by)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, 'Vehicle changed on the e-way bill', 'ewb', $5, $6) RETURNING id`,
        [bookId, before.voucher_id, JSON.stringify({ vehicle_no: vehicle }), JSON.stringify({ vehicle_no: rows.effective?.vehicle_no ?? null }), by.id, by.name]);
    }
  }
  const reasons = change === 'extend' ? GA_EWB_EXTEND_REASONS : GA_EWB_VEHICLE_REASONS;
  await gaAudit(qc, {
    bookId, entity: 'gst_ewaybill', entityId: after.id, action: change === 'extend' ? 'extend' : 'vehicle', userId: by.id, userName: by.name, source: 'integration',
    reason: `${reasonText(reasons, asked)}${asked.from_place ? ` (from ${asked.from_place})` : ''}`,
    before: gaEwaybillAudit(before),
    after: { ...gaEwaybillAudit(after), request_id: request.id, ...(change === 'extend' ? { remaining_km: asked.remaining_km ?? null } : {}) },
  });
  return { ewaybill: after, kept: true };
}

// An e-way bill the system cancelled: marked cancelled, with the reason asked, once.
async function gaKeepEwbCancel(qc, oc, { bookId, request, result, mode, actor }) {
  const by = gaActorOf(actor);
  const asked = await gaAskedOf(oc, bookId, request);
  const no = String(result?.ewb_no ?? asked.ewb_no ?? '').trim();
  const before = await oc(`SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND ewb_no = $3 FOR UPDATE`, [bookId, mode, no]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND', `General Accounting holds no e-way bill ${no} in this mode to mark cancelled.`);
  if (before.status === 'cancelled') return { ewaybill: before, kept: false };
  const reason = reasonText(GA_EWB_CANCEL_REASONS, asked);
  const after = await oc(
    `UPDATE ga_ewaybills SET status = 'cancelled', cancel_reason = $2, cancelled_at = $3, cancelled_by_id = $4, cancelled_by = $5 WHERE id = $1 RETURNING ${EWB_COLS}`,
    [before.id, reason, isMoment(result?.cancelled_at) ? new Date(result.cancelled_at) : new Date(), by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'gst_ewaybill', entityId: after.id, action: 'cancel', userId: by.id, userName: by.name, source: 'integration', reason,
    before: gaEwaybillAudit(before), after: { ...gaEwaybillAudit(after), request_id: request.id },
  });
  return { ewaybill: after, kept: true };
}

// ── The view (no provider call) ─────────────────────────────────────────────────────────────────────────────────────

// What the IRP or the e-way bill system did for this voucher that General Accounting has not kept (GA_NOT_KEPT: an accepted request is the
// only kind that carries an error code), with the key that keeps it: [{ request_id, system, operation, operation_label, mode, test,
// reference, retry_key, at }]. A fetch keeps nothing that must be kept, so none is listed.
async function gaUnkept(rd, bookId, subject) {
  const rows = await rd(`SELECT id, system, operation, mode, reference, idempotency_key, finished_at FROM ga_gst_requests
                          WHERE book_id = $1 AND subject = $2 AND system IN ('irp', 'ewb') AND operation <> 'irnGet' AND status = 'accepted' AND error_code IS NOT NULL
                          ORDER BY id`, [bookId, subject]);
  const out = [];
  for (const r of rows) {
    const ref = r.reference ?? '';
    let kept;
    if (r.operation === 'irnGenerate') {
      kept = (await rd(`SELECT 1 AS kept FROM ga_einvoices WHERE book_id = $1 AND mode = $2 AND (request_id = $3 OR irn = $4) LIMIT 1`, [bookId, r.mode, r.id, ref])).length > 0;
    } else if (r.operation === 'ewbGenerate') {
      kept = (await rd(`SELECT 1 AS kept FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND (request_id = $3 OR ewb_no = $4) LIMIT 1`, [bookId, r.mode, r.id, ref])).length > 0;
    } else if (r.operation === 'irnCancel') {
      kept = (await rd(`SELECT 1 AS kept FROM ga_einvoices WHERE book_id = $1 AND mode = $2 AND irn = $3 AND status = 'cancelled'`, [bookId, r.mode, ref])).length > 0;
    } else if (r.operation === 'ewbCancel') {
      kept = (await rd(`SELECT 1 AS kept FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND ewb_no = $3 AND status = 'cancelled'`, [bookId, r.mode, ref])).length > 0;
    } else {
      const bill = (await rd(`SELECT id FROM ga_ewaybills WHERE book_id = $1 AND mode = $2 AND ewb_no = $3`, [bookId, r.mode, ref]))[0];
      kept = bill ? (await rd(`SELECT 1 AS kept FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_ewaybill' AND entity_id = $2 AND after->>'request_id' = $3 LIMIT 1`,
        [bookId, bill.id, String(r.id)])).length > 0 : false;
    }
    if (kept) continue;
    out.push({
      request_id: r.id, system: r.system, operation: r.operation, operation_label: GA_LINK_OPERATIONS[r.operation] ?? r.operation, mode: r.mode, test: r.mode !== 'live',
      reference: r.reference ?? null, retry_key: r.idempotency_key ?? null, at: iso(r.finished_at),
    });
  }
  return out;
}

// A voucher's IRNs and e-way bills, for its screen: { voucher, mode, mode_label, linked, test, live, einvoice, ewaybill, unkept, choices }.
//   einvoice   { can_have, why_not, needed: { needs, state, why, window_ends, past_window } (gaEinvoiceData), to_fill (what the books alone
//              leave missing, the number's problem among it), items (what `details.items` fills, in order), active (this mode's active
//              IRN), history (every IRN of this mode, newest first), other_modes (every other mode's, each labelled TEST unless live) }
//   ewaybill   { can_have, why_not, needed: { needs, why } (gaEwbData), to_fill, active, history, other_modes } — each with its state and
//              windows by `now`: an active e-way bill past its last day reads as expired, and nothing is written
//   unkept     what a system did here that General Accounting has not kept, with the key that keeps it
//   choices    the reasons and transport modes the portals take, in their codes
// Reads only: no provider call, no write; never cached (the windows turn on the clock, which no table change announces).
export async function gaGstDocsView(rd, bookId, voucherId, { now = new Date(), today } = {}) {
  markUncacheable();
  const v = await gaDocVoucher(rd, bookId, voucherId);
  const mode = await gaLinkModeOf(rd, bookId);
  const einvoices = await rd(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND voucher_id = $2 ORDER BY id DESC`, [bookId, v.id]);
  const ewaybills = await rd(`SELECT ${EWB_COLS} FROM ga_ewaybills WHERE book_id = $1 AND voucher_id = $2 ORDER BY id DESC`, [bookId, v.id]);
  const irnWhy = gaWhyNot(v, 'irn');
  const ewbWhy = gaWhyNot(v, 'ewb');
  const seller = irnWhy && ewbWhy ? null : gaSellerOf(await gaTaxProfileView(rd, bookId));
  const rows = await gaArapRowsOf(rd, v.id);
  let irn = { can_have: !irnWhy, why_not: irnWhy?.text ?? null, needed: null, to_fill: [], items: [] };
  if (!irnWhy) {
    const { applies, doc } = await gaEinvoiceDocOf(rd, bookId, v, today);
    if (!doc) irn = { ...irn, can_have: false, why_not: NO_GST.irn };
    else {
      irn = {
        ...irn, needed: { needs: doc.needs, state: applies.state, why: applies.why, window_ends: doc.window_ends ?? null, past_window: doc.past_window === true },
        to_fill: gaIrnBuild(doc, seller, gaDocDetailsFromRows(rows, doc, seller)).to_fill,
        items: doc.lines.map((l, i) => ({
          sl_no: i + 1, description: l.description || '', hsn_sac: l.hsn_sac || null, rate: l.rate ?? null, uqc: l.uqc || null, taxable_value_paise: l.taxable_value_paise,
        })),
      };
    }
  }
  let ewb = { can_have: !ewbWhy, why_not: ewbWhy?.text ?? null, needed: null, to_fill: [] };
  if (!ewbWhy) {
    const doc = await gaEwbDocOf(rd, bookId, v);
    if (!doc) ewb = { ...ewb, can_have: false, why_not: NO_GST.ewb };
    else ewb = { ...ewb, needed: { needs: doc.needs, why: doc.why ?? null }, to_fill: gaEwbBuild(doc, seller, { details: gaDocDetailsFromRows(rows, doc, seller) }).to_fill };
  }
  const split = (rows, out) => ({
    active: out(rows.find(r => r.mode === mode && r.status === 'active') ?? null), history: rows.filter(r => r.mode === mode).map(r => out(r)),
    other_modes: rows.filter(r => r.mode !== mode).map(r => out(r)),
  });
  return {
    voucher: gaVoucherOut(v), mode, mode_label: GA_LINK_MODE_INFO[mode].label, linked: mode !== 'off', test: mode === 'test' || mode === 'sandbox', live: mode === 'live',
    einvoice: { ...irn, ...split(einvoices, r => gaEinvoiceOut(r, now)) },
    ewaybill: { ...ewb, ...split(ewaybills, r => gaEwaybillOut(r, now)) },
    unkept: await gaUnkept(rd, bookId, gaDocSubject(v)),
    // the document's own details, with the latest dispatch update on top (null for a voucher with none): the e-way bill dialog prefills from them
    document: { details: rows.effective },
    choices: {
      irn_cancel: GA_IRN_CANCEL_REASONS, ewb_cancel: GA_EWB_CANCEL_REASONS, ewb_extend: GA_EWB_EXTEND_REASONS, ewb_vehicle: GA_EWB_VEHICLE_REASONS,
      transport_modes: GA_TRANSPORT_MODES,
    },
  };
}

// ── The IRN: get, cancel, fetch ─────────────────────────────────────────────────────────────────────────────────────

const gaIrnRun = (p, ctx, input) => p.irnGenerate(ctx, { einvoice: input.einvoice });
const gaIrnCancelRun = (p, ctx, input) => p.irnCancel(ctx, {
  irn: input.irn, reason_code: input.reason_code, remark: input.remark, ...(ctx.mode === 'test' ? { ack_at: input.ack_at } : {}),
});
const gaIrnGetRun = (p, ctx, input) => p.irnGet(ctx, { irn: input.irn });

const gaDocAnswer = (v, done, extra) => ({
  voucher: gaVoucherOut(v), mode: done.request.mode, test: done.request.test, request: done.request, ...extra, ...(done.replayed ? { replayed: true } : {}),
});
async function gaIrnAnswer(v, done, now, warnings = []) {
  const row = done.recorded?.einvoice ?? await gaEinvoiceByIrn(q, v.book_id, done.request.mode, done.result?.irn ?? done.request.reference);
  return gaDocAnswer(v, done, { einvoice: gaEinvoiceOut(row, now), warnings, duplicate: false });
}
// The IRP's duplicate, answered with the IRN it named, once that is kept as this voucher's (its refused step: gaKeepDuplicateIrn). Null for
// any other refusal, which goes on as it is.
async function gaDuplicateAnswer(bookId, v, e, now, replayed) {
  const said = e?.body;
  if (!(said?.gsp_code === 'GSP_DUPLICATE_IRN' || said?.portal_code === '2150') || !Number.isSafeInteger(said.request_id)) return null;
  const row = (await q(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND request_id = $2`, [bookId, said.request_id]))[0];
  if (!row || row.voucher_id !== v.id) return null;
  const request = gaPublicRequest((await q(`SELECT ${REQ_COLS} FROM ga_gst_requests WHERE id = $1 AND book_id = $2`, [said.request_id, bookId]))[0]);
  return {
    voucher: gaVoucherOut(v), mode: row.mode, test: row.mode !== 'live', request, einvoice: gaEinvoiceOut(row, now), warnings: [], duplicate: true,
    message: `The IRP had an IRN for ${gaDocNoOf(v)} already: it is kept as this voucher's IRN${row.mode === 'live' ? '' : ` (${row.mode})`}.`,
    ...(replayed ? { replayed: true } : {}),
  };
}

// Get the IRN of a posted sales invoice, credit note or debit note from the IRP: refused plainly before anything is sent for a voucher that
// gets none, a number the IRP will not take, what the books do not hold (unless `details` brings it), or an active IRN in this mode; then
// asked, and kept as the voucher's IRN in this mode. The IRP's duplicate is answered with the IRN it already gave (duplicate: true). Answers
// { voucher, mode, test, request, einvoice, warnings, duplicate, message?, replayed? }.
export async function gaIrnGenerate(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'irn'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'irp', operation: 'irnGenerate', subject: gaDocSubject(v), idempotencyKey: key };
  const how = {
    ...opts, mode, keep: (qc, oc, done) => gaKeepIrn(qc, oc, { bookId, voucherId: v.id, ...done, actor }),
    keepRefused: (qc, oc, done) => gaKeepDuplicateIrn(qc, oc, { bookId, voucherId: v.id, ...done, actor }),
  };
  const replay = await gaKeyUsed(bookId, key);
  try {
    if (replay) return await gaIrnAnswer(v, await gaReturnCall(bookId, spec, actor, gaIrnRun, how), now);
    gaRefuse(gaWhyNot(v, 'irn'));
    const active = await gaActiveEinvoice(q, bookId, v.id, mode);
    if (active) {
      throw gaError(409, 'GA_EXISTS', `This voucher has an active IRN in ${inMode(mode)} already (${active.irn.slice(0, 12)}…): cancel it first, or fetch the IRP's copy.`,
        { einvoice: gaEinvoiceOut(active, now) });
    }
    const { applies, doc } = await gaEinvoiceDocOf(q, bookId, v, opts.today);
    if (!doc) throw gaError(409, 'GA_GST_DOC_KIND', NO_GST.irn);
    const seller = gaSellerOf(await gaTaxProfileView(q, bookId));
    const details = gaMergeDetails(gaDocDetailsFromRows(await gaArapRowsOf(q, v.id), doc, seller), gaDocDetailsOf(b.details, doc.lines.length));
    const built = gaIrnBuild(doc, seller, details);
    gaRefuseGaps(built, 'The IRP', gaDocNoOf(v));
    const done = await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, einvoice: built.json } }, actor, gaIrnRun, how);
    return await gaIrnAnswer(v, done, now, gaIrnWarnings(applies, doc));
  } catch (e) {
    const dup = await gaDuplicateAnswer(bookId, v, e, now, replay);
    if (dup) return dup;
    const said = e?.body;
    if (said?.gsp_code === 'GSP_DUPLICATE_IRN' || said?.portal_code === '2150') {
      // the IRP's duplicate, and its IRN not this invoice's (gaKeepDuplicateIrn kept nothing): the number was used on the IRP
      const irn = String(said.details?.irn ?? '');
      throw gaError(409, 'GA_IRN_NUMBER_USED', `The IRP already has an IRN for ${gaDocNoOf(v)}${irn ? ` (${irn.slice(0, 12)}…)` : ''}, and General Accounting can't tell `
        + "it is this invoice's, so nothing is kept. If this invoice was e-invoiced elsewhere, record it there; if another document took this number, the "
        + 'numbering must be put right.', { request_id: said.request_id ?? null, test: said.test ?? null });
    }
    throw e;
  }
}

// Cancel the voucher's active IRN in this mode on the IRP (`reason_code` 1 to 4, a `remark`): the IRP judges its 24 hours (in test mode the
// stand-in is handed the acknowledgement, which it forgets on a restart). Kept as cancelled once the IRP says so. Answers { voucher, mode,
// test, request, einvoice, replayed? }.
export async function gaIrnCancel(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'irn'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'irp', operation: 'irnCancel', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepIrnCancel(qc, oc, { bookId, ...done, actor }) };
  const answer = async done => gaDocAnswer(v, done, {
    einvoice: gaEinvoiceOut(done.recorded?.einvoice ?? await gaEinvoiceByIrn(q, bookId, done.request.mode, done.result?.irn ?? done.request.reference), now),
  });
  if (await gaKeyUsed(bookId, key)) return answer(await gaReturnCall(bookId, spec, actor, gaIrnCancelRun, how));
  const reason = gaReasonOf(b.reason_code, GA_IRN_CANCEL_REASONS, 'The reason to cancel an IRN');
  const remark = gaRemarkOf(b.remark);
  const active = await gaActiveEinvoice(q, bookId, v.id, mode);
  if (!active) throw gaError(404, 'GA_NOT_FOUND', `This voucher has no active IRN in ${inMode(mode)} to cancel.`);
  return answer(await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, irn: active.irn, reason_code: reason, remark, ack_at: iso(active.ack_at) } }, actor,
    gaIrnCancelRun, how));
}

// Fetch the IRP's copy of the voucher's IRN in this mode (the active one, else the newest): what General Accounting lacks of it is filled in.
// A key is optional. Answers { voucher, mode, test, request, irp (the IRP's copy), einvoice (General Accounting's), filled, replayed? }.
export async function gaIrnGet(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body ?? {});
  const key = gaIdempotencyKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'irn'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'irp', operation: 'irnGet', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepIrnFetch(qc, oc, { bookId, ...done, actor }) };
  const answer = async done => {
    const r = done.result ?? {};
    const row = done.recorded?.einvoice ?? await gaEinvoiceByIrn(q, bookId, done.request.mode, r.irn ?? done.request.reference);
    return gaDocAnswer(v, done, {
      irp: {
        irn: r.irn ?? null, status: r.status ?? null, ack_no: r.ack_no ?? null, ack_date: r.ack_date ?? null, ack_at: r.ack_at ?? null, cancelled_at: r.cancelled_at ?? null,
        signed_qr: r.signed_qr ?? null, signed_invoice: r.signed_invoice ?? null,
      },
      einvoice: gaEinvoiceOut(row, now), filled: done.recorded?.filled ?? [],
    });
  };
  if (key && await gaKeyUsed(bookId, key)) return answer(await gaReturnCall(bookId, spec, actor, gaIrnGetRun, how));
  const row = (await q(`SELECT ${EINV_COLS} FROM ga_einvoices WHERE book_id = $1 AND voucher_id = $2 AND mode = $3 ORDER BY (status = 'active') DESC, id DESC LIMIT 1`,
    [bookId, v.id, mode]))[0];
  if (!row) throw gaError(404, 'GA_NOT_FOUND', `This voucher has no IRN in ${inMode(mode)} to fetch.`);
  return answer(await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, irn: row.irn } }, actor, gaIrnGetRun, how));
}

// ── As made in Tally (design 2026-11-27 §8.10; plan 2026-11-27-ga-tally-items-orders Task 14, R17) ─────────────────────────

const GA_TALLY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$/;
const GA_MODE_DIGITS = Object.freeze({ road: '1', rail: '2', air: '3', ship: '4' });

// The IRN and the e-way bills Tally made for an imported invoice or credit note, kept as General Accounting keeps its own — nothing is sent
// anywhere. Each hangs off a "made in Tally" request (R17): system irp / ewb, operation irnRecord / ewbRecord, provider tally, mode live
// (Tally's documents were made on the live portals), accepted at once, payload {}, summary { from: 'tally' }, the book's GSTIN, the
// voucher's subject as a request names it; keyed tally:irn:<GUID> and tally:ewb:<GUID>:<n>, so a re-run finds each and makes nothing. One
// cancelled in Tally is kept cancelled, with Tally's date, reason and code. An IRN that isn't 64 hexadecimal characters, or an e-way bill
// number that isn't 12 digits, isn't kept, and is said; so is a second active e-way bill. Writes on the transaction it is handed, with an
// audit row for each kept (source 'import'). Answers { irn: { id, irn, status, made } | null, ewb: [{ id, ewb_no, status, made }], notes }.
export async function gaRecordTallyDocs(qc, oc, { bookId, voucherId, guid, header }, actor) {
  const by = gaActorOf(actor);
  const notes = [];
  const out = { irn: null, ewb: [], notes };
  const h = header ?? {};
  // A block with no number is the transport details Tally keeps for an e-way bill never made (a credit note's, often): nothing to record,
  // and nothing to say. A number that is there but not 12 digits is still said, below.
  const ewbs = (Array.isArray(h.ewb) ? h.ewb : []).filter(e => String(e?.number ?? '').trim() !== '');
  if (!h.irn && !ewbs.length) return out;
  const v = await gaDocVoucher(qc, bookId, voucherId);
  // the book's GSTIN as a request's: the tax profile's, else its billing entity's (gaTaxProfileView's effective one)
  const gstin = (await gaTaxProfileView(qc, bookId))?.effective?.gstin ?? null;
  if (!gstin || !/^[0-9]{2}[0-9A-Z]{13}$/.test(gstin)) {
    notes.push("The book has no GSTIN (its tax profile, or its billing entity), so Tally's IRN and e-way bill aren't recorded.");
    return out;
  }
  const keyOf = what => (GA_TALLY_KEY.test(`tally:${what}:${guid}`) ? `tally:${what}:${guid}` : `tally:${what}:v${voucherId}`);
  const requestFor = async (system, operation, key, reference) => {
    const was = (await qc('SELECT id FROM ga_gst_requests WHERE book_id = $1 AND idempotency_key = $2', [bookId, key]))[0];
    if (was) return was.id;
    return (await oc(
      `INSERT INTO ga_gst_requests (book_id, gstin, system, operation, subject, mode, provider, idempotency_key, status, reference, payload, summary,
                                    made_by_id, made_by, created_by_id, created_by, finished_at)
       VALUES ($1, $2, $3, $4, $5, 'live', 'tally', $6, 'accepted', $7, '{}'::jsonb, $8::jsonb, $9, $10, $9, $10, now()) RETURNING id`,
      [bookId, gstin, system, operation, gaDocSubject(v).slice(0, 200), key, reference, JSON.stringify({ from: 'tally' }), by.id, by.name])).id;
  };
  const cancelReason = (code, reason) => `Cancelled in Tally${code ? ` (code ${code})` : ''}${reason ? `: ${reason}` : ''}`.slice(0, 200);
  if (h.irn) {
    const irn = String(h.irn.irn ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(irn)) notes.push(`Tally's IRN "${String(h.irn.irn ?? '').slice(0, 16)}…" isn't 64 hexadecimal characters, so it isn't recorded.`);
    else {
      const requestId = await requestFor('irp', 'irnRecord', keyOf('irn'), irn);
      let row = await oc(`SELECT id, voucher_id, irn, status FROM ga_einvoices WHERE book_id = $1 AND (request_id = $2 OR (mode = 'live' AND irn = $3)) ORDER BY id LIMIT 1`,
        [bookId, requestId, irn]);
      let made = false;
      if (row && row.voucher_id !== voucherId) notes.push(`Tally's IRN ${irn.slice(0, 12)}… is kept for another voucher already, so it isn't recorded here.`);
      else if (!row) {
        const cancelled = h.irn.cancelled === true;
        row = await oc(
          `INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, ack_no, ack_date, signed_qr, status, cancel_reason, cancelled_at, cancelled_by_id, cancelled_by,
                                     request_id, created_by_id, created_by)
           VALUES ($1, $2, 'live', $3, $4, $5, $6, $7, $8, CASE WHEN $7 = 'cancelled' THEN COALESCE($9::date::timestamptz, now()) END, $10, $11, $12, $13, $14)
           RETURNING id, voucher_id, irn, status`,
          [bookId, voucherId, irn, /^[0-9]{1,20}$/.test(String(h.irn.ack_no ?? '')) ? String(h.irn.ack_no) : null, gaIsDay(h.irn.ack_date) ? h.irn.ack_date : null,
            typeof h.irn.signed_qr === 'string' && h.irn.signed_qr ? h.irn.signed_qr : null, cancelled ? 'cancelled' : 'active',
            cancelled ? cancelReason(h.irn.cancel_code, h.irn.cancel_reason) : null, cancelled && gaIsDay(h.irn.cancel_date) ? h.irn.cancel_date : null,
            cancelled ? by.id : null, cancelled ? by.name : null, requestId, by.id, by.name]);
        made = true;
        await gaAudit(qc, { bookId, entity: 'gst_einvoice', entityId: row.id, action: 'record', userId: by.id, userName: by.name, source: 'import',
          reason: 'Made in Tally: recorded as Tally made it, nothing sent.', after: { irn: row.irn, status: row.status, voucher_id: voucherId, request_id: requestId } });
      }
      if (row && row.voucher_id === voucherId) out.irn = { id: row.id, irn: row.irn, status: row.status, made };
    }
  }
  for (const [n, e] of ewbs.entries()) {
    const no = String(e?.number ?? '').trim();
    if (!/^[0-9]{12}$/.test(no)) { notes.push(`Tally's e-way bill "${no.slice(0, 20)}" isn't 12 digits, so it isn't recorded.`); continue; }
    const requestId = await requestFor('ewb', 'ewbRecord', `${keyOf('ewb')}:${n + 1}`, no);
    let row = await oc(`SELECT id, voucher_id, ewb_no, status FROM ga_ewaybills WHERE book_id = $1 AND (request_id = $2 OR (mode = 'live' AND ewb_no = $3)) ORDER BY id LIMIT 1`,
      [bookId, requestId, no]);
    let made = false;
    if (row && row.voucher_id !== voucherId) { notes.push(`Tally's e-way bill ${no} is kept for another voucher already, so it isn't recorded here.`); continue; }
    if (!row) {
      const cancelled = e.cancelled === true;
      if (!cancelled && await oc(`SELECT id FROM ga_ewaybills WHERE book_id = $1 AND voucher_id = $2 AND mode = 'live' AND status = 'active'`, [bookId, voucherId])) {
        notes.push(`Tally's e-way bill ${no} is a second active one for this invoice, so it isn't recorded.`);
        continue;
      }
      const mode = own(GA_MODE_DIGITS, e.mode) ? GA_MODE_DIGITS[e.mode] : null;
      const transport = {
        mode, mode_label: mode ? GA_TRANSPORT_MODES[mode] : null, distance_km: Number.isFinite(e.distance_km) ? e.distance_km : null, vehicle_no: e.vehicle_no ?? null,
        vehicle_type: e.vehicle_type ?? null, transporter_id: e.transporter_id ?? null, from_place: e.from_place ?? null, from_pin: e.from_pin ?? null,
        to_place: e.to_place ?? null, to_pin: e.to_pin ?? null,
      };
      row = await oc(
        `INSERT INTO ga_ewaybills (book_id, voucher_id, mode, ewb_no, ewb_date, valid_upto, transport, status, cancel_reason, cancelled_at, cancelled_by_id, cancelled_by,
                                   request_id, created_by_id, created_by)
         VALUES ($1, $2, 'live', $3, $4, $5, $6::jsonb, $7, $8, CASE WHEN $7 = 'cancelled' THEN now() END, $9, $10, $11, $12, $13) RETURNING id, voucher_id, ewb_no, status`,
        [bookId, voucherId, no, gaIsDay(e.date) ? e.date : null, gaIsDay(e.valid_upto) ? e.valid_upto : null, JSON.stringify(transport), cancelled ? 'cancelled' : 'active',
          cancelled ? cancelReason(null, null) : null, cancelled ? by.id : null, cancelled ? by.name : null, requestId, by.id, by.name]);
      made = true;
      await gaAudit(qc, { bookId, entity: 'gst_ewaybill', entityId: row.id, action: 'record', userId: by.id, userName: by.name, source: 'import',
        reason: 'Made in Tally: recorded as Tally made it, nothing sent.', after: { ewb_no: row.ewb_no, status: row.status, voucher_id: voucherId, request_id: requestId } });
    }
    out.ewb.push({ id: row.id, ewb_no: row.ewb_no, status: row.status, made });
  }
  return out;
}

// ── The e-way bill: generate, extend, cancel, change the vehicle ───────────────────────────────────────────────────

const gaEwbRun = (p, ctx, input) => p.ewbGenerate(ctx, { ewb: input.ewb, ...(ctx.mode === 'test' ? { last_no: input.last_no } : {}) });
const gaEwbExtendRun = (p, ctx, input) => p.ewbExtend(ctx, {
  ewb_no: input.ewb_no, remaining_km: input.remaining_km, reason_code: input.reason_code, remark: input.remark, from_place: input.from_place,
  ...(ctx.mode === 'test' ? { valid_upto: input.valid_upto } : {}),
});
const gaEwbCancelRun = (p, ctx, input) => p.ewbCancel(ctx, {
  ewb_no: input.ewb_no, reason_code: input.reason_code, remark: input.remark, ...(ctx.mode === 'test' ? { ewb_at: input.ewb_at } : {}),
});
const gaEwbVehicleRun = (p, ctx, input) => p.ewbUpdateVehicle(ctx, {
  ewb_no: input.ewb_no, vehicle_no: input.vehicle_no, from_place: input.from_place, reason_code: input.reason_code, remark: input.remark,
  ...(ctx.mode === 'test' ? { valid_upto: input.valid_upto } : {}),
});
async function gaEwbAnswer(v, done, now, warnings) {
  const row = done.recorded?.ewaybill ?? await gaEwaybillByNo(q, v.book_id, done.request.mode, done.result?.ewb_no ?? done.request.reference);
  return gaDocAnswer(v, done, { ewaybill: gaEwaybillOut(row, now), ...(warnings ? { warnings } : {}) });
}
// The voucher's active e-way bill in this mode, for a change; none is not found.
async function gaEwbToChange(bookId, v, mode, what) {
  const active = await gaActiveEwaybill(q, bookId, v.id, mode);
  if (!active) throw gaError(404, 'GA_NOT_FOUND', `This voucher has no active e-way bill in ${inMode(mode)} to ${what}.`);
  return active;
}

// Generate the e-way bill of a posted sales invoice (`transport`, and `details` for what the books do not hold): refused plainly before
// anything is sent for a voucher that gets none, a number the system will not take, what is missing, or an active e-way bill in this mode;
// then made, and kept as the voucher's e-way bill in this mode. One not needed (under the threshold, services only) goes ahead with the
// warning. Answers { voucher, mode, test, request, ewaybill, warnings, replayed? }.
export async function gaEwbGenerate(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'ewb'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'ewb', operation: 'ewbGenerate', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepEwb(qc, oc, { bookId, voucherId: v.id, ...done, actor }) };
  if (await gaKeyUsed(bookId, key)) return gaEwbAnswer(v, await gaReturnCall(bookId, spec, actor, gaEwbRun, how), now, []);
  gaRefuse(gaWhyNot(v, 'ewb'));
  const transport = gaTransportOf(b.transport);
  const active = await gaActiveEwaybill(q, bookId, v.id, mode);
  if (active) {
    throw gaError(409, 'GA_EXISTS', `This voucher has an active e-way bill in ${inMode(mode)} already (${active.ewb_no}): cancel it first, or change it.`,
      { ewaybill: gaEwaybillOut(active, now) });
  }
  const doc = await gaEwbDocOf(q, bookId, v);
  if (!doc) throw gaError(409, 'GA_GST_DOC_KIND', NO_GST.ewb);
  const seller = gaSellerOf(await gaTaxProfileView(q, bookId));
  const details = gaMergeDetails(gaDocDetailsFromRows(await gaArapRowsOf(q, v.id), doc, seller), gaDocDetailsOf(b.details, doc.lines.length));
  const built = gaEwbBuild(doc, seller, { transport, details });
  gaRefuseGaps(built, 'The e-way bill system', gaDocNoOf(v));
  // the last number the book holds in this mode: the stand-in's counter starts again when the server restarts (handed to it alone)
  const lastNo = (await q('SELECT max(ewb_no) AS n FROM ga_ewaybills WHERE book_id = $1 AND mode = $2', [bookId, mode]))[0]?.n ?? null;
  const done = await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, ewb: built.json, transport, last_no: lastNo } }, actor, gaEwbRun, how);
  return gaEwbAnswer(v, done, now, gaEwbWarnings(doc));
}

// Extend the voucher's active e-way bill in this mode (`remaining_km`, `reason_code`, `remark`, `from_place`): the system judges its window,
// 8 hours either side of its lapse (in test mode the stand-in is handed the bill's last day). Kept with its new last day, once.
export async function gaEwbExtend(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'ewb'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'ewb', operation: 'ewbExtend', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepEwbChange(qc, oc, { bookId, ...done, actor, change: 'extend' }) };
  if (await gaKeyUsed(bookId, key)) return gaEwbAnswer(v, await gaReturnCall(bookId, spec, actor, gaEwbExtendRun, how), now);
  const km = gaKmOf(b.remaining_km);
  const reason = gaReasonOf(b.reason_code, GA_EWB_EXTEND_REASONS, 'The reason to extend an e-way bill');
  const remark = gaRemarkOf(b.remark);
  const from = gaPlaceOf(b.from_place);
  const active = await gaEwbToChange(bookId, v, mode, 'extend');
  return gaEwbAnswer(v, await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, ewb_no: active.ewb_no, remaining_km: km, reason_code: reason, remark,
    from_place: from, valid_upto: active.valid_upto } }, actor, gaEwbExtendRun, how), now);
}

// Cancel the voucher's active e-way bill in this mode (`reason_code` 1 to 4, a `remark`): the system judges its 24 hours (in test mode the
// stand-in is handed the moment it was made). Kept as cancelled, once.
export async function gaEwbCancel(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'ewb'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'ewb', operation: 'ewbCancel', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepEwbCancel(qc, oc, { bookId, ...done, actor }) };
  if (await gaKeyUsed(bookId, key)) return gaEwbAnswer(v, await gaReturnCall(bookId, spec, actor, gaEwbCancelRun, how), now);
  const reason = gaReasonOf(b.reason_code, GA_EWB_CANCEL_REASONS, 'The reason to cancel an e-way bill');
  const remark = gaRemarkOf(b.remark);
  const active = await gaEwbToChange(bookId, v, mode, 'cancel');
  return gaEwbAnswer(v, await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, ewb_no: active.ewb_no, reason_code: reason, remark, ewb_at: iso(active.ewb_at) } },
    actor, gaEwbCancelRun, how), now);
}

// Move the voucher's active e-way bill in this mode to another vehicle (`vehicle_no`, `from_place`, `reason_code` 1 to 4, a `remark`): the
// system refuses once it has lapsed (in test mode the stand-in is handed its last day). Kept with the new vehicle, once.
export async function gaEwbUpdateVehicle(bookId, body, actor, opts = {}) {
  const b = gaBodyOf(body);
  const key = gaNeedKey(b.idempotency_key);
  const v = await gaDocVoucher(q, bookId, b.voucher_id);
  gaRefuse(gaImported(v, 'ewb'));
  const mode = await gaReturnMode(bookId);
  const now = nowOf(opts);
  const spec = { system: 'ewb', operation: 'ewbUpdateVehicle', subject: gaDocSubject(v), idempotencyKey: key };
  const how = { ...opts, mode, keep: (qc, oc, done) => gaKeepEwbChange(qc, oc, { bookId, ...done, actor, change: 'vehicle' }) };
  if (await gaKeyUsed(bookId, key)) return gaEwbAnswer(v, await gaReturnCall(bookId, spec, actor, gaEwbVehicleRun, how), now);
  const vehicle = gaVehicleOf(b.vehicle_no, 'vehicle_no');
  if (!vehicle) throw gaBad('Give the number of the vehicle the goods move on now.', 'vehicle_no');
  const from = gaPlaceOf(b.from_place);
  const reason = gaReasonOf(b.reason_code, GA_EWB_VEHICLE_REASONS, 'The reason for the vehicle');
  const remark = gaRemarkOf(b.remark);
  const active = await gaEwbToChange(bookId, v, mode, 'move to another vehicle');
  return gaEwbAnswer(v, await gaReturnCall(bookId, { ...spec, input: { voucher_id: v.id, ewb_no: active.ewb_no, vehicle_no: vehicle, from_place: from, reason_code: reason,
    remark, valid_upto: active.valid_upto } }, actor, gaEwbVehicleRun, how), now);
}
