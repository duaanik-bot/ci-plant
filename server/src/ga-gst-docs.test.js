// General Accounting — IRNs and e-way bills through the GST portal link, without a database (design
// docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 4): the document-number rules of the IRP and the e-way bill
// system, what is missing to make an IRN or an e-way bill and how a request's details fill it, the transport an e-way bill is asked for, the
// windows an IRN and an e-way bill keep (cancel, extend, the e-way bill's lapse) as a screen reads them, the portals' reason codes, and the
// module's shape — every provider call through gaReturnCall, the stand-in's recall facts handed to it alone, the keep steps on the
// transaction they are handed. What needs a database is ga-pg-gst-docs.test.js (GA_PG=1).
//   cd server && node --test src/ga-gst-docs.test.js
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaGstinCheckChar } from './ga-tax-in.js';
import { gaStandinReset, standin } from './ga-gsp/standin.js';
import * as D from './ga-gst-docs.js';
import { gaIrpJson } from '../../client/src/lib/general-accounting/compliance.js';
import { gaDetailsEffective } from '../../client/src/lib/general-accounting/trade.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const GSTIN = gstinOf('03', 'AAZPD0001Q');               // invented, as every identity here
const BUYER = gstinOf('03', 'AAACZ1234C');
const TRANSPORTER = gstinOf('03', 'AABFR2468M');
const H = 3600000;
const T0 = new Date('2027-01-15T06:30:00Z');             // noon at the plant (IST)
const later = ms => new Date(T0.getTime() + ms);
const bad = field => e => {
  assert.equal(e.status, 400, e.message);
  assert.equal(e.body?.code, 'GA_BAD_INPUT', e.message);
  assert.equal(e.body?.field, field, e.message);
  assert.match(e.message, /^[A-Z].*\.$/, `${field}: a plain sentence`);
  return true;
};

beforeEach(() => gaStandinReset());

// A document as ga-compliance-gst.js gaEinvoiceData / gaEwbData hand it over: one voucher with its tax lines.
const docOf = over => ({
  voucher_id: 7, voucher_type: 'sales', number: 'CI-SV-2627-0007', voucher_date: '2027-01-10', reference: null, source_type: null, total_paise: 10500000,
  party_name: 'Northwind Remedies Pvt Ltd (Demo)', party_gstin: BUYER, party_state: '03', place_of_supply: '03', supply_type: 'b2b', reverse_charge: false,
  doc_no: 'CI-SV-2627-0007', taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000, sgst_paise: 250000, cess_paise: 0,
  lines: [{ hsn_sac: '481910', description: 'Printed cartons (Demo)', rate: 5, uqc: 'NOS', taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000,
    sgst_paise: 250000, cess_paise: 0 }],
  ...over,
});
const SELLER = { gstin: GSTIN, legal_name: 'Demo Carton Works (Demo)', address: '12 Industrial Area, Demo Town 140401', city: 'Demo Town', pin: '140401', state_code: '03' };
const DETAILS = { buyer: { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017' }, items: [{ qty: 25000, unit: 'NOS' }] };

async function session(system, now = T0) {
  const s = await standin.authenticate({ mode: 'test', gstin: GSTIN, login: null, now }, { system, username: 'demo_api', password: 'Fictional#Pass1' });
  return { mode: 'test', gstin: GSTIN, now, login: { id: 1, username: 'demo_api', token: s.token, expires_at: s.expires_at, secret: () => null } };
}

// ── The document number ─────────────────────────────────────────────────────────────────────────────────────────────

test('the document number: the IRP takes 16 characters at most, from a letter or a digit 1 to 9; the e-way bill system 16 of letters, digits, / and -', async () => {
  for (const ok of ['CI-SV-2627-0001', 'CI/INV/0042', '118', 'A', '9/ABC-1', 'ci/inv/0042', 'ABCDEFGHIJKLMNOP', ' CI/7 ']) assert.equal(D.gaIrpDocNoProblem(ok), null, ok);
  for (const no of ['0042', '/42', '-42', 'PO 12', 'CI-SV-2627-00042-X', 'ABCDEFGHIJKLMNOPQ', 'INV#1', 'INV_1']) {
    const p = D.gaIrpDocNoProblem(no);
    assert.match(p ?? '', /^[A-Z].*\.$/, `${no}: a plain sentence`);
    assert.match(p, /16 characters/, `${no}: the rule is said`);
    assert.match(p, /a letter or a digit 1 to 9/, no);
    assert.ok(p.includes(no), `${no}: the number is said`);
  }
  assert.match(D.gaIrpDocNoProblem(''), /has no number/);
  assert.match(D.gaIrpDocNoProblem(null), /has no number/);
  for (const ok of ['CI-SV-2627-0001', '0042', '/42', '-42', 'ABCDEFGHIJKLMNOP']) assert.equal(D.gaEwbDocNoProblem(ok), null, ok);
  for (const no of ['PO 12', 'ABCDEFGHIJKLMNOPQ', 'INV#1']) {
    const p = D.gaEwbDocNoProblem(no);
    assert.match(p, /16 characters/);
    assert.match(p, /e-way bill system/);
    assert.ok(p.includes(no), no);
  }
  // the stand-in, which keeps the portals' rules, agrees with both
  const irp = await session('irp');
  const ewb = await session('ewb');
  const einvoice = no => gaIrpJson(docOf({ number: no, doc_no: no }), SELLER).json;
  for (const no of ['CI/2627/7', '0042', 'PO 12', '9-ABC']) {
    const said = await standin.irnGenerate(irp, { einvoice: einvoice(no) }).then(() => null, e => e.code);
    assert.equal(said === null, D.gaIrpDocNoProblem(no) === null, `${no}: the IRP ${said ?? 'took it'}`);
  }
  for (const no of ['CI/2627/8', '0043', 'PO 13']) {
    const bill = D.gaEwbBuild(docOf({ number: no, doc_no: no }), SELLER, { transport: D.gaTransportOf({ mode: 'road', distance_km: 50, vehicle_no: 'PB10AB1234' }), details: DETAILS }).json;
    const said = await standin.ewbGenerate(ewb, { ewb: bill }).then(() => null, e => e.code);
    assert.equal(said === null, D.gaEwbDocNoProblem(no) === null, `${no}: the e-way bill system ${said ?? 'took it'}`);
  }
});

// ── What is missing, and the details that fill it ───────────────────────────────────────────────────────────────────

test('an IRN: the books alone leave the buyer\'s address, place and PIN and the quantities to fill; the details fill them; the number rule comes first', () => {
  const bare = D.gaIrnBuild(docOf({}), SELLER, null);
  assert.equal(bare.number_problem, null);
  assert.deepEqual(bare.to_fill, ['Quantity and unit price of each item (the books hold the value only)', 'Buyer address', 'Buyer place', 'Buyer PIN code']);
  const full = D.gaIrnBuild(docOf({}), SELLER, D.gaDocDetailsOf(DETAILS, 1));
  assert.deepEqual(full.to_fill, [], 'nothing left to fill');
  assert.deepEqual([full.json.BuyerDtls.Addr1, full.json.BuyerDtls.Loc, full.json.BuyerDtls.Pin], ['4 Market Road (Demo)', 'Demo City', 160017]);
  assert.deepEqual([full.json.SellerDtls.Addr1, full.json.SellerDtls.Loc, full.json.SellerDtls.Pin], [SELLER.address, 'Demo Town', 140401]);
  const item = full.json.ItemList[0];
  assert.deepEqual([item.Qty, item.Unit, item.UnitPrice, item.TotAmt, item.AssAmt], [25000, 'NOS', 4, 100000, 100000], 'the unit price from the value and the quantity');
  assert.equal(full.json.DocDtls.No, 'CI-SV-2627-0007');
  // a unit price to three decimals: the quantity times it comes back to the books' value within the rounding
  const odd = D.gaIrnBuild(docOf({}), SELLER, D.gaDocDetailsOf({ ...DETAILS, items: [{ qty: 3 }] }, 1)).json.ItemList[0];
  assert.deepEqual([odd.Qty, odd.Unit, odd.UnitPrice], [3, 'NOS', 33333.333], 'the books\' unit when none is given');
  // what the details cannot fill stays: an item with no HSN, a seller the books know nothing of, a buyer with no GSTIN
  assert.deepEqual(D.gaIrnBuild(docOf({ lines: [{ ...docOf({}).lines[0], hsn_sac: null }] }), SELLER, D.gaDocDetailsOf(DETAILS, 1)).to_fill, ['Item 1: HSN/SAC']);
  assert.deepEqual(D.gaIrnBuild(docOf({}), { gstin: GSTIN, legal_name: 'Demo Carton Works (Demo)', state_code: '03' }, D.gaDocDetailsOf(DETAILS, 1)).to_fill,
    ['Seller address', 'Seller place', 'Seller PIN code']);
  const b2c = D.gaIrnBuild(docOf({ party_gstin: null, supply_type: 'b2c' }), SELLER, D.gaDocDetailsOf(DETAILS, 1));
  assert.equal(b2c.to_fill.length, 1);
  assert.match(b2c.to_fill[0], /^Buyer GSTIN/, 'an IRN is for a registered buyer, an export or a supply to an SEZ');
  assert.deepEqual(D.gaIrnBuild(docOf({ party_gstin: null, supply_type: 'export', place_of_supply: '96' }), SELLER, D.gaDocDetailsOf(DETAILS, 1)).to_fill, [],
    'an export goes to the IRP with URP for the buyer');
  // the number as issued, checked first: the ERP's reference here breaks the IRP's rule
  const erp = D.gaIrnBuild(docOf({ source_type: 'sales.invoice', reference: '0042/A', doc_no: '0042/A' }), SELLER, D.gaDocDetailsOf(DETAILS, 1));
  assert.match(erp.number_problem, /0042\/A/);
  assert.deepEqual(erp.to_fill, [erp.number_problem], 'listed among what is missing');
});

test('the details: the buyer\'s address, place and PIN; a quantity for each item in the order listed; each refused plainly by its field', () => {
  assert.equal(D.gaDocDetailsOf(null, 1), null);
  assert.equal(D.gaDocDetailsOf(undefined, 1), null);
  assert.deepEqual(D.gaDocDetailsOf(DETAILS, 1), { buyer: { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017' }, items: [{ qty: 25000, unit: 'NOS' }] });
  assert.deepEqual(D.gaDocDetailsOf({ items: [{ qty: '12.5', unit: 'kgs' }] }, 1), { buyer: null, items: [{ qty: 12.5, unit: 'KGS' }] });
  assert.deepEqual(D.gaDocDetailsOf({ buyer: { address: ' 4 Market Road ', place: ' Demo City ', pin: 160017 } }, 1).buyer, { address: '4 Market Road', place: 'Demo City', pin: '160017' });
  const buyer = over => ({ buyer: { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017', ...over } });
  for (const [value, field] of [
    [[], 'details'], ['x', 'details'], [{ buyer: 'x' }, 'details.buyer'], [buyer({ address: 'ab' }), 'details.buyer.address'], [buyer({ address: 'x'.repeat(101) }), 'details.buyer.address'],
    [buyer({ place: '' }), 'details.buyer.place'], [buyer({ pin: '060017' }), 'details.buyer.pin'], [buyer({ pin: '16001' }), 'details.buyer.pin'],
    [{ items: [] }, 'details.items'], [{ items: [{ qty: 1 }, { qty: 2 }] }, 'details.items'], [{ items: 'x' }, 'details.items'], [{ items: [{ qty: 0 }] }, 'details.items[0].qty'],
    [{ items: [{ qty: -2 }] }, 'details.items[0].qty'], [{ items: [{ qty: 1.2345 }] }, 'details.items[0].qty'], [{ items: [{ qty: 'many' }] }, 'details.items[0].qty'],
    [{ items: [{ qty: 2, unit: 'BOXES' }] }, 'details.items[0].unit'],
  ]) assert.throws(() => D.gaDocDetailsOf(value, 1), bad(field), JSON.stringify(value));
});

// ── The e-way bill ──────────────────────────────────────────────────────────────────────────────────────────────────

// ── Fed from the document (plan 2026-11-23-ga-own-invoicing Task 14; design §8.13) ────────────────────────────────────────

test('details from rows: the bill-to\'s address with its latest update, each item\'s qty, UQC and rate by line number, no ship-to when it is the bill-to', () => {
  const billTo = { name: 'Northwind Remedies Pvt Ltd (Demo)', line1: 'Plot 4, Demo Estate', line2: 'Phase 1', place: 'Mohali', pin: '160055', state_code: '03', gstin: BUYER };
  const details = { bill_to: billTo, ship_to: { ...billTo }, dispatch_from: null };
  const updates = [{ id: 1, changes: { bill_to: { line2: 'Phase 2' }, ship_to: { line2: 'Phase 2' } } }];
  // the line rows by their own order; the document's lines by the voucher line each tax row names
  const rows = {
    lines: [{ line_no: 1, voucher_line_no: 3, qty: 1000, uqc: 'NOS', unit: 'NOS', rate: 2.45 }, { line_no: 2, voucher_line_no: 2, qty: 40, uqc: 'KGS', unit: 'KG', rate: 300 }],
    details, updates, effective: gaDetailsEffective(details, updates),
  };
  const line = docOf().lines[0];
  const doc = docOf({ taxable_value_paise: 1445000, cgst_paise: 36125, sgst_paise: 36125, total_paise: 1517250,
    lines: [{ ...line, line_no: 2, taxable_value_paise: 1200000, cgst_paise: 30000, sgst_paise: 30000 }, { ...line, line_no: 3, taxable_value_paise: 245000, cgst_paise: 6125, sgst_paise: 6125 }] });
  const d = D.gaDocDetailsFromRows(rows, doc, SELLER);
  assert.deepEqual(d.buyer, { address: 'Plot 4, Demo Estate, Phase 2', place: 'Mohali', pin: '160055', state: '03' });
  assert.deepEqual(d.items, [{ qty: 40, unit: 'KGS', price: 300 }, { qty: 1000, unit: 'NOS', price: 2.45 }]);
  assert.deepEqual([d.ship_to, d.dispatch_from], [null, null], 'the same as the bill-to, and no dispatch-from: left out');
  const { json, to_fill } = gaIrpJson(D.gaWithDetails(doc, d), SELLER);
  assert.deepEqual(to_fill, [], 'nothing to fill: the document holds it all');
  assert.deepEqual([json.BuyerDtls.Addr1, json.BuyerDtls.Loc, json.BuyerDtls.Pin], ['Plot 4, Demo Estate, Phase 2', 'Mohali', 160055]);
  assert.deepEqual(json.ItemList.map(i => [i.Qty, i.Unit, i.UnitPrice, i.TotAmt]), [[40, 'KGS', 300, 12000], [1000, 'NOS', 2.45, 2450]]);
  assert.deepEqual([json.ShipDtls, json.DispDtls], [undefined, undefined]);
  // a ship-to and a dispatch-from of their own go in; a dispatch-from that is the seller's own address does not
  const away = { ...details, ship_to: { name: 'Northwind Depot (Demo)', line1: 'Shed 9, Demo Logistics Park', line2: null, place: 'Rajpura', pin: '140401', state_code: '03', gstin: BUYER },
    dispatch_from: { name: 'Demo Carton Works (Demo)', line1: 'Godown 2, Demo Road', line2: 'Gate 3', place: 'Demo Town', pin: '140401', state_code: '03', gstin: null } };
  const d2 = D.gaDocDetailsFromRows({ ...rows, details: away, updates: [], effective: gaDetailsEffective(away, []) }, doc, SELLER);
  const j2 = gaIrpJson(D.gaWithDetails(doc, d2), SELLER).json;
  assert.deepEqual(j2.ShipDtls, { Gstin: BUYER, LglNm: 'Northwind Depot (Demo)', Addr1: 'Shed 9, Demo Logistics Park', Loc: 'Rajpura', Pin: 140401, Stcd: '03' });
  assert.deepEqual(j2.DispDtls, { Nm: 'Demo Carton Works (Demo)', Addr1: 'Godown 2, Demo Road', Addr2: 'Gate 3', Loc: 'Demo Town', Pin: 140401, Stcd: '03' });
  const home = { ...away, dispatch_from: { name: null, line1: SELLER.address, line2: null, place: SELLER.city, pin: SELLER.pin, state_code: '03', gstin: null } };
  assert.equal(D.gaDocDetailsFromRows({ ...rows, details: home, updates: [], effective: gaDetailsEffective(home, []) }, doc, SELLER).dispatch_from, null);
  // a bill-to without its PIN fills what it holds, and the PIN is still asked
  const noPin = { ...details, bill_to: { ...billTo, pin: null }, ship_to: null };
  const d3 = D.gaDocDetailsFromRows({ ...rows, details: noPin, updates: [], effective: gaDetailsEffective(noPin, []) }, doc, SELLER);
  assert.deepEqual(gaIrpJson(D.gaWithDetails(doc, d3), SELLER).to_fill, ['Buyer PIN code']);
  // no details row (an entry without items, or one made before): nothing from the rows
  assert.equal(D.gaDocDetailsFromRows({ lines: [], details: null, updates: [], effective: null }, doc, SELLER), null);
});

test("final review I2: the IRN names the bill-to's state, not the ledger's, and an asked buyer keeps it", () => {
  const G06 = gstinOf('06', 'AAACZ1234C');
  const bill06 = { name: 'Northwind Remedies Pvt Ltd (Demo)', line1: 'Plot 7, Demo Hub', line2: null, place: 'Sonipat', pin: '131001', state_code: '06', gstin: G06 };
  const details = { bill_to: bill06, ship_to: null, dispatch_from: null };
  const rows = { lines: [], details, updates: [], effective: gaDetailsEffective(details, []) };
  const doc = docOf({ party_gstin: G06, party_state: '03', place_of_supply: '06' });   // the ledger is in 03; the bill-to's registration is 06
  const d = D.gaDocDetailsFromRows(rows, doc, SELLER);
  assert.equal(d.buyer.state, '06');
  assert.equal(gaIrpJson(D.gaWithDetails(doc, d), SELLER).json.BuyerDtls.Stcd, '06');
  const merged = D.gaMergeDetails(d, { buyer: { address: '4 Market Road (Demo)', place: 'Sonipat', pin: '131002' }, items: null });
  assert.deepEqual(merged.buyer, { state: '06', address: '4 Market Road (Demo)', place: 'Sonipat', pin: '131002' }, 'the address asked, the state the rows hold');
});

test('asked details win over the rows\'', () => {
  const fromRows = { buyer: { address: 'Plot 4, Demo Estate', place: 'Mohali', pin: '160055' }, items: [{ qty: 1000, unit: 'NOS', price: 2.45 }], ship_to: null, dispatch_from: null };
  assert.deepEqual(D.gaMergeDetails(fromRows, null), fromRows, 'nothing asked: the rows\'');
  assert.deepEqual(D.gaMergeDetails(null, DETAILS), DETAILS, 'no rows: what is asked');
  const merged = D.gaMergeDetails(fromRows, { buyer: { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017' }, items: [{ qty: 990, unit: null }] });
  assert.deepEqual(merged.buyer, { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017' });
  assert.deepEqual(merged.items, [{ qty: 990, unit: 'NOS', price: 2.45 }], 'field by field: the quantity asked; the unit and price the rows\'');
  assert.deepEqual(D.gaMergeDetails(fromRows, { buyer: null, items: [{ qty: 5, unit: 'BOX' }] }).buyer, fromRows.buyer);
});

test('a value-only credit note line sends Qty 0 and asks nothing', () => {
  const note = docOf({ voucher_type: 'credit_note' });
  const { json, to_fill } = gaIrpJson(D.gaWithDetails(note, { buyer: DETAILS.buyer, items: null }), SELLER);
  assert.deepEqual(to_fill, []);
  assert.deepEqual([json.DocDtls.Typ, json.ItemList[0].Qty, json.ItemList[0].UnitPrice, json.ItemList[0].TotAmt], ['CRN', 0, 100000, 100000],
    'the value as one unit\'s price, as Tally e-invoices a value-only credit note (R11)');
  // a service line of an invoice the same; a goods line of an invoice still asks its quantity
  const service = docOf({ lines: [{ ...docOf().lines[0], hsn_sac: '998912' }] });
  assert.deepEqual(gaIrpJson(D.gaWithDetails(service, { buyer: DETAILS.buyer, items: null }), SELLER).to_fill, []);
  assert.deepEqual(gaIrpJson(D.gaWithDetails(docOf(), { buyer: DETAILS.buyer, items: null }), SELLER).to_fill,
    ['Quantity and unit price of each item (the books hold the value only)']);
});

test('the stand-in\'s and NIC\'s QR shapes both match on date, GSTIN and total; another total does not', async () => {
  const made = await standin.irnGenerate(await session('irp'), { einvoice: gaIrpJson(D.gaWithDetails(docOf(), DETAILS), SELLER).json });
  const facts = { date: '2027-01-10', buyer_gstin: BUYER.toLowerCase(), total_paise: 10500000 };
  assert.equal(D.gaIrpRecordMatches(made, facts), true, 'the stand-in\'s signed QR, the buyer\'s GSTIN in any case');
  assert.equal(D.gaIrpRecordMatches(made, { ...facts, total_paise: 10500001 }), false);
  assert.equal(D.gaIrpRecordMatches(made, { ...facts, date: '2027-01-11' }), false);
  assert.equal(D.gaIrpRecordMatches(made, { ...facts, buyer_gstin: gstinOf('03', 'AAACZ9999C') }), false);
  // NIC signs a JWT whose payload carries the invoice as a JSON string, `data`
  const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const nic = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ data: JSON.stringify({ SellerGstin: GSTIN, BuyerGstin: BUYER, DocNo: 'CI-SV-2627-0007', DocTyp: 'INV',
    DocDt: '10/01/2027', TotInvVal: 105000, ItemCnt: 1 }), iss: 'NIC' })}.c2lnbmF0dXJl`;
  assert.equal(D.gaIrpRecordMatches({ irn: 'a'.repeat(64), signed_qr: nic }, facts), true);
  for (const broken of [null, {}, { signed_qr: 'not-a-jwt' }, { signed_qr: 'a.%%%.b' }, { signed_qr: `x.${b64({ data: '{oops' })}.y` }]) {
    assert.equal(D.gaIrpRecordMatches(broken, facts), false, JSON.stringify(broken));
  }
});

test('the transport an e-way bill is asked for: the mode, the distance, the vehicle or the transporter; each refused plainly by its field', () => {
  assert.deepEqual(D.gaTransportOf({ mode: 'road', distance_km: 450, vehicle_no: 'pb 10 ab-1234' }), {
    mode: '1', mode_label: 'Road', distance_km: 450, vehicle_no: 'PB10AB1234', transporter_id: null, transporter_name: null, doc_no: null, doc_date: null,
  });
  assert.deepEqual(D.gaTransportOf({ mode: '1', distance_km: '120', transporter_id: TRANSPORTER.toLowerCase(), transporter_name: ' Rapid Roadways (Demo) ' }), {
    mode: '1', mode_label: 'Road', distance_km: 120, vehicle_no: null, transporter_id: TRANSPORTER, transporter_name: 'Rapid Roadways (Demo)', doc_no: null, doc_date: null,
  }, 'by road with the transporter, who enters the vehicle later');
  assert.deepEqual(D.gaTransportOf({ mode: 'rail', distance_km: 900, doc_no: 'RR-7741', doc_date: '2027-01-14' }), {
    mode: '2', mode_label: 'Rail', distance_km: 900, vehicle_no: null, transporter_id: null, transporter_name: null, doc_no: 'RR-7741', doc_date: '2027-01-14',
  });
  for (const [value, field] of [
    [null, 'transport'], ['road', 'transport'], [[], 'transport'], [{ distance_km: 10, vehicle_no: 'PB10AB1234' }, 'transport.mode'], [{ mode: 'bus', distance_km: 10 }, 'transport.mode'],
    [{ mode: 'road', vehicle_no: 'PB10AB1234' }, 'transport.distance_km'], [{ mode: 'road', distance_km: 0, vehicle_no: 'PB10AB1234' }, 'transport.distance_km'],
    [{ mode: 'road', distance_km: 4001, vehicle_no: 'PB10AB1234' }, 'transport.distance_km'], [{ mode: 'road', distance_km: 12.5, vehicle_no: 'PB10AB1234' }, 'transport.distance_km'],
    [{ mode: 'road', distance_km: 'far', vehicle_no: 'PB10AB1234' }, 'transport.distance_km'], [{ mode: 'road', distance_km: 10, vehicle_no: 'PB1' }, 'transport.vehicle_no'],
    [{ mode: 'road', distance_km: 10 }, 'transport.vehicle_no'], [{ mode: 'road', distance_km: 10, transporter_id: 'X1' }, 'transport.transporter_id'],
    [{ mode: 'rail', distance_km: 10, doc_date: '2027-13-01' }, 'transport.doc_date'], [{ mode: 'rail', distance_km: 10, doc_no: 'x'.repeat(16) }, 'transport.doc_no'],
  ]) assert.throws(() => D.gaTransportOf(value), bad(field), JSON.stringify(value));
});

test('an e-way bill: the number as issued, the transport and the buyer\'s place and PIN in the JSON; what is missing without them; the stand-in takes it', async () => {
  const transport = D.gaTransportOf({ mode: 'road', distance_km: 450, vehicle_no: 'PB10AB1234' });
  const bare = D.gaEwbBuild(docOf({}), SELLER, { transport: null, details: null });
  assert.equal(bare.number_problem, null);
  assert.deepEqual(bare.to_fill, ['Buyer place', 'Buyer PIN code'], 'the books hold no delivery address');
  assert.deepEqual(D.gaEwbBuild(docOf({}), { gstin: GSTIN, legal_name: 'Demo Carton Works (Demo)', state_code: '03' }, { transport, details: DETAILS }).to_fill,
    ['Seller place', 'Seller PIN code']);
  const built = D.gaEwbBuild(docOf({ source_type: 'tally', reference: '0118', doc_no: '0118' }), SELLER, { transport, details: DETAILS });
  assert.deepEqual(built.to_fill, [], 'an e-way bill takes a number starting with 0, which the IRP would not');
  const j = built.json;
  assert.deepEqual([j.docType, j.docNo, j.docDate, j.fromGstin, j.toGstin], ['INV', '0118', '10/01/2027', GSTIN, BUYER]);
  assert.deepEqual([j.transMode, j.transDistance, j.vehicleNo, j.vehicleType, j.transporterId], ['1', '450', 'PB10AB1234', 'R', '']);
  assert.deepEqual([j.toAddr1, j.toPlace, j.toPincode, j.fromPlace, j.fromPincode], ['4 Market Road (Demo)', 'Demo City', 160017, 'Demo Town', 140401]);
  assert.deepEqual([j.itemList[0].quantity, j.itemList[0].qtyUnit], [25000, 'NOS'], 'the quantity the details gave');
  assert.match(D.gaEwbBuild(docOf({ source_type: 'tally', reference: 'PO 12', doc_no: 'PO 12' }), SELLER, { transport, details: DETAILS }).number_problem, /PO 12/);
  const made = await standin.ewbGenerate(await session('ewb'), { ewb: j });
  assert.deepEqual([made.valid_upto, made.distance_km, made.vehicle_no], ['2027-01-18', 450, 'PB10AB1234'], 'three days for 450 km, from the day it is made');
});

// ── The windows, as a screen reads them ─────────────────────────────────────────────────────────────────────────────

test('an IRN as a screen sees it: TEST unless live; cancelled only within 24 hours of its acknowledgement', () => {
  const row = { id: 1, voucher_id: 7, mode: 'test', irn: 'a'.repeat(64), ack_no: '112345678901234', ack_date: '2027-01-15', ack_at: T0, signed_qr: 'q', signed_invoice: 'i',
    status: 'active', cancel_reason: null, cancelled_at: null, cancelled_by: null, request_id: 3, created_by: 'Test Accountant', created_at: T0 };
  const at23 = D.gaEinvoiceOut(row, later(23 * H));
  assert.deepEqual([at23.test, at23.mode_label, at23.cancel_until, at23.can_cancel], [true, 'Test — local stand-in', later(24 * H).toISOString(), true]);
  assert.deepEqual([at23.irn, at23.ack_no, at23.signed_qr, at23.status], [row.irn, row.ack_no, 'q', 'active']);
  assert.equal(D.gaEinvoiceOut(row, later(24 * H + 1)).can_cancel, false, 'past its 24 hours');
  assert.equal(D.gaEinvoiceOut({ ...row, status: 'cancelled', cancelled_at: later(H) }, later(2 * H)).can_cancel, false, 'once cancelled');
  assert.equal(D.gaEinvoiceOut({ ...row, mode: 'live' }, later(H)).test, false);
  assert.equal(D.gaEinvoiceOut({ ...row, ack_at: null }, later(H)).can_cancel, false, 'no acknowledgement known: no window to count');
  assert.equal(D.gaEinvoiceOut(null, T0), null);
});

test('an e-way bill as a screen sees it: valid to the end of its last day (IST), expired after with nothing written, cancelled within 24 hours, extended near its lapse', () => {
  const row = { id: 1, voucher_id: 7, mode: 'test', ewb_no: '990000000001', ewb_date: '2027-01-15', ewb_at: T0, valid_upto: '2027-01-17', status: 'active',
    transport: { mode: '1', distance_km: 300, vehicle_no: 'PB10AB1234' }, cancel_reason: null, cancelled_at: null, request_id: 4, created_at: T0 };
  const lapse = new Date('2027-01-17T23:59:59+05:30');
  assert.equal(D.gaEwbLapsesAt('2027-01-17').toISOString(), lapse.toISOString());
  const soon = D.gaEwaybillOut(row, later(H));
  assert.deepEqual([soon.state, soon.status, soon.lapses_at, soon.can_cancel, soon.can_extend, soon.can_change_vehicle, soon.test],
    ['active', 'active', lapse.toISOString(), true, false, true, true]);
  assert.deepEqual([soon.cancel_until, soon.extend_from, soon.extend_until],
    [later(24 * H).toISOString(), new Date(lapse.getTime() - 8 * H).toISOString(), new Date(lapse.getTime() + 8 * H).toISOString()]);
  assert.deepEqual(soon.transport, row.transport);
  const near = D.gaEwaybillOut(row, new Date(lapse.getTime() - 2 * H));
  assert.deepEqual([near.state, near.can_extend, near.can_cancel], ['active', true, false]);
  const lapsed = D.gaEwaybillOut(row, new Date(lapse.getTime() + 1000));
  assert.deepEqual([lapsed.state, lapsed.status, lapsed.can_extend, lapsed.can_change_vehicle], ['expired', 'active', true, false],
    'expired as read; the row still says active: a read writes nothing');
  assert.deepEqual([D.gaEwaybillOut(row, new Date(lapse.getTime() + 9 * H)).can_extend], [false]);
  const gone = D.gaEwaybillOut({ ...row, status: 'cancelled', cancelled_at: later(H) }, later(2 * H));
  assert.deepEqual([gone.state, gone.can_cancel, gone.can_extend, gone.can_change_vehicle], ['cancelled', false, false, false]);
  assert.equal(D.gaEwbLapsesAt('nope'), null);
});

// ── The portals' codes ──────────────────────────────────────────────────────────────────────────────────────────────

test('the reasons a portal takes are the stand-in\'s, word for word, and so are the modes of transport', () => {
  const standinSrc = read('./ga-gsp/standin.js');
  const codesOf = name => {
    const body = new RegExp(`const ${name} = Object\\.freeze\\(\\{([^}]*)\\}\\)`).exec(standinSrc)?.[1] ?? '';
    return Object.fromEntries([...body.matchAll(/([0-9]+): '([^']+)'/g)].map(m => [m[1], m[2]]));
  };
  assert.deepEqual({ ...D.GA_IRN_CANCEL_REASONS }, codesOf('IRN_CANCEL'));
  assert.deepEqual({ ...D.GA_EWB_CANCEL_REASONS }, codesOf('EWB_CANCEL'));
  assert.deepEqual({ ...D.GA_EWB_EXTEND_REASONS }, codesOf('EWB_EXTEND'));
  assert.deepEqual({ ...D.GA_EWB_VEHICLE_REASONS }, codesOf('EWB_VEHICLE'));
  for (const m of [D.GA_IRN_CANCEL_REASONS, D.GA_EWB_CANCEL_REASONS, D.GA_EWB_EXTEND_REASONS, D.GA_EWB_VEHICLE_REASONS]) assert.ok(Object.keys(m).length >= 4 && Object.isFrozen(m));
  assert.deepEqual({ ...D.GA_TRANSPORT_MODES }, { 1: 'Road', 2: 'Rail', 3: 'Air', 4: 'Ship' });
  assert.match(standinSrc, /\['1', '2', '3', '4'\]\.includes\(mode\)/, 'the stand-in takes the same four modes');
});

// ── The module's shape ──────────────────────────────────────────────────────────────────────────────────────────────

const SRC = read('./ga-gst-docs.js');
const CODE = noComments(SRC);
const bodyOf = name => {
  const start = CODE.search(new RegExp(`\\n(?:export )?(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} is where this pin looks for it`);
  return CODE.slice(start, CODE.indexOf('\n}\n', start));
};

test('the module: its header, static imports, the pool and no transaction of its own, every provider call through gaReturnCall in a run of its own', () => {
  assert.match(SRC, /^\/\/ General Accounting — /);
  assert.doesNotMatch(CODE, /\bimport\(/, 'static imports only');
  assert.match(CODE, /^import \{ q \} from '\.\/db\.js';$/m, 'it reads through the pool and opens no transaction of its own');
  assert.doesNotMatch(CODE, /\btx\(/);
  assert.doesNotMatch(CODE, /from '\.\/ga-gsp\/|\bgaGspProvider\(|\bstandin\.|\bquicko\./, 'it never picks or calls a provider itself');
  assert.doesNotMatch(CODE, /\bgaLinkCall\(/, 'the one way to the link is ga-gst-returns.js gaReturnCall');
  assert.match(CODE, /^import \{[^}]*\bgaReturnCall\b[^}]*\} from '\.\/ga-gst-returns\.js';$/m, 'gaReturnCall is the returns\' own, imported, not copied');
  const calls = [...CODE.matchAll(/\bp\.([a-z][A-Za-z0-9]+)\(ctx\b/g)].map(m => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['ewbCancel', 'ewbExtend', 'ewbGenerate', 'ewbUpdateVehicle', 'irnCancel', 'irnGenerate', 'irnGet']);
  assert.equal(calls.length, 7, 'each call once');
  assert.equal([...CODE.matchAll(/\(p, ctx, input\) =>/g)].length, calls.length, 'each call in a run of its own');
  // every call goes out for the mode it was prepared in (refused GA_LINK_MODE_CHANGED if the book moved meanwhile): each passes `how`, made
  // from the mode read before it
  const sent = [...CODE.matchAll(/\bgaReturnCall\(/g)].length;
  assert.ok(sent >= 7, `non-vacuous: ${sent} calls`);
  assert.equal([...CODE.matchAll(/\bgaReturnCall\(bookId, [^;]*?, how\)/g)].length, sent, 'each call passes how');
  const hows = [...CODE.matchAll(/\bconst how = ([^;]*);/g)].map(m => m[1]);
  assert.equal(hows.length, 7, 'one for each call');
  for (const h of hows) assert.match(h, /^\{\s*\.\.\.opts, mode\b/, h);
  assert.doesNotMatch(CODE, /console\.(log|error|warn|info)\(/, 'nothing is logged');
  // the refusals a screen says itself are the link's: none of them is thrown here by name (ga-gst-link-ui.test.js holds api.js to that)
  for (const code of ['GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_NOT_KEPT', 'GA_LINK_BUSY', 'GA_GSP_REFUSED']) assert.ok(!CODE.includes(`'${code}'`), code);
});

test('what the stand-in has forgotten since a restart is handed to it alone, decided inside the run; what a call keeps is asked of the request', () => {
  // the recall facts (an IRN's acknowledgement, an e-way bill's moment and validity, the last number the book holds) go to the stand-in only
  const recalls = [...CODE.matchAll(/\.\.\.\(ctx\.mode === 'test' \? \{ (ack_at|ewb_at|valid_upto|last_no): input\.\1 \} : \{\}\)/g)].map(m => m[1]).sort();
  assert.deepEqual(recalls, ['ack_at', 'ewb_at', 'last_no', 'valid_upto', 'valid_upto']);
  for (const fact of ['ack_at', 'ewb_at', 'valid_upto', 'last_no']) {
    for (const m of CODE.matchAll(new RegExp(`\\b${fact}: input\\.${fact}\\b`, 'g'))) {
      const before = CODE.slice(Math.max(0, m.index - 40), m.index);
      assert.match(before, /ctx\.mode === 'test' \? \{ $/, `${fact} is handed over in test mode alone`);
    }
  }
});

test('the keep steps write on the transaction they are handed, and nothing else; each does nothing a second time', () => {
  const keeps = [...CODE.matchAll(/\nasync function (gaKeep[A-Za-z]+)\(/g)].map(m => m[1]).sort();
  assert.deepEqual(keeps, ['gaKeepDuplicateIrn', 'gaKeepEwb', 'gaKeepEwbCancel', 'gaKeepEwbChange', 'gaKeepIrn', 'gaKeepIrnCancel', 'gaKeepIrnFetch']);
  for (const name of keeps) {
    const body = bodyOf(name);
    assert.match(body, new RegExp(`function ${name}\\(qc, oc, `), `${name} takes the transaction's qc and oc`);
    assert.doesNotMatch(body, /[^a-zA-Z_.]q\(|\btx\(|gaLinkModeOf\(q|\(q, |gaTaxProfileView\(|gaEinvoiceData\(|gaEwbData\(/, `${name} reaches past its transaction`);
  }
  // done once: by the request that made the row, by the IRN or the number it holds, by its status, or by the audit row of this request
  assert.match(bodyOf('gaKeepIrn'), /request_id = \$2/);
  assert.match(bodyOf('gaKeepIrn'), /irn = \$3/);
  assert.match(bodyOf('gaKeepEwb'), /request_id = \$2/);
  assert.match(bodyOf('gaKeepEwb'), /ewb_no = \$3/);
  assert.match(bodyOf('gaKeepIrnCancel'), /status === 'cancelled'/);
  assert.match(bodyOf('gaKeepEwbCancel'), /status === 'cancelled'/);
  assert.match(bodyOf('gaKeepEwbChange'), /gaKeptBy\(oc, /);
});

// Plan 2026-11-27-ga-tally-items-orders Task 14: an imported voucher's IRN and e-way bill are the system's it came from; nothing of General
// Accounting's reaches the portal for one.
test('cancel, fetch, extend, vehicle and both generates refuse an imported voucher before any provider call', () => {
  const ops = [['gaIrnGenerate', 'irn'], ['gaIrnCancel', 'irn'], ['gaIrnGet', 'irn'], ['gaEwbGenerate', 'ewb'], ['gaEwbExtend', 'ewb'], ['gaEwbCancel', 'ewb'],
    ['gaEwbUpdateVehicle', 'ewb']];
  for (const [name, kind] of ops) {
    const body = bodyOf(name);
    const guard = body.indexOf(`gaRefuse(gaImported(v, '${kind}'))`);
    assert.ok(guard > 0, `${name} refuses an imported voucher`);
    for (const call of ['gaKeyUsed(', 'gaReturnCall(']) {
      const at = body.indexOf(call);
      assert.ok(at < 0 || guard < at, `${name}: the refusal comes before ${call}`);
    }
  }
  assert.match(bodyOf('gaWhyNot'), /gaImported\(v, kind\)/, "the generates' own check keeps it, as today");
  assert.match(bodyOf('gaImported'), /'GA_GST_DOC_IMPORTED'/);
});

test("final review I6: an e-way bill to a ship-to asks for the ship-to's place and PIN, not the buyer's", () => {
  const doc = docOf({ party_place: 'Mohali', party_pin: '160055' });
  const ship = { name: 'Northwind Depot (Demo)', line1: 'Shed 9, Demo Logistics Park', line2: null, place: 'Rajpura', pin: null, state_code: '03', gstin: null };
  const built = D.gaEwbBuild(doc, SELLER, { details: { buyer: null, items: null, ship_to: ship, dispatch_from: null } });
  assert.ok(built.to_fill.includes('Ship-to PIN code') && !built.to_fill.includes('Buyer PIN code'), JSON.stringify(built.to_fill));
  assert.deepEqual([built.json.transactionType, built.json.toPlace], [2, 'Rajpura']);
});
