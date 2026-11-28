import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';

// The Core slice (S8, master design rows B4, B23, C1) against a real database, through the API as the screens use it: numbering series
// (the default unchanged, a series set, refused, changed, removed, carried and run on, every change audited), the feature switches, the
// year-end close end to end (checklist, closing journals drafted and approved by the normal path, the year locked, the next year set up
// with its numbering, the proof), and the consolidated view with a manual elimination, voided, exported. Opt-in, because it boots its
// own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-core.test.js
// One boot for the file; the tests share the database and run in order. Every party and amount is invented.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let V;                                   // ga-vouchers.js
let CI, DP, FY, DP_FY;                   // books, and their 2026-27 years
let SALES, RENT, PURCH, CAPITAL, CUST, CRED_DP, PL, DP_SALES, DP_DEBT, DP_RENT, DP_CAP;
let DEPT, PRINTING;
let ACT;

const ok = (r, what = '') => { assert.equal(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };
const refused = (r, status, code, field) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(r.body?.code, code, JSON.stringify(r.body));
  if (field !== undefined) assert.equal(r.body.field, field, JSON.stringify(r.body));
  assert.ok(typeof r.body.error === 'string' && r.body.error.length > 0);
  return r.body;
};
const auditCount = (entity, action, book) => h.db.one(
  'SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = $1 AND action = $2 AND ($3::int IS NULL OR book_id = $3)', [entity, action, book ?? null]).then(r => r.n);

// A journal posted by the MD (an Approver: it posts at once, self-approved). Answers the posted voucher.
async function journal(book, date, lines, who = 'md') {
  const made = ok(await h.call('POST', '/general-accounting/vouchers', { book_id: book, voucher_type: 'journal', voucher_date: date, narration: 'Core test (Demo)', lines }, who), 'draft');
  return ok(await h.call('POST', `/general-accounting/vouchers/${made.voucher.id}/submit`, {}, who), 'submit').voucher;
}
// A sales voucher, made by the app's one builder and submitted by its maker through the API (sales post without approval).
async function sale(book, date, amount, party, sales) {
  const made = await h.db.tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, {
    book_id: book, voucher_type: 'sales', voucher_date: date, narration: 'Cartons (Demo)',
    lines: [{ ledger_id: party, debit_paise: amount }, { ledger_id: sales, credit_paise: amount }],
  }, ACT.md, { source: 'ui' }));
  return ok(await h.call('POST', `/general-accounting/vouchers/${made.id}/submit`, {}, 'md'), 'submit sale').voucher;
}
const setSeries = (body, who = 'md') => h.call('POST', '/general-accounting/numbering-series', body, who);
const numbering = (book, year) => h.call('GET', `/general-accounting/books/${book}/numbering${year ? `?year=${year}` : ''}`).then(r => ok(r, 'numbering'));
const typeRow = (view, type) => view.types.find(t => t.voucher_type === type);

before(async () => {
  if (!ON) return;
  h = await gaBootPg('core');
  V = await import('./ga-vouchers.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  FY = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2026-27'", [CI])).id;
  DP_FY = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2026-27'", [DP])).id;
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = async book => Object.fromEntries((await h.call('GET', `/general-accounting/books/${book}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const G = await groups(CI);
  const GD = await groups(DP);
  const ledger = async (book, group, name) => ok(await h.call('POST', '/general-accounting/ledgers', { book_id: book, group_id: group, name }, 'acct'), name).ledger.id;
  SALES = await ledger(CI, G.SalesAccounts, 'Sales of Cartons (Demo)');
  RENT = await ledger(CI, G.IndirectExpenses, 'Rent (Demo)');
  PURCH = await ledger(CI, G.PurchaseAccounts, 'Board Purchases (Demo)');
  CAPITAL = await ledger(CI, G.CapitalAccount, "Proprietor's Capital (Demo)");
  CUST = await ledger(CI, G.SundryDebtors, 'Northwind Remedies Pvt Ltd (Demo)');
  CRED_DP = await ledger(CI, G.SundryCreditors, 'Darbi Print Pack (Demo)');
  DP_SALES = await ledger(DP, GD.SalesAccounts, 'Sales of Cartons (Demo)');
  DP_DEBT = await ledger(DP, GD.SundryDebtors, 'Colour Impressions (Demo)');
  DP_RENT = await ledger(DP, GD.IndirectExpenses, 'DP Rent (Demo)');
  DP_CAP = await ledger(DP, GD.CapitalAccount, 'DP Capital (Demo)');
  PL = (await h.db.one("SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Profit & Loss A/c'", [CI])).id;
  DEPT = (await h.db.one(`INSERT INTO ga_dimensions (book_id, code, name, kind) VALUES ($1, 'DEPT', 'Department', 'department') RETURNING id`, [CI])).id;
  PRINTING = (await h.db.one(`INSERT INTO ga_dimension_values (book_id, dimension_id, code, name) VALUES ($1, $2, 'PRINT', 'Printing') RETURNING id`, [CI, DEPT])).id;
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  ACT = {};
  for (const key of ['md', 'acct', 'viewer', 'dpOnly']) {
    const roles = (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 ORDER BY book_id LIMIT 1', [h.users[key].id]))?.roles ?? [];
    ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles };
  }
});
after(async () => { await h?.close(); });

// ── Numbering ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('with no series set, numbers are minted exactly as before: CI-JV-2627-0001, CI-SV-2627-0001', gate, async () => {
  const j = await journal(CI, '2027-01-15', [{ ledger_id: CUST, debit_paise: 10000000 }, { ledger_id: SALES, credit_paise: 10000000 }]);
  assert.equal(j.number, 'CI-JV-2627-0001');
  const s = await sale(CI, '2027-01-16', 100000, CUST, SALES);
  assert.equal(s.number, 'CI-SV-2627-0001');
  const view = await numbering(CI);
  assert.equal(view.year.label, '2026-27');
  assert.deepEqual(view.rule.sources.length, 2);
  const row = typeRow(view, 'sales');
  assert.equal(row.source, 'default');
  assert.equal(row.next_number, 'CI-SV-2627-0002');
  assert.equal(row.gst_document, true);
  assert.deepEqual([row.used.count, row.used.last], [1, 'CI-SV-2627-0001']);
  assert.equal(typeRow(view, 'opening').settable, false);
});

test('a series is the admin\'s to set; a viewer reads it, an accountant may not change it', gate, async () => {
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 }, 'acct'), 403, 'GA_FORBIDDEN');
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 }, 'viewer'), 403, 'GA_FORBIDDEN');
  assert.equal((await h.call('GET', `/general-accounting/books/${CI}/numbering`, null, 'viewer')).status, 200);
  assert.equal((await h.call('GET', `/general-accounting/books/${CI}/numbering`, null, 'plant')).status, 403);
});

test('a sales series set mid-year: audited, warned about, and the next sales are DCC-style numbers in sequence', gate, async () => {
  const was = await auditCount('number_series', 'create', CI);
  const set = ok(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 }));
  assert.equal(set.next_number, 'CIS/26-27/0001');
  assert.ok(set.warnings.some(w => w.kind === 'mid_year' && /CI-SV-2627-0001/.test(w.message)), JSON.stringify(set.warnings));
  assert.equal(await auditCount('number_series', 'create', CI), was + 1);
  assert.equal((await sale(CI, '2027-01-20', 100000, CUST, SALES)).number, 'CIS/26-27/0001');
  assert.equal((await sale(CI, '2027-01-21', 100000, CUST, SALES)).number, 'CIS/26-27/0002');
  const row = typeRow(await numbering(CI), 'sales');
  assert.deepEqual([row.source, row.next_number, row.series.prefix], ['own', 'CIS/26-27/0003', 'CIS/26-27/']);
  // a journal is untouched by the sales series
  assert.equal((await journal(CI, '2027-01-22', [{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: CAPITAL, credit_paise: 100 }])).number, 'CI-JV-2627-0002');
});

test('series are refused when they break the GST rule, could make another\'s numbers, or are not a series', gate, async () => {
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'credit_note', prefix: 'COLOURIMPRESS/2026/', width: 4 }), 400, 'GA_BAD_INPUT', 'prefix');
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'debit_note', prefix: 'DN_26/', width: 4 }), 400, 'GA_BAD_INPUT', 'prefix');
  const clash = refused(await setSeries({ book_id: DP, year_id: DP_FY, voucher_type: 'sales', prefix: 'cis/26-27/', width: 4 }), 409, 'GA_EXISTS', 'prefix');
  assert.ok(clash.conflicts.some(c => c.kind === 'series'), 'capitals aside, it is CI\'s series');
  const def = refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'journal', prefix: 'DP-JV-2627-', width: 4 }), 409, 'GA_EXISTS');
  assert.ok(def.conflicts.some(c => c.kind === 'default'), JSON.stringify(def.conflicts));
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'receipt', prefix: '', suffix: '' }), 400, 'GA_BAD_INPUT', 'prefix');
  refused(await setSeries({ book_id: CI, year_id: DP_FY, voucher_type: 'receipt', prefix: 'R/' }), 404, 'GA_NOT_FOUND');
  refused(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'opening', prefix: 'OB/' }), 400, 'GA_BAD_INPUT', 'voucher_type');
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_number_series')).n, 1, 'nothing written by a refusal');
});

test('a series changed carries its count on; removed (with a reason) the default takes over where it left off; audited', gate, async () => {
  const row = await h.db.one('SELECT id FROM ga_number_series WHERE book_id = $1 AND voucher_type = $2', [CI, 'sales']);
  const wider = ok(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 5 }));
  assert.equal(wider.next_number, 'CIS/26-27/00003', 'the count carries on; only the padding changes');
  assert.equal(wider.series.id, row.id, 'the same row, changed');
  ok(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 }));
  assert.equal(await auditCount('number_series', 'edit', CI), 2);
  refused(await h.call('POST', `/general-accounting/numbering-series/${row.id}/remove`, {}, 'md'), 400, 'GA_REASON_REQUIRED');
  refused(await h.call('POST', `/general-accounting/numbering-series/${row.id}/remove`, { reason: 'test' }, 'acct'), 403, 'GA_FORBIDDEN');
  ok(await h.call('POST', `/general-accounting/numbering-series/${row.id}/remove`, { reason: 'Back to the default for a test (Demo)' }, 'md'));
  assert.equal(await auditCount('number_series', 'delete', CI), 1);
  assert.equal((await sale(CI, '2027-01-25', 100000, CUST, SALES)).number, 'CI-SV-2627-0002', 'the default carries on from its own last number');
  // DP may not take CI's text now that CI's numbers carry it; CI takes it back and follows on from its own numbers
  const taken = refused(await setSeries({ book_id: DP, year_id: DP_FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 }), 409, 'GA_EXISTS');
  assert.ok(taken.conflicts.some(c => c.kind === 'numbers' && /CIS\/26-27\/0001/.test(c.message)), JSON.stringify(taken.conflicts));
  assert.equal(ok(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'sales', prefix: 'CIS/26-27/', width: 4 })).next_number, 'CIS/26-27/0003');
  assert.equal((await sale(CI, '2027-01-26', 100000, CUST, SALES)).number, 'CIS/26-27/0003');
});

// ── Feature switches ─────────────────────────────────────────────────────────────────────────────────────────────────

test('feature switches: defaults, switched by the admin and audited, refused for a later build or a stranger key', gate, async () => {
  const view = ok(await h.call('GET', `/general-accounting/books/${CI}/features`, null, 'viewer'));
  assert.equal(Object.values(view.features).filter(Boolean).length, 10);
  assert.equal(view.features.multi_currency, false);
  assert.equal(view.catalogue.length, 11);
  refused(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { tcs: false } }, 'acct'), 403, 'GA_FORBIDDEN');
  refused(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { multi_currency: true } }), 400, 'GA_BAD_INPUT', 'features.multi_currency');
  refused(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { payroll: true } }), 400, 'GA_BAD_INPUT', 'features.payroll');
  refused(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { tcs: 'off' } }), 400, 'GA_BAD_INPUT', 'features.tcs');
  const was = await auditCount('book', 'features', CI);
  const set = ok(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { tcs: false, budgets: false } }));
  assert.deepEqual(set.changes.map(c => c.key), ['tcs', 'budgets']);
  assert.equal(await auditCount('book', 'features', CI), was + 1);
  const again = ok(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { tcs: false } }));
  assert.deepEqual(again.changes, [], 'the same switch again changes nothing');
  assert.equal(await auditCount('book', 'features', CI), was + 1, 'and writes nothing');
  const { gaBookFeatures } = await import('./ga-features.js');
  const now = await gaBookFeatures(CI);
  assert.deepEqual([now.tcs, now.budgets, now.gst], [false, false, true]);
  assert.equal((await gaBookFeatures(DP)).tcs, true, 'a book of its own');
  ok(await h.call('PUT', `/general-accounting/books/${CI}/features`, { features: { tcs: true, budgets: true } }));
});

// ── Year-end close ───────────────────────────────────────────────────────────────────────────────────────────────────

test('year-end checklist: drafts, memorandum vouchers, open months and the missing next year are warnings, with what is left to close', gate, async () => {
  await journal(CI, '2027-02-10', [{ ledger_id: RENT, debit_paise: 3000000, dims: { [DEPT]: PRINTING } }, { ledger_id: CAPITAL, credit_paise: 3000000 }]);
  await journal(CI, '2027-03-05', [{ ledger_id: PURCH, debit_paise: 5000000 }, { ledger_id: CRED_DP, credit_paise: 5000000 }]);
  // a draft left, and a memorandum voucher (S1's entry_class), neither of which ever posts
  const left = ok(await h.call('POST', '/general-accounting/vouchers', { book_id: CI, voucher_type: 'journal', voucher_date: '2027-03-10', narration: 'Left (Demo)',
    lines: [{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: CAPITAL, credit_paise: 100 }] }, 'acct')).voucher;
  const memo = ok(await h.call('POST', '/general-accounting/vouchers', { book_id: CI, voucher_type: 'journal', voucher_date: '2027-03-11', narration: 'Memo (Demo)',
    lines: [{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: CAPITAL, credit_paise: 100 }] }, 'acct')).voucher;
  await h.db.q("UPDATE ga_vouchers SET entry_class = 'memo' WHERE id = $1", [memo.id]);
  assert.ok(left.id && memo.id);

  const view = ok(await h.call('GET', `/general-accounting/books/${CI}/year-end?year=${FY}`, null, 'viewer'));
  const check = key => view.checks.find(c => c.key === key);
  assert.deepEqual([check('drafts').count, check('memo_optional').count, check('months_open').count, check('next_year').count], [1, 1, 3, 1]);
  assert.equal(view.next_label, '2027-28');
  // sales ₹1,00,000 + 5 × ₹1,000, rent ₹30,000 (Printing) and the ₹1 test rent, purchases ₹50,000: a profit of ₹24,999
  const lines = view.closing.open.lines.map(l => [l.ledger_id, l.bal_paise]);
  assert.deepEqual(lines.find(l => l[0] === SALES), [SALES, -10500000]);
  assert.ok(view.closing.open.lines.some(l => l.ledger_id === RENT && l.dims[DEPT] === PRINTING && l.bal_paise === 3000000));
  assert.equal(view.closing.open.net_paise, -(10500000 - 3000000 - 100 - 5000000));
  assert.ok(view.capital_choices.some(l => l.id === CAPITAL));
  assert.ok(!view.capital_choices.some(l => l.id === PL), 'the system ledger is not a capital ledger');
  assert.equal(view.proof.totals.balanced, true);
});

test('the closing journals are drafts, tagged, keyed, idempotent; submitted and approved by the normal path', gate, async () => {
  refused(await h.call('POST', `/general-accounting/books/${CI}/year-end/closing`, { year_id: FY }, 'viewer'), 403, 'GA_FORBIDDEN');
  refused(await h.call('POST', `/general-accounting/books/${CI}/year-end/closing`, { year_id: FY, capital_ledger_id: RENT }, 'acct'), 400, 'GA_BAD_INPUT', 'capital_ledger_id');
  const done = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/closing`, { year_id: FY, capital_ledger_id: CAPITAL }, 'acct'));
  assert.equal(done.drafted.length, 2);
  const [plj, capj] = done.drafted;
  const rows = await h.db.q('SELECT id, status, source_type, source_key, voucher_date, created_by_id FROM ga_vouchers WHERE id = ANY($1::int[]) ORDER BY id', [[plj.id, capj.id]]);
  assert.deepEqual(rows.map(r => [r.status, r.source_type, r.source_key, r.voucher_date]),
    [['draft', 'yearend', '2026-27:pl:1', '2027-03-31'], ['draft', 'yearend', '2026-27:capital:1', '2027-03-31']]);
  const profit = 10500000 - 3000000 - 100 - 5000000;
  const plLines = await h.db.q('SELECT ledger_id, debit, credit, dims FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [plj.id]);
  const pl = plLines.find(l => l.ledger_id === PL);
  assert.equal(Math.round(pl.credit * 100), profit, 'the profit, credited to the Profit & Loss A/c');
  assert.ok(plLines.some(l => l.ledger_id === RENT && l.dims[DEPT] === PRINTING), 'the department closes too');
  const capLines = await h.db.q('SELECT ledger_id, debit, credit FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [capj.id]);
  assert.deepEqual(capLines.map(l => [l.ledger_id, Math.round(l.debit * 100), Math.round(l.credit * 100)]), [[PL, profit, 0], [CAPITAL, 0, profit]]);
  const pending = ok(await h.call('GET', `/general-accounting/books/${CI}/year-end?year=${FY}`));
  assert.deepEqual([pending.closing.open.count > 0, pending.closing.after_pending.count, pending.closing.pending_pl, pending.closing.pending_capital], [true, 0, 1, 1],
    'once the drafts on their way post, nothing is left to close');
  // asked again: the drafts on their way are the answer, and nothing new is made
  const again = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/closing`, { year_id: FY, capital_ledger_id: CAPITAL }, 'acct'));
  assert.deepEqual([again.drafted.length, again.existing.length], [0, 2]);
  // the normal path: the accountant submits (a journal waits for an Approver), the MD approves
  for (const v of [plj, capj]) {
    assert.equal(ok(await h.call('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'acct')).voucher.status, 'submitted');
    const posted = ok(await h.call('POST', `/general-accounting/vouchers/${v.id}/approve`, {}, 'md')).voucher;
    assert.equal(posted.status, 'posted');
    assert.match(posted.number, /^CI-JV-2627-\d{4}$/);
  }
  const view = ok(await h.call('GET', `/general-accounting/books/${CI}/year-end?year=${FY}`));
  assert.equal(view.closing.open.count, 0, 'nothing left to close');
  assert.equal(view.proof.income_expense_open.count, 0, 'every income and expense ledger opens 2027-28 at zero');
  assert.equal(view.proof.totals.balanced, true);
  assert.equal(view.pl_ledger.balance_paise, 0, 'the result moved on to capital');
  assert.deepEqual([view.closing.result_paise, view.closing.transferred_paise, view.closing.to_transfer_paise], [profit, profit, 0]);
  const cap = view.proof.ledgers.find(l => l.ledger_id === CAPITAL);
  assert.equal(cap.balance_paise, -(3000000 + 100 + profit), 'capital carries the rent it paid and the year\'s profit');
  const nothing = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/closing`, { year_id: FY, capital_ledger_id: CAPITAL }, 'acct'));
  assert.equal(nothing.drafted.length, 0);
  assert.ok(nothing.notes.some(n => /Nothing is left to close/.test(n)) && nothing.notes.some(n => /no result/.test(n)), JSON.stringify(nothing.notes));
});

test('locking the year: the Approver\'s; every open month to locked through the months\' own moves, audited; then nothing posts into it', gate, async () => {
  refused(await h.call('POST', `/general-accounting/books/${CI}/year-end/lock`, { year_id: FY }, 'acct'), 403, 'GA_FORBIDDEN');
  const before = await auditCount('period', 'status', CI);
  const done = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/lock`, { year_id: FY }));
  assert.deepEqual(done.locked, ['Jan 2027', 'Feb 2027', 'Mar 2027']);
  assert.ok(done.months.every(m => m.status === 'locked' || m.status === 'before_books'));
  assert.equal(await auditCount('period', 'status', CI), before + 6, 'open → closing → locked, each move audited');
  assert.equal(await auditCount('year', 'lock', CI), 1);
  const late = ok(await h.call('POST', '/general-accounting/vouchers', { book_id: CI, voucher_type: 'journal', voucher_date: '2027-03-20', narration: 'Late (Demo)',
    lines: [{ ledger_id: RENT, debit_paise: 100 }, { ledger_id: CAPITAL, credit_paise: 100 }] }, 'md')).voucher;
  refused(await h.call('POST', `/general-accounting/vouchers/${late.id}/submit`, {}, 'md'), 409, 'GA_PERIOD_LOCKED');
  assert.deepEqual(ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/lock`, { year_id: FY })).locked, [], 'twice is once');
});

test('the next year: set up by the admin, its numbering carried and restarted, and the ledger runs on into it', gate, async () => {
  refused(await h.call('POST', `/general-accounting/books/${CI}/year-end/next-year`, { year_id: FY }, 'acct'), 403, 'GA_FORBIDDEN');
  const done = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/next-year`, { year_id: FY }));
  assert.equal(done.created, true);
  assert.equal(done.next_year.label, '2027-28');
  assert.deepEqual(done.numbering.carried, [{ voucher_type: 'sales', from: 'CIS/26-27/0001', to: 'CIS/27-28/0001' }]);
  const next = done.next_year.id;
  assert.equal((await sale(CI, '2027-04-05', 100000, CUST, SALES)).number, 'CIS/27-28/0001', 'the carried series, counting from 1');
  assert.equal((await journal(CI, '2027-04-06', [{ ledger_id: RENT, debit_paise: 500 }, { ledger_id: CAPITAL, credit_paise: 500 }])).number,
    'CI-JV-2728-0001', 'a default series restarts by itself');
  const view = await numbering(CI, next);
  assert.equal(typeRow(view, 'sales').next_number, 'CIS/27-28/0002');
  const again = ok(await h.call('POST', `/general-accounting/books/${CI}/year-end/next-year`, { year_id: FY }));
  assert.equal(again.created, false);
  assert.deepEqual(again.numbering.carried, []);
  // the trial balance of the new year opens with the year-end balances: the customer's, unchanged by the close
  const tb = ok(await h.call('GET', `/general-accounting/reports/trial-balance?book=${CI}&from=2027-04-01&to=2027-04-30`));
  const cust = tb.ledgers.find(l => l.id === CUST);
  assert.equal(cust.opening_paise, 10000000 + 5 * 100000);
  assert.ok(!tb.ledgers.some(l => l.id === SALES && l.opening_paise !== 0), 'income opens at zero');
});

test('a series that never restarts runs on into the next year, and the same text again is one count; a yearly copy of it is refused', gate, async () => {
  const next = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2027-28'", [CI])).id;
  ok(await setSeries({ book_id: CI, year_id: FY, voucher_type: 'contra', prefix: 'CC/', width: 4, restart: 'never' }));
  const view = await numbering(CI, next);
  assert.deepEqual([typeRow(view, 'contra').source, typeRow(view, 'contra').carried_from, typeRow(view, 'contra').next_number], ['carried', '2026-27', 'CC/0001']);
  refused(await setSeries({ book_id: CI, year_id: next, voucher_type: 'contra', prefix: 'CC/', width: 4, restart: 'yearly' }), 409, 'GA_EXISTS');
  ok(await setSeries({ book_id: CI, year_id: next, voucher_type: 'contra', prefix: 'CC/', width: 4, restart: 'never' }));
  refused(await setSeries({ book_id: DP, year_id: DP_FY, voucher_type: 'contra', prefix: 'CC/', width: 4, restart: 'never' }), 409, 'GA_EXISTS');
});

// ── Consolidation ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the consolidated view: a column per book, a shared ledger on one row, the closing journals left out of the year\'s profit', gate, async () => {
  await journal(DP, '2027-03-05', [{ ledger_id: DP_DEBT, debit_paise: 5000000 }, { ledger_id: DP_SALES, credit_paise: 5000000 }]);
  await journal(DP, '2027-03-06', [{ ledger_id: DP_RENT, debit_paise: 1000000 }, { ledger_id: DP_CAP, credit_paise: 1000000 }]);
  const view = ok(await h.call('GET', '/general-accounting/consolidation?from=2026-04-01&to=2027-03-31'));
  assert.equal(view.label, 'Consolidated view — eliminations are manual');
  assert.deepEqual(view.books.map(b => b.code), ['CI', 'DP']);
  const sales = view.pl.rows.find(r => r.kind === 'ledger' && r.name === 'Sales of Cartons (Demo)');
  assert.deepEqual(sales.members, { [CI]: SALES, [DP]: DP_SALES });
  assert.deepEqual([sales.values.by_book[CI], sales.values.by_book[DP]], [10500000, 5000000]);
  const ciProfit = 10500000 - 3000000 - 100 - 5000000;
  assert.equal(view.pl.net_profit.by_book[CI], ciProfit, 'the year\'s profit, the closing journals left out');
  assert.equal(view.pl.net_profit.by_book[DP], 4000000);
  const diff = view.bs.rows.find(r => r.key === 'bs-difference');
  assert.deepEqual([diff.values.by_book[CI], diff.values.by_book[DP], diff.values.consolidated], [0, 0, 0]);
  assert.equal(view.bs.rows.find(r => r.key === 'bs-unclosed').values.by_book[CI], 0, 'CI\'s year is closed into capital');
  assert.equal(view.bs.rows.find(r => r.key === 'bs-unclosed').values.by_book[DP], 4000000, 'DP\'s is not');
  const only = ok(await h.call('GET', '/general-accounting/consolidation?from=2026-04-01&to=2027-03-31', null, 'viewer'));
  assert.deepEqual(only.books.map(b => b.code), ['CI'], 'a login sees the books it holds, no more');
  assert.equal((await h.call('GET', '/general-accounting/consolidation', null, 'plant')).status, 403);
});

test('an elimination: balanced, on books the maker may enter in, audited in each, in its own column; voided with a reason; never posted', gate, async () => {
  const body = {
    title: 'Inter-company sale, DP to CI (Demo)', period_from: '2026-04-01', period_to: '2027-03-31',
    lines: [
      { book_id: DP, ledger_id: DP_SALES, debit_paise: 5000000 }, { book_id: CI, ledger_id: PURCH, credit_paise: 5000000 },
      { book_id: CI, ledger_id: CRED_DP, debit_paise: 5000000 }, { book_id: DP, ledger_id: DP_DEBT, credit_paise: 5000000 },
    ],
  };
  const vouchersBefore = (await h.db.one('SELECT COUNT(*)::int AS n FROM ga_vouchers')).n;
  refused(await h.call('POST', '/general-accounting/consolidation/adjustments', body, 'dpOnly'), 403, 'GA_FORBIDDEN');
  refused(await h.call('POST', '/general-accounting/consolidation/adjustments', { ...body, lines: body.lines.slice(0, 3) }, 'acct'), 400, 'GA_BAD_INPUT', 'lines');
  refused(await h.call('POST', '/general-accounting/consolidation/adjustments', { ...body, lines: [{ ...body.lines[0], ledger_id: PURCH }, ...body.lines.slice(1)] }, 'acct'), 409, 'GA_WRONG_BOOK');
  const adj = ok(await h.call('POST', '/general-accounting/consolidation/adjustments', body, 'acct')).adjustment;
  assert.equal(adj.total_paise, 10000000);
  assert.equal(await auditCount('consolidation_adjustment', 'create', CI), 1);
  assert.equal(await auditCount('consolidation_adjustment', 'create', DP), 1);
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_vouchers')).n, vouchersBefore, 'never posted to a book');

  const view = ok(await h.call('GET', '/general-accounting/consolidation?from=2026-04-01&to=2027-03-31'));
  const sales = view.pl.rows.find(r => r.kind === 'ledger' && r.name === 'Sales of Cartons (Demo)');
  assert.deepEqual([sales.values.total, sales.values.elim, sales.values.consolidated], [15500000, -5000000, 10500000]);
  const purch = view.pl.rows.find(r => r.kind === 'ledger' && r.name === 'Board Purchases (Demo)');
  assert.equal(purch.values.consolidated, 0);
  assert.equal(view.bs.rows.find(r => r.key === 'bs-difference').values.consolidated, 0);
  assert.equal(view.adjustments.find(a => a.id === adj.id).in_view, true);
  assert.equal(ok(await h.call('GET', '/general-accounting/consolidation?from=2026-05-01&to=2027-03-31')).adjustments.find(a => a.id === adj.id).in_view, false,
    'a view whose period does not hold the adjustment\'s leaves it out');
  assert.equal(ok(await h.call('GET', '/general-accounting/consolidation', null, 'viewer')).adjustments.length, 0, 'it names a book the viewer cannot read');

  // never changed in place: the database refuses it, whoever writes
  await assert.rejects(h.db.q('UPDATE ga_consolidation_adjustment_lines SET debit = 1 WHERE adjustment_id = $1', [adj.id]), e => e.detail === 'GA_ADJUSTMENT_FINAL');
  await assert.rejects(h.db.q('DELETE FROM ga_consolidation_adjustments WHERE id = $1', [adj.id]), e => e.detail === 'GA_ADJUSTMENT_FINAL');
  refused(await h.call('POST', `/general-accounting/consolidation/adjustments/${adj.id}/void`, {}, 'acct'), 400, 'GA_REASON_REQUIRED');
  refused(await h.call('POST', `/general-accounting/consolidation/adjustments/${adj.id}/void`, { reason: 'x' }, 'dpOnly'), 403, 'GA_FORBIDDEN');
  const voided = ok(await h.call('POST', `/general-accounting/consolidation/adjustments/${adj.id}/void`, { reason: 'Entered twice (Demo)' }, 'acct')).adjustment;
  assert.equal(voided.status, 'void');
  refused(await h.call('POST', `/general-accounting/consolidation/adjustments/${adj.id}/void`, { reason: 'again' }, 'acct'), 409, 'GA_BAD_INPUT');
  assert.equal(await auditCount('consolidation_adjustment', 'void', DP), 1);
  const after = ok(await h.call('GET', '/general-accounting/consolidation?from=2026-04-01&to=2027-03-31'));
  assert.equal(after.pl.rows.find(r => r.kind === 'ledger' && r.name === 'Sales of Cartons (Demo)').values.elim, 0);
});

test('the consolidated export: Excel or CSV for a login that may export every book in it, recorded in each book\'s log; a print is recorded too', gate, async () => {
  const before = await auditCount('report', 'export', DP);
  const res = await fetch(`${h.base}/general-accounting/consolidation/export`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${h.users.md.token}` },
    body: JSON.stringify({ from: '2026-04-01', to: '2027-03-31', format: 'xlsx' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  assert.ok((await res.arrayBuffer()).byteLength > 1000);
  assert.equal(await auditCount('report', 'export', DP), before + 1);
  const csv = await fetch(`${h.base}/general-accounting/consolidation/export`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${h.users.md.token}` },
    body: JSON.stringify({ from: '2026-04-01', to: '2027-03-31', format: 'csv', statement: 'pl' }),
  });
  assert.match(await csv.text(), /Consolidated view — eliminations are manual/);
  ok(await h.call('POST', '/general-accounting/consolidation/export', { format: 'print' }));
  refused(await h.call('POST', '/general-accounting/consolidation/export', { format: 'xlsx' }, 'viewer'), 403, 'GA_FORBIDDEN');
  refused(await h.call('POST', '/general-accounting/consolidation/export', { format: 'pdf' }), 400, 'GA_BAD_INPUT', 'format');
});

// ── Demo ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the demo seed sets DP\'s sales series DCC/26-27/ through the module\'s own write, audited, and the next DP sale takes it', gate, async () => {
  const { gaSeedCoreDemo } = await import('./ga-numbering.js');
  const out = await h.db.tx((qc, oc) => gaSeedCoreDemo(qc, oc, { bookId: DP, actors: { admin: ACT.md } }));
  assert.deepEqual(out.series.map(s => [s.voucher_type, s.prefix, s.width]), [['sales', 'DCC/26-27/', 4]]);
  assert.equal(await auditCount('number_series', 'create', DP), 1);
  assert.equal((await sale(DP, '2027-03-07', 100000, DP_DEBT, DP_SALES)).number, 'DCC/26-27/0001');
});
