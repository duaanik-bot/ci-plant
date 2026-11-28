import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

// The shell's two reads against a real database (master design 2026-11-20 §3, §5; S9): the Gateway's Attention strip and the global
// search, for each kind of login — an accountant, an approver, a viewer, a department head limited to one department, a login of the
// other book — with every figure checked against rows made for it. Opt-in, because it boots its own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-shell.test.js
//
// One boot for the file. The vouchers are made and posted through the module's own functions; the rows other parts of the build own
// (bills and their allocations, compliance items, bank lines, source links, tasks, documents) are written here in SQL, as their own
// screens are not this slice's. Every party, GSTIN, PAN, amount and file is invented.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let V;                           // ga-vouchers.js
let CI, DP;
let RENT, TDS, BANK, CUST, VEND; // ledgers
let DEPT, PRINTING, ADMIN;       // a dimension and two of its values
let ACT;                         // actors by login key
let V1, V2, V3, V4, V5;          // vouchers: posted (printing), posted (admin), waiting, sent back, discarded
let DOC1, DOC2;

const ON_DAY = '2027-01-20';
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const CUST_PAN = 'AAAPZ1234C';
const CUST_GSTIN = gstinOf('03', CUST_PAN);
const tx = fn => h.db.tx(fn);
const sha = text => createHash('sha256').update(text).digest('hex');

async function posted(spec, who = 'acct') {
  const draft = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, spec, ACT[who], { source: 'ui' }));
  let v = await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, draft.id, ACT[who]));
  if (v.status === 'submitted') v = await tx((qc, oc) => V.gaApproveVoucher(qc, oc, draft.id, ACT.md));
  assert.equal(v.status, 'posted', JSON.stringify(v));
  return h.db.one('SELECT * FROM ga_vouchers WHERE id = $1', [draft.id]);
}
const journal = (amount, date, narration, value, extra = {}) => ({
  book_id: CI, voucher_type: 'journal', voucher_date: date, narration,
  lines: [{ ledger_id: RENT, debit_paise: amount, dims: value ? { [DEPT]: value } : {} }, { ledger_id: TDS, credit_paise: amount }],
  ...extra,
});
const attention = (who, on = ON_DAY, book = CI) => h.call('GET', `/general-accounting/books/${book}/attention?on=${on}`, null, who);
const search = (who, q, more = '') => h.call('GET', `/general-accounting/search?book=${CI}&q=${encodeURIComponent(q)}${more}`, null, who);

before(async () => {
  if (!ON) return;
  h = await gaBootPg('shell', { stakeholders: true });
  V = await import('./ga-vouchers.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const G = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (group, name) => {
    const r = await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: group, name }, 'acct');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.ledger.id;
  };
  RENT = await ledger(G.IndirectExpenses, 'Factory Rent (Demo)');
  TDS = await ledger(G.DutiesTaxes, 'TDS Payable (Demo)');
  BANK = await ledger(G.BankAccounts, 'Demo Bank Current A/c (Demo)');
  CUST = await ledger(G.SundryDebtors, 'Northwind Remedies Pvt Ltd (Demo)');
  VEND = await ledger(G.SundryCreditors, 'Greyleaf Boards Pvt Ltd (Demo)');
  await h.db.q('UPDATE ga_ledgers SET gstin = $1, pan = $2 WHERE id = $3', [CUST_GSTIN, CUST_PAN, CUST]);
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  const roles = async key => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, CI]))?.roles ?? [];
  ACT = {};
  for (const key of ['md', 'acct', 'appr2', 'viewer']) ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles: await roles(key) };
  DEPT = (await h.db.one(`INSERT INTO ga_dimensions (book_id, code, name, kind) VALUES ($1, 'DEPT', 'Department', 'department') RETURNING id`, [CI])).id;
  const value = (code, name) => h.db.one('INSERT INTO ga_dimension_values (book_id, dimension_id, code, name) VALUES ($1, $2, $3, $4) RETURNING id',
    [CI, DEPT, code, name]).then(r => r.id);
  PRINTING = await value('PRINT', 'Printing');
  ADMIN = await value('ADMIN', 'Admin');

  V1 = await posted(journal(118000, ON_DAY, 'Rent for January (Demo)', PRINTING, { reference: 'RENT-JAN-DEMO' }));
  V2 = await posted(journal(45050, '2027-01-15', 'Admin stationery (Demo)', ADMIN));
  const waiting = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, journal(99900, '2027-01-21', 'Waiting for the MD (Demo)', PRINTING), ACT.acct));
  V3 = await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, waiting.id, ACT.acct));
  assert.equal(V3.status, 'submitted', "an accountant's journal waits for an approver (the books' approval rules)");
  const back = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, journal(12300, '2027-01-19', 'Sent back (Demo)', PRINTING), ACT.acct));
  await tx((qc, oc) => V.gaSubmitVoucher(qc, oc, back.id, ACT.acct));
  await tx((qc, oc) => V.gaRejectVoucher(qc, oc, back.id, ACT.md, 'the rent is for February'));
  V4 = await h.db.one('SELECT * FROM ga_vouchers WHERE id = $1', [back.id]);
  assert.deepEqual([V4.status, V4.last_reject_reason], ['draft', 'the rent is for February'], 'sent back to its maker');
  const ghost = await tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, journal(77700, '2027-01-18', 'Ghost entry (Demo)', PRINTING), ACT.acct));
  await tx((qc, oc) => V.gaDiscardDraft(qc, oc, ghost.id, ACT.acct));
  V5 = await h.db.one('SELECT * FROM ga_vouchers WHERE id = $1', [ghost.id]);

  // ── the rows other parts of the build own, written here
  const bill = (ledgerId, side, ref, amount, due, voucherId, status = 'open') => h.db.one(
    `INSERT INTO ga_bills (book_id, ledger_id, side, bill_ref, bill_date, due_date, amount, voucher_id, kind, status)
     VALUES ($1, $2, $3, $4, '2027-01-02', $5, $6, $7, $8, $9) RETURNING id`,
    [CI, ledgerId, side, ref, due, amount, voucherId, side === 'receivable' ? 'invoice' : 'bill', status]).then(r => r.id);
  const inv1 = await bill(CUST, 'receivable', 'INV-DEMO-1', '1180.00', '2027-01-10', V1.id);
  await bill(CUST, 'receivable', 'INV-DEMO-2', '590.00', '2027-02-28', V2.id);
  const paid = await bill(CUST, 'receivable', 'INV-DEMO-3', '200.00', '2027-01-05', V2.id);
  await bill(CUST, 'receivable', 'INV-DEMO-4', '300.00', '2027-01-05', null, 'settled');
  await bill(VEND, 'payable', 'BILL-77', '500.00', '2027-01-25', V2.id);
  await bill(VEND, 'payable', 'BILL-78', '300.00', '2027-01-05', V2.id);
  await bill(VEND, 'payable', 'BILL-79', '900.00', '2027-03-15', V2.id);
  const allocate = (billId, amount, status = 'active') => h.db.q(
    `INSERT INTO ga_allocations (book_id, bill_id, voucher_id, amount, method, status) VALUES ($1, $2, $3, $4, 'pick', $5)`, [CI, billId, V2.id, amount, status]);
  await allocate(inv1, '180.00');
  await allocate(inv1, '500.00', 'undone');      // an undone allocation pays nothing
  await allocate(paid, '200.00');                // wholly paid: nothing owed, not overdue
  const item = (kind, period, due, status) => h.db.q(
    `INSERT INTO ga_compliance_items (book_id, rule_key, kind, period_key, title, due_on, status, confirmed_by_integration)
     VALUES ($1, 'IN.TEST', $2, $3, $4, $5, $6, NULL)`, [CI, kind, period, `${kind} ${period} (Demo)`, due, status]);
  await item('GSTR-1', '2027-01', '2027-02-11', 'upcoming');
  await item('GSTR-3B', '2026-12', '2027-01-18', 'in_preparation');
  await item('GSTR-1', '2026-12', '2027-01-11', 'filed_outside');
  await item('Form 140', '2026-Q4', '2027-04-30', 'upcoming');
  const account = (await h.db.one(`INSERT INTO ga_bank_accounts (book_id, ledger_id, kind, bank_name, account_last4) VALUES ($1, $2, 'bank', 'Demo Bank', '1234') RETURNING id`, [CI, BANK])).id;
  const statement = (await h.db.one(`INSERT INTO ga_bank_statements (book_id, bank_account_id, file_name, line_count) VALUES ($1, $2, 'demo-statement.csv', 3) RETURNING id`, [CI, account])).id;
  for (const [fp, status] of [['a', 'unmatched'], ['b', 'unmatched'], ['c', 'matched'], ['d', 'ignored']]) {
    await h.db.q(`INSERT INTO ga_bank_lines (book_id, statement_id, bank_account_id, txn_date, description, debit, fingerprint, status)
      VALUES ($1, $2, $3, '2027-01-12', 'Demo line', 100, $4, $5)`, [CI, statement, account, fp, status]);
  }
  for (const [id, status] of [['inv-1', 'failed'], ['inv-2', 'changed'], ['inv-3', 'posted'], ['inv-4', 'deleted']]) {
    await h.db.q(`INSERT INTO ga_source_links (book_id, source_type, source_id, status) VALUES ($1, 'invoice', $2, $3)`, [CI, id, status]);
  }
  const task = (who, title, due, status = 'open') => h.db.q(
    `INSERT INTO ga_tasks (book_id, title, assignee_id, assignee, due_on, status) VALUES ($1, $2, $3, $4, $5, $6)`, [CI, title, h.users[who].id, who, due, status]);
  await task('acct', 'Check the rent bill (Demo)', '2027-01-10');
  await task('acct', 'Collect the TDS certificate (Demo)', '2027-02-10');
  await task('acct', 'Done already (Demo)', '2027-01-01', 'done');
  await task('md', 'Sign the cheques (Demo)', null);
  const doc = (name, status, voucherId = null) => h.db.one(
    `INSERT INTO ga_documents (book_id, kind, file_name, size_bytes, sha256, status, voucher_id) VALUES ($1, 'bill', $2, 1024, $3, $4, $5) RETURNING id`,
    [CI, name, sha(name), status, voucherId]).then(r => r.id);
  DOC1 = await doc('Greyleaf bill 77 (Demo).pdf', 'new', V1.id);
  DOC2 = await doc('Inkwell receipt (Demo).jpg', 'extracted');
  await h.db.q(`INSERT INTO ga_links (book_id, document_id, entity, entity_id) VALUES ($1, $2, 'voucher', $3)`, [CI, DOC2, V2.id]);
  await doc('Old statement (Demo).pdf', 'reviewed');
  // the department head: a grant limited to Printing
  await h.db.q(`INSERT INTO ga_access (user_id, book_id, roles, scope, granted_by) VALUES ($1, $2, '{department_head}', $3::jsonb, 'test')`,
    [h.users.plant.id, CI, JSON.stringify({ dimension_values: [PRINTING] })]);
  (await import('./ga-access.js')).gaForgetAccess();
});

after(async () => { await h?.close(); });

// ── The Attention strip ─────────────────────────────────────────────────────────────────────────────────────────────

test('the accountant\'s strip: each figure counted from its own rows, as on the Gateway\'s current date', gate, async () => {
  const r = await attention('acct');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = r.body;
  assert.equal(a.book_id, CI);
  assert.equal(a.on, ON_DAY);
  assert.equal(a.scoped, false);
  assert.deepEqual([a.last_entry.id, a.last_entry.voucher_date, a.last_entry.number], [V1.id, ON_DAY, V1.number], 'the latest posted entry');
  assert.equal(a.daybook_on, 1, 'posted and dated that day');
  assert.equal(a.approvals, null, 'an accountant approves nothing, so there is no queue to show');
  assert.equal(a.drafts, 1, 'its own drafts: the one sent back');
  assert.equal(a.rejected, 1);
  assert.deepEqual(a.receivables_overdue, { count: 1, owed_paise: 100000 }, 'INV-DEMO-1: 1,180 less the 180 allocated (an undone allocation pays nothing)');
  assert.deepEqual(a.payables_due, { count: 2, owed_paise: 80000, overdue_count: 1, overdue_paise: 30000 }, 'BILL-77 due within the week, BILL-78 overdue');
  assert.deepEqual(a.compliance_due, { count: 2, overdue: 1 }, 'GSTR-1 within 30 days, GSTR-3B late; the filed one and the far one are not');
  assert.equal(a.bank_unmatched, 2);
  assert.equal(a.integration_exceptions, 3, 'failed, changed and deleted; never the posted one');
  assert.deepEqual(a.tasks, { count: 2, overdue: 1 }, 'its own open tasks; not the MD\'s, not the done one');
  assert.equal(a.inbox, 2, 'new and extracted, not the reviewed one');
});

test('the approver\'s strip shows the queue (never its own entries), and a later day moves what is overdue', gate, async () => {
  const md = (await attention('md')).body;
  assert.equal(md.approvals, 1, 'the accountant\'s waiting entry');
  assert.equal(md.drafts, 0);
  assert.deepEqual(md.tasks, { count: 1, overdue: 0 });
  const later = (await attention('md', '2027-03-01')).body;
  assert.equal(later.daybook_on, 0);
  assert.equal(later.receivables_overdue.count, 2, 'INV-DEMO-2 is overdue by March');
  assert.deepEqual([later.payables_due.count, later.payables_due.overdue_count], [2, 2], 'BILL-77 and BILL-78 overdue by March; BILL-79 falls due later');
  // a viewer sees the book's figures and nothing it does not do
  const viewer = (await attention('viewer')).body;
  assert.equal(viewer.approvals, null);
  assert.equal(viewer.drafts, null, 'a viewer enters nothing, so there are no drafts to count');
  assert.equal(viewer.bank_unmatched, 2);
});

test('a department head\'s strip: its own department\'s vouchers and its own work, and no whole-book figure', gate, async () => {
  const r = await attention('plant');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = r.body;
  assert.equal(a.scoped, true);
  assert.equal(a.last_entry.id, V1.id, 'the latest of Printing\'s');
  assert.equal(a.daybook_on, 1);
  for (const field of ['approvals', 'drafts', 'rejected', 'receivables_overdue', 'payables_due', 'compliance_due', 'bank_unmatched', 'integration_exceptions', 'inbox']) {
    assert.equal(a[field], null, `${field}: not this login's to see`);
  }
  assert.deepEqual(a.tasks, { count: 0, overdue: 0 });
  // Admin's voucher of the 15th is not Printing's
  assert.equal((await attention('plant', '2027-01-15')).body.daybook_on, 0);
  assert.equal((await attention('acct', '2027-01-15')).body.daybook_on, 1);
});

test('the strip refuses what it should: another book\'s login, a book that is not, a day that is not', gate, async () => {
  const other = await attention('dpOnly');
  assert.deepEqual([other.status, other.body.code], [403, 'GA_FORBIDDEN']);
  const none = await h.call('GET', '/general-accounting/books/x/attention', null, 'acct');
  assert.deepEqual([none.status, none.body.code], [404, 'GA_NOT_FOUND']);
  const badDay = await attention('acct', '2027-02-30');
  assert.deepEqual([badDay.status, badDay.body.code, badDay.body.field], [400, 'GA_BAD_INPUT', 'on']);
  const plantless = await attention('plant', ON_DAY, DP);
  assert.equal(plantless.status, 403);
  // with no day given it is today at the plant
  const today = await h.call('GET', `/general-accounting/books/${CI}/attention`, null, 'acct');
  assert.match(today.body.on, /^\d{4}-\d{2}-\d{2}$/);
  // DP's strip for its own accountant: an empty book is all zeros, never an error
  const dp = (await attention('dpOnly', ON_DAY, DP)).body;
  assert.equal(dp.last_entry, null);
  assert.deepEqual([dp.daybook_on, dp.bank_unmatched, dp.inbox], [0, 0, 0]);
});

// ── Global search ───────────────────────────────────────────────────────────────────────────────────────────────────

test('search finds vouchers by number, reference, narration and amount, and never a discarded draft', gate, async () => {
  const byNumber = (await search('acct', V1.number)).body;
  assert.equal(byNumber.vouchers[0].id, V1.id, 'the exact number first');
  assert.equal((await search('acct', 'rent-jan')).body.vouchers[0].id, V1.id, 'by reference, any case');
  assert.deepEqual((await search('acct', 'stationery')).body.vouchers.map(v => v.id), [V2.id]);
  const amount = (await search('acct', '₹ 1,180')).body;
  assert.equal(amount.amount_paise, 118000);
  assert.ok(amount.vouchers.some(v => v.id === V1.id && v.total_paise === 118000), 'the voucher of that total');
  assert.deepEqual(amount.bills.map(b => b.bill_ref), ['INV-DEMO-1'], 'and the bill of that amount');
  assert.equal(amount.bills[0].owed_paise, 100000);
  assert.deepEqual((await search('acct', 'ghost')).body.vouchers, [], 'a discarded draft is not in the books');
  assert.ok((await search('acct', 'Sent back')).body.vouchers.some(v => v.id === V4.id && v.status === 'draft'), 'a draft is, as in the Day Book');
});

test('search finds parties by name, GSTIN or PAN, other ledgers by name, bills by reference and documents by name', gate, async () => {
  const gst = (await search('acct', CUST_GSTIN.slice(0, 9).toLowerCase())).body;
  assert.deepEqual(gst.parties.map(p => p.id), [CUST], 'a GSTIN typed in small letters');
  assert.equal(gst.parties[0].gstin, CUST_GSTIN);
  assert.deepEqual((await search('acct', CUST_PAN)).body.parties.map(p => p.id), [CUST], 'by PAN');
  const northwind = (await search('acct', 'northwind')).body;
  assert.deepEqual(northwind.parties.map(p => p.id), [CUST]);
  assert.deepEqual(northwind.ledgers, []);
  const rent = (await search('acct', 'factory rent')).body;
  assert.deepEqual(rent.ledgers.map(l => l.id), [RENT], 'a ledger that is no party\'s');
  assert.deepEqual(rent.parties, []);
  const bills = (await search('acct', 'inv-demo')).body.bills;
  assert.deepEqual(bills.map(b => b.bill_ref).sort(), ['INV-DEMO-1', 'INV-DEMO-2', 'INV-DEMO-3', 'INV-DEMO-4']);
  assert.equal(bills.find(b => b.bill_ref === 'INV-DEMO-3').owed_paise, 0);
  const docs = (await search('acct', 'greyleaf')).body;
  assert.deepEqual(docs.documents.map(d => d.id), [DOC1]);
  assert.equal(docs.documents[0].voucher_id, V1.id);
  assert.ok(!('content' in docs.documents[0]), 'a document\'s content never rides on a search');
  assert.deepEqual(docs.parties.map(p => p.id), [VEND], 'the vendor of the same name too');
});

test('search: short words wait, a limit caps every kind and says there is more, and the refusals are plain', gate, async () => {
  const short = (await search('acct', 'a')).body;
  assert.equal(short.short, true);
  for (const kind of ['parties', 'ledgers', 'vouchers', 'bills', 'documents']) assert.deepEqual(short[kind], [], kind);
  const capped = (await search('acct', 'Demo', '&limit=1')).body;
  for (const kind of ['parties', 'vouchers', 'bills', 'documents']) {
    assert.equal(capped[kind].length, 1, kind);
    assert.equal(capped.more[kind], true, `${kind}: there is more`);
  }
  assert.equal((await search('viewer', 'Demo')).status, 200, 'a viewer may search');
  const other = await search('dpOnly', 'Demo');
  assert.deepEqual([other.status, other.body.code], [403, 'GA_FORBIDDEN']);
  const long = await search('acct', 'x'.repeat(101));
  assert.deepEqual([long.status, long.body.code, long.body.field], [400, 'GA_BAD_INPUT', 'q']);
  const nobook = await h.call('GET', '/general-accounting/search?q=demo', null, 'acct');
  assert.deepEqual([nobook.status, nobook.body.field], [400, 'book']);
  const badLimit = await search('acct', 'demo', '&limit=500');
  assert.deepEqual([badLimit.status, badLimit.body.field], [400, 'limit']);
});

test('a department head searches its own department only: its vouchers, the bills and documents they made, and no chart', gate, async () => {
  const r = await search('plant', 'Demo');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = r.body;
  assert.equal(a.scoped, true);
  const ids = a.vouchers.map(v => v.id);
  assert.ok(ids.includes(V1.id), 'Printing\'s posted rent');
  assert.ok(!ids.includes(V2.id), 'never Admin\'s');
  assert.deepEqual(a.parties, []);
  assert.deepEqual(a.ledgers, []);
  assert.deepEqual(a.bills.map(b => b.bill_ref), ['INV-DEMO-1'], 'only the bill a voucher of its department raised');
  assert.deepEqual(a.documents.map(d => d.id), [DOC1], 'only the document of a voucher of its department');
  assert.deepEqual((await search('plant', 'stationery')).body.vouchers, []);
  assert.deepEqual((await search('plant', 'inkwell')).body.documents, [], 'a document linked to Admin\'s voucher stays out');
});

test('the demo seed answers like every slice\'s, makes nothing, and says what the Gateway finds', gate, async () => {
  const { gaSeedShellDemo } = await import('./ga-search.js');
  const before = await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_vouchers) v, (SELECT COUNT(*)::int FROM ga_audit_log) a');
  const out = await tx((qc, oc) => gaSeedShellDemo(qc, oc, { bookId: CI, actors: { acct: ACT.acct } }));
  assert.equal(out.created, 0);
  assert.equal(out.gateway.book_id, CI);
  assert.equal(out.gateway.bank_unmatched, 2);
  assert.deepEqual(await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_vouchers) v, (SELECT COUNT(*)::int FROM ga_audit_log) a'), before);
  assert.equal(V5.status, 'discarded');
});

// ── The Gateway's charts (design 2026-11-20-ga-gateway-cards-charts) ─────────────────────────────────────────────────
// Last in the file: it posts a sale, a purchase and a receipt of its own, which the strip and the search above must not see.
const charts = (who, query) => h.call('GET', `/general-accounting/books/${CI}/gateway-charts?${query}`, null, who);

test('the Gateway\'s charts: month series from the reports\' own figures, both ageings, and nothing at all for a department head', gate, async () => {
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const G = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (group, name) => (await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: group, name }, 'acct')).body.ledger.id;
  const SALES = await ledger(G.SalesAccounts, 'Sales — Cartons (Demo)');
  const PURCHASE = await ledger(G.PurchaseAccounts, 'Purchase — Board (Demo)');
  const line = (ledger_id, debit_paise, credit_paise) => ({ ledger_id, debit_paise, credit_paise });
  await posted({ book_id: CI, voucher_type: 'journal', voucher_date: '2027-01-10', narration: 'Cartons sold (Demo)', lines: [line(CUST, 5000000, 0), line(SALES, 0, 5000000)] });
  await posted({ book_id: CI, voucher_type: 'journal', voucher_date: '2027-01-12', narration: 'Board bought (Demo)', lines: [line(PURCHASE, 2000000, 0), line(VEND, 0, 2000000)] });
  await posted({ book_id: CI, voucher_type: 'receipt', voucher_date: '2027-01-18', narration: 'Part payment (Demo)', lines: [line(BANK, 1000000, 0), line(CUST, 0, 1000000)] });

  const r = await charts('md', 'on=2027-01-20&from=2027-01-01');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body;
  assert.equal(c.available, true);
  assert.deepEqual(c.months.map(m => [m.key, m.from, m.to]), [['2027-01', '2027-01-01', '2027-01-20']]);
  assert.deepEqual([c.sales_paise, c.purchases_paise], [[5000000], [2000000]]);
  assert.deepEqual([c.totals.sales_paise, c.totals.purchases_paise], [5000000, 2000000]);
  // the very figures the reports give for the same days
  const pl = (await h.call('GET', `/general-accounting/reports/profit-loss?book=${CI}&from=2027-01-01&to=2027-01-20`, null, 'md')).body;
  assert.deepEqual(c.profit_paise, [pl.net_profit[0]]);
  assert.equal(c.totals.profit_paise, pl.net_profit[0]);
  const ov = (await h.call('GET', `/general-accounting/overview?book=${CI}&on=2027-01-20`, null, 'md')).body;
  assert.deepEqual(c.cash_bank_paise, [ov.tiles.cash_bank.total_paise]);
  assert.notEqual(c.cash_bank_paise[0], 0, 'non-vacuous: the receipt put money in the bank');
  for (const side of ['receivable', 'payable']) {
    const ag = (await h.call('GET', `/general-accounting/arap/ageing?book=${CI}&side=${side}&as_on=2027-01-20&buckets=30,60,90`, null, 'md')).body;
    const mine = c.ageing[side];
    assert.deepEqual([mine.labels, mine.not_due_paise, mine.buckets, mine.open_paise, mine.on_account_paise],
      [ag.labels, ag.totals.not_due_paise, ag.totals.buckets, ag.totals.open_paise, ag.totals.on_account_paise], side);
  }
  // the session period by default is the financial year of the day
  assert.deepEqual((await charts('md', 'on=2027-01-20')).body.months.map(m => m.key), ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08',
    '2026-09', '2026-10', '2026-11', '2026-12', '2027-01']);
  // a department head: no figure of the whole book, and no refusal either (a refusal would put an error on its every Gateway)
  const dh = await charts('plant', 'on=2027-01-20');
  assert.equal(dh.status, 200, JSON.stringify(dh.body));
  assert.equal(dh.body.available, false);
  assert.equal(dh.body.months, undefined);
  assert.match(dh.body.reason, /departments/);
  // what it refuses
  assert.equal((await charts('md', 'on=2027-13-01')).status, 400);
  assert.equal((await charts('md', 'on=2027-01-20&from=2027-01-21')).status, 400);
  assert.equal((await h.call('GET', `/general-accounting/books/${DP}/gateway-charts?on=2027-01-20`, null, 'viewer')).status, 403,
    'another book\'s figures are not for a login with no grant there');
});
