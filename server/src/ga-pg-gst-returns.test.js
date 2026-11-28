// General Accounting — the GST returns through the GST portal link, on a real database (design
// docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md, plan Task 2). Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-gst-returns.test.js
//
// One boot for the file, in order: the link off (a return's state read, every action refused, who may, the key and the period); the
// books' January (an invoice made here with a buyer's order number for its reference, one the ERP made, a B2CS sale, a credit note, two
// purchases) and test mode with the GST portal login; GSTR-1 sent (the numbers as issued, the same key answered, nothing sent when nothing
// changed, the status kept as last seen), re-sent after a reversal (a D for it), filed in test (refused unsent and changed, then filed as
// sent: TEST, the compliance item untouched); GSTR-3B sent, refused while the stand-in's set-off is pending, filed once set off, a
// nil-payable month filed at once; GSTR-2B pulled in test (a test import apart, never superseding, never in the match; the database's
// guard on a mislabelled import); IMS pulled and pushed in test (nothing marked); then live, through a registered fake GSP (sends and
// pulls kept apart from test's, the books' purchases never sent, the portal's 2B superseding the file's, IMS actions marked sent, a filing
// confirmed by the GSP with its ARN, GSTR-1A listing what changed after it); the keep step failing once and a replay of the key keeping it,
// once; and, last, no secret anywhere it must not be. Between GSTR-3B and GSTR-2B, the screens' two fixes (plan Task 4) on February: after a
// restart of the stand-in, Send again (force) sends the whole return; the stand-in's set-off in test mode, audited, refused in any other mode.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h, L, S, P, E, V;
let CI, DP;
let ACT;
const LG = {};                   // ledger ids by name
const VCH = {};                  // voucher ids by name
const NUM = {};                  // voucher numbers by name
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const BOOK_GSTIN = gstinOf('03', 'AAZPD0001Q');       // invented, as every identity here
const CUST = gstinOf('03', 'AAACZ1234C');
const CUST2 = gstinOf('07', 'AADFV2222L');
const VEND = gstinOf('06', 'AABCG4321T');
const VEND2 = gstinOf('03', 'AACCV1111K');
const PAN = 'ABCPK4321L';                              // the authorised signatory's, invented
const H = 3600000;
const KEY = crypto.randomBytes(32).toString('hex');   // made for this run, never a real key
const FAKE_ENV = {
  GA_GSP_PROVIDER: 'fakegsp', GA_GSP_BASE_URL: 'https://gsp.sandbox.invalid/fictional-base-4471',
  GA_GSP_API_KEY: 'fictional-api-key-8823', GA_GSP_API_SECRET: 'fictional-api-secret-6604',
};
const LIVE_SESSION = 'fictional-live-session-2718';
const LIVE_EVC = '424242';
const answers = [];                                    // every answer the API gave: scanned for secrets at the end
const call = async (method, url, body, who) => { const r = await h.call(method, url, body, who); answers.push(r.body); return r; };
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); return r.body; };
const tx = fn => h.db.tx(fn);
const count = async (sql, params = []) => (await h.db.one(sql, params)).n;
const requests = () => count('SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1', [CI]);
const setEnv = vars => { for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
const clearEnv = () => setEnv(Object.fromEntries(['GA_GSP_PROVIDER', 'GA_GSP_BASE_URL', 'GA_GSP_API_KEY', 'GA_GSP_API_SECRET', 'GA_GSP_TOKEN_KEY'].map(k => [k, null])));
let base;
const post = (path, body = {}, who = 'acct') => call('POST', `${base}${path}`, body, who);
const linkView = (form, period, who = 'viewer') => call('GET', `${base}/${form}/${period}`, null, who);
let keys = 0;
const key = tag => `k-${tag}-${String(++keys).padStart(4, '0')}`;
const ROLLBACK = new Error('rolled back on purpose');
async function refusedBy(write) {
  let raw;
  try { await tx(async (qc, oc) => { await write(qc, oc); throw ROLLBACK; }); } catch (e) { raw = e; }
  assert.notEqual(raw, ROLLBACK, 'the write went through: nothing refused it');
  return { raw, mapped: E.gaMapDbError(raw) };
}
async function allowedThenRolledBack(write) {
  let raw;
  try { await tx(async (qc, oc) => { await write(qc, oc); throw ROLLBACK; }); } catch (e) { raw = e; }
  assert.equal(raw, ROLLBACK, `the write was refused: ${raw?.message}`);
}

// The fake GSP for live: every call answers, and what it was handed is kept, so a test can say what reached it.
const seen = [];
const fake = { name: 'fakegsp', label: 'A fake GSP (tests)' };
const faults = { onFile: null };
let liveLiability = { saved: true, pending: false, payable_paise: 0, set_off: true };
let fakeSaves = 0;
const liveArn = (form, period) => `AA03${period.slice(5, 7)}${period.slice(2, 4)}${form === 'GSTR1' ? '1' : '3'}0000${form === 'GSTR1' ? '17' : '29'}`;

before(async () => {
  if (!ON) return;
  clearEnv();
  h = await gaBootPg('gst-returns', { stakeholders: true });
  L = await import('./ga-gst-link.js');
  S = await import('./ga-gsp/standin.js');
  P = await import('./ga-gsp/index.js');
  E = await import('./ga-errors.js');
  V = await import('./ga-vouchers.js');
  S.gaStandinReset();
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  base = `/general-accounting/books/${CI}/gst-link`;
  ok(await call('PUT', `/general-accounting/books/${CI}/tax-profile`, { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly' }, 'acct'), 'profile');
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (name, group, extra = {}) => {
    const r = ok(await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name }, 'acct'), name);
    const sets = Object.entries(extra);
    if (sets.length) await h.db.q(`UPDATE ga_ledgers SET ${sets.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [r.ledger.id, ...sets.map(([, v]) => v)]);
    LG[name] = r.ledger.id;
  };
  await ledger('Sales of Cartons (Demo)', 'SalesAccounts');
  await ledger('Board Purchases (Demo)', 'PurchaseAccounts');
  await ledger('Output CGST (Demo)', 'DutiesTaxes', { tax_role: 'output_cgst' });
  await ledger('Output SGST (Demo)', 'DutiesTaxes', { tax_role: 'output_sgst' });
  await ledger('Output IGST (Demo)', 'DutiesTaxes', { tax_role: 'output_igst' });
  await ledger('Input IGST (Demo)', 'DutiesTaxes', { tax_role: 'input_igst' });
  await ledger('Input CGST (Demo)', 'DutiesTaxes', { tax_role: 'input_cgst' });
  await ledger('Input SGST (Demo)', 'DutiesTaxes', { tax_role: 'input_sgst' });
  await ledger('Northwind Remedies Pvt Ltd (Demo)', 'SundryDebtors', { gstin: CUST, pan: CUST.slice(2, 12), state_code: '03' });
  await ledger('Eastern Pharma Pvt Ltd (Demo)', 'SundryDebtors', { gstin: CUST2, pan: CUST2.slice(2, 12), state_code: '07' });
  await ledger('Walk-in Customers (Demo)', 'SundryDebtors');
  await ledger('Greyleaf Boards Pvt Ltd (Demo)', 'SundryCreditors', { gstin: VEND, pan: VEND.slice(2, 12), state_code: '06' });
  await ledger('Northern Board Mills (Demo)', 'SundryCreditors', { gstin: VEND2, pan: VEND2.slice(2, 12), state_code: '03' });
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  const roles = async k => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[k].id, CI]))?.roles ?? [];
  ACT = {};
  for (const k of ['md', 'acct', 'viewer', 'ca']) ACT[k] = { id: h.users[k].id, name: names[h.users[k].id], roles: await roles(k) };
  for (const m of P.GA_GSP_METHODS) {
    fake[m] = async (ctx, input) => {
      seen.push({ method: m, mode: ctx.mode, input: JSON.parse(JSON.stringify(input ?? null)) });
      switch (m) {
        case 'requestOtp': case 'requestEvcOtp': return { sent: true, valid_minutes: 10 };
        case 'verifyOtp': case 'authenticate': return { token: LIVE_SESSION, expires_at: new Date(Date.now() + 6 * H).toISOString() };
        case 'gstr1Save': fakeSaves += 1; return { reference: `FAKE-R1-${fakeSaves}`, period: input.period };
        case 'gstr3bSave': fakeSaves += 1; return { reference: `FAKE-3B-${fakeSaves}`, period: input.period };
        case 'returnStatus': return { reference: input.reference, status: 'P', status_text: 'Processed' };
        case 'gstr1Summary': return { form: 'GSTR1', period: input.period, checksum: 'c'.repeat(64), sections: {} };
        case 'liabilityStatus': return { period: input.period, ...liveLiability };
        case 'fileReturn':
          if (input.evc_otp !== LIVE_EVC) throw new P.GspError('GSP_WRONG_OTP', 'That EVC OTP is not the one sent. Check it and try again.');
          if (faults.onFile) await faults.onFile();
          return { form: input.form, period: input.period, arn: liveArn(input.form, input.period), filed_at: ctx.now.toISOString() };
        case 'gstr2bGet':
          return { data: { gstin: ctx.gstin, rtnprd: `${input.period.slice(5, 7)}${input.period.slice(0, 4)}`, docdata: { b2b: [{ ctin: VEND, trdnm: 'Greyleaf Boards Pvt Ltd (Demo)',
            supprd: '012027', inv: [{ inum: 'GB/0101', dt: '05-01-2027', val: 11800, pos: '03', rev: 'N', itcavl: 'Y', txval: 10000, igst: 1800, cgst: 0, sgst: 0, cess: 0 }] }] } } };
        case 'imsGet': return { documents: [{ supplier_gstin: VEND, doc_type: 'invoice', doc_no: 'GB/0101', doc_date: '2027-01-05', action: 'no_action' }] };
        case 'imsSave': return { reference: `FAKE-IMS-${seen.length}`, saved: input.actions.length };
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

// ── Vouchers, made and posted the normal way ────────────────────────────────────────────────────────────────────────

const postIt = async (spec, source = 'ui') => {
  const draft = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, { book_id: CI, ...spec }, ACT.acct, { source }));
  const sent = await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, draft.id, ACT.acct));
  return sent.status === 'posted' ? sent : tx((qc, oc) => V.gaApproveVoucher(qc, oc, draft.id, ACT.md));
};
const gst = (taxable, rate, inter) => {
  const tax = Math.round((taxable * rate) / 100);
  return inter ? { igst: tax, cgst: 0, sgst: 0, tax } : { igst: 0, cgst: tax - Math.floor(tax / 2), sgst: Math.floor(tax / 2), tax };
};
const sale = ({ party, taxable, rate, pos, gstin, type = 'sales', ref, date = '2027-01-10', extra = {} }) => {
  const g = gst(taxable, rate, pos !== '03');
  const dr = type === 'credit_note' ? 'credit_paise' : 'debit_paise';
  const cr = type === 'credit_note' ? 'debit_paise' : 'credit_paise';
  return {
    voucher_type: type, voucher_date: date, narration: `${type} (Demo)`, reference: ref, party_ledger_id: LG[party], ...extra,
    lines: [
      { ledger_id: LG[party], [dr]: taxable + g.tax },
      { ledger_id: LG['Sales of Cartons (Demo)'], [cr]: taxable },
      ...(g.igst ? [{ ledger_id: LG['Output IGST (Demo)'], [cr]: g.igst }] : [{ ledger_id: LG['Output CGST (Demo)'], [cr]: g.cgst }, { ledger_id: LG['Output SGST (Demo)'], [cr]: g.sgst }]),
    ],
    taxes: [{ line_no: 2, tax_kind: 'gst', direction: 'outward', hsn_sac: '481910', description: 'Printed cartons (Demo)', taxable_value_paise: taxable, rate,
      cgst_paise: g.cgst, sgst_paise: g.sgst, igst_paise: g.igst, place_of_supply: pos, supply_type: gstin ? 'b2b' : 'b2c', party_gstin: gstin ?? null }],
  };
};
const purchase = ({ party, gstin, taxable, inter, ref, date = '2027-01-05' }) => {
  const g = gst(taxable, 18, inter);
  return {
    voucher_type: 'purchase', voucher_date: date, narration: 'Board (Demo)', reference: ref, party_ledger_id: LG[party],
    lines: [{ ledger_id: LG['Board Purchases (Demo)'], debit_paise: taxable },
      ...(inter ? [{ ledger_id: LG['Input IGST (Demo)'], debit_paise: g.igst }] : [{ ledger_id: LG['Input CGST (Demo)'], debit_paise: g.cgst }, { ledger_id: LG['Input SGST (Demo)'], debit_paise: g.sgst }]),
      { ledger_id: LG[party], credit_paise: taxable + g.tax, bill_ref: ref, bill_date: date }],
    taxes: [{ line_no: 1, tax_kind: 'gst', direction: 'inward', hsn_sac: '4810', description: 'Coated board (Demo)', taxable_value_paise: taxable, rate: 18,
      igst_paise: g.igst, cgst_paise: g.cgst, sgst_paise: g.sgst, place_of_supply: '03', supply_type: 'b2b', party_gstin: gstin, itc_eligibility: 'eligible' }],
  };
};
const keep = (name, v) => { VCH[name] = v.id; NUM[name] = v.number; return v; };
const loginCtx = async mode => {
  const l = await h.db.one(`SELECT username, token_enc FROM ga_gst_logins WHERE book_id = $1 AND system = 'gst' AND mode = $2 AND status = 'connected'`, [CI, mode]);
  return { mode, gstin: BOOK_GSTIN, now: new Date(), login: { id: 0, username: l.username, token: l.token_enc, expires_at: null, secret: () => null } };
};
const itemOf = (kind, period) => h.db.one('SELECT * FROM ga_compliance_items WHERE book_id = $1 AND kind = $2 AND period_key = $3', [CI, kind, period]);
const sentPayload = id => h.db.one('SELECT subject, payload, summary, mode, error_code FROM ga_gst_requests WHERE id = $1', [id]);

// ── Off ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('off: a return\'s link state is read with nothing sent; every action is refused; who may; the key and the period are asked for', gate, async () => {
  const v = ok(await linkView('gstr1', '2027-01'), 'view');
  assert.deepEqual([v.form, v.form_label, v.period.key, v.mode, v.linked, v.test, v.sent, v.filing, v.changed_since_send], ['GSTR1', 'GSTR-1', '2027-01', 'off', false, false, null, null, null]);
  const v3 = ok(await linkView('gstr3b', '2027-01'), 'view 3b');
  assert.deepEqual([v3.form, v3.liability], ['GSTR3B', null]);
  code(await post('/gstr1/2027-01/send', { idempotency_key: key('off') }), 409, 'GA_LINK_OFF');
  code(await post('/gstr2b/2027-01/pull', { idempotency_key: key('off') }), 409, 'GA_LINK_OFF');
  code(await post('/ims/pull', { from: '2027-01-01', to: '2027-01-31' }), 409, 'GA_LINK_OFF');
  for (const path of ['/gstr1/2027-01/send', '/gstr1/2027-01/status', '/gstr1/2027-01/evc-otp', '/gstr1/2027-01/file', '/gstr3b/2027-01/send', '/gstr3b/2027-01/liability',
    '/gstr3b/2027-01/test-set-off', '/gstr2b/2027-01/pull', '/ims/pull', '/ims/push']) {
    code(await post(path, { idempotency_key: key('viewer') }, 'viewer'), 403, 'GA_FORBIDDEN');
    code(await post(path, { idempotency_key: key('md') }, 'md'), 403, 'GA_FORBIDDEN');       // an admin without compliance
  }
  for (const path of ['/gstr1/2027-01/send', '/gstr1/2027-01/file', '/gstr3b/2027-01/send', '/gstr3b/2027-01/file', '/gstr2b/2027-01/pull', '/ims/push']) {
    assert.equal(code(await post(path, {}), 400, 'GA_BAD_INPUT').field, 'idempotency_key', `${path} asks for its key`);
  }
  assert.equal(code(await post('/gstr1/2027-01/send', { idempotency_key: 'bad key!' }), 400, 'GA_BAD_INPUT').field, 'idempotency_key');
  for (const bad of ['2027-13', '2026-27-Q4', 'January']) assert.equal(code(await linkView('gstr1', bad), 400, 'GA_BAD_INPUT').field, 'period', bad);
  code(await call('GET', `/general-accounting/books/${DP}/gst-link/gstr1/2027-01`, null, 'viewer'), 403, 'GA_FORBIDDEN');
  ok(await linkView('gstr1', '2027-01', 'ca'), 'the advisor reads it');
  // the stand-in's set-off is test mode's alone: off is another mode
  assert.match(code(await post('/gstr3b/2027-01/test-set-off'), 409, 'GA_TEST_APART').error, /test mode/);
  assert.equal(await requests(), 0, 'nothing was called, nothing logged');
});

// ── The books, and test mode ────────────────────────────────────────────────────────────────────────────────────────

test('the books\' January: an invoice made here with a buyer\'s order for its reference, one the ERP made, a B2CS sale, a credit note, two purchases; test mode, the GST portal login', gate, async () => {
  keep('here', await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 10000000, rate: 5, pos: '03', gstin: CUST, ref: 'PO-7781 (Demo)' })));
  keep('erp', await postIt(sale({ party: 'Eastern Pharma Pvt Ltd (Demo)', taxable: 4000000, rate: 18, pos: '07', gstin: CUST2, ref: 'CI/INV/0042',
    extra: { source_type: 'sales.invoice', source_id: 9001 } }), 'integration'));
  keep('b2cs', await postIt(sale({ party: 'Walk-in Customers (Demo)', taxable: 1000000, rate: 18, pos: '03', ref: 'CASH-1 (Demo)' })));
  keep('cn', await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 1000000, rate: 5, pos: '03', gstin: CUST, type: 'credit_note', ref: 'Return (Demo)' })));
  keep('p1', await postIt(purchase({ party: 'Greyleaf Boards Pvt Ltd (Demo)', gstin: VEND, taxable: 1000000, inter: true, ref: 'GB/0101' })));
  keep('p2', await postIt(purchase({ party: 'Northern Board Mills (Demo)', gstin: VEND2, taxable: 500000, inter: false, ref: 'NB-77' })));
  assert.ok(Object.values(NUM).every(n => typeof n === 'string' && n), JSON.stringify(NUM));
  assert.notEqual(NUM.here, 'PO-7781 (Demo)');
  ok(await call('PUT', `${base}/mode`, { mode: 'test' }, 'md'), 'test mode');
  ok(await post('/otp', { username: 'demo_user' }), 'otp');
  ok(await post('/otp/verify', { username: 'demo_user', otp: S.GA_STANDIN_OTP }), 'connected');
  const items = [['GSTR-1', 'IN.GST.RETURN.GSTR1', '2027-02-11'], ['GSTR-3B', 'IN.GST.RETURN.GSTR3B', '2027-02-20']];
  for (const [kind, rule, due] of items) {
    await h.db.q(`INSERT INTO ga_compliance_items (book_id, rule_key, kind, period_key, title, due_on) VALUES ($1, $2, $3, '2027-01', $4, $5)`, [CI, rule, kind, `${kind} for January 2027`, due]);
  }
});

// ── GSTR-1 in test mode ─────────────────────────────────────────────────────────────────────────────────────────────

test('GSTR-1 sent in test mode: the whole period first, by the numbers as issued; the same key answers the first; nothing is sent when nothing changed; the status kept', gate, async () => {
  const k1 = key('r1');
  const s1 = ok(await post('/gstr1/2027-01/send', { idempotency_key: k1 }), 'send');
  assert.deepEqual([s1.form, s1.request.status, s1.request.mode, s1.test, s1.unchanged, s1.counts.first], ['GSTR1', 'accepted', 'test', true, false, true]);
  assert.match(s1.request.reference, /^TEST-R1-012027-/);
  assert.deepEqual([s1.counts.added, s1.counts.deleted], [2 + 1, 0], 'two B2B invoices and the credit note');
  assert.ok(Array.isArray(s1.problems));
  const kept = await sentPayload(s1.request.id);
  assert.equal(kept.subject, '2027-01');
  const inums = kept.payload.payload.b2b.flatMap(g => g.inv.map(i => i.inum));
  assert.deepEqual(inums.sort(), ['CI/INV/0042', NUM.here].sort(), 'the ERP\'s own invoice number, and the voucher number of the one made here');
  assert.equal(kept.payload.payload.cdnr[0].nt[0].nt_num, NUM.cn);
  assert.deepEqual(kept.payload.state, kept.payload.payload, 'a first send is the whole period');
  assert.match(kept.payload.books_at, /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/, 'the database\'s clock, which stamps the postings');
  const v = ok(await linkView('gstr1', '2027-01'), 'view');
  assert.deepEqual([v.mode, v.linked, v.test, v.sent.reference, v.sent.by, v.sent.request_id, v.changed_since_send, v.status, v.filing],
    ['test', true, true, s1.request.reference, ACT.acct.name, s1.request.id, false, null, null]);
  assert.deepEqual([v.sent.counts.added, v.sent.counts.first], [3, true]);
  assert.equal(v.item.status, 'upcoming');
  // the same key (a double click): the first answer, nothing sent again
  const before = await requests();
  const again = ok(await post('/gstr1/2027-01/send', { idempotency_key: k1 }), 'again');
  assert.deepEqual([again.request.id, again.replayed], [s1.request.id, true]);
  // nothing changed since: nothing sent, nothing logged, and the last send said
  const same = ok(await post('/gstr1/2027-01/send', { idempotency_key: key('r1') }), 'unchanged');
  assert.deepEqual([same.unchanged, same.request, same.last_sent.reference], [true, null, s1.request.reference]);
  assert.equal(await requests(), before);
  // the send's processing status on the portal, kept as last seen
  const st = ok(await post('/gstr1/2027-01/status'), 'status');
  assert.deepEqual([st.status.status, st.status.reference, st.request.operation], ['P', s1.request.reference, 'returnStatus']);
  const seenStatus = ok(await linkView('gstr1', '2027-01'), 'view').status;
  assert.deepEqual([seenStatus.status, seenStatus.status_text, seenStatus.request_id], ['P', 'Processed', st.request.id]);
  code(await post('/gstr1/2027-02/status'), 409, 'GA_GST_NOT_SENT');
});

test('GSTR-1 re-sent: only what changed, with a D for the invoice reversed since; the stand-in then holds the books', gate, async () => {
  await tx((qc, oc) => V.gaReverseVoucher(qc, oc, VCH.here, ACT.md, { date: '2027-01-12', reason: 'Raised on the wrong buyer (Demo)' }));
  keep('late', await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 3000000, rate: 5, pos: '03', gstin: CUST, ref: 'PO-7790 (Demo)', date: '2027-01-20' })));
  const v = ok(await linkView('gstr1', '2027-01'), 'view');
  assert.equal(v.changed_since_send, true);
  assert.deepEqual([v.changes.added, v.changes.changed, v.changes.deleted], [1, 0, 1]);
  const s2 = ok(await post('/gstr1/2027-01/send', { idempotency_key: key('r2') }), 're-send');
  assert.deepEqual([s2.counts.first, s2.counts.added, s2.counts.deleted, s2.counts.changed], [false, 1, 1, 0]);
  const sent = (await sentPayload(s2.request.id)).payload.payload;
  const b2b = sent.b2b.flatMap(g => g.inv.map(i => [i.inum, i.flag ?? null]));
  assert.deepEqual(b2b.sort(), [[NUM.here, 'D'], [NUM.late, null]].sort(), 'the ERP invoice did not change: it is not sent again');
  assert.equal(sent.cdnr, undefined, 'nor the credit note');
  const held = await S.standin.gstr1Summary(await loginCtx('test'), { period: '2027-01' });
  assert.equal(held.sections.b2b.documents, 2, 'the ERP invoice and the late one; the reversed one deleted');
  assert.equal(held.sections.cdnr.documents, 1);
  assert.equal(ok(await linkView('gstr1', '2027-01'), 'view').changed_since_send, false);
});

test('GSTR-1 filed in test mode: the EVC OTP to the signatory\'s PAN; refused unsent, refused changed unless filed as sent; TEST, nothing filed, the item untouched', gate, async () => {
  assert.equal(code(await post('/gstr1/2027-01/evc-otp', {}), 400, 'GA_BAD_INPUT').field, 'pan');
  assert.equal(code(await post('/gstr1/2027-01/evc-otp', { pan: 'NOTAPAN1' }), 400, 'GA_BAD_INPUT').field, 'pan');
  const otp = ok(await post('/gstr1/2027-01/evc-otp', { pan: PAN }), 'evc otp');
  assert.deepEqual([otp.sent, otp.test_otp, otp.request.mode, otp.request.operation], [true, S.GA_STANDIN_OTP, 'test', 'requestEvcOtp']);
  assert.equal((await sentPayload(otp.request.id)).subject, 'GSTR-1 2027-01');
  assert.ok(ok(await linkView('gstr1', '2027-01'), 'view').evc_otp_asked.asked_at);
  assert.equal(code(await post('/gstr1/2027-01/file', { idempotency_key: key('f'), evc_otp: '12' }), 400, 'GA_BAD_INPUT').field, 'evc_otp');
  code(await post('/gstr1/2027-02/file', { idempotency_key: key('f'), evc_otp: S.GA_STANDIN_OTP }), 409, 'GA_GST_NOT_SENT');
  keep('extra', await postIt(sale({ party: 'Walk-in Customers (Demo)', taxable: 500000, rate: 18, pos: '03', ref: 'CASH-2 (Demo)', date: '2027-01-25' })));
  const before = await requests();
  const changed = code(await post('/gstr1/2027-01/file', { idempotency_key: key('f'), evc_otp: S.GA_STANDIN_OTP }), 409, 'GA_GST_CHANGED');
  assert.ok(changed.changes.tables.includes('b2cs'), JSON.stringify(changed.changes));
  assert.equal(changed.sent.reference, ok(await linkView('gstr1', '2027-01'), 'view').sent.reference);
  assert.equal(await requests(), before, 'refused before anything was sent');
  const kf = key('f');
  const filed = ok(await post('/gstr1/2027-01/file', { idempotency_key: kf, evc_otp: S.GA_STANDIN_OTP, file_as_sent: true }), 'filed as sent');
  assert.match(filed.arn, /^TEST03R1012027[0-9A-F]{6}$/);
  assert.deepEqual([filed.filed, filed.test, filed.message, filed.filed_as_sent], [false, true, 'Test filing — nothing filed', true]);
  assert.ok(filed.changes.tables.includes('b2cs'), 'what was left out is said');
  const item = await itemOf('GSTR-1', '2027-01');
  assert.deepEqual([item.status, item.confirmed_by_integration, item.filed_reference], ['upcoming', null, null], 'a test filing changes no compliance item');
  assert.equal(filed.item.status, 'upcoming');
  const kept = await sentPayload(filed.request.id);
  assert.equal(kept.subject, 'GSTR-1 2027-01');
  assert.equal(kept.payload.evc_otp, undefined, 'the OTP is never kept');
  assert.equal(typeof kept.payload.summary?.checksum, 'string', 'filed against the portal\'s own summary');
  const v = ok(await linkView('gstr1', '2027-01'), 'view');
  assert.deepEqual([v.filing.arn, v.filing.test, v.filing.request_id, v.filing.not_kept], [filed.arn, true, filed.request.id, false]);
  assert.equal(ok(await post('/gstr1/2027-01/file', { idempotency_key: kf }), 'a double click').request.id, filed.request.id, 'the same key answers the filing');
  const twice = code(await post('/gstr1/2027-01/file', { idempotency_key: key('f'), evc_otp: S.GA_STANDIN_OTP, file_as_sent: true }), 409, 'GA_GSP_REFUSED');
  assert.equal(twice.gsp_code, 'GSP_ALREADY_FILED');
  assert.equal(twice.test, true);
});

// ── GSTR-3B in test mode ────────────────────────────────────────────────────────────────────────────────────────────

test('GSTR-3B in test mode: sent whole; filing refused while the liability is not set off, in plain words; set off, it files; a nil-payable month files at once', gate, async () => {
  const s = ok(await post('/gstr3b/2027-01/send', { idempotency_key: key('b') }), '3b send');
  assert.deepEqual([s.form, s.request.mode, s.counts.first, s.unchanged], ['GSTR3B', 'test', true, false]);
  assert.match(s.request.reference, /^TEST-3B-012027-/);
  const kept = (await sentPayload(s.request.id)).payload;
  assert.equal(kept.payload.ret_period, '012027');
  assert.equal(kept.payload.gstin, BOOK_GSTIN);
  assert.ok(kept.payload.sup_details.osup_det.txval > 0);
  const same = ok(await post('/gstr3b/2027-01/send', { idempotency_key: key('b') }), 'unchanged');
  assert.equal(same.unchanged, true, 'nothing changed: not sent again, so a set-off on the portal is not undone');
  const v = ok(await linkView('gstr3b', '2027-01'), 'view');
  assert.deepEqual([v.sent.reference, v.changed_since_send, v.liability], [s.request.reference, false, null]);
  const owed = ok(await post('/gstr3b/2027-01/liability'), 'liability');
  assert.deepEqual([owed.liability.pending, owed.liability.saved], [true, true]);
  assert.ok(owed.liability.payable_paise > 0);
  assert.equal(ok(await linkView('gstr3b', '2027-01'), 'view').liability.pending, true, 'kept as last seen');
  ok(await post('/gstr3b/2027-01/evc-otp', { pan: PAN }), 'evc otp');
  const pending = code(await post('/gstr3b/2027-01/file', { idempotency_key: key('b'), evc_otp: S.GA_STANDIN_OTP }), 409, 'GA_GST_SETOFF_PENDING');
  assert.match(pending.error, /set off the liability and pay .* on the GST portal first, then file .*here/i);
  assert.equal(pending.payable_paise, owed.liability.payable_paise);
  assert.equal(S.gaStandinSetOff(BOOK_GSTIN, '2027-01'), true);
  const filed = ok(await post('/gstr3b/2027-01/file', { idempotency_key: key('b'), evc_otp: S.GA_STANDIN_OTP }), '3b filed');
  assert.match(filed.arn, /^TEST033B012027/);
  assert.deepEqual([filed.test, filed.message, filed.filed], [true, 'Test filing — nothing filed', false]);
  assert.equal((await itemOf('GSTR-3B', '2027-01')).status, 'upcoming');
  // a month with nothing to pay files at once
  ok(await post('/gstr3b/2027-03/send', { idempotency_key: key('b') }), 'nil 3b');
  ok(await post('/gstr3b/2027-03/evc-otp', { pan: PAN }), 'evc otp');
  assert.match(ok(await post('/gstr3b/2027-03/file', { idempotency_key: key('b'), evc_otp: S.GA_STANDIN_OTP }), 'nil filed').arn, /^TEST033B032027/);
});

// ── The two fixes the screens' walk found (plan Task 4) ─────────────────────────────────────────────────────────────
// Test mode could not finish a GSTR-3B with tax payable (the stand-in's set-off was reachable from the tests alone), and a send could not be
// repeated once nothing had changed: after a restart the stand-in forgets what was saved while General Accounting's log still holds the send,
// and on the real portal a hand edit does the same.

test('test mode finishes a GSTR-3B with tax payable: after a restart, Send again sends it whole; the stand-in\'s set-off, audited, reads the liability again; it files', gate, async () => {
  keep('feb', await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 2000000, rate: 18, pos: '03', gstin: CUST, ref: 'PO-7702 (Demo)', date: '2027-02-15' })));
  for (const who of ['viewer', 'md']) code(await post('/gstr3b/2027-02/test-set-off', {}, who), 403, 'GA_FORBIDDEN');
  code(await post('/gstr3b/2027-02/test-set-off'), 409, 'GA_GST_NOT_SENT');
  const sent = ok(await post('/gstr3b/2027-02/send', { idempotency_key: key('d') }), '3b send');
  // the stand-in restarts and forgets what was saved; the books have not changed, so a send sends nothing, and File finds nothing to file
  S.gaStandinReset();
  assert.equal(ok(await post('/gstr3b/2027-02/send', { idempotency_key: key('d') }), 'unchanged').unchanged, true);
  ok(await post('/gstr3b/2027-02/evc-otp', { pan: PAN }), 'evc otp');
  assert.equal(code(await post('/gstr3b/2027-02/file', { idempotency_key: key('d'), evc_otp: S.GA_STANDIN_OTP }), 409, 'GA_GSP_REFUSED').gsp_code, 'GSP_NOTHING_SAVED');
  assert.match(code(await post('/gstr3b/2027-02/test-set-off'), 409, 'GA_GST_NOT_SENT').error, /whole return/, 'the stand-in holds nothing to set off: send it again');
  // Send again (whole return): the whole return, keyed and logged as any send
  const kf = key('d');
  const forced = ok(await post('/gstr3b/2027-02/send', { idempotency_key: kf, force: true }), 'forced');
  assert.deepEqual([forced.unchanged, forced.counts.forced, forced.counts.first, forced.counts.tables, forced.request.operation, forced.test],
    [false, true, false, [], 'gstr3bSave', true]);
  assert.deepEqual((await sentPayload(forced.request.id)).payload.payload, (await sentPayload(sent.request.id)).payload.payload, 'the same return, whole');
  assert.equal(ok(await post('/gstr3b/2027-02/send', { idempotency_key: kf, force: true }), 'again').request.id, forced.request.id, 'its key answers it');
  assert.equal(ok(await post('/gstr3b/2027-02/liability'), 'owed').liability.pending, true);
  // Mark set off (test): the stand-in does what the portal's set-off would, audited; the answer is the liability read again
  const before = await requests();
  const audits = () => count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'test_set_off'`, [CI]);
  const audited = await audits();
  const marked = ok(await post('/gstr3b/2027-02/test-set-off'), 'marked');
  assert.deepEqual([marked.test, marked.mode, marked.liability.pending, marked.liability.set_off, marked.request.operation, marked.period.key],
    [true, 'test', false, true, 'liabilityStatus', '2027-02']);
  assert.match(marked.set_off.message, /TEST/);
  assert.equal(await requests(), before + 1, 'the set-off itself is no request: only the liability read again');
  assert.equal(await audits(), audited + 1, 'audited');
  const row = await h.db.one(`SELECT user_name, source, reason, after FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'test_set_off' ORDER BY id DESC LIMIT 1`, [CI]);
  assert.deepEqual([row.user_name, row.after.period, row.after.mode, row.after.gstin], [ACT.acct.name, '2027-02', 'test', BOOK_GSTIN]);
  assert.match(row.reason, /TEST/);
  assert.equal(ok(await linkView('gstr3b', '2027-02'), 'view').liability.set_off, true, 'the bar reads it set off');
  const filed = ok(await post('/gstr3b/2027-02/file', { idempotency_key: key('d'), evc_otp: S.GA_STANDIN_OTP }), '3b filed');
  assert.deepEqual([filed.test, filed.message, filed.filed], [true, 'Test filing — nothing filed', false]);
  // GSTR-1 the same: after a restart, Send again sends the whole return, as a first send would
  const r1 = ok(await post('/gstr1/2027-02/send', { idempotency_key: key('d') }), 'gstr1 send');
  S.gaStandinReset();
  assert.equal(ok(await post('/gstr1/2027-02/send', { idempotency_key: key('d') }), 'unchanged').unchanged, true);
  const whole = ok(await post('/gstr1/2027-02/send', { idempotency_key: key('d'), force: true }), 'whole');
  assert.deepEqual([whole.unchanged, whole.counts.forced, whole.counts.first, whole.counts.documents, whole.counts.deleted], [false, true, false, 1, 0]);
  const kept = (await sentPayload(whole.request.id)).payload;
  assert.deepEqual(kept.payload, kept.state, 'the whole return');
  assert.deepEqual(kept.state, (await sentPayload(r1.request.id)).payload.state);
  assert.equal((await S.standin.gstr1Summary(await loginCtx('test'), { period: '2027-02' })).sections.b2b.documents, 1, 'the portal holds the books again');
  assert.equal(ok(await linkView('gstr1', '2027-02'), 'view').changed_since_send, false);
});

// ── GSTR-2B and IMS in test mode ────────────────────────────────────────────────────────────────────────────────────

test('GSTR-2B pulled in test mode: a test import, apart; it never supersedes the file brought in, never feeds the match; the books\' purchases kept out of the log', gate, async () => {
  const line = { section: 'b2b', doc_type: 'invoice', doc_no: 'GB/0101', supplier_gstin: VEND, supplier_name: 'Greyleaf Boards Pvt Ltd (Demo)', doc_date: '2027-01-05',
    doc_value_paise: 1180000, place_of_supply: '03', taxable_value_paise: 1000000, igst_paise: 180000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, itc_available: 'yes' };
  const file = ok(await call('POST', '/general-accounting/gst/gstr2b/import', { book_id: CI, period_key: '2027-01', file_name: 'GSTR2B_012027 (Demo).json', source_format: 'json', lines: [line] }, 'acct'), 'file');
  const kp = key('2b');
  const pulled = ok(await post('/gstr2b/2027-01/pull', { idempotency_key: kp }), 'pull');
  assert.deepEqual([pulled.import.origin, pulled.import.file_name, pulled.import.status, pulled.test, pulled.superseded], ['portal_test', 'GST portal (test)', 'imported', true, []]);
  assert.ok(pulled.import.line_count >= 1);
  assert.ok(pulled.differences.length >= 1, 'the stand-in says what it changed');
  const imp = await h.db.one('SELECT origin, request_id, status FROM ga_gstr2b_imports WHERE id = $1', [pulled.import.id]);
  assert.deepEqual([imp.origin, imp.request_id], ['portal_test', pulled.request.id]);
  assert.equal((await h.db.one('SELECT status FROM ga_gstr2b_imports WHERE id = $1', [file.import.id])).status, 'imported', 'the file brought in stands');
  assert.deepEqual((await sentPayload(pulled.request.id)).payload, { period: '2027-01' }, 'what was asked, and none of the books\' purchases');
  const d = ok(await call('GET', `/general-accounting/gst/gstr2b?book=${CI}&period=2027-01`, null, 'viewer'), '2b');
  assert.equal(d.import.id, file.import.id, 'the match goes by the file');
  assert.equal(d.import.origin, 'file');
  assert.deepEqual([d.match.summary.matched, d.match.summary.books_only], [1, 1]);
  assert.deepEqual(d.test.imports.map(i => i.id), [pulled.import.id], 'the test pull is listed apart');
  assert.ok(d.test.match.rows.length >= 1);
  assert.match(d.test.note, /TEST/);
  const again = ok(await post('/gstr2b/2027-01/pull', { idempotency_key: kp }), 'replay');
  assert.deepEqual([again.replayed, again.import.id], [true, pulled.import.id]);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_gstr2b_imports WHERE book_id = $1 AND request_id IS NOT NULL', [CI]), 1, 'one import for the one pull');
  assert.deepEqual((await h.db.q(`SELECT entity, action FROM ga_audit_log WHERE book_id = $1 AND entity = 'gstr2b_import' ORDER BY id`, [CI])).map(a => a.action), ['import', 'import']);
});

test('the database keeps a 2B import\'s origin its request\'s: a file has none, a portal pull a live one, a test pull a test one, of its own book and period', gate, async () => {
  const testPull = (await h.db.one(`SELECT id FROM ga_gst_requests WHERE book_id = $1 AND operation = 'gstr2bGet' AND status = 'accepted' ORDER BY id DESC LIMIT 1`, [CI])).id;
  const imp = (qc, origin, requestId, period = '2027-01', book = CI) => qc(`INSERT INTO ga_gstr2b_imports (book_id, period_key, source_format, line_count, origin, request_id)
    VALUES ($1, $2, 'json', 0, $3, $4)`, [book, period, origin, requestId]);
  for (const [origin, request, period, book, why] of [
    ['portal', testPull, '2027-01', CI, 'a test pull is never a portal import'],
    ['file', testPull, '2027-01', CI, 'a file brought in has no request'],
    ['portal_test', null, '2027-01', CI, 'a test import names its pull'],
    ['portal', null, '2027-01', CI, 'a portal import names its pull'],
    ['portal_test', testPull, '2027-02', CI, 'another period\'s pull'],
    ['portal_test', testPull, '2027-01', DP, 'another book\'s pull'],
  ]) {
    const { mapped } = await refusedBy(qc => imp(qc, origin, request, period, book));
    assert.deepEqual([mapped.status, mapped.body.code], [409, 'GA_TEST_APART'], why);
  }
  await allowedThenRolledBack(qc => imp(qc, 'portal_test', testPull));
  await allowedThenRolledBack(qc => imp(qc, 'file', null));
  const fileImport = (await h.db.one(`SELECT id FROM ga_gstr2b_imports WHERE book_id = $1 AND origin = 'file' ORDER BY id LIMIT 1`, [CI])).id;
  assert.equal((await refusedBy(qc => qc(`UPDATE ga_gstr2b_imports SET origin = 'portal', request_id = $2 WHERE id = $1`, [fileImport, testPull]))).mapped.body.code, 'GA_TEST_APART',
    'relabelled afterwards');
  await allowedThenRolledBack(qc => qc(`UPDATE ga_gstr2b_imports SET status = 'superseded' WHERE id = $1`, [fileImport]));
});

test('IMS in test mode: pulled and shown with what GA recorded; a push sends the actions not yet sent and marks none of them sent', gate, async () => {
  const ims = b => call('POST', '/general-accounting/gst/ims', { book_id: CI, doc_type: 'invoice', ...b }, 'acct');
  ok(await ims({ supplier_gstin: VEND, doc_no: 'GB/0101', action: 'accept', voucher_id: VCH.p1 }), 'accept');
  ok(await ims({ supplier_gstin: VEND2, doc_no: 'NB-77', action: 'reject', reason: 'Rate disputed (Demo)' }), 'reject');
  code(await post('/ims/pull', { from: '2027-01-31', to: '2027-01-01' }), 400, 'GA_BAD_DATE');
  code(await post('/ims/pull', { from: '2027-01-01' }), 400, 'GA_BAD_DATE');
  const pulled = ok(await post('/ims/pull', { from: '2027-01-01', to: '2027-01-31' }), 'ims pull');
  assert.deepEqual([pulled.test, pulled.request.mode, pulled.from, pulled.to], [true, 'test', '2027-01-01', '2027-01-31']);
  const gb = pulled.documents.find(d => d.doc_no === 'GB/0101');
  assert.deepEqual([gb.action, gb.recorded.action, gb.recorded.pushed_at], ['no_action', 'accept', null]);
  assert.deepEqual((await sentPayload(pulled.request.id)).payload, { from: '2027-01-01', to: '2027-01-31' }, 'the days asked, none of the books\' purchases');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_ims_actions WHERE book_id = $1', [CI]), 2, 'a pull stores nothing');
  const pushed = ok(await post('/ims/push', { idempotency_key: key('ims') }), 'push');
  assert.deepEqual([pushed.sent, pushed.marked, pushed.test, pushed.request.mode], [2, 0, true, 'test']);
  assert.match(pushed.message, /TEST/);
  assert.deepEqual((await h.db.q('SELECT pushed_at, pushed_request_id FROM ga_ims_actions WHERE book_id = $1', [CI])).map(a => [a.pushed_at, a.pushed_request_id]), [[null, null], [null, null]],
    'a test push never marks a decision sent');
  const sent = (await sentPayload(pushed.request.id)).payload.actions;
  assert.deepEqual(sent.map(a => [a.supplier_gstin, a.doc_no, a.action]).sort(), [[VEND, 'GB/0101', 'accept'], [VEND2, 'NB-77', 'reject']].sort());
  const held = await S.standin.imsGet(await loginCtx('test'), { purchases: [{ supplier_gstin: VEND, doc_type: 'invoice', doc_no: 'GB/0101', doc_date: '2027-01-05' }], filters: {} });
  assert.equal(held.documents[0].action, 'accept', 'the stand-in took them');
  assert.equal(ok(await post('/ims/push', { idempotency_key: key('ims') }), 'again').sent, 2, 'nothing was marked, so the next push sends them again');
});

// ── Live, through a registered GSP ──────────────────────────────────────────────────────────────────────────────────

test('live: sends and pulls kept apart from test\'s, the books\' purchases never sent; the portal\'s 2B supersedes the file\'s; IMS marked sent; a filing confirmed by the GSP', gate, async () => {
  setEnv({ ...FAKE_ENV, GA_GSP_TOKEN_KEY: KEY });
  ok(await call('PUT', `${base}/mode`, { mode: 'live', confirm: 'GO LIVE CI' }, 'md'), 'live');
  ok(await post('/otp', { username: 'demo_user' }), 'otp');
  ok(await post('/otp/verify', { username: 'demo_user', otp: LIVE_EVC }), 'live login');
  const setOffs = await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'test_set_off'`, [CI]);
  const calledBefore = seen.length;
  code(await post('/gstr3b/2027-01/test-set-off'), 409, 'GA_TEST_APART');
  assert.deepEqual([await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'test_set_off'`, [CI]), seen.length],
    [setOffs, calledBefore], 'in live the set-off is the portal\'s own: nothing done, nothing asked');
  // GSTR-1: live has sent nothing yet, so its first send is the whole period
  const s = ok(await post('/gstr1/2027-01/send', { idempotency_key: key('live') }), 'live send');
  assert.deepEqual([s.request.mode, s.test, s.counts.first, s.request.provider], ['live', false, true, 'fakegsp']);
  const handed = seen.filter(x => x.method === 'gstr1Save').pop();
  assert.equal(handed.mode, 'live');
  assert.ok(!JSON.stringify(handed.input).includes('"flag"'), 'nothing to delete in live: test\'s history is not live\'s');
  assert.equal(ok(await linkView('gstr1', '2027-01'), 'view').sent.request_id, s.request.id);
  // GSTR-2B: the portal's, superseding the file's, and none of the books' purchases sent
  const pulled = ok(await post('/gstr2b/2027-01/pull', { idempotency_key: key('live') }), 'live 2b');
  assert.deepEqual([pulled.import.origin, pulled.import.file_name, pulled.test], ['portal', 'GST portal', false]);
  assert.equal(pulled.superseded.length, 1, 'the file brought in');
  assert.deepEqual(seen.filter(x => x.method === 'gstr2bGet').map(x => x.input), [{ period: '2027-01' }]);
  const d = ok(await call('GET', `/general-accounting/gst/gstr2b?book=${CI}&period=2027-01`, null, 'viewer'), '2b');
  assert.deepEqual([d.import.id, d.import.origin], [pulled.import.id, 'portal']);
  assert.equal(d.test.imports.length, 1, 'the test pull still apart');
  // IMS: pulled with no purchases; a push marks what it sent
  const ip = ok(await post('/ims/pull', { from: '2027-01-01', to: '2027-01-31' }), 'live ims pull');
  assert.equal(ip.documents[0].recorded.action, 'accept');
  assert.deepEqual(seen.filter(x => x.method === 'imsGet').map(x => x.input), [{ filters: { from: '2027-01-01', to: '2027-01-31' } }]);
  const pushed = ok(await post('/ims/push', { idempotency_key: key('live') }), 'live push');
  assert.deepEqual([pushed.sent, pushed.marked, pushed.test], [2, 2, false]);
  const marks = await h.db.q('SELECT pushed_at, pushed_request_id FROM ga_ims_actions WHERE book_id = $1', [CI]);
  assert.ok(marks.every(m => m.pushed_at && m.pushed_request_id === pushed.request.id));
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'ims_action' AND action = 'push'`, [CI]), 2);
  assert.equal(ok(await post('/ims/push', { idempotency_key: key('live') }), 'nothing new').nothing_to_send, true);
  ok(await call('POST', '/general-accounting/gst/ims', { book_id: CI, doc_type: 'invoice', supplier_gstin: VEND2, doc_no: 'NB-77', action: 'accept' }, 'acct'), 'changed mind');
  const re = ok(await post('/ims/push', { idempotency_key: key('live') }), 'the changed one');
  assert.deepEqual([re.sent, re.marked], [1, 1]);
  assert.deepEqual(seen.filter(x => x.method === 'imsSave').pop().input.actions.map(a => [a.doc_no, a.action]), [['NB-77', 'accept']]);
  // filing live: confirmed by the GSP, with the ARN
  ok(await post('/gstr1/2027-01/evc-otp', { pan: PAN }), 'live evc otp');
  assert.deepEqual(seen.filter(x => x.method === 'requestEvcOtp').pop().input, { form: 'GSTR1', period: '2027-01', pan: PAN });
  const wrong = code(await post('/gstr1/2027-01/file', { idempotency_key: key('live'), evc_otp: '111111' }), 409, 'GA_GSP_REFUSED');
  assert.equal(wrong.gsp_code, 'GSP_WRONG_OTP');
  assert.equal((await itemOf('GSTR-1', '2027-01')).status, 'upcoming', 'a refusal changes nothing');
  const filed = ok(await post('/gstr1/2027-01/file', { idempotency_key: key('live'), evc_otp: LIVE_EVC }), 'live filed');
  assert.deepEqual([filed.arn, filed.filed, filed.test], [liveArn('GSTR1', '2027-01'), true, false]);
  const item = await itemOf('GSTR-1', '2027-01');
  assert.deepEqual([item.status, item.confirmed_by_integration, item.filed_reference, item.filed_recorded_by], ['filed_confirmed', 'gsp', filed.arn, ACT.acct.name]);
  assert.match(item.filed_on, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(filed.item.status, 'filed_confirmed');
  const audit = await h.db.q(`SELECT action, source, after FROM ga_audit_log WHERE book_id = $1 AND entity = 'compliance_item' AND entity_id = $2`, [CI, item.id]);
  assert.deepEqual(audit.map(a => [a.action, a.source]), [['confirm_filed', 'integration']]);
  assert.equal(audit[0].after.request_id, filed.request.id);
  assert.equal(ok(await linkView('gstr1', '2027-01'), 'view').item.status, 'filed_confirmed');
});

test('GSTR-1A: after a filing the GSP confirmed, what is reversed or posted later is listed, as after one recorded by hand', gate, async () => {
  await tx((qc, oc) => V.gaReverseVoucher(qc, oc, VCH.erp, ACT.md, { date: '2027-01-28', reason: 'Cancelled by the ERP (Demo)' }));
  keep('after', await postIt(sale({ party: 'Eastern Pharma Pvt Ltd (Demo)', taxable: 1500000, rate: 18, pos: '07', gstin: CUST2, ref: 'PO-7801 (Demo)', date: '2027-01-29' })));
  const a = ok(await call('GET', `/general-accounting/gst/gstr1a?book=${CI}&period=2027-01`, null, 'viewer'), 'gstr1a');
  const byId = Object.fromEntries(a.amendments.map(x => [x.voucher_id, x]));
  assert.equal(byId[VCH.erp]?.change, 'cancelled_after_filing');
  assert.equal(byId[VCH.erp].doc_no, 'CI/INV/0042', 'by the number as issued');
  assert.equal(byId[VCH.after]?.change, 'added_after_filing');
  assert.equal(byId[VCH.late], undefined, 'what the filed send held is not listed');
  assert.equal(byId[VCH.extra], undefined, 'nor what was posted before the send that was filed');
  assert.equal(byId[VCH.after].filed_reference, liveArn('GSTR1', '2027-01'));
  assert.match(byId[VCH.after].where, /GSTR-1A/);
});

test('the keep step fails once: the GSP filed, General Accounting could not mark it; a replay of the key keeps it, once', gate, async () => {
  ok(await post('/gstr3b/2027-01/send', { idempotency_key: key('k3') }), 'live 3b');
  liveLiability = { saved: true, pending: false, payable_paise: 0, set_off: true };
  ok(await post('/gstr3b/2027-01/evc-otp', { pan: PAN }), 'otp');
  // while the GSP files, the connector is taken out of configured: the database then refuses the confirmation
  faults.onFile = async () => { await h.db.q(`UPDATE ga_connectors SET status = 'not_configured' WHERE book_id = $1 AND code = 'gsp'`, [CI]); };
  const kr = key('k3');
  let lost;
  try { lost = code(await post('/gstr3b/2027-01/file', { idempotency_key: kr, evc_otp: LIVE_EVC }), 409, 'GA_NOT_KEPT'); } finally { faults.onFile = null; }
  assert.equal(lost.cause_code, 'GA_NOT_INTEGRATED');
  assert.match(lost.error, /same key/);
  const row = await h.db.one('SELECT status, error_code, reference FROM ga_gst_requests WHERE id = $1', [lost.request_id]);
  assert.deepEqual([row.status, row.error_code, row.reference], ['accepted', 'GA_NOT_KEPT', liveArn('GSTR3B', '2027-01')], 'the log says what the GSP did');
  assert.equal((await itemOf('GSTR-3B', '2027-01')).status, 'upcoming');
  const v = ok(await linkView('gstr3b', '2027-01'), 'view');
  assert.deepEqual([v.filing.arn, v.filing.not_kept, v.filing.retry_key], [row.reference, true, kr]);
  await h.db.q(`UPDATE ga_connectors SET status = 'configured' WHERE book_id = $1 AND code = 'gsp'`, [CI]);
  const calls = seen.length;
  const kept = ok(await post('/gstr3b/2027-01/file', { idempotency_key: kr }), 'replayed');
  assert.deepEqual([kept.replayed, kept.arn, kept.item.status, kept.item.filed_reference], [true, row.reference, 'filed_confirmed', row.reference]);
  assert.equal(seen.length, calls, 'kept from what the GSP answered: not filed again');
  ok(await post('/gstr3b/2027-01/file', { idempotency_key: kr }), 'replayed again');
  const item = await itemOf('GSTR-3B', '2027-01');
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'compliance_item' AND entity_id = $1 AND action = 'confirm_filed'`, [item.id]), 1, 'kept once');
  assert.equal(ok(await linkView('gstr3b', '2027-01'), 'view').filing.not_kept, false);
});

test('the keep steps of a 2B pull and an IMS push fail once, and a replay keeps each, once', gate, async () => {
  const fault = table => `CREATE OR REPLACE FUNCTION zz_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'a fault made on purpose'; END $$;
    CREATE OR REPLACE TRIGGER zz_test_fault BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION zz_test_fault();`;
  const unfault = table => `DROP TRIGGER IF EXISTS zz_test_fault ON ${table}`;
  // the 2B pull
  const k2 = key('k2');
  await h.db.q(fault('ga_gstr2b_imports'));
  let lost;
  try { lost = code(await post('/gstr2b/2027-01/pull', { idempotency_key: k2 }), 409, 'GA_NOT_KEPT'); } finally { await h.db.q(unfault('ga_gstr2b_imports')); }
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_gstr2b_imports WHERE request_id = $1', [lost.request_id]), 0);
  const kept = ok(await post('/gstr2b/2027-01/pull', { idempotency_key: k2 }), 'kept');
  assert.deepEqual([kept.replayed, kept.import.origin, kept.import.request_id], [true, 'portal', lost.request_id]);
  ok(await post('/gstr2b/2027-01/pull', { idempotency_key: k2 }), 'again');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_gstr2b_imports WHERE request_id = $1', [lost.request_id]), 1, 'kept once');
  // the IMS push
  ok(await call('POST', '/general-accounting/gst/ims', { book_id: CI, doc_type: 'invoice', supplier_gstin: VEND, doc_no: 'GB/0101', action: 'pending' }, 'acct'), 'pending now');
  const ki = key('ki');
  await h.db.q(fault('ga_ims_actions'));
  let lostPush;
  try { lostPush = code(await post('/ims/push', { idempotency_key: ki }), 409, 'GA_NOT_KEPT'); } finally { await h.db.q(unfault('ga_ims_actions')); }
  const gb = () => h.db.one(`SELECT pushed_request_id FROM ga_ims_actions WHERE book_id = $1 AND doc_no = 'GB/0101'`, [CI]);
  assert.notEqual((await gb()).pushed_request_id, lostPush.request_id);
  const keptPush = ok(await post('/ims/push', { idempotency_key: ki }), 'kept');
  assert.deepEqual([keptPush.replayed, keptPush.marked], [true, 1]);
  assert.equal((await gb()).pushed_request_id, lostPush.request_id);
  ok(await post('/ims/push', { idempotency_key: ki }), 'again');
  const ga = (await h.db.one(`SELECT id FROM ga_ims_actions WHERE book_id = $1 AND doc_no = 'GB/0101'`, [CI])).id;
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'ims_action' AND entity_id = $1 AND action = 'push' AND after->>'pushed_request_id' = $2`,
    [ga, String(lostPush.request_id)]), 1, 'kept once');
});

test('the mode is the one a call was prepared for: prepared in one mode, it never goes out in another', gate, async () => {
  const before = await requests();
  const calls = seen.length;
  await assert.rejects(L.gaLinkCall(CI, { system: 'gst', operation: 'gstr1Save', subject: '2027-01', idempotencyKey: key('mode'), input: { period: '2027-01', payload: {} } }, ACT.acct,
    (p, ctx, input) => p.gstr1Save(ctx, input), { expectMode: 'test' }), e => e.status === 409 && e.body.code === 'GA_LINK_MODE_CHANGED');
  assert.equal(await requests(), before, 'nothing sent, nothing logged');
  assert.equal(seen.length, calls);
});

// ── Last: no secret anywhere it must not be ─────────────────────────────────────────────────────────────────────────

// Final review I3: the screen says General Accounting keeps no signatory PAN, so the PAN typed for an EVC OTP is never stored either.
test('no secret anywhere, and no signatory PAN: not in an answer, an audit row or the request log', gate, async () => {
  const where = {
    answers: JSON.stringify(answers),
    audit: JSON.stringify(await h.db.q('SELECT before, after, reason FROM ga_audit_log WHERE book_id = $1', [CI])),
    requests: JSON.stringify(await h.db.q('SELECT payload, summary, error, reference, subject FROM ga_gst_requests WHERE book_id = $1', [CI])),
  };
  assert.ok(answers.length > 60, `non-vacuous: ${answers.length} answers read`);
  for (const [place, text] of Object.entries(where)) {
    for (const secret of [KEY, LIVE_SESSION, LIVE_EVC, FAKE_ENV.GA_GSP_API_KEY, FAKE_ENV.GA_GSP_API_SECRET, 'fictional-base-4471', PAN]) {
      assert.ok(!text.includes(secret), `${place} holds ${secret.slice(0, 10)}…`);
    }
  }
  assert.doesNotMatch(where.requests, /"(evc_otp|otp|password|token)"\s*:/, 'no OTP or session kept with a request');
  assert.doesNotMatch(where.answers, /"(token|password|secret_enc|token_enc|evc_otp)"\s*:/);
});
