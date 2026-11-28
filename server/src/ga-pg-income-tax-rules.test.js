// General Accounting — the income-tax rules of 2026-11-21 on a real database (design 2026-11-21 §E). Opt-in: boots its own throwaway
// Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-income-tax-rules.test.js
//
// One boot for the file. In order: the Rules tab's seed on a new book (every new rule proposed, sourced, once, nothing in force);
// IN.TCS.SCRAP version 2 approved by a second person (the AR/AP context carries 2%, the sales form collects 2% with the buyer's PAN
// and 5% without, version 1 is superseded and can never go active over it); Form 138 and advance tax approved (their due dates on
// the compliance calendar); a book seeded before the new rules existed gets them from the same seed, each version 2 superseding the
// book's own version 1 while the version 1 in use keeps driving the forms; the compliance demo, run again on a book its earlier run
// seeded (the local preview's case), proposes them and approves only the verified ones, and its recorded filings carry an
// acknowledgement of their kind's shape. Every name, PAN and GSTIN here is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h, SEED, C, TR;
let CI, DP;
const L = {};
const ACT = {};
const tx = fn => h.db.tx(fn);
const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
const code = (r, status, c) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body?.code, c, JSON.stringify(r.body)); };
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const BOOK_GSTIN = gstinOf('03', 'AAZPD0001Q');
const BUYER_GSTIN = gstinOf('03', 'AAACK1357M');
const IT = () => SEED.GA_SEED_RULES_IT2026 ?? [];
const itRow = (key, version = 1) => IT().find(r => r.rule_key === key && r.version === version);
const rulesOf = async (book, who = 'md') => ok(await h.call('GET', `/general-accounting/tax-rules?book=${book}`, null, who), 'rules');
const rowOf = (book, key, version = 1) => h.db.one(
  'SELECT id, status, confidence, supersedes_id, effective_from, effective_to FROM ga_tax_rules WHERE book_id = $1 AND rule_key = $2 AND version = $3', [book, key, version]);
const review = (id, who, body) => h.call('POST', `/general-accounting/tax-rules/${id}/review`, body, who);
// A book as it stood before these rules existed: the new rows taken out again, as if never written.
const takeOutNewRows = book => h.db.q('DELETE FROM ga_tax_rules WHERE book_id = $1 AND (rule_key, version) IN (SELECT * FROM unnest($2::text[], $3::int[]))',
  [book, IT().map(r => r.rule_key), IT().map(r => r.version)]);

before(async () => {
  if (!ON) return;
  h = await gaBootPg('income-tax-rules');
  SEED = await import('./ga-tax-rules-seed.js');
  C = await import('./ga-compliance.js');
  TR = await import('./ga-tax-rules.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  for (const key of ['md', 'acct']) ACT[key] = { id: h.users[key].id, name: names[h.users[key].id] };
  // a book that deducts TDS (Form 138 needs it), with the ledgers a scrap sale books to
  ok(await h.call('PUT', `/general-accounting/books/${CI}/tax-profile`,
    { legal_name: 'Demo Carton Works (Demo)', gstin: BOOK_GSTIN, gst_filing: 'monthly', tds_deductor: 'yes', tan: 'PTLD12345E' }, 'acct'), 'profile');
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (key, group, name, fields = {}) => {
    const r = ok(await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name }, 'acct'), name);
    const cols = Object.keys(fields);
    if (cols.length) await h.db.q(`UPDATE ga_ledgers SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [r.ledger.id, ...Object.values(fields)]);
    L[key] = r.ledger.id;
  };
  await ledger('kesar', 'SundryDebtors', 'Kesar Paper Mart Pvt Ltd (Demo)', { gstin: BUYER_GSTIN, pan: BUYER_GSTIN.slice(2, 12), state_code: '03' });
  await ledger('cash', 'SundryDebtors', 'Cash Scrap Buyer (Demo)');
  await ledger('scrap', 'SalesAccounts', 'Sale of Scrap (Demo)');
  await ledger('round', 'IndirectExpenses', 'Round Off (Demo)');
  for (const [key, role, name] of [['outCgst', 'output_cgst', 'Output CGST (Demo)'], ['outSgst', 'output_sgst', 'Output SGST (Demo)'],
    ['outIgst', 'output_igst', 'Output IGST (Demo)'], ['tcsPay', 'tcs_payable', 'TCS Payable (Demo)']]) {
    await ledger(key, 'DutiesTaxes', name, { tax_role: role });
  }
});

after(async () => { await h?.close(); });

test('seeding a book proposes every new rule, sourced and with its own reason, and a second seed writes nothing', gate, async () => {
  assert.ok(IT().length > 0, 'GA_SEED_RULES_IT2026 holds the new rules');
  const all = SEED.GA_SEED_RULES;
  assert.equal((await rulesOf(CI, 'viewer')).seed_missing, all.length);
  const first = ok(await h.call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'acct'), 'seed');
  assert.equal(first.created.length, all.length);
  const made = new Set(first.created.map(c => `${c.rule_key}#${c.version}`));
  for (const r of IT()) assert.ok(made.has(`${r.rule_key}#${r.version}`), `${r.rule_key} v${r.version} proposed`);
  const again = ok(await h.call('POST', `/general-accounting/books/${CI}/tax-rules/seed`, {}, 'acct'), 'seed again');
  assert.deepEqual([again.created.length, again.skipped], [0, all.length], 'run twice, written once');
  assert.equal((await rulesOf(CI, 'viewer')).seed_missing, 0);
  const rows = await h.db.q(
    `SELECT id, rule_key, version, area, params, status, confidence, source_url, source_kind, last_verified_on, verified_by, change_reason, supersedes_id, proposed_by
       FROM ga_tax_rules WHERE book_id = $1`, [CI]);
  const row = (key, version = 1) => rows.find(r => r.rule_key === key && r.version === version);
  for (const s of IT()) {
    const r = row(s.rule_key, s.version);
    assert.ok(r, `${s.rule_key} v${s.version}`);
    assert.deepEqual([r.area, r.status, r.proposed_by, r.confidence, r.source_url, r.source_kind, r.last_verified_on, r.verified_by, r.change_reason],
      [s.area, 'proposed', ACT.acct.name, s.confidence, s.source_url, s.source_kind, s.last_verified_on, s.verified_by, s.change_reason], s.rule_key);
    assert.deepEqual(r.params, JSON.parse(JSON.stringify(s.params)), `${s.rule_key}: the params the code reads, as seeded`);
    if (s.supersedes_version) assert.equal(r.supersedes_id, row(s.rule_key, s.supersedes_version).id, `${s.rule_key} v${s.version} supersedes v${s.supersedes_version}`);
  }
  assert.deepEqual(await tx(qc => TR.gaActiveRules(qc, CI, { date: '2027-01-15' })), [], 'a proposed rule drives nothing');
  const audit = await h.db.q(`SELECT entity_id, reason FROM ga_audit_log WHERE book_id = $1 AND entity = 'tax_rule' AND action = 'propose'`, [CI]);
  assert.equal(audit.length, all.length, 'one propose row each');
  const v2 = row('IN.TCS.SCRAP', 2);
  assert.equal(audit.find(a => a.entity_id === v2.id).reason, itRow('IN.TCS.SCRAP', 2).change_reason, 'the audit row says what changed');
});

test('approving IN.TCS.SCRAP v2 (by a second person) makes the AR/AP context carry the 2% scrap rate and supersedes v1', gate, async () => {
  const context = async () => ok(await h.call('GET', `/general-accounting/arap/context?book=${CI}&date=2027-01-15`, null, 'viewer'), 'context');
  assert.deepEqual((await context()).rules.tcs, [], 'nothing proposed is in force');
  const v1 = await rowOf(CI, 'IN.TCS.SCRAP', 1);
  const v2 = await rowOf(CI, 'IN.TCS.SCRAP', 2);
  assert.equal(v2.supersedes_id, v1.id);
  code(await review(v2.id, 'acct', { decision: 'approve', note: 'x' }), 403, 'GA_OWN_VOUCHER');
  code(await review(v2.id, 'md', { decision: 'approve' }), 400, 'GA_REASON_REQUIRED');
  const done = ok(await review(v2.id, 'md', { decision: 'approve', note: 'Confirmed by the CA (Demo) on 2026-11-21: 2% from 1 April 2026' }), 'approve v2');
  assert.deepEqual([done.rule.status, done.rule.supersedes_id, done.superseded], ['active', v1.id, null], 'version 1 was never in force: no window to end');
  const tcs = (await context()).rules.tcs;
  assert.deepEqual(tcs.map(r => [r.rule_key, r.version]), [['IN.TCS.SCRAP', 2]]);
  assert.deepEqual(tcs[0].params.rates, { individual_huf: 2, company: 2, firm: 2, other: 2, no_pan: 5 });
  assert.deepEqual(tcs[0].params.hsn_prefixes, ['4707']);
  // the sales form collects it on a scrap line: 2% with the buyer's PAN, 5% without
  const preview = async (party, apply = true) => ok(await h.call('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'sales_invoice', form: {
    party_ledger_id: party, date: '2027-01-15',
    lines: [{ ledger_id: L.scrap, description: 'Waste board trimmings (Demo)', hsn_sac: '47079000', amount_paise: 1000000, gst_rate: 18, rate_confirmed: true }],
    ...(apply ? { tcs: { apply: true, rule_id: v2.id } } : {}),
  } }, 'acct'), 'preview').preview;
  const offered = await preview(L.kesar, false);
  assert.ok(offered.warnings.some(w => w.kind === 'tcs_suggested' && /IN\.TCS\.SCRAP/.test(w.message)), 'HSN 4707 prompts it');
  const withPan = await preview(L.kesar);
  assert.deepEqual(withPan.problems, []);
  assert.equal(withPan.totals.tcs_paise, 23600, '2% of ₹11,800');
  assert.deepEqual(withPan.taxes.filter(t => t.tax_kind === 'tcs').map(t => [t.rule_id, t.section_code, t.rate, t.deductee_kind]), [[v2.id, '394(1) 4', '2.0000', 'company']]);
  const noPan = await preview(L.cash);
  assert.equal(noPan.totals.tcs_paise, 59000, '5% of ₹11,800 without the buyer\'s PAN');
  // the TCS register sees the rule in force, and its note names it — not "for the CA to confirm" (final review); version 1 can never
  // go active over version 2
  const register = ok(await h.call('GET', `/general-accounting/tds/tcs?book=${CI}&from=2027-01-01&to=2027-03-31`, null, 'viewer'), 'tcs register');
  assert.equal(register.rule_active, true);
  assert.match(register.note, /rule IN\.TCS\.SCRAP v2 is in force \(approved in Compliance › Rules\): 2%, 5% without the buyer's PAN\./, register.note);
  assert.ok(register.note.endsWith(`Rate source: ${itRow('IN.TCS.SCRAP', 2).source_title}.`), register.note);
  assert.doesNotMatch(register.note, /nothing is collected until it is/);
  code(await review(v1.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 409, 'GA_BAD_TRANSITION');
  assert.equal((await rowOf(CI, 'IN.TCS.SCRAP', 1)).status, 'proposed');
});

test('approved F138 and advance-tax rules put their due dates on the compliance calendar; the rules still proposed put nothing', gate, async () => {
  for (const key of ['IN.TDS.RETURN.F138', 'IN.IT.ADVANCE_TAX']) {
    const r = await rowOf(CI, key);
    assert.equal(r.confidence, 'verified', key);
    ok(await review(r.id, 'md', { decision: 'approve' }), `approve ${key}`);
  }
  const made = await tx((qc, oc) => C.gaGenerateCalendar(qc, oc, CI, ACT.acct, { today: '2027-01-15' }));
  assert.ok(made.created.includes('Form 138|2026-27-Q3') && made.created.includes('Advance tax|2026-27-Q4'), JSON.stringify(made.created));
  const cal = ok(await h.call('GET', `/general-accounting/compliance/calendar?book=${CI}&from=2026-10-01&to=2027-12-31`, null, 'viewer'), 'calendar');
  const due = (kind, period) => cal.items.find(i => i.kind === kind && i.period_key === period)?.due_on;
  assert.deepEqual(['2026-27-Q2', '2026-27-Q3', '2026-27-Q4', '2027-28-Q1', '2027-28-Q2'].map(p => due('Form 138', p)),
    ['2026-10-31', '2027-01-31', '2027-05-31', '2027-07-31', '2027-10-31']);
  assert.deepEqual(['2026-27-Q3', '2026-27-Q4', '2027-28-Q1', '2027-28-Q2', '2027-28-Q3'].map(p => due('Advance tax', p)),
    ['2026-12-15', '2027-03-15', '2027-06-15', '2027-09-15', '2027-12-15'], 'each date inside its own quarter');
  const item = cal.items.find(i => i.kind === 'Advance tax' && i.period_key === '2026-27-Q4');
  assert.deepEqual([item.rule_key, item.status, item.title], ['IN.IT.ADVANCE_TAX', 'upcoming', 'Advance tax for Q4 2026-27 (Jan–Mar 2027)']);
  const kinds = new Set(cal.items.map(i => i.kind));
  for (const k of ['Form 144', 'Form 143', 'Form 130', 'Form 131', 'Form 133', 'TCS deposit', 'Form 26', 'Income-tax return']) assert.ok(!kinds.has(k), `${k}: its rule is still proposed`);
});

test('approving a version 2 that supersedes an active version 1 from the same day replaces it; one starting earlier, or any other overlap, is refused', gate, async () => {
  // IN.TDS.393.PROF: version 1 in use from 1 April 2026, version 2 (the same day) superseding it
  const v1 = await rowOf(CI, 'IN.TDS.393.PROF', 1);
  const v2 = await rowOf(CI, 'IN.TDS.393.PROF', 2);
  assert.deepEqual([v1.effective_from, v2.effective_from, v2.supersedes_id], ['2026-04-01', '2026-04-01', v1.id]);
  ok(await review(v1.id, 'md', { decision: 'approve' }), 'version 1 in use');
  const done = ok(await review(v2.id, 'md', { decision: 'approve', note: 'Confirmed by the CA (Demo) on 2026-11-21' }), 'approve version 2');
  assert.deepEqual([done.rule.status, done.superseded?.id, done.superseded?.status], ['active', v1.id, 'retired']);
  assert.deepEqual([(await rowOf(CI, 'IN.TDS.393.PROF', 1)).status, (await rowOf(CI, 'IN.TDS.393.PROF', 2)).status], ['retired', 'active']);
  const audit = await h.db.q(`SELECT action, reason, user_name FROM ga_audit_log WHERE entity = 'tax_rule' AND entity_id = $1 AND action = 'supersede'`, [v1.id]);
  assert.deepEqual(audit, [{ action: 'supersede', reason: 'Replaced from its first day by version 2.', user_name: ACT.md.name }]);
  const live = await tx(qc => TR.gaActiveRules(qc, CI, { date: '2026-06-01' }));
  assert.deepEqual(live.filter(r => r.rule_key === 'IN.TDS.393.PROF').map(r => r.version), [2], 'the rule in force on 1 June 2026 is version 2');
  const ctx = ok(await h.call('GET', `/general-accounting/arap/context?book=${CI}&date=2026-06-01`, null, 'viewer'), 'context');
  assert.deepEqual(ctx.rules.tds.filter(r => r.rule_key === 'IN.TDS.393.PROF').map(r => r.version), [2], 'the forms see version 2 only');
  // a version that would start BEFORE the one it supersedes stays refused, and the one in use stays
  const propose = (key, from, reason) => h.call('POST', '/general-accounting/tax-rules', { book_id: CI, rule_key: key, area: 'other', title: `${key} (Demo)`,
    applicability: 'A test (Demo)', effective_from: from, change_reason: reason }, 'acct');
  const e1 = ok(await propose('IN.TEST.EARLIER', '2026-04-01', 'A test (Demo)'), 'propose e1').rule;
  ok(await review(e1.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 'approve e1');
  const e2 = ok(await propose('IN.TEST.EARLIER', '2026-03-01', 'Starts earlier (Demo)'), 'propose e2').rule;
  assert.equal(e2.supersedes_id, e1.id);
  code(await review(e2.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 409, 'GA_BAD_TRANSITION');
  assert.equal((await rowOf(CI, 'IN.TEST.EARLIER', 1)).status, 'active');
  // a stale proposal that names the version just replaced cannot go active beside its replacement: two windows never overlap
  const s1 = ok(await propose('IN.TEST.SAMEDAY', '2026-04-01', 'A test (Demo)'), 'propose s1').rule;
  ok(await review(s1.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 'approve s1');
  const s2 = ok(await propose('IN.TEST.SAMEDAY', '2026-04-01', 'Restated (Demo)'), 'propose s2').rule;
  const s3 = ok(await propose('IN.TEST.SAMEDAY', '2026-04-01', 'Restated again (Demo)'), 'propose s3').rule;
  assert.deepEqual([s2.supersedes_id, s3.supersedes_id], [s1.id, s1.id]);
  ok(await review(s2.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 'approve s2');
  code(await review(s3.id, 'md', { decision: 'approve', note: 'A test (Demo)' }), 409, 'GA_BAD_TRANSITION');
  const sameDay = await h.db.q(`SELECT version, status FROM ga_tax_rules WHERE book_id = $1 AND rule_key = 'IN.TEST.SAMEDAY' ORDER BY version`, [CI]);
  assert.deepEqual(sameDay.map(r => [r.version, r.status]), [[1, 'retired'], [2, 'active'], [3, 'proposed']]);
});

test('a book already seeded before today gets the new rules from the Rules tab\'s seed; its rules in use keep driving the forms', gate, async () => {
  // DP as it stood before these rules: seeded, two rules in use; then the new rows taken out again, as if never written
  ok(await h.call('POST', `/general-accounting/books/${DP}/tax-rules/seed`, {}, 'acct'), 'seed DP');
  for (const key of ['IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT']) ok(await review((await rowOf(DP, key)).id, 'md', { decision: 'approve' }), `${key} v1 in use`);
  await takeOutNewRows(DP);
  assert.equal((await rulesOf(DP)).seed_missing, IT().length, 'the Rules tab offers the new rules');
  const got = ok(await h.call('POST', `/general-accounting/books/${DP}/tax-rules/seed`, {}, 'acct'), 'the Rules tab\'s seed');
  assert.deepEqual(got.created.map(c => `${c.rule_key}#${c.version}`).sort(), IT().map(r => `${r.rule_key}#${r.version}`).sort());
  assert.equal(got.skipped, SEED.GA_SEED_RULES.length - IT().length);
  assert.equal((await rulesOf(DP)).seed_missing, 0);
  for (const key of ['IN.TCS.SCRAP', 'IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT']) {
    const v1 = await rowOf(DP, key, 1);
    const v2 = await rowOf(DP, key, 2);
    assert.deepEqual([v2.status, v2.supersedes_id], ['proposed', v1.id], `${key}: version 2 supersedes the book's own version 1`);
  }
  const live = await tx(qc => TR.gaActiveRules(qc, DP, { date: '2027-01-15' }));
  assert.deepEqual(live.filter(r => ['IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT'].includes(r.rule_key)).map(r => `${r.rule_key} v${r.version}`).sort(),
    ['IN.TDS.393.CONTRACT v1', 'IN.TDS.393.PROF v1'], 'version 1 drives the forms until version 2 is reviewed');
  assert.ok(!live.some(r => IT().some(s => s.rule_key === r.rule_key && s.version === r.version)), 'nothing new is in force');
});

test('the demo, run again on a book an earlier run seeded, proposes the new rules and approves only the verified ones; its filings have their kind\'s shape', gate, async () => {
  // DP as the demo left it before these rules: every rule then seeded, the verified ones approved by a second login
  await takeOutNewRows(DP);
  for (const r of await h.db.q(`SELECT id FROM ga_tax_rules WHERE book_id = $1 AND status = 'proposed' AND confidence = 'verified' ORDER BY rule_key, version`, [DP])) {
    ok(await review(r.id, 'md', { decision: 'approve', note: 'Demo review on the local preview' }), 'the earlier run\'s review');
  }
  const actors = { acct: { ...ACT.acct, roles: ['accountant'] }, md: { ...ACT.md, roles: ['approver', 'admin'] } };
  const made = await tx((qc, oc) => C.gaSeedComplianceDemo(qc, oc, { bookId: DP, actors, today: '2026-11-21' }));
  assert.equal(made.rules, IT().length, 'the rebuild proposes every new rule');
  assert.deepEqual(made.approved.slice().sort(), IT().filter(r => r.confidence === 'verified').map(r => `${r.rule_key} v${r.version}`).sort(),
    'the verified new rules approved, the ones to confirm left proposed');
  // a version 2 the demo approves (a verified one) replaces the version 1 in use from its first day; one to confirm waits for the CA
  for (const key of ['IN.TCS.SCRAP', 'IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT']) {
    const verified = itRow(key, 2).confidence === 'verified';
    assert.equal((await rowOf(DP, key, 2)).status, verified ? 'active' : 'proposed', `${key} v2`);
    if (verified && key !== 'IN.TCS.SCRAP') assert.equal((await rowOf(DP, key, 1)).status, 'retired', `${key} v1 replaced`);
  }
  // the calendar it made carries the new dates, and every filing it recorded carries an acknowledgement of its kind's shape
  const items = await h.db.q('SELECT kind, period_key, due_on, status, filed_reference FROM ga_compliance_items WHERE book_id = $1 ORDER BY due_on, kind', [DP]);
  const due = (kind, period) => items.find(i => i.kind === kind && i.period_key === period)?.due_on;
  assert.deepEqual([due('Advance tax', '2026-27-Q3'), due('Form 138', '2026-27-Q2'), due('Form 131', '2026-27-Q2'), due('TCS deposit', '2026-09')],
    ['2026-12-15', '2026-10-31', '2026-11-15', '2026-10-07']);
  const shapes = [
    [k => ['TDS deposit', 'TCS deposit', 'Advance tax'].includes(k), /^Challan 0510308 \d{8} \d{5} \(Demo\)$/],
    [k => C.GA_DEMO_STATEMENTS.includes(k), /^Token 5112\d{11} \(Demo\)$/],
    [k => C.GA_DEMO_CERTIFICATES.includes(k), /^Request 7310\d{6} \(Demo\)$/],
    [k => /^GSTR-|^PMT-/.test(k), /^AA031126\d{7} \(Demo\)$/],
  ];
  const filed = items.filter(i => i.status === 'filed_outside');
  for (const kind of ['TCS deposit', 'Advance tax', 'Form 138', 'Form 143', 'Form 144', 'Form 131', 'Form 133']) assert.ok(filed.some(i => i.kind === kind), `a ${kind} recorded`);
  for (const i of filed) {
    const shape = shapes.find(([is]) => is(i.kind));
    assert.ok(shape, `${i.kind}: a kind the demo knows`);
    assert.match(i.filed_reference, shape[1], `${i.kind} ${i.period_key}`);
  }
  // then the CA confirms the two versions 2 and a second person approves them: each replaces the version 1 in use, and the next
  // rebuild finds everything and approves nothing twice
  for (const key of ['IN.TDS.393.PROF', 'IN.TDS.393.CONTRACT']) {
    const v2 = await rowOf(DP, key, 2);
    if (v2.status === 'proposed') ok(await review(v2.id, 'md', { decision: 'approve', note: 'Confirmed by the CA (Demo) on 2026-11-21' }), `${key} v2`);
    assert.deepEqual([(await rowOf(DP, key, 1)).status, (await rowOf(DP, key, 2)).status], ['retired', 'active'], key);
  }
  const again = await tx((qc, oc) => C.gaSeedComplianceDemo(qc, oc, { bookId: DP, actors, today: '2026-11-21' }));
  assert.deepEqual([again.rules, again.approved], [0, []]);
});
