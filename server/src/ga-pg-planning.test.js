import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

// Planning (design 2026-11-20 §8.1; master design rows A, B1, B26–28, B31, B58, B59) against a real database, through the API: the
// dimensions and their values, the ledger master on the module's own ledger routes, memorandum / optional vouchers and the hard stop
// that keeps them out of the books, auto-reversing journals and the run-due job, recurring entries (runs, failures, skips,
// idempotency), budgets (rows, moves, revise, copy last year's actuals, budget against actual and its drill), a department head's
// scoped grant, the last-narration recall, and the demo seed. Opt-in, because it boots its own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-planning.test.js
//
// One boot for the file (books CI and DP, the six logins and the three stakeholders); the tests share it and run in order. The books
// begin on 2027-01-01, so FY 2026-27 is open from January to March 2027. Every party, GSTIN and amount is invented.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let CI, DP;
let G;                              // CI group ids by name
let EXP, RENT, PROV, VEND, BANK, SYS, INCOME;  // CI ledger ids
let DEPT, PRN, ADM, DIE, PROJ, L2X; // dimension and value ids
let ACT;                            // { md, acct } as the functions take them
let P;                              // ga-planning.js
let FY27, FY28;                     // ga_years ids

const R = 100;                      // paise in a rupee
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
// The accountant unless a test says otherwise (the harness's own call() defaults to the MD).
const call = (method, url, body = null, who = 'acct') => h.call(method, url, body, who);
const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const refused = async (promise, status, code, field) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body?.code, code, JSON.stringify(res.body));
  if (field !== undefined) assert.equal(res.body.field, field, JSON.stringify(res.body));
  assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  return res.body;
};
const auditOf = (entity, id) => h.db.q('SELECT action, user_name, reason, before, after, source FROM ga_audit_log WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, id]);
const voucher = id => h.db.one('SELECT id, status, number, entry_class, auto_reverse_on, reversed_by_id, reversal_of_id, voucher_date FROM ga_vouchers WHERE id = $1', [id]);
const draft = async (lines, { who = 'acct', date = '2027-01-15', narration = 'Test entry', type = 'journal' } = {}) =>
  (await ok(call('POST', '/general-accounting/vouchers', { book_id: CI, voucher_type: type, voucher_date: date, narration, lines }, who))).voucher;
const post = async (lines, opts = {}) => {
  const v = await draft(lines, { who: 'md', ...opts });
  const done = await ok(call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'md'));
  assert.equal(done.voucher.status, 'posted');
  return done.voucher;
};
const ledger = async (name, group, extra = {}, who = 'acct') =>
  (await ok(call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: G[group], name, ...extra }, who))).ledger.id;

before(async () => {
  if (!ON) return;
  h = await gaBootPg('planning', { stakeholders: true });
  P = await import('./ga-planning.js');
  const books = await h.db.q('SELECT id, code FROM ga_books ORDER BY id');
  CI = books.find(b => b.code === 'CI').id;
  DP = books.find(b => b.code === 'DP').id;
  G = Object.fromEntries((await h.db.q('SELECT id, name FROM ga_groups WHERE book_id = $1', [CI])).map(g => [g.name, g.id]));
  ACT = {
    md: { id: h.users.md.id, name: 'Test MD', roles: ['approver', 'admin'] },
    acct: { id: h.users.acct.id, name: 'Test Accountant', roles: ['accountant'] },
  };
  await ok(call('POST', '/general-accounting/years', { book_id: CI, label: '2027-28' }, 'md'));
  FY27 = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2026-27'", [CI])).id;
  FY28 = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2027-28'", [CI])).id;
});
after(async () => { if (h) await h.close(); });

// ── Dimensions ────────────────────────────────────────────────────────────────────────────────────────────────────

test('dimensions: made by the ledger capability, codes and names unique in the book, values a tree, every write audited', gate, async () => {
  await refused(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'Department' }, 'viewer'), 403, 'GA_FORBIDDEN');
  const dept = (await ok(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'Department', code: 'dept', kind: 'department', required_on: ['expense'] }))).dimension;
  DEPT = dept.id;
  assert.deepEqual([dept.code, dept.kind, dept.required_on, dept.active], ['DEPT', 'department', ['expense'], true]);
  await refused(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'Departments', code: 'DEPT' }), 409, 'GA_DUPLICATE_CODE', 'code');
  await refused(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'department' }), 409, 'GA_DUPLICATE_NAME', 'name');
  await refused(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'X', code: 'bad code!' }), 400, 'GA_BAD_INPUT', 'code');
  await refused(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'X', required_on: ['revenue'] }), 400, 'GA_BAD_INPUT', 'required_on');
  const proj = (await ok(call('POST', `/general-accounting/books/${CI}/dimensions`, { name: 'Project (Test)', kind: 'project' }))).dimension;
  PROJ = proj.id;
  assert.equal(proj.code, 'PROJECT_TEST', 'a code made from the name');

  const value = async (dim, body, who = 'acct') => (await ok(call('POST', `/general-accounting/dimensions/${dim}/values`, body, who))).value;
  PRN = (await value(DEPT, { name: 'Printing', code: 'prn' })).id;
  ADM = (await value(DEPT, { name: 'Admin', owner_user_id: h.users.appr2.id })).id;
  DIE = (await value(DEPT, { name: 'Die Cutting' })).id;
  L2X = (await value(PROJ, { name: 'Line 2 expansion (Test)' })).id;
  const offset = (await value(DEPT, { name: 'Offset', parent_id: PRN })).id;
  await refused(call('POST', `/general-accounting/dimensions/${DEPT}/values`, { name: 'printing' }), 409, 'GA_DUPLICATE_NAME', 'name');
  await refused(call('POST', `/general-accounting/dimensions/${DEPT}/values`, { name: 'Elsewhere', parent_id: L2X }), 400, 'GA_BAD_INPUT', 'parent_id');
  await refused(call('POST', `/general-accounting/dimensions/${DEPT}/values`, { name: 'Ghost', owner_user_id: 999999 }), 400, 'GA_BAD_INPUT', 'owner_user_id');
  // a value can't sit under one of its own
  await refused(call('PUT', `/general-accounting/dimension-values/${PRN}`, { parent_id: offset }), 400, 'GA_BAD_INPUT', 'parent_id');
  const moved = (await ok(call('PUT', `/general-accounting/dimension-values/${offset}`, { parent_id: null, active: false }))).value;
  assert.deepEqual([moved.parent_id, moved.active], [null, false]);

  const list = await ok(call('GET', `/general-accounting/books/${CI}/dimensions`, null, 'viewer'));
  const d = list.dimensions.find(x => x.id === DEPT);
  assert.deepEqual(d.values.map(v => v.name).sort(), ['Admin', 'Die Cutting', 'Offset', 'Printing']);
  assert.equal(d.values.find(v => v.id === ADM).owner_name, 'Test Second Approver');
  assert.equal(d.values.find(v => v.id === PRN).code, 'PRN');
  // another book's dimension is not this caller's (dpOnly holds DP only)
  await refused(call('PUT', `/general-accounting/dimensions/${DEPT}`, { name: 'Nope' }, 'dpOnly'), 403, 'GA_FORBIDDEN');
  // a save that changes nothing writes nothing
  const before = (await auditOf('dimension', DEPT)).length;
  await ok(call('PUT', `/general-accounting/dimensions/${DEPT}`, { name: 'Department', required_on: ['expense'] }));
  assert.equal((await auditOf('dimension', DEPT)).length, before);
  assert.deepEqual((await auditOf('dimension_value', offset)).map(r => r.action), ['create', 'edit']);
});

// ── The ledger master ─────────────────────────────────────────────────────────────────────────────────────────────

test('the ledger master rides on the module\'s own ledger routes: GSTIN checked, PAN and state taken from it, the answer\'s shape unchanged', gate, async () => {
  const gstin = gstinOf('03', 'AAEFT1234K');
  const res = await ok(call('POST', '/general-accounting/ledgers', {
    book_id: CI, group_id: G['Sundry Creditors'], name: 'Landlord (Test)', gstin: gstin.toLowerCase(), tds_rule_key: 'in.tds.393.rent',
    credit_days: 7, credit_limit_paise: 500000 * R, tags: 'Premises, premises, Test', msme_category: 'small', udyam_no: 'udyam-pb-03-0012345',
  }));
  VEND = res.ledger.id;
  assert.deepEqual(Object.keys(res.ledger).sort(), [
    'active', 'book_id', 'code', 'group_id', 'id', 'is_system', 'manual_entry', 'name', 'notes', 'party_id', 'party_type', 'tally_name']);
  const { master } = await ok(call('GET', `/general-accounting/ledgers/${VEND}/master`, null, 'viewer'));
  assert.deepEqual(master, {
    gstin, pan: 'AAEFT1234K', state_code: '03', gst_registration: 'regular', msme_category: 'small', udyam_no: 'UDYAM-PB-03-0012345',
    tds_rule_key: 'IN.TDS.393.RENT', credit_days: 7, credit_limit_paise: 500000 * R, tags: ['Premises', 'Test'], default_dims: {},
    report_line: null, cash_flow_class: null, tax_role: null,
  });
  const created = (await auditOf('ledger', VEND))[0];
  assert.equal(created.after.gstin, gstin, 'the audit row keeps the master beside the ledger');

  const put = (body, who = 'acct') => call('PUT', `/general-accounting/ledgers/${VEND}`, body, who);
  await refused(put({ pan: 'AAAAA1111A' }), 400, 'GA_BAD_INPUT', 'pan');
  await refused(put({ state_code: '06' }), 400, 'GA_BAD_INPUT', 'state_code');
  await refused(put({ gst_registration: 'consumer' }), 400, 'GA_BAD_INPUT', 'gst_registration');
  await refused(put({ gstin: '03AAEFT1234K1ZZ' }), 400, 'GA_BAD_INPUT', 'gstin');
  await refused(put({ udyam_no: 'UDYAM-12' }), 400, 'GA_BAD_INPUT', 'udyam_no');
  await refused(put({ credit_days: -1 }), 400, 'GA_BAD_INPUT', 'credit_days');
  await refused(put({ credit_limit_paise: 12.5 }), 400, 'GA_BAD_AMOUNT', 'credit_limit_paise');
  await refused(put({ cash_flow_class: 'trading' }), 400, 'GA_BAD_INPUT', 'cash_flow_class');
  await refused(put({ tax_role: 'output_vat' }), 400, 'GA_BAD_INPUT', 'tax_role');
  await refused(put({ default_dims: { [DEPT]: L2X } }), 400, 'GA_BAD_INPUT', 'default_dims');
  // a new GSTIN in another state: the PAN and state that were the old GSTIN's follow it
  const moved = gstinOf('06', 'AAEFT1234K');
  await ok(put({ gstin: moved }));
  let m = (await ok(call('GET', `/general-accounting/ledgers/${VEND}/master`))).master;
  assert.deepEqual([m.gstin, m.pan, m.state_code], [moved, 'AAEFT1234K', '06']);
  await ok(put({ gstin: null, gst_registration: 'unregistered' }));
  m = (await ok(call('GET', `/general-accounting/ledgers/${VEND}/master`))).master;
  assert.deepEqual([m.gstin, m.gst_registration, m.pan], [null, 'unregistered', 'AAEFT1234K'], 'the PAN stays when the GSTIN goes');
  await ok(put({ gstin, gst_registration: 'regular', state_code: null }));

  // a form sent back as it was read writes nothing, master or not
  const rows = (await auditOf('ledger', VEND)).length;
  const { ledgers } = await ok(call('GET', `/general-accounting/books/${CI}/ledgers?include_inactive=1`));
  const read = ledgers.find(l => l.id === VEND);
  await ok(put({ name: read.name, code: read.code, tally_name: read.tally_name, notes: read.notes }));
  await ok(put({ tags: ['Premises', 'Test'], credit_days: 7 }));
  assert.equal((await auditOf('ledger', VEND)).length, rows);

  EXP = await ledger('Electricity (Test)', 'Direct Expenses', { default_dims: { [DEPT]: PRN }, cash_flow_class: 'operating' });
  RENT = await ledger('Rent (Test)', 'Indirect Expenses', { default_dims: { [DEPT]: ADM } });
  PROV = await ledger('Provision (Test)', 'Provisions');
  BANK = await ledger('Bank (Test)', 'Bank Accounts');
  INCOME = await ledger('Scrap Sales (Test)', 'Indirect Incomes');
  SYS = await ledger('System Only (Test)', 'Indirect Expenses');
  await ok(call('PUT', `/general-accounting/ledgers/${SYS}`, { manual_entry: false }, 'md'));
  const book = await ok(call('GET', `/general-accounting/books/${CI}/ledger-master`, null, 'viewer'));
  const exp = book.ledgers.find(l => l.id === EXP);
  assert.deepEqual([exp.nature, exp.default_dims, exp.cash_flow_class], ['expense', { [DEPT]: PRN }, 'operating']);
  const choices = await ok(call('GET', `/general-accounting/books/${CI}/planning-choices`, null, 'viewer'));
  assert.equal(choices.states.find(s => s.code === '03').name, 'Punjab');
  assert.ok(Array.isArray(choices.tds_rules));
});

test('an employee sub-ledger links to an HR person; the employee list needs HR & Payroll access and hides whom HR hides', gate, async () => {
  const person = await h.db.one("INSERT INTO hr.people (code, name) VALUES ('T-EMP-1', 'Test Employee (Demo)') RETURNING id");
  const hidden = await h.db.one("INSERT INTO hr.people (code, name) VALUES ('T-EMP-2', 'Hidden Employee (Demo)') RETURNING id");
  const staffAdvance = await ledger('Staff Advance (Test)', 'Loans & Advances (Asset)');
  await refused(call('PUT', `/general-accounting/ledgers/${staffAdvance}`, { party_type: 'employee', party_id: person.id }), 403, 'GA_FORBIDDEN');
  await refused(call('PUT', `/general-accounting/ledgers/${staffAdvance}`, { party_type: 'employee', party_id: 999999 }, 'md'), 400, 'GA_BAD_INPUT', 'party_id');
  const linked = (await ok(call('PUT', `/general-accounting/ledgers/${staffAdvance}`, { party_type: 'employee', party_id: person.id }, 'md'))).ledger;
  assert.deepEqual([linked.party_type, linked.party_id], ['employee', person.id]);

  await refused(call('GET', `/general-accounting/books/${CI}/employees`, null, 'acct'), 403, 'GA_FORBIDDEN');
  await h.db.q("INSERT INTO hr.access (user_id, level) VALUES ($1, 'accounts')", [h.users.acct.id]);
  await h.db.q("INSERT INTO hr.access_hidden (user_id, person_id, mode) VALUES ($1, $2, 'all')", [h.users.acct.id, hidden.id]);
  const { people } = await ok(call('GET', `/general-accounting/books/${CI}/employees`, null, 'acct'));
  assert.ok(people.some(p => p.id === person.id && p.name === 'Test Employee (Demo)'));
  assert.ok(!people.some(p => p.id === hidden.id), 'a person HR hides from this login is not listed');
  assert.deepEqual(Object.keys(people[0]).sort(), ['code', 'id', 'name', 'status'], 'nothing of pay or bank');
});

// ── Memorandum and optional vouchers ──────────────────────────────────────────────────────────────────────────────

test('a memorandum voucher never posts until it is converted; only its maker sets it; Convert to regular submits it the normal way', gate, async () => {
  const v = await draft([{ ledger_id: RENT, debit_paise: 25000 * R, dims: { [DEPT]: ADM } }, { ledger_id: VEND, credit_paise: 25000 * R }],
    { narration: 'Proposed rent for the new shed (memo)' });
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { entry_class: 'memo' }, 'md'), 403, 'GA_NOT_MAKER');
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { entry_class: 'draft' }), 400, 'GA_BAD_INPUT', 'entry_class');
  const set = await ok(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { entry_class: 'memo' }));
  assert.equal(set.planning.entry_class, 'memo');
  const memo = await refused(call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'acct'), 409, 'GA_MEMO_VOUCHER');
  assert.match(memo.error, /memorandum voucher/);
  assert.equal((await voucher(v.id)).status, 'draft', 'nothing changed');
  const list = await ok(call('GET', `/general-accounting/books/${CI}/memo-vouchers`, null, 'viewer'));
  assert.deepEqual(list.vouchers.map(x => [x.id, x.entry_class, x.total_paise]), [[v.id, 'memo', 25000 * R]]);
  // an optional one too, then made regular and submitted in one press: a journal waits for an Approver
  await ok(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { entry_class: 'optional' }));
  await refused(call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'acct'), 409, 'GA_MEMO_VOUCHER');
  await refused(call('POST', `/general-accounting/vouchers/${v.id}/convert`, { submit: true }, 'md'), 403, 'GA_NOT_MAKER');
  const converted = await ok(call('POST', `/general-accounting/vouchers/${v.id}/convert`, { submit: true }));
  assert.equal(converted.voucher.status, 'submitted');
  assert.equal((await voucher(v.id)).entry_class, 'regular');
  await refused(call('POST', `/general-accounting/vouchers/${v.id}/convert`, {}), 409, 'GA_NOT_DRAFT');
  assert.deepEqual((await auditOf('voucher', v.id)).map(r => r.action), ['create', 'planning', 'planning', 'convert', 'submit']);
  // a planning flag never on a voucher that is not a draft
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { entry_class: 'memo' }), 409, 'GA_NOT_DRAFT');
  // and the database keeps it even when the app is bypassed
  const other = await draft([{ ledger_id: RENT, debit_paise: 100 * R }, { ledger_id: VEND, credit_paise: 100 * R }]);
  await ok(call('PUT', `/general-accounting/vouchers/${other.id}/planning`, { entry_class: 'memo' }));
  await assert.rejects(h.db.q("UPDATE ga_vouchers SET status = 'submitted' WHERE id = $1", [other.id]), e => e.detail === 'GA_MEMO_VOUCHER');
});

// ── Auto-reversing journals and the run-due job ───────────────────────────────────────────────────────────────────

test('an auto-reversing journal: set on its draft, frozen once posted, reversed once by the run-due job on its day', gate, async () => {
  const lines = [{ ledger_id: EXP, debit_paise: 110000 * R, dims: { [DEPT]: PRN } }, { ledger_id: PROV, credit_paise: 110000 * R }];
  const v = await draft(lines, { who: 'md', date: '2027-01-31', narration: 'Electricity not yet billed — provision' });
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: '2027-01-31' }, 'md'), 409, 'GA_BAD_DATE', 'auto_reverse_on');
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: '2027-02-30' }, 'md'), 400, 'GA_BAD_DATE');
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: '2027-02-01', entry_class: 'memo' }, 'md'), 400, 'GA_BAD_INPUT', 'auto_reverse_on');
  await ok(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: '2027-02-01' }, 'md'));
  const receipt = await draft([{ ledger_id: BANK, debit_paise: 100 * R }, { ledger_id: INCOME, credit_paise: 100 * R }], { type: 'receipt' });
  await refused(call('PUT', `/general-accounting/vouchers/${receipt.id}/planning`, { auto_reverse_on: '2027-02-01' }), 400, 'GA_BAD_INPUT', 'auto_reverse_on');

  const posted = await ok(call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'md'));
  assert.equal(posted.voucher.status, 'posted');
  await refused(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: '2027-02-02' }, 'md'), 409, 'GA_NOT_DRAFT');
  let list = await ok(call('GET', `/general-accounting/books/${CI}/auto-reversals`, null, 'viewer'));
  assert.equal(list.journals.find(j => j.id === v.id).state, 'scheduled');

  // not yet due: nothing happens
  let run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-01-31' }, 'md'));
  assert.deepEqual(run.reversals, []);
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-02-01' }, 'md'));
  assert.equal(run.reversals.length, 1);
  assert.deepEqual([run.reversals[0].voucher_id, run.reversals[0].status, run.reversals[0].reversal.status], [v.id, 'done', 'posted']);
  const rev = await voucher(run.reversals[0].reversal.id);
  assert.deepEqual([rev.reversal_of_id, rev.voucher_date], [v.id, '2027-02-01']);
  assert.equal((await voucher(v.id)).reversed_by_id, rev.id);
  // a second run finds the work done
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-03-31' }, 'md'));
  assert.deepEqual(run.reversals, []);
  list = await ok(call('GET', `/general-accounting/books/${CI}/auto-reversals`));
  assert.deepEqual(['reversed', rev.number], [list.journals.find(j => j.id === v.id).state, list.journals.find(j => j.id === v.id).reversal_number]);
});

test('the run-due job: an accountant\'s reversal waits for an Approver, a stopped one is left alone, a locked month is a failure kept to retry', gate, async () => {
  const make = async (date, on, amount) => {
    const v = await draft([{ ledger_id: EXP, debit_paise: amount * R, dims: { [DEPT]: PRN } }, { ledger_id: PROV, credit_paise: amount * R }], { who: 'md', date });
    await ok(call('PUT', `/general-accounting/vouchers/${v.id}/planning`, { auto_reverse_on: on }, 'md'));
    return (await ok(call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'md'))).voucher;
  };
  const a = await make('2027-02-27', '2027-02-28', 1000);
  const b = await make('2027-02-27', '2027-02-28', 2000);
  const c = await make('2027-01-20', '2027-03-01', 3000);

  await refused(call('POST', `/general-accounting/vouchers/${b.id}/auto-reversal`, { hold: true }), 400, 'GA_REASON_REQUIRED');
  await ok(call('POST', `/general-accounting/vouchers/${b.id}/auto-reversal`, { hold: true, reason: 'The bill came in: reverse it with the bill' }));
  let run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-02-28' }, 'acct'));
  assert.deepEqual(run.reversals.map(r => [r.voucher_id, r.status, r.reversal.status]), [[a.id, 'waiting', 'submitted']]);
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-02-28' }, 'acct'));
  assert.deepEqual(run.reversals.map(r => [r.voucher_id, r.status]), [[a.id, 'waiting']], 'still waiting, and no second reversal');
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE reversal_of_id = $1', [a.id])).n, 1);
  const waiting = run.reversals[0].reversal.id;
  await ok(call('POST', `/general-accounting/vouchers/${waiting}/approve`, {}, 'md'));
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-02-28' }, 'acct'));
  assert.deepEqual(run.reversals, [], 'approved: done');
  assert.equal((await voucher(a.id)).reversed_by_id, waiting);
  assert.equal((await voucher(b.id)).reversed_by_id, null, 'the stopped one was left alone');

  // March is locked: c's reversal (1 March) fails, is kept with the reason, and is tried again once March opens
  const march = await h.db.one("SELECT id FROM ga_periods WHERE book_id = $1 AND start_date = '2027-03-01'", [CI]);
  await ok(call('PUT', `/general-accounting/periods/${march.id}/status`, { status: 'closing' }, 'md'));
  await ok(call('PUT', `/general-accounting/periods/${march.id}/status`, { status: 'locked' }, 'md'));
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-03-01' }, 'md'));
  const failed = run.reversals.find(r => r.voucher_id === c.id);
  assert.deepEqual([failed.status, failed.code], ['failed', 'GA_PERIOD_LOCKED']);
  let list = await ok(call('GET', `/general-accounting/books/${CI}/auto-reversals`));
  assert.equal(list.journals.find(j => j.id === c.id).state, 'failed');
  assert.match(list.journals.find(j => j.id === c.id).message, /locked/);
  await ok(call('PUT', `/general-accounting/periods/${march.id}/status`, { status: 'closing', reason: 'a late provision to reverse' }, 'md'));
  await ok(call('PUT', `/general-accounting/periods/${march.id}/status`, { status: 'open', reason: 'reopened for the test' }, 'md'));
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-03-01' }, 'md'));
  assert.deepEqual(run.reversals.map(r => [r.voucher_id, r.status]), [[c.id, 'done']]);
  const job = await h.db.one('SELECT status, attempts FROM ga_auto_reversals WHERE voucher_id = $1', [c.id]);
  assert.deepEqual([job.status, job.attempts], ['done', 2]);
  // let the stopped one run again: it is reversed on the next press
  await ok(call('POST', `/general-accounting/vouchers/${b.id}/auto-reversal`, { hold: false }));
  run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-03-01' }, 'md'));
  assert.deepEqual(run.reversals.map(r => [r.voucher_id, r.status]), [[b.id, 'done']]);
  list = await ok(call('GET', `/general-accounting/books/${CI}/auto-reversals`));
  assert.ok(list.journals.filter(j => [a.id, b.id, c.id].includes(j.id)).every(j => j.state === 'reversed'));
  // a viewer runs nothing
  await refused(call('POST', `/general-accounting/books/${CI}/run-due`, {}, 'viewer'), 403, 'GA_FORBIDDEN');
});

// ── Recurring entries ─────────────────────────────────────────────────────────────────────────────────────────────

test('a recurring entry is checked as the voucher it makes: balanced, its type\'s shape, no bill details, typed ledgers only', gate, async () => {
  const make = (body, who = 'acct') => call('POST', `/general-accounting/books/${CI}/recurring`, {
    name: 'Rent', voucher_type: 'journal', frequency: 'monthly', start_on: '2027-01-01', ...body,
  }, who);
  const rent = l => ({ template: { narration: 'Rent for {month}', lines: l } });
  await refused(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 90 }])), 409, 'GA_UNBALANCED');
  await refused(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: BANK, credit_paise: 100 }])), 409, 'GA_SHAPE');
  await refused(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100, bill_ref: 'R-1' }])), 400, 'GA_BAD_INPUT', 'lines[1].bill_ref');
  await refused(make(rent([{ ledger_id: SYS, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }])), 409, 'GA_SYSTEM_LEDGER');
  await refused(make({ ...rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }]), frequency: 'weekly' }), 400, 'GA_BAD_INPUT', 'frequency');
  await refused(make({ ...rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }]), end_on: '2026-12-31' }), 409, 'GA_BAD_DATE', 'end_on');
  await refused(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }]), 'viewer'), 403, 'GA_FORBIDDEN');
  const made = await ok(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }])));
  assert.equal(made.warnings.length, 1, 'the expense line lacks its department: a warning, not a refusal');
  assert.equal(made.recurring.next_run_on, '2027-01-01');
  await refused(make(rent([{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: VEND, credit_paise: 100 }])), 409, 'GA_DUPLICATE_NAME', 'name');
  await ok(call('PUT', `/general-accounting/recurring/${made.recurring.id}`, { active: false }));
});

test('"Run due now": each due day makes its voucher once, {month} filled in, the schedule moving on; a re-run makes nothing twice', gate, async () => {
  const made = (await ok(call('POST', `/general-accounting/books/${CI}/recurring`, {
    name: 'Office rent (Test)', voucher_type: 'journal', frequency: 'monthly', day_of_month: 31, start_on: '2027-01-01',
    template: { narration: 'Office rent for {month}', lines: [
      { ledger_id: RENT, debit_paise: 50000 * R, dims: { [DEPT]: ADM } }, { ledger_id: VEND, credit_paise: 50000 * R }] },
  }))).recurring;
  assert.equal(made.next_run_on, '2027-01-31', '31 is the last day of the month');
  assert.deepEqual(made.upcoming, ['2027-01-31', '2027-02-28', '2027-03-31']);
  const run = await ok(call('POST', `/general-accounting/books/${CI}/run-due`, { as_of: '2027-03-15' }));
  const mine = run.recurring.filter(r => r.recurring_id === made.id);
  assert.deepEqual(mine.map(r => [r.run_on, r.status, r.voucher.status]), [['2027-01-31', 'created', 'draft'], ['2027-02-28', 'created', 'draft']]);
  const v = await h.db.one('SELECT narration, source_type, source_key, created_by FROM ga_vouchers WHERE id = $1', [mine[1].voucher.id]);
  assert.deepEqual(v, { narration: 'Office rent for Feb 2027', source_type: 'recurring', source_key: `${made.id}:2027-02-28`, created_by: 'Test Accountant' });
  const lines = await h.db.q('SELECT ledger_id, debit, credit, dims FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [mine[1].voucher.id]);
  assert.deepEqual(lines.map(l => [l.ledger_id, l.debit, l.credit, l.dims]), [[RENT, 50000, 0, { [DEPT]: ADM }], [VEND, 0, 50000, {}]]);
  const view = await ok(call('GET', `/general-accounting/recurring/${made.id}`, null, 'viewer'));
  assert.equal(view.recurring.next_run_on, '2027-03-31');
  assert.deepEqual(view.runs.map(r => [r.run_on, r.status]), [['2027-02-28', 'created'], ['2027-01-31', 'created']]);
  const again = await ok(call('POST', `/general-accounting/recurring/${made.id}/run`, { as_of: '2027-03-15' }));
  assert.deepEqual(again.recurring, [], 'nothing is due twice');
  assert.equal((await h.db.one("SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE source_type = 'recurring' AND source_key LIKE $1", [`${made.id}:%`])).n, 2);
  const audit = await auditOf('recurring', made.id);
  assert.deepEqual(audit.map(r => [r.action, r.source]), [['create', 'ui'], ['run', 'automation'], ['run', 'automation']]);
  // the day moves to the 15th after two runs: the next run is in the next month, never a second one in February
  const edited = await ok(call('PUT', `/general-accounting/recurring/${made.id}`, { day_of_month: 15 }));
  assert.equal(edited.recurring.next_run_on, '2027-03-15');
});

test('a run that is refused is kept as failed, the schedule waits on that day, and a skip moves it on with a reason', gate, async () => {
  const made = (await ok(call('POST', `/general-accounting/books/${CI}/recurring`, {
    name: 'Power accrual (Test)', voucher_type: 'journal', frequency: 'monthly', day_of_month: 1, start_on: '2026-12-01', run_mode: 'submit',
    template: { narration: 'Power for {month}', lines: [
      { ledger_id: EXP, debit_paise: 1000 * R, dims: { [DEPT]: PRN } }, { ledger_id: PROV, credit_paise: 1000 * R }] },
  }, 'md'))).recurring;
  let run = await ok(call('POST', `/general-accounting/recurring/${made.id}/run`, { as_of: '2027-01-10' }, 'md'));
  assert.deepEqual(run.recurring.map(r => [r.run_on, r.status, r.code]), [['2026-12-01', 'failed', 'GA_BEFORE_BOOKS']]);
  assert.equal((await h.db.one("SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE source_key = $1", [`${made.id}:2026-12-01`])).n, 0, 'rolled back alone');
  run = await ok(call('POST', `/general-accounting/recurring/${made.id}/run`, { as_of: '2027-01-10' }, 'md'));
  assert.deepEqual(run.recurring.map(r => [r.run_on, r.status]), [['2026-12-01', 'failed']], 'the same day, tried again');
  await refused(call('POST', `/general-accounting/recurring/${made.id}/skip`, { run_on: '2027-01-01', reason: 'x' }, 'md'), 409, 'GA_CHANGED', 'run_on');
  await refused(call('POST', `/general-accounting/recurring/${made.id}/skip`, { run_on: '2026-12-01' }, 'md'), 400, 'GA_REASON_REQUIRED');
  await ok(call('POST', `/general-accounting/recurring/${made.id}/skip`, { run_on: '2026-12-01', reason: 'Before the books begin' }, 'md'));
  run = await ok(call('POST', `/general-accounting/recurring/${made.id}/run`, { as_of: '2027-01-10' }, 'md'));
  assert.deepEqual(run.recurring.map(r => [r.run_on, r.status, r.voucher.status]), [['2027-01-01', 'created', 'posted']], 'an Approver\'s run posts, self-approved');
  const view = await ok(call('GET', `/general-accounting/recurring/${made.id}`));
  assert.deepEqual(view.runs.map(r => [r.run_on, r.status]), [['2027-01-01', 'created'], ['2026-12-01', 'skipped']]);
  assert.equal(view.recurring.next_run_on, '2027-02-01');
});

// ── Budgets ───────────────────────────────────────────────────────────────────────────────────────────────────────

let BUDGET;
const months = (rupees, from = 1) => Array.from({ length: 12 }, (_, i) => (i + 1 >= from ? rupees * R : 0));

test('a budget: rows by ledger or group × dimensions × month, draft → submitted → approved by an Approver, revised into a new version', gate, async () => {
  await refused(call('POST', `/general-accounting/books/${CI}/budgets`, { year_id: FY27, name: 'Plan' }, 'viewer'), 403, 'GA_FORBIDDEN');
  const made = (await ok(call('POST', `/general-accounting/books/${CI}/budgets`, { year_id: FY27, name: 'Expense budget (Test)' }))).budget;
  BUDGET = made.id;
  assert.deepEqual([made.status, made.version, made.year_label], ['draft', 1, '2026-27']);
  await refused(call('POST', `/general-accounting/books/${CI}/budgets`, { year_id: FY27, name: 'expense budget (test)' }), 409, 'GA_DUPLICATE_NAME', 'name');
  const put = (rows, who = 'acct') => call('PUT', `/general-accounting/budgets/${BUDGET}/lines`, { rows }, who);
  await refused(put([{ ledger_id: EXP, months: [1, 2, 3] }]), 400, 'GA_BAD_INPUT', 'rows[0].months');
  await refused(put([{ ledger_id: EXP, group_id: G['Direct Expenses'], months: months(1) }]), 400, 'GA_BAD_INPUT', 'rows[0].ledger_id');
  await refused(put([{ ledger_id: EXP, months: months(1) }, { ledger_id: EXP, months: months(2) }]), 400, 'GA_BAD_INPUT', 'rows[1]');
  await refused(put([{ ledger_id: EXP, months: [...months(1).slice(0, 11), -5] }]), 400, 'GA_BAD_AMOUNT', 'rows[0].months');
  await refused(put([{ ledger_id: EXP, dims: { [DEPT]: L2X }, months: months(1) }]), 400, 'GA_BAD_INPUT', 'rows[0].dims');
  const saved = await ok(put([
    { ledger_id: EXP, dims: { [DEPT]: PRN }, months: months(100000) },
    { ledger_id: EXP, dims: { [DEPT]: DIE }, months: months(40000) },
    { ledger_id: RENT, dims: { [DEPT]: ADM }, months: months(50000) },
    { group_id: G['Indirect Expenses'], dims: {}, months: months(10000, 10) },
    { ledger_id: INCOME, months: months(5000) },
    { ledger_id: PROV, months: Array(12).fill(0) },
  ]));
  assert.equal(saved.rows.length, 5, 'a row of all zeros is no row');
  assert.equal(saved.saved.lines, 12 * 4 + 3);
  assert.equal(saved.rows.find(r => r.group_id === G['Indirect Expenses']).name, 'Indirect Expenses');
  await refused(call('POST', `/general-accounting/budgets/${BUDGET}/approve`, {}, 'md'), 409, 'GA_BAD_TRANSITION');
  await ok(call('POST', `/general-accounting/budgets/${BUDGET}/submit`, {}));
  await refused(put([]), 409, 'GA_NOT_DRAFT');
  await refused(call('POST', `/general-accounting/budgets/${BUDGET}/approve`, {}, 'acct'), 403, 'GA_FORBIDDEN');
  await refused(call('POST', `/general-accounting/budgets/${BUDGET}/reject`, {}, 'md'), 400, 'GA_REASON_REQUIRED');
  await ok(call('POST', `/general-accounting/budgets/${BUDGET}/reject`, { reason: 'Power looks low for March' }, 'md'));
  assert.equal((await ok(call('GET', `/general-accounting/budgets/${BUDGET}`))).budget.status, 'draft');
  await ok(call('POST', `/general-accounting/budgets/${BUDGET}/submit`, {}));
  const approved = (await ok(call('POST', `/general-accounting/budgets/${BUDGET}/approve`, {}, 'md'))).budget;
  assert.deepEqual([approved.status, approved.approved_by], ['approved', 'Test MD']);
  const view = await ok(call('GET', `/general-accounting/budgets/${BUDGET}`, null, 'viewer'));
  assert.deepEqual(view.history.map(r => r.action), ['create', 'lines', 'submit', 'reject', 'submit', 'approve']);
  assert.equal(view.months[0].label, 'Apr 2026');

  // a revision: a new draft version with the same rows; approving it archives the version it replaces
  const revised = (await ok(call('POST', `/general-accounting/budgets/${BUDGET}/revise`, {}))).budget;
  assert.deepEqual([revised.version, revised.status, revised.name], [2, 'draft', 'Expense budget (Test)']);
  await refused(call('POST', `/general-accounting/budgets/${BUDGET}/revise`, {}), 409, 'GA_EXISTS');
  assert.equal((await ok(call('GET', `/general-accounting/budgets/${revised.id}`))).rows.length, 5);
  await ok(call('POST', `/general-accounting/budgets/${revised.id}/submit`, {}));
  await ok(call('POST', `/general-accounting/budgets/${revised.id}/approve`, {}, 'md'));
  assert.equal((await ok(call('GET', `/general-accounting/budgets/${BUDGET}`))).budget.status, 'archived');
  BUDGET = revised.id;
  // an approved budget is an Approver's to archive
  await refused(call('POST', `/general-accounting/budgets/${BUDGET}/archive`, {}, 'acct'), 403, 'GA_FORBIDDEN');
});

test('budget against actual: rows with twelve months each, group rows add the ledgers under them, unbudgeted spending shown, each figure drilling to its lines', gate, async () => {
  const before = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}`));
  const printing = r => r.ledger_id === EXP && r.dims[DEPT] === PRN;
  const base = before.rows.find(printing).actual[9];     // January 2027 (month 10): the provisions and their reversals of the tests above
  await post([{ ledger_id: EXP, debit_paise: 80000 * R, dims: { [DEPT]: PRN } }, { ledger_id: BANK, credit_paise: 80000 * R }],
    { type: 'payment', date: '2027-01-20', narration: 'Power bill for January' });
  await post([{ ledger_id: RENT, debit_paise: 50000 * R, dims: { [DEPT]: ADM, [PROJ]: L2X } }, { ledger_id: BANK, credit_paise: 50000 * R }],
    { type: 'payment', date: '2027-01-05', narration: 'Rent for January' });
  const stationery = await ledger('Stationery (Test)', 'Indirect Expenses');
  const unbudgetedLedger = await ledger('Travel (Test)', 'Direct Expenses');
  await post([{ ledger_id: stationery, debit_paise: 1500 * R, dims: { [DEPT]: ADM } }, { ledger_id: unbudgetedLedger, debit_paise: 700 * R, dims: { [DEPT]: PRN } },
    { ledger_id: BANK, credit_paise: 2200 * R }], { type: 'payment', date: '2027-02-02', narration: 'Petty spends' });
  const bva = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}`, null, 'viewer'));
  const row = bva.rows.find(printing);
  assert.equal(row.actual[9] - base, 80000 * R);
  assert.equal(row.budget[9], 100000 * R);
  assert.equal(bva.rows.find(r => r.ledger_id === RENT).actual[9], 50000 * R, 'a row of {Department: Admin} counts a line tagged Admin and more');
  const group = bva.rows.find(r => r.group_id === G['Indirect Expenses']);
  assert.equal(group.actual[10], 1500 * R, 'the group row adds Stationery, a ledger under it');
  const extra = bva.rows.find(r => r.kind === 'unbudgeted');
  assert.deepEqual([extra.ledger_id, extra.actual[10], extra.budget[10]], [unbudgetedLedger, 700 * R, 0]);
  assert.ok(!bva.rows.some(r => r.kind === 'unbudgeted' && r.ledger_id === stationery), 'covered by its group row');
  // one department
  const admin = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}&value=${ADM}`));
  assert.deepEqual(admin.rows.map(r => [r.name, r.kind]), [['Rent (Test)', 'ledger'], ['Stationery (Test)', 'unbudgeted']],
    'under Admin, the group row (all departments) is not Admin\'s, so Admin\'s stationery is unbudgeted spending');
  assert.equal(admin.rows[1].actual[10], 1500 * R);
  assert.equal(admin.value.name, 'Admin');
  // the drill: the posted lines behind January's Printing power
  const drill = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual/lines?budget=${BUDGET}&ledger=${EXP}&dims=${encodeURIComponent(JSON.stringify({ [DEPT]: PRN }))}&months=10`));
  assert.ok(drill.lines.some(l => l.narration === 'Power bill for January' && l.debit_paise === 80000 * R && l.month_no === 10));
  assert.ok(drill.lines.every(l => l.ledger_id === EXP && l.dims[DEPT] === PRN));
  await refused(call('GET', `/general-accounting/books/${CI}/budget-vs-actual/lines?budget=${BUDGET}&ledger=${EXP}&months=13`), 400, 'GA_BAD_INPUT', 'months');
  await refused(call('GET', `/general-accounting/books/${DP}/budget-vs-actual?budget=${BUDGET}`, null, 'md'), 404, 'GA_NOT_FOUND');
});

test('copy last year\'s actuals into next year\'s draft: by department, with an uplift, merged or replacing', gate, async () => {
  const next = (await ok(call('POST', `/general-accounting/books/${CI}/budgets`, { year_id: FY28, name: 'Expense budget 2027-28 (Test)' }))).budget;
  const copied = await ok(call('POST', `/general-accounting/budgets/${next.id}/copy-actuals`, { dimension_id: DEPT, uplift_pct: 10 }));
  assert.equal(copied.copied.from_year, '2026-27');
  const power = copied.rows.find(r => r.ledger_id === EXP && r.dims[DEPT] === PRN);
  const actual = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}`));
  const was = actual.rows.find(r => r.ledger_id === EXP && r.dims[DEPT] === PRN).actual;
  assert.deepEqual(power.months, was.map(p => Math.max(Math.floor((p * 110 + 50) / 100), 0)), 'last year\'s months, up 10%');
  const rent = copied.rows.find(r => r.ledger_id === RENT);
  assert.deepEqual(rent.dims, { [DEPT]: ADM }, 'only the chosen dimension is carried');
  await ok(call('PUT', `/general-accounting/budgets/${next.id}/lines`, { rows: [{ ledger_id: RENT, dims: { [DEPT]: ADM }, months: months(1) }] }));
  const merged = await ok(call('POST', `/general-accounting/budgets/${next.id}/copy-actuals`, { dimension_id: DEPT }));
  assert.deepEqual(merged.rows.find(r => r.ledger_id === RENT).months, months(1), 'a row the budget has is kept');
  const replaced = await ok(call('POST', `/general-accounting/budgets/${next.id}/copy-actuals`, { replace: true }));
  assert.ok(replaced.rows.every(r => Object.keys(r.dims).length === 0), 'by ledger alone');
  await refused(call('POST', `/general-accounting/budgets/${next.id}/copy-actuals`, { uplift_pct: 1000 }), 400, 'GA_BAD_INPUT', 'uplift_pct');
  await refused(call('POST', `/general-accounting/budgets/${next.id}/copy-actuals`, { from_year_id: FY28, natures: ['wages'] }), 400, 'GA_BAD_INPUT', 'natures');
});

test('a department head\'s grant: their budget rows and actuals only, their rows to set and no others, refused everywhere else', gate, async () => {
  const { gaForgetAccess } = await import('./ga-access.js');
  await h.db.q(`UPDATE ga_access SET roles = ARRAY['department_head'], scope = $2::jsonb WHERE user_id = $1 AND book_id = $3`,
    [h.users.auditor.id, JSON.stringify({ dimension_values: [PRN] }), CI]);
  gaForgetAccess(h.users.auditor.id);
  const draftBudget = (await ok(call('POST', `/general-accounting/books/${CI}/budgets`, { year_id: FY27, name: 'Printing plan (Test)' }))).budget;
  await ok(call('PUT', `/general-accounting/budgets/${draftBudget.id}/lines`, { rows: [
    { ledger_id: EXP, dims: { [DEPT]: PRN }, months: months(10) }, { ledger_id: RENT, dims: { [DEPT]: ADM }, months: months(20) }] }));

  const dims = await ok(call('GET', `/general-accounting/books/${CI}/dimensions`, null, 'auditor'));
  assert.deepEqual(dims.dimensions.map(d => [d.code, d.values.map(v => v.name)]), [['DEPT', ['Printing']]]);
  const view = await ok(call('GET', `/general-accounting/budgets/${draftBudget.id}`, null, 'auditor'));
  assert.deepEqual(view.rows.map(r => r.name), ['Electricity (Test)']);
  const list = await ok(call('GET', `/general-accounting/books/${CI}/budgets`, null, 'auditor'));
  assert.equal(list.budgets.find(b => b.id === draftBudget.id).total_paise, 120 * R);
  const bva = await ok(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}`, null, 'auditor'));
  assert.ok(bva.rows.length > 0 && bva.rows.filter(r => r.kind !== 'unbudgeted').every(r => r.dims[DEPT] === PRN), 'Printing rows only');
  assert.deepEqual(bva.rows.filter(r => r.kind === 'unbudgeted').map(r => [r.name, r.actual[10]]), [['Travel (Test)', 700 * R]],
    'and only Printing\'s unbudgeted spending');
  await refused(call('GET', `/general-accounting/books/${CI}/budget-vs-actual?budget=${BUDGET}&value=${ADM}`, null, 'auditor'), 403, 'GA_FORBIDDEN');
  // their rows: set, and the Admin row untouched; an Admin row refused
  await refused(call('PUT', `/general-accounting/budgets/${draftBudget.id}/lines`, { rows: [{ ledger_id: RENT, dims: { [DEPT]: ADM }, months: months(1) }] }, 'auditor'),
    403, 'GA_FORBIDDEN', 'rows[0].dims');
  await ok(call('PUT', `/general-accounting/budgets/${draftBudget.id}/lines`, { rows: [{ ledger_id: EXP, dims: { [DEPT]: PRN }, months: months(30) }] }, 'auditor'));
  const all = await ok(call('GET', `/general-accounting/budgets/${draftBudget.id}`, null, 'md'));
  assert.deepEqual(all.rows.map(r => [r.name, r.months[0]]).sort(), [['Electricity (Test)', 30 * R], ['Rent (Test)', 20 * R]]);
  // and nothing that needs the whole book
  await refused(call('POST', `/general-accounting/budgets/${draftBudget.id}/submit`, {}, 'auditor'), 403, 'GA_FORBIDDEN');
  await refused(call('GET', `/general-accounting/books/${CI}/recurring`, null, 'auditor'), 403, 'GA_FORBIDDEN');
  await refused(call('GET', `/general-accounting/books/${CI}/ledger-master`, null, 'auditor'), 403, 'GA_FORBIDDEN');
});

// ── The narration recall, and the demo ────────────────────────────────────────────────────────────────────────────

test('the voucher form\'s current balance: every ledger\'s posted balance as at the voucher\'s date, signed Dr positive', gate, async () => {
  const at = async to => (await ok(call('GET', `/general-accounting/books/${CI}/ledger-balances?to=${to}`, null, 'viewer'))).balances;
  const jan = await at('2027-01-20');
  const feb = await at('2027-02-02');
  const all = await h.db.one(`SELECT COALESCE(SUM(l.debit) - SUM(l.credit), 0) AS b FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
                               WHERE v.status = 'posted' AND l.ledger_id = $1 AND v.voucher_date <= '2027-02-02'`, [BANK]);
  assert.equal(feb[BANK], Math.round(all.b * 100));
  assert.ok(feb[BANK] < 0, 'the bank paid out: a credit balance');
  assert.notEqual(jan[BANK], feb[BANK], 'a later day takes the later payments');
  assert.equal(jan[String(INCOME)], undefined, 'a ledger with nothing posted is nil, and left out');
  await refused(call('GET', `/general-accounting/books/${CI}/ledger-balances?to=2027-02-30`), 400, 'GA_BAD_DATE', 'to');
});

test('Alt+R / Ctrl+R: the narration of the last voucher with the party\'s ledger, or of the same type', gate, async () => {
  const party = await ok(call('GET', `/general-accounting/books/${CI}/last-narration?ledger=${VEND}`));
  assert.ok(party.narration && party.voucher.id);
  const typed = await ok(call('GET', `/general-accounting/books/${CI}/last-narration?type=payment`));
  assert.equal(typed.narration, 'Petty spends');
  await refused(call('GET', `/general-accounting/books/${CI}/last-narration`), 400, 'GA_BAD_INPUT', 'type');
  await refused(call('GET', `/general-accounting/books/${CI}/last-narration?type=memo`), 400, 'GA_BAD_INPUT', 'type');
});

test('the demo seed makes its departments, ledgers, budget, rent and drafts through the app\'s own functions, once', gate, async () => {
  const actors = {
    acct: { id: h.users.acct.id, name: 'Test Accountant', roles: ['accountant'] },
    md: { id: h.users.md.id, name: 'Test MD', roles: ['approver', 'admin'] },
  };
  const first = await h.db.tx((qc, oc) => P.gaSeedPlanningDemo(qc, oc, { bookId: DP, actors, runAsOf: '2027-03-31' }));
  assert.deepEqual(first.made, { dimensions: 2, values: 6, ledgers: 7, budgets: 1, recurring: 1, vouchers: 2 });
  assert.deepEqual(first.runs.recurring.map(r => r.run_on), ['2027-01-01', '2027-02-01', '2027-03-01']);
  const again = await h.db.tx((qc, oc) => P.gaSeedPlanningDemo(qc, oc, { bookId: DP, actors }));
  assert.deepEqual(again.made, { dimensions: 0, values: 0, ledgers: 0, budgets: 0, recurring: 0, vouchers: 0 });
  const budget = await h.db.one("SELECT status, name FROM ga_budgets WHERE book_id = $1", [DP]);
  assert.deepEqual([budget.status, budget.name], ['approved', 'Expense budget 2026-27 (Demo)']);
  const memo = await h.db.one("SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE book_id = $1 AND entry_class = 'memo'", [DP]);
  assert.equal(memo.n, 1);
  const accrual = await h.db.one('SELECT auto_reverse_on FROM ga_vouchers WHERE book_id = $1 AND auto_reverse_on IS NOT NULL', [DP]);
  assert.equal(accrual.auto_reverse_on, '2027-02-01');
  const names = (await h.db.q('SELECT name FROM ga_ledgers WHERE book_id = $1 AND name LIKE $2', [DP, '%(Demo)'])).map(r => r.name);
  assert.ok(names.includes('Demo Estates (Demo)'));
});
