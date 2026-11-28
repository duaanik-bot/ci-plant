// General Accounting — Compliance on a real database (design 2026-11-20 §8.3, §10, §11). Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-compliance.test.js
//
// One boot for the file. In order: the tax profile; the rules registry (the seed, maker ≠ checker, the review note a
// confirmation needs, supersede and the refused overlap, retire); tax codes and HSN/SAC; the calendar (generated, kept, set aside
// and brought back, moved, recorded as filed, never confirmed without an integration — by the API or the database); the GST
// returns data from vouchers made through gaCreateTaxedDraft and posted the normal way (GSTR-1 and its JSON, GSTR-1A, GSTR-3B
// against the books, GSTR-2B with IMS, the ITC register with rule 37, rule 42, inverted duty, GSTR-9, e-invoice and e-way bill);
// TDS (the register, challans and their links, interest, Form 140, 26AS); connectors (variable names, never values); who may;
// and the demo seed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h, V, C, G, D, TR, AC;
let CI, DP;
let ACT;
const L = {};                    // ledger ids by name
const VCH = {};                  // voucher ids by name
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const BOOK_GSTIN = gstinOf('03', 'AAZPD0001Q');      // invented, as every identity here
const CUST_GSTIN = gstinOf('03', 'AAACZ1234C');
const VEND_GSTIN = gstinOf('06', 'AABCG4321T');
const tx = fn => h.db.tx(fn);
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); };

before(async () => {
  if (!ON) return;
  h = await gaBootPg('compliance', { stakeholders: true });
  V = await import('./ga-vouchers.js');
  C = await import('./ga-compliance.js');
  G = await import('./ga-compliance-gst.js');
  D = await import('./ga-compliance-tds.js');
  TR = await import('./ga-tax-rules.js');
  AC = await import('./ga-access.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (name, group, extra = {}) => {
    const r = ok(await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name }, 'acct'), name);
    const sets = Object.entries(extra);
    if (sets.length) await h.db.q(`UPDATE ga_ledgers SET ${sets.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [r.ledger.id, ...sets.map(([, v]) => v)]);
    L[name] = r.ledger.id;
  };
  await ledger('Sales of Cartons (Demo)', 'SalesAccounts');
  await ledger('Board Purchases (Demo)', 'PurchaseAccounts');
  await ledger('Demo Bank Current A/c (Demo)', 'BankAccounts');
  await ledger('Output CGST (Demo)', 'DutiesTaxes', { tax_role: 'output_cgst' });
  await ledger('Output SGST (Demo)', 'DutiesTaxes', { tax_role: 'output_sgst' });
  await ledger('Output IGST (Demo)', 'DutiesTaxes', { tax_role: 'output_igst' });
  await ledger('Input IGST (Demo)', 'DutiesTaxes', { tax_role: 'input_igst' });
  await ledger('TDS Payable (Demo)', 'DutiesTaxes', { tax_role: 'tds_payable' });
  await ledger('TDS Receivable (Demo)', 'LoansAdvancesAsset', { tax_role: 'tds_receivable' });
  await ledger('Northwind Remedies Pvt Ltd (Demo)', 'SundryDebtors', { gstin: CUST_GSTIN, pan: CUST_GSTIN.slice(2, 12), state_code: '03' });
  await ledger('Walk-in Customers (Demo)', 'SundryDebtors');
  await ledger('Greyleaf Boards Pvt Ltd (Demo)', 'SundryCreditors', { gstin: VEND_GSTIN, pan: VEND_GSTIN.slice(2, 12), state_code: '06' });
  await ledger('Rapid Roadways Transport (Demo)', 'SundryCreditors', { pan: 'AABFR2468M', state_code: '03' });
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  const roles = async (key, book) => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, book]))?.roles ?? [];
  ACT = {};
  for (const key of ['md', 'acct', 'appr2', 'viewer', 'ca', 'dpOnly']) ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles: await roles(key, key === 'dpOnly' ? DP : CI) };
});

after(async () => { await h?.close(); });

// ── The tax profile ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the tax profile: defaults from the billing entity, saved by the compliance team or an admin, checked, audited', gate, async () => {
  const view = ok(await h.call('GET', `/general-accounting/books/${CI}/tax-profile`, null, 'viewer'), 'view');
  assert.equal(view.profile, null);
  const entity = await h.db.one('SELECT e.gstin, e.state_code FROM ga_books b JOIN billing_entities e ON e.id = b.billing_entity_id WHERE b.id = $1', [CI]);
  if (entity.gstin) assert.equal(view.from.gstin, 'billing_entity', 'a blank profile shows the billing entity\'s GSTIN as its default');
  assert.equal(view.effective.gst_filing, 'unknown');
  assert.ok(view.to_confirm.some(t => t.field === 'gst_filing'));
  code(await h.call('PUT', `/general-accounting/books/${CI}/tax-profile`, { gstin: BOOK_GSTIN }, 'viewer'), 403, 'GA_FORBIDDEN');
  code(await h.call('PUT', `/general-accounting/books/${CI}/tax-profile`, { gstin: BOOK_GSTIN, pan: 'AAZPD0002R' }, 'acct'), 400, 'GA_BAD_INPUT');
  const saved = ok(await h.call('PUT', `/general-accounting/books/${CI}/tax-profile`,
    { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', tds_deductor: 'yes', tan: 'PTLD12345E' }, 'acct'), 'save');
  assert.equal(saved.effective.gstin, BOOK_GSTIN);
  assert.equal(saved.effective.pan, 'AAZPD0001Q');
  assert.equal(saved.effective.state_code, '03');
  assert.equal(saved.from.gstin, 'profile');
  assert.deepEqual(saved.warnings, []);
  ok(await h.call('PUT', `/general-accounting/books/${CI}/tax-profile`,
    { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', tds_deductor: 'yes', tan: 'PTLD12345E', aato_band: 'upto_5cr' }, 'md'), 'an admin may');
  const audit = await h.db.q(`SELECT action, user_name FROM ga_audit_log WHERE entity = 'tax_profile' AND book_id = $1 ORDER BY id`, [CI]);
  assert.deepEqual(audit.map(a => a.action), ['create', 'update']);
});

// ── The rules registry ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const rulesOf = async () => ok(await h.call('GET', `/general-accounting/tax-rules?book=${CI}`, null, 'viewer'), 'rules').rules;
const ruleId = async (key, version = 1) => (await rulesOf()).find(r => r.rule_key === key && r.version === version).id;
const review = (id, who, body) => h.call('POST', `/general-accounting/tax-rules/${id}/review`, body, who);

test('the seed: proposed, sourced, once; nothing proposed drives anything', gate, async () => {
  code(await h.call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'viewer'), 403, 'GA_FORBIDDEN');
  assert.equal(ok(await h.call('GET', `/general-accounting/tax-rules?book=${CI}`, null, 'viewer'), 'before').seed_missing, 67, 'design §10 and S3: 32; the income-tax research of 2026-11-21: 35');
  const first = ok(await h.call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'acct'), 'seed');
  assert.equal(ok(await h.call('GET', `/general-accounting/tax-rules?book=${CI}`, null, 'viewer'), 'after').seed_missing, 0);
  assert.equal(first.created.length, 67);
  assert.equal(ok(await h.call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'acct'), 'again').created.length, 0, 'run twice, written once');
  const rules = await rulesOf();
  assert.equal(rules.length, 67);
  assert.ok(rules.every(r => r.status === 'proposed' && r.proposed_by === ACT.acct.name));
  assert.equal(rules.find(r => r.rule_key === 'IN.GST.RATE.4819' && r.version === 2).supersedes_id, rules.find(r => r.rule_key === 'IN.GST.RATE.4819' && r.version === 1).id);
  assert.deepEqual(await tx(qc => TR.gaActiveRules(qc, CI, { date: '2027-01-15' })), [], 'a proposed rule drives nothing');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'tax_rule' AND action = 'propose' AND book_id = $1`, [CI])).n, 67);
});

test('review: maker ≠ checker, a reviewer\'s right, a reason to reject, who confirmed a rule that needs it; then the verified ones go active', gate, async () => {
  const gstr1 = await ruleId('IN.GST.RETURN.GSTR1');
  code(await review(gstr1, 'acct', { decision: 'approve' }), 403, 'GA_OWN_VOUCHER');
  code(await review(gstr1, 'viewer', { decision: 'approve' }), 403, 'GA_FORBIDDEN');
  code(await review(gstr1, 'ca', { decision: 'approve' }), 403, 'GA_FORBIDDEN');
  code(await review(gstr1, 'md', { decision: 'reject' }), 400, 'GA_REASON_REQUIRED');
  const approved = ok(await review(gstr1, 'md', { decision: 'approve' }), 'approve');
  assert.equal(approved.rule.status, 'active');
  assert.equal(approved.rule.reviewed_by, ACT.md.name);
  code(await review(gstr1, 'md', { decision: 'approve' }), 409, 'GA_BAD_TRANSITION');
  const cardboard = await ruleId('IN.GST.RATE.4810');
  code(await review(cardboard, 'md', { decision: 'approve' }), 400, 'GA_REASON_REQUIRED');
  ok(await review(cardboard, 'md', { decision: 'approve', note: 'Confirmed by the CA (Demo) on 2026-11-20' }), 'with who confirmed it');
  for (const r of (await rulesOf()).filter(x => x.status === 'proposed' && x.confidence === 'verified').sort((a, b) => a.version - b.version)) {
    ok(await review(r.id, 'md', { decision: 'approve', note: 'Demo review on the local preview' }), `${r.rule_key} v${r.version}`);
  }
  const live = await tx(qc => TR.gaActiveRules(qc, CI, { date: '2027-01-15' }));
  assert.ok(live.some(r => r.rule_key === 'IN.GST.RETURN.GSTR3B'));
  assert.ok(live.some(r => r.rule_key === 'IN.GST.RATE.4819' && r.version === 2));
  assert.ok(!live.some(r => r.rule_key === 'IN.GST.RATE.4819' && r.version === 1), 'v1\'s window has ended');
  assert.ok(!live.some(r => r.rule_key === 'IN.TCS.SCRAP'), 'a rule to confirm is not active until someone confirms it');
  // an advisor may propose, and may withdraw what they proposed
  const proposed = ok(await h.call('POST', '/general-accounting/tax-rules', {
    book_id: CI, rule_key: 'IN.GST.RATE.9999', area: 'gst_rate', title: 'A test rate (Demo)', applicability: 'Test', params: { hsn_prefixes: ['9999'], rate: 5 },
    effective_from: '2027-04-01', change_reason: 'A test proposal (Demo)',
  }, 'ca'), 'propose').rule;
  code(await review(proposed.id, 'ca', { decision: 'approve' }), 403, 'GA_FORBIDDEN');
  assert.equal(ok(await review(proposed.id, 'ca', { decision: 'reject', note: 'Withdrawn (Demo)' }), 'withdraw').rule.status, 'rejected');
  code(await h.call('POST', '/general-accounting/tax-rules', { book_id: CI, rule_key: 'IN.X.Y', area: 'other', title: 't', applicability: 't', effective_from: '2027-04-01' }, 'acct'), 400, 'GA_REASON_REQUIRED');
});

test('versions: a new one supersedes the one in force from its first day; an overlap is refused; retire takes one out', gate, async () => {
  const v3 = ok(await h.call('POST', '/general-accounting/tax-rules', {
    book_id: CI, rule_key: 'IN.GST.RATE.4819', area: 'gst_rate', title: 'Cartons (HSN 4819 10, 4819 20): GST 5% (Demo re-statement)', params: { hsn_prefixes: ['481910', '481920'], rate: 5 },
    applicability: 'Test', effective_from: '2027-04-01', change_reason: 'A new financial year (Demo)',
  }, 'acct'), 'propose v3').rule;
  assert.equal(v3.version, 3);
  const v2 = (await rulesOf()).find(r => r.rule_key === 'IN.GST.RATE.4819' && r.version === 2);
  assert.equal(v3.supersedes_id, v2.id);
  code(await review(v3.id, 'md', { decision: 'approve' }), 400, 'GA_REASON_REQUIRED');
  const done = ok(await review(v3.id, 'md', { decision: 'approve', note: 'Re-stated for the new year; confirmed by the CA (Demo)' }), 'approve v3');
  assert.equal(done.superseded.id, v2.id);
  assert.equal(done.superseded.effective_to, '2027-03-31', 'v2 ends the day before v3 begins');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'tax_rule' AND entity_id = $1 AND action = 'supersede'`, [v2.id])).n, 1);
  const history = ok(await h.call('GET', `/general-accounting/tax-rules/${v3.id}`, null, 'viewer'), 'history');
  assert.deepEqual(history.versions.map(v => v.version), [3, 2, 1]);
  assert.ok(history.history.some(a => a.action === 'supersede'));
  const t1 = ok(await h.call('POST', '/general-accounting/tax-rules', { book_id: CI, rule_key: 'IN.TEST.OVERLAP', area: 'other', title: 'A test (Demo)', applicability: 'Test',
    effective_from: '2027-01-01', change_reason: 'A test (Demo)' }, 'acct'), 't1').rule;
  ok(await review(t1.id, 'md', { decision: 'approve', note: 'Test (Demo)' }), 'approve t1');
  const t2 = ok(await h.call('POST', '/general-accounting/tax-rules', { book_id: CI, rule_key: 'IN.TEST.OVERLAP', area: 'other', title: 'A test (Demo)', applicability: 'Test',
    effective_from: '2026-12-01', change_reason: 'Starts earlier (Demo)' }, 'acct'), 't2').rule;
  code(await review(t2.id, 'md', { decision: 'approve', note: 'Test (Demo)' }), 409, 'GA_BAD_TRANSITION');
  code(await h.call('POST', `/general-accounting/tax-rules/${t1.id}/retire`, {}, 'md'), 400, 'GA_REASON_REQUIRED');
  code(await h.call('POST', `/general-accounting/tax-rules/${t1.id}/retire`, { reason: 'x' }, 'viewer'), 403, 'GA_FORBIDDEN');
  assert.equal(ok(await h.call('POST', `/general-accounting/tax-rules/${t1.id}/retire`, { reason: 'Not needed (Demo)' }, 'md'), 'retire').rule.status, 'retired');
  ok(await review(t2.id, 'md', { decision: 'approve', note: 'Test (Demo)' }), 'with t1 retired, t2 goes in');
  code(await h.call('POST', '/general-accounting/tax-rules', { book_id: CI, rule_key: 'IN.TEST.OVERLAP', area: 'gst_rate', title: 't', applicability: 't',
    params: { hsn_prefixes: ['12'], rate: 5 }, effective_from: '2027-04-01', change_reason: 'x' }, 'acct'), 400, 'GA_BAD_INPUT');
});

// ── Tax codes and HSN/SAC ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('tax codes and HSN/SAC: the defaults with the book\'s tax ledgers, one code each, ledgers of this book only; rate history from the rules', gate, async () => {
  code(await h.call('POST', `/general-accounting/books/${CI}/tax-codes/seed`, {}, 'viewer'), 403, 'GA_FORBIDDEN');
  assert.equal(ok(await h.call('POST', `/general-accounting/books/${CI}/tax-codes/seed`, {}, 'acct'), 'seed').created.length, 17, 'with TDS-INTEREST and TDS-BENEFIT');
  const { codes } = ok(await h.call('GET', `/general-accounting/tax-codes?book=${CI}`, null, 'viewer'), 'codes');
  const gst18 = codes.find(c => c.code === 'GST18');
  assert.equal(gst18.rate, 18);
  assert.equal(gst18.default_ledgers.output_cgst, L['Output CGST (Demo)']);
  assert.equal(codes.find(c => c.code === 'TDS-CONTRACT').default_ledgers.tds_payable, L['TDS Payable (Demo)']);
  code(await h.call('POST', '/general-accounting/tax-codes', { book_id: CI, code: 'GST18', kind: 'gst', label: 'x' }, 'acct'), 409, 'GA_EXISTS');
  const dpLedger = (await h.db.one('SELECT id FROM ga_ledgers WHERE book_id = $1 LIMIT 1', [DP])).id;
  code(await h.call('PUT', `/general-accounting/tax-codes/${gst18.id}`, { default_ledgers: { output_cgst: dpLedger } }, 'acct'), 409, 'GA_WRONG_BOOK');
  assert.equal(ok(await h.call('PUT', `/general-accounting/tax-codes/${gst18.id}`, { label: 'GST 18% (Demo)' }, 'acct'), 'update').code.label, 'GST 18% (Demo)');
  const made = ok(await h.call('POST', '/general-accounting/tax-codes', { book_id: CI, code: 'GST-NEW', kind: 'gst', label: 'x', rule_key: 'IN.GST.RATE.0000' }, 'acct'), 'warn');
  assert.equal(made.warnings.length, 1, 'a code naming a rule the book lacks is a warning');
  ok(await h.call('POST', '/general-accounting/hsn-codes', { book_id: CI, code: '481910', description: 'Cartons (Demo)', gst_rule_key: 'IN.GST.RATE.4819', uqc: 'NOS' }, 'acct'), 'hsn');
  code(await h.call('POST', '/general-accounting/hsn-codes', { book_id: CI, code: '481910', description: 'Again' }, 'acct'), 409, 'GA_EXISTS');
  code(await h.call('POST', '/general-accounting/hsn-codes', { book_id: CI, code: '998912', description: 'Printing', kind: 'goods' }, 'acct'), 400, 'GA_BAD_INPUT');
  const { codes: hsn } = ok(await h.call('GET', `/general-accounting/hsn-codes?book=${CI}`, null, 'viewer'), 'hsn list');
  assert.deepEqual(hsn[0].history.filter(x => x.rule_key === 'IN.GST.RATE.4819').map(x => [x.version, x.rate, x.status]), [[3, 5, 'active'], [2, 5, 'active'], [1, 12, 'active']]);
  assert.equal(hsn[0].rate_today, 5);
});

// ── The calendar ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const itemOf = async (kind, period) => h.db.one('SELECT * FROM ga_compliance_items WHERE book_id = $1 AND kind = $2 AND period_key = $3', [CI, kind, period]);

test('the calendar: generated from the active rules and the profile, kept on a re-run, set aside and back when the profile changes', gate, async () => {
  code(await h.call('POST', `/general-accounting/books/${CI}/compliance/generate`, {}, 'viewer'), 403, 'GA_FORBIDDEN');
  const made = ok(await h.call('POST', `/general-accounting/books/${CI}/compliance/generate`, {}, 'acct'), 'generate');
  assert.ok(made.created.length > 10, `${made.created.length} items`);
  const cal = ok(await h.call('GET', `/general-accounting/compliance/calendar?book=${CI}`, null, 'viewer'), 'calendar');
  assert.ok(cal.items.filter(i => i.kind === 'GSTR-1').every(i => i.due_on.endsWith('-11')));
  assert.ok(cal.items.filter(i => i.kind === 'TDS deposit').every(i => i.due_on.endsWith('-07') || i.due_on.endsWith('-04-30')));
  assert.ok(cal.items.some(i => i.kind === 'Form 140'));
  // a fixed day, through the function: exact dates
  const at = await tx((qc, oc) => C.gaGenerateCalendar(qc, oc, CI, ACT.acct, { today: '2027-01-15' }));
  assert.equal((await itemOf('GSTR-1', '2027-01')).due_on, '2027-02-11');
  assert.equal((await itemOf('GSTR-3B', '2027-01')).due_on, '2027-02-20');
  assert.equal((await itemOf('TDS deposit', '2027-03')).due_on, '2027-04-30');
  assert.equal((await itemOf('Form 140', '2026-27-Q4')).due_on, '2027-05-31');
  assert.ok(at.created.length >= 0);
  assert.deepEqual((await tx((qc, oc) => C.gaGenerateCalendar(qc, oc, CI, ACT.acct, { today: '2027-01-15' }))).created, [], 'a re-run adds nothing');
  // QRMP: the monthly items not yet touched are set aside, the quarter's come in (Punjab: 3B on the 24th)
  await tx((qc, oc) => C.gaSaveTaxProfile(qc, oc, CI, { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'qrmp', tds_deductor: 'yes', tan: 'PTLD12345E', aato_band: 'upto_5cr' }, ACT.acct));
  const q = await tx((qc, oc) => C.gaGenerateCalendar(qc, oc, CI, ACT.acct, { today: '2027-01-15' }));
  assert.ok(q.set_aside.includes('GSTR-1|2027-02'));
  assert.equal((await itemOf('GSTR-1', '2027-02')).status, 'not_applicable');
  assert.equal((await itemOf('GSTR-3B', '2026-27-Q4')).due_on, '2027-04-24');
  assert.equal((await itemOf('PMT-06', '2027-01')).due_on, '2027-02-25');
  await tx((qc, oc) => C.gaSaveTaxProfile(qc, oc, CI, { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', tds_deductor: 'yes', tan: 'PTLD12345E', aato_band: 'upto_5cr' }, ACT.acct));
  const back = await tx((qc, oc) => C.gaGenerateCalendar(qc, oc, CI, ACT.acct, { today: '2027-01-15' }));
  assert.ok(back.updated.includes('GSTR-1|2027-02'), 'what the calendar set aside comes back');
  assert.equal((await itemOf('GSTR-1', '2027-02')).status, 'upcoming');
  assert.ok(back.set_aside.includes('PMT-06|2027-01'));
  const audit = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'compliance_calendar' AND book_id = $1`, [CI]);
  assert.ok(audit.length >= 5 && audit.every(a => a.action === 'generate'));
});

test('items: moved by the compliance team, recorded as filed (always "not confirmed by an integration"), never confirmed without one', gate, async () => {
  const item = await itemOf('GSTR-3B', '2027-01');
  const move = (status, who = 'acct', note) => h.call('PUT', `/general-accounting/compliance-items/${item.id}/status`, { status, note }, who);
  code(await move('in_preparation', 'viewer'), 403, 'GA_FORBIDDEN');
  assert.equal(ok(await move('in_preparation'), 'start').item.status, 'in_preparation');
  assert.equal(ok(await move('prepared', 'ca'), 'prepared by the CA').item.prepared_by, ACT.ca.name);
  code(await move('filed_confirmed'), 409, 'GA_BAD_TRANSITION');
  code(await move('filed_outside'), 400, 'GA_BAD_INPUT');
  code(await move('not_applicable'), 400, 'GA_REASON_REQUIRED');
  const today = (await h.db.one(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).d;
  const record = body => h.call('POST', `/general-accounting/compliance-items/${item.id}/record-filed`, body, 'acct');
  code(await record({ filed_on: today }), 400, 'GA_BAD_INPUT');
  code(await record({ reference: 'AA031227000001X', filed_on: '2999-01-01' }), 400, 'GA_BAD_DATE');
  const dpDoc = (await h.db.one(`INSERT INTO ga_documents (book_id, kind, file_name, size_bytes, sha256) VALUES ($1, 'filing_ack', 'ack (Demo).pdf', 1, $2) RETURNING id`,
    [DP, 'a'.repeat(64)])).id;
  code(await record({ reference: 'AA031227000001X', filed_on: today, document_id: dpDoc }), 409, 'GA_WRONG_BOOK');
  const ciDoc = (await h.db.one(`INSERT INTO ga_documents (book_id, kind, file_name, size_bytes, sha256) VALUES ($1, 'filing_ack', 'ack (Demo).pdf', 1, $2) RETURNING id`,
    [CI, 'b'.repeat(64)])).id;
  const filed = ok(await record({ reference: 'AA031227000001X (Demo)', filed_on: today, document_id: ciDoc }), 'record').item;
  assert.equal(filed.status, 'filed_outside');
  assert.equal(filed.filed_text, `Recorded by ${ACT.acct.name} — not confirmed by an integration`);
  const cal = ok(await h.call('GET', `/general-accounting/compliance/calendar?book=${CI}&from=2027-01-01&to=2027-03-31`, null, 'viewer'), 'calendar');
  const shown = cal.items.find(i => i.id === item.id);
  assert.equal(shown.filed_text, filed.filed_text);
  assert.deepEqual(shown.documents.map(d => d.id), [ciDoc]);
  // the database refuses "confirmed" without a configured integration of the same book
  await assert.rejects(h.db.q(`UPDATE ga_compliance_items SET status = 'filed_confirmed', confirmed_by_integration = 'gsp' WHERE id = $1`, [item.id]),
    e => e.code === 'P0001' && e.detail === 'GA_NOT_INTEGRATED');
  await assert.rejects(h.db.q(`UPDATE ga_compliance_items SET status = 'filed_confirmed' WHERE id = $1`, [item.id]),
    e => e.code === 'P0001' && e.detail === 'GA_NOT_INTEGRATED', 'the guard refuses before the Foundation\'s CHECK is reached');
  await tx(async qc => {
    await qc(`INSERT INTO ga_connectors (book_id, code, status) VALUES ($1, 'gsp', 'configured')`, [CI]);
    await qc(`UPDATE ga_compliance_items SET status = 'filed_confirmed', confirmed_by_integration = 'gsp' WHERE id = $1`, [item.id]);
    throw Object.assign(new Error('rollback'), { rollback: true });
  }).catch(e => { if (!e.rollback) throw e; });
  assert.equal((await itemOf('GSTR-3B', '2027-01')).status, 'filed_outside', 'rolled back');
  code(await move('prepared'), 400, 'GA_REASON_REQUIRED');
  assert.equal(ok(await move('prepared', 'acct', 'Recorded against the wrong period (Demo)'), 'undo').item.filed_reference, null);
  ok(await record({ reference: 'AA031227000001X (Demo)', filed_on: today }), 'record again');
  const owner = (who, user) => h.call('PUT', `/general-accounting/compliance-items/${item.id}/owner`, { user_id: user }, who);
  assert.equal(ok(await owner('acct', h.users.appr2.id), 'owner').item.owner_user_id, h.users.appr2.id);
  code(await owner('acct', h.users.plant.id), 409, 'GA_BAD_INPUT');
  const actions = (await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'compliance_item' AND entity_id = $1 ORDER BY id`, [item.id])).map(a => a.action);
  assert.deepEqual(actions, ['status', 'status', 'record_filed', 'undo_filed', 'record_filed', 'assign']);
  const upcoming = ok(await h.call('GET', `/general-accounting/compliance/upcoming?book=${CI}&days=30`, null, 'viewer'), 'upcoming');
  assert.ok(Array.isArray(upcoming.items));
});

// ── GST returns data, from vouchers made and posted the normal way ───────────────────────────────────────────────────────────────

const make = (spec, who = 'acct') => tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, { book_id: CI, ...spec }, ACT[who]));
const postIt = async (spec) => {
  const draft = await make(spec);
  const sent = await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, draft.id, ACT.acct));
  if (sent.status === 'posted') return sent;
  return tx((qc, oc) => V.gaApproveVoucher(qc, oc, draft.id, ACT.md));
};
const gst = (taxable, rate, inter) => {
  const tax = Math.round((taxable * rate) / 100);
  return inter ? { igst: tax, cgst: 0, sgst: 0, tax } : { igst: 0, cgst: tax - Math.floor(tax / 2), sgst: Math.floor(tax / 2), tax };
};
const sale = ({ party, taxable, rate, pos, gstin, type = 'sales', ref, supply }) => {
  const g = gst(taxable, rate, pos !== '03');
  const dr = type === 'credit_note' ? 'credit_paise' : 'debit_paise';
  const cr = type === 'credit_note' ? 'debit_paise' : 'credit_paise';
  const lines = [
    { ledger_id: L[party], [dr]: taxable + g.tax, bill_ref: ref, bill_date: '2027-01-10' },
    { ledger_id: L['Sales of Cartons (Demo)'], [cr]: taxable },
    ...(g.igst ? [{ ledger_id: L['Output IGST (Demo)'], [cr]: g.igst }] : [{ ledger_id: L['Output CGST (Demo)'], [cr]: g.cgst }, { ledger_id: L['Output SGST (Demo)'], [cr]: g.sgst }]),
  ];
  return {
    voucher_type: type, voucher_date: '2027-01-10', narration: `${type} (Demo)`, reference: ref, party_ledger_id: L[party], lines,
    taxes: [{ line_no: 2, tax_kind: 'gst', direction: 'outward', hsn_sac: '481910', description: 'Printed cartons (Demo)', taxable_value_paise: taxable, rate,
      cgst_paise: g.cgst, sgst_paise: g.sgst, igst_paise: g.igst, place_of_supply: pos, supply_type: supply ?? (gstin ? 'b2b' : 'b2c'), party_gstin: gstin ?? null }],
  };
};

test('the fixtures: sales to registered and unregistered buyers, a credit note, a reversed sale, a purchase, a purchase with TDS, a receipt with TDS', gate, async () => {
  VCH.b2b = (await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 10000000, rate: 5, pos: '03', gstin: CUST_GSTIN, ref: 'S1' }))).id;
  VCH.b2cl = (await postIt(sale({ party: 'Walk-in Customers (Demo)', taxable: 20000000, rate: 5, pos: '06', ref: 'S2' }))).id;
  VCH.b2cs = (await postIt(sale({ party: 'Walk-in Customers (Demo)', taxable: 1000000, rate: 18, pos: '03', ref: 'S3' }))).id;
  VCH.cn = (await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 1000000, rate: 5, pos: '03', gstin: CUST_GSTIN, type: 'credit_note', ref: 'C1' }))).id;
  VCH.gone = (await postIt(sale({ party: 'Northwind Remedies Pvt Ltd (Demo)', taxable: 500000, rate: 18, pos: '03', gstin: CUST_GSTIN, ref: 'S5' }))).id;
  await tx((qc, oc) => V.gaReverseVoucher(qc, oc, VCH.gone, ACT.md, { date: '2027-01-12', reason: 'Raised twice (Demo)' }));
  VCH.purchase = (await postIt({
    voucher_type: 'purchase', voucher_date: '2027-01-05', narration: 'Board (Demo)', reference: 'GB/0101', party_ledger_id: L['Greyleaf Boards Pvt Ltd (Demo)'],
    lines: [{ ledger_id: L['Board Purchases (Demo)'], debit_paise: 5000000 }, { ledger_id: L['Input IGST (Demo)'], debit_paise: 900000 },
      { ledger_id: L['Greyleaf Boards Pvt Ltd (Demo)'], credit_paise: 5900000, bill_ref: 'GB/0101', bill_date: '2027-01-05' }],
    taxes: [{ line_no: 1, tax_kind: 'gst', direction: 'inward', hsn_sac: '4810', description: 'Coated board (Demo)', taxable_value_paise: 5000000, rate: 18,
      igst_paise: 900000, place_of_supply: '03', supply_type: 'b2b', party_gstin: VEND_GSTIN, itc_eligibility: 'eligible' }],
  })).id;
  VCH.tds = (await postIt({
    voucher_type: 'purchase', voucher_date: '2027-01-20', narration: 'Freight (Demo)', reference: 'RR-77', party_ledger_id: L['Rapid Roadways Transport (Demo)'],
    lines: [{ ledger_id: L['Board Purchases (Demo)'], debit_paise: 4000000 }, { ledger_id: L['Rapid Roadways Transport (Demo)'], credit_paise: 3920000 },
      { ledger_id: L['TDS Payable (Demo)'], credit_paise: 80000 }],
    taxes: [{ tax_kind: 'tds', direction: 'payable', rule_key: 'IN.TDS.393.CONTRACT', section_code: '393(1) 6(i)', taxable_value_paise: 4000000, rate: 2,
      withheld_paise: 80000, party_pan: 'AABFR2468M', deductee_kind: 'firm' }],
  })).id;
  VCH.receipt = (await postIt({
    voucher_type: 'receipt', voucher_date: '2027-02-10', narration: 'Receipt (Demo)', party_ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'],
    lines: [{ ledger_id: L['Demo Bank Current A/c (Demo)'], debit_paise: 10300000 }, { ledger_id: L['TDS Receivable (Demo)'], debit_paise: 200000 },
      { ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'], credit_paise: 10500000, bill_ref: 'S1' }],
    taxes: [{ tax_kind: 'tds', direction: 'receivable', section_code: '393(1)', taxable_value_paise: 10000000, rate: 2, withheld_paise: 200000, party_pan: CUST_GSTIN.slice(2, 12) }],
  })).id;
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE book_id = $1 AND status = 'posted'`, [CI])).n, 9, 'eight entries and a reversal');
});

test('GSTR-1 from the books: the sections, documents issued with the cancelled one, every figure keeping its vouchers; the JSON is an audited export', gate, async () => {
  const d = ok(await h.call('GET', `/general-accounting/gst/gstr1?book=${CI}&period=2027-01`, null, 'viewer'), 'gstr1');
  const s = d.sections;
  assert.deepEqual(s.b2b.map(x => x.voucher_id), [VCH.b2b], 'the reversed sale is void');
  assert.deepEqual(s.b2cl.map(x => x.voucher_id), [VCH.b2cl]);
  assert.deepEqual(s.b2cs.map(x => [x.supply, x.place_of_supply, x.rate, x.taxable_value_paise, x.voucher_ids]), [['INTRA', '03', 18, 1000000, [VCH.b2cs]]]);
  assert.deepEqual(s.cdnr.map(x => [x.voucher_id, x.note_type]), [[VCH.cn, 'C']]);
  const inv = s.docs.find(x => x.doc_type === 'Invoices for outward supply');
  assert.deepEqual([inv.total, inv.cancelled, inv.net_issued], [4, 1, 3]);
  assert.equal(d.documents[VCH.b2b].party_name, 'Northwind Remedies Pvt Ltd (Demo)');
  assert.equal(d.rule.rule_key, 'IN.GST.RETURN.GSTR1');
  assert.match(d.format_note, /FORMAT TO CONFIRM/);
  code(await h.call('POST', '/general-accounting/gst/gstr1/export', { book_id: CI, period: '2027-01' }, 'viewer'), 403, 'GA_FORBIDDEN');
  const out = ok(await h.call('POST', '/general-accounting/gst/gstr1/export', { book_id: CI, period: '2027-01' }, 'acct'), 'export');
  assert.equal(out.json.gstin, BOOK_GSTIN);
  assert.equal(out.json.b2b[0].ctin, CUST_GSTIN);
  assert.equal(out.json.b2cl[0].pos, '06');
  assert.deepEqual([out.json.exp, out.json.cdnur], [[], []], 'tables 6A and 9B carried, empty in a month with no export and no note to an unregistered buyer');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'gstr1' AND action = 'export' AND book_id = $1`, [CI])).n, 1);
  code(await h.call('GET', `/general-accounting/gst/gstr1?book=${CI}&period=2027-13`, null, 'viewer'), 400, 'GA_BAD_INPUT');
});

test('GSTR-1A: what changed in a period recorded as filed — cancelled and added after the filing was recorded', gate, async () => {
  const item = await itemOf('GSTR-1', '2027-01');
  const yesterday = (await h.db.one(`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::text AS d`)).d;
  await tx((qc, oc) => C.gaRecordFiled(qc, oc, item.id, { reference: 'AA031227000002Y (Demo)', filed_on: yesterday }, ACT.acct));
  const a = ok(await h.call('GET', `/general-accounting/gst/gstr1a?book=${CI}&period=2027-01`, null, 'viewer'), 'gstr1a');
  const byId = Object.fromEntries(a.amendments.map(x => [x.voucher_id, x.change]));
  assert.equal(byId[VCH.gone], 'cancelled_after_filing');
  assert.equal(byId[VCH.b2b], 'added_after_filing');
  assert.match(a.amendments[0].where, /GSTR-1A|later GSTR-1/);
});

test('GSTR-3B against the books: 3.1, 3.2 and table 4 tie to the tax ledgers to the paisa', gate, async () => {
  const d = ok(await h.call('GET', `/general-accounting/gst/gstr3b?book=${CI}&period=2027-01`, null, 'viewer'), 'gstr3b');
  assert.equal(d.t31.a.taxable_value_paise, 10000000 + 20000000 + 1000000 - 1000000);
  assert.equal(d.t31.a.igst_paise, 1000000);
  assert.deepEqual(d.t32.map(x => [x.place_of_supply, x.igst_paise]), [['06', 1000000]]);
  assert.equal(d.t4.a5_all_other.igst_paise, 900000);
  for (const row of d.vs_books) assert.equal(row.difference_paise, 0, `${row.role}: books ${row.books_paise} vs return ${row.return_paise}`);
  assert.match(d.lock_note, /GSTR-1A/);
  assert.ok(d.t31.a.voucher_ids.includes(VCH.cn));
});

test('GSTR-2B: a file brought in (superseding the last), matched against the purchase register; IMS recorded here with a reason to reject', gate, async () => {
  const line = { section: 'b2b', doc_type: 'invoice', doc_no: 'GB-101', supplier_gstin: VEND_GSTIN, supplier_name: 'Greyleaf Boards Pvt Ltd (Demo)', doc_date: '2027-01-05',
    doc_value_paise: 5900000, place_of_supply: '03', taxable_value_paise: 5000000, igst_paise: 900000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0, itc_available: 'yes' };
  const extra = { ...line, doc_no: 'GB-999', doc_value_paise: 118000, taxable_value_paise: 100000, igst_paise: 18000 };
  const body = { book_id: CI, period_key: '2027-01', file_name: 'GSTR2B_012027 (Demo).json', file_sha256: 'c'.repeat(64), source_format: 'json', lines: [line, extra] };
  code(await h.call('POST', '/general-accounting/gst/gstr2b/import', body, 'viewer'), 403, 'GA_FORBIDDEN');
  const first = ok(await h.call('POST', '/general-accounting/gst/gstr2b/import', body, 'acct'), 'import');
  const again = ok(await h.call('POST', '/general-accounting/gst/gstr2b/import', body, 'acct'), 'import again');
  assert.deepEqual(again.superseded, [first.import.id]);
  assert.equal(again.warnings.length, 1, 'the same file twice: a warning');
  const d = ok(await h.call('GET', `/general-accounting/gst/gstr2b?book=${CI}&period=2027-01`, null, 'viewer'), '2b');
  assert.equal(d.import.id, again.import.id);
  assert.deepEqual([d.match.summary.matched, d.match.summary.portal_only, d.match.summary.books_only], [1, 1, 0]);
  assert.equal(d.match.rows.find(r => r.status === 'matched').books.voucher_id, VCH.purchase);
  const ims = b => h.call('POST', '/general-accounting/gst/ims', { book_id: CI, supplier_gstin: VEND_GSTIN, doc_type: 'invoice', ...b }, 'acct');
  code(await ims({ doc_no: 'GB-999', action: 'reject' }), 400, 'GA_REASON_REQUIRED');
  ok(await ims({ doc_no: 'GB-999', action: 'reject', reason: 'Not our purchase (Demo)' }), 'reject');
  ok(await ims({ doc_no: 'GB/0101', action: 'accept', voucher_id: VCH.purchase }), 'accept');
  ok(await ims({ doc_no: 'gb 101', action: 'pending' }), 'the same document, written another way, is the same row');
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_ims_actions WHERE book_id = $1', [CI])).n, 2);
  const after2 = ok(await h.call('GET', `/general-accounting/gst/gstr2b?book=${CI}&period=2027-01`, null, 'viewer'), '2b again');
  assert.equal(after2.match.rows.find(r => r.status === 'matched').ims, 'pending');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'ims_action' AND book_id = $1`, [CI])).n, 3);
});

test('the ITC register: eligibility, and rule 37 on a bill left unpaid past 180 days; rule 42 and inverted-duty figures; GSTR-9', gate, async () => {
  const reg0 = ok(await h.call('GET', `/general-accounting/gst/itc?book=${CI}&from=2027-01-01&to=2027-01-31&as_on=2027-08-01`, null, 'viewer'), 'itc');
  assert.equal(reg0.totals.eligible.igst_paise, 900000);
  // The bill the payables slice raises when a purchase posts (ga-post-hooks.js). While that slice has not landed there is none:
  // then the register says so and flags nothing, and the bill is made here by hand.
  if (!(await h.db.q('SELECT id FROM ga_bills WHERE voucher_id = $1', [VCH.purchase])).length) {
    assert.deepEqual(reg0.r37_rows, []);
    assert.ok(reg0.notes.some(n => /bill-wise/.test(n)), 'no bill-wise record: said, never guessed');
    await h.db.q(`INSERT INTO ga_bills (book_id, ledger_id, side, bill_ref, bill_date, amount, voucher_id, kind) VALUES ($1, $2, 'payable', 'GB/0101', '2027-01-05', 59000, $3, 'bill')`,
      [CI, L['Greyleaf Boards Pvt Ltd (Demo)'], VCH.purchase]);
  }
  const reg = ok(await h.call('GET', `/general-accounting/gst/itc?book=${CI}&from=2027-01-01&to=2027-01-31&as_on=2027-08-01`, null, 'viewer'), 'itc again');
  assert.deepEqual(reg.r37_rows.map(r => [r.voucher_id, r.reverse_paise, r.deadline]), [[VCH.purchase, 900000, '2027-07-04']]);
  const early = ok(await h.call('GET', `/general-accounting/gst/itc?book=${CI}&from=2027-01-01&to=2027-01-31&as_on=2027-06-30`, null, 'viewer'), 'before 180 days');
  assert.deepEqual(early.r37_rows, []);
  const r42 = ok(await h.call('GET', `/general-accounting/gst/rule42?book=${CI}&period=2027-01`, null, 'viewer'), 'rule 42');
  assert.deepEqual([r42.T, r42.T3, r42.E, r42.F], [900000, 0, 0, 30000000]);
  assert.equal(r42.rule, null, 'rule 42 needs confirmation: not active, so the page only gathers the figures');
  const inv = ok(await h.call('GET', `/general-accounting/gst/inverted?book=${CI}&from=2027-01-01&to=2027-01-31`, null, 'viewer'), 'inverted');
  assert.ok(inv.outward_by_rate.find(x => x.rate === 5).inverted, '5% out against 18% in');
  assert.equal(inv.net_itc_paise, 900000);
  const g9 = ok(await h.call('GET', `/general-accounting/gst/gstr9?book=${CI}&fy=2026-27`, null, 'viewer'), 'gstr9');
  assert.equal(g9.t4.b_b2b.taxable_value_paise, 10000000);
  assert.equal(g9.t4.a_b2c.taxable_value_paise, 21000000);
  assert.equal(g9.t4.i_credit_notes.taxable_value_paise, 1000000);
  assert.equal(g9.t6.inputs_and_capital_goods.igst_paise, 900000);
});

test('e-invoice and e-way bill: what would be required on the profile and the rules, and their JSON as audited exports (format to confirm)', gate, async () => {
  const e0 = ok(await h.call('GET', `/general-accounting/gst/einvoice?book=${CI}&from=2027-01-01&to=2027-01-31`, null, 'viewer'), 'einvoice');
  assert.equal(e0.applies.state, 'not_required', 'turnover band up to ₹5 crore');
  assert.ok(e0.docs.every(x => !x.needs));
  await tx((qc, oc) => C.gaSaveTaxProfile(qc, oc, CI, { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', tds_deductor: 'yes', tan: 'PTLD12345E', einvoice: 'required', aato_band: 'upto_5cr' }, ACT.acct));
  const e1 = ok(await h.call('GET', `/general-accounting/gst/einvoice?book=${CI}&from=2027-01-01&to=2027-01-31`, null, 'viewer'), 'einvoice required');
  assert.deepEqual(e1.docs.filter(x => x.needs).map(x => x.voucher_id).sort(), [VCH.b2b, VCH.cn].sort(), 'B2B documents, not B2C');
  const out = ok(await h.call('POST', '/general-accounting/gst/einvoice/export', { book_id: CI, from: '2027-01-01', to: '2027-01-31' }, 'acct'), 'irp json');
  assert.equal(out.json.length, 2);
  assert.ok(out.json.every(j => j.Version === '1.1' && j.SellerDtls.Gstin === BOOK_GSTIN));
  const w = ok(await h.call('GET', `/general-accounting/gst/ewaybill?book=${CI}&from=2027-01-01&to=2027-01-31`, null, 'viewer'), 'ewb');
  assert.deepEqual(w.docs.filter(x => x.needs).map(x => x.voucher_id).sort(), [VCH.b2b, VCH.b2cl].sort(), 'above ₹50,000');
  const ewb = ok(await h.call('POST', '/general-accounting/gst/ewaybill/export', { book_id: CI, from: '2027-01-01', to: '2027-01-31' }, 'acct'), 'ewb json');
  assert.equal(ewb.json.billLists.length, 2);
  assert.deepEqual((await h.db.q(`SELECT entity FROM ga_audit_log WHERE action = 'export' AND book_id = $1 ORDER BY id`, [CI])).map(a => a.entity), ['gstr1', 'einvoice', 'ewaybill']);
});

// ── TDS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('TDS: the register, a challan and its link, interest on a late deposit; Form 140 clean once linked; 26AS against the receivable', gate, async () => {
  const reg0 = ok(await h.call('GET', `/general-accounting/tds/payable?book=${CI}&from=2027-01-01&to=2027-03-31&as_on=2027-03-10`, null, 'viewer'), 'payable');
  assert.equal(reg0.rows.length, 1);
  const r0 = reg0.rows[0];
  assert.deepEqual([r0.due_on, r0.deposited, r0.late, r0.months, r0.interest_paise], ['2027-02-07', false, true, 3, 3600], '₹800 × 1.5% × 3 months, unpaid');
  const f0 = ok(await h.call('GET', `/general-accounting/tds/form140?book=${CI}&fy=2026-27&quarter=4`, null, 'viewer'), 'form 140');
  assert.deepEqual(f0.rows[0].checks.map(c => c.code), ['no_challan']);
  code(await h.call('POST', '/general-accounting/tds/challans', { book_id: CI, challan_no: '00001', paid_on: '2026-11-20', amount_paise: 80000, period_key: '2027-01' }, 'viewer'), 403, 'GA_FORBIDDEN');
  const challan = await tx((qc, oc) => D.gaRecordChallan(qc, oc, CI, { challan_no: '00012', bsr_code: '0123456', paid_on: '2027-02-15', amount_paise: 80000, period_key: '2027-01',
    section_codes: ['393(1) 6(i)'] }, ACT.acct, { today: '2027-06-30' }));
  await assert.rejects(tx((qc, oc) => D.gaRecordChallan(qc, oc, CI, { challan_no: '00012', bsr_code: '0123456', paid_on: '2027-02-15', amount_paise: 80000, period_key: '2027-01' },
    ACT.acct, { today: '2027-06-30' })), e => e.status === 409 && e.body.code === 'GA_EXISTS');
  const tdsRow = (await h.db.one(`SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1 AND tax_kind = 'tds'`, [VCH.tds])).id;
  const gstRow = (await h.db.one(`SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1`, [VCH.purchase])).id;
  code(await h.call('POST', `/general-accounting/tds/challans/${challan.id}/links`, { voucher_tax_ids: [gstRow] }, 'acct'), 409, 'GA_WRONG_BOOK');
  assert.equal(ok(await h.call('POST', `/general-accounting/tds/challans/${challan.id}/links`, { voucher_tax_ids: [tdsRow] }, 'acct'), 'link').linked, 1);
  code(await h.call('POST', `/general-accounting/tds/challans/${challan.id}/links`, { voucher_tax_ids: [tdsRow] }, 'acct'), 409, 'GA_EXISTS');
  const reg = ok(await h.call('GET', `/general-accounting/tds/payable?book=${CI}&from=2027-01-01&to=2027-03-31&as_on=2027-03-10`, null, 'viewer'), 'payable again');
  assert.deepEqual([reg.rows[0].deposited, reg.rows[0].paid_on, reg.rows[0].months, reg.rows[0].interest_paise], [true, '2027-02-15', 2, 2400]);
  assert.equal(reg.totals.undeposited_paise, 0);
  const f = ok(await h.call('GET', `/general-accounting/tds/form140?book=${CI}&fy=2026-27&quarter=4`, null, 'viewer'), 'form 140 again');
  assert.deepEqual(f.rows[0].checks, []);
  assert.equal(f.deductor.tan, 'PTLD12345E');
  assert.equal(f.summary.errors, 0);
  const challans = ok(await h.call('GET', `/general-accounting/tds/challans?book=${CI}&fy=2026-27`, null, 'viewer'), 'challans');
  assert.deepEqual(challans.challans.map(c => [c.challan_no, c.linked_paise, c.unlinked_paise]), [['00012', 80000, 0]]);
  const link = (await h.db.one('SELECT id FROM ga_tds_challan_links WHERE voucher_tax_id = $1', [tdsRow])).id;
  code(await h.call('POST', `/general-accounting/tds/challan-links/${link}/unlink`, {}, 'acct'), 400, 'GA_REASON_REQUIRED');
  ok(await h.call('POST', `/general-accounting/tds/challan-links/${link}/unlink`, { reason: 'Linked to the wrong challan (Demo)' }, 'acct'), 'unlink');
  ok(await h.call('POST', `/general-accounting/tds/challans/${challan.id}/links`, { voucher_tax_ids: [tdsRow] }, 'acct'), 'link again');
  const credits = [
    { deductor_name: 'NORTHWIND REMEDIES PRIVATE LIMITED (DEMO)', deductor_tan: 'PTLN01234A', section_code: '393(1)', txn_date: '2027-02-08', amount_paid_paise: 10000000, tds_deducted_paise: 200000, tds_deposited_paise: 200000 },
    { deductor_name: 'CORALA HEALTHCARE (DEMO)', deductor_tan: 'PTLC05678B', section_code: '393(1)', txn_date: '2027-03-01', amount_paid_paise: 2500000, tds_deducted_paise: 50000, tds_deposited_paise: 50000 },
  ];
  ok(await h.call('POST', '/general-accounting/tds/26as/import', { book_id: CI, fy_label: '2026-27', kind: '26as', source_format: 'xlsx', file_name: '26AS (Demo).xlsx', credits }, 'acct'), '26as');
  const rec = ok(await h.call('GET', `/general-accounting/tds/receivable?book=${CI}&fy=2026-27`, null, 'viewer'), 'receivable');
  assert.deepEqual([rec.match.summary.matched, rec.match.summary.not_in_books, rec.match.summary.not_in_26as], [1, 1, 0]);
  const tcs = ok(await h.call('GET', `/general-accounting/tds/tcs?book=${CI}&from=2027-01-01&to=2027-03-31`, null, 'viewer'), 'tcs');
  assert.deepEqual([tcs.rows.length, tcs.rule_active], [0, false]);
  assert.match(tcs.note, /are for the CA to confirm before the rule is approved in Compliance › Rules; nothing is collected until it is\.$/, 'no rule in force: to confirm');
});

// ── Advances, an invoice of mixed lines, and the year-end close ──────────────────────────────────────────────────────────────────

test('advances: 11A when received, 11B when adjusted; a mixed invoice row by row; the year-end close\'s journals in no GST or TDS figure', gate, async () => {
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const group = (await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.find(g => strip(g.name) === 'LoansAdvancesAsset').id;
  const advLedger = ok(await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: group, name: 'GST on Advances (Demo)' }, 'acct'), 'ledger').ledger.id;
  const advTax = { tax_kind: 'gst', direction: 'outward', hsn_sac: '998912', taxable_value_paise: 100000, rate: 18, cgst_paise: 9000, sgst_paise: 9000,
    place_of_supply: '03', supply_type: 'b2b', party_gstin: CUST_GSTIN };
  // February: an advance for artwork, its GST booked on the receipt as Receivables books it
  VCH.advance = (await postIt({
    voucher_type: 'receipt', voucher_date: '2027-02-12', narration: 'Advance for artwork (Demo)', party_ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'],
    lines: [{ ledger_id: L['Demo Bank Current A/c (Demo)'], debit_paise: 118000 }, { ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'], credit_paise: 118000 },
      { ledger_id: advLedger, debit_paise: 18000 }, { ledger_id: L['Output CGST (Demo)'], credit_paise: 9000 }, { ledger_id: L['Output SGST (Demo)'], credit_paise: 9000 }],
    taxes: [{ ...advTax, description: 'GST on advance received (services)' }],
  })).id;
  // February: one invoice with a taxable line and an exempt one
  VCH.mixed = (await postIt({
    voucher_type: 'sales', voucher_date: '2027-02-15', narration: 'Cartons and charts (Demo)', reference: 'S6', party_ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'],
    lines: [{ ledger_id: L['Northwind Remedies Pvt Ltd (Demo)'], debit_paise: 1250000, bill_ref: 'S6', bill_date: '2027-02-15' },
      { ledger_id: L['Sales of Cartons (Demo)'], credit_paise: 1000000 }, { ledger_id: L['Sales of Cartons (Demo)'], credit_paise: 200000 },
      { ledger_id: L['Output CGST (Demo)'], credit_paise: 25000 }, { ledger_id: L['Output SGST (Demo)'], credit_paise: 25000 }],
    taxes: [
      { line_no: 2, tax_kind: 'gst', direction: 'outward', hsn_sac: '481910', description: 'Printed cartons (Demo)', taxable_value_paise: 1000000, rate: 5,
        cgst_paise: 25000, sgst_paise: 25000, place_of_supply: '03', supply_type: 'b2b', party_gstin: CUST_GSTIN },
      { line_no: 3, tax_kind: 'gst', direction: 'outward', hsn_sac: '4903', description: 'Wall charts (Demo)', taxable_value_paise: 200000, rate: 0,
        place_of_supply: '03', supply_type: 'exempt', party_gstin: CUST_GSTIN },
    ],
  })).id;
  // March: the advance set against March's invoice, its tax taken back off the liability (section code advance_adjustment)
  VCH.adjust = (await postIt({
    voucher_type: 'journal', voucher_date: '2027-03-05', narration: 'GST on the advance adjusted against the invoice (Demo)',
    lines: [{ ledger_id: L['Output CGST (Demo)'], debit_paise: 9000 }, { ledger_id: L['Output SGST (Demo)'], debit_paise: 9000 }, { ledger_id: advLedger, credit_paise: 18000 }],
    taxes: [{ ...advTax, section_code: 'advance_adjustment', description: 'Advance adjusted (Demo)' }],
  })).id;
  // 31 March: a journal tagged as the year-end close's, with a GST row and a TDS row it should never carry, touching the tax ledgers
  VCH.yearend = (await postIt({
    voucher_type: 'journal', voucher_date: '2027-03-31', narration: 'Closing journal (Demo)', source_type: 'yearend', source_key: '2026-27:pl:99',
    lines: [{ ledger_id: L['Sales of Cartons (Demo)'], debit_paise: 18000 }, { ledger_id: L['Output CGST (Demo)'], credit_paise: 9000 },
      { ledger_id: L['Output SGST (Demo)'], credit_paise: 9000 }, { ledger_id: L['Board Purchases (Demo)'], debit_paise: 2000 }, { ledger_id: L['TDS Payable (Demo)'], credit_paise: 2000 }],
    taxes: [{ ...advTax, hsn_sac: '481910', description: 'Not a supply (Demo)' },
      { tax_kind: 'tds', direction: 'payable', section_code: '393(1) 6(i)', taxable_value_paise: 100000, rate: 2, withheld_paise: 2000, party_pan: 'AABFR2468M', deductee_kind: 'firm' }],
  })).id;
  assert.deepEqual(await h.db.one('SELECT status, source_type FROM ga_vouchers WHERE id = $1', [VCH.yearend]), { status: 'posted', source_type: 'yearend' });

  const feb = ok(await h.call('GET', `/general-accounting/gst/gstr1?book=${CI}&period=2027-02`, null, 'viewer'), 'gstr1 feb').sections;
  assert.deepEqual(feb.b2b.map(d => [d.voucher_id, d.taxable_value_paise, d.value_paise]), [[VCH.mixed, 1000000, 1250000]], 'the taxable line only; the advance is no invoice');
  assert.deepEqual(feb.nil.map(n => [n.supply, n.recipient, n.exempt_paise, n.voucher_ids]), [['Intra-State', 'Registered', 200000, [VCH.mixed]]]);
  assert.deepEqual(feb.at.map(a => [a.supply, a.place_of_supply, a.rate, a.taxable_value_paise, a.cgst_paise, a.voucher_ids]), [['INTRA', '03', 18, 100000, 9000, [VCH.advance]]]);
  assert.deepEqual([feb.txpd, feb.b2cs], [[], []]);
  assert.deepEqual(feb.hsn_b2b.map(x => x.hsn_sac), ['481910', '4903'], 'the advance\'s SAC is in no HSN summary');
  assert.deepEqual(feb.docs.map(d => [d.doc_type, d.total]), [['Invoices for outward supply', 1], ['Receipt voucher', 1]]);
  assert.equal(feb.totals.cgst_paise, 25000 + 9000);
  const mar = ok(await h.call('GET', `/general-accounting/gst/gstr1?book=${CI}&period=2027-03`, null, 'viewer'), 'gstr1 mar').sections;
  assert.deepEqual(mar.txpd.map(a => [a.place_of_supply, a.taxable_value_paise, a.voucher_ids]), [['03', 100000, [VCH.adjust]]]);
  assert.deepEqual([mar.b2b, mar.at, mar.docs], [[], [], []], 'the closing journal is in no table');
  assert.equal(mar.totals.cgst_paise, -9000);
  const json = ok(await h.call('POST', '/general-accounting/gst/gstr1/export', { book_id: CI, period: '2027-02' }, 'acct'), 'export feb').json;
  assert.deepEqual(json.at, [{ pos: '03', sply_ty: 'INTRA', itms: [{ rt: 18, ad_amt: 1000, iamt: 0, camt: 90, samt: 90, csamt: 0 }] }]);
  for (const period of ['2027-02', '2027-03']) {
    const d = ok(await h.call('GET', `/general-accounting/gst/gstr3b?book=${CI}&period=${period}`, null, 'viewer'), `gstr3b ${period}`);
    for (const r of d.vs_books) assert.equal(r.difference_paise, 0, `${period} ${r.role}: books ${r.books_paise} vs return ${r.return_paise}`);
    if (period === '2027-02') assert.deepEqual([d.t31.a.cgst_paise, d.advances.received.cgst_paise, d.t31.c.taxable_value_paise], [34000, 9000, 200000]);
    else assert.deepEqual([d.t31.a.cgst_paise, d.advances.adjusted.cgst_paise], [-9000, 9000]);
  }
  const g9 = ok(await h.call('GET', `/general-accounting/gst/gstr9?book=${CI}&fy=2026-27`, null, 'viewer'), 'gstr9');
  const ids = list => [...list].sort((a, b) => a - b);
  assert.deepEqual([g9.t4.f_advances.taxable_value_paise, g9.t4.f_advances.cgst_paise, ids(g9.t4.f_advances.voucher_ids)], [0, 0, ids([VCH.advance, VCH.adjust])], '4F: received less adjusted');
  assert.equal(g9.t4.b_b2b.taxable_value_paise, 10000000 + 1000000, 'neither the advance nor the closing journal is a B2B supply');
  assert.equal(g9.t5.d_exempt.taxable_value_paise, 200000);
  assert.ok(!g9.t17.some(x => x.hsn_sac === '998912'));
  const r42 = ok(await h.call('GET', `/general-accounting/gst/rule42?book=${CI}&period=2027-02`, null, 'viewer'), 'rule 42 feb');
  assert.deepEqual([r42.E, r42.F], [200000, 1200000], 'an advance is no turnover');
  const einv = ok(await h.call('GET', `/general-accounting/gst/einvoice?book=${CI}&from=2027-02-01&to=2027-03-31`, null, 'viewer'), 'einvoice feb');
  assert.deepEqual(einv.docs.map(d => d.voucher_id), [VCH.mixed], 'no e-invoice for an advance, an adjustment or a closing journal');

  // TDS: the closing journal's row is no deduction, and cannot be linked to a challan
  const reg = ok(await h.call('GET', `/general-accounting/tds/payable?book=${CI}&from=2027-01-01&to=2027-03-31&as_on=2027-03-10`, null, 'viewer'), 'payable');
  assert.deepEqual(reg.rows.map(r => r.voucher_id), [VCH.tds]);
  const challan = (await h.db.one(`SELECT id FROM ga_tds_challans WHERE book_id = $1 AND challan_no = '00012'`, [CI])).id;
  const yearendTds = (await h.db.one(`SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1 AND tax_kind = 'tds'`, [VCH.yearend])).id;
  code(await h.call('POST', `/general-accounting/tds/challans/${challan}/links`, { voucher_tax_ids: [yearendTds] }, 'acct'), 409, 'GA_WRONG_BOOK');

  // The challan links name a deduction without a foreign key, so a TRUNCATE of the tax rows meets the Foundation's truncate guard;
  // the links' own guard keeps what the key kept.
  const dbSays = detail => e => { assert.equal(e.code, 'P0001', e.message); assert.equal(e.detail, detail, e.message); return true; };
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM pg_constraint WHERE contype = 'f' AND conrelid = 'ga_tds_challan_links'::regclass
     AND confrelid = 'ga_voucher_taxes'::regclass`)).n, 0);
  const gstRow = (await h.db.one('SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1 AND line_no = 2', [VCH.mixed])).id;
  const insert = id => tx(qc => qc('INSERT INTO ga_tds_challan_links (book_id, challan_id, voucher_tax_id, amount) VALUES ($1, $2, $3, 1)', [CI, challan, id]));
  await assert.rejects(insert(gstRow), dbSays('GA_WRONG_BOOK'), 'a GST row is no deduction');
  await assert.rejects(insert(2147483000), dbSays('GA_WRONG_BOOK'), 'no such row');
  const tdsRow = (await h.db.one(`SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1 AND tax_kind = 'tds'`, [VCH.tds])).id;
  await assert.rejects(tx(qc => qc('UPDATE ga_tds_challan_links SET voucher_tax_id = $1 WHERE voucher_tax_id = $2', [gstRow, tdsRow])), dbSays('GA_WRONG_BOOK'));
  await assert.rejects(tx(async qc => { await qc('TRUNCATE ga_voucher_taxes'); throw new Error('TRUNCATE was not refused'); }), dbSays('GA_NO_TRUNCATE'));
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_tds_challan_links WHERE voucher_tax_id = $1', [tdsRow])).n, 1, 'the link stands');
});

// ── Connectors, who may, and the demo ────────────────────────────────────────────────────────────────────────────────────────────

test('connectors: Not connected, what each needs, and whether its variables are set — never their values', gate, async () => {
  const before0 = ok(await h.call('GET', `/general-accounting/connectors?book=${CI}`, null, 'viewer'), 'connectors');
  assert.equal(before0.connectors.length, 8);
  assert.ok(before0.connectors.every(c => c.status_text === 'Not connected' && c.env.length > 0));
  assert.equal(before0.connectors.find(c => c.code === 'irp_einvoice').required.state, 'required', 'from the profile');
  process.env.GA_GSP_BASE_URL = 'https://gsp.sandbox.invalid/secret-value-7781';
  try {
    const r = await h.call('GET', `/general-accounting/connectors?book=${CI}`, null, 'viewer');
    assert.equal(r.body.connectors.find(c => c.code === 'gsp').env.find(v => v.name === 'GA_GSP_BASE_URL').present, true);
    assert.doesNotMatch(JSON.stringify(r.body), /secret-value-7781/);
    assert.equal(r.body.connectors.find(c => c.code === 'gsp').status_text, 'Not connected', 'a variable is not a connection');
  } finally { delete process.env.GA_GSP_BASE_URL; }
});

test('who may: another book\'s login sees nothing of this one; a login with no grant nothing at all; a scoped grant is refused', gate, async () => {
  code(await h.call('GET', `/general-accounting/gst/gstr1?book=${CI}&period=2027-01`, null, 'dpOnly'), 403, 'GA_FORBIDDEN');
  code(await h.call('GET', `/general-accounting/tax-rules?book=${CI}`, null, 'plant'), 403, 'GA_FORBIDDEN');
  code(await h.call('GET', `/general-accounting/tax-rules/${await ruleId('IN.GST.RETURN.GSTR1')}`, null, 'dpOnly'), 403, 'GA_FORBIDDEN');
  await h.db.q(`UPDATE ga_access SET scope = '{"dimension_values":[1]}'::jsonb WHERE user_id = $1 AND book_id = $2`, [h.users.viewer.id, CI]);
  AC.gaForgetAccess();
  try {
    const r = await h.call('GET', `/general-accounting/compliance/calendar?book=${CI}`, null, 'viewer');
    code(r, 403, 'GA_FORBIDDEN');
    assert.match(r.body.error, /limited to some departments/);
  } finally {
    await h.db.q(`UPDATE ga_access SET scope = '{}'::jsonb WHERE user_id = $1 AND book_id = $2`, [h.users.viewer.id, CI]);
    AC.gaForgetAccess();
  }
});

test('the demo seed: a fictional profile, the rules proposed and the verified ones reviewed by a second login, codes, HSN, the calendar, one filing recorded', gate, async () => {
  const dpActor = { id: h.users.acct.id, name: ACT.acct.name, roles: ['accountant'] };
  await assert.rejects(tx((qc, oc) => C.gaSeedComplianceDemo(qc, oc, { bookId: DP, actors: { maker: dpActor, reviewer: dpActor } })), /two different people/);
  const made = await tx((qc, oc) => C.gaSeedComplianceDemo(qc, oc, { bookId: DP, actors: { acct: dpActor, md: ACT.md } }));
  assert.equal(made.profile, C.GA_DEMO_PROFILE.gstin);
  assert.equal(made.rules, 67);
  assert.ok(made.approved.length >= 25);
  assert.ok(made.calendar.created.length > 10);
  assert.ok(made.filed, 'one item recorded as filed outside');
  const filed = await h.db.one('SELECT status, kind, filed_reference, filed_recorded_by FROM ga_compliance_items WHERE id = $1', [made.filed.id]);
  assert.equal(filed.status, 'filed_outside');
  // Which item comes first depends on the day the seed runs; its fictional acknowledgement has its kind's shape: a challan for a TDS
  // or TCS deposit and advance tax, a token for a TDS or TCS statement, a request number for the certificates, an acknowledgement
  // number for Form 26 and the return, an ARN for a GST return.
  const shape = ['TDS deposit', 'TCS deposit', 'Advance tax'].includes(filed.kind) ? /^Challan 0510308 \d{8} 00001 \(Demo\)$/
    : C.GA_DEMO_STATEMENTS.includes(filed.kind) ? /^Token 5112\d{11} \(Demo\)$/
      : C.GA_DEMO_CERTIFICATES.includes(filed.kind) ? /^Request 7310\d{6} \(Demo\)$/
        : ['Form 26', 'Income-tax return'].includes(filed.kind) ? /^Acknowledgement 6120\d{11} \(Demo\)$/ : /^AA0311260000001 \(Demo\)$/;
  assert.match(filed.filed_reference, shape, `${filed.kind}: ${filed.filed_reference}`);
  const reviews = await h.db.q(`SELECT DISTINCT reason, user_name FROM ga_audit_log WHERE book_id = $1 AND entity = 'tax_rule' AND action = 'review'`, [DP]);
  assert.deepEqual(reviews.map(r => [r.reason, r.user_name]), [['Demo review on the local preview', ACT.md.name]]);
  const again = await tx((qc, oc) => C.gaSeedComplianceDemo(qc, oc, { bookId: DP, actors: { acct: dpActor, md: ACT.md } }));
  assert.equal(again.rules, 0, 'run twice: the rules are not proposed again');
});
