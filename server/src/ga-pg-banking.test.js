// Cash and banking against a real database (design 2026-11-20 §8.5; master design §4): every workflow end to end through the API —
// accounts (the last four digits only), transfers, statement import with its duplicates and its file check, matching (suggestions,
// exact at once, by hand one-to-many, undo, set aside), vouchers from statement lines (F7, Alt+F7), clearing by hand (Alt+R), the
// reconciliation (the books against the statement, completed and kept as it was), cheque books and the register (issue, print,
// cancel, spoil, post-dated and its voucher only on its day), deposit slips, beneficiaries and the bulk-payment file, the payment
// advice, cash counts, the books' view, a statement discarded, who may do what, and the demo seed (twice: nothing is made twice).
// Opt-in, because it boots its own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-banking.test.js
//
// One boot for the file (books CI and DP, the six test logins and the three stakeholders); the tests share it and run in order. The
// books begin on 1 January 2027, so the money moves in January 2027. Every party, number and amount is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gaBootPg } from './ga-pg-harness.js';
import * as B from '../../client/src/lib/general-accounting/banking.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const day = n => `2027-01-${String(n).padStart(2, '0')}`;

let h;
let CI, DP;
const G = {};      // book id -> group name -> id
const LED = {};    // ledger ids by a short name
const S = {};      // what the tests make, shared down the file

before(async () => {
  if (!ON) return;
  h = await gaBootPg('banking', { stakeholders: true });
  const books = await h.db.q('SELECT id, code FROM ga_books ORDER BY id');
  CI = books.find(b => b.code === 'CI').id;
  DP = books.find(b => b.code === 'DP').id;
  for (const id of [CI, DP]) G[id] = Object.fromEntries((await h.db.q('SELECT id, name FROM ga_groups WHERE book_id = $1', [id])).map(g => [g.name, g.id]));
});
after(async () => { await h?.close(); });

const call = (method, path, body, who = 'acct') => h.call(method, path, body, who);
async function ok(method, path, body, who = 'acct') {
  const r = await call(method, path, body, who);
  assert.ok(r.status >= 200 && r.status < 300, `${method} ${path} as ${who}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function refused(method, path, body, who, status, code) {
  const r = await call(method, path, body, who);
  assert.equal(r.status, status, `${method} ${path} as ${who}: ${JSON.stringify(r.body)}`);
  if (code) assert.equal(r.body?.code, code, JSON.stringify(r.body));
  return r.body;
}
async function ledger(key, name, groupName, book = () => CI) {
  const out = await ok('POST', '/general-accounting/ledgers', { book_id: book(), group_id: G[book()][groupName], name });
  LED[key] = out.ledger.id;
  return out.ledger.id;
}
// A voucher typed and sent on: receipts and small payments post at once; a payment above ₹1 lakh waits, and the MD approves it.
async function voucher(type, date, lines, { reference = null, narration = null, submit = true } = {}) {
  const made = await ok('POST', '/general-accounting/vouchers', {
    book_id: CI, voucher_type: type, voucher_date: date, reference, narration, client_key: randomUUID(),
    lines: lines.map(([ledger_id, debit, credit]) => ({ ledger_id, debit_paise: debit, credit_paise: credit })),
  });
  if (!submit) return made.voucher;
  let v = (await ok('POST', `/general-accounting/vouchers/${made.voucher.id}/submit`, {})).voucher;
  if (v.status === 'submitted') v = (await ok('POST', `/general-accounting/vouchers/${v.id}/approve`, {}, 'md')).voucher;
  assert.equal(v.status, 'posted');
  return v;
}
const sampleLines = () => {
  const { rows } = B.gaParseCsv(readFileSync(new URL('../../docs/ga-samples/demo-bank-statement.csv', import.meta.url), 'utf8'));
  const header = B.gaFindStatementHeader(rows);
  return {
    rows, header,
    lines: B.gaStatementLines(rows, { mapping: header.mapping, first_row: header.index + 1 }).lines.map(l => ({ ...l, txn_date: `2027-01-${l.txn_date.slice(8)}` })),
  };
};
const audits = (entity, action) => h.db.q('SELECT * FROM ga_audit_log WHERE entity = $1 AND action = $2 ORDER BY id', [entity, action]);

// ── Accounts ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('accounts: a bank ledger made and registered, a cash float with its holder, the last four digits only, IFSC checked, once per ledger', gate, async () => {
  const bank = await ok('POST', '/general-accounting/banking/accounts', {
    book_id: CI, new_ledger: { name: 'Test Bank (Demo) Current A/c', group_id: G[CI]['Bank Accounts'] },
    kind: 'bank', bank_name: 'Test Bank (Demo)', branch: 'Main Branch (Demo)', account_last4: '1234', ifsc: 'demo0001234',
  });
  S.bank = bank.account;
  assert.equal(S.bank.ifsc, 'DEMO0001234');
  assert.equal(S.bank.account_last4, '1234');
  LED.bank = S.bank.ledger_id;
  const fl = await ok('POST', '/general-accounting/banking/accounts', {
    book_id: CI, new_ledger: { name: 'Cash — Shift float (Demo)', group_id: G[CI]['Cash-in-Hand'] },
    kind: 'cash', holder: 'Shift supervisor (Demo)', float_limit_paise: 2500000, ifsc: 'DEMO0001234',
  });
  S.float = fl.account;
  assert.equal(S.float.ifsc, null, 'cash keeps no bank details');
  assert.equal(S.float.float_limit_paise, 2500000);
  LED.float = S.float.ledger_id;

  const no = await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.bank, account_no: '50100123451234' }, 'acct', 400, 'GA_BAD_INPUT');
  assert.equal(no.field, 'account_last4');
  assert.match(no.error, /only the last four digits/);
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.bank, account_last4: '123456' }, 'acct', 400, 'GA_BAD_INPUT');
  const ifsc = await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, new_ledger: { name: 'X (Demo)', group_id: G[CI]['Bank Accounts'] }, ifsc: 'BAD' }, 'acct', 400, 'GA_BAD_INPUT');
  assert.match(ifsc.error, /IFSC/);
  await ledger('rent', 'Rent (Demo)', 'Indirect Expenses');
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.rent }, 'acct', 400, 'GA_BAD_INPUT');
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.bank }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.bank }, 'viewer', 403, 'GA_FORBIDDEN');
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: LED.bank }, 'staff', 403, 'GA_FORBIDDEN');

  const list = await ok('GET', `/general-accounting/banking/accounts?book=${CI}`, null, 'viewer');
  assert.deepEqual(list.accounts.map(a => a.ledger_name), ['Test Bank (Demo) Current A/c', 'Cash — Shift float (Demo)']);
  assert.ok(list.unregistered.some(u => u.name === 'Cash' && u.kind === 'cash'), 'the book\'s own Cash ledger is offered, as cash');
  assert.equal(list.bank_feed.connected, false);
  await refused('GET', `/general-accounting/banking/accounts?book=${CI}`, null, 'dpOnly', 403, 'GA_FORBIDDEN');

  const edited = await ok('PUT', `/general-accounting/banking/accounts/${S.bank.id}`, { branch: 'Market Road (Demo)' });
  assert.equal(edited.account.branch, 'Market Road (Demo)');
  const again = await ok('PUT', `/general-accounting/banking/accounts/${S.bank.id}`, { branch: 'Market Road (Demo)' });
  assert.equal(again.account.branch, 'Market Road (Demo)');
  assert.equal((await audits('bank_account', 'edit')).length, 1, 'a save that changes nothing writes nothing');
  assert.equal((await audits('bank_account', 'create')).length, 2);
});

// ── Transfers ────────────────────────────────────────────────────────────────────────────────────────────────────

test('transfers: a contra draft between two accounts, warned (never refused) when the bank would be overdrawn, posted by the normal path', gate, async () => {
  const t = await ok('POST', '/general-accounting/banking/transfers', {
    book_id: CI, from_account_id: S.bank.id, to_account_id: S.float.id, amount_paise: 1000000, transfer_on: day(20), client_key: randomUUID(),
  });
  assert.equal(t.voucher.voucher_type, 'contra');
  assert.equal(t.voucher.status, 'draft');
  assert.ok(t.warnings.some(w => w.kind === 'overdrawn'), JSON.stringify(t.warnings));
  const lines = await h.db.q('SELECT ledger_id, debit, credit FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [t.voucher.id]);
  assert.deepEqual(lines.map(l => [l.ledger_id, Number(l.debit), Number(l.credit)]), [[LED.float, 10000, 0], [LED.bank, 0, 10000]]);
  const posted = await ok('POST', `/general-accounting/vouchers/${t.voucher.id}/submit`, {});
  assert.equal(posted.voucher.status, 'posted');
  S.transfer = posted.voucher;
  await refused('POST', '/general-accounting/banking/transfers', { book_id: CI, from_account_id: S.bank.id, to_account_id: S.bank.id, amount_paise: 1, transfer_on: day(20) }, 'acct', 400);
  const over = await ok('POST', '/general-accounting/banking/transfers', { book_id: CI, from_account_id: S.bank.id, to_account_id: S.float.id, amount_paise: 3000000, transfer_on: day(21) });
  assert.ok(over.warnings.some(w => w.kind === 'over_float'), 'past the float limit is a warning');
  await ok('POST', `/general-accounting/vouchers/${over.voucher.id}/discard`, {});
  const list = await ok('GET', `/general-accounting/banking/transfers?book=${CI}&from=${day(1)}&to=${day(31)}`, null, 'viewer');
  assert.equal(list.transfers.length, 1);
  assert.equal(list.transfers[0].from_account_id, S.bank.id);
  assert.equal(list.transfers[0].to_account_id, S.float.id);
});

// ── Statements ───────────────────────────────────────────────────────────────────────────────────────────────────

test('statements: checked, imported with its mapping kept, every line of a second import refused, a partly new file takes only its new lines', gate, async () => {
  const { rows, header, lines } = sampleLines();
  const sha = createHash('sha256').update('the sample, moved to January').digest('hex');
  const body = { bank_account_id: S.bank.id, file_name: 'demo-bank-statement.csv', file_sha256: sha, lines,
    mapping: { header: rows[header.index], mapping: header.mapping, date_format: 'DMY' } };
  const check = await ok('POST', '/general-accounting/bank-statements/check', body);
  assert.deepEqual(check.new_rows, [2, 3, 4, 5, 6]);
  assert.deepEqual(check.same_file, []);
  await refused('POST', '/general-accounting/bank-statements', body, 'staff', 403, 'GA_FORBIDDEN');
  await refused('POST', '/general-accounting/bank-statements', body, 'viewer', 403, 'GA_FORBIDDEN');
  const key = randomUUID();
  const imported = await ok('POST', '/general-accounting/bank-statements', { ...body, client_key: key });
  S.statement = imported.statement;
  assert.equal(imported.statement.line_count, 5);
  assert.equal(imported.statement.period_from, day(15));
  assert.equal(imported.statement.closing_balance_paise, 46316000);
  assert.equal(imported.lines.length, 5);
  S.lines = Object.fromEntries(imported.lines.map(l => [l.row_no, l]));
  const replay = await ok('POST', '/general-accounting/bank-statements', { ...body, client_key: key });
  assert.equal(replay.existing, true, 'the same save key answers with the first import');
  const account = await h.db.one('SELECT statement_mapping FROM ga_bank_accounts WHERE id = $1', [S.bank.id]);
  assert.deepEqual(account.statement_mapping.columns, header.mapping);

  const dup = await refused('POST', '/general-accounting/bank-statements', body, 'acct', 409, 'GA_EXISTS');
  assert.equal(dup.duplicate_count, 5);
  const check2 = await ok('POST', '/general-accounting/bank-statements/check', body);
  assert.deepEqual(check2.duplicate_rows, [2, 3, 4, 5, 6]);
  assert.equal(check2.same_file.length, 1);
  assert.equal(check2.overlapping.length, 1);

  const extra = { row_no: 7, txn_date: day(21), value_date: null, description: 'CASH DEPOSIT BRANCH', reference: null, withdrawal_paise: 0, deposit_paise: 2500000, balance_paise: 48816000 };
  const part = await ok('POST', '/general-accounting/bank-statements', { ...body, file_name: 'second.csv', file_sha256: null, lines: [lines[0], lines[1], extra] });
  assert.equal(part.statement.line_count, 1);
  assert.equal(part.statement.duplicate_count, 2);
  assert.ok(part.warnings.some(w => w.kind === 'duplicates'));
  S.cashDepositLine = part.lines[0];
  const audit = await audits('bank_statement', 'import');
  assert.equal(audit.length, 2);
  assert.equal(audit[0].source, 'import');

  await refused('POST', '/general-accounting/bank-statements', { ...body, lines: [{ ...extra, withdrawal_paise: 5 }] }, 'acct', 409, 'GA_BAD_LINE');
  await refused('POST', '/general-accounting/bank-statements', { ...body, bank_account_id: S.float.id }, 'acct', 400, 'GA_BAD_INPUT');
});

// ── Matching ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('matching: the vouchers of the statement found by the suggestions, every exact one confirmed at once', gate, async () => {
  await ledger('northwind', 'Northwind Remedies Pvt Ltd (Demo)', 'Sundry Debtors');
  await ledger('greyleaf', 'Greyleaf Boards Pvt Ltd (Demo)', 'Sundry Creditors');
  await ledger('bluepeak', 'Bluepeak Pharma LLP (Demo)', 'Sundry Debtors');
  S.northwind = await voucher('receipt', day(15), [[LED.bank, 6000000, 0], [LED.northwind, 0, 6000000]], { reference: 'NEFT DEMO0001' });
  S.greyleaf = await voucher('payment', day(18), [[LED.greyleaf, 15000000, 0], [LED.bank, 0, 15000000]], { reference: 'RTGS DEMO0002' });
  const view = await ok('GET', `/general-accounting/banking/matching?account=${S.bank.id}`, null, 'viewer');
  assert.equal(view.counts.unmatched, 6);
  const exact = view.suggestions.filter(s => s.confidence === 'exact');
  assert.deepEqual(exact.map(s => [s.bank_line_ids[0], s.entries[0].voucher_id]), [[S.lines[2].id, S.northwind.id], [S.lines[3].id, S.greyleaf.id]]);
  await refused('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id }, 'viewer', 403, 'GA_FORBIDDEN');
  await refused('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id }, 'md', 403, 'GA_FORBIDDEN');
  const done = await ok('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id }, 'staff');
  assert.equal(done.confirmed, 2);
  assert.deepEqual(done.sets.map(s => s.method), ['auto', 'auto']);
  const after = await ok('GET', `/general-accounting/banking/matching?account=${S.bank.id}&from=${day(1)}&to=${day(31)}`);
  assert.equal(after.counts.unmatched, 4);
  assert.equal(after.sets.length, 2);
  assert.ok(!after.entries.some(e => e.voucher_id === S.northwind.id), 'a matched entry is no longer open');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_bank_lines WHERE bank_account_id = $1 AND status = 'matched'`, [S.bank.id])).n, 2);
});

test('matching by hand: one line to two entries, totals to the paisa, a posted voucher only, undo opens the line again', gate, async () => {
  const a = await voucher('receipt', day(20), [[LED.bank, 5000000, 0], [LED.bluepeak, 0, 5000000]], { reference: 'CHQ 004512' });
  const b = await voucher('receipt', day(20), [[LED.bank, 250000, 0], [LED.bluepeak, 0, 250000]], { reference: 'NEFT DEMO0003' });
  S.bluepeak = [a, b];
  const line = S.lines[5];
  const wrong = await refused('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id], entries: [{ voucher_id: a.id, line_no: 1 }] }, 'acct', 409, 'GA_BAD_INPUT');
  assert.match(wrong.error, /must agree to the paisa/);
  const side = await refused('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id], entries: [{ voucher_id: S.transfer.id, line_no: 2 }] }, 'acct', 409, 'GA_BAD_INPUT');
  assert.match(side.error, /deposit on the statement matches money received/);
  const draft = await voucher('receipt', day(20), [[LED.bank, 5250000, 0], [LED.bluepeak, 0, 5250000]], { submit: false });
  await refused('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id], entries: [{ voucher_id: draft.id, line_no: 1 }] }, 'acct', 409, 'GA_NOT_POSTED');
  await ok('POST', `/general-accounting/vouchers/${draft.id}/discard`, {});
  const set = await ok('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id], entries: [{ voucher_id: a.id, line_no: 1 }, { voucher_id: b.id, line_no: 1 }] });
  assert.equal(set.method, 'manual');
  assert.equal(set.amount_paise, 5250000);
  const rows = await h.db.q('SELECT bank_line_id, voucher_id, amount FROM ga_bank_matches WHERE set_key = $1 ORDER BY id', [set.set_key]);
  assert.deepEqual(rows.map(r => [r.bank_line_id, r.voucher_id, Number(r.amount)]), [[line.id, a.id, 50000], [line.id, b.id, 2500]]);
  await refused('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id], entries: [{ voucher_id: a.id, line_no: 1 }] }, 'acct', 409, 'GA_EXISTS');
  const undone = await ok('POST', `/general-accounting/banking/matches/${set.set_key}/undo`, { reason: 'Checking the cheque (Demo)' });
  assert.equal(undone.undone, 2);
  assert.equal((await h.db.one('SELECT status FROM ga_bank_lines WHERE id = $1', [line.id])).status, 'unmatched');
  await refused('POST', `/general-accounting/banking/matches/${set.set_key}/undo`, {}, 'acct', 400, 'GA_BAD_INPUT');
  S.bluepeakSet = (await ok('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [line.id],
    entries: [{ voucher_id: a.id, line_no: 1 }, { voucher_id: b.id, line_no: 1 }] })).set_key;
  assert.equal((await audits('bank_match', 'unmatch')).length, 1);
});

test('vouchers from statement lines: a payment drafted from the charges line (F7), once while it lives, matched as "created" once posted', gate, async () => {
  await ledger('charges', 'Bank Charges (Demo)', 'Indirect Expenses');
  const charges = S.lines[4];
  await refused('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [charges.id], ledger_id: LED.charges }, 'viewer', 403);
  const pl = (await h.db.one(`SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Profit & Loss A/c'`, [CI])).id;
  await refused('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [charges.id], ledger_id: pl }, 'acct', 409, 'GA_SYSTEM_LEDGER');
  const made = await ok('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [charges.id], ledger_id: LED.charges, client_key: randomUUID() });
  const v = made.vouchers[0];
  assert.equal(v.voucher_type, 'payment');
  assert.equal(v.voucher_date, day(19));
  assert.equal(v.source_type, 'bank_line');
  assert.equal(v.source_id, charges.id);
  const again = await refused('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [charges.id], ledger_id: LED.charges }, 'acct', 409, 'GA_EXISTS');
  assert.match(again.error, /made from that line already/);
  const posted = await ok('POST', `/general-accounting/vouchers/${v.id}/submit`, {});
  assert.equal(posted.voucher.status, 'posted');
  S.charges = posted.voucher;
  const view = await ok('GET', `/general-accounting/banking/matching?account=${S.bank.id}`);
  const drafted = view.suggestions.find(s => s.kind === 'drafted');
  assert.deepEqual(drafted.bank_line_ids, [charges.id]);
  assert.equal(drafted.confidence, 'exact');
  const done = await ok('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id });
  assert.equal(done.confirmed, 1);
  assert.equal(done.sets[0].method, 'created');
});

test('one voucher for several lines (Alt+F7): one receipt, the bank for the total and a line each, then matched to all of them', gate, async () => {
  await ledger('interest', 'Interest Received (Demo)', 'Indirect Incomes');
  const lines = [
    { row_no: 2, txn_date: day(25), description: 'SB INTEREST Q3', reference: null, withdrawal_paise: 0, deposit_paise: 1000, balance_paise: null },
    { row_no: 3, txn_date: day(26), description: 'SB INTEREST ADJ', reference: null, withdrawal_paise: 0, deposit_paise: 2000, balance_paise: null },
    { row_no: 4, txn_date: day(26), description: 'SMS CHARGES', reference: null, withdrawal_paise: 1500, deposit_paise: 0, balance_paise: null },
  ];
  const imported = await ok('POST', '/general-accounting/bank-statements', { bank_account_id: S.bank.id, file_name: 'late-january.csv', lines });
  const [i1, i2, sms] = imported.lines;
  await refused('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [i1.id, sms.id], ledger_id: LED.interest, mode: 'consolidated' }, 'acct', 400, 'GA_BAD_INPUT');
  const made = await ok('POST', '/general-accounting/banking/lines/draft', { bank_account_id: S.bank.id, bank_line_ids: [i1.id, i2.id], ledger_id: LED.interest, mode: 'consolidated' }, 'staff');
  assert.equal(made.vouchers.length, 1);
  const v = made.vouchers[0];
  assert.equal(v.voucher_type, 'receipt');
  assert.equal(v.voucher_date, day(26));
  const vl = await h.db.q('SELECT ledger_id, debit, credit, narration FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [v.id]);
  assert.deepEqual(vl.map(l => [l.ledger_id, Number(l.debit), Number(l.credit), l.narration]),
    [[LED.bank, 30, 0, null], [LED.interest, 0, 10, 'SB INTEREST Q3'], [LED.interest, 0, 20, 'SB INTEREST ADJ']]);
  await ok('POST', `/general-accounting/vouchers/${v.id}/submit`, {}, 'staff');
  const done = await ok('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id });
  const set = done.sets.find(s => s.bank_line_ids.length === 2);
  assert.deepEqual(set.bank_line_ids.sort((a, b) => a - b), [i1.id, i2.id]);
  assert.equal(set.method, 'created');
  S.sms = sms;
});

test('setting a line aside needs a reason and can be undone; clearing by hand (Alt+R) takes a bank date, once', gate, async () => {
  await refused('POST', `/general-accounting/banking/lines/${S.sms.id}/ignore`, {}, 'acct', 400, 'GA_REASON_REQUIRED');
  await ok('POST', `/general-accounting/banking/lines/${S.sms.id}/ignore`, { reason: 'Reversed by the bank the next day (Demo)' });
  assert.equal((await h.db.one('SELECT status, ignore_reason FROM ga_bank_lines WHERE id = $1', [S.sms.id])).status, 'ignored');
  await refused('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [S.sms.id], entries: [{ voucher_id: S.transfer.id, line_no: 2 }] }, 'acct', 400, 'GA_BAD_INPUT');
  await ok('POST', `/general-accounting/banking/lines/${S.sms.id}/restore`, {});
  await ok('POST', `/general-accounting/banking/lines/${S.sms.id}/ignore`, { reason: 'Reversed by the bank the next day (Demo)' });

  await ledger('capital', 'Capital — Test Proprietor (Demo)', 'Capital Account');
  S.capital = await voucher('receipt', day(1), [[LED.bank, 50000000, 0], [LED.capital, 0, 50000000]], { reference: 'CAP-1' });
  await refused('POST', '/general-accounting/banking/clearances', { bank_account_id: S.bank.id, entries: [{ voucher_id: S.capital.id, line_no: 1, bank_on: 'soon' }] }, 'acct', 400, 'GA_BAD_DATE');
  const cleared = await ok('POST', '/general-accounting/banking/clearances', { bank_account_id: S.bank.id, entries: [{ voucher_id: S.capital.id, line_no: 1, bank_on: day(1) }],
    reason: 'Before the first statement (Demo)' });
  S.clearance = cleared.cleared[0];
  await refused('POST', '/general-accounting/banking/clearances', { bank_account_id: S.bank.id, entries: [{ voucher_id: S.capital.id, line_no: 1, bank_on: day(1) }] }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/clearances', { bank_account_id: S.bank.id, entries: [{ voucher_id: S.northwind.id, line_no: 1, bank_on: day(15) }] }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/clearances', { bank_account_id: S.bank.id, entries: [{ voucher_id: S.capital.id, line_no: 2, bank_on: day(1) }] }, 'acct', 409, 'GA_WRONG_BOOK');
});

// ── Reconciliation ───────────────────────────────────────────────────────────────────────────────────────────────

test('the reconciliation as on the statement\'s last day: the books, the uncleared transfer, the interest not in the books, nothing left to find', gate, async () => {
  const r = await ok('GET', `/general-accounting/banking/reconciliation?account=${S.bank.id}&as_on=${day(20)}`, null, 'auditor');
  assert.equal(r.statement.balance_paise, 46316000);
  assert.equal(r.statement.source, 'statement');
  assert.equal(r.figures.book_balance_paise, 50000000 + 6000000 - 15000000 - 59000 + 5250000 - 1000000);
  assert.deepEqual(r.uncleared.map(e => e.voucher_id), [S.transfer.id], 'the transfer is in the books and not yet on a statement');
  assert.deepEqual(r.bank_only.map(l => l.description), ['INTEREST CREDIT']);
  assert.equal(r.figures.difference_paise, 0);
  const typed = await ok('GET', `/general-accounting/banking/reconciliation?account=${S.bank.id}&as_on=${day(20)}&statement_balance_paise=46300000`);
  assert.equal(typed.figures.difference_paise, -16000);
  await refused('GET', `/general-accounting/banking/reconciliation?account=${S.float.id}&as_on=${day(20)}`, null, 'acct', 400, 'GA_BAD_INPUT');

  const diff = await refused('POST', '/general-accounting/banking/reconciliations', { bank_account_id: S.bank.id, as_on: day(20), statement_balance_paise: 46300000 }, 'acct', 409, 'GA_UNBALANCED');
  assert.equal(diff.difference_paise, -16000);
  await refused('POST', '/general-accounting/banking/reconciliations', { bank_account_id: S.bank.id, as_on: day(20) }, 'auditor', 403, 'GA_FORBIDDEN');
  const key = randomUUID();
  const done = await ok('POST', '/general-accounting/banking/reconciliations', { bank_account_id: S.bank.id, as_on: day(20), notes: 'January (Demo)', client_key: key });
  S.recon = done.recon;
  assert.equal(done.recon.status, 'completed');
  assert.equal(done.recon.difference_paise, 0);
  assert.equal(done.recon.uncleared_credits_paise, 1000000);
  assert.equal(done.recon.bank_only_credits_paise, 125000);
  assert.equal(done.still_holds, true);
  assert.equal((await ok('POST', '/general-accounting/banking/reconciliations', { bank_account_id: S.bank.id, as_on: day(20), client_key: key })).existing, true);
  assert.equal((await h.db.one('SELECT status FROM ga_bank_statements WHERE id = $1', [S.statement.id])).status, 'imported', 'its interest line is still open');

  await assert.rejects(h.db.tx(qc => qc('UPDATE ga_bank_recons SET notes = $2 WHERE id = $1', [S.recon.id, 'changed'])),
    e => { assert.equal(e.detail, 'GA_RECON_COMPLETED'); return true; });
  await assert.rejects(h.db.tx(qc => qc('DELETE FROM ga_bank_recons WHERE id = $1', [S.recon.id])), e => e.detail === 'GA_RECON_COMPLETED');

  const undone = await ok('POST', `/general-accounting/banking/matches/${S.bluepeakSet}/undo`, { reason: 'Re-checking (Demo)' });
  assert.ok(undone.warnings.some(w => w.kind === 'recon_no_longer_holds' && w.recon_id === S.recon.id));
  assert.equal((await ok('GET', `/general-accounting/banking/reconciliations/${S.recon.id}`)).still_holds, false);
  S.bluepeakSet = (await ok('POST', '/general-accounting/banking/matches', { bank_account_id: S.bank.id, bank_line_ids: [S.lines[5].id],
    entries: S.bluepeak.map(v => ({ voucher_id: v.id, line_no: 1 })) })).set_key;
  const view = await ok('GET', `/general-accounting/banking/reconciliations/${S.recon.id}`);
  assert.equal(view.still_holds, true);
  assert.equal(view.snapshot.uncleared.length, 1);
  const history = await ok('GET', `/general-accounting/banking/reconciliations?account=${S.bank.id}`, null, 'viewer');
  assert.equal(history.recons.length, 1);

  const later = await ok('GET', `/general-accounting/banking/reconciliation?account=${S.bank.id}&as_on=${day(31)}`);
  assert.deepEqual(later.ignored.map(l => l.id), [S.sms.id], 'a line set aside is listed apart');
  assert.equal(later.figures.difference_paise, -1500, 'and stays in the difference, never counted away');
});

// ── Cheques ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('cheque books and the register: a leaf used once, issued for its payment, printed and counted, cancelled with a reason, a spoilt leaf', gate, async () => {
  const cb = await ok('POST', '/general-accounting/banking/cheque-books', { bank_account_id: S.bank.id, first_no: '000101', last_no: '000150', received_on: day(1) });
  assert.equal(cb.cheque_book.digits, 6);
  await refused('POST', '/general-accounting/banking/cheque-books', { bank_account_id: S.bank.id, first_no: '000140', last_no: '000160' }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/cheque-books', { bank_account_id: S.bank.id, first_no: '1', last_no: '2000' }, 'acct', 400, 'GA_BAD_INPUT');
  await refused('POST', '/general-accounting/banking/cheque-books', { bank_account_id: S.bank.id, first_no: '000201', last_no: '000210' }, 'staff', 403, 'GA_FORBIDDEN');
  await ledger('inkwell', 'Inkwell Colours (Demo)', 'Sundry Creditors');
  S.inkwell = await voucher('payment', day(22), [[LED.inkwell, 1200000, 0], [LED.bank, 0, 1200000]], { reference: 'CHQ' });
  const issued = await ok('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'issued', voucher_id: S.inkwell.id, client_key: randomUUID() }, 'staff');
  S.cheque = issued.cheque;
  assert.equal(S.cheque.cheque_no, '000101');
  assert.equal(S.cheque.amount_paise, 1200000);
  assert.equal(S.cheque.party_name, 'Inkwell Colours (Demo)');
  assert.equal(S.cheque.status, 'issued');
  await refused('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'issued', voucher_id: S.inkwell.id }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'issued', voucher_id: S.greyleaf.id, cheque_no: '101' }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'issued', voucher_id: S.northwind.id }, 'acct', 400, 'GA_BAD_INPUT');
  const printed = await ok('POST', `/general-accounting/banking/cheques/${S.cheque.id}/printed`, {});
  assert.equal(printed.cheque.printed_count, 1);
  await refused('POST', `/general-accounting/banking/cheques/${S.cheque.id}/status`, { status: 'cancelled' }, 'acct', 400, 'GA_REASON_REQUIRED');
  await refused('POST', `/general-accounting/banking/cheques/${S.cheque.id}/status`, { status: 'bounced', reason: 'x' }, 'acct', 400, 'GA_BAD_INPUT');
  const cancelled = await ok('POST', `/general-accounting/banking/cheques/${S.cheque.id}/status`, { status: 'cancelled', reason: 'Written wrong (Demo)' });
  assert.equal(cancelled.cheque.status, 'cancelled');
  assert.ok(cancelled.warnings.some(w => w.kind === 'reverse_voucher' && w.voucher_id === S.inkwell.id));
  const again = await ok('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'issued', voucher_id: S.inkwell.id });
  assert.equal(again.cheque.cheque_no, '000102', 'the next free leaf; a cancelled leaf is never free again');
  const spoilt = await ok('POST', '/general-accounting/banking/cheques/spoil', { bank_account_id: S.bank.id, cheque_no: '103', reason: 'Torn (Demo)' });
  assert.equal(spoilt.cheque.cheque_no, '000103');
  assert.equal(spoilt.cheque.amount_paise, 0);
  const books = await ok('GET', `/general-accounting/banking/cheque-books?account=${S.bank.id}`);
  assert.equal(books.books[0].used, 3);
  assert.equal(books.books[0].next_no, '000104');
});

test('post-dated cheques: held with the voucher they become, made into it only on or after their day', gate, async () => {
  await ledger('sunvale', 'Sunvale Foods Pvt Ltd (Demo)', 'Sundry Debtors');
  const future = await ok('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'received', cheque_no: '456789', dated_on: '2027-02-15',
    amount_paise: 2500000, party_ledger_id: LED.sunvale, drawn_on: 'Demo Co-operative Bank (Demo)' });
  assert.equal(future.cheque.status, 'pending');
  assert.equal(future.cheque.post_dated, true);
  const early = await refused('POST', `/general-accounting/banking/cheques/${future.cheque.id}/voucher`, {}, 'acct', 409, 'GA_BAD_DATE');
  assert.match(early.error, /never before/);
  await refused('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'received', cheque_no: '456790', dated_on: day(5), amount_paise: 100 }, 'acct', 400, 'GA_BAD_INPUT');
  const today = (await h.db.one(`SELECT to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d`)).d;
  const due = await ok('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'received', cheque_no: '456791', dated_on: today, post_dated: true,
    amount_paise: 500000, party_ledger_id: LED.sunvale });
  const list = await ok('GET', `/general-accounting/banking/cheques?book=${CI}&status=pdc`);
  assert.equal(list.as_on, today, 'what is due is decided by the plant\'s own day, which the screen shows');
  assert.ok(list.due.some(c => c.id === due.cheque.id));
  assert.ok(list.upcoming.some(c => c.id === future.cheque.id));
  const made = await ok('POST', `/general-accounting/banking/cheques/${due.cheque.id}/voucher`, { client_key: randomUUID() });
  assert.equal(made.voucher.status, 'draft');
  assert.equal(made.voucher.voucher_date, today);
  assert.equal(made.voucher.source_type, 'pdc');
  assert.equal(made.cheque.status, 'received');
  assert.equal(made.cheque.voucher_id, made.voucher.id);
  await refused('POST', `/general-accounting/banking/cheques/${due.cheque.id}/voucher`, {}, 'acct', 400, 'GA_BAD_INPUT');
  await ok('POST', `/general-accounting/vouchers/${made.voucher.id}/discard`, {});
});

test('a deposit slip: received cheques in hand and cash by the note, deposited together, the cash drafted as a contra once', gate, async () => {
  await ledger('corala', 'Corala Healthcare (Demo)', 'Sundry Debtors');
  const receipt = await voucher('receipt', day(23), [[LED.bank, 3000000, 0], [LED.corala, 0, 3000000]], { reference: 'CHQ 777001' });
  const cheque = (await ok('POST', '/general-accounting/banking/cheques', { bank_account_id: S.bank.id, direction: 'received', voucher_id: receipt.id, cheque_no: '777001',
    drawn_on: 'Demo Urban Bank, Ward 4 (Demo)' })).cheque;
  assert.equal(cheque.status, 'received');
  await refused('POST', '/general-accounting/banking/deposit-slips', { bank_account_id: S.bank.id, cheque_ids: [cheque.id], cash_paise: 500000, cash_notes: { 500: 9 } }, 'acct', 400, 'GA_BAD_INPUT');
  const slip = await ok('POST', '/general-accounting/banking/deposit-slips', { bank_account_id: S.bank.id, slip_on: day(23), cheque_ids: [cheque.id],
    cash_notes: { 500: 10 }, slip_ref: 'PIS-0091', client_key: randomUUID() });
  assert.equal(slip.slip.cash_amount_paise, 500000);
  assert.equal(slip.slip.total_paise, 3500000);
  assert.equal(slip.cheques.length, 1);
  assert.equal(slip.letterhead.name, 'Colour Impressions');
  await refused('POST', '/general-accounting/banking/deposit-slips', { bank_account_id: S.bank.id, cheque_ids: [cheque.id] }, 'acct', 400, 'GA_BAD_INPUT');
  const deposited = await ok('POST', `/general-accounting/banking/deposit-slips/${slip.slip.id}/deposit`, {});
  assert.equal(deposited.slip.status, 'deposited');
  assert.equal(deposited.cheques[0].status, 'deposited');
  const cash = (await h.db.one(`SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Cash'`, [CI])).id;
  const contra = await ok('POST', `/general-accounting/banking/deposit-slips/${slip.slip.id}/cash-contra`, { cash_ledger_id: cash });
  assert.equal(contra.voucher.voucher_type, 'contra');
  assert.equal(contra.voucher.total_paise, 500000);
  const twice = await ok('POST', `/general-accounting/banking/deposit-slips/${slip.slip.id}/cash-contra`, { cash_ledger_id: cash });
  assert.equal(twice.voucher.id, contra.voucher.id, 'the slip is the contra\'s source: once');
  await ok('POST', `/general-accounting/vouchers/${contra.voucher.id}/discard`, {});
});

// ── Bulk payments and the advice ─────────────────────────────────────────────────────────────────────────────────

test('the bulk-payment file: a payee by beneficiary code (never an account number), a payment already through the bank left out, the file kept with its hash, one live file per payment', gate, async () => {
  await refused('POST', '/general-accounting/banking/beneficiaries', { book_id: CI, ledger_id: LED.greyleaf, account_no: '1234567890' }, 'acct', 400, 'GA_BAD_INPUT');
  const ben = await ok('POST', '/general-accounting/banking/beneficiaries', { book_id: CI, ledger_id: LED.greyleaf, beneficiary_code: 'GREYLEAF01',
    ifsc: 'DEMO0004321', account_last4: '4321', mode: 'RTGS', email: 'accounts@greyleaf.example', phone: '98765 43210' });
  assert.equal(ben.beneficiary.name, 'Greyleaf Boards Pvt Ltd (Demo)');
  const edited = await ok('POST', '/general-accounting/banking/beneficiaries', { book_id: CI, ledger_id: LED.greyleaf, beneficiary_code: 'GREYLEAF01', ifsc: 'DEMO0004321',
    account_last4: '4321', mode: 'RTGS', email: 'pay@greyleaf.example', phone: '98765 43210' });
  assert.equal(edited.beneficiary.id, ben.beneficiary.id, 'one record per payee');
  // The board supplier's payment of the 18th is through the bank already (the statement shows it, and it is matched): a file would pay it a
  // second time, so it is left out of the list, and refused when named. Its second payment, of the 29th, is still to go.
  const payables = await ok('GET', `/general-accounting/banking/payables?account=${S.bank.id}&from=${day(1)}&to=${day(31)}`);
  assert.ok(!payables.payments.some(p => p.voucher_id === S.greyleaf.id), 'a payment already through the bank is left out');
  await refused('POST', '/general-accounting/banking/payment-batches', { bank_account_id: S.bank.id, voucher_ids: [S.greyleaf.id], value_on: day(29) }, 'acct', 400, 'GA_BAD_INPUT');
  S.greyleaf2 = await voucher('payment', day(29), [[LED.greyleaf, 6000000, 0], [LED.bank, 0, 6000000]], { narration: 'Board supplier second part (Demo)' });
  const later = await ok('GET', `/general-accounting/banking/payables?account=${S.bank.id}&from=${day(1)}&to=${day(31)}`);
  const grey = later.payments.find(p => p.voucher_id === S.greyleaf2.id);
  assert.equal(grey.beneficiary.beneficiary_code, 'GREYLEAF01');
  assert.ok(!later.payments.some(p => p.voucher_id === S.inkwell.id), 'a payment by cheque goes by its cheque');
  assert.ok(!later.payments.some(p => p.voucher_id === S.charges.id), 'bank charges pay no payee');
  const key = randomUUID();
  const batch = await ok('POST', '/general-accounting/banking/payment-batches', { bank_account_id: S.bank.id, voucher_ids: [S.greyleaf2.id], value_on: day(29), client_key: key });
  assert.equal(batch.batch.line_count, 1);
  assert.equal(batch.batch.total_paise, 6000000);
  assert.equal(batch.batch.file_sha256, createHash('sha256').update(batch.batch.file_text).digest('hex'));
  const row = batch.batch.file_text.split('\r\n')[1].split(',');
  assert.deepEqual(row, ['RTGS', 'GREYLEAF01', 'Greyleaf Boards Pvt Ltd (Demo)', '', 'DEMO0004321', '60000.00', '29/01/2027', '1234', S.greyleaf2.number, 'Board supplier second part (Demo)', 'pay@greyleaf.example']);
  assert.match(batch.batch.file_name, /^payments-1234-2027-01-29-\d+\.csv$/);
  assert.equal((await ok('POST', '/general-accounting/banking/payment-batches', { bank_account_id: S.bank.id, voucher_ids: [S.greyleaf2.id], value_on: day(29), client_key: key })).existing, true);
  await refused('POST', '/general-accounting/banking/payment-batches', { bank_account_id: S.bank.id, voucher_ids: [S.greyleaf2.id] }, 'acct', 409, 'GA_EXISTS');
  await refused('POST', `/general-accounting/banking/payment-batches/${batch.batch.id}/cancel`, {}, 'acct', 400, 'GA_REASON_REQUIRED');
  await ok('POST', `/general-accounting/banking/payment-batches/${batch.batch.id}/cancel`, { reason: 'The bank refused the file (Demo)' });
  const second = await ok('POST', '/general-accounting/banking/payment-batches', { bank_account_id: S.bank.id, voucher_ids: [S.greyleaf2.id], value_on: day(29) });
  assert.equal(second.batch.status, 'exported');
  assert.equal((await audits('payment_batch', 'export')).length, 2);

  const advice = await ok('GET', `/general-accounting/banking/payment-advice/${S.greyleaf.id}`, null, 'viewer');
  assert.equal(advice.amount_paise, 15000000);
  assert.equal(advice.payee, 'Greyleaf Boards Pvt Ltd (Demo)');
  assert.equal(advice.mode, 'RTGS');
  assert.equal(advice.bank_reference.reference, 'DEMO0002');
  assert.equal(advice.contact.email, 'pay@greyleaf.example');
  await refused('GET', `/general-accounting/banking/payment-advice/${S.northwind.id}`, null, 'acct', 400, 'GA_BAD_INPUT');
});

// ── Cash counts, the books' view, a statement discarded ──────────────────────────────────────────────────────────

test('a cash count against the books: even, then short (warned, never refused); a bank account is not counted', gate, async () => {
  const even = await ok('POST', '/general-accounting/banking/cash-counts', { bank_account_id: S.float.id, counted_on: day(20), denominations: { 500: 18, 100: 10 } }, 'staff');
  assert.equal(even.count.counted_paise, 1000000);
  assert.equal(even.count.difference_paise, 0);
  assert.deepEqual(even.warnings, []);
  const short = await ok('POST', '/general-accounting/banking/cash-counts', { bank_account_id: S.float.id, counted_on: day(20), denominations: { 500: 19 } }, 'staff');
  assert.equal(short.count.difference_paise, -50000);
  assert.equal(short.warnings[0].kind, 'cash_short');
  await refused('POST', '/general-accounting/banking/cash-counts', { bank_account_id: S.bank.id, denominations: { 500: 1 } }, 'acct', 400, 'GA_BAD_INPUT');
  await refused('POST', '/general-accounting/banking/cash-counts', { bank_account_id: S.float.id, denominations: { 3000: 1 } }, 'acct', 400, 'GA_BAD_INPUT');
  assert.equal((await ok('GET', `/general-accounting/banking/cash-counts?account=${S.float.id}`)).counts.length, 2);
});

test('the bank book: opening, every posted entry with its running balance, cleared from the statement or by hand, and what is on its way', gate, async () => {
  const b = await ok('GET', `/general-accounting/banking/book?account=${S.bank.id}&from=${day(1)}&to=${day(31)}`, null, 'viewer');
  assert.equal(b.opening_paise, 0);
  assert.equal(b.entries[0].voucher_id, S.capital.id);
  assert.equal(b.entries[0].cleared, true);
  assert.equal(b.entries[0].bank_on, day(1));
  const transfer = b.entries.find(e => e.voucher_id === S.transfer.id);
  assert.equal(transfer.cleared, false);
  assert.equal(b.entries[b.entries.length - 1].balance_paise, b.closing_paise);
  assert.equal(b.closing_paise, b.opening_paise + b.total_debit_paise - b.total_credit_paise);
  const inkwell = b.entries.find(e => e.voucher_id === S.inkwell.id);
  assert.equal(inkwell.cheque_no, '000102');
  const cashBook = await ok('GET', `/general-accounting/banking/book?account=${S.float.id}&to=${day(31)}`);
  assert.equal(cashBook.closing_paise, 1000000);
});

test('a statement imported by mistake is discarded with its lines, unless a line of it was ever matched', gate, async () => {
  const wrong = await ok('POST', '/general-accounting/bank-statements', { bank_account_id: S.bank.id, file_name: 'wrong-account.csv',
    lines: [{ row_no: 2, txn_date: day(28), description: 'NOT OURS', reference: null, withdrawal_paise: 0, deposit_paise: 99900, balance_paise: null }] });
  await refused('POST', `/general-accounting/bank-statements/${wrong.statement.id}/discard`, {}, 'acct', 400, 'GA_REASON_REQUIRED');
  const gone = await ok('POST', `/general-accounting/bank-statements/${wrong.statement.id}/discard`, { reason: 'Wrong account (Demo)' });
  assert.equal(gone.lines_removed, 1);
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_bank_lines WHERE statement_id = $1', [wrong.statement.id])).n, 0);
  await refused('POST', `/general-accounting/bank-statements/${S.statement.id}/discard`, { reason: 'x' }, 'acct', 409, 'GA_IN_USE');
  const again = await ok('POST', '/general-accounting/bank-statements', { bank_account_id: S.bank.id, file_name: 'right.csv',
    lines: [{ row_no: 2, txn_date: day(28), description: 'NOT OURS', reference: null, withdrawal_paise: 0, deposit_paise: 99900, balance_paise: null }] });
  assert.equal(again.statement.line_count, 1, 'once discarded, its lines can come in again');
  await ok('POST', `/general-accounting/bank-statements/${again.statement.id}/discard`, { reason: 'Test line (Demo)' });
});

test('who may: a grant on the other book sees nothing, the advisor reads and writes nothing, and a row of another book is refused', gate, async () => {
  await refused('GET', `/general-accounting/banking/book?account=${S.bank.id}`, null, 'dpOnly', 403, 'GA_FORBIDDEN');
  await refused('GET', `/general-accounting/banking/matching?account=${S.bank.id}`, null, 'plant', 403, 'GA_FORBIDDEN');
  await ok('GET', `/general-accounting/banking/matching?account=${S.bank.id}`, null, 'ca');
  await refused('POST', '/general-accounting/banking/matches/exact', { bank_account_id: S.bank.id }, 'ca', 403, 'GA_FORBIDDEN');
  await refused('POST', '/general-accounting/banking/transfers', { book_id: CI, from_account_id: S.bank.id, to_account_id: S.float.id, amount_paise: 1, transfer_on: day(20) }, 'auditor', 403, 'GA_FORBIDDEN');
  const dpBank = await ok('POST', '/general-accounting/banking/accounts', { book_id: DP, new_ledger: { name: 'DP Bank (Demo)', group_id: G[DP]['Bank Accounts'] } }, 'dpOnly');
  await refused('POST', '/general-accounting/banking/transfers', { book_id: CI, from_account_id: S.bank.id, to_account_id: dpBank.account.id, amount_paise: 1, transfer_on: day(20) }, 'acct', 409, 'GA_WRONG_BOOK');
  await refused('POST', '/general-accounting/banking/accounts', { book_id: CI, ledger_id: dpBank.account.ledger_id }, 'acct', 409, 'GA_WRONG_BOOK');
  await refused('GET', '/general-accounting/banking/book?account=999999', null, 'acct', 403, 'GA_FORBIDDEN');
  await refused('GET', '/general-accounting/banking/reconciliations/abc', null, 'acct', 404, 'GA_NOT_FOUND');
});

// ── The demo ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('the demo seed, in the DP book: the demo account and float, the sample statement matched, the charges voucher, a reconciliation with nothing left; twice makes nothing twice', gate, async () => {
  const { gaSeedBankingDemo } = await import('./ga-banking.js');
  const roles = async key => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, DP]))?.roles ?? ['accountant'];
  const actor = async (key, name) => ({ id: h.users[key].id, name, roles: await roles(key) });
  const actors = { accountant: await actor('acct', 'Test Accountant'), approver: await actor('md', 'Test MD') };
  const first = await h.db.tx((qc, oc) => gaSeedBankingDemo(qc, oc, { bookId: DP, actors }));
  assert.equal(first.recon.difference_paise, 0);
  assert.equal(first.moved_to, '2027-01', 'November 2026 is before the books, so the sample\'s days move into January 2027');
  const second = await h.db.tx((qc, oc) => gaSeedBankingDemo(qc, oc, { bookId: DP, actors }));
  assert.deepEqual(second.vouchers, first.vouchers);
  assert.equal(second.recon.id, first.recon.id);
  const count = async (sql, ...args) => (await h.db.one(sql, args)).n;
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_ledgers WHERE book_id = $1 AND name = 'Demo Bank — Current A/c ••1234'`, DP), 1);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_bank_statements WHERE book_id = $1', DP), 1);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM ga_bank_lines WHERE book_id = $1', DP), 5);
  assert.equal(await count(`SELECT COUNT(DISTINCT set_key)::int AS n FROM ga_bank_matches WHERE book_id = $1 AND status = 'active'`, DP), 3);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_bank_recons WHERE book_id = $1`, DP), 1);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_cash_counts WHERE book_id = $1`, DP), 1);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_cheque_books WHERE book_id = $1`, DP), 1);
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_cheques WHERE book_id = $1 AND status = 'pending' AND dated_on = '2027-02-15'`, DP), 1, 'the post-dated cheque, once');
  assert.equal(await count(`SELECT COUNT(*)::int AS n FROM ga_bank_beneficiaries WHERE book_id = $1`, DP), 1);
  const methods = (await h.db.q(`SELECT DISTINCT method FROM ga_bank_matches WHERE book_id = $1 ORDER BY method`, [DP])).map(r => r.method);
  assert.deepEqual(methods, ['auto', 'created']);
  const view = await ok('GET', `/general-accounting/banking/reconciliations/${first.recon.id}`, null, 'md');
  assert.equal(view.still_holds, true);
  assert.deepEqual(view.snapshot.bank_only.map(l => l.description), ['NEFT CR BLUEPEAK PHARMA DEMO UTR DEMO0003', 'INTEREST CREDIT']);
});
