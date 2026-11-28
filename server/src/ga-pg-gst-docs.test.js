// General Accounting — IRNs and e-way bills through the GST portal link, on a real database (design
// docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 4). Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-gst-docs.test.js
//
// One boot for the file, in order: the books' January (a B2B invoice made here, one the ERP made under a number the IRP will not take, a
// small one, a credit note, a sale to a walk-in buyer, a journal, a draft, a reversed sale, three more invoices) and the link off (the view
// read with nothing sent, every action refused, who may, the key, another book's voucher); test mode with the IRP's and the e-way bill
// system's API users; which vouchers get what; the document-number rule; what is missing and the details that fill it; an IRN made, its key
// answered, one active a voucher and mode; warn, don't refuse; the IRP's duplicate (2150) kept as the voucher's IRN, and a GA_NOT_KEPT IRN
// kept by its key from the stored answer; the 24-hour cancel window, also after the stand-in restarts; e-way bills (made, read as expired
// past their last day with nothing written, the vehicle changed, extended near their lapse, cancelled within 24 hours, numbered past what the
// book holds after a restart); test rows never in the live slot (the database's own keys, and live through a registered fake GSP); and,
// last, no secret anywhere it must not be.
//
// The calls that reach the stand-in are made with a fixed `now` (the stand-in refuses a document dated after its day, and its windows run on
// that clock); the routes are asked what needs no clock.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h, L, S, P, E, V, D;
let CI, DP;
let ACT;
const LG = {};
const VCH = {};
const NUM = {};
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const BOOK_GSTIN = gstinOf('03', 'AAZPD0001Q');       // invented, as every identity here
const CUST = gstinOf('03', 'AAACZ1234C');
const H = 3600000;
const T0 = new Date('2027-01-15T06:30:00Z');           // noon at the plant (IST), five days after the invoices
const at = ms => () => new Date(T0.getTime() + ms);
const KEY = crypto.randomBytes(32).toString('hex');   // made for this run, never a real key
const IRP_PASSWORD = 'Fictional#IrpPass2027';
const EWB_PASSWORD = 'Fictional#EwbPass2027';
const FAKE_ENV = {
  GA_GSP_PROVIDER: 'fakegsp', GA_GSP_BASE_URL: 'https://gsp.sandbox.invalid/fictional-base-6620',
  GA_GSP_API_KEY: 'fictional-api-key-3307', GA_GSP_API_SECRET: 'fictional-api-secret-9145',
};
const LIVE_SESSION = 'fictional-live-session-5522';
const DETAILS = { buyer: { address: '4 Market Road (Demo)', place: 'Demo City', pin: '160017' }, items: [{ qty: 25000, unit: 'NOS' }] };
const ROAD = { mode: 'road', distance_km: 450, vehicle_no: 'PB10AB1234' };
const answers = [];
const call = async (method, url, body, who) => { const r = await h.call(method, url, body, who); answers.push(r.body); return r; };
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); return r.body; };
const tx = fn => h.db.tx(fn);
const count = async (sql, params = []) => (await h.db.one(sql, params)).n;
const requests = () => count('SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1', [CI]);
const setEnv = vars => { for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
const clearEnv = () => setEnv(Object.fromEntries(['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'].map(k => [k, null])));
let keys = 0;
const key = tag => `k-${tag}-${String(++keys).padStart(4, '0')}`;
const docsPath = v => `/general-accounting/books/${CI}/gst-link/vouchers/${v}/docs`;
const post = (v, path, body = {}, who = 'acct') => call('POST', `/general-accounting/books/${CI}/gst-link/vouchers/${v}/${path}`, body, who);
// The functions behind the routes, asked at a moment of the test's choosing, and answered as a route would answer (a refusal as its body).
const as = async (fn, body, ms, who = 'acct') => {
  try { const out = await D[fn](CI, body, ACT[who], { now: at(ms), today: '2027-01-15' }); answers.push(out); return { status: 200, body: out }; } catch (e) {
    const m = E.gaMapDbError(e);
    const r = { status: m.status, body: { error: m.message, ...m.body } };
    answers.push(r.body);
    return r;
  }
};
const view = (v, ms) => D.gaGstDocsView(h.db.q, CI, v, { now: at(ms)(), today: '2027-01-15' });
const connect = (system, ms) => L.gaConnectPortalUser(CI, { system, username: `demo_${system}`, password: system === 'irp' ? IRP_PASSWORD : EWB_PASSWORD }, ACT.acct, { now: at(ms) });
const ROLLBACK = new Error('rolled back on purpose');
async function refusedBy(write) {
  let raw;
  try { await tx(async (qc, oc) => { await write(qc, oc); throw ROLLBACK; }); } catch (e) { raw = e; }
  assert.notEqual(raw, ROLLBACK, 'the write went through: nothing refused it');
  return { raw, mapped: E.gaMapDbError(raw) };
}
const fault = table => `CREATE OR REPLACE FUNCTION zz_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'a fault made on purpose'; END $$;
  CREATE OR REPLACE TRIGGER zz_test_fault BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION zz_test_fault();`;
const unfault = table => `DROP TRIGGER IF EXISTS zz_test_fault ON ${table}`;

// The fake GSP for live: every call answers, and what it was handed is kept, so a test can say what reached it.
const seen = [];
const fake = { name: 'fakegsp', label: 'A fake GSP (tests)' };

before(async () => {
  if (!ON) return;
  clearEnv();
  h = await gaBootPg('gst-docs', { stakeholders: true });
  L = await import('./ga-gst-link.js');
  S = await import('./ga-gsp/standin.js');
  P = await import('./ga-gsp/index.js');
  E = await import('./ga-errors.js');
  V = await import('./ga-vouchers.js');
  D = await import('./ga-gst-docs.js');
  S.gaStandinReset();
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  const roles = async k => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[k].id, CI]))?.roles ?? [];
  ACT = {};
  for (const k of ['md', 'acct', 'viewer', 'ca']) ACT[k] = { id: h.users[k].id, name: names[h.users[k].id], roles: await roles(k) };
  for (const m of P.GA_GSP_METHODS) {
    fake[m] = async (ctx, input) => {
      seen.push({ method: m, mode: ctx.mode, input: JSON.parse(JSON.stringify(input ?? null)) });
      switch (m) {
        case 'authenticate': return { token: LIVE_SESSION, expires_at: new Date(ctx.now.getTime() + 6 * H).toISOString() };
        case 'irnGenerate': return {
          irn: crypto.createHash('sha256').update(`fake-live|${JSON.stringify(input.einvoice.DocDtls)}`).digest('hex'), ack_no: '172610000000042', ack_date: '2027-01-15',
          ack_at: ctx.now.toISOString(), signed_invoice: 'fictional.signed.invoice', signed_qr: 'fictional.signed.qr', status: 'ACT',
        };
        case 'irnCancel': return { irn: input.irn, status: 'CNL', cancelled_at: ctx.now.toISOString() };
        case 'ewbGenerate': return { ewb_no: '351000000042', ewb_date: '2027-01-15', ewb_at: ctx.now.toISOString(), valid_upto: '2027-01-18' };
        default: return { reference: 'FAKE-OTHER' };
      }
    };
  }
  P.gaGspRegister('fakegsp', fake, { label: 'A fake GSP (tests)', env: ['GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET'] });
});

after(async () => {
  clearEnv();
  try { P?.gaGspForget('fakegsp'); } catch {}
  await h?.close();
});

// ── The books ───────────────────────────────────────────────────────────────────────────────────────────────────────

const profile = einvoice => call('PUT', `/general-accounting/books/${CI}/tax-profile`,
  { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', einvoice, aato_band: '5_to_10cr' }, 'acct');
const postIt = async (spec, source = 'ui') => {
  const draft = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, { book_id: CI, ...spec }, ACT.acct, { source }));
  const sent = await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, draft.id, ACT.acct));
  return sent.status === 'posted' ? sent : tx((qc, oc) => V.gaApproveVoucher(qc, oc, draft.id, ACT.md));
};
const sale = ({ party, taxable, rate = 5, gstin = CUST, type = 'sales', ref, extra = {}, supply = gstin ? 'b2b' : 'b2c' }) => {
  const tax = Math.round((taxable * rate) / 100);
  const cgst = tax - Math.floor(tax / 2);
  const sgst = Math.floor(tax / 2);
  const dr = type === 'credit_note' ? 'credit_paise' : 'debit_paise';
  const cr = type === 'credit_note' ? 'debit_paise' : 'credit_paise';
  return {
    voucher_type: type, voucher_date: '2027-01-10', narration: `${type} (Demo)`, reference: ref, party_ledger_id: LG[party], ...extra,
    lines: [{ ledger_id: LG[party], [dr]: taxable + tax }, { ledger_id: LG['Sales of Cartons (Demo)'], [cr]: taxable },
      { ledger_id: LG['Output CGST (Demo)'], [cr]: cgst }, { ledger_id: LG['Output SGST (Demo)'], [cr]: sgst }],
    taxes: [{ line_no: 2, tax_kind: 'gst', direction: 'outward', hsn_sac: '481910', description: 'Printed cartons (Demo)', taxable_value_paise: taxable, rate,
      cgst_paise: cgst, sgst_paise: sgst, igst_paise: 0, place_of_supply: '03', supply_type: supply, party_gstin: gstin ?? null }],
  };
};
const keep = (name, v) => { VCH[name] = v.id; NUM[name] = v.number; return v; };

test('the books\' January, and the link off: the view read with nothing sent, every action refused, who may, the key, another book\'s voucher', gate, async () => {
  ok(await profile('required'), 'profile');
  ok(await call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'acct'), 'seed the rules');
  for (const rule of ['IN.GST.EINV.THRESHOLD', 'IN.GST.EWB.THRESHOLD']) {
    const id = (await h.db.one(`SELECT id FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 AND status = 'proposed'`, [CI, rule])).id;
    ok(await call('POST', `/general-accounting/tax-rules/${id}/review`, { decision: 'approve' }, 'md'), rule);
  }
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (name, group, extra = {}) => {
    const r = ok(await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name }, 'acct'), name);
    const sets = Object.entries(extra);
    if (sets.length) await h.db.q(`UPDATE ga_ledgers SET ${sets.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [r.ledger.id, ...sets.map(([, v]) => v)]);
    LG[name] = r.ledger.id;
  };
  await ledger('Sales of Cartons (Demo)', 'SalesAccounts');
  await ledger('Output CGST (Demo)', 'DutiesTaxes', { tax_role: 'output_cgst' });
  await ledger('Output SGST (Demo)', 'DutiesTaxes', { tax_role: 'output_sgst' });
  await ledger('Northwind Remedies Pvt Ltd (Demo)', 'SundryDebtors', { gstin: CUST, pan: CUST.slice(2, 12), state_code: '03' });
  await ledger('Walk-in Customers (Demo)', 'SundryDebtors');
  await ledger('Office Expenses (Demo)', 'IndirectExpenses');
  const NW = 'Northwind Remedies Pvt Ltd (Demo)';
  keep('b2b', await postIt(sale({ party: NW, taxable: 10000000, ref: 'PO-8801 (Demo)' })));
  keep('erp', await postIt(sale({ party: NW, taxable: 6000000, ref: '0042/A', extra: { source_type: 'sales.invoice', source_id: 9101 } }), 'integration'));
  keep('small', await postIt(sale({ party: NW, taxable: 30000, ref: 'PO-8802 (Demo)' })));
  keep('cn', await postIt(sale({ party: NW, taxable: 1000000, type: 'credit_note', ref: 'Return (Demo)' })));
  keep('b2c', await postIt(sale({ party: 'Walk-in Customers (Demo)', taxable: 7000000, gstin: null, ref: 'CASH-9 (Demo)' })));
  for (const name of ['second', 'third', 'fourth']) keep(name, await postIt(sale({ party: NW, taxable: 8000000, ref: `PO-${name} (Demo)` })));
  keep('jv', await postIt({ voucher_type: 'journal', voucher_date: '2027-01-10', narration: 'A journal (Demo)',
    lines: [{ ledger_id: LG['Office Expenses (Demo)'], debit_paise: 50000 }, { ledger_id: LG[NW], credit_paise: 50000 }] }));
  VCH.draft = (await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, { book_id: CI, ...sale({ party: NW, taxable: 900000, ref: 'Draft (Demo)' }) }, ACT.acct))).id;
  keep('rev', await postIt(sale({ party: NW, taxable: 900000, ref: 'PO-8803 (Demo)' })));
  await tx((qc, oc) => V.gaReverseVoucher(qc, oc, VCH.rev, ACT.md, { date: '2027-01-12', reason: 'Raised twice (Demo)' }));
  VCH.dp = (await h.db.one(`INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date) VALUES ($1, 'sales', '2027-01-10') RETURNING id`, [DP])).id;

  // off: the view is read, and nothing is offered to send
  const v = ok(await call('GET', docsPath(VCH.b2b), null, 'viewer'), 'view');
  assert.deepEqual([v.voucher.id, v.voucher.number, v.voucher.doc_no, v.mode, v.linked, v.test], [VCH.b2b, NUM.b2b, NUM.b2b, 'off', false, false],
    'an invoice made here goes by its voucher number, not the buyer\'s order number in its reference');
  assert.deepEqual([v.einvoice.can_have, v.einvoice.why_not, v.einvoice.active, v.einvoice.history, v.einvoice.other_modes], [true, null, null, [], []]);
  assert.deepEqual([v.einvoice.needed.needs, v.einvoice.needed.state], [true, 'required']);
  assert.deepEqual(v.einvoice.to_fill, ['Quantity and unit price of each item (the books hold the value only)', 'Buyer address', 'Buyer place', 'Buyer PIN code']);
  assert.deepEqual(v.einvoice.items.map(i => [i.sl_no, i.hsn_sac, i.taxable_value_paise]), [[1, '481910', 10000000]], 'what details.items fills, in order');
  assert.deepEqual([v.ewaybill.can_have, v.ewaybill.needed.needs, v.ewaybill.to_fill, v.ewaybill.active], [true, true, ['Buyer place', 'Buyer PIN code'], null]);
  assert.deepEqual(v.unkept, []);
  assert.ok(v.choices.irn_cancel['2'] && v.choices.ewb_extend['99'] && v.choices.transport_modes['1'], 'the words a screen offers');
  for (const path of ['irn', 'irn/cancel', 'irn/fetch', 'ewb', 'ewb/extend', 'ewb/cancel', 'ewb/vehicle']) {
    code(await post(VCH.b2b, path, { idempotency_key: key('off') }), 409, 'GA_LINK_OFF');
    code(await post(VCH.b2b, path, { idempotency_key: key('v') }, 'viewer'), 403, 'GA_FORBIDDEN');
    code(await post(VCH.b2b, path, { idempotency_key: key('ca') }, 'ca'), 403, 'GA_FORBIDDEN');           // the advisor: compliance, no enter
    code(await post(VCH.b2b, path, { idempotency_key: key('md') }, 'md'), 409, 'GA_LINK_OFF');            // an approver enters
  }
  for (const path of ['irn', 'irn/cancel', 'ewb', 'ewb/extend', 'ewb/cancel', 'ewb/vehicle']) {
    assert.equal(code(await post(VCH.b2b, path, {}), 400, 'GA_BAD_INPUT').field, 'idempotency_key', `${path} asks for its key`);
  }
  code(await post(VCH.b2b, 'irn/fetch', {}), 409, 'GA_LINK_OFF');           // a fetch goes with or without a key
  assert.equal(code(await post(VCH.b2b, 'irn', { idempotency_key: 'bad key!' }), 400, 'GA_BAD_INPUT').field, 'idempotency_key');
  // another book's voucher, and one that is no voucher at all, find nothing; another book's path is refused
  code(await call('GET', docsPath(VCH.dp), null, 'viewer'), 404, 'GA_NOT_FOUND');
  code(await post(VCH.dp, 'irn', { idempotency_key: key('dp') }), 404, 'GA_NOT_FOUND');
  code(await call('GET', docsPath('abc'), null, 'viewer'), 404, 'GA_NOT_FOUND');
  code(await call('GET', `/general-accounting/books/${DP}/gst-link/vouchers/${VCH.dp}/docs`, null, 'viewer'), 403, 'GA_FORBIDDEN');
  ok(await call('GET', docsPath(VCH.b2b), null, 'ca'), 'the advisor reads it');
  assert.equal(await requests(), 0, 'nothing was called, nothing logged');
});

// ── Test mode ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('test mode, with the IRP\'s and the e-way bill system\'s API users; which vouchers get what, refused plainly before anything is sent', gate, async () => {
  ok(await call('PUT', `/general-accounting/books/${CI}/gst-link/mode`, { mode: 'test' }, 'md'), 'test mode');
  for (const system of ['irp', 'ewb']) assert.equal((await connect(system, 0)).login.state, 'connected', system);
  const before = await requests();
  const jv = code(await post(VCH.jv, 'irn', { idempotency_key: key('jv') }), 409, 'GA_GST_DOC_KIND');
  assert.match(jv.error, /sales invoice, a credit note or a debit note/);
  code(await post(VCH.jv, 'ewb', { idempotency_key: key('jv'), transport: ROAD }), 409, 'GA_GST_DOC_KIND');
  assert.match(code(await post(VCH.cn, 'ewb', { idempotency_key: key('cn'), transport: ROAD }), 409, 'GA_GST_DOC_KIND').error, /sales invoice/,
    'a credit note gets an IRN, never an e-way bill');
  code(await post(VCH.draft, 'irn', { idempotency_key: key('draft') }), 409, 'GA_NOT_POSTED');
  code(await post(VCH.rev, 'irn', { idempotency_key: key('rev') }), 409, 'GA_ALREADY_REVERSED');
  code(await post(VCH.rev, 'ewb', { idempotency_key: key('rev'), transport: ROAD }), 409, 'GA_ALREADY_REVERSED');
  assert.equal(await requests(), before, 'refused before anything was sent or logged');
  const jvView = ok(await call('GET', docsPath(VCH.jv), null, 'viewer'), 'jv');
  assert.deepEqual([jvView.einvoice.can_have, jvView.ewaybill.can_have, jvView.mode, jvView.test], [false, false, 'test', true]);
  assert.match(jvView.einvoice.why_not, /sales invoice/);
  const cnView = ok(await call('GET', docsPath(VCH.cn), null, 'viewer'), 'cn');
  assert.deepEqual([cnView.einvoice.can_have, cnView.ewaybill.can_have], [true, false]);
  assert.match(ok(await call('GET', docsPath(VCH.rev), null, 'viewer'), 'rev').einvoice.why_not, /reversed/);
});

test('the document number the IRP takes: the ERP\'s 0042/A is refused before any call, with the rule and the number; the view lists it among what is missing', gate, async () => {
  const before = await requests();
  const r = code(await post(VCH.erp, 'irn', { idempotency_key: key('erp'), details: DETAILS }), 409, 'GA_GST_DOC_NO');
  assert.match(r.error, /0042\/A/);
  assert.match(r.error, /16 characters/);
  assert.equal(r.doc_no, '0042/A');
  assert.equal(await requests(), before);
  const v = ok(await call('GET', docsPath(VCH.erp), null, 'viewer'), 'view');
  assert.equal(v.voucher.doc_no, '0042/A', 'the ERP\'s own invoice number, as issued');
  assert.match(v.einvoice.to_fill[0], /0042\/A/);
  assert.deepEqual(v.ewaybill.to_fill, ['Buyer place', 'Buyer PIN code'], 'the e-way bill system takes a number starting with 0');
});

test('what is missing refuses an IRN, saying it; the details fill it; the IRN made in test mode, labelled TEST; its key answers it; one active a voucher and mode', gate, async () => {
  const before = await requests();
  const missing = code(await post(VCH.b2b, 'irn', { idempotency_key: key('b2b') }), 409, 'GA_GST_DOC_MISSING');
  assert.deepEqual(missing.missing, ['Quantity and unit price of each item (the books hold the value only)', 'Buyer address', 'Buyer place', 'Buyer PIN code']);
  assert.match(missing.error, /Buyer PIN code/);
  assert.equal(code(await post(VCH.b2b, 'irn', { idempotency_key: key('b2b'), details: { buyer: { pin: '1' } } }), 400, 'GA_BAD_INPUT').field, 'details.buyer.address');
  assert.equal(await requests(), before, 'nothing sent');
  const k = key('b2b');
  const made = await as('gaIrnGenerate', { voucher_id: VCH.b2b, idempotency_key: k, details: DETAILS }, 0);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const e = made.body.einvoice;
  assert.equal(e.irn, S.gaStandinIrn(BOOK_GSTIN, '2026-27', 'INV', NUM.b2b), 'the stand-in\'s IRN of this invoice, by its number as issued');
  assert.notEqual(e.irn, S.gaIrpIrn(BOOK_GSTIN, '2026-27', 'INV', NUM.b2b), 'never the real IRN of the same invoice');
  assert.deepEqual([e.mode, e.test, e.status, e.ack_date, e.can_cancel], ['test', true, 'active', '2027-01-15', true]);
  assert.match(e.ack_no, /^[0-9]{15}$/);
  assert.match(e.signed_qr, /\./);
  assert.deepEqual([made.body.test, made.body.request.operation, made.body.request.mode, made.body.warnings, made.body.duplicate], [true, 'irnGenerate', 'test', [], false]);
  const row = await h.db.one('SELECT mode, status, request_id, voucher_id FROM ga_einvoices WHERE irn = $1', [e.irn]);
  assert.deepEqual([row.mode, row.status, row.request_id, row.voucher_id], ['test', 'active', made.body.request.id, VCH.b2b]);
  const sent = (await h.db.one('SELECT payload, subject FROM ga_gst_requests WHERE id = $1', [made.body.request.id]));
  assert.deepEqual([sent.payload.einvoice.DocDtls.No, sent.payload.einvoice.BuyerDtls.Pin, sent.payload.einvoice.ItemList[0].Qty], [NUM.b2b, 160017, 25000]);
  assert.equal(sent.subject, NUM.b2b, 'the log lists it by the voucher');
  assert.deepEqual((await h.db.q(`SELECT action, source FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_einvoice' AND entity_id = (SELECT id FROM ga_einvoices WHERE irn = $2)`,
    [CI, e.irn])).map(a => [a.action, a.source]), [['generate', 'integration']]);
  // the same key (a double click): the first answer, nothing sent again
  const n = await requests();
  const again = await as('gaIrnGenerate', { voucher_id: VCH.b2b, idempotency_key: k }, 60000);
  assert.deepEqual([again.status, again.body.einvoice.irn, again.body.request.id, again.body.replayed], [200, e.irn, made.body.request.id, true]);
  assert.equal(await requests(), n);
  // a new key: one active IRN a voucher in a mode, refused before anything is sent
  const twice = await as('gaIrnGenerate', { voucher_id: VCH.b2b, idempotency_key: key('b2b'), details: DETAILS }, 60000);
  assert.deepEqual([twice.status, twice.body.code, twice.body.einvoice?.irn], [409, 'GA_EXISTS', e.irn]);
  assert.equal(await requests(), n);
  const v = await view(VCH.b2b, H);
  assert.deepEqual([v.einvoice.active.irn, v.einvoice.history.map(x => x.irn), v.einvoice.active.can_cancel], [e.irn, [e.irn], true]);
});

test('warn, don\'t refuse: an IRN while e-invoicing is not shown as required, and an e-way bill under the value threshold, go ahead with the warning', gate, async () => {
  ok(await profile('not_required'), 'not required');
  const cn = await as('gaIrnGenerate', { voucher_id: VCH.cn, idempotency_key: key('cn'), details: DETAILS }, 0);
  assert.equal(cn.status, 200, JSON.stringify(cn.body));
  assert.equal(cn.body.warnings.length, 1);
  assert.match(cn.body.warnings[0], /not shown as required/);
  assert.equal(cn.body.einvoice.irn, S.gaStandinIrn(BOOK_GSTIN, '2026-27', 'CRN', NUM.cn), 'a credit note is a CRN');
  ok(await profile('required'), 'required again');
  const small = await as('gaEwbGenerate', { voucher_id: VCH.small, idempotency_key: key('small'), transport: { mode: 'road', distance_km: 40, vehicle_no: 'PB10AB7777' },
    details: DETAILS }, 0);
  assert.equal(small.status, 200, JSON.stringify(small.body));
  assert.match(small.body.warnings[0], /not needed/);
  assert.match(small.body.ewaybill.ewb_no, /^[0-9]{12}$/);
  // a sale to a buyer with no GSTIN: no IRN (the IRP takes registered buyers, exports and SEZ supplies), said as what is missing
  const b2c = code(await post(VCH.b2c, 'irn', { idempotency_key: key('b2c'), details: DETAILS }), 409, 'GA_GST_DOC_MISSING');
  assert.match(b2c.missing[0], /^Buyer GSTIN/);
});

test('the IRP\'s duplicate (2150) is answered with the existing IRN and kept as the voucher\'s; an IRN not kept is kept by its key from the stored answer, once', gate, async () => {
  // the IRP makes the IRN; General Accounting cannot keep it (a fault on the table): GA_NOT_KEPT, the request logged with what the IRP said
  const k1 = key('third');
  await h.db.q(fault('ga_einvoices'));
  let lost;
  try { lost = await as('gaIrnGenerate', { voucher_id: VCH.third, idempotency_key: k1, details: DETAILS }, 0); } finally { await h.db.q(unfault('ga_einvoices')); }
  assert.deepEqual([lost.status, lost.body.code], [409, 'GA_NOT_KEPT'], JSON.stringify(lost.body));
  const A = await h.db.one('SELECT id, status, error_code, reference FROM ga_gst_requests WHERE id = $1', [lost.body.request_id]);
  assert.deepEqual([A.status, A.error_code, A.reference], ['accepted', 'GA_NOT_KEPT', S.gaStandinIrn(BOOK_GSTIN, '2026-27', 'INV', NUM.third)]);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_einvoices WHERE voucher_id = $1', [VCH.third]), 0);
  assert.deepEqual((await view(VCH.third, H)).unkept.map(u => [u.request_id, u.operation, u.retry_key, u.test]), [[A.id, 'irnGenerate', k1, true]],
    'the view says what the IRP did that General Accounting has not kept, and the key that keeps it');
  // asked again with a new key: the IRP's duplicate, answered with the IRN it already had, which becomes the voucher's
  const dup = await as('gaIrnGenerate', { voucher_id: VCH.third, idempotency_key: key('third'), details: DETAILS }, 2 * H);
  assert.equal(dup.status, 200, JSON.stringify(dup.body));
  assert.deepEqual([dup.body.duplicate, dup.body.einvoice.irn, dup.body.einvoice.mode, dup.body.request.status], [true, A.reference, 'test', 'rejected']);
  assert.match(dup.body.message, /already/);
  const B = await h.db.one('SELECT error_code, portal_code FROM ga_gst_requests WHERE id = $1', [dup.body.request.id]);
  assert.deepEqual([B.error_code, B.portal_code], ['GSP_DUPLICATE_IRN', '2150'], 'the log says what the IRP answered');
  assert.deepEqual((await view(VCH.third, 3 * H)).unkept, [], 'what the IRP did is kept now');
  assert.equal((await view(VCH.third, 3 * H)).einvoice.active.irn, A.reference);
  // the first key replayed: answered from what was kept, nothing written twice, the IRP not asked
  const n = await requests();
  const audits = await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_einvoice'`, [CI]);
  const replay = await as('gaIrnGenerate', { voucher_id: VCH.third, idempotency_key: k1 }, 3 * H);
  assert.deepEqual([replay.status, replay.body.einvoice?.irn, replay.body.replayed], [200, A.reference, true]);
  assert.equal(await requests(), n);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_einvoice'`, [CI]), audits, 'nothing kept twice');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_einvoices WHERE voucher_id = $1', [VCH.third]), 1);
  // an IRN not kept, kept by the same key, from the stored answer — never by asking the IRP again
  const k3 = key('fourth');
  await h.db.q(fault('ga_einvoices'));
  let lost4;
  try { lost4 = await as('gaIrnGenerate', { voucher_id: VCH.fourth, idempotency_key: k3, details: DETAILS }, 0); } finally { await h.db.q(unfault('ga_einvoices')); }
  assert.equal(lost4.body.code, 'GA_NOT_KEPT');
  const m = await requests();
  const kept = await as('gaIrnGenerate', { voucher_id: VCH.fourth, idempotency_key: k3 }, H);
  assert.deepEqual([kept.status, kept.body.replayed, kept.body.einvoice?.request_id], [200, true, lost4.body.request_id]);
  assert.equal(await requests(), m, 'the IRP was not asked again');
  const fetched = await as('gaIrnGet', { voucher_id: VCH.fourth }, H);
  assert.deepEqual([fetched.status, fetched.body.irp?.irn, fetched.body.irp?.status, fetched.body.einvoice?.irn, fetched.body.filled], [200, kept.body.einvoice.irn, 'ACT',
    kept.body.einvoice.irn, []], 'the IRP\'s copy, and nothing General Accounting lacked');
  await as('gaIrnGenerate', { voucher_id: VCH.fourth, idempotency_key: k3 }, H);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_einvoice' AND action = 'generate' AND entity_id IN
    (SELECT id FROM ga_einvoices WHERE voucher_id = $2)`, [CI, VCH.fourth]), 1, 'kept once');
});

test('an IRN is cancelled within 24 hours of its acknowledgement and never after, also once the stand-in has restarted; the IRP gives no new IRN for the same number', gate, async () => {
  const irn = (await view(VCH.b2b, H)).einvoice.active.irn;
  await connect('irp', 22 * H);                                     // a session of that moment: one lasts six hours
  code(await post(VCH.b2b, 'irn/cancel', { idempotency_key: key('c'), reason_code: '9', remark: 'x' }), 400, 'GA_BAD_INPUT');
  assert.equal(code(await post(VCH.b2b, 'irn/cancel', { idempotency_key: key('c'), reason_code: '2' }), 400, 'GA_BAD_INPUT').field, 'remark');
  const gone = await as('gaIrnCancel', { voucher_id: VCH.b2b, reason_code: '2', remark: 'Data entry mistake (Demo)', idempotency_key: key('c') }, 23 * H);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual([gone.body.einvoice.irn, gone.body.einvoice.status, gone.body.einvoice.can_cancel, gone.body.test], [irn, 'cancelled', false, true]);
  assert.match(gone.body.einvoice.cancel_reason, /^2 Data entry mistake: Data entry mistake \(Demo\)$/);
  const v = await view(VCH.b2b, 23 * H);
  assert.deepEqual([v.einvoice.active, v.einvoice.history.map(x => x.status)], [null, ['cancelled']]);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'gst_einvoice' AND action = 'cancel' AND book_id = $1`, [CI]), 1);
  code(await post(VCH.b2b, 'irn/cancel', { idempotency_key: key('c'), reason_code: '2', remark: 'again' }), 404, 'GA_NOT_FOUND');
  const anew = await as('gaIrnGenerate', { voucher_id: VCH.b2b, idempotency_key: key('b2b'), details: DETAILS }, 23 * H);
  assert.deepEqual([anew.status, anew.body.code, anew.body.gsp_code], [409, 'GA_GSP_REFUSED', 'GSP_IRN_CANCELLED']);
  // the second invoice's IRN, made at noon: past its 24 hours the IRP refuses, and the IRN stays active
  const second = await as('gaIrnGenerate', { voucher_id: VCH.second, idempotency_key: key('s'), details: DETAILS }, 0);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((await view(VCH.second, 23 * H)).einvoice.active.can_cancel, true);
  assert.equal((await view(VCH.second, 25 * H)).einvoice.active.can_cancel, false, 'the view says so first');
  const late = await as('gaIrnCancel', { voucher_id: VCH.second, reason_code: '1', remark: 'Late (Demo)', idempotency_key: key('s') }, 25 * H);
  assert.deepEqual([late.status, late.body.code, late.body.gsp_code, late.body.test], [409, 'GA_GSP_REFUSED', 'GSP_CANCEL_WINDOW', true]);
  assert.equal((await view(VCH.second, 25 * H)).einvoice.active.status, 'active');
  // the stand-in restarts and forgets the IRN: General Accounting hands it the acknowledgement, and the window holds as before
  S.gaStandinReset();
  const after = await as('gaIrnCancel', { voucher_id: VCH.second, reason_code: '1', remark: 'Raised twice (Demo)', idempotency_key: key('s') }, 2 * H);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.einvoice.status, 'cancelled');
});

// ── e-Way bills ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('an e-way bill: asked for its transport and what the books do not hold; made in test mode, valid by distance; read as expired past its last day, with nothing written', gate, async () => {
  await connect('ewb', 0);
  const before = await requests();
  assert.equal(code(await post(VCH.b2b, 'ewb', { idempotency_key: key('e') }), 400, 'GA_BAD_INPUT').field, 'transport');
  assert.equal(code(await post(VCH.b2b, 'ewb', { idempotency_key: key('e'), transport: { mode: 'road', distance_km: 450 } }), 400, 'GA_BAD_INPUT').field, 'transport.vehicle_no');
  assert.deepEqual(code(await post(VCH.b2b, 'ewb', { idempotency_key: key('e'), transport: ROAD }), 409, 'GA_GST_DOC_MISSING').missing, ['Buyer place', 'Buyer PIN code']);
  assert.equal(await requests(), before, 'nothing sent');
  const k = key('e');
  const made = await as('gaEwbGenerate', { voucher_id: VCH.b2b, idempotency_key: k, transport: ROAD, details: DETAILS }, 0);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const w = made.body.ewaybill;
  assert.match(w.ewb_no, /^[0-9]{12}$/);
  assert.deepEqual([w.ewb_date, w.valid_upto, w.state, w.test, w.mode, made.body.warnings], ['2027-01-15', '2027-01-18', 'active', true, 'test', []],
    'three days for 450 km from the day it is made');
  assert.deepEqual([w.transport.mode, w.transport.distance_km, w.transport.vehicle_no], ['1', 450, 'PB10AB1234']);
  const handed = (await h.db.one('SELECT payload FROM ga_gst_requests WHERE id = $1', [made.body.request.id])).payload;
  assert.deepEqual([handed.ewb.docNo, handed.ewb.toPincode, handed.ewb.transDistance, handed.ewb.vehicleNo], [NUM.b2b, 160017, '450', 'PB10AB1234']);
  assert.equal(handed.last_no, (await h.db.one(`SELECT ewb_no FROM ga_ewaybills WHERE voucher_id = $1`, [VCH.small])).ewb_no,
    'the last number the book holds, so a restarted stand-in never gives it again');
  assert.ok(w.ewb_no > handed.last_no);
  const again = await as('gaEwbGenerate', { voucher_id: VCH.b2b, idempotency_key: k }, 60000);
  assert.deepEqual([again.body.ewaybill.ewb_no, again.body.replayed], [w.ewb_no, true]);
  const twice = await as('gaEwbGenerate', { voucher_id: VCH.b2b, idempotency_key: key('e'), transport: ROAD, details: DETAILS }, 60000);
  assert.deepEqual([twice.status, twice.body.code], [409, 'GA_EXISTS'], 'one active e-way bill a voucher in a mode');
  // past the end of its last day (IST) it reads as expired; the row is not touched
  const lapse = new Date('2027-01-18T23:59:59+05:30').getTime() - T0.getTime();
  assert.equal((await view(VCH.b2b, lapse - 1000)).ewaybill.active.state, 'active');
  const expired = (await view(VCH.b2b, lapse + 1000)).ewaybill.active;
  assert.deepEqual([expired.state, expired.status, expired.can_extend, expired.can_change_vehicle], ['expired', 'active', true, false]);
  assert.equal((await h.db.one('SELECT status FROM ga_ewaybills WHERE ewb_no = $1', [w.ewb_no])).status, 'active', 'a read writes nothing');
});

test('an e-way bill\'s vehicle changed while it runs; extended near its lapse; cancelled within 24 hours and never after; each change kept once', gate, async () => {
  const w = (await view(VCH.b2b, H)).ewaybill.active;
  const moved = await as('gaEwbUpdateVehicle', { voucher_id: VCH.b2b, vehicle_no: 'PB 10 CD 5678', from_place: 'Mohali', reason_code: '1', remark: 'Break down (Demo)',
    idempotency_key: key('veh') }, 2 * H);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.ewaybill.transport.vehicle_no, 'PB10CD5678');
  assert.equal(code(await post(VCH.b2b, 'ewb/vehicle', { idempotency_key: key('veh'), vehicle_no: 'PB10CD5678', from_place: 'Mohali', reason_code: '7', remark: 'x' }), 400,
    'GA_BAD_INPUT').field, 'reason_code');
  // extended from 8 hours before it lapses: a day for the 120 km left, from the day it is extended
  const lapse = new Date('2027-01-18T23:59:59+05:30').getTime() - T0.getTime();
  await connect('ewb', lapse - 3 * H);
  const ke = key('ext');
  const early = await as('gaEwbExtend', { voucher_id: VCH.b2b, remaining_km: 120, reason_code: '99', remark: 'Held up (Demo)', from_place: 'Ambala', idempotency_key: key('ext') },
    lapse - 9 * H);
  assert.deepEqual([early.status, early.body.gsp_code], [409, 'GSP_EXTEND_WINDOW'], 'too early: the system refuses');
  const ext = await as('gaEwbExtend', { voucher_id: VCH.b2b, remaining_km: 120, reason_code: '99', remark: 'Held up (Demo)', from_place: 'Ambala', idempotency_key: ke }, lapse - 2 * H);
  assert.equal(ext.status, 200, JSON.stringify(ext.body));
  assert.equal(ext.body.ewaybill.valid_upto, '2027-01-19');
  await as('gaEwbExtend', { voucher_id: VCH.b2b, idempotency_key: ke }, lapse - H);
  const extAudits = await h.db.q(`SELECT action, reason FROM ga_audit_log WHERE entity = 'gst_ewaybill' AND entity_id = (SELECT id FROM ga_ewaybills WHERE ewb_no = $1) ORDER BY id`, [w.ewb_no]);
  assert.deepEqual(extAudits.map(a => a.action), ['generate', 'vehicle', 'extend'], 'the extension kept once, however often its key is sent');
  assert.match(extAudits[2].reason, /Held up \(Demo\)/);
  // cancelled within its 24 hours; past them refused, the bill left as it is
  const late = await as('gaEwbCancel', { voucher_id: VCH.b2b, reason_code: '2', remark: 'Order cancelled (Demo)', idempotency_key: key('ec') }, 25 * H);
  assert.deepEqual([late.status, late.body.gsp_code], [409, 'GSP_CANCEL_WINDOW']);
  assert.equal((await view(VCH.b2b, 25 * H)).ewaybill.active.status, 'active');
  const erp = await as('gaEwbGenerate', { voucher_id: VCH.erp, idempotency_key: key('erp'), transport: ROAD, details: DETAILS }, 0);
  assert.equal(erp.status, 200, JSON.stringify(erp.body));
  assert.equal(erp.body.ewaybill.ewb_no > w.ewb_no, true, 'the next number');
  const cancelled = await as('gaEwbCancel', { voucher_id: VCH.erp, reason_code: '2', remark: 'Order cancelled (Demo)', idempotency_key: key('ec') }, 3 * H);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.deepEqual([cancelled.body.ewaybill.state, cancelled.body.ewaybill.cancel_reason], ['cancelled', '2 Order cancelled: Order cancelled (Demo)']);
  const ex = await as('gaEwbExtend', { voucher_id: VCH.erp, remaining_km: 10, reason_code: '99', remark: 'x', from_place: 'x', idempotency_key: key('ext') }, 4 * H);
  assert.deepEqual([ex.status, ex.body.code], [404, 'GA_NOT_FOUND'], 'a cancelled e-way bill is changed no more');
  // the stand-in restarts and its counter starts again: General Accounting hands it the last number the book holds, so none is given twice
  S.gaStandinReset();
  const held = (await h.db.one(`SELECT max(ewb_no) AS n FROM ga_ewaybills WHERE book_id = $1 AND mode = 'test'`, [CI])).n;
  const next = await as('gaEwbGenerate', { voucher_id: VCH.second, idempotency_key: key('e2'), transport: ROAD, details: DETAILS }, 5 * H);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.ok(next.body.ewaybill.ewb_no > held, `${next.body.ewaybill.ewb_no} after ${held}`);
});

// ── Fed from the document, and the two IRN guards (plan 2026-11-23-ga-own-invoicing Task 14; design §8.11, §8.13) ─────────

const NW = 'Northwind Remedies Pvt Ltd (Demo)';
const BILL_TO = { name: NW, line1: 'Plot 4, Demo Estate', line2: 'Phase 1', place: 'Mohali', pin: '160055', state_code: '03', gstin: CUST };
// A sales invoice keyed on the bill form, with its rows: one goods line of 20,000 at ₹2.50, to the bill-to above.
const rowsInvoice = async tag => {
  const form = { party_ledger_id: LG[NW], date: '2027-01-11', bill_to: BILL_TO,
    lines: [{ ledger_id: LG['Sales of Cartons (Demo)'], description: `Printed carton ${tag} (Demo)`, hsn_sac: '48192090', qty: '20000', unit: 'NOS', uqc: 'NOS', rate: '2.50' }] };
  const made = ok(await call('POST', '/general-accounting/arap/entries', { book_id: CI, kind: 'sales_invoice', form, client_key: crypto.randomUUID() }, 'acct'), `entry ${tag}`);
  const sent = ok(await call('POST', `/general-accounting/vouchers/${made.voucher.id}/submit`, null, 'acct'), 'submit').voucher;
  return sent.status === 'posted' ? sent : ok(await call('POST', `/general-accounting/vouchers/${made.voucher.id}/approve`, null, 'md'), 'approve').voucher;
};
// The IRP's stand-in asked directly, as another system would have asked it under this book's GSTIN.
const irpDirect = async einvoice => {
  const s = await S.standin.authenticate({ mode: 'test', gstin: BOOK_GSTIN, login: null, now: T0 }, { system: 'irp', username: 'demo_other', password: 'Fictional#Other1' });
  const ctx = { mode: 'test', gstin: BOOK_GSTIN, now: T0, login: { id: 99, username: 'demo_other', token: s.token, expires_at: s.expires_at, secret: () => null } };
  return S.standin.irnGenerate(ctx, { einvoice: { Version: '1.1', SellerDtls: { Gstin: BOOK_GSTIN }, ItemList: [{ HsnCd: '481910' }], ...einvoice } });
};
const duplicateWhy = async voucherId => (await h.db.one(
  `SELECT a.reason FROM ga_audit_log a JOIN ga_einvoices e ON e.id = a.entity_id WHERE a.entity = 'gst_einvoice' AND a.action = 'duplicate' AND e.voucher_id = $1`,
  [voucherId])).reason;

test('an invoice with rows gets its IRN with no details sent, its buyer address and quantities from the document', gate, async () => {
  for (const system of ['irp', 'ewb']) assert.equal((await connect(system, 0)).login.state, 'connected', system);
  await h.db.q(`INSERT INTO ga_tax_rules (book_id, area, rule_key, version, title, params, applicability, effective_from, status, reviewed_by_id, reviewed_by)
                VALUES ($1, 'gst_rate', 'IN.GST.RATE.4819.T14', 1, 'GST on 4819 (test)', $2::jsonb, 'test', '2025-04-01', 'active', $3, 'Test MD')`,
    [CI, JSON.stringify({ hsn_prefixes: ['4819'], rate: 5 }), h.users.md.id]);
  keep('rows', await rowsInvoice('rows'));
  const v = await view(VCH.rows, 0);
  assert.deepEqual(v.einvoice.to_fill, [], 'the document holds what the IRP needs');
  assert.deepEqual(v.ewaybill.to_fill, [], 'and the e-way bill system');
  assert.deepEqual([v.document.details.bill_to.place, v.document.details.bill_to.pin], ['Mohali', '160055'], 'the e-way bill dialog prefills from it');
  assert.equal((await view(VCH.b2b, 0)).document.details, null, 'a voucher with no rows has none');
  const before = await requests();
  const r = await as('gaIrnGenerate', { voucher_id: VCH.rows, idempotency_key: key('rows') }, 0);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await requests(), before + 1);
  const sent = (await h.db.one('SELECT payload FROM ga_gst_requests WHERE id = $1', [r.body.request.id])).payload.einvoice;
  assert.deepEqual([sent.BuyerDtls.Gstin, sent.BuyerDtls.Addr1, sent.BuyerDtls.Loc, sent.BuyerDtls.Pin], [CUST, 'Plot 4, Demo Estate, Phase 1', 'Mohali', 160055]);
  assert.deepEqual(sent.ItemList.map(i => [i.Qty, i.Unit, i.UnitPrice, i.TotAmt]), [[20000, 'NOS', 2.5, 50000]]);
  assert.equal(sent.ShipDtls, undefined, 'the ship-to is the bill-to');
});

test('an imported voucher is refused GA_GST_DOC_IMPORTED and no request is logged', gate, async () => {
  const imported = keep('tally', await postIt(sale({ party: NW, taxable: 500000, ref: 'TALLY/77 (Demo)', extra: { source_type: 'tally', source_key: 'T14-GUID-77' } }), 'import'));
  assert.equal(imported.status, 'posted');
  const before = await requests();
  const irn = code(await post(VCH.tally, 'irn', { idempotency_key: key('tally'), details: DETAILS }), 409, 'GA_GST_DOC_IMPORTED');
  assert.equal(irn.error, 'An IRN is got for a posted sales invoice, a credit note or a debit note: this voucher was imported from Tally, which made its IRN or '
    + 'chose not to. A second request would put a second document on the GST portal.');
  code(await post(VCH.tally, 'ewb', { idempotency_key: key('tally'), transport: ROAD, details: DETAILS }), 409, 'GA_GST_DOC_IMPORTED');
  assert.equal(await requests(), before, 'nothing sent, nothing logged');
  const iv = await view(VCH.tally, 0);
  assert.deepEqual([iv.einvoice.can_have, iv.ewaybill.can_have], [false, false]);
  assert.match(iv.einvoice.why_not, /imported from Tally/);
  assert.match(iv.ewaybill.why_not, /which made its e-way bill or chose not to/);
});

test('a 2150 for a number another document used keeps nothing (409 GA_IRN_NUMBER_USED)', gate, async () => {
  keep('used', await postIt(sale({ party: NW, taxable: 4000000, ref: 'PO-used (Demo)' })));
  const other = await irpDirect({ DocDtls: { Typ: 'INV', No: NUM.used, Dt: '10/01/2027' }, BuyerDtls: { Gstin: gstinOf('03', 'AAACQ5555Q') }, ValDtls: { TotInvVal: 999 } });
  const k = key('used');
  const r = await as('gaIrnGenerate', { voucher_id: VCH.used, idempotency_key: k, details: DETAILS }, 0);
  assert.deepEqual([r.status, r.body.code], [409, 'GA_IRN_NUMBER_USED'], JSON.stringify(r.body));
  assert.equal(r.body.error, `The IRP already has an IRN for ${NUM.used} (${other.irn.slice(0, 12)}…), and General Accounting can't tell it is this invoice's, so `
    + 'nothing is kept. If this invoice was e-invoiced elsewhere, record it there; if another document took this number, the numbering must be put right.');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_einvoices WHERE voucher_id = $1', [VCH.used]), 0);
  const logged = await h.db.one('SELECT status, error_code, portal_code FROM ga_gst_requests WHERE id = $1', [r.body.request_id]);
  assert.deepEqual([logged.status, logged.error_code, logged.portal_code], ['rejected', 'GSP_DUPLICATE_IRN', '2150'], 'the log says what the IRP answered');
  const again = await as('gaIrnGenerate', { voucher_id: VCH.used, idempotency_key: k }, H);
  assert.deepEqual([again.status, again.body.code], [409, 'GA_IRN_NUMBER_USED'], 'its key answers the same');
});

test('a 2150 matching this invoice\'s date, buyer and total keeps the IRN', gate, async () => {
  keep('same', await postIt(sale({ party: NW, taxable: 3000000, ref: 'PO-same (Demo)' })));
  const theirs = await irpDirect({ DocDtls: { Typ: 'INV', No: NUM.same, Dt: '10/01/2027' }, BuyerDtls: { Gstin: CUST }, ValDtls: { TotInvVal: 31500 } });
  const r = await as('gaIrnGenerate', { voucher_id: VCH.same, idempotency_key: key('same'), details: DETAILS }, 0);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.duplicate, r.body.einvoice.irn], [true, theirs.irn]);
  assert.match(await duplicateWhy(VCH.same), /the IRP's record of it carries this invoice's date, buyer GSTIN and value/);
});

test('a 2150 after this voucher\'s own lost answer keeps it', gate, async () => {
  keep('lost', await postIt(sale({ party: NW, taxable: 2000000, ref: 'PO-lost (Demo)' })));
  await h.db.q(fault('ga_einvoices'));
  let first;
  try { first = await as('gaIrnGenerate', { voucher_id: VCH.lost, idempotency_key: key('lost'), details: DETAILS }, 0); } finally { await h.db.q(unfault('ga_einvoices')); }
  assert.equal(first.body.code, 'GA_NOT_KEPT');
  const again = await as('gaIrnGenerate', { voucher_id: VCH.lost, idempotency_key: key('lost'), details: DETAILS }, H);
  assert.deepEqual([again.status, again.body.duplicate, again.body.einvoice?.irn], [200, true, S.gaStandinIrn(BOOK_GSTIN, '2026-27', 'INV', NUM.lost)], JSON.stringify(again.body));
  assert.match(await duplicateWhy(VCH.lost), /General Accounting's own earlier request for it had lost its answer/);
});

test('an e-way bill vehicle change writes a dispatch update', gate, async () => {
  const made = await as('gaEwbGenerate', { voucher_id: VCH.rows, idempotency_key: key('rows-ewb'), transport: ROAD }, 0);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const k = key('rows-veh');
  const body = { voucher_id: VCH.rows, vehicle_no: 'PB 65 AB 0001', from_place: 'Mohali', reason_code: '1', remark: 'Break down (Demo)', idempotency_key: k };
  const moved = await as('gaEwbUpdateVehicle', body, H);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const updates = () => h.db.q('SELECT changes, before, reason, source, created_by FROM ga_arap_detail_updates WHERE voucher_id = $1 ORDER BY id', [VCH.rows]);
  assert.deepEqual((await updates()).map(u => [u.changes, u.before, u.reason, u.source]),
    [[{ vehicle_no: 'PB65AB0001' }, { vehicle_no: null }, 'Vehicle changed on the e-way bill', 'ewb']]);
  assert.equal((await view(VCH.rows, H)).document.details.vehicle_no, 'PB65AB0001', 'the print and the e-way bill agree');
  await as('gaEwbUpdateVehicle', body, 2 * H);
  assert.equal((await updates()).length, 1, 'its key keeps nothing twice');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_arap_detail_updates WHERE voucher_id = $1', [VCH.b2b]), 0, 'a voucher with no details row gets none');
});

// ── Test apart from live ────────────────────────────────────────────────────────────────────────────────────────────

test('test rows never stand in the live slot: the database\'s own keys refuse it; in live a voucher\'s test IRN is kept apart and a live one stands beside it', gate, async () => {
  const testIrn = await h.db.one(`SELECT id, request_id FROM ga_einvoices WHERE voucher_id = $1 AND mode = 'test' AND status = 'active'`, [VCH.cn]);
  const testEwb = await h.db.one(`SELECT id, request_id FROM ga_ewaybills WHERE voucher_id = $1 AND mode = 'test' AND status = 'active'`, [VCH.small]);
  for (const [why, write] of [
    ['a test IRN moved to live', qc => qc(`UPDATE ga_einvoices SET mode = 'live' WHERE id = $1`, [testIrn.id])],
    ['a live IRN made of a test request', qc => qc(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, request_id) VALUES ($1, $2, 'live', $3, $4)`,
      [CI, VCH.cn, 'f'.repeat(64), testIrn.request_id])],
    ['a test e-way bill moved to live', qc => qc(`UPDATE ga_ewaybills SET mode = 'live' WHERE id = $1`, [testEwb.id])],
    ['a live e-way bill made of a test request', qc => qc(`INSERT INTO ga_ewaybills (book_id, voucher_id, mode, ewb_no, request_id) VALUES ($1, $2, 'live', '123456789012', $3)`,
      [CI, VCH.small, testEwb.request_id])],
  ]) {
    const { mapped } = await refusedBy(write);
    assert.deepEqual([mapped.status, mapped.body.code], [409, 'GA_TEST_APART'], why);
  }
  // live, through a registered fake GSP
  setEnv({ ...FAKE_ENV, GA_GSP_TOKEN_KEY: KEY });
  ok(await call('PUT', `/general-accounting/books/${CI}/gst-link/mode`, { mode: 'live', confirm: 'GO LIVE CI' }, 'md'), 'live');
  ok(await call('POST', `/general-accounting/books/${CI}/gst-link/logins`, { system: 'irp', username: 'demo_irp', password: IRP_PASSWORD }, 'acct'), 'live irp');
  const v = ok(await call('GET', docsPath(VCH.cn), null, 'viewer'), 'live view');
  assert.deepEqual([v.mode, v.live, v.test, v.einvoice.active, v.einvoice.other_modes.map(x => [x.mode, x.test, x.status])], ['live', true, false, null, [['test', true, 'active']]],
    'the test IRN is kept, labelled, and holds no live slot');
  const live = await as('gaIrnGenerate', { voucher_id: VCH.cn, idempotency_key: key('live'), details: DETAILS }, 0);
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.deepEqual([live.body.test, live.body.einvoice.mode, live.body.einvoice.test, live.body.request.provider], [false, 'live', false, 'fakegsp']);
  assert.deepEqual((await h.db.q(`SELECT mode FROM ga_einvoices WHERE voucher_id = $1 AND status = 'active' ORDER BY mode`, [VCH.cn])).map(r => r.mode), ['live', 'test'],
    'one active a voucher in each mode');
  const lv = await view(VCH.cn, H);
  assert.deepEqual([lv.einvoice.active.irn, lv.einvoice.other_modes.map(x => x.mode)], [live.body.einvoice.irn, ['test']]);
  // what the stand-in alone is handed never reaches a real provider
  const cancelled = await as('gaIrnCancel', { voucher_id: VCH.cn, reason_code: '3', remark: 'Order cancelled (Demo)', idempotency_key: key('live') }, H);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const handed = seen.filter(x => x.method === 'irnCancel').pop();
  assert.deepEqual(Object.keys(handed.input).sort(), ['irn', 'reason_code', 'remark'], 'no acknowledgement handed to the GSP');
  assert.equal(handed.mode, 'live');
  assert.equal((await h.db.one(`SELECT status FROM ga_einvoices WHERE id = $1`, [testIrn.id])).status, 'active', 'the live cancel left the test IRN as it was');
  ok(await call('POST', `/general-accounting/books/${CI}/gst-link/logins`, { system: 'ewb', username: 'demo_ewb', password: EWB_PASSWORD }, 'acct'), 'live ewb');
  const lewb = await as('gaEwbGenerate', { voucher_id: VCH.fourth, idempotency_key: key('live'), transport: ROAD, details: DETAILS }, 0);
  assert.equal(lewb.status, 200, JSON.stringify(lewb.body));
  assert.equal('last_no' in seen.filter(x => x.method === 'ewbGenerate').pop().input, false, 'no counter floor handed to the GSP');
  ok(await call('PUT', `/general-accounting/books/${CI}/gst-link/mode`, { mode: 'test' }, 'md'), 'back to test');
});

// ── Last: no secret anywhere it must not be ─────────────────────────────────────────────────────────────────────────

test('no secret anywhere: not in an answer, an audit row or the request log', gate, async () => {
  const where = {
    answers: JSON.stringify(answers),
    audit: JSON.stringify(await h.db.q('SELECT before, after, reason FROM ga_audit_log WHERE book_id = $1', [CI])),
    requests: JSON.stringify(await h.db.q('SELECT payload, summary, error, reference, subject FROM ga_gst_requests WHERE book_id = $1', [CI])),
  };
  assert.ok(answers.length > 60, `non-vacuous: ${answers.length} answers read`);
  for (const [place, text] of Object.entries(where)) {
    for (const secret of [KEY, LIVE_SESSION, IRP_PASSWORD, EWB_PASSWORD, FAKE_ENV.GA_GSP_API_KEY, FAKE_ENV.GA_GSP_API_SECRET, 'fictional-base-6620']) {
      assert.ok(!text.includes(secret), `${place} holds ${secret.slice(0, 10)}…`);
    }
  }
  assert.doesNotMatch(where.requests, /"(password|token)"\s*:/);
  assert.doesNotMatch(where.answers, /"(token|password|secret_enc|token_enc)"\s*:/);
});
