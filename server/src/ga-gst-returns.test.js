// General Accounting — the GST returns through the GST portal link, without a database (design
// docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 2): what a GSTR-1 re-send carries (gaGstr1Delta) and that the
// stand-in, merging it as the portal does, ends up holding exactly the books; what makes a GSTR-3B differ from the one sent; what GA's own
// GSTR-3B JSON leaves to set off on the stand-in; and the module's shape — every provider call made through gaLinkCall, the books'
// purchases handed to the stand-in alone, the keep steps on the transaction they are handed. What needs a database is
// ga-pg-gst-returns.test.js (GA_PG=1).
//   cd server && node --test src/ga-gst-returns.test.js
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaGstinCheckChar } from './ga-tax-in.js';
import { GA_STANDIN_OTP, gaStandinReset, gaStandinSetOff, standin } from './ga-gsp/standin.js';
import { GA_RETURN_FORMS, gaGstr1Delta, gaGstr3bChanges } from './ga-gst-returns.js';
import * as L from '../../client/src/lib/general-accounting/compliance.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const GSTIN = gstinOf('03', 'AAZPD0001Q');              // invented, as every identity here
const BUYER = gstinOf('03', 'AAACZ1234C');
const BUYER2 = gstinOf('07', 'AADFV2222L');
const T0 = new Date('2027-02-05T06:30:00Z');

beforeEach(() => gaStandinReset());

async function loggedIn(now = T0) {
  await standin.requestOtp({ mode: 'test', gstin: GSTIN, login: null, now }, { username: 'demo_user' });
  const s = await standin.verifyOtp({ mode: 'test', gstin: GSTIN, login: null, now }, { username: 'demo_user', otp: GA_STANDIN_OTP });
  return { mode: 'test', gstin: GSTIN, now, login: { id: 1, username: 'demo_user', token: s.token, expires_at: s.expires_at, secret: () => null } };
}

// Outward rows as ga-compliance-gst.js gaGstRows hands them to the lib, and the GSTR-1 JSON GA would send for them.
const row = over => ({
  voucher_id: 1, voucher_type: 'sales', number: 'CI-SV-2627-0001', voucher_date: '2027-01-10', total_paise: 10500000, party_name: 'Northwind Remedies Pvt Ltd (Demo)',
  party_gstin: BUYER, place_of_supply: '03', supply_type: 'b2b', hsn_sac: '481910', description: 'Cartons (Demo)', rate: 5, reverse_charge: false, uqc: 'NOS',
  taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 250000, sgst_paise: 250000, cess_paise: 0, ...over,
});
const inter = over => row({ party_gstin: BUYER2, place_of_supply: '07', igst_paise: 500000, cgst_paise: 0, sgst_paise: 0, party_name: 'Eastern Pharma Pvt Ltd (Demo)', ...over });
function booksJson(rows, reversed = []) {
  const vouchers = [...new Map([...rows, ...reversed].map(r => [r.voucher_id, r])).values()]
    .map(r => ({ voucher_type: r.voucher_type, number: r.number, source_type: r.source_type ?? null, reference: r.reference ?? null, reversed: reversed.includes(r) }));
  const sections = L.gaGstr1({ rows, docs: L.gaDocSeries(vouchers), bookState: '03', b2clOver: 100000 });
  const { format_note, ...json } = L.gaGstr1Json({ gstin: GSTIN, periodKey: '2027-01', sections });
  return json;
}
const R1 = row({});
const R2 = row({ voucher_id: 2, number: 'CI-SV-2627-0002', total_paise: 2100000, taxable_value_paise: 2000000, cgst_paise: 50000, sgst_paise: 50000 });
const R3 = inter({ voucher_id: 3, number: 'CI-SV-2627-0003' });
const R4 = row({ voucher_id: 4, number: 'CI-SV-2627-0004', party_gstin: null, supply_type: 'b2c', total_paise: 1180000, taxable_value_paise: 1000000, rate: 18, cgst_paise: 90000, sgst_paise: 90000 });
const R5 = row({ voucher_id: 5, voucher_type: 'credit_note', number: 'CI-CN-2627-0001', total_paise: 1050000, taxable_value_paise: 1000000, cgst_paise: 25000, sgst_paise: 25000 });
const A = booksJson([R1, R2, R3, R4, R5]);
// Since A was sent: R1's amount corrected, R2 reversed, R6 added; R3, R4 and R5 as they were.
const R1b = row({ total_paise: 12600000, taxable_value_paise: 12000000, cgst_paise: 300000, sgst_paise: 300000 });
const R6 = inter({ voucher_id: 6, number: 'CI-SV-2627-0006', total_paise: 3150000, taxable_value_paise: 3000000, igst_paise: 150000 });
const B = booksJson([R1b, R3, R4, R5, R6], [R2]);

test('the first send of a period carries the whole of it: every document and every table', () => {
  const first = gaGstr1Delta(null, A);
  assert.deepEqual(first.payload, A);
  assert.deepEqual(first.counts, { first: true, unchanged: false, documents: 4, added: 4, changed: 0, deleted: 0, tables: ['b2cs', 'at', 'txpd', 'hsn', 'doc_issue', 'nil'] });
  assert.doesNotMatch(JSON.stringify(first.payload), /"flag"/, 'nothing to delete in a first send');
});

// Final review I2: Table 8 (nil-rated, exempt and non-GST supplies) travels as a whole table — in a first send, and again whenever it moved.
test('Table 8 is sent whole: in a first send, and in a re-send once it moved', () => {
  const R7 = row({ voucher_id: 7, number: 'CI-SV-2627-0007', supply_type: 'nil', rate: 0, total_paise: 500000, taxable_value_paise: 500000, cgst_paise: 0, sgst_paise: 0 });
  const C = booksJson([R1b, R3, R4, R5, R6, R7], [R2]);
  assert.deepEqual(C.nil, { inv: [{ sply_ty: 'INTRAB2B', nil_amt: 5000, expt_amt: 0, ngsup_amt: 0 }] });
  assert.ok(gaGstr1Delta(null, C).counts.tables.includes('nil'), 'a first send carries it');
  const d = gaGstr1Delta(B, C);
  assert.ok(d.counts.tables.includes('nil'), 'Table 8 moved');
  assert.deepEqual(d.payload.nil, C.nil);
  assert.equal(gaGstr1Delta(C, C).counts.unchanged, true, 'nothing moved: nothing sent');
});

test('a re-send carries what changed: the documents added or changed, a D for each one sent before and no longer in the books, the tables that moved', () => {
  const d = gaGstr1Delta(A, B);
  assert.deepEqual(d.counts, { first: false, unchanged: false, documents: 4, added: 1, changed: 1, deleted: 1, tables: ['hsn', 'doc_issue'] });
  assert.deepEqual(Object.keys(d.payload).sort(), ['b2b', 'doc_issue', 'fp', 'gstin', 'hsn'], 'the credit note and B2CS did not move: they are not sent again');
  assert.deepEqual([d.payload.gstin, d.payload.fp], [GSTIN, '012027']);
  assert.deepEqual(d.payload.b2b.map(g => [g.ctin, g.inv.map(i => [i.inum, i.flag ?? null, i.val])]), [
    [BUYER, [['CI-SV-2627-0001', null, 126000], ['CI-SV-2627-0002', 'D', 21000]]],
    [BUYER2, [['CI-SV-2627-0006', null, 31500]]],
  ]);
  const gone = d.payload.b2b[0].inv[1];
  assert.deepEqual({ ...gone, flag: undefined }, { ...A.b2b[0].inv[1], flag: undefined }, 'a deletion names the document as it was sent');
  assert.deepEqual(d.payload.hsn, B.hsn);
  // the same books again: nothing to send
  const none = gaGstr1Delta(B, B);
  assert.equal(none.counts.unchanged, true);
  assert.deepEqual(none.payload, { gstin: GSTIN, fp: '012027' });
  // a document whose buyer changed is a deletion under the old GSTIN and an addition under the new one
  const moved = gaGstr1Delta(A, booksJson([row({ party_gstin: BUYER2, place_of_supply: '03' }), R2, R3, R4, R5]));
  assert.deepEqual([moved.counts.added, moved.counts.deleted, moved.counts.changed], [1, 1, 0]);
  assert.deepEqual(moved.payload.b2b.map(g => [g.ctin, g.inv.map(i => `${i.inum}${i.flag ? ' D' : ''}`)]),
    [[BUYER2, ['CI-SV-2627-0001']], [BUYER, ['CI-SV-2627-0001 D']]]);
});

test('the stand-in, merging a first send and a re-send as the portal does, holds exactly what one send of the books would', async () => {
  const gst = await loggedIn();
  await standin.gstr1Save(gst, { period: '2027-01', payload: gaGstr1Delta(null, A).payload });
  const re = await standin.gstr1Save(gst, { period: '2027-01', payload: gaGstr1Delta(A, B).payload });
  assert.deepEqual([re.saved, re.deleted, re.not_found], [2, 1, 0]);
  const merged = await standin.gstr1Summary(gst, { period: '2027-01' });
  assert.equal(merged.sections.b2b.documents, 3);
  assert.equal(merged.sections.b2b.value_paise, 12600000 + 10500000 + 3150000);
  assert.equal(merged.sections.cdnr.documents, 1);
  gaStandinReset();
  const fresh = await loggedIn();
  await standin.gstr1Save(fresh, { period: '2027-01', payload: gaGstr1Delta(null, B).payload });
  assert.equal((await standin.gstr1Summary(fresh, { period: '2027-01' })).checksum, merged.checksum, 'the same documents and tables, to the checksum');
});

// Exports (6A) and notes to unregistered buyers (9B), which gaGstr1Json now carries: a re-send diffs and deletes their documents as it does
// B2B's, and the stand-in's merge keeps them.
const exp = over => row({ party_gstin: null, supply_type: 'export', place_of_supply: '96', party_name: 'Harbourline Imports LLC (Demo)', rate: 18, cgst_paise: 0,
  sgst_paise: 0, ...over });
const E1 = exp({ voucher_id: 21, number: 'CI-SV-2627-0021', total_paise: 5900000, taxable_value_paise: 5000000, igst_paise: 900000 });
const E2 = exp({ voucher_id: 22, number: 'CI-SV-2627-0022', total_paise: 3000000, taxable_value_paise: 3000000, rate: 0, igst_paise: 0 });
const E3 = exp({ voucher_id: 25, number: 'CI-SV-2627-0025', total_paise: 1180000, taxable_value_paise: 1000000, igst_paise: 180000 });
const EN = exp({ voucher_id: 23, voucher_type: 'credit_note', number: 'CI-CN-2627-0023', total_paise: 590000, taxable_value_paise: 500000, igst_paise: 90000 });
const UN = over => row({ voucher_id: 24, voucher_type: 'credit_note', number: 'CI-CN-2627-0024', party_gstin: null, supply_type: 'b2c', place_of_supply: '07',
  total_paise: 21000000, taxable_value_paise: 20000000, igst_paise: 1000000, cgst_paise: 0, sgst_paise: 0, ...over });

test('exports and notes to unregistered buyers: a re-send diffs and deletes their documents like the others; the stand-in keeps them', async () => {
  const before = booksJson([R1, E1, E3, EN, UN({})]);
  assert.deepEqual([before.exp.map(g => [g.exp_typ, g.inv.length]), before.cdnur.map(n => [n.typ, n.nt_num])],
    [[['WPAY', 2]], [['B2CL', 'CI-CN-2627-0024'], ['EXPWP', 'CI-CN-2627-0023']]], 'non-vacuous: the books carry them');
  const first = gaGstr1Delta(null, before);
  assert.deepEqual([first.counts.documents, first.counts.added], [5, 5], 'two exports, a note on one, a note to an unregistered buyer, and the B2B invoice');
  // since: one export reversed, the unregistered note's amount corrected, an export without tax added; the other export and the note on it
  // as they were
  const now = booksJson([R1, E2, E3, EN, UN({ total_paise: 25200000, taxable_value_paise: 24000000, igst_paise: 1200000 })], [E1]);
  const d = gaGstr1Delta(before, now);
  assert.deepEqual([d.counts.added, d.counts.changed, d.counts.deleted], [1, 1, 1]);
  assert.deepEqual(d.payload.exp, [
    { exp_typ: 'WOPAY', inv: [now.exp.find(g => g.exp_typ === 'WOPAY').inv[0]] },
    { exp_typ: 'WPAY', inv: [{ ...before.exp[0].inv.find(i => i.inum === 'CI-SV-2627-0021'), flag: 'D' }] },
  ], 'the new export under its type, and a D for the reversed one as it was sent; the unchanged export is not sent again');
  assert.deepEqual(d.payload.cdnur.map(n => [n.nt_num, n.val, n.flag ?? null]), [['CI-CN-2627-0024', 252000, null]], 'the corrected note alone; the one on the export did not move');
  // the stand-in, merging the first send and the re-send, holds exactly what one send of the books would
  const gst = await loggedIn();
  await standin.gstr1Save(gst, { period: '2027-01', payload: first.payload });
  const re = await standin.gstr1Save(gst, { period: '2027-01', payload: d.payload });
  assert.deepEqual([re.saved, re.deleted, re.not_found], [2, 1, 0]);
  const merged = await standin.gstr1Summary(gst, { period: '2027-01' });
  assert.deepEqual([merged.sections.exp.documents, merged.sections.exp.value_paise, merged.sections.exp.tax_paise], [2, 1180000 + 3000000, 180000],
    'the two exports held, and the IGST of the one that paid it (6A lists its items flat)');
  assert.deepEqual([merged.sections.cdnur.documents, merged.sections.cdnur.value_paise, merged.sections.cdnur.tax_paise], [2, 25200000 + 590000, 1200000 + 90000]);
  gaStandinReset();
  const fresh = await loggedIn();
  await standin.gstr1Save(fresh, { period: '2027-01', payload: gaGstr1Delta(null, now).payload });
  assert.equal((await standin.gstr1Summary(fresh, { period: '2027-01' })).checksum, merged.checksum, 'the same documents and tables, to the checksum');
});

// Send again, whole: after a restart the stand-in has forgotten what was saved (a hand edit on the real portal does the same), so a send of
// what changed would leave the portal short. A forced send carries the whole return, as a first send would, and deletes only what the books
// no longer hold.
test('a forced send of GSTR-1 carries the whole return again, with a D only for what the books no longer hold; the stand-in then holds the books', async () => {
  const whole = gaGstr1Delta(A, B, { whole: true });
  assert.equal(whole.counts.forced, true);
  assert.deepEqual([whole.counts.first, whole.counts.unchanged, whole.counts.documents, whole.counts.added, whole.counts.changed, whole.counts.deleted],
    [false, false, 4, 1, 1, 1], 'what changed is still counted, against the last send');
  assert.deepEqual(whole.counts.tables, ['b2cs', 'at', 'txpd', 'hsn', 'doc_issue', 'nil'], 'every table reported whole');
  const sent = whole.payload.b2b.flatMap(g => g.inv.map(i => `${i.inum}${i.flag ? ' D' : ''}`)).sort();
  assert.deepEqual(sent, ['CI-SV-2627-0001', 'CI-SV-2627-0002 D', 'CI-SV-2627-0003', 'CI-SV-2627-0006'], 'every document the books hold, and the reversed one deleted');
  assert.deepEqual(whole.payload.cdnr, B.cdnr, 'the credit note too, though it did not move');
  for (const t of ['b2cs', 'at', 'txpd', 'hsn', 'doc_issue', 'nil']) assert.deepEqual(whole.payload[t], B[t], t);
  // nothing changed at all: still sent, whole, with nothing to delete
  const same = gaGstr1Delta(B, B, { whole: true });
  assert.deepEqual([same.counts.unchanged, same.counts.forced, same.counts.deleted], [false, true, 0]);
  assert.doesNotMatch(JSON.stringify(same.payload), /"flag"/);
  assert.deepEqual(same.payload, B, 'the whole return, as the books hold it');
  // nothing sent before: a forced send is a first send
  assert.deepEqual(gaGstr1Delta(null, B, { whole: true }).payload, gaGstr1Delta(null, B).payload);
  // the stand-in, restarted and empty, takes the whole re-send and holds what one send of the books would
  const gst = await loggedIn();
  const re = await standin.gstr1Save(gst, { period: '2027-01', payload: whole.payload });
  assert.deepEqual([re.deleted, re.not_found], [0, 1], 'the deletion finds nothing on a portal that forgot it');
  const held = await standin.gstr1Summary(gst, { period: '2027-01' });
  gaStandinReset();
  const fresh = await loggedIn();
  await standin.gstr1Save(fresh, { period: '2027-01', payload: gaGstr1Delta(null, B).payload });
  assert.equal((await standin.gstr1Summary(fresh, { period: '2027-01' })).checksum, held.checksum);
});

test('GSTR-3B: a re-send replaces it whole; what differs is said by table', () => {
  const working = over => ({
    t31: { a: { taxable_value_paise: 10000000, igst_paise: 0, cgst_paise: 900000, sgst_paise: 900000, cess_paise: 0 }, b: L.gaZeroHeads(), c: L.gaZeroHeads(), d: L.gaZeroHeads(), e: L.gaZeroHeads() },
    t32: [], t4: { a1_import_goods: L.gaZeroHeads(), a2_import_services: L.gaZeroHeads(), a3_reverse_charge: L.gaZeroHeads(), a4_isd: L.gaZeroHeads(),
      a5_all_other: { taxable_value_paise: 0, igst_paise: 0, cgst_paise: 300000, sgst_paise: 300000, cess_paise: 0 }, b1_rules_and_17_5: L.gaZeroHeads(),
      b2_others: L.gaZeroHeads(), d2_ineligible: L.gaZeroHeads(), c_net: { taxable_value_paise: 0, igst_paise: 0, cgst_paise: 300000, sgst_paise: 300000, cess_paise: 0 } },
    ...over,
  });
  const sent = L.gaGstr3bJson({ gstin: GSTIN, periodKey: '2027-01', working: working() });
  assert.deepEqual(gaGstr3bChanges(sent, sent), []);
  const more = working();
  more.t31.a = { ...more.t31.a, taxable_value_paise: 11000000, cgst_paise: 990000, sgst_paise: 990000 };
  more.t4.c_net = { ...more.t4.c_net, cgst_paise: 0, sgst_paise: 0 };
  assert.deepEqual(gaGstr3bChanges(sent, L.gaGstr3bJson({ gstin: GSTIN, periodKey: '2027-01', working: more })), ['3.1(a)', '4C']);
  assert.deepEqual(gaGstr3bChanges(null, sent), ['3.1(a)', '3.1(b)', '3.1(c)', '3.1(d)', '3.1(e)', '3.2', '4A', '4B', '4C', '4D'], 'nothing sent: all of it');
});

test('what GA sends as GSTR-3B is what the stand-in sets off: tax payable pending until set off; a nil-payable return files at once', async () => {
  const gst = await loggedIn();
  const heads = (igst, cgst, sgst) => ({ taxable_value_paise: 0, igst_paise: igst, cgst_paise: cgst, sgst_paise: sgst, cess_paise: 0 });
  const zero = L.gaZeroHeads;
  const t4 = net => ({ a1_import_goods: zero(), a2_import_services: zero(), a3_reverse_charge: zero(), a4_isd: zero(), a5_all_other: net, b1_rules_and_17_5: zero(),
    b2_others: zero(), d2_ineligible: zero(), c_net: net });
  const payable = { t31: { a: { ...heads(0, 900000, 900000), taxable_value_paise: 10000000 }, b: zero(), c: zero(), d: heads(0, 5000, 5000), e: zero() }, t32: [], t4: t4(heads(0, 300000, 300000)) };
  await standin.gstr3bSave(gst, { period: '2027-01', payload: L.gaGstr3bJson({ gstin: GSTIN, periodKey: '2027-01', working: payable }) });
  const owed = await standin.liabilityStatus(gst, { period: '2027-01' });
  assert.deepEqual([owed.pending, owed.payable_paise], [true, (1800000 - 600000) + 10000], 'output tax less net ITC, and reverse charge in cash');
  assert.equal(gaStandinSetOff(GSTIN, '2027-01'), true);
  await standin.requestEvcOtp(gst, { form: 'GSTR3B', period: '2027-01', pan: 'ABCPE1234F' });
  assert.match((await standin.fileReturn(gst, { form: 'GSTR3B', period: '2027-01', evc_otp: GA_STANDIN_OTP })).arn, /^TEST033B012027/);
  const nil = { t31: { a: zero(), b: zero(), c: zero(), d: zero(), e: zero() }, t32: [], t4: t4(zero()) };
  await standin.gstr3bSave(gst, { period: '2027-02', payload: L.gaGstr3bJson({ gstin: GSTIN, periodKey: '2027-02', working: nil }) });
  assert.deepEqual(await standin.liabilityStatus(gst, { period: '2027-02' }).then(l => [l.pending, l.payable_paise]), [false, 0]);
});

// ── The module's shape ──────────────────────────────────────────────────────────────────────────────────────────────

const SRC = read('./ga-gst-returns.js');
const CODE = noComments(SRC);
const bodyOf = (name) => {
  const start = CODE.search(new RegExp(`\\n(?:export )?(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} is where this pin looks for it`);
  return CODE.slice(start, CODE.indexOf('\n}\n', start));
};

test('the module: the forms it files, its header, static imports, no transaction of its own, no provider but through gaLinkCall', () => {
  assert.match(SRC, /^\/\/ General Accounting — /);
  assert.deepEqual(Object.keys(GA_RETURN_FORMS), ['GSTR1', 'GSTR3B']);
  assert.deepEqual([GA_RETURN_FORMS.GSTR1.kind, GA_RETURN_FORMS.GSTR3B.kind], ['GSTR-1', 'GSTR-3B'], 'the compliance items\' kinds');
  assert.doesNotMatch(CODE, /\bimport\(/, 'static imports only');
  assert.match(CODE, /^import \{ q \} from '\.\/db\.js';$/m, 'it reads through the pool and opens no transaction of its own');
  assert.doesNotMatch(CODE, /\btx\(/);
  assert.doesNotMatch(CODE, /from '\.\/ga-gsp\/(index|quicko|interface)\.js'|\bgaGspProvider\(|\bstandin\.(?!js')|\bquicko\./, 'it never picks or calls a provider itself');
  // the provider is called only as p.<call>(ctx…) inside a run handed to the link
  const calls = [...CODE.matchAll(/\bp\.([a-z][A-Za-z0-9]+)\(ctx\b/g)].map(m => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['fileReturn', 'gstr1Save', 'gstr1Summary', 'gstr2bGet', 'gstr3bSave', 'imsGet', 'imsSave', 'liabilityStatus', 'requestEvcOtp', 'returnStatus']);
  const runs = [...CODE.matchAll(/\(p, ctx(?:, input)?\) =>/g)].length;
  assert.equal(runs, calls.length, 'each call in a run of its own');
  assert.equal((CODE.match(/\bgaLinkCall\(/g) || []).length, 1, 'one way to the link: every call goes through the one helper that calls gaLinkCall');
  // what a call was prepared from (the last send of this mode, the books against it) is the mode the link then calls in, or it is refused
  assert.match(bodyOf('gaReturnCall'), /expectMode: mode/);
  assert.doesNotMatch(CODE, /console\.(log|error|warn|info)\(/, 'nothing is logged');
});

test('the books\' purchases reach the stand-in only, decided inside the run; what is kept with a request is the period or the days', () => {
  // the provider's field is named in exactly two places, each a test-mode run's spread; nowhere else does the module say it
  const tested = [...CODE.matchAll(/\.\.\.\(ctx\.mode === 'test' \? \{ purchases: await gaPurchasesFor\(bookId, [^)]*\) \} : \{\}\)/g)].length;
  assert.equal(tested, 2, 'GSTR-2B and IMS');
  assert.equal((CODE.match(/\bpurchases\b/g) || []).length, 2, 'the books\' purchases are handed over nowhere else');
  assert.match(bodyOf('gaGstr2bPull'), /input: \{ period: period\.key \}/);
  assert.match(bodyOf('gaImsPull'), /input: \{ from, to \}/);
});

test('the keep steps write on the transaction they are handed, and nothing else', () => {
  for (const name of ['gaKeepFiling', 'gaKeep2bPull', 'gaKeepImsPush']) {
    const body = bodyOf(name);
    assert.match(body, new RegExp(`function ${name}\\(qc, oc, `), `${name} takes the transaction's qc and oc`);
    assert.doesNotMatch(body, /[^a-zA-Z_.]q\(|\btx\(|gaLinkModeOf\(q|\(q, /, `${name} reaches past its transaction`);
  }
});
