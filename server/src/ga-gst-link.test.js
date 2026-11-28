// General Accounting — the GST portal link, without a database (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 1): the local stand-in's answers and refusals, the providers' readiness, sealing a secret, what is stripped before anything is
// kept or shown, the migration's shape and the router's. What needs a database is ga-pg-gst-link.test.js (GA_PG=1).
//   cd server && node --test src/ga-gst-link.test.js
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gaGstinCheckChar } from './ga-tax-in.js';
import { GA_GSP_CALLS, GA_GSP_METHODS, GspError } from './ga-gsp/interface.js';
import {
  GA_STANDIN_OTP, GA_STANDIN_SESSION_HOURS, gaEwbValidDays, gaEwbValidUpto, gaIrpIrn, gaStandinArn, gaStandinIrn, gaStandinReset,
  gaStandinSetOff, standin,
} from './ga-gsp/standin.js';
import { GA_QUICKO_ENV, GA_QUICKO_READY, quicko } from './ga-gsp/quicko.js';
import { GA_GSP_ENV, gaGspForget, gaGspProvider, gaGspReady, gaGspRegister } from './ga-gsp/index.js';
import {
  GA_LINK_MODES, GA_LINK_MODE_INFO, GA_LINK_OPERATIONS, GA_LINK_SYSTEMS, gaLiveConfirmPhrase, gaNonSecret, gaOpenSecret, gaSealSecret,
} from './ga-gst-link.js';
import { GA_SENTENCES } from './ga-errors.js';
import { GA_CONNECTORS, gaMatch2b, gaRead2b } from '../../client/src/lib/general-accounting/compliance.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const GSTIN = gstinOf('03', 'AAZPD0001Q');             // invented, as every identity here
const OTHER = gstinOf('06', 'AABCG4321T');
const VENDOR_A = gstinOf('03', 'AACCV1111K');
const VENDOR_B = gstinOf('07', 'AADFV2222L');
const H = 3600000;
const T0 = new Date('2026-11-21T06:30:00Z');           // 12:00 noon at the plant (IST)
const later = ms => new Date(T0.getTime() + ms);
const refused = code => e => {
  assert.ok(e instanceof GspError, `${e?.name}: ${e?.message}`);
  assert.equal(e.code, code, e.message);
  assert.match(e.message, /^[A-Z0-9].*[.)]$/s, `${code}: a plain sentence`);
  return true;
};
const ctxOf = (gstin = GSTIN, now = T0, login = null) => ({ mode: 'test', gstin, login, now });
const KEY = crypto.randomBytes(32).toString('hex');    // made for this run: never a real key
const ENV = { GA_GSP_TOKEN_KEY: KEY };

beforeEach(() => gaStandinReset());

// A context logged in to one system, the way the link makes one: the GST portal by OTP, the IRP and the e-way bill system by API user.
async function loggedIn(system, { gstin = GSTIN, now = T0, username = 'demo_user' } = {}) {
  let session;
  if (system === 'gst') {
    await standin.requestOtp(ctxOf(gstin, now), { username });
    session = await standin.verifyOtp(ctxOf(gstin, now), { username, otp: GA_STANDIN_OTP });
  } else {
    session = await standin.authenticate(ctxOf(gstin, now), { system, username, password: 'Fictional#Pass1' });
  }
  return { mode: 'test', gstin, now, login: { id: 1, username, token: session.token, expires_at: session.expires_at, secret: () => null } };
}
const at = (ctx, now) => ({ ...ctx, now });

// ── The provider interface ──────────────────────────────────────────────────────────────────────────────────────────

test('one interface: the calls the plan names, each with its system, on the stand-in and on Quicko alike', () => {
  const planned = ['requestOtp', 'verifyOtp', 'gstr1Save', 'returnStatus', 'requestEvcOtp', 'fileReturn', 'gstr3bSave', 'liabilityStatus',
    'gstr2bGet', 'imsGet', 'imsSave', 'irnGenerate', 'irnCancel', 'irnGet', 'ewbGenerate', 'ewbExtend', 'ewbCancel', 'ewbUpdateVehicle'];
  for (const m of planned) assert.ok(GA_GSP_METHODS.includes(m), m);
  assert.ok(GA_GSP_METHODS.includes('authenticate') && GA_GSP_METHODS.includes('gstr1Summary'), 'and the IRP / e-way bill API user, and the GSTR-1 summary');
  for (const m of GA_GSP_METHODS) {
    assert.equal(typeof standin[m], 'function', `stand-in ${m}`);
    assert.equal(typeof quicko[m], 'function', `Quicko ${m}`);
    assert.ok(/^(gst|irp|ewb)(\|(irp|ewb))?$/.test(GA_GSP_CALLS[m]), `${m}: ${GA_GSP_CALLS[m]}`);
  }
  assert.equal(GA_GSP_CALLS.irnGenerate, 'irp');
  assert.equal(GA_GSP_CALLS.ewbExtend, 'ewb');
  assert.equal(GA_GSP_CALLS.gstr1Save, 'gst');
  assert.equal(standin.name, 'standin');
  assert.equal(quicko.name, 'quicko');
  const e = new GspError('GSP_X', 'Said no.', { portal_code: '2150', retry: true, details: { a: 1 } });
  assert.deepEqual([e.code, e.message, e.portal_code, e.retry, e.details, e instanceof Error], ['GSP_X', 'Said no.', '2150', true, { a: 1 }, true]);
  const plain = new GspError('GSP_Y', 'Said no.');
  assert.deepEqual([plain.portal_code, plain.retry, plain.details], [null, false, null]);
});

// ── The stand-in: sessions ──────────────────────────────────────────────────────────────────────────────────────────

test('the GST portal session: an OTP asked for, the fixed test OTP gives a test: session for six hours', async () => {
  assert.equal(GA_STANDIN_OTP, '575757');
  const asked = await standin.requestOtp(ctxOf(), { username: 'demo_user' });
  assert.equal(asked.sent, true);
  assert.equal(asked.test_otp, GA_STANDIN_OTP, 'the stand-in says its OTP, for the screen in test mode');
  const s = await standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: GA_STANDIN_OTP });
  assert.match(s.token, new RegExp(`^test:gst:${GSTIN}:`));
  assert.equal(GA_STANDIN_SESSION_HOURS, 6);
  assert.equal(new Date(s.expires_at).getTime(), T0.getTime() + 6 * H);
  // deterministic: the same moment, the same user, the same session
  await standin.requestOtp(ctxOf(), { username: 'demo_user' });
  assert.equal((await standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: GA_STANDIN_OTP })).token, s.token);
});

test('the GST portal refuses: a wrong OTP, an OTP nobody asked for, one used twice, one past ten minutes, a malformed GSTIN', async () => {
  await assert.rejects(standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: GA_STANDIN_OTP }), refused('GSP_NO_OTP'));
  await standin.requestOtp(ctxOf(), { username: 'demo_user' });
  await assert.rejects(standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: '111111' }), refused('GSP_WRONG_OTP'));
  await standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: GA_STANDIN_OTP });
  await assert.rejects(standin.verifyOtp(ctxOf(), { username: 'demo_user', otp: GA_STANDIN_OTP }), refused('GSP_NO_OTP'), 'an OTP is used once');
  await standin.requestOtp(ctxOf(), { username: 'demo_user' });
  await assert.rejects(standin.verifyOtp(ctxOf(GSTIN, later(11 * 60000)), { username: 'demo_user', otp: GA_STANDIN_OTP }), refused('GSP_OTP_EXPIRED'));
  for (const bad of ['03AAZPD0001Q1ZX', '3AAZPD0001Q1Z', '', null, 'not a gstin']) {
    await assert.rejects(standin.requestOtp(ctxOf(bad), { username: 'demo_user' }), refused('GSP_BAD_GSTIN'), String(bad));
  }
  await assert.rejects(standin.requestOtp(ctxOf(), { username: '' }), refused('GSP_BAD_INPUT'));
});

test('a call needs its own system\'s live session: none, another GSTIN\'s, another system\'s, a forged one and an expired one are refused', async () => {
  const gst = await loggedIn('gst');
  const payload = { gstin: GSTIN, fp: '112026', b2b: [] };
  assert.ok((await standin.gstr1Save(gst, { period: '2026-11', payload })).reference);
  await assert.rejects(standin.gstr1Save(ctxOf(), { period: '2026-11', payload }), refused('GSP_NO_SESSION'));
  await assert.rejects(standin.gstr1Save({ ...gst, gstin: OTHER }, { period: '2026-11', payload }), refused('GSP_NO_SESSION'));
  const irp = await loggedIn('irp');
  await assert.rejects(standin.gstr1Save({ ...gst, login: irp.login }, { period: '2026-11', payload }), refused('GSP_NO_SESSION'), 'an IRP session is not a GST portal one');
  const forged = { ...gst.login, token: gst.login.token.replace(/:[0-9]+:/, `:${T0.getTime() + 99 * H}:`) };
  await assert.rejects(standin.gstr1Save({ ...gst, login: forged }, { period: '2026-11', payload }), refused('GSP_NO_SESSION'), 'a lengthened expiry breaks the signature');
  await assert.rejects(standin.gstr1Save({ ...gst, login: { ...gst.login, username: 'someone_else' } }, { period: '2026-11', payload }), refused('GSP_NO_SESSION'));
  await assert.rejects(standin.gstr1Save(at(gst, later(6 * H)), { period: '2026-11', payload }), refused('GSP_SESSION_EXPIRED'));
  assert.ok((await standin.gstr1Save(at(gst, later(6 * H - 1)), { period: '2026-11', payload })).reference, 'a moment before it lapses');
});

test('the IRP and e-way bill API user: a session of its own system; a short password is refused as bad credentials', async () => {
  const irp = await standin.authenticate(ctxOf(), { system: 'irp', username: 'demo_irp', password: 'Fictional#Pass1' });
  assert.match(irp.token, new RegExp(`^test:irp:${GSTIN}:`));
  const ewb = await standin.authenticate(ctxOf(), { system: 'ewb', username: 'demo_ewb', password: 'Fictional#Pass1' });
  assert.match(ewb.token, new RegExp(`^test:ewb:${GSTIN}:`));
  await assert.rejects(standin.authenticate(ctxOf(), { system: 'irp', username: 'demo_irp', password: 'short' }), refused('GSP_BAD_CREDENTIALS'));
  await assert.rejects(standin.authenticate(ctxOf(), { system: 'gst', username: 'demo_irp', password: 'Fictional#Pass1' }), refused('GSP_BAD_INPUT'));
});

// ── The stand-in: returns ───────────────────────────────────────────────────────────────────────────────────────────

const inv = (inum, val, extra = {}) => ({ inum, idt: '10-11-2026', val, pos: '03', rchrg: 'N', inv_typ: 'R',
  itms: [{ num: 1, itm_det: { txval: val / 1.18, rt: 18, iamt: 0, camt: 9, samt: 9, csamt: 0 } }], ...extra });

test('references and ARNs are derived from the GSTIN, the form and the period; an ARN starts TEST', () => {
  const arn = gaStandinArn(GSTIN, 'GSTR1', '2026-11');
  assert.match(arn, /^TEST03R1112026[0-9A-F]{6}$/);
  assert.equal(gaStandinArn(GSTIN, 'GSTR1', '2026-11'), arn, 'the same three, the same ARN');
  assert.notEqual(gaStandinArn(OTHER, 'GSTR1', '2026-11'), arn);
  assert.notEqual(gaStandinArn(GSTIN, 'GSTR3B', '2026-11'), arn);
  assert.notEqual(gaStandinArn(GSTIN, 'GSTR1', '2026-12'), arn);
  assert.match(gaStandinArn(GSTIN, 'GSTR3B', '2026-11'), /^TEST033B112026[0-9A-F]{6}$/);
});

test('GSTR-1: a save merges documents, a document flagged D is deleted; the summary; filed with the EVC OTP; never twice; nothing saved after', async () => {
  const gst = await loggedIn('gst');
  const first = await standin.gstr1Save(gst, { period: '2026-11', payload: { gstin: GSTIN, fp: '112026',
    b2b: [{ ctin: VENDOR_A, inv: [inv('CI/101', 1180), inv('CI/102', 2360)] }], b2cs: [{ sply_ty: 'INTRA', pos: '03', typ: 'OE', rt: 18, txval: 100 }] } });
  assert.match(first.reference, /^TEST-R1-112026-[0-9A-F]{8}-1$/);
  assert.deepEqual([first.saved, first.deleted], [2, 0]);
  const second = await standin.gstr1Save(gst, { period: '2026-11', payload: { gstin: GSTIN, fp: '112026',
    b2b: [{ ctin: VENDOR_A, inv: [inv('CI/102', 0, { flag: 'D' }), inv('CI/103', 590)] }] } });
  assert.match(second.reference, /-2$/, 'each save its own reference');
  assert.deepEqual([second.saved, second.deleted, second.not_found], [1, 1, 0]);
  const sum = await standin.gstr1Summary(gst, { period: '2026-11' });
  assert.equal(sum.sections.b2b.documents, 2, 'CI/101 and CI/103: CI/102 was deleted');
  assert.equal(sum.sections.b2b.value_paise, 118000 + 59000);
  assert.equal(sum.sections.b2cs.rows, 1, 'a whole table not sent again is kept');
  assert.match(sum.checksum, /^[0-9a-f]{64}$/);
  const status = await standin.returnStatus(gst, { reference: second.reference });
  assert.deepEqual([status.status, status.form, status.period], ['P', 'GSTR1', '2026-11']);
  await assert.rejects(standin.returnStatus(gst, { reference: 'NOT-A-REFERENCE' }), refused('GSP_NOT_FOUND'));

  await assert.rejects(standin.fileReturn(gst, { form: 'GSTR1', period: '2026-11', summary: sum, evc_otp: GA_STANDIN_OTP }), refused('GSP_NO_OTP'));
  await standin.requestEvcOtp(gst, { form: 'GSTR1', period: '2026-11', pan: 'ABCPE1234F' });
  await assert.rejects(standin.fileReturn(gst, { form: 'GSTR1', period: '2026-11', summary: sum, evc_otp: '000000' }), refused('GSP_WRONG_OTP'));
  await assert.rejects(standin.fileReturn(gst, { form: 'GSTR1', period: '2026-11', summary: { ...sum, checksum: 'f'.repeat(64) }, evc_otp: GA_STANDIN_OTP }),
    refused('GSP_SUMMARY_CHANGED'));
  const filed = await standin.fileReturn(gst, { form: 'GSTR1', period: '2026-11', summary: sum, evc_otp: GA_STANDIN_OTP });
  assert.equal(filed.arn, gaStandinArn(GSTIN, 'GSTR1', '2026-11'));
  assert.equal(filed.filed_at, T0.toISOString());
  await standin.requestEvcOtp(gst, { form: 'GSTR1', period: '2026-11', pan: 'ABCPE1234F' });
  await assert.rejects(standin.fileReturn(gst, { form: 'GSTR1', period: '2026-11', summary: sum, evc_otp: GA_STANDIN_OTP }), refused('GSP_ALREADY_FILED'));
  await assert.rejects(standin.gstr1Save(gst, { period: '2026-11', payload: { gstin: GSTIN, fp: '112026', b2b: [] } }), refused('GSP_ALREADY_FILED'));
  await assert.rejects(standin.requestEvcOtp(gst, { form: 'GSTR1', period: '2026-12', pan: 'not a pan' }), refused('GSP_BAD_INPUT'));
  await assert.rejects(standin.gstr1Save(gst, { period: '2026-12', payload: { gstin: OTHER, fp: '122026' } }), refused('GSP_BAD_INPUT'), 'another GSTIN\'s return');
  await assert.rejects(standin.gstr1Save(gst, { period: '26-12', payload: {} }), refused('GSP_BAD_INPUT'));
});

const threeB = ({ out = 18000, itc = 0, rcm = 0, fp = '112026' } = {}) => ({
  gstin: GSTIN, ret_period: fp,
  sup_details: { osup_det: { txval: out / 0.18, iamt: 0, camt: out / 2, samt: out / 2, csamt: 0 }, isup_rev: { txval: 0, iamt: 0, camt: rcm / 2, samt: rcm / 2, csamt: 0 } },
  itc_elg: { itc_net: { iamt: 0, camt: itc / 2, samt: itc / 2, csamt: 0 } },
});

test('GSTR-3B: saved; set-off pending while tax is payable, and filing is refused then; once set off it files; a nil-payable 3B files at once', async () => {
  const gst = await loggedIn('gst');
  await standin.requestEvcOtp(gst, { form: 'GSTR3B', period: '2026-11', pan: 'ABCPE1234F' });
  await assert.rejects(standin.fileReturn(gst, { form: 'GSTR3B', period: '2026-11', evc_otp: GA_STANDIN_OTP }), refused('GSP_NOTHING_SAVED'));
  const saved = await standin.gstr3bSave(gst, { period: '2026-11', payload: threeB({ out: 18000, itc: 5000 }) });
  assert.match(saved.reference, /^TEST-3B-112026-[0-9A-F]{8}-1$/);
  const owed = await standin.liabilityStatus(gst, { period: '2026-11' });
  assert.deepEqual([owed.saved, owed.pending, owed.payable_paise], [true, true, 1300000]);
  const e = await standin.fileReturn(gst, { form: 'GSTR3B', period: '2026-11', evc_otp: GA_STANDIN_OTP }).catch(x => x);
  refused('GSP_SETOFF_PENDING')(e);
  assert.match(e.message, /set off/i);
  assert.equal(gaStandinSetOff(GSTIN, '2026-11'), true);
  assert.equal((await standin.liabilityStatus(gst, { period: '2026-11' })).pending, false);
  const filed = await standin.fileReturn(gst, { form: 'GSTR3B', period: '2026-11', evc_otp: GA_STANDIN_OTP });
  assert.match(filed.arn, /^TEST033B112026/);
  // reverse charge is paid in cash: ITC never covers it
  await standin.gstr3bSave(gst, { period: '2026-12', payload: threeB({ out: 1000, itc: 9000, rcm: 2000, fp: '122026' }) });
  assert.deepEqual(await standin.liabilityStatus(gst, { period: '2026-12' }).then(l => [l.pending, l.payable_paise]), [true, 200000]);
  // ITC covers the whole of it: nothing to set off, and it files
  await standin.gstr3bSave(gst, { period: '2027-01', payload: threeB({ out: 1000, itc: 9000, fp: '012027' }) });
  await assert.rejects(standin.gstr3bSave(gst, { period: '2027-02', payload: threeB({ fp: '012027' }) }), refused('GSP_BAD_INPUT'), 'another period\'s 3B');
  assert.deepEqual(await standin.liabilityStatus(gst, { period: '2027-01' }).then(l => [l.pending, l.payable_paise]), [false, 0]);
  await standin.requestEvcOtp(gst, { form: 'GSTR3B', period: '2027-01', pan: 'ABCPE1234F' });
  assert.ok((await standin.fileReturn(gst, { form: 'GSTR3B', period: '2027-01', evc_otp: GA_STANDIN_OTP })).arn);
  assert.equal(gaStandinSetOff(GSTIN, '2027-02'), false, 'nothing saved, nothing to set off');
});

// ── The stand-in: 2B and IMS ────────────────────────────────────────────────────────────────────────────────────────

const purchase = (gstin, docNo, taxable, extra = {}) => ({
  supplier_gstin: gstin, supplier_name: 'Greyleaf Boards (Demo)', doc_type: 'invoice', doc_no: docNo, doc_date: '2026-11-05',
  doc_value_paise: taxable + taxable * 18 / 100, place_of_supply: '03', reverse_charge: false, taxable_value_paise: taxable,
  igst_paise: 0, cgst_paise: taxable * 9 / 100, sgst_paise: taxable * 9 / 100, cess_paise: 0, ...extra,
});

test('GSTR-2B: built from the book\'s own purchases, with deliberate differences, in the shape the importer reads, so the match has something to act on', async () => {
  const gst = await loggedIn('gst');
  const purchases = [purchase(VENDOR_A, 'GB/1', 1000000), purchase(VENDOR_A, 'GB/2', 500000), purchase(VENDOR_B, 'NB-7', 200000),
    purchase(null, 'CASH-1', 10000)];
  const twoB = await standin.gstr2bGet(gst, { period: '2026-11', purchases });
  assert.equal(twoB.data.gstin, GSTIN);
  assert.equal(twoB.data.rtnprd, '112026');
  assert.equal(twoB.test, true);
  assert.ok(twoB.differences.length >= 2 && twoB.differences.every(d => d.why));
  const { lines, problems } = gaRead2b(twoB);
  assert.deepEqual(problems, []);
  const match = gaMatch2b({ books: purchases.filter(p => p.supplier_gstin), portal: lines });
  assert.deepEqual([match.summary.matched, match.summary.amount_differs, match.summary.books_only], [1, 1, 1]);
  assert.equal(lines.every(l => l.itc_available === 'yes'), true);
  // the same purchases, the same 2B
  assert.deepEqual(await standin.gstr2bGet(gst, { period: '2026-11', purchases }), twoB);
  // none at all: one document the books do not have, so the match still shows something
  const none = gaRead2b(await standin.gstr2bGet(gst, { period: '2026-11', purchases: [] }));
  assert.equal(none.lines.length, 1);
  assert.equal(gaMatch2b({ books: [], portal: none.lines }).summary.portal_only, 1);
  await assert.rejects(standin.gstr2bGet(gst, { period: 'November', purchases }), refused('GSP_BAD_INPUT'));
});

test('IMS: the inward documents pulled, actions saved, and the next pull shows them', async () => {
  const gst = await loggedIn('gst');
  const purchases = [purchase(VENDOR_A, 'GB/1', 1000000), purchase(VENDOR_B, 'NB-7', 200000, { doc_date: '2026-10-30' })];
  const pulled = await standin.imsGet(gst, { purchases, filters: { from: '2026-11-01', to: '2026-11-30' } });
  assert.deepEqual(pulled.documents.map(d => [d.doc_no, d.action]), [['GB/1', 'no_action']]);
  const saved = await standin.imsSave(gst, { actions: [{ supplier_gstin: VENDOR_A, doc_type: 'invoice', doc_no: 'GB/1', action: 'accept' }] });
  assert.match(saved.reference, /^TEST-IMS-[0-9A-F]{8}-1$/);
  assert.equal(saved.saved, 1);
  assert.equal((await standin.imsGet(gst, { purchases, filters: { from: '2026-11-01', to: '2026-11-30' } })).documents[0].action, 'accept');
  await assert.rejects(standin.imsSave(gst, { actions: [] }), refused('GSP_BAD_INPUT'));
  await assert.rejects(standin.imsSave(gst, { actions: [{ supplier_gstin: VENDOR_A, doc_type: 'invoice', doc_no: 'GB/1', action: 'maybe' }] }), refused('GSP_BAD_INPUT'));
});

// ── The stand-in: IRN ───────────────────────────────────────────────────────────────────────────────────────────────

const einvoice = (no = 'CI/2627/0042', dt = '20/11/2026', typ = 'INV') => ({
  Version: '1.1', TranDtls: { TaxSch: 'GST', SupTyp: 'B2B' }, DocDtls: { Typ: typ, No: no, Dt: dt },
  SellerDtls: { Gstin: GSTIN, LglNm: 'Demo Carton Works (Demo)' }, BuyerDtls: { Gstin: VENDOR_B, LglNm: 'Northwind Remedies (Demo)', Pos: '07' },
  ItemList: [{ SlNo: '1', HsnCd: '481920', AssAmt: 1000, TotItemVal: 1180 }], ValDtls: { AssVal: 1000, TotInvVal: 1180 },
});

test('the IRN: 64 hex, the IRP\'s hash of GSTIN, year, type and number with a TEST marker mixed in, so never the real IRN of the same invoice', async () => {
  const irp = await loggedIn('irp');
  const made = await standin.irnGenerate(irp, { einvoice: einvoice() });
  assert.match(made.irn, /^[0-9a-f]{64}$/);
  assert.equal(made.irn, gaStandinIrn(GSTIN, '2026-27', 'INV', 'CI/2627/0042'));
  const real = gaIrpIrn(GSTIN, '2026-27', 'INV', 'CI/2627/0042');
  assert.equal(real, crypto.createHash('sha256').update(`${GSTIN}2026-27INVCI/2627/0042`).digest('hex'), 'the IRP\'s own formula');
  assert.notEqual(made.irn, real, 'a test IRN is never the real one');
  assert.match(made.ack_no, /^[0-9]{15}$/);
  assert.equal(made.ack_date, '2026-11-21', 'the plant\'s day');
  assert.equal(made.ack_at, T0.toISOString());
  assert.equal(made.status, 'ACT');
  for (const jwt of [made.signed_invoice, made.signed_qr]) {
    const [head, body, signature] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url').toString()), { alg: 'none', typ: 'TEST' }, 'unsigned, and says so');
    assert.equal(signature, '');
    assert.match(Buffer.from(body, 'base64url').toString(), /TEST/);
  }
  assert.equal(JSON.parse(Buffer.from(made.signed_qr.split('.')[1], 'base64url').toString()).Irn, made.irn);
  // the same invoice again: the IRP's duplicate refusal, carrying the existing IRN
  const dup = await standin.irnGenerate(irp, { einvoice: einvoice() }).catch(x => x);
  refused('GSP_DUPLICATE_IRN')(dup);
  assert.equal(dup.portal_code, '2150');
  assert.deepEqual([dup.details.irn, dup.details.ack_no], [made.irn, made.ack_no]);
  assert.equal((await standin.irnGet(irp, { irn: made.irn })).status, 'ACT');
  await assert.rejects(standin.irnGenerate(irp, { einvoice: { ...einvoice(), SellerDtls: { Gstin: OTHER } } }), refused('GSP_BAD_INPUT'), 'another seller');
  await assert.rejects(standin.irnGenerate(irp, { einvoice: einvoice('0BAD') }), refused('GSP_BAD_INPUT'), 'a number may not start with 0');
  await assert.rejects(standin.irnGenerate(irp, { einvoice: einvoice('CI/1', '21/11/2027') }), refused('GSP_BAD_INPUT'), 'dated after today');
  await assert.rejects(standin.irnGenerate(irp, { einvoice: einvoice('CI/1', '20/11/2026', 'BILL') }), refused('GSP_BAD_INPUT'));
});

test('an IRN is cancelled within 24 hours of its acknowledgement, once; never after; and no new IRN is given for the same number', async () => {
  const irp = await loggedIn('irp');
  const made = await standin.irnGenerate(irp, { einvoice: einvoice() });
  await assert.rejects(standin.irnCancel(irp, { irn: made.irn, reason_code: '9', remark: 'x' }), refused('GSP_BAD_INPUT'));
  const at23 = await loggedIn('irp', { now: later(23 * H) });
  const gone = await standin.irnCancel(at23, { irn: made.irn, reason_code: '2', remark: 'Data entry mistake (Demo)' });
  assert.equal(gone.status, 'CNL');
  await assert.rejects(standin.irnCancel(at23, { irn: made.irn, reason_code: '2', remark: 'again' }), refused('GSP_IRN_CANCELLED'));
  await assert.rejects(standin.irnGenerate(at23, { einvoice: einvoice() }), refused('GSP_IRN_CANCELLED'));
  const other = await standin.irnGenerate(irp, { einvoice: einvoice('CI/2627/0043') });
  const at24 = await loggedIn('irp', { now: later(24 * H + 1) });
  await assert.rejects(standin.irnCancel(at24, { irn: other.irn, reason_code: '1', remark: 'late' }), refused('GSP_CANCEL_WINDOW'));
  await assert.rejects(standin.irnGet(irp, { irn: 'a'.repeat(64) }), refused('GSP_IRN_NOT_FOUND'));
  // a stand-in restarted since: the caller's record of the acknowledgement stands in for its memory
  gaStandinReset();
  const at25 = await loggedIn('irp', { now: later(25 * H) });
  await assert.rejects(standin.irnCancel(at25, { irn: other.irn, reason_code: '1', remark: 'late', ack_at: other.ack_at }), refused('GSP_CANCEL_WINDOW'));
  await assert.rejects(standin.irnCancel(at25, { irn: other.irn, reason_code: '1', remark: 'x' }), refused('GSP_IRN_NOT_FOUND'));
  const at2 = await loggedIn('irp', { now: later(2 * H) });
  assert.equal((await standin.irnCancel(at2, { irn: other.irn, reason_code: '1', remark: 'x', ack_at: other.ack_at })).status, 'CNL');
});

// ── The stand-in: e-way bills ───────────────────────────────────────────────────────────────────────────────────────

const bill = (docNo, km, extra = {}) => ({
  supplyType: 'O', subSupplyType: 1, docType: 'INV', docNo, docDate: '20/11/2026', fromGstin: GSTIN, toGstin: VENDOR_B,
  transDistance: km, transMode: '1', vehicleNo: 'PB10AB1234', ...extra,
});

test('e-way bill validity: one day per 200 km or part of it, from the day it is made, lapsing at that day\'s midnight', () => {
  for (const [km, days] of [[1, 1], [150, 1], [200, 1], [201, 2], [400, 2], [401, 3], [950, 5], [4000, 20]]) {
    assert.equal(gaEwbValidDays(km), days, `${km} km`);
  }
  assert.equal(gaEwbValidUpto('2026-11-21', 150), '2026-11-22', 'one day: until the midnight after the next day begins');
  assert.equal(gaEwbValidUpto('2026-11-30', 401), '2026-12-03');
});

test('e-way bills: numbered from a counter, valid by distance, never twice for a document; cancelled within 24 hours; extended only near its lapse; the vehicle changed', async () => {
  const ewb = await loggedIn('ewb');
  const as = when => loggedIn('ewb', { now: when });      // a session of that moment: a session lasts six hours
  const one = await standin.ewbGenerate(ewb, { ewb: bill('CI/2627/0042', 450) });
  assert.match(one.ewb_no, /^[0-9]{12}$/);
  assert.deepEqual([one.ewb_date, one.valid_upto, one.ewb_at], ['2026-11-21', '2026-11-24', T0.toISOString()]);
  const two = await standin.ewbGenerate(ewb, { ewb: bill('CI/2627/0043', 50) });
  assert.equal(Number(two.ewb_no), Number(one.ewb_no) + 1, 'the next number');
  const floor = await standin.ewbGenerate(ewb, { ewb: bill('CI/2627/0044', 50), last_no: String(Number(two.ewb_no) + 40) });
  assert.equal(Number(floor.ewb_no), Number(two.ewb_no) + 41, 'never a number the book already holds');
  const dup = await standin.ewbGenerate(ewb, { ewb: bill('CI/2627/0042', 450) }).catch(x => x);
  refused('GSP_DUPLICATE_EWB')(dup);
  assert.equal(dup.details.ewb_no, one.ewb_no);
  for (const bad of [{ transDistance: 0 }, { transDistance: 4001 }, { transDistance: 12.5 }, { fromGstin: OTHER }, { vehicleNo: '', transporterId: '' }, { docDate: '20/11/2027' }]) {
    await assert.rejects(standin.ewbGenerate(ewb, { ewb: bill('CI/9', 10, bad) }), refused('GSP_BAD_INPUT'), JSON.stringify(bad));
  }
  // a road movement with a transporter, no vehicle yet: allowed (Part B later)
  assert.ok((await standin.ewbGenerate(ewb, { ewb: bill('CI/2627/0045', 10, { vehicleNo: '', transporterId: gstinOf('03', 'AABFR2468M') }) })).ewb_no);

  // the vehicle changes while it runs; not once it has lapsed
  const at2 = await as(later(2 * H));
  const moved = await standin.ewbUpdateVehicle(at2, { ewb_no: one.ewb_no, vehicle_no: 'PB10CD5678', from_place: 'Mohali', reason_code: '1', remark: 'Break down (Demo)' });
  assert.equal(moved.vehicle_no, 'PB10CD5678');
  await assert.rejects(standin.ewbUpdateVehicle(at2, { ewb_no: one.ewb_no, vehicle_no: 'PB 10', reason_code: '1' }), refused('GSP_BAD_INPUT'));
  // extended only from 8 hours before it lapses (23:59:59 IST on its last day) to 8 hours after
  const lapse = new Date('2026-11-24T23:59:59+05:30').getTime();
  await assert.rejects(standin.ewbExtend(await as(new Date(lapse - 9 * H)), { ewb_no: one.ewb_no, remaining_km: 120, reason_code: '99', remark: 'x', from_place: 'Ambala' }),
    refused('GSP_EXTEND_WINDOW'));
  const ext = await standin.ewbExtend(await as(new Date(lapse - 2 * H)), { ewb_no: one.ewb_no, remaining_km: 120, reason_code: '99', remark: 'Held up (Demo)', from_place: 'Ambala' });
  assert.equal(ext.valid_upto, '2026-11-25', 'a day for the 120 km left, from the day it is extended');
  await assert.rejects(standin.ewbUpdateVehicle(await as(new Date('2026-11-26T08:00:00+05:30')), { ewb_no: one.ewb_no, vehicle_no: 'PB10EF9012', reason_code: '3', remark: 'x' }),
    refused('GSP_EWB_EXPIRED'));

  // cancelled within 24 hours of being made, once; never after
  const at25 = await as(later(25 * H));
  await assert.rejects(standin.ewbCancel(at25, { ewb_no: two.ewb_no, reason_code: '2', remark: 'Order cancelled (Demo)' }), refused('GSP_CANCEL_WINDOW'));
  const fresh = await standin.ewbGenerate(at25, { ewb: bill('CI/2627/0046', 30, { docDate: '21/11/2026' }) });
  const at26 = await as(later(26 * H));
  assert.equal((await standin.ewbCancel(at26, { ewb_no: fresh.ewb_no, reason_code: '2', remark: 'Order cancelled (Demo)' })).status, 'CNL');
  await assert.rejects(standin.ewbCancel(at26, { ewb_no: fresh.ewb_no, reason_code: '2', remark: 'again' }), refused('GSP_EWB_CANCELLED'));
  await assert.rejects(standin.ewbExtend(at26, { ewb_no: fresh.ewb_no, remaining_km: 10, reason_code: '99', remark: 'x', from_place: 'x' }), refused('GSP_EWB_CANCELLED'));
  await assert.rejects(standin.ewbCancel(ewb, { ewb_no: '123456789012', reason_code: '1', remark: 'x' }), refused('GSP_EWB_NOT_FOUND'));
  // a stand-in restarted since: the caller's record stands in for its memory
  gaStandinReset();
  await assert.rejects(standin.ewbCancel(await as(later(30 * H)), { ewb_no: one.ewb_no, reason_code: '1', remark: 'x', ewb_at: one.ewb_at }), refused('GSP_CANCEL_WINDOW'));
  assert.equal((await standin.ewbCancel(await as(later(3 * H)), { ewb_no: one.ewb_no, reason_code: '1', remark: 'x', ewb_at: one.ewb_at })).status, 'CNL');
});

// ── Quicko and the providers ────────────────────────────────────────────────────────────────────────────────────────

test('Quicko: every call throws GSP_NOT_READY until its API reference arrives with onboarding; it names the variables it will need', async () => {
  assert.equal(GA_QUICKO_READY, false);
  assert.deepEqual([...GA_QUICKO_ENV], ['GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET']);
  for (const m of GA_GSP_METHODS) {
    const e = await quicko[m](ctxOf(), {}).then(() => null, x => x);
    assert.ok(e instanceof GspError, m);
    assert.equal(e.code, 'GSP_NOT_READY', m);
    assert.match(e.message, /Quicko's API reference arrives with onboarding/, m);
  }
});

test('gaGspReady: names what is missing, never what is set; Quicko is never ready; a provider with its module and every variable is', () => {
  assert.deepEqual([...GA_GSP_ENV], ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY']);
  const none = gaGspReady({});
  assert.deepEqual([none.provider, none.ready], [null, false]);
  assert.deepEqual(none.missing, ['GA_GSP_PROVIDER', 'GA_GSP_TOKEN_KEY']);
  assert.match(none.reason, /GA_GSP_PROVIDER/);
  const all = { GA_GSP_PROVIDER: 'quicko', GA_GSP_BASE_URL: 'https://gsp.sandbox.invalid/value-41', GA_GSP_API_KEY: 'value-42', GA_GSP_API_SECRET: 'value-43', GA_GSP_TOKEN_KEY: KEY };
  const q1 = gaGspReady({ GA_GSP_PROVIDER: 'quicko' });
  assert.deepEqual([q1.provider, q1.ready, q1.module_ready], ['quicko', false, false]);
  assert.deepEqual(q1.missing, ['GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY']);
  const q2 = gaGspReady(all);
  assert.deepEqual([q2.ready, q2.missing], [false, []], 'every variable set, and still not ready: the module is not written');
  assert.match(q2.reason, /Quicko's API reference arrives with onboarding/);
  assert.doesNotMatch(JSON.stringify(q2), /value-4|gsp\.sandbox|[0-9a-f]{64}/, 'names, never values');
  assert.deepEqual(gaGspReady({ ...all, GA_GSP_TOKEN_KEY: 'not-hex' }).missing, ['GA_GSP_TOKEN_KEY'], 'a key that is not 64 hex characters is no key');
  assert.match(gaGspReady({ GA_GSP_PROVIDER: 'standin' }).reason, /not a provider/, 'the stand-in is never a sandbox or live provider');
  const fake = Object.fromEntries([['name', 'testgsp'], ...GA_GSP_METHODS.map(m => [m, async () => ({})])]);
  gaGspRegister('testgsp', fake, { env: ['GA_GSP_BASE_URL', 'GA_GSP_API_KEY'] });
  try {
    const env = { GA_GSP_PROVIDER: 'testgsp', GA_GSP_BASE_URL: 'x', GA_GSP_API_KEY: 'y', GA_GSP_TOKEN_KEY: KEY };
    assert.deepEqual([gaGspReady(env).ready, gaGspReady(env).missing], [true, []]);
    assert.equal(gaGspProvider('sandbox', env), fake);
    assert.equal(gaGspProvider('live', env), fake);
    assert.deepEqual(gaGspReady({ ...env, GA_GSP_API_KEY: '' }).missing, ['GA_GSP_API_KEY']);
    assert.throws(() => gaGspProvider('live', { ...env, GA_GSP_TOKEN_KEY: '' }), e => e instanceof GspError && e.code === 'GSP_NOT_READY');
    assert.throws(() => gaGspRegister('half', { name: 'half', requestOtp: async () => ({}) }), /every call/);
    assert.throws(() => gaGspRegister('standin', fake), /stand-in/);
    assert.throws(() => gaGspRegister('othername', fake), /the name it is registered under/, 'the request log names a call\'s provider by the module\'s own name');
  } finally { gaGspForget('testgsp'); }
  assert.equal(gaGspReady({ GA_GSP_PROVIDER: 'testgsp', GA_GSP_TOKEN_KEY: KEY }).ready, false, 'forgotten');
});

test('gaGspProvider: test is always the stand-in; sandbox and live only a ready provider; off is no provider', () => {
  for (const env of [{}, { GA_GSP_PROVIDER: 'quicko', GA_GSP_TOKEN_KEY: KEY }]) assert.equal(gaGspProvider('test', env), standin);
  assert.throws(() => gaGspProvider('sandbox', {}), e => e instanceof GspError && e.code === 'GSP_NOT_READY');
  assert.throws(() => gaGspProvider('live', { GA_GSP_PROVIDER: 'quicko', GA_GSP_BASE_URL: 'a', GA_GSP_API_KEY: 'b', GA_GSP_API_SECRET: 'c', GA_GSP_TOKEN_KEY: KEY }),
    e => e instanceof GspError && e.code === 'GSP_NOT_READY');
  for (const mode of ['off', '', null, 'LIVE']) assert.throws(() => gaGspProvider(mode, {}), e => e instanceof GspError && e.code === 'GSP_LINK_OFF', String(mode));
});

// ── Secrets ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('sealing: AES-256-GCM with GA_GSP_TOKEN_KEY and a random IV; opened only with the same key; refused without one', () => {
  const secret = 'Fictional#Pass1 with spaces ₹';
  const a = gaSealSecret(secret, ENV);
  const b = gaSealSecret(secret, ENV);
  assert.match(a, /^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  assert.notEqual(a, b, 'a random IV: the same text seals differently every time');
  assert.equal(Buffer.from(a.split('.')[1], 'base64').length, 12);
  assert.ok(!a.includes(secret) && !a.includes(Buffer.from(secret).toString('base64')), 'not the text, nor its base64');
  assert.equal(gaOpenSecret(a, ENV), secret);
  assert.equal(gaOpenSecret(b, ENV), secret);
  const keyRefusal = e => { assert.equal(e.status, 409); assert.equal(e.body.code, 'GA_GSP_KEY'); assert.doesNotMatch(e.message, new RegExp(KEY)); return true; };
  for (const env of [{}, { GA_GSP_TOKEN_KEY: '' }, { GA_GSP_TOKEN_KEY: 'abc' }, { GA_GSP_TOKEN_KEY: 'z'.repeat(64) }]) {
    assert.throws(() => gaSealSecret(secret, env), keyRefusal, JSON.stringify(env));
    assert.throws(() => gaOpenSecret(a, env), keyRefusal, JSON.stringify(env));
  }
  assert.throws(() => gaOpenSecret(a, { GA_GSP_TOKEN_KEY: crypto.randomBytes(32).toString('hex') }), keyRefusal, 'another key');
  const [v, iv, tag, body] = a.split('.');
  const flipped = Buffer.from(body, 'base64');
  flipped[0] ^= 1;
  assert.throws(() => gaOpenSecret([v, iv, tag, flipped.toString('base64')].join('.'), ENV), keyRefusal, 'tampered');
  for (const bad of ['', null, 'plain text', 'v2.a.b.c', 'test:gst:x']) assert.throws(() => gaOpenSecret(bad, ENV), keyRefusal, String(bad));
  assert.throws(() => gaSealSecret('', ENV), /non-empty/);
  assert.equal(GA_SENTENCES.GA_GSP_KEY.includes('GA_GSP_TOKEN_KEY'), true);
});

test('gaNonSecret: tokens, passwords, OTPs and keys go, at any depth; everything else stays as it was', () => {
  const answer = {
    reference: 'TEST-R1-1', token: 't', Password: 'p', nested: { auth_token: 'a', list: [{ otp: '575757', evc_otp: '1', keep: 1 }], sek: 's' },
    expires_at: '2026-11-21T12:30:00.000Z', client_secret: 'c', api_key: 'k', app_key: 'x', refresh_token: 'r', access_token: 'z', secret: 'q',
    signed_qr: 'h.b.', note: null, n: 3,
  };
  assert.deepEqual(gaNonSecret(answer), {
    reference: 'TEST-R1-1', nested: { list: [{ keep: 1 }] }, expires_at: '2026-11-21T12:30:00.000Z', signed_qr: 'h.b.', note: null, n: 3,
  });
  assert.equal(answer.token, 't', 'the original is left alone');
  for (const plain of [null, 7, 'text', true]) assert.equal(gaNonSecret(plain), plain);
  assert.deepEqual(gaNonSecret([{ password: 1 }, 2]), [{}, 2]);
});

// ── The link's words ────────────────────────────────────────────────────────────────────────────────────────────────

test('the modes, the systems and every call have words for the screens; going live is typed as the book\'s own phrase', () => {
  assert.deepEqual([...GA_LINK_MODES], ['off', 'test', 'sandbox', 'live']);
  assert.deepEqual([...GA_LINK_SYSTEMS], ['gst', 'irp', 'ewb']);
  for (const m of GA_LINK_MODES) assert.ok(GA_LINK_MODE_INFO[m].label && GA_LINK_MODE_INFO[m].does, m);
  assert.match(GA_LINK_MODE_INFO.test.does, /nothing leaves/i);
  assert.match(GA_LINK_MODE_INFO.test.does, /TEST/);
  assert.deepEqual(Object.keys(GA_LINK_OPERATIONS).sort(), [...GA_GSP_METHODS].sort(), 'a label for every call');
  assert.equal(gaLiveConfirmPhrase({ code: 'CI' }), 'GO LIVE CI');
  assert.notEqual(gaLiveConfirmPhrase({ code: 'DP' }), gaLiveConfirmPhrase({ code: 'CI' }), 'one book\'s confirmation never goes live on another');
});

test('the refusals of the link have plain sentences', () => {
  for (const code of ['GA_LINK_OFF', 'GA_GSP_NOT_READY', 'GA_GSP_KEY', 'GA_GSP_REFUSED', 'GA_GSP_FAILED', 'GA_LINK_BUSY', 'GA_REQUEST_LOGGED', 'GA_TEST_APART',
    // the returns flows' (plan Task 2): filed only what was sent, in this mode; the books changed since; GSTR-3B's set-off on the portal first;
    // the system's yes that General Accounting could not keep; the mode changed while a send was being prepared
    'GA_GST_NOT_SENT', 'GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_NOT_KEPT', 'GA_LINK_MODE_CHANGED',
    // the IRNs' and e-way bills' (plan Task 4): a voucher that gets neither, a number the portal will not take, what the books do not hold
    'GA_GST_DOC_KIND', 'GA_GST_DOC_NO', 'GA_GST_DOC_MISSING']) {
    assert.match(GA_SENTENCES[code] ?? '', /^[A-Z].*\.$/, code);
  }
  assert.doesNotMatch(GA_SENTENCES.GA_GSP_FAILED, /error|exception|stack/i);
  assert.match(GA_SENTENCES.GA_GST_SETOFF_PENDING, /set off the liability and pay .* on the GST portal first, then file .*here/i);
  assert.match(GA_SENTENCES.GA_NOT_KEPT, /same key/);
});

test('the connectors: the GSP takes the five variables; the IRP and the e-way bill system go through it', () => {
  const by = code => GA_CONNECTORS.find(c => c.code === code);
  assert.deepEqual(by('gsp').env, ['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY']);
  for (const code of ['irp_einvoice', 'ewaybill']) {
    assert.deepEqual(by(code).env, by('gsp').env, `${code} needs what the GSP needs`);
    assert.match(by(code).needs, /through the GSP/i, code);
  }
});

// ── The migration ───────────────────────────────────────────────────────────────────────────────────────────────────

const MIGRATION = read('../../supabase/migrations/20261121120000_ga_gst_link.sql');
const MIGRATION_CODE = MIGRATION.replace(/--[^\n]*/g, '');
const NEW_TABLES = ['ga_gst_requests', 'ga_gst_logins', 'ga_einvoices', 'ga_ewaybills'];

test('the migration: the module\'s header, a short lock, idempotent, local only; the four tables, RLS on, both API roles revoked, the realtime ping', () => {
  assert.match(MIGRATION, /^-- GENERAL ACCOUNTING — /);
  assert.match(MIGRATION, /set local lock_timeout = '1s';/);
  assert.match(MIGRATION, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(MIGRATION, /NOT applied to any remote database/);
  for (const m of MIGRATION_CODE.matchAll(/\bcreate\s+(?:unique\s+)?(table|index)\s+(?!if\s+not\s+exists)\S+/gi)) assert.fail(`${m[0]} without IF NOT EXISTS`);
  for (const m of MIGRATION_CODE.matchAll(/\badd\s+column\s+(?!if\s+not\s+exists)\S+/gi)) assert.fail(`${m[0]} without IF NOT EXISTS`);
  assert.doesNotMatch(MIGRATION_CODE, /drop\s+(table|trigger)|^\s*truncate\b/im);
  assert.doesNotMatch(MIGRATION_CODE, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i, 'it loads and changes no data');
  const created = [...MIGRATION.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.deepEqual(created, NEW_TABLES);
  for (const t of created) assert.match(MIGRATION, new RegExp(`alter table ${t} enable row level security;`), t);
  const revokes = [...MIGRATION.matchAll(/revoke all on table ([\s\S]*?) from (anon|authenticated);/g)];
  assert.deepEqual(revokes.map(m => m[2]), ['anon', 'authenticated']);
  for (const [, list] of revokes) assert.deepEqual(list.split(',').map(s => s.trim()), NEW_TABLES);
  const loop = /foreach target_table in array array\[([^\]]*)\] loop/.exec(MIGRATION);
  assert.deepEqual([...loop[1].matchAll(/'(ga_\w+)'/g)].map(m => m[1]), NEW_TABLES);
  assert.match(MIGRATION, /to_regprocedure\('public\.ci_erp_realtime_ping\(\)'\) is null/);
  const targets = [
    ...[...MIGRATION.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...MIGRATION.matchAll(/REFERENCES (?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...MIGRATION.matchAll(/INDEX IF NOT EXISTS \w+\s+ON (?:public\.)?(\w+)/gi)].map(m => m[1]),
  ];
  assert.ok(targets.length >= 20, `non-vacuous: ${targets.length}`);
  assert.deepEqual(targets.filter(t => !t.startsWith('ga_')), [], 'nothing outside General Accounting');
});

test('the migration keeps test apart from real, secrets sealed, and the request log as it happened', () => {
  // the mode of every row the link writes, and a row's mode is its request's
  for (const t of NEW_TABLES) assert.match(MIGRATION, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\n  mode TEXT NOT NULL CHECK \\(mode IN \\('test', 'sandbox', 'live'\\)\\)`), t);
  for (const t of ['ga_gst_logins', 'ga_einvoices', 'ga_ewaybills']) {
    assert.match(MIGRATION, new RegExp(`CONSTRAINT ${t}_request_mode_fk FOREIGN KEY \\(request_id, mode\\) REFERENCES ga_gst_requests \\(id, mode\\)`), t);
    assert.match(MIGRATION, new RegExp(`CONSTRAINT ${t}_request_book_fk FOREIGN KEY \\(request_id, book_id\\) REFERENCES ga_gst_requests \\(id, book_id\\)`), t);
  }
  assert.match(MIGRATION, /CREATE UNIQUE INDEX IF NOT EXISTS ga_gst_logins_one_connected ON ga_gst_logins \(book_id, gstin, system, mode\) WHERE status = 'connected';/);
  assert.match(MIGRATION, /CREATE UNIQUE INDEX IF NOT EXISTS ga_einvoices_one_active ON ga_einvoices \(voucher_id, mode\) WHERE status = 'active';/);
  assert.match(MIGRATION, /CREATE UNIQUE INDEX IF NOT EXISTS ga_ewaybills_one_active ON ga_ewaybills \(voucher_id, mode\) WHERE status = 'active';/);
  assert.match(MIGRATION, /UNIQUE \(book_id, idempotency_key\)/);
  assert.match(MIGRATION, /CONSTRAINT ga_gst_logins_sealed CHECK/);
  assert.match(MIGRATION, /ga_gstr2b_imports ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'file' CHECK \(origin IN \('file', 'portal', 'portal_test'\)\)/);
  assert.match(MIGRATION, /ga_ims_actions ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMPTZ/);
  assert.match(MIGRATION, /ga_ims_actions ADD COLUMN IF NOT EXISTS pushed_request_id INTEGER REFERENCES ga_gst_requests\(id\)/);
  // the three hard stops, shaped as the module's are: P0001 with a GA_ code in DETAIL, an empty search_path, tables named with their schema
  const raises = [...MIGRATION.matchAll(/\braise exception using\s+message = [\s\S]*?,\s+detail = '(GA_[A-Z_]+)',\s+errcode = 'P0001';/gi)].map(m => m[1]);
  assert.deepEqual(raises, ['GA_REQUEST_LOGGED', 'GA_TEST_APART', 'GA_TEST_APART']);
  assert.equal((MIGRATION.match(/\braise\s+exception\b/gi) || []).length, 3);
  for (const name of ['ga_gst_request_guard', 'ga_ims_pushed_guard', 'ga_gstr2b_origin_guard']) {
    const body = MIGRATION.match(new RegExp(`create or replace function ${name}\\(\\)([\\s\\S]*?)\\n\\$\\$;`))?.[1] ?? '';
    assert.match(body, /^\s*returns trigger\s+language plpgsql\s+set search_path = ''\s+as \$\$/, name);
    assert.doesNotMatch(body, /\b(?:from|join|update|into|table)\s+(?!public\.)ga_\w+/i, `${name} names a table without public.`);
  }
  assert.match(MIGRATION, /create or replace trigger ga_gst_request_guard before update or delete on ga_gst_requests\s+for each row execute function ga_gst_request_guard\(\);/);
  assert.match(MIGRATION, /create or replace trigger ga_no_truncate before truncate on ga_gst_requests\s+for each statement execute function ga_no_truncate\(\);/);
  assert.match(MIGRATION, /create or replace trigger ga_ims_pushed_guard before insert or update on ga_ims_actions\s+for each row execute function ga_ims_pushed_guard\(\);/);
  // a 2B import's origin is its request's (plan Task 2, ruling C): a file has none, a portal pull an accepted live one, a test pull a test or
  // sandbox one, each of its own book and period
  assert.match(MIGRATION, /create or replace trigger ga_gstr2b_origin_guard before insert or update on ga_gstr2b_imports\s+for each row execute function ga_gstr2b_origin_guard\(\);/);
  const origin = MIGRATION.match(/create or replace function ga_gstr2b_origin_guard\(\)([\s\S]*?)\n\$\$;/)[1];
  for (const asks of [/new\.origin = 'file' and new\.request_id is not null/, /r\.operation = 'gstr2bGet'/, /r\.status = 'accepted'/, /r\.book_id = new\.book_id/,
    /r\.subject = new\.period_key/, /r\.mode = 'live'/, /r\.mode in \('test', 'sandbox'\)/]) assert.match(origin, asks);
  // dates are the module's text dates
  for (const col of ['ack_date', 'ewb_date', 'valid_upto']) assert.match(MIGRATION, new RegExp(`\\n  ${col} TEXT CHECK \\(${col} ~ '\\^\\[0-9\\]\\{4\\}-\\[0-9\\]\\{2\\}-\\[0-9\\]\\{2\\}\\$'\\)`), col);
});

// ── The router ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('the router: its routes at column 0 under the book\'s gst-link, who may asked first, no transaction around a provider call, gaMapDbError at the end', () => {
  const src = read('./routes/ga-gst-link.js');
  assert.match(src, /^\/\/ General Accounting — /);
  const heads = [...src.matchAll(/^r\.(get|post|put|patch|delete)\('([^']+)'/gm)];
  assert.deepEqual(heads.map(m => `${m[1].toUpperCase()} ${m[2]}`), [
    'GET /general-accounting/books/:bookId/gst-link',
    'PUT /general-accounting/books/:bookId/gst-link/mode',
    'POST /general-accounting/books/:bookId/gst-link/otp',
    'POST /general-accounting/books/:bookId/gst-link/otp/verify',
    'POST /general-accounting/books/:bookId/gst-link/logins',
    'POST /general-accounting/books/:bookId/gst-link/logins/:loginId/disconnect',
    'GET /general-accounting/books/:bookId/gst-link/requests',
    // the returns flows (plan Task 2): a period is a month, YYYY-MM
    'GET /general-accounting/books/:bookId/gst-link/gstr1/:period',
    'POST /general-accounting/books/:bookId/gst-link/gstr1/:period/send',
    'POST /general-accounting/books/:bookId/gst-link/gstr1/:period/status',
    'POST /general-accounting/books/:bookId/gst-link/gstr1/:period/evc-otp',
    'POST /general-accounting/books/:bookId/gst-link/gstr1/:period/file',
    'GET /general-accounting/books/:bookId/gst-link/gstr3b/:period',
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/send',
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/status',
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/liability',
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/evc-otp',
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/file',
    // test mode's stand-in for the set-off the GST portal does (plan Task 4): nothing sent anywhere
    'POST /general-accounting/books/:bookId/gst-link/gstr3b/:period/test-set-off',
    'POST /general-accounting/books/:bookId/gst-link/gstr2b/:period/pull',
    'POST /general-accounting/books/:bookId/gst-link/ims/pull',
    'POST /general-accounting/books/:bookId/gst-link/ims/push',
    // IRNs and e-way bills (plan Task 4): a voucher's, by its id in the book
    'GET /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/docs',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn/cancel',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/irn/fetch',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/extend',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/cancel',
    'POST /general-accounting/books/:bookId/gst-link/vouchers/:voucherId/ewb/vehicle',
  ]);
  const RETURNS = ['gaGstr1LinkView', 'gaGstr1Send', 'gaGstr1Status', 'gaReturnEvcOtp', 'gaGstr1File', 'gaGstr3bLinkView', 'gaGstr3bSend', 'gaGstr3bStatus',
    'gaGstr3bLiability', 'gaGstr3bFile', 'gaGstr2bPull', 'gaImsPull', 'gaImsPush'];
  const DOCS = ['gaGstDocsView', 'gaIrnGenerate', 'gaIrnCancel', 'gaIrnGet', 'gaEwbGenerate', 'gaEwbExtend', 'gaEwbCancel', 'gaEwbUpdateVehicle'];
  const caps = [];
  heads.forEach((m, i) => {
    const body = noComments(src.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : src.length));
    const asked = body.indexOf('gaRequire(req, ');
    assert.ok(asked > 0, `${m[2]} asks who may`);
    caps.push(/gaRequire\(req, '([a-z_]+)', bookId\)/.exec(body)?.[1]);
    for (const work of ['tx(', 'gaLinkView(', 'gaSetLinkMode(', 'gaRequestGstOtp(', 'gaVerifyGstOtp(', 'gaConnectPortalUser(', 'gaDisconnectLogin(', 'gaLinkRequests(',
      'gaGstr3bTestSetOff(', ...RETURNS.map(fn => `${fn}(`), ...DOCS.map(fn => `${fn}(`)]) {
      const at = body.indexOf(work);
      if (at >= 0) assert.ok(asked < at, `${m[2]}: gaRequire before ${work}`);
    }
    assert.match(body, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}\n\}\);/, `${m[2]} ends with gaMapDbError`);
  });
  // viewing is view; the mode is an admin's; connecting is compliance; disconnecting is compliance or an admin (asked for view, then either);
  // a return's link state is view, and sending, filing, the test set-off, pulling and pushing are compliance; a voucher's IRNs and e-way
  // bills are read with view and made, cancelled, fetched, extended and changed with enter (the design's rights)
  assert.deepEqual(caps, ['view', 'admin', 'compliance', 'compliance', 'compliance', 'view', 'view',
    'view', 'compliance', 'compliance', 'compliance', 'compliance',
    'view', 'compliance', 'compliance', 'compliance', 'compliance', 'compliance', 'compliance',
    'compliance', 'compliance', 'compliance',
    'view', 'enter', 'enter', 'enter', 'enter', 'enter', 'enter', 'enter']);
  const code = noComments(src);
  assert.match(code, /if \(!gaCan\(grant\.roles, 'compliance'\) && !gaCan\(grant\.roles, 'admin'\)\) throw gaError\(403, 'GA_FORBIDDEN'\);/);
  // the calls that reach a provider are never wrapped in a transaction here: gaLinkCall opens its own, after the call
  for (const fn of ['gaRequestGstOtp', 'gaVerifyGstOtp', 'gaConnectPortalUser', ...RETURNS, ...DOCS]) assert.doesNotMatch(code, new RegExp(`tx\\([^)]*${fn}`), fn);
  for (const fn of [...RETURNS, ...DOCS]) assert.match(code, new RegExp(`\\b${fn}\\(`), `${fn} has its route`);
  // a voucher is the path's, never the body's
  assert.match(code, /const gaDocBody = req => \(\{ \.\.\.gaBodyOf\(req\.body \?\? \{\}\), voucher_id: req\.params\.voucherId \}\);/);
  // a GET never calls a provider: its link state is read from the request log alone
  heads.forEach((m, i) => {
    if (m[1] !== 'get') return;
    const body = noComments(src.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : src.length));
    for (const fn of [...RETURNS.filter(f => !f.endsWith('LinkView')), ...DOCS.filter(f => f !== 'gaGstDocsView')]) {
      assert.doesNotMatch(body, new RegExp(`\\b${fn}\\(`), `${m[2]} calls ${fn}`);
    }
  });
  // the test set-off: the stand-in's set-off and its audit row in the route's transaction, which calls no provider; then the liability
  // refreshed through the link, with no transaction open
  const setOff = heads.findIndex(m => m[2].endsWith('/test-set-off'));
  const setOffBody = noComments(src.slice(heads[setOff].index, heads[setOff + 1].index));
  assert.match(setOffBody, /const marked = await tx\(\(qc, oc\) => gaGstr3bTestSetOff\(qc, oc, bookId, gaReturnBody\(req\), actor\)\);/);
  assert.ok(setOffBody.indexOf('gaGstr3bLiability(') > setOffBody.indexOf('const marked'), 'the refresh after the transaction');
  assert.equal((code.match(/\btx\(/g) || []).length, 2, 'two transactions, the mode\'s and the test set-off\'s, neither around a provider call');
  assert.doesNotMatch(code, /nextNumber|gaSubmitVoucher|gaPostLocked|gaApproveVoucher/, 'nothing here mints a number');
  const app = read('./app.js');
  assert.match(app, /^import gaGstLink from '\.\/routes\/ga-gst-link\.js';$/m);
  const at = [...["app.use('/api', gaAssets);", "app.use('/api', gaGstLink);", 'app.use((err, _req, res, _next) => {']].map(s => { assert.ok(app.includes(s), s); return app.indexOf(s); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'after the other General Accounting routers, before the error handler');
});

test('the link core: every provider call goes out with no transaction open, and is recorded in one transaction after it', () => {
  const code = noComments(read('./ga-gst-link.js'));
  const start = code.indexOf('export async function gaLinkCall(');
  assert.ok(start >= 0, 'gaLinkCall is where this pin looks for it');
  const body = code.slice(start, code.indexOf('\n}\n', start));
  const call = body.indexOf('await run(provider, ctx, input)');
  assert.ok(call > 0, 'the provider is called through run');
  // the claim of a key and the record are two transactions, one before the call and one after: none spans it
  const txs = [...body.matchAll(/\btx\(/g)].map(m => m.index);
  assert.ok(txs.some(i => i < call) && txs.some(i => i > call), 'a claim before, a record after');
  assert.doesNotMatch(read('./ga-gst-link.js'), /console\.(log|error|warn|info)\(/, 'nothing is logged: a log line could carry a secret');
  for (const f of ['./ga-gsp/standin.js', './ga-gsp/quicko.js', './ga-gsp/index.js', './ga-gsp/interface.js']) {
    const text = noComments(read(f));
    assert.doesNotMatch(text, /\bfetch\(|https?:\/\/|from '\.\.\/db\.js'|console\./, `${f}: no network, no database, no log`);
  }
});
