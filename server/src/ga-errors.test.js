import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { gaError, gaMapDbError, GA_SENTENCES } from './ga-errors.js';
import { gaBalanceProblem } from './ga-rules.js';

// A pg error as node-pg raises one: an Error with the SQLSTATE in `code` and the rest of what Postgres says.
const pg = fields => Object.assign(new Error(fields.message ?? 'the database said no'), fields);
const unique = constraint => pg({ code: '23505', constraint, message: `duplicate key value violates unique constraint "${constraint}"`, detail: 'Key (x)=(1) already exists.' });
const check = constraint => pg({ code: '23514', constraint, message: `new row violates check constraint "${constraint}"` });
const fkInsert = constraint => pg({ code: '23503', constraint, message: `insert or update on table "t" violates foreign key constraint "${constraint}"`, detail: 'Key (a, b)=(1, 2) is not present in table "p".' });
const fkDelete = constraint => pg({ code: '23503', constraint, message: `update or delete on table "p" violates foreign key constraint "${constraint}" on table "t"`, detail: 'Key (id, book_id)=(1, 2) is still referenced from table "t".' });
const trigger = code => pg({ code: 'P0001', detail: code, message: 'the trigger text' });
const refusal = (e, status, code) => { assert.equal(e.status, status); assert.deepEqual(e.body, { code }); assert.equal(e.message, GA_SENTENCES[code]); };

test('gaError: status and code on a standard refusal, structured detail only inside body', () => {
  const e = gaError(409, 'GA_TIE_OUT', 'The Tally figures are ₹1 out.', { problems: [{ code: 'TB_UNBALANCED' }] });
  assert.ok(e instanceof Error);
  assert.equal(e.message, 'The Tally figures are ₹1 out.');
  assert.equal(e.status, 409);
  assert.deepEqual(e.body, { code: 'GA_TIE_OUT', problems: [{ code: 'TB_UNBALANCED' }] });
  // The central handler writes { error: message, ...body } and nothing else of the error.
  assert.equal(e.code, undefined);
  assert.equal(e.problems, undefined);
  // No message of its own: the code's plain sentence. No sentence either: the code itself.
  assert.equal(gaError(403, 'GA_FORBIDDEN').message, GA_SENTENCES.GA_FORBIDDEN);
  assert.equal(gaError(500, 'GA_NOT_A_CODE').message, 'GA_NOT_A_CODE');
  assert.deepEqual(gaError(404, 'GA_NOT_FOUND').body, { code: 'GA_NOT_FOUND' });
});

// The thirteen codes the hard-stop triggers raise (spec §7.2, migration 20261027104320). They are read off the
// migration as well as listed here, so a fourteenth trigger code cannot arrive without its sentence.
const TRIGGER_CODES = [
  'GA_AUDIT_APPEND_ONLY', 'GA_BAD_DATE', 'GA_BAD_REVERSAL', 'GA_BEFORE_BOOKS', 'GA_LEDGER_INACTIVE', 'GA_NO_TRUNCATE',
  'GA_PERIOD_CLOSING', 'GA_PERIOD_LOCKED', 'GA_POSTED_IMMUTABLE', 'GA_SYSTEM_LEDGER', 'GA_TOO_FEW_LINES', 'GA_UNBALANCED',
  'GA_WRONG_BOOK',
];

test('every code a trigger raises has a plain sentence, and a trigger refusal is a 409 with that code and sentence', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('_general_accounting_core.sql'));
  assert.equal(files.length, 1);
  const sql = readFileSync(new URL(files[0], dir), 'utf8');
  const raised = [...new Set([...sql.matchAll(/detail = '(GA_[A-Z0-9_]+)'/g)].map(m => m[1]))].sort();
  assert.deepEqual(raised, TRIGGER_CODES, 'the migration raises a different set of codes: give the new one a sentence');
  for (const code of TRIGGER_CODES) {
    assert.ok(Object.hasOwn(GA_SENTENCES, code), `${code} has no sentence`);
    refusal(gaMapDbError(trigger(code)), 409, code);
  }
});

// The codes the slices' own migrations raise (design 2026-11-20 §9), read off every slice migration as well as listed here, so a new
// one cannot arrive without its sentence. Each comes out as a 409 in General Accounting's plain words, not the trigger's.
// The GST portal link's migration (design 2026-11-21) is a slice's too: its request log kept as it happened, and test kept apart from real.
const SLICE_TRIGGER_CODES = ['GA_ADJUSTMENT_FINAL', 'GA_DOCUMENT_FIXED', 'GA_LINK_MOVE', 'GA_MEMO_VOUCHER', 'GA_NOT_INTEGRATED', 'GA_RECON_COMPLETED',
  'GA_REQUEST_LOGGED', 'GA_TEST_APART'];
test('every code a slice migration raises has a plain sentence, and comes out as a 409 in those words', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => /^202611\d+_ga_[a-z_]+\.sql$/.test(f));
  assert.ok(files.length >= 12, `non-vacuous: the extensions, the slices and the GST portal link, ${files.length} files`);
  const raised = new Set(files.flatMap(f => [...readFileSync(new URL(f, dir), 'utf8').matchAll(/detail = '(GA_[A-Z0-9_]+)'/gi)].map(m => m[1])));
  const own = [...raised].filter(code => !TRIGGER_CODES.includes(code) && code !== 'GA_COMMENT_APPEND_ONLY').sort();
  assert.deepEqual(own, SLICE_TRIGGER_CODES, 'a slice raises a code this list does not know: give it a sentence');
  for (const code of SLICE_TRIGGER_CODES) {
    assert.ok(Object.hasOwn(GA_SENTENCES, code), `${code} has no sentence`);
    refusal(gaMapDbError(trigger(code)), 409, code);
  }
  // the planning slice's test reads the submit refusal for the words "memorandum voucher"
  assert.match(GA_SENTENCES.GA_MEMO_VOUCHER, /memorandum voucher/);
});

test('a trigger code with no sentence yet still goes out under its own code, in the trigger\'s words', () => {
  const e = gaMapDbError(pg({ code: 'P0001', detail: 'GA_SOMETHING_NEW', message: 'Something new was refused.' }));
  assert.equal(e.status, 409);
  assert.deepEqual(e.body, { code: 'GA_SOMETHING_NEW' });
  assert.equal(e.message, 'Something new was refused.');
});

test('unique violations map by the name of the index or constraint', () => {
  for (const [constraint, code] of [
    ['ga_vouchers_one_live_opening', 'GA_OPENING_EXISTS'],
    ['ga_vouchers_one_reversal', 'GA_ALREADY_REVERSED'],
    ['ga_vouchers_reversed_by_id_key', 'GA_ALREADY_REVERSED'],
    ['ga_vouchers_one_live_source', 'GA_SOURCE_POSTED'],
    ['ga_groups_book_name_key', 'GA_DUPLICATE_NAME'],
    ['ga_ledgers_book_name_key', 'GA_DUPLICATE_NAME'],
    ['ga_ledgers_book_code_key', 'GA_DUPLICATE_CODE'],
    ['ga_ledgers_party_key', 'GA_PARTY_LINKED'],
  ]) refusal(gaMapDbError(unique(constraint)), 409, code);
});

// The slices' unique keys (design §9): the code a form already knows, in the words of that record, naming the field where the refusal
// belongs to one; a save key used twice is the same form saved twice.
test('the slices\' unique keys map to the duplicate refusals, each in its own record\'s words, naming the field', () => {
  const named = (constraint, code, field) => {
    const e = gaMapDbError(unique(constraint));
    assert.equal(e.status, 409, constraint);
    assert.deepEqual(e.body, field ? { code, field } : { code }, constraint);
    assert.match(e.message, /^[A-Z].*\.$/, constraint);
    assert.doesNotMatch(e.message, /ga_|duplicate key|constraint/, `${constraint}: none of the database's words`);
    return e.message;
  };
  assert.match(named('ga_dimensions_book_id_code_key', 'GA_DUPLICATE_CODE', 'code'), /dimension/);
  assert.match(named('ga_dimension_values_dimension_id_code_key', 'GA_DUPLICATE_CODE', 'code'), /value of this dimension/);
  assert.match(named('ga_budgets_name_version_key', 'GA_DUPLICATE_NAME', 'name'), /budget/);
  assert.match(named('ga_tds_certificates_no_key', 'GA_EXISTS', 'certificate_no'), /certificate/);
  assert.match(named('ga_bank_accounts_ledger_id_key', 'GA_EXISTS', 'ledger_id'), /bank or cash account/);
  assert.match(named('ga_bank_beneficiaries_book_ledger_key', 'GA_EXISTS', 'ledger_id'), /bank details/);
  assert.match(named('ga_bank_clearances_live_key', 'GA_EXISTS'), /cleared/);
  assert.match(named('ga_cheques_issued_no_key', 'GA_EXISTS', 'cheque_no'), /cheque of that number/);
  assert.match(named('ga_cheques_live_voucher_key', 'GA_EXISTS'), /already has a cheque/);
  assert.match(named('ga_payment_batch_items_live_key', 'GA_EXISTS'), /payment file/);
  for (const t of ['ga_bank_statements', 'ga_bank_recons', 'ga_cheques', 'ga_deposit_slips', 'ga_payment_batches', 'ga_cash_counts']) {
    assert.equal(named(`${t}_client_key`, 'GA_DUPLICATE_KEY'), GA_SENTENCES.GA_DUPLICATE_KEY, t);
  }
  assert.match(named('ga_saved_views_name_key', 'GA_DUPLICATE_NAME', 'name'), /view/);
  assert.match(named('ga_number_series_book_year_type_key', 'GA_EXISTS'), /numbering series/);
  assert.match(named('ga_asset_categories_book_id_code_key', 'GA_DUPLICATE_CODE', 'code'), /asset category/);
  assert.match(named('ga_assets_book_id_code_key', 'GA_DUPLICATE_CODE', 'code'), /asset of this book/);
  assert.match(named('ga_asset_transfers_one_a_day', 'GA_EXISTS', 'transfer_date'), /moved on that day/);
  // the GST portal link's (design 2026-11-21): one connected login, one active IRN and e-way bill a voucher, in each mode
  assert.match(named('ga_gst_logins_one_connected', 'GA_EXISTS'), /login connected/);
  assert.match(named('ga_einvoices_one_active', 'GA_EXISTS'), /active IRN/);
  assert.match(named('ga_einvoices_irn_key', 'GA_EXISTS'), /IRN/);
  assert.match(named('ga_ewaybills_one_active', 'GA_EXISTS'), /active e-way bill/);
  assert.match(named('ga_ewaybills_no_key', 'GA_EXISTS'), /e-way bill number/);
  // GA's own invoicing (plan 2026-11-23 Task 3): one active item posting rule for a purpose, supply and rate
  assert.match(named('ga_item_ledger_rules_one', 'GA_EXISTS', 'purpose'), /rule/);
  // a unique index the slices named and nobody maps is still the one fixed 500
  assert.equal(gaMapDbError(unique('ga_saved_views_one_default')).body.code, 'GA_SERVER_ERROR');
});

// Every composite key (<id>, book_id) of the General Accounting migrations, the core's, the Foundation's and the slices', read off the files:
// written across books it is GA_WRONG_BOOK; deleted while in use, GA_IN_USE.
test('every composite book key of every General Accounting migration means another book\'s when written, in use when deleted', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => /^202611\d+_(general_accounting_core|ga_[a-z_]+)\.sql$/.test(f));
  const fks = [...new Set(files.flatMap(f => [...readFileSync(new URL(f, dir), 'utf8')
    .matchAll(/constraint ([a-z0-9_]+) foreign key \([a-z_]+, *book_id\)/gi)].map(m => m[1])))].sort();
  assert.ok(fks.length >= 45, `non-vacuous: ${fks.length} composite book keys found`);
  for (const fk of fks) {
    refusal(gaMapDbError(fkInsert(fk)), 409, 'GA_WRONG_BOOK');
    refusal(gaMapDbError(fkDelete(fk)), 409, 'GA_IN_USE');
  }
});

// The GST portal link's rows point at their request through (request_id, mode) too: a test or sandbox request never stands behind a live
// row. Written across modes it is GA_TEST_APART; deleted while in use (which the request log's guard refuses first), GA_IN_USE.
test('the link\'s mode keys mean test is kept apart from real when written, in use when deleted', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => /^202611\d+_ga_[a-z_]+\.sql$/.test(f));
  const fks = [...new Set(files.flatMap(f => [...readFileSync(new URL(f, dir), 'utf8')
    .matchAll(/constraint ([a-z0-9_]+) foreign key \([a-z_]+, *mode\)/gi)].map(m => m[1])))].sort();
  assert.deepEqual(fks, ['ga_einvoices_request_mode_fk', 'ga_ewaybills_request_mode_fk', 'ga_gst_logins_request_mode_fk']);
  for (const fk of fks) {
    refusal(gaMapDbError(fkInsert(fk)), 409, 'GA_TEST_APART');
    refusal(gaMapDbError(fkDelete(fk)), 409, 'GA_IN_USE');
  }
});

test('check violations: a line that is not one side is GA_BAD_LINE (409), a NaN total or limit is GA_BAD_AMOUNT (400)', () => {
  refusal(gaMapDbError(check('ga_voucher_lines_one_side')), 409, 'GA_BAD_LINE');
  refusal(gaMapDbError(check('ga_vouchers_total_check')), 400, 'GA_BAD_AMOUNT');
  refusal(gaMapDbError(check('ga_approval_rules_limit_not_nan')), 400, 'GA_BAD_AMOUNT');
});

test('foreign keys: a row pointing across books is GA_WRONG_BOOK, a delete that would orphan a row is GA_IN_USE', () => {
  for (const fk of ['ga_voucher_lines_ledger_book_fk', 'ga_ledgers_group_book_fk']) {
    refusal(gaMapDbError(fkInsert(fk)), 409, 'GA_WRONG_BOOK');
  }
  // ga_ledgers_group_book_fk breaks both ways: only the direction tells them apart.
  refusal(gaMapDbError(fkDelete('ga_ledgers_group_book_fk')), 409, 'GA_IN_USE');
  refusal(gaMapDbError(fkDelete('ga_voucher_lines_ledger_book_fk')), 409, 'GA_IN_USE');
  refusal(gaMapDbError(fkDelete('ga_groups_parent_id_fkey')), 409, 'GA_IN_USE');
  // The direction is also read from the detail alone, should the message be worded differently.
  refusal(gaMapDbError(pg({ code: '23503', constraint: 'whatever_fkey', message: 'x', detail: 'Key (id)=(1) is still referenced from table "t".' })), 409, 'GA_IN_USE');
});

// The central handler in app.js writes err.message to the browser. What the database says in its own words names
// columns, tables, constraints and users, so nothing it says may travel: whatever General Accounting has no word for leaves
// as one fixed 500, and the original goes along as `cause`, where the handler's console.error logs it.
const FIXED = { status: 500, body: { code: 'GA_SERVER_ERROR' }, message: GA_SENTENCES.GA_SERVER_ERROR };
const LEAKS = /group_id|ga_[a-z]|violates|constraint|password|authentication|postgres|boom|ECONNREFUSED|timeout|Cannot read|null value|duplicate key/;
const unplanned = [
  ['a plain error', new Error('boom')],
  ['a not-null violation', pg({ code: '23502', table: 'ga_ledgers', column: 'group_id', message: 'null value in column "group_id" of relation "ga_ledgers" violates not-null constraint' })],
  ['a unique violation nobody maps', unique('ga_vouchers_number_key')],
  ['another one', unique('ga_vouchers_client_key_key')],
  ['a check nobody maps', check('ga_vouchers_posted_shape')],
  ['a draft marked reversed, which the app never writes', check('ga_vouchers_reversed_only_posted')],
  ['a reversal that is not a journal, which the app never makes', check('ga_vouchers_reversal_is_journal')],
  ['a foreign key written wrong, not across books', fkInsert('ga_vouchers_period_id_fkey')],
  ['a statement timeout', pg({ code: '57014', message: 'canceling statement due to statement timeout' })],
  ['a connection fault', pg({ code: '28P01', message: 'password authentication failed for user "postgres"' })],
  ['a system error', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
  ['GA_ only counts at the start of DETAIL', pg({ code: 'P0001', detail: 'Key (x)=(GA_FOO) is not a code', message: 'not ours' })],
  ['no DETAIL at all', pg({ code: 'P0001', detail: undefined, message: 'not ours either' })],
  ['a bug in the route', new TypeError("Cannot read properties of undefined (reading 'id')")],
  ['a thrown string', 'a string'], ['a thrown number', 42], ['null', null], ['undefined', undefined],
];

test('what General Accounting has no word for leaves as one fixed 500, and none of the database\'s words go with it', () => {
  for (const [what, raw] of unplanned) {
    const e = gaMapDbError(raw);
    assert.ok(e instanceof Error, what);
    assert.equal(e.status, FIXED.status, what);
    assert.deepEqual(e.body, FIXED.body, `${what}: the body is the code and nothing else`);
    assert.equal(e.message, FIXED.message, what);
    // what the central handler writes: { error: message, ...body }, and a copy of the error's own fields
    assert.doesNotMatch(JSON.stringify({ error: e.message, ...e.body, ...e }), LEAKS, what);
    if (raw?.message) assert.ok(!e.message.includes(raw.message), what);
    assert.equal(e.cause, raw, `${what}: the original is reachable as cause`);
  }
});

test('the three leaks reproduced in review: a not-null, an unmapped unique, a connection fault', () => {
  const notNull = gaMapDbError(pg({ code: '23502', message: 'null value in column "group_id" of relation "ga_ledgers" violates not-null constraint' }));
  const unmappedUnique = gaMapDbError(unique('ga_vouchers_number_key'));
  const connection = gaMapDbError(pg({ code: '28P01', message: 'password authentication failed for user "postgres"' }));
  for (const e of [notNull, unmappedUnique, connection]) {
    assert.deepEqual([e.status, e.message, e.body], [500, GA_SENTENCES.GA_SERVER_ERROR, { code: 'GA_SERVER_ERROR' }]);
  }
  assert.match(notNull.cause.message, /group_id/);
  assert.equal(unmappedUnique.cause.constraint, 'ga_vouchers_number_key');
  assert.match(connection.cause.message, /password authentication failed/);
});

test('only an error with an HTTP error status is a business error; any other status is just a field', () => {
  for (const status of [400, 403, 404, 409, 413, 418, 500, 503, 599]) {
    const raw = Object.assign(new Error('said on purpose'), { status });
    assert.equal(gaMapDbError(raw), raw, `status ${status}`);
  }
  for (const status of ['409', NaN, Infinity, 0, 99, 200, 399, 600, 409.5, null, undefined, {}, true]) {
    const raw = Object.assign(new Error('internal detail'), { status });
    const e = gaMapDbError(raw);
    assert.notEqual(e, raw, `status ${String(status)}`);
    assert.deepEqual([e.status, e.body, e.message], [FIXED.status, FIXED.body, FIXED.message], `status ${String(status)}`);
  }
});

test('a refusal that is already one passes through untouched, and mapping twice maps once', () => {
  const mine = gaError(403, 'GA_FORBIDDEN');
  assert.equal(gaMapDbError(mine), mine);
  const once = gaMapDbError(trigger('GA_UNBALANCED'));
  assert.equal(gaMapDbError(once), once);
  const fixed = gaMapDbError(new Error('boom'));                 // the fixed 500 has a status too: it is not wrapped again
  assert.equal(gaMapDbError(fixed), fixed);
  assert.equal(fixed.cause.message, 'boom');
});

test('the original error rides along as cause, and only as cause', () => {
  for (const [what, raw] of [
    ['a mapped database refusal', unique('ga_ledgers_book_code_key')],
    ['the fixed 500', unique('ga_vouchers_number_key')],
  ]) {
    const mapped = gaMapDbError(raw);
    assert.equal(mapped.cause, raw, what);
    // not an enumerable field, as with the Error constructor's own `cause` option: nothing that copies or
    // serialises the error (a spread, JSON.stringify) can carry the database's words to a browser
    const descriptor = Object.getOwnPropertyDescriptor(mapped, 'cause');
    assert.ok(descriptor && descriptor.enumerable === false, what);
    assert.ok(!Object.keys(mapped).includes('cause'), what);
    assert.ok(!JSON.stringify({ ...mapped }).includes(raw.message), what);
  }
  // what console.error prints is the fixed sentence and, below it, the original in full
  const logged = inspect(gaMapDbError(pg({ code: '23502', message: 'null value in column "group_id" of relation "ga_ledgers" violates not-null constraint' })));
  assert.ok(logged.includes(GA_SENTENCES.GA_SERVER_ERROR), 'the log carries the fixed sentence');
  assert.match(logged, /\[cause\]: Error: null value in column "group_id"/);
});

// Read by someone whose work may just have been lost, and by a login that only wanted to look something up.
// It says that something went wrong and what to do, and claims nothing about saving or about nothing being
// changed: a read has nothing to save, and a route can fail after its transaction has committed.
test('the fixed 500 says only that something went wrong and what to do', () => {
  assert.equal(GA_SENTENCES.GA_SERVER_ERROR, 'Something went wrong in General Accounting. Please try again, and tell the MD if it keeps happening.');
  assert.doesNotMatch(GA_SENTENCES.GA_SERVER_ERROR, /sav(e|ing)|chang|nothing/i);
});

test('GA_SENTENCES: every code the briefs name has one plain sentence, and the table is frozen', () => {
  const named = [
    // the database's
    ...TRIGGER_CODES,
    'GA_OPENING_EXISTS', 'GA_ALREADY_REVERSED', 'GA_SOURCE_POSTED', 'GA_DUPLICATE_NAME', 'GA_DUPLICATE_CODE', 'GA_PARTY_LINKED',
    'GA_BAD_LINE', 'GA_BAD_AMOUNT', 'GA_IN_USE',
    // the app's, 403 / 404 / 400 / 409
    'GA_FORBIDDEN', 'GA_NOT_MAKER', 'GA_NOT_FOUND', 'GA_BAD_INPUT', 'GA_REASON_REQUIRED',
    'GA_NO_PERIOD', 'GA_SHAPE', 'GA_NOT_DRAFT', 'GA_NOT_SUBMITTED', 'GA_NOT_POSTED', 'GA_OWN_VOUCHER', 'GA_CHANGED', 'GA_EXISTS',
    'GA_BAD_TRANSITION', 'GA_LAST_ADMIN', 'GA_TIE_OUT', 'GA_DUPLICATE_KEY',
    // the Foundation's hard stop (20261120130000_ga_extensions.sql): comments are append-only
    'GA_COMMENT_APPEND_ONLY',
    // the slices' hard stops, each in its own migration (design 2026-11-20 §9)
    ...SLICE_TRIGGER_CODES,
    // the GST portal link's refusals (design 2026-11-21): off, the provider not ready, the sealing key, the GST system's refusal and its
    // silence, a send still on its way
    'GA_LINK_OFF', 'GA_GSP_NOT_READY', 'GA_GSP_KEY', 'GA_GSP_REFUSED', 'GA_GSP_FAILED', 'GA_LINK_BUSY',
    // and its returns flows' (plan Task 2): nothing sent in this mode to file, the books changed since the send, GSTR-3B's liability not set
    // off on the portal, a yes General Accounting could not keep, the mode changed while a send was being prepared
    'GA_GST_NOT_SENT', 'GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_NOT_KEPT', 'GA_LINK_MODE_CHANGED',
    // and its IRNs and e-way bills' (plan Task 4): a voucher that gets neither, a number the portal will not take, what the books do not hold
    'GA_GST_DOC_KIND', 'GA_GST_DOC_NO', 'GA_GST_DOC_MISSING',
    // and the IRN guards of the own invoicing (plan 2026-11-23 Task 14): an imported voucher, a duplicate IRN not this invoice's
    'GA_GST_DOC_IMPORTED', 'GA_IRN_NUMBER_USED',
    // and what an active IRN or e-way bill holds (plan 2026-11-23 Task 15): an address change, a Cancel and re-enter
    'GA_DOC_ACTIVE',
    // and the ERP integration next to the own entries (plan 2026-11-23 Task 16, ruling R10)
    'GA_DOUBLE_BOOKING',
    // GSTN's HSN/SAC list (design 2026-11-21 §D): GSTN's file not downloaded, a file that is not GSTN's list
    'GA_HSN_DOWNLOAD_FAILED', 'GA_HSN_BAD_FILE',
    // the one nobody planned for (ruling R20)
    'GA_SERVER_ERROR',
  ];
  assert.deepEqual(Object.keys(GA_SENTENCES).sort(), [...new Set(named)].sort());
  for (const [code, sentence] of Object.entries(GA_SENTENCES)) {
    assert.equal(typeof sentence, 'string', code);
    assert.equal(sentence, sentence.trim(), code);
    assert.match(sentence, /^[A-Z].*[.]$/, `${code}: a sentence starts with a capital and ends with a full stop`);
  }
  assert.ok(Object.isFrozen(GA_SENTENCES));
});

// One code reads one way (the Task 2 carry-forward). Where the database says a code in general terms and
// ga-rules says it in particular (the figures, the line number), the two are the same sentence.
test('a code the rules also say reads the same way in its plain form', () => {
  const line = (debit_paise, credit_paise) => ({ debit_paise, credit_paise });
  assert.equal(GA_SENTENCES.GA_TOO_FEW_LINES, gaBalanceProblem([]).message);
  const badLine = gaBalanceProblem([line(0, 0), line(0, 0)]);
  assert.equal(badLine.code, 'GA_BAD_LINE');
  assert.ok(badLine.message.endsWith('needs a debit or a credit amount, not both and not neither.'));
  assert.ok(GA_SENTENCES.GA_BAD_LINE.endsWith('needs a debit or a credit amount, not both and not neither.'));
  const unbalanced = gaBalanceProblem([line(100, 0), line(0, 90)]);
  assert.equal(unbalanced.code, 'GA_UNBALANCED');
  assert.ok(unbalanced.message.includes("don't match") && GA_SENTENCES.GA_UNBALANCED.includes("don't match"));
});
