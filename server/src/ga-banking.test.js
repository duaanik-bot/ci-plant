// Cash and banking, the pure half (design 2026-11-20 §8.5): what client/src/lib/general-accounting/banking.js decides — reading a bank
// statement (CSV, its columns, its dates and amounts), the fingerprint text and SHA-256, the match suggestions and a hand-picked match's
// checks, the BRS arithmetic, cheques (validity, the print layout), counting cash, the bulk-payment file and the advice links — and the
// rules this slice's server files must keep (the route shape, the migration's tables). No database: the real-database tests are
// ga-pg-banking.test.js. Every name, number and amount here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as B from '../../client/src/lib/general-accounting/banking.js';

const SAMPLE = readFileSync(new URL('../../docs/ga-samples/demo-bank-statement.csv', import.meta.url), 'utf8');
const src = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the tabs live in the path (banking/<tab>), a ?tab= link still lands, and anything else is Accounts', () => {
  assert.equal(B.gaBankingTab('/general-accounting/banking/reconciliation', new URLSearchParams()), 'reconciliation');
  assert.equal(B.gaBankingTab('/general-accounting/banking/', new URLSearchParams('tab=cheques')), 'cheques');
  assert.equal(B.gaBankingTab('/general-accounting/banking/constructor', new URLSearchParams()), 'accounts');
  assert.equal(B.gaBankingTab('/general-accounting/banking', null), 'accounts');
  assert.equal(B.gaBankingPath('book', { account: 4 }), '/general-accounting/banking/book?account=4');
  assert.deepEqual(B.GA_BANKING_TABS.map(t => t.key), ['accounts', 'book', 'transfers', 'statements', 'reconciliation', 'cheques', 'payments']);
});

test('an account keeps the last four digits only, and an IFSC has its shape', () => {
  assert.equal(B.gaLast4('50100123451234'), '1234');
  assert.equal(B.gaLast4('••1234'), '1234');
  assert.equal(B.gaLast4('12'), null);
  assert.equal(B.gaIfscProblem('DEMO0001234'), null);
  assert.equal(B.gaIfscProblem(' demo0001234 '), null);
  assert.equal(B.gaIfscProblem(''), null);
  for (const bad of ['DEMO1001234', 'DEM00001234', 'DEMO000123', 'DEMO0001234X']) assert.match(B.gaIfscProblem(bad), /IFSC is eleven characters/);
  assert.equal(B.gaAccountLabel({ ledger_name: 'Demo Bank — Current A/c', account_last4: '1234' }), 'Demo Bank — Current A/c ••1234');
  assert.equal(B.gaAccountLabel({ ledger_name: 'Demo Bank — Current A/c ••1234', account_last4: '1234' }), 'Demo Bank — Current A/c ••1234');
  assert.equal(B.gaIsHolderCash({ kind: 'cash', holder: 'Supervisor (Demo)' }), true);
  assert.equal(B.gaIsHolderCash({ kind: 'cash', holder: null }), false);
});

test('CSV: quotes, doubled quotes, delimiters and line breaks inside a quoted cell, CRLF, a byte-order mark, and the delimiter guessed', () => {
  const { rows, delimiter } = B.gaParseCsv('﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n1,,3\n');
  assert.equal(delimiter, ',');
  assert.deepEqual(rows, [['a', 'b', 'c'], ['x, y', 'say "hi"', 'two\nlines'], ['1', '', '3']]);
  assert.equal(B.gaParseCsv('a;b;c\n1;2;3').delimiter, ';');
  assert.equal(B.gaParseCsv('a\tb\n1\t2').delimiter, '\t');
  assert.deepEqual(B.gaParseCsv('').rows, []);
});

test('the sample statement reads itself: header found, five lines, the money in paise, the balances signed, the summary', () => {
  const { rows } = B.gaParseCsv(SAMPLE);
  const header = B.gaFindStatementHeader(rows);
  assert.deepEqual(header, { index: 0, mapping: { date: 0, description: 1, reference: 2, withdrawal: 3, deposit: 4, balance: 5 } });
  const read = B.gaStatementLines(rows, { mapping: header.mapping, first_row: 1 });
  assert.equal(read.problems.length, 0);
  assert.equal(read.lines.length, 5);
  assert.deepEqual(read.lines[0], { row_no: 2, txn_date: '2026-11-15', value_date: null, description: 'NEFT CR NORTHWIND REMEDIES DEMO UTR DEMO0001',
    reference: 'DEMO0001', withdrawal_paise: 0, deposit_paise: 6000000, balance_paise: 56000000 });
  assert.equal(read.lines[2].withdrawal_paise, 59000);
  assert.deepEqual(B.gaStatementSummary(read.lines), { from: '2026-11-15', to: '2026-11-20', opening_paise: 50000000, closing_paise: 46316000, count: 5 });
});

test('a bank\'s headings are recognised by role, a repeated header or a totals row is no line, and a mapping must be readable', () => {
  const hdfc = ['Date', 'Narration', 'Chq./Ref.No.', 'Value Dt', 'Withdrawal Amt.', 'Deposit Amt.', 'Closing Balance'];
  assert.deepEqual(B.gaDetectStatementColumns(hdfc), { date: 0, description: 1, reference: 2, value_date: 3, withdrawal: 4, deposit: 5, balance: 6 });
  const sbi = ['Txn Date', 'Value Date', 'Description', 'Ref No./Cheque No.', 'Debit', 'Credit', 'Balance'];
  assert.deepEqual(B.gaDetectStatementColumns(sbi), { date: 0, value_date: 1, description: 2, reference: 3, withdrawal: 4, deposit: 5, balance: 6 });
  const axis = ['Tran Date', 'CHQNO', 'PARTICULARS', 'Amount', 'DR/CR', 'BAL'];
  assert.deepEqual(B.gaDetectStatementColumns(axis), { date: 0, reference: 1, description: 2, amount: 3, drcr: 4, balance: 5 });
  assert.match(B.gaMappingProblem({ description: 1 }), /date/);
  assert.match(B.gaMappingProblem({ date: 0 }), /money/);
  assert.match(B.gaMappingProblem({ date: 0, amount: 1, deposit: 2 }), /not both/);
  assert.match(B.gaMappingProblem({ date: 0, withdrawal: 1, deposit: 1 }), /one thing only/);
  const rows = [['Account: Demo (Demo)'], ['Date', 'Particulars', 'Amount', 'Dr/Cr', 'Balance'], ['01-12-2026', 'OPENING BALANCE', '', '', '1,000.00 Cr'],
    ['02-12-2026', 'NEFT PAYMENT', '250.50', 'DR', '749.50 Cr'], ['Date', 'Particulars', 'Amount', 'Dr/Cr', 'Balance'],
    ['03-12-2026', 'CASH DEPOSIT', '100', 'CR', '849.50'], ['', 'TOTAL', '350.50', '', ''], ['04-12-2026', 'OD INTEREST', '(10)', '', '-5.00']];
  const header = B.gaFindStatementHeader(rows);
  assert.equal(header.index, 1);
  const read = B.gaStatementLines(rows, { mapping: header.mapping, first_row: 2 });
  assert.deepEqual(read.problems, [{ row_no: 8, message: 'Row 8: the Dr/Cr column says "", which is neither.' }]);
  assert.deepEqual(read.lines.map(l => [l.txn_date, l.withdrawal_paise, l.deposit_paise, l.balance_paise]),
    [['2026-12-02', 25050, 0, 74950], ['2026-12-03', 0, 10000, 84950]]);
  assert.equal(read.skipped, 3, 'the opening row, the repeated header and the totals row');
});

test('one signed Amount column: a minus or a Dr is a withdrawal, a Cr or a plain number a deposit', () => {
  const rows = [['Date', 'Description', 'Amount'], ['05/01/2027', 'A', '-1,20,000.00'], ['06/01/2027', 'B', '500 Cr'], ['07/01/2027', 'C', '75.5 Dr'], ['08/01/2027', 'D', 1234.567]];
  const read = B.gaStatementLines(rows, { mapping: { date: 0, description: 1, amount: 2 }, first_row: 1 });
  assert.deepEqual(read.lines.map(l => [l.txn_date, l.withdrawal_paise, l.deposit_paise]),
    [['2027-01-05', 12000000, 0], ['2027-01-06', 0, 50000], ['2027-01-07', 7550, 0], ['2027-01-08', 0, 123457]]);
});

test('statement dates: the formats Indian banks export, Excel dates and serials, day-first by default, month-first when the file says so', () => {
  const d = B.gaStatementDate;
  assert.equal(d('15/11/2026'), '2026-11-15');
  assert.equal(d('15-11-26'), '2026-11-15');
  assert.equal(d('15.11.2026 14:32:01'), '2026-11-15');
  assert.equal(d('2026-11-15'), '2026-11-15');
  assert.equal(d('15-Nov-2026'), '2026-11-15');
  assert.equal(d('15 NOV 26'), '2026-11-15');
  assert.equal(d('Nov 15, 2026'), '2026-11-15');
  assert.equal(d('15 September 2026'), '2026-09-15');
  assert.equal(d('20261115'), '2026-11-15');
  assert.equal(d(new Date(Date.UTC(2026, 10, 15))), '2026-11-15');
  assert.equal(d(46341), '2026-11-15');
  assert.equal(d('05/11/2026', 'MDY'), '2026-05-11');
  assert.equal(d('31/02/2026'), null);
  assert.equal(d('OPENING BALANCE'), null);
  assert.equal(B.gaGuessDateFormat(['05/11/2026', '11/25/2026']), 'MDY');
  assert.equal(B.gaGuessDateFormat(['05/11/2026', '25/11/2026']), 'DMY');
  assert.equal(B.gaGuessDateFormat(['05/11/2026']), 'DMY');
});

test('statement amounts: grouping the Indian or the Western way, signs, Cr/Dr, blanks; anything else refused, never guessed', () => {
  const a = B.gaStatementAmount;
  assert.deepEqual(a('1,23,456.78'), { paise: 12345678, sign: 0 });
  assert.deepEqual(a('123,456.7'), { paise: 12345670, sign: 0 });
  assert.deepEqual(a('₹ 590.00'), { paise: 59000, sign: 0 });
  assert.deepEqual(a('INR 590'), { paise: 59000, sign: 0 });
  assert.deepEqual(a('(250.00)'), { paise: 25000, sign: -1 });
  assert.deepEqual(a('-250'), { paise: 25000, sign: -1 });
  assert.deepEqual(a('463,160.00 Cr'), { paise: 46316000, sign: 1 });
  assert.deepEqual(a('5.00 DR.'), { paise: 500, sign: -1 });
  assert.deepEqual(a(1234.5), { paise: 123450, sign: 0 });
  for (const blank of [null, '', ' ', '-', '--', '0.00', 0]) assert.equal(a(blank), null, JSON.stringify(blank));
  for (const bad of ['12,34', '1.234', '1,2345.00', 'abc', '-5 Cr', '(5) Cr', '1e5']) assert.throws(() => a(bad, 'Row 4'), /Row 4: ".*" can't be read as an amount/, bad);
  assert.equal(B.gaDrCrSide('Dr.'), 'out');
  assert.equal(B.gaDrCrSide('C'), 'in');
  assert.equal(B.gaDrCrSide('?'), null);
});

test('a saved mapping reads the bank\'s next file with the same header, and a different export needs mapping again', () => {
  const rows = [['Demo Bank (Demo)'], ['Txn Date', 'Description', 'Ref No', 'Withdrawal', 'Deposit', 'Balance'], ['01/01/2027', 'X', '', '1.00', '', '9.00']];
  const saved = B.gaSavedMappingOf({ header: rows[1], mapping: { date: 0, description: 1, reference: 2, withdrawal: 3, deposit: 4, balance: 5 }, date_format: 'DMY' });
  assert.deepEqual(saved.header, ['txn date', 'description', 'ref no', 'withdrawal', 'deposit', 'balance']);
  const applied = B.gaApplySavedMapping(rows, saved);
  assert.equal(applied.index, 1);
  assert.equal(applied.first_row, 2);
  assert.equal(applied.date_format, 'DMY');
  assert.equal(B.gaApplySavedMapping([['Date', 'Narration', 'Amount']], saved), null);
});

test('fingerprints: the same line makes the same text, identical lines of one file differ by their place, and the hash is SHA-256', () => {
  const line = { txn_date: '2027-01-19', withdrawal_paise: 59000, deposit_paise: 0, balance_paise: null, description: 'Bank charges  nov.', reference: null };
  assert.equal(B.gaLineFingerprintText(7, line, 0), '7|2027-01-19|59000|0||BANK CHARGES NOV||0');
  assert.notEqual(B.gaLineFingerprintText(7, line, 0), B.gaLineFingerprintText(7, line, 1));
  assert.notEqual(B.gaLineFingerprintText(7, line, 0), B.gaLineFingerprintText(8, line, 0));
  for (const text of ['', 'abc', 'Demo Bank — ••1234 ₹', 'x'.repeat(1000)]) {
    assert.equal(B.gaSha256Hex(text), createHash('sha256').update(text).digest('hex'), `sha256 of ${text.slice(0, 12)}`);
  }
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.equal(B.gaSha256Hex(bytes), createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
  assert.equal(B.gaSha256Hex(bytes.buffer), createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
});

const L = (id, txn_date, { w = 0, d = 0, desc = '', ref = null, drafted = null } = {}) => ({
  id, txn_date, withdrawal_paise: w, deposit_paise: d, description: desc, reference: ref, drafted_voucher_id: drafted,
});
const E = (voucher_id, voucher_date, { dr = 0, cr = 0, ref = null, narration = '', against = '', cheque = null, line_no = 1 } = {}) => ({
  voucher_id, line_no, voucher_date, debit_paise: dr, credit_paise: cr, reference: ref, narration, against, cheque_no: cheque, number: `CI-RV-2627-${voucher_id}`,
});

test('suggestions: the same amount within three days is likely, with a reference or a cheque number exact, a reference alone up to ten days possible', () => {
  const lines = [
    L(1, '2027-01-15', { d: 6000000, desc: 'NEFT CR NORTHWIND REMEDIES DEMO UTR DEMO0001', ref: 'DEMO0001' }),
    L(2, '2027-01-18', { w: 15000000, desc: 'RTGS DR GREYLEAF', ref: 'DEMO0002' }),
    L(3, '2027-01-19', { w: 59000, desc: 'BANK CHARGES' }),
    L(4, '2027-01-20', { w: 2500000, desc: 'CHQ PAID 004512' }),
    L(5, '2027-01-28', { d: 100000, desc: 'NEFT CR UTR ABCD1234' }),
  ];
  const entries = [
    E(11, '2027-01-14', { dr: 6000000, ref: 'NEFT DEMO0001', narration: 'Part payment (Demo)' }),
    E(12, '2027-01-18', { cr: 15000000, ref: 'RTGS DEMO0002' }),
    E(13, '2027-01-17', { cr: 59000 }),
    E(14, '2027-01-18', { cr: 2500000, cheque: '004512' }),
    E(15, '2027-01-19', { dr: 100000, ref: 'ABCD1234' }),
    E(16, '2027-01-15', { dr: 6000000, narration: 'another receipt' }),
  ];
  const s = B.gaSuggestMatches(lines, entries);
  const byLine = Object.fromEntries(s.map(x => [x.bank_line_ids[0], x]));
  assert.equal(byLine[1].confidence, 'exact');
  assert.deepEqual(byLine[1].entries, [{ voucher_id: 11, line_no: 1 }], 'the reference wins over the same amount a day closer');
  assert.ok(byLine[1].reasons.some(r => /Reference DEMO0001/.test(r)));
  assert.equal(byLine[2].confidence, 'exact');
  assert.equal(byLine[3].confidence, 'likely');
  assert.deepEqual(byLine[3].reasons, ['Same amount', '2 days apart']);
  assert.equal(byLine[4].confidence, 'exact');
  assert.ok(byLine[4].reasons.includes('Cheque no. 004512'));
  assert.equal(byLine[5].confidence, 'possible', 'nine days apart, but the UTR is the voucher\'s reference');
  assert.ok(!s.some(x => x.entries.some(e => e.voucher_id === 16)), 'each entry is in one suggestion at most');
  assert.deepEqual(s.map(x => x.confidence), ['exact', 'exact', 'exact', 'likely', 'possible'], 'the best first');
});

test('suggestions: two entries make up one deposit, two lines one payment, and a voucher made from lines is their exact match', () => {
  const s1 = B.gaSuggestMatches([L(1, '2027-01-10', { d: 75000 })], [E(21, '2027-01-09', { dr: 50000 }), E(22, '2027-01-10', { dr: 25000 }), E(23, '2027-01-02', { dr: 25000 })]);
  assert.equal(s1.length, 1);
  assert.equal(s1[0].kind, 'entries');
  assert.deepEqual(s1[0].entries.map(e => e.voucher_id), [21, 22], 'within three days only');
  const s2 = B.gaSuggestMatches([L(1, '2027-01-10', { w: 30000 }), L(2, '2027-01-11', { w: 20000 })], [E(31, '2027-01-10', { cr: 50000 })]);
  assert.equal(s2[0].kind, 'lines');
  assert.deepEqual(s2[0].bank_line_ids, [1, 2]);
  const s3 = B.gaSuggestMatches([L(1, '2027-01-19', { w: 59000, drafted: 41 }), L(2, '2027-01-19', { w: 1000, drafted: 41 })], [E(41, '2027-01-19', { cr: 60000, line_no: 3 })]);
  assert.equal(s3[0].kind, 'drafted');
  assert.equal(s3[0].confidence, 'exact');
  assert.deepEqual(s3[0].entries, [{ voucher_id: 41, line_no: 3 }]);
  assert.deepEqual(B.gaSuggestMatches([L(1, '2027-01-10', { d: 100 })], [E(51, '2027-01-10', { cr: 100 })]), [], 'never across sides');
});

test('a word half the entries share is no reference (a book\'s own name), but a party\'s name that only one entry has is', () => {
  const entries = [1, 2, 3, 4].map(i => E(60 + i, '2027-01-10', { dr: 1000 * i, narration: 'Received (Demo) NORTHWIND' === '' ? '' : `Received ACME${i} (Demo)` }));
  const s = B.gaSuggestMatches([L(1, '2027-01-10', { d: 2000, desc: 'NEFT CR DEMO' })], entries);
  assert.equal(s[0].confidence, 'likely', '"DEMO" is in every entry, so it ties the line to none');
  const s2 = B.gaSuggestMatches([L(1, '2027-01-10', { d: 2000, desc: 'NEFT CR ACME2' })], entries);
  assert.equal(s2[0].confidence, 'exact');
});

test('a hand-picked match: one side each at least, never several to several, one side of the money, totals to the paisa', () => {
  const dep = L(1, '2027-01-10', { d: 75000 });
  const dep2 = L(2, '2027-01-10', { d: 25000 });
  const wd = L(3, '2027-01-10', { w: 75000 });
  const rec = E(1, '2027-01-10', { dr: 75000 });
  const rec2 = E(2, '2027-01-10', { dr: 50000 });
  const rec3 = E(3, '2027-01-10', { dr: 25000 });
  const pay = E(4, '2027-01-10', { cr: 75000 });
  assert.equal(B.gaMatchProblem([dep], [rec]), null);
  assert.equal(B.gaMatchProblem([dep], [rec2, rec3]), null);
  assert.match(B.gaMatchProblem([], [rec]), /at least one statement line/);
  assert.match(B.gaMatchProblem([dep], []), /at least one book entry/);
  assert.match(B.gaMatchProblem([dep, dep2], [rec2, rec3]), /not several to several/);
  assert.match(B.gaMatchProblem([dep, wd], [rec]), /mix of deposits and withdrawals/);
  assert.match(B.gaMatchProblem([dep], [pay]), /A deposit on the statement matches money received/);
  assert.match(B.gaMatchProblem([wd], [rec]), /A withdrawal on the statement matches money paid/);
  assert.equal(B.gaMatchProblem([dep], [rec2]), 'The statement lines come to ₹750.00 and the book entries to ₹500.00: they must agree to the paisa.');
});

test('the BRS: books, less deposits not credited, plus cheques not presented, plus credits not in the books, less debits not in the books', () => {
  const f = B.gaBrsFigures({
    book_balance_paise: 39941000, statement_balance_paise: 46316000,
    uncleared: [{ debit_paise: 0, credit_paise: 1000000 }],
    bank_only: [{ deposit_paise: 5250000, withdrawal_paise: 0 }, { deposit_paise: 125000, withdrawal_paise: 0 }],
  });
  assert.deepEqual(f, {
    book_balance_paise: 39941000, uncleared_deposits_paise: 0, uncleared_withdrawals_paise: 1000000, bank_only_deposits_paise: 5375000,
    bank_only_withdrawals_paise: 0, computed_bank_paise: 46316000, statement_balance_paise: 46316000, difference_paise: 0,
  });
  const g = B.gaBrsFigures({ book_balance_paise: 100, uncleared: [{ debit_paise: 40, credit_paise: 0 }], bank_only: [{ deposit_paise: 0, withdrawal_paise: 5 }], statement_balance_paise: 60 });
  assert.equal(g.computed_bank_paise, 55);
  assert.equal(g.difference_paise, 5);
  assert.equal(B.gaBrsFigures({ book_balance_paise: 1 }).difference_paise, null, 'no statement balance: no difference to speak of');
});

test('cheques: good for three months to the day (the month\'s last day when it has none), flagged past validity when still out', () => {
  assert.equal(B.GA_CHEQUE_VALID_MONTHS, 3);
  assert.equal(B.gaChequeValidUntil('2026-11-15'), '2027-02-15');
  assert.equal(B.gaChequeValidUntil('2026-11-30'), '2027-02-28');
  assert.equal(B.gaChequeValidUntil('2027-11-30'), '2028-02-29');
  assert.equal(B.gaChequeValidUntil('nope'), null);
  assert.equal(B.gaChequePastValidity({ status: 'issued', dated_on: '2026-08-01' }, '2026-11-02'), true);
  assert.equal(B.gaChequePastValidity({ status: 'issued', dated_on: '2026-08-01' }, '2026-11-01'), false);
  assert.equal(B.gaChequePastValidity({ status: 'issued', dated_on: '2026-08-01', cleared: true }, '2027-01-01'), false);
  assert.equal(B.gaChequePastValidity({ status: 'cancelled', dated_on: '2026-08-01' }, '2027-01-01'), false);
  assert.equal(B.gaChequeNoText(101), '000101');
  assert.equal(B.gaChequeNoText(101, 8), '00000101');
});

test('the cheque print: the CTS-2010 layout by default, an account\'s own numbers taken when they are sensible, words wrapped onto two lines', () => {
  const p = B.gaChequePrintFields({ amount_paise: 15000050, dated_on: '2027-01-18', party_name: 'Greyleaf Boards Pvt Ltd (Demo)' }, null);
  const by = Object.fromEntries(p.fields.map(f => [f.key, f]));
  assert.equal(by.date.text, '18012027');
  assert.equal(by.figures.text, '**1,50,000.50/-');
  assert.equal(by.words1.text + (by.words2.text ? ` ${by.words2.text}` : ''), 'One Lakh Fifty Thousand and Fifty Paise Only');
  assert.equal(by.payee.text, 'Greyleaf Boards Pvt Ltd (Demo)');
  assert.equal(by.ac_payee.text, 'A/c Payee');
  assert.equal(p.fits, true);
  assert.equal(p.layout.width_mm, 203);
  const own = B.gaChequeLayoutOf({ name: 'Demo Bank leaf', offset_x_mm: 2, fields: { payee: { x: 20, y: 'x' }, ac_payee: { show: false } }, font_pt: 99 });
  assert.equal(own.name, 'Demo Bank leaf');
  assert.equal(own.fields.payee.x, 20);
  assert.equal(own.fields.payee.y, 21, 'what is not a number falls back');
  assert.equal(own.font_pt, 11);
  const moved = B.gaChequePrintFields({ amount_paise: 100, dated_on: '2027-01-01', party_name: 'X' }, own);
  assert.equal(moved.fields.find(f => f.key === 'payee').x, 22, 'the offset moves every field');
  assert.equal(moved.fields.some(f => f.key === 'ac_payee'), false);
  assert.equal(B.gaChequeFigures(15000000), '**1,50,000/-');
  assert.deepEqual(B.gaWrapWords('one two three four', 9), ['one two', 'three', 'four']);
});

test('a cash count adds the notes and the loose cash, and a count that is not a whole number of pieces is refused', () => {
  assert.equal(B.gaCountTotal({ 500: 18, 100: 10 }), 1000000);
  assert.equal(B.gaCountTotal({ 2: 3, other_paise: 50 }), 650);
  assert.equal(B.gaCountTotal({}), 0);
  assert.throws(() => B.gaCountTotal({ 500: 1.5 }), /₹500 is a whole number of pieces/);
  assert.throws(() => B.gaCountTotal({ 500: -1 }), /₹500/);
  assert.throws(() => B.gaCountTotal({ other_paise: 0.5 }), /Loose cash/);
});

test('the bulk-payment file: the generic layout, headings, a line per payment, CRLF, no account numbers, no formula, quoted when it must be', () => {
  const text = B.gaPaymentFileText([
    { mode: 'NEFT', beneficiary_code: 'GREYLEAF01', beneficiary_name: 'Greyleaf Boards, Pvt Ltd (Demo)', account_last4: '4321', ifsc: 'DEMO0004321',
      amount_paise: 15000000, reference: 'CI-PV-2627-0003', remarks: '=HYPERLINK("x")', email: 'accounts@greyleaf.example' },
  ], null, { debit_last4: '1234', value_on: '2027-01-18' });
  const lines = text.split('\r\n');
  assert.equal(lines[0], 'Payment Type,Beneficiary Code,Beneficiary Name,Beneficiary Account No,IFSC,Amount,Value Date,Debit Account (last 4),Reference,Remarks,Beneficiary Email');
  assert.equal(lines[1], 'NEFT,GREYLEAF01,"Greyleaf Boards, Pvt Ltd (Demo)",,DEMO0004321,150000.00,18/01/2027,1234,CI-PV-2627-0003,"HYPERLINK(""x"")",accounts@greyleaf.example');
  assert.equal(lines[2], '');
  const own = { name: 'Demo Bank upload', delimiter: '|', header: false, date_format: 'YYYY-MM-DD', columns: [{ field: 'amount', header: 'AMT' }, { field: 'value_date', header: 'DT' }] };
  assert.equal(B.gaPaymentLayoutProblem(own), null);
  assert.equal(B.gaPaymentFileText([{ amount_paise: 5 }], own, { value_on: '2027-01-02' }), '0.05|2027-01-02\r\n');
  assert.match(B.gaPaymentLayoutProblem({ ...own, columns: [{ field: 'account_number_full', header: 'X' }] }), /Column 1 names nothing/);
  assert.match(B.gaPaymentLayoutProblem({ ...own, delimiter: ':' }), /delimiter/);
  assert.equal(B.gaPaymentLayoutOf({ name: 'broken' }), B.GA_GENERIC_PAYMENT_LAYOUT, 'a layout that does not read is the generic one');
  assert.ok(B.GA_PAYMENT_FIELDS.some(f => f.key === 'account_no' && /left blank/.test(f.label)));
});

test('the payment advice says what was paid, when, how and against what; the links are tap-to-send, never sent by the app', () => {
  const text = B.gaAdviceText({ book_name: 'Colour Impressions', payee: 'Greyleaf Boards Pvt Ltd (Demo)', amount_paise: 15000000, paid_on: '2027-01-18',
    mode: 'RTGS', instrument: 'DEMO0002', number: 'CI-PV-2627-0003', bills: [{ ref: 'GB/DEMO/2207', amount_paise: 15000000 }] });
  assert.equal(text, 'Dear Greyleaf Boards Pvt Ltd (Demo),\n\nWe have paid you ₹1,50,000.00 on 18 Jan 2027 by RTGS DEMO0002, our voucher CI-PV-2627-0003.\n'
    + 'Against: GB/DEMO/2207 ₹1,50,000.00.\n\nRegards,\nColour Impressions');
  assert.equal(B.gaWhatsAppLink('98765 43210', 'Hi there'), 'https://wa.me/919876543210?text=Hi%20there');
  assert.equal(B.gaWhatsAppLink('09876543210', 'x'), 'https://wa.me/919876543210?text=x');
  assert.equal(B.gaWhatsAppLink('', 'x'), 'https://wa.me/?text=x');
  assert.equal(B.gaMailtoLink('accounts@greyleaf.example', 'Payment advice', 'Line 1\nLine 2'),
    'mailto:accounts@greyleaf.example?subject=Payment%20advice&body=Line%201%0ALine%202');
});

// ── The slice's own files keep the module's rules ─────────────────────────────────────────────────────────────────────

test('every banking route is written at column 0, asks gaRequire before its transaction, and ends catch (e) { next(gaMapDbError(e)); }', () => {
  const routes = src('./routes/ga-banking.js');
  const blocks = routes.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(b => b.startsWith('r.'));
  assert.ok(blocks.length >= 50, `non-vacuous: ${blocks.length} routes`);
  for (const block of blocks) {
    const head = block.split('\n')[0];
    assert.match(head, /^r\.(get|post|put|delete)\('\/general-accounting\/(banking|bank-statements)[^']*', async \(req, res, next\) => \{$/, head);
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, `${head}: its catch`);
    assert.doesNotMatch(block, /next\(e\)/, `${head}: hands a raw error on`);
    assert.match(block, /await gaRequire\(req, '(view|ledger|import|reconcile|enter)', bookId\)/, `${head}: asks gaRequire`);
    const at = block.indexOf('gaRequire(');
    const opens = block.indexOf('tx(');
    if (opens >= 0) assert.ok(at < opens, `${head}: gaRequire comes before the transaction`);
    if (/^r\.get/.test(head)) assert.doesNotMatch(block, /\btx\(/, `${head}: a read opens no transaction`);
    assert.doesNotMatch(block, /scoped: 'allow'/, `${head}: banking is the whole book's`);
  }
});

test('no banking route mints a number: none calls the posting functions, so none belongs in MINTING_POSTS', () => {
  for (const file of ['./routes/ga-banking.js', './ga-banking-cheques.js']) {
    assert.doesNotMatch(src(file), /\bga(Submit|Approve|Reverse)Voucher\(|\bgaPostLocked\(|\bnextNumber\(|\bgaReverseReplace\(/, file);
  }
  const core = src('./ga-banking.js');
  const seed = core.indexOf('export async function gaSeedBankingDemo(');
  assert.ok(seed > 0);
  assert.doesNotMatch(core.slice(0, seed), /\bga(Submit|Approve)Voucher\(/, 'only the demo seed submits');
});

test('the migration: idempotent, its eight tables with RLS, revokes and the realtime ping, every date column named *_on, no whole account number', () => {
  const sql = src('../../supabase/migrations/20261120135000_ga_banking.sql');
  const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+)/g)].map(m => m[1]);
  assert.deepEqual(tables, ['ga_bank_clearances', 'ga_cheque_books', 'ga_deposit_slips', 'ga_cheques', 'ga_bank_beneficiaries', 'ga_payment_batches',
    'ga_payment_batch_items', 'ga_cash_counts']);
  for (const t of tables) {
    assert.match(sql, new RegExp(`alter table ${t} enable row level security;`), `${t}: RLS`);
    assert.match(sql, new RegExp(`'${t}'`), `${t}: realtime`);
    assert.equal((sql.match(new RegExp(`\\b${t}\\b`, 'g')) ?? []).length >= 4, true, `${t}: revoked`);
  }
  assert.doesNotMatch(sql, /\b\w+_date\s+TEXT/i, 'no *_date column: the schema test counts the Foundation\'s');
  assert.doesNotMatch(sql, /\baccount_no\b|\baccount_number\b/, 'no whole account number anywhere');
  assert.doesNotMatch(sql, /^\s*(CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX) (?!IF NOT EXISTS)/m, 'every CREATE is IF NOT EXISTS');
  assert.doesNotMatch(sql, /ADD COLUMN (?!IF NOT EXISTS)/, 'every ADD COLUMN is IF NOT EXISTS');
  assert.doesNotMatch(sql, /\bINSERT\s+INTO\b/i, 'the migration loads no data');
});

// The document inbox (S7b) hands a bank statement to Banking as banking/statements?document=<id>: the Statements tab fetches that file
// with the login's token and opens the import on it, then takes the word off the address so a reload does not open it again.
test('a statement handed over by the inbox opens the import on its file, once', () => {
  const tab = src('../../client/src/components/general-accounting/banking/StatementsTab.jsx');
  const dialog = src('../../client/src/components/general-accounting/banking/StatementImport.jsx');
  const review = src('../../client/src/components/general-accounting/intake/DocumentReview.jsx');
  assert.match(review, /shell\.open\(`banking\/statements\?document=\$\{doc\.id\}`\)/, 'the inbox links there');
  assert.match(tab, /query\.get\('document'\)/);
  assert.match(tab, /gaDocumentBlob\(handed\)/, 'the file travels with the login\'s token');
  assert.match(tab, /setDialog\(\{ kind: 'import', start: \{ name, arrayBuffer: \(\) => blob\.arrayBuffer\(\) \} \}\)/);
  assert.match(tab, /next\.delete\('document'\)/, 'and the word comes off the address');
  assert.match(tab, /<StatementImport account=\{a\} start=\{dialog\.start \?\? null\}/);
  assert.match(dialog, /export default function StatementImport\(\{ account, onClose, onDone, start = null \}\)/);
  assert.match(dialog, /if \(!start \|\| started\.current\) return;\s*started\.current = true;\s*choose\(start\);/, 'read once, as if it had been chosen');
});
