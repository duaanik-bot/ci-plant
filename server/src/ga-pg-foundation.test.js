import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';
import pg from 'pg';
import { GA_EXT_TABLES } from '../../client/src/lib/general-accounting/tables.js';
import { gaBootPg } from './ga-pg-harness.js';
import { gaMapDbError } from './ga-errors.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

// The Foundation of the complete module against a real database (design 2026-11-20 §8.0): the extensions migration's tables and
// hard stops, scoped and expired grants, gaCreateTaxedDraft (balanced or refused, its tax rows, dimensions and their warnings,
// idempotent by save key and by source), the post hooks in the posting's own transaction, reverse and re-enter end to end, the
// active tax rules, and where an audit row came from. Opt-in, because it boots its own throwaway Postgres:
//   cd server && unset DATABASE_URL && GA_PG=1 node --test --test-concurrency=1 src/ga-pg-foundation.test.js
//
// One boot for the file: books CI and DP with the six logins of GA_TEST_USERS and the three stakeholders (staff, auditor, ca). The
// tests share the database and run in order. Every party, GSTIN and amount is invented.
//
// The post hooks are no-ops in the Foundation, so to see that they are called, and where, this file loads ga-post-hooks.js through a
// module hook (node:module register) that wraps each export: the wrapper records its arguments, reads the voucher on the very
// transaction client the posting handed it (so it sees what the posting has written and not yet committed), may be told to throw,
// and then calls the real hook. The hook is registered before anything imports the module.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

const SPY = `
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.endsWith('/server/src/ga-post-hooks.js')) return result;
  const source = String(result.source);
  if (!source.includes('export async function gaAfterPost(') || !source.includes('export async function gaAfterReverse(')) return result;
  const wrapped = source
    .replace('export async function gaAfterPost(', 'async function gaAfterPostReal(')
    .replace('export async function gaAfterReverse(', 'async function gaAfterReverseReal(') + \`
const gaHookCalls = (globalThis.gaHookCalls ??= []);
export async function gaAfterPost(qc, oc, voucher, lines, actor) {
  const seen = await oc('SELECT status, number FROM ga_vouchers WHERE id = $1', [voucher.id]);
  gaHookCalls.push({ hook: 'gaAfterPost', voucher, lines, actor, seen, args: arguments.length });
  if (globalThis.gaHookThrow) throw new Error('a hook refused the posting');
  return gaAfterPostReal(qc, oc, voucher, lines, actor);
}
export async function gaAfterReverse(qc, oc, originalId, reversal, actor) {
  const seen = await oc('SELECT reversed_by_id FROM ga_vouchers WHERE id = $1', [originalId]);
  gaHookCalls.push({ hook: 'gaAfterReverse', originalId, reversal, actor, seen, args: arguments.length });
  if (globalThis.gaHookThrow) throw new Error('a hook refused the reversal');
  return gaAfterReverseReal(qc, oc, originalId, reversal, actor);
}
globalThis.gaHookSpy = true;
\`;
  return { ...result, source: wrapped, shortCircuit: true };
}`;
if (ON) register(`data:text/javascript,${encodeURIComponent(SPY)}`);

let h;
let V, A, TR, T, AU;            // ga-vouchers, ga-access, ga-tax-rules, ga-tax, ga-audit (loaded after the spy)
let CI, DP;                     // book ids
let BANK, CASH, SALES, CGST, SGST, RENT, PURCH, CUST, VEND, TDS, PL, DP_RENT;   // ledger ids
let DEPT, PRINTING, ADMIN, RETIRED, PROJ, LINE2, DP_DEPT, DP_PRINT;             // dimension and value ids
let DOC, DP_DOC;                // document ids
let ACT;                        // actors by login key: { id, name, roles }

const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const CUST_GSTIN = gstinOf('03', 'AAAPZ1234C');       // invented, as every identity here
const VEND_GSTIN = gstinOf('06', 'AAACZ5678K');
const hooks = () => globalThis.gaHookCalls;
const tx = fn => h.db.tx(fn);
const make = (spec, who = 'acct', opts = { source: 'automation' }) => tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, spec, ACT[who], opts));
const submit = (id, who = 'acct') => tx((qc, oc) => V.gaSubmitVoucher(qc, oc, id, ACT[who]));
const approve = (id, who = 'md') => tx((qc, oc) => V.gaApproveVoucher(qc, oc, id, ACT[who]));
const reverse = (id, who, date, reason = 'entered against the wrong ledger') => tx((qc, oc) => V.gaReverseVoucher(qc, oc, id, ACT[who], { date, reason }));
const voucherOf = id => h.db.one('SELECT * FROM ga_vouchers WHERE id = $1', [id]);
const counts = async () => h.db.one(`SELECT (SELECT COUNT(*)::int FROM ga_vouchers) vouchers, (SELECT COUNT(*)::int FROM ga_voucher_lines) lines,
  (SELECT COUNT(*)::int FROM ga_voucher_taxes) taxes, (SELECT COUNT(*)::int FROM ga_audit_log) audit, (SELECT COUNT(*)::int FROM ga_links) links`);
const refusal = (status, code, field) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body?.code, code, e.message);
  if (field !== undefined) assert.equal(e.body.field, field, e.message);
  assert.ok(e.message.length > 0);
  return true;
};
// `call` starts the request only once the books have been counted, so nothing it writes can be counted before it.
async function refusedAndNothingWritten(call, status, code, field) {
  const was = await counts();
  await assert.rejects(call(), refusal(status, code, field));
  assert.deepEqual(await counts(), was, 'a refusal writes nothing');
}
const dbRefusal = detail => e => { assert.equal(e.code, 'P0001', e.message); assert.equal(e.detail, detail, e.message); return true; };

// A balanced intra-state sales invoice of ₹1,000 at 18% to an invented customer, with its GST row worked out by ga-tax.js.
const sale = (extra = {}) => {
  const gst = T.gaGstSplit({ taxable_paise: 100000, rate: 18, supplier_state: '03', place_of_supply: '03' });
  return {
    book_id: CI, voucher_type: 'sales', voucher_date: '2027-01-15', narration: 'Cartons to Northwind Remedies Pvt Ltd (Demo)', reference: 'INV-DEMO-1',
    lines: [
      { ledger_id: CUST, debit_paise: 100000 + gst.tax_paise, credit_paise: 0, bill_ref: 'INV-DEMO-1', bill_date: '2027-01-15', due_date: '2027-02-14' },
      { ledger_id: SALES, debit_paise: 0, credit_paise: 100000, dims: { [DEPT]: PRINTING } },
      { ledger_id: CGST, debit_paise: 0, credit_paise: gst.cgst_paise },
      { ledger_id: SGST, debit_paise: 0, credit_paise: gst.sgst_paise },
    ],
    taxes: [{
      line_no: 2, tax_kind: 'gst', direction: 'outward', hsn_sac: '481910', description: 'Printed cartons', taxable_value_paise: 100000, rate: 18,
      cgst_paise: gst.cgst_paise, sgst_paise: gst.sgst_paise, place_of_supply: '03', supply_type: 'b2b', party_gstin: CUST_GSTIN,
    }],
    party_ledger_id: CUST, allocation_plan: { mode: 'auto' },
    ...extra,
  };
};
// A journal of rent, tagged with a department unless told otherwise.
const rent = (amount, extra = {}) => ({
  book_id: CI, voucher_type: 'journal', voucher_date: '2027-01-20', narration: 'Rent (Demo)',
  lines: [{ ledger_id: RENT, debit_paise: amount, dims: { [DEPT]: PRINTING } }, { ledger_id: TDS, credit_paise: amount }],
  ...extra,
});

before(async () => {
  if (!ON) return;
  h = await gaBootPg('foundation', { stakeholders: true });
  V = await import('./ga-vouchers.js');
  A = await import('./ga-access.js');
  TR = await import('./ga-tax-rules.js');
  T = await import('./ga-tax.js');
  AU = await import('./ga-audit.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const groups = async book => Object.fromEntries((await h.call('GET', `/general-accounting/books/${book}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const G = await groups(CI);
  const GD = await groups(DP);
  const ledger = async (book, group, name) => {
    const r = await h.call('POST', '/general-accounting/ledgers', { book_id: book, group_id: group, name }, 'acct');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.ledger.id;
  };
  BANK = await ledger(CI, G.BankAccounts, 'Demo Bank Current A/c (Demo)');
  SALES = await ledger(CI, G.SalesAccounts, 'Sales of Cartons (Demo)');
  CGST = await ledger(CI, G.DutiesTaxes, 'Output CGST (Demo)');
  SGST = await ledger(CI, G.DutiesTaxes, 'Output SGST (Demo)');
  TDS = await ledger(CI, G.DutiesTaxes, 'TDS Payable (Demo)');
  RENT = await ledger(CI, G.IndirectExpenses, 'Rent (Demo)');
  PURCH = await ledger(CI, G.PurchaseAccounts, 'Board Purchases (Demo)');
  CUST = await ledger(CI, G.SundryDebtors, 'Northwind Remedies Pvt Ltd (Demo)');
  VEND = await ledger(CI, G.SundryCreditors, 'Greyleaf Boards Pvt Ltd (Demo)');
  DP_RENT = await ledger(DP, GD.IndirectExpenses, 'DP Rent (Demo)');
  const all = (await h.call('GET', `/general-accounting/books/${CI}/ledgers`)).body.ledgers;
  PL = all.find(l => l.name === 'Profit & Loss A/c').id;
  CASH = all.find(l => l.name === 'Cash').id;
  const roles = async key => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, CI]))?.roles ?? [];
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  ACT = {};
  for (const key of ['md', 'acct', 'appr2', 'viewer', 'staff', 'auditor', 'ca']) {
    ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles: await roles(key) };
  }
});

after(async () => { await h?.close(); });

// ── The schema ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('the Foundation\'s twenty-nine tables are there and empty, with row-level security on; the core\'s tables carry their new columns', gate, async () => {
  assert.equal(globalThis.gaHookSpy, true, 'the post hooks are loaded through the spy');
  const tables = await h.db.q(`SELECT relname, relrowsecurity FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname = ANY($1::text[])`, [GA_EXT_TABLES]);
  assert.equal(tables.length, 29);
  assert.ok(tables.every(t => t.relrowsecurity), 'RLS on everywhere');
  for (const t of GA_EXT_TABLES) assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ${t}`)).n, 0, `${t} starts empty`);
  const cols = async table => (await h.db.q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [table]))
    .map(c => c.column_name);
  for (const [table, wanted] of [
    ['ga_access', ['scope', 'expires_on', 'title']],
    ['ga_audit_log', ['source']],
    ['ga_ledgers', ['gstin', 'pan', 'state_code', 'tds_rule_key', 'credit_days', 'credit_limit', 'tags', 'default_dims', 'report_line', 'cash_flow_class', 'tax_role']],
    ['ga_voucher_lines', ['dims']],
    ['ga_vouchers', ['source_key', 'allocation_plan', 'replaces_voucher_id', 'party_ledger_id']],
  ]) {
    const have = await cols(table);
    for (const col of wanted) assert.ok(have.includes(col), `${table}.${col}`);
  }
  // what the core's tables now take: an employee sub-ledger, the stakeholders' roles, the new import purposes
  const ledgerGroup = (await h.db.one('SELECT group_id FROM ga_ledgers WHERE id = $1', [VEND])).group_id;
  await tx(async qc => {
    await qc(`INSERT INTO ga_ledgers (book_id, group_id, name, party_type, party_id) VALUES ($1, $2, 'Staff Advance (Demo)', 'employee', 4)`, [CI, ledgerGroup]);
    await qc(`INSERT INTO ga_imports (book_id, purpose, as_at) VALUES ($1, 'vouchers', '2027-01-31'), ($1, 'masters', '2027-01-31')`, [CI]);
    throw Object.assign(new Error('rollback'), { rollback: true });
  }).catch(e => { if (!e.rollback) throw e; });
  // the stakeholder grants of the harness, the advisor's titled
  const grants = await h.db.q(`SELECT u.email, a.roles, a.can_export, a.title FROM ga_access a JOIN users u ON u.id = a.user_id
     WHERE u.email IN ('staff@ga.test', 'auditor@ga.test', 'ca@ga.test') ORDER BY u.email`);
  assert.deepEqual(grants.map(g => [g.email, g.roles, g.can_export, g.title]), [
    ['auditor@ga.test', ['auditor'], false, null], ['ca@ga.test', ['advisor'], true, 'External CA'], ['staff@ga.test', ['finance_staff'], true, null],
  ]);
});

test('the dimensions and documents the rest of this file uses (made in SQL: their screens are the Planning and Collaboration slices\')', gate, async () => {
  const dim = (book, code, name, kind, required, active = true) => h.db.one(
    `INSERT INTO ga_dimensions (book_id, code, name, kind, required_on, active) VALUES ($1, $2, $3, $4, $5::text[], $6) RETURNING id`,
    [book, code, name, kind, required, active]).then(r => r.id);
  const val = (book, dimension, code, name, active = true) => h.db.one(
    'INSERT INTO ga_dimension_values (book_id, dimension_id, code, name, active) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [book, dimension, code, name, active]).then(r => r.id);
  DEPT = await dim(CI, 'DEPT', 'Department', 'department', ['expense']);
  PRINTING = await val(CI, DEPT, 'PRINTING', 'Printing');
  ADMIN = await val(CI, DEPT, 'ADMIN', 'Admin');
  RETIRED = await val(CI, DEPT, 'OLDDEPT', 'Old Department (Demo)', false);
  PROJ = await dim(CI, 'PROJ', 'Project', 'project', [], false);
  LINE2 = await val(CI, PROJ, 'LINE2', 'Line 2 expansion (Demo)');
  DP_DEPT = await dim(DP, 'DEPT', 'Department', 'department', []);
  DP_PRINT = await val(DP, DP_DEPT, 'PRINTING', 'Printing');
  const doc = book => h.db.one(
    `INSERT INTO ga_documents (book_id, kind, file_name, size_bytes, sha256, uploaded_by) VALUES ($1, 'invoice', 'inv-demo.pdf', 5, $2, 'Test')
     RETURNING id`, [book, 'a'.repeat(63) + String(book % 10)]).then(r => r.id);
  DOC = await doc(CI);
  DP_DOC = await doc(DP);
  // a value is held in its dimension's book: one written into another book is refused by the composite key
  await assert.rejects(h.db.q('INSERT INTO ga_dimension_values (book_id, dimension_id, code, name) VALUES ($1, $2, $3, $4)', [DP, DEPT, 'X', 'X']),
    e => e.constraint === 'ga_dimension_values_dimension_book_fk');
});

// ── The hard stops ─────────────────────────────────────────────────────────────────────────────────────────────────

test('a posted voucher\'s tax rows are frozen; comments are append-only; neither table can be truncated', gate, async () => {
  const draft = await make(rent(5000000, {
    taxes: [{ tax_kind: 'tds', direction: 'payable', section_code: '393(1) 2', taxable_value_paise: 5000000, rate: 10, withheld_paise: 500000,
      party_pan: 'AAAPZ1234C', deductee_kind: 'individual_huf' }],
  }), 'md');
  // while it is a draft its rows are the app's to write
  const row = (await h.db.one('SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1', [draft.id])).id;
  await h.db.q(`UPDATE ga_voucher_taxes SET description = 'rent, January' WHERE id = $1`, [row]);
  const extra = (await h.db.one(`INSERT INTO ga_voucher_taxes (voucher_id, book_id, tax_kind, direction) VALUES ($1, $2, 'tds', 'payable') RETURNING id`,
    [draft.id, CI])).id;
  await h.db.q('DELETE FROM ga_voucher_taxes WHERE id = $1', [extra]);
  // posted (the MD's journal posts at once, self-approved), they are not
  const posted = await submit(draft.id, 'md');
  assert.equal(posted.status, 'posted');
  for (const sql of [
    [`INSERT INTO ga_voucher_taxes (voucher_id, book_id, tax_kind, direction) VALUES ($1, $2, 'tds', 'payable')`, [draft.id, CI]],
    [`UPDATE ga_voucher_taxes SET withheld = 1 WHERE id = $1`, [row]],
    ['DELETE FROM ga_voucher_taxes WHERE id = $1', [row]],
  ]) await assert.rejects(tx(qc => qc(...sql)), dbRefusal('GA_POSTED_IMMUTABLE'), sql[0]);
  const mapped = await tx(qc => qc('DELETE FROM ga_voucher_taxes WHERE id = $1', [row])).catch(gaMapDbError);
  assert.deepEqual([mapped.status, mapped.body.code], [409, 'GA_POSTED_IMMUTABLE']);
  assert.equal((await h.db.one('SELECT withheld FROM ga_voucher_taxes WHERE id = $1', [row])).withheld, 5000);

  const comment = (await h.db.one(`INSERT INTO ga_comments (book_id, entity, entity_id, body, author_id, author)
     VALUES ($1, 'voucher', $2, 'Rent for January, per the lease (Demo).', $3, 'Test MD') RETURNING id`, [CI, draft.id, ACT.md.id])).id;
  await assert.rejects(tx(qc => qc(`UPDATE ga_comments SET body = 'changed' WHERE id = $1`, [comment])), dbRefusal('GA_COMMENT_APPEND_ONLY'));
  await assert.rejects(tx(qc => qc('DELETE FROM ga_comments WHERE id = $1', [comment])), dbRefusal('GA_COMMENT_APPEND_ONLY'));
  for (const table of ['ga_comments', 'ga_voucher_taxes']) await assert.rejects(tx(qc => qc(`TRUNCATE ${table}`)), dbRefusal('GA_NO_TRUNCATE'), table);
  assert.equal((await h.db.one('SELECT body FROM ga_comments WHERE id = $1', [comment])).body, 'Rent for January, per the lease (Demo).');
});

// ── gaCreateTaxedDraft ─────────────────────────────────────────────────────────────────────────────────────────────

test('gaCreateTaxedDraft: a balanced sales draft with its tax row, dimensions, party, plan, source and document, and one audit row', gate, async () => {
  const was = await counts();
  const out = await make(sale({ source_type: 'invoice', source_id: 9001, source_fingerprint: 'v1', document_ids: [DOC] }));
  assert.equal(out.existing, false);
  assert.deepEqual(out.warnings, [], 'no line here lacks a dimension it is asked for');
  assert.deepEqual([out.voucher_type, out.status, out.number, out.total_paise, out.party_ledger_id, out.source_type, out.source_id],
    ['sales', 'draft', null, 118000, CUST, 'invoice', 9001]);
  assert.deepEqual(out.allocation_plan, { mode: 'auto' });
  assert.ok(!('source_fingerprint' in out), 'the fingerprint is the system\'s own');
  assert.equal((await voucherOf(out.id)).source_fingerprint, 'v1');
  // the lines, with their dims and bill details
  const view = (await h.call('GET', `/general-accounting/vouchers/${out.id}`, null, 'acct')).body;
  assert.deepEqual(view.lines.map(l => [l.ledger_id, l.debit_paise, l.credit_paise, l.dims]),
    [[CUST, 118000, 0, {}], [SALES, 0, 100000, { [DEPT]: PRINTING }], [CGST, 0, 9000, {}], [SGST, 0, 9000, {}]]);
  assert.equal(view.lines[0].bill_ref, 'INV-DEMO-1');
  // the tax row: paise in, NUMERIC kept, paise out
  const kept = await h.db.one('SELECT taxable_value::text, rate::text, cgst::text, sgst::text, igst::text, party_gstin, place_of_supply FROM ga_voucher_taxes WHERE voucher_id = $1', [out.id]);
  assert.deepEqual(kept, { taxable_value: '1000.00', rate: '18.0000', cgst: '90.00', sgst: '90.00', igst: '0.00', party_gstin: CUST_GSTIN, place_of_supply: '03' });
  assert.equal(view.taxes.length, 1);
  assert.deepEqual([view.taxes[0].line_no, view.taxes[0].taxable_value_paise, view.taxes[0].cgst_paise, view.taxes[0].rate, view.taxes[0].itc_eligibility],
    [2, 100000, 9000, 18, 'not_applicable']);
  // the document, linked to the voucher
  assert.deepEqual(await h.db.q(`SELECT document_id, entity, entity_id, linked_by FROM ga_links WHERE entity_id = $1`, [out.id]),
    [{ document_id: DOC, entity: 'voucher', entity_id: out.id, linked_by: 'Test Accountant' }]);
  // ONE audit row, `create`, from the automation, with the tax rows and documents
  const audit = await h.db.q(`SELECT action, source, user_id, after FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1`, [out.id]);
  assert.equal(audit.length, 1);
  assert.deepEqual([audit[0].action, audit[0].source, audit[0].user_id], ['create', 'automation', ACT.acct.id]);
  assert.equal(audit[0].after.taxes[0].cgst_paise, 9000);
  assert.deepEqual(audit[0].after.document_ids, [DOC]);
  assert.deepEqual(audit[0].after.lines[1].dims, { [DEPT]: PRINTING });
  assert.deepEqual(await counts(), { vouchers: was.vouchers + 1, lines: was.lines + 4, taxes: was.taxes + 1, audit: was.audit + 1, links: was.links + 1 });
});

test('gaCreateTaxedDraft: unbalanced or short is refused with the vouchers\' own sentences, and so is anything not of this book; nothing is written', gate, async () => {
  const lines = sale().lines;
  await refusedAndNothingWritten(() => make(sale({ lines: [lines[0], lines[1]] })), 409, 'GA_UNBALANCED');
  await assert.rejects(make(sale({ lines: [lines[0], lines[1]] })), e => /^Debits ₹1,180\.00 and credits ₹1,000\.00 don't match — difference ₹180\.00\.$/.test(e.message));
  await refusedAndNothingWritten(() => make(sale({ lines: [lines[0]] })), 409, 'GA_TOO_FEW_LINES');
  await refusedAndNothingWritten(() => make(sale({ lines: [] })), 409, 'GA_TOO_FEW_LINES');
  await refusedAndNothingWritten(() => make(sale({ voucher_type: 'opening' })), 400, 'GA_BAD_INPUT', 'voucher_type');
  await refusedAndNothingWritten(() => make(sale({ voucher_type: 'invoice' })), 400, 'GA_BAD_INPUT', 'voucher_type');
  await refusedAndNothingWritten(() => make(sale({ lines: [...lines.slice(0, 3), { ledger_id: DP_RENT, credit_paise: 9000 }] })), 409, 'GA_WRONG_BOOK');
  await refusedAndNothingWritten(() => make(sale({ party_ledger_id: DP_RENT })), 409, 'GA_WRONG_BOOK', 'party_ledger_id');
  await refusedAndNothingWritten(() => make(sale({ document_ids: [DOC, DP_DOC] })), 409, 'GA_WRONG_BOOK', 'document_ids');
  await refusedAndNothingWritten(() => make(sale({ taxes: [{ ...sale().taxes[0], line_no: 5 }] })), 400, 'GA_BAD_INPUT', 'taxes[0].line_no');
  await refusedAndNothingWritten(() => make(sale({ taxes: [{ ...sale().taxes[0], party_gstin: `${CUST_GSTIN.slice(0, 14)}0` }] })), 400, 'GA_BAD_INPUT', 'taxes[0].party_gstin');
  await refusedAndNothingWritten(() => make(sale({ source_id: 5 })), 400, 'GA_BAD_INPUT', 'source_type');
  await refusedAndNothingWritten(() => make(sale({ allocation_plan: { mode: 'pick', bills: [] } })), 400, 'GA_BAD_INPUT', 'allocation_plan');
  const dpRule = (await h.db.one(`INSERT INTO ga_tax_rules (book_id, area, rule_key, title, applicability, effective_from)
     VALUES ($1, 'gst_rate', 'IN.GST.RATE.DEMO', 'Cartons (Demo)', 'demo', '2025-09-22') RETURNING id`, [DP])).id;
  await refusedAndNothingWritten(() => make(sale({ taxes: [{ ...sale().taxes[0], rule_id: dpRule }] })), 409, 'GA_WRONG_BOOK', 'taxes[0].rule_id');
  // a system-only ledger takes an ERP posting and nothing typed, as the posting check says
  const toPl = { ...rent(100), lines: [{ ledger_id: PL, debit_paise: 100 }, { ledger_id: TDS, credit_paise: 100 }] };
  await refusedAndNothingWritten(() => make(toPl), 409, 'GA_SYSTEM_LEDGER');
  const fromErp = await make({ ...toPl, source_type: 'hr.run', source_id: 77 });
  assert.equal(fromErp.status, 'draft');
  await tx((qc, oc) => V.gaDiscardDraft(qc, oc, fromErp.id, ACT.acct));
});

test('dimensions: this book\'s, switched on, a value of its own dimension; a missing one that is asked for is a warning, never a refusal', gate, async () => {
  const tag = dims => rent(100, { lines: [{ ledger_id: RENT, debit_paise: 100, dims }, { ledger_id: TDS, credit_paise: 100 }] });
  await refusedAndNothingWritten(() => make(tag({ 999999: PRINTING })), 409, 'GA_WRONG_BOOK', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [DP_DEPT]: DP_PRINT })), 409, 'GA_WRONG_BOOK', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [DEPT]: DP_PRINT })), 409, 'GA_WRONG_BOOK', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [DEPT]: LINE2 })), 400, 'GA_BAD_INPUT', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [DEPT]: RETIRED })), 400, 'GA_BAD_INPUT', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [PROJ]: LINE2 })), 400, 'GA_BAD_INPUT', 'lines[0].dims');
  await refusedAndNothingWritten(() => make(tag({ [DEPT]: 'printing' })), 400, 'GA_BAD_INPUT', 'lines[0].dims');
  // the expense line without a department is saved, and the answer says what it lacks
  const bare = await make(tag({}));
  assert.equal(bare.status, 'draft');
  assert.deepEqual(bare.warnings, [{
    line_no: 1, ledger_id: RENT, dimension_id: DEPT, kind: 'dimension_missing',
    message: 'Line 1 (Rent (Demo)) has no Department. Department is asked for on expense lines.',
  }]);
  // through the typed-voucher routes too: the save, the edit that mends it, and the view
  const body = { ...tag({}), client_key: randomUUID() };
  const saved = await h.call('POST', '/general-accounting/vouchers', body, 'acct');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.voucher.warnings.map(w => [w.line_no, w.dimension_id]), [[1, DEPT]]);
  const again = await h.call('POST', '/general-accounting/vouchers', body, 'acct');
  assert.deepEqual([again.body.voucher.id, again.body.voucher.warnings.length], [saved.body.voucher.id, 1], 'a replayed save is told the same');
  const mended = await h.call('PUT', `/general-accounting/vouchers/${saved.body.voucher.id}`, { lines: tag({ [DEPT]: ADMIN }).lines }, 'acct');
  assert.deepEqual(mended.body.voucher.warnings, []);
  const kept = await h.call('PUT', `/general-accounting/vouchers/${saved.body.voucher.id}`, { narration: 'Rent (Demo), mended' }, 'acct');
  assert.deepEqual(kept.body.voucher.warnings, [], 'an edit without lines is told about the lines as they stand');
  assert.deepEqual((await h.call('GET', `/general-accounting/vouchers/${saved.body.voucher.id}`, null, 'acct')).body.lines[0].dims, { [DEPT]: ADMIN });
  const refused = await h.call('POST', '/general-accounting/vouchers', { ...tag({ [DEPT]: RETIRED }), client_key: randomUUID() }, 'acct');
  assert.deepEqual([refused.status, refused.body.code, refused.body.field], [400, 'GA_BAD_INPUT', 'lines[0].dims']);
  // the day book narrowed to a department's vouchers
  const ids = async query => (await h.call('GET', `/general-accounting/vouchers?book=${CI}&view=drafts${query}`, null, 'acct')).body.vouchers.map(x => x.id);
  assert.ok((await ids(`&dim=${DEPT}:${ADMIN}`)).includes(saved.body.voucher.id));
  assert.ok(!(await ids(`&dim=${DEPT}:${PRINTING}`)).includes(saved.body.voucher.id));
  assert.ok(!(await ids(`&dim=${DEPT}:${ADMIN}`)).includes(bare.id), 'an untagged voucher is not a department\'s');
  assert.deepEqual(await ids(`&dim=${DEPT}:${ADMIN}&dim=${DEPT}:${PRINTING}`), [], 'two filters must both hold');
  for (const bad of ['x', `${DEPT}`, `${DEPT}:`, `:${ADMIN}`, `${DEPT}:${ADMIN}:1`]) {
    const r = await h.call('GET', `/general-accounting/vouchers?book=${CI}&dim=${bad}`, null, 'acct');
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, 'GA_BAD_INPUT', 'dim'], bad);
  }
});

// Two transactions that make a draft for one source at the same moment, each on a raw client of its own.
async function openClient() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const qc = async (text, params = []) => (await client.query(text, params)).rows;
  const oc = async (text, params = []) => (await qc(text, params))[0] ?? null;
  const pid = (await oc('SELECT pg_backend_pid() AS pid')).pid;
  return { client, qc, oc, pid };
}
async function waitOf(pid) {
  for (let i = 0; i < 200; i++) {
    const row = await h.db.one('SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (row?.wait_event_type === 'Lock') return row.wait_event;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return null;
}

test('idempotent: the same save key, or the same source, answers the voucher as it is with existing: true, and writes nothing', gate, async () => {
  const key = randomUUID();
  const first = await make(rent(300, { client_key: key }));
  const was = await counts();
  const again = await make(rent(300, { client_key: key, narration: 'a retry may say anything' }));
  assert.deepEqual([again.id, again.existing, again.narration], [first.id, true, 'Rent (Demo)']);
  assert.deepEqual(await counts(), was);
  await assert.rejects(make(rent(300, { client_key: key }), 'md'), refusal(409, 'GA_DUPLICATE_KEY'), 'another login\'s key');
  // by source: the sales draft of invoice 9001 is found as a draft, and again once it has posted
  const live = await h.db.one(`SELECT id FROM ga_vouchers WHERE source_type = 'invoice' AND source_id = 9001`);
  const found = await make(sale({ source_type: 'invoice', source_id: 9001, narration: 'run again' }));
  assert.deepEqual([found.id, found.existing, found.status], [live.id, true, 'draft']);
  assert.deepEqual(await counts(), was);
  // a text key (a Tally GUID), once per book
  const guid = `tally-${randomUUID()}`;
  const byKey = await make(rent(400, { source_type: 'tally', source_key: guid }));
  assert.equal((await make(rent(400, { source_type: 'tally', source_key: guid }))).id, byKey.id);
  assert.notEqual((await make(rent(400, { source_type: 'tally', source_key: `${guid}-2` }))).id, byKey.id);
  // two runs at the same moment: the second waits at the source's lock, then finds the first one's draft
  const a = await openClient();
  const b = await openClient();
  try {
    const spec = rent(500, { source_type: 'hr.run', source_id: 4242 });
    await a.qc('BEGIN');
    await b.qc('BEGIN');
    const one = await V.gaCreateTaxedDraft(a.qc, a.oc, spec, ACT.acct, { source: 'automation' });
    const twoP = V.gaCreateTaxedDraft(b.qc, b.oc, spec, ACT.acct, { source: 'automation' });
    assert.equal(await waitOf(b.pid), 'advisory', 'the second waits at the source\'s lock, holding nothing');
    await a.qc('COMMIT');
    const two = await twoP;
    await b.qc('COMMIT');
    assert.deepEqual([one.existing, two.existing, two.id], [false, true, one.id]);
    assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE source_type = 'hr.run' AND source_id = 4242`)).n, 1);
  } finally {
    await a.client.end();
    await b.client.end();
  }
});

// ── The app-made types post through the normal path, and the post hooks run in its transaction ─────────────────────

test('every app-made type posts by the normal path: sales, purchase, receipt, payment and contra at once; credit and debit notes by an Approver', gate, async () => {
  globalThis.gaHookCalls.length = 0;
  const invoice = (await h.db.one(`SELECT id FROM ga_vouchers WHERE source_type = 'invoice' AND source_id = 9001`)).id;
  const posted = { sales: await submit(invoice) };
  const mk = async (type, lines, taxes) => (await make({ book_id: CI, voucher_type: type, voucher_date: '2027-01-25', narration: `${type} (Demo)`, lines, taxes })).id;
  posted.purchase = await submit(await mk('purchase', [{ ledger_id: PURCH, debit_paise: 236000 }, { ledger_id: VEND, credit_paise: 236000 }],
    [{ tax_kind: 'gst', direction: 'inward', taxable_value_paise: 200000, rate: 18, igst_paise: 36000, place_of_supply: '03', party_gstin: VEND_GSTIN,
      itc_eligibility: 'eligible' }]));
  posted.receipt = await submit(await mk('receipt', [{ ledger_id: BANK, debit_paise: 50000 }, { ledger_id: CUST, credit_paise: 50000 }]));
  posted.payment = await submit(await mk('payment', [{ ledger_id: VEND, debit_paise: 30000 }, { ledger_id: BANK, credit_paise: 30000 }]));
  posted.contra = await submit(await mk('contra', [{ ledger_id: CASH, debit_paise: 1000 }, { ledger_id: BANK, credit_paise: 1000 }]));
  const cn = await submit(await mk('credit_note', [{ ledger_id: SALES, debit_paise: 10000, dims: { [DEPT]: PRINTING } }, { ledger_id: CUST, credit_paise: 10000 }]));
  const dn = await submit(await mk('debit_note', [{ ledger_id: VEND, debit_paise: 5000 }, { ledger_id: PURCH, credit_paise: 5000 }]));
  assert.deepEqual([cn.status, dn.status], ['submitted', 'submitted'], 'the notes wait for an Approver under the default rules');
  posted.credit_note = await approve(cn.id);
  posted.debit_note = await approve(dn.id);
  for (const [type, v] of Object.entries(posted)) {
    assert.equal(v.status, 'posted', type);
    const code = { sales: 'SV', purchase: 'PU', receipt: 'RV', payment: 'PV', contra: 'CV', credit_note: 'CN', debit_note: 'DN' }[type];
    assert.match(v.number, new RegExp(`^CI-${code}-2627-\\d{4}$`), type);
  }
  // the hooks: one gaAfterPost per posting, inside it (the posting is seen, uncommitted, on its own client), none for anything else
  const calls = hooks();
  assert.deepEqual(calls.map(c => c.hook), Array(7).fill('gaAfterPost'));
  assert.deepEqual(calls.map(c => c.voucher.id).sort((x, y) => x - y), Object.values(posted).map(v => v.id).sort((x, y) => x - y));
  for (const c of calls) {
    assert.equal(c.args, 5);
    assert.deepEqual([c.voucher.status, c.seen.status, c.seen.number], ['posted', 'posted', c.voucher.number]);
    assert.ok(c.lines.length >= 2 && c.lines.every(l => 'dims' in l && 'debit_paise' in l));
  }
  const sales = calls.find(c => c.voucher.id === posted.sales.id);
  assert.deepEqual([sales.voucher.party_ledger_id, sales.voucher.allocation_plan, sales.actor.id], [CUST, { mode: 'auto' }, ACT.acct.id]);
  assert.equal(calls.find(c => c.voucher.id === posted.credit_note.id).actor.id, ACT.md.id, 'an approved entry posts in its Approver\'s name');
  // and once posted, its tax rows are frozen with it
  await assert.rejects(tx(qc => qc('UPDATE ga_voucher_taxes SET rate = 12 WHERE voucher_id = $1', [posted.sales.id])), dbRefusal('GA_POSTED_IMMUTABLE'));
  // the source is now live in the books, and a third run still finds it
  assert.equal((await make(sale({ source_type: 'invoice', source_id: 9001 }))).existing, true);
});

test('a reversal calls gaAfterReverse, never gaAfterPost; a waiting one calls nothing until it is approved; a hook that throws refuses the posting', gate, async () => {
  globalThis.gaHookCalls.length = 0;
  const entry = await submit((await make(rent(700), 'md')).id, 'md');
  assert.deepEqual(hooks().map(c => c.hook), ['gaAfterPost']);
  hooks().length = 0;
  const reversal = await reverse(entry.id, 'md', '2027-01-21');
  assert.equal(reversal.status, 'posted');
  assert.deepEqual(hooks().map(c => [c.hook, c.originalId, c.reversal.id, c.reversal.reversal_of_id, c.seen.reversed_by_id, c.args]),
    [['gaAfterReverse', entry.id, reversal.id, entry.id, reversal.id, 5]], 'the original is already marked reversed, inside the transaction');
  // the accountant's reversal waits for an Approver, and the hook waits with it
  hooks().length = 0;
  const other = await submit((await make(rent(800), 'md')).id, 'md');
  hooks().length = 0;
  const waiting = await reverse(other.id, 'acct', '2027-01-22');
  assert.equal(waiting.status, 'submitted');
  assert.deepEqual(hooks(), []);
  await approve(waiting.id, 'md');
  assert.deepEqual(hooks().map(c => [c.hook, c.originalId, c.actor.id]), [['gaAfterReverse', other.id, ACT.md.id]]);
  // a hook that throws: the whole posting rolls back, the number included
  const draft = await make(rent(900), 'md');
  const before = await h.db.one(`SELECT MAX(number) AS n FROM ga_vouchers WHERE number LIKE 'CI-JV-2627-%'`);
  globalThis.gaHookThrow = true;
  try {
    await assert.rejects(submit(draft.id, 'md'), /a hook refused the posting/);
  } finally { globalThis.gaHookThrow = false; }
  const still = await voucherOf(draft.id);
  assert.deepEqual([still.status, still.number], ['draft', null]);
  assert.deepEqual(await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 ORDER BY id`, [draft.id]), [{ action: 'create' }]);
  const now = await submit(draft.id, 'md');
  assert.equal(now.number, `CI-JV-2627-${String(Number(before.n.slice(-4)) + 1).padStart(4, '0')}`, 'the number the refused posting would have had');
});

// ── Who may: scoped and expired grants ─────────────────────────────────────────────────────────────────────────────

test('a grant limited to a department sees only that department\'s vouchers, does nothing with them, and is refused everything else', gate, async () => {
  const { gaForgetAccess } = A;
  const inScope = await make(rent(1100, { narration: 'Printing (Demo)' }), 'acct');
  const outOfScope = await make(rent(1200, { narration: 'Admin (Demo)', lines: [{ ledger_id: RENT, debit_paise: 1200, dims: { [DEPT]: ADMIN } }, { ledger_id: TDS, credit_paise: 1200 }] }), 'acct');
  const untagged = await make(rent(1300, { narration: 'Untagged (Demo)', lines: [{ ledger_id: RENT, debit_paise: 1300 }, { ledger_id: TDS, credit_paise: 1300 }] }), 'acct');
  const grant = (await h.db.one(`INSERT INTO ga_access (user_id, book_id, roles, scope, granted_by)
     VALUES ($1, $2, '{department_head}', $3::jsonb, 'test') RETURNING id`, [h.users.plant.id, CI, JSON.stringify({ dimension_values: [PRINTING] })])).id;
  gaForgetAccess();
  try {
    const ids = async query => {
      const r = await h.call('GET', `/general-accounting/vouchers${query}`, null, 'plant');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.vouchers.map(x => x.id);
    };
    for (const query of [`?book=${CI}`, '', `?book=${CI}&from=2027-01-01&to=2027-03-31`]) {
      const seen = await ids(query);
      assert.ok(seen.includes(inScope.id), `${query}: the department's own`);
      assert.ok(!seen.includes(outOfScope.id) && !seen.includes(untagged.id), `${query}: nothing else`);
    }
    assert.equal((await h.call('GET', `/general-accounting/vouchers?book=${CI}&count=1`, null, 'plant')).body.count, (await ids(`?book=${CI}`)).length);
    assert.deepEqual(await ids(`?book=${CI}&view=approvals`), [], 'it approves nothing');
    const open = await h.call('GET', `/general-accounting/vouchers/${inScope.id}`, null, 'plant');
    assert.equal(open.status, 200);
    assert.ok(Object.values(open.body.can).every(v => v === false), 'and may do nothing with it');
    for (const id of [outOfScope.id, untagged.id]) {
      const r = await h.call('GET', `/general-accounting/vouchers/${id}`, null, 'plant');
      assert.deepEqual([r.status, r.body.code], [404, 'GA_NOT_FOUND'], 'one outside its scope is not there, as far as it can tell');
    }
    // the routes that answer for the whole book refuse it, in a sentence that says why
    for (const url of [`/general-accounting/books/${CI}/ledgers`, `/general-accounting/reports/trial-balance?book=${CI}&to=2027-01-31`,
      `/general-accounting/activity?book=${CI}`, `/general-accounting/approval-rules?book=${CI}`]) {
      const r = await h.call('GET', url, null, 'plant');
      assert.deepEqual([r.status, r.body.code], [403, 'GA_FORBIDDEN'], url);
      assert.match(r.body.error, /limited to some departments/, url);
    }
    assert.deepEqual((await h.call('GET', '/general-accounting/activity', null, 'plant')).status, 403, 'nor does the log across books take it');
    assert.deepEqual((await h.call('GET', '/general-accounting/me', null, 'plant')).body.books.map(b => b.code), ['CI'], 'it is a grant all the same');
    // an accountant's grant with the same limit: it reads the same, and every write refuses it
    await h.db.q(`UPDATE ga_access SET roles = '{accountant}' WHERE id = $1`, [grant]);
    gaForgetAccess();
    const write = await h.call('POST', '/general-accounting/vouchers', { ...rent(10), client_key: randomUUID() }, 'plant');
    assert.deepEqual([write.status, write.body.code], [403, 'GA_FORBIDDEN']);
    assert.match(write.body.error, /limited to some departments/);
    const act = await h.call('POST', `/general-accounting/vouchers/${inScope.id}/discard`, null, 'plant');
    assert.deepEqual([act.status, act.body.code], [404, 'GA_NOT_FOUND']);
    assert.ok(Object.values((await h.call('GET', `/general-accounting/vouchers/${inScope.id}`, null, 'plant')).body.can).every(v => v === false));
    // the access helpers, asked directly
    const req = { user: { id: h.users.plant.id } };
    await assert.rejects(A.gaRequire(req, 'view', CI), e => e.status === 403 && /limited to some departments/.test(e.message));
    const allowed = await A.gaRequire(req, 'view', CI, { scoped: 'allow' });
    assert.deepEqual(allowed.scope, { dimension_values: [PRINTING] });
    assert.deepEqual(await A.gaBookIdsFor(req, 'view'), []);
    assert.deepEqual(await A.gaBookIdsFor(req, 'view', { scoped: 'allow' }), [CI]);
    await assert.rejects(A.gaRequire(req, 'view', CI, { scoped: 'sometimes' }), /scoped is 'refuse' or 'allow'/);
    // a scoped approver is told of nothing it could not approve
    await h.db.q(`UPDATE ga_access SET roles = '{approver}' WHERE id = $1`, [grant]);
    assert.ok(!(await tx(qc => A.gaApproverIds(CI, qc))).includes(h.users.plant.id));
  } finally {
    await h.db.q('DELETE FROM ga_access WHERE id = $1', [grant]);
    gaForgetAccess();
  }
});

test('an expired grant is no grant: not read, not told; a grant holds through its last day', gate, async () => {
  const day = (await import('./plant-calendar.js')).plantDateStr;
  const grant = (await h.db.one(`INSERT INTO ga_access (user_id, book_id, roles, granted_by) VALUES ($1, $2, '{owner}', 'test') RETURNING id`,
    [h.users.plant.id, CI])).id;
  const setExpiry = async date => { await h.db.q('UPDATE ga_access SET expires_on = $2 WHERE id = $1', [grant, date]); A.gaForgetAccess(); };
  const books = async () => (await h.call('GET', '/general-accounting/me', null, 'plant')).body.books.map(b => b.code);
  const ledgers = async () => (await h.call('GET', `/general-accounting/books/${CI}/ledgers`, null, 'plant')).status;
  try {
    for (const [date, held] of [[null, true], [day(new Date(), 1), true], [day(), true], [day(new Date(), -1), false], ['2020-01-01', false]]) {
      await setExpiry(date);
      assert.deepEqual([await books(), await ledgers()], held ? [['CI'], 200] : [[], 403], `expires ${date}`);
      assert.equal((await tx(qc => A.gaApproverIds(CI, qc))).includes(h.users.plant.id), held, `an owner approves while held (${date})`);
      assert.equal((await A.gaAccessOf(h.users.plant.id)).has(CI), held);
    }
  } finally {
    await h.db.q('DELETE FROM ga_access WHERE id = $1', [grant]);
    A.gaForgetAccess();
  }
});

// ── Reverse and re-enter ───────────────────────────────────────────────────────────────────────────────────────────

test('reverse and re-enter: the entry is reversed, and a draft copy names it, with every line, dimension, tax row, party, plan, source and document', gate, async () => {
  globalThis.gaHookCalls.length = 0;
  const orig = await h.db.one(`SELECT id, number FROM ga_vouchers WHERE source_type = 'invoice' AND source_id = 9001`);
  const r = await h.call('POST', `/general-accounting/vouchers/${orig.id}/reverse-replace`, { date: '2027-02-05', reason: 'Wrong rate on the invoice' }, 'md');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { voucher: reversal, replacement: copy } = r.body;
  // the reversal: the normal one, posted at once for an Approver, the original marked
  assert.deepEqual([reversal.status, reversal.reversal_of_id, reversal.voucher_type], ['posted', orig.id, 'journal']);
  assert.match(reversal.narration, new RegExp(`^Reversal of ${orig.number} — Wrong rate on the invoice$`));
  assert.equal((await voucherOf(orig.id)).reversed_by_id, reversal.id);
  const revLines = await h.db.q('SELECT ledger_id, debit::text, credit::text, dims FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [reversal.id]);
  assert.deepEqual(revLines[1], { ledger_id: SALES, debit: '1000.00', credit: '0.00', dims: { [DEPT]: PRINTING } }, 'the reversal keeps the dimensions');
  // the copy: a draft of the same entry, in the asker's name, naming what it replaces
  assert.deepEqual([copy.status, copy.voucher_type, copy.voucher_date, copy.replaces_voucher_id, copy.created_by_id, copy.existing],
    ['draft', 'sales', '2027-01-15', orig.id, ACT.md.id, false]);
  assert.deepEqual([copy.party_ledger_id, copy.allocation_plan, copy.source_type, copy.source_id, copy.reference], [CUST, { mode: 'auto' }, 'invoice', 9001, 'INV-DEMO-1']);
  const line = id => h.db.q('SELECT ledger_id, debit::text, credit::text, narration, bill_ref, bill_date, due_date, dims FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [id]);
  assert.deepEqual(await line(copy.id), await line(orig.id), 'every line, its bill details and its dimensions');
  const tax = id => h.db.q(`SELECT line_no, tax_kind, direction, hsn_sac, description, taxable_value::text, rate::text, cgst::text, sgst::text, igst::text,
      place_of_supply, supply_type, party_gstin, itc_eligibility FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [id]);
  assert.deepEqual(await tax(copy.id), await tax(orig.id), 'every tax row');
  assert.deepEqual((await h.db.q(`SELECT document_id FROM ga_links WHERE entity = 'voucher' AND entity_id = $1`, [copy.id])).map(x => x.document_id), [DOC]);
  assert.equal((await voucherOf(copy.id)).source_fingerprint, 'v1');
  // the log: the reversal's own rows, the copy's create, and `reenter` on the original with the reason
  assert.deepEqual((await h.db.q(`SELECT action, reason, after FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 ORDER BY id`, [orig.id]))
    .map(a => a.action).slice(-2), ['reverse', 'reenter']);
  const reenter = await h.db.one(`SELECT reason, after, source FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 AND action = 'reenter'`, [orig.id]);
  assert.deepEqual(reenter, { reason: 'Wrong rate on the invoice', after: { reversal_id: reversal.id, replacement_id: copy.id }, source: 'ui' });
  assert.deepEqual((await h.db.q(`SELECT action, source FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1`, [copy.id])), [{ action: 'create', source: 'ui' }]);
  assert.deepEqual(hooks().map(c => [c.hook, c.originalId]), [['gaAfterReverse', orig.id]]);
  // the trail both ways, in the view
  const was = (await h.call('GET', `/general-accounting/vouchers/${orig.id}`, null, 'md')).body;
  assert.deepEqual(was.voucher.replaced_by, { id: copy.id, number: null, status: 'draft' });
  assert.equal(was.voucher.replaces, null);
  assert.deepEqual([was.can.reverse, was.can.reverse_replace], [false, false], 'reversed: neither again');
  const now = (await h.call('GET', `/general-accounting/vouchers/${copy.id}`, null, 'md')).body;
  assert.deepEqual(now.voucher.replaces, { id: orig.id, number: orig.number, status: 'posted' });
  assert.deepEqual([now.can.edit, now.can.submit, now.can.discard], [true, true, true], 'the asker corrects it and sends it on');
  assert.equal(now.taxes.length, 1);
  assert.ok(now.history.some(x => x.action === 'create'));
  // corrected and posted: the source stays posted once, now by the copy
  const mended = await h.call('PUT', `/general-accounting/vouchers/${copy.id}`, { narration: 'Cartons to Northwind Remedies Pvt Ltd (Demo), corrected' }, 'md');
  assert.equal(mended.status, 200);
  const posted = await h.call('POST', `/general-accounting/vouchers/${copy.id}/submit`, null, 'md');
  assert.deepEqual([posted.status, posted.body.voucher.status], [200, 'posted']);
  const live = await h.db.q(`SELECT id FROM ga_vouchers WHERE source_type = 'invoice' AND source_id = 9001 AND status = 'posted' AND reversed_by_id IS NULL AND reversal_of_id IS NULL`);
  assert.deepEqual(live.map(x => x.id), [copy.id]);
  assert.equal((await make(sale({ source_type: 'invoice', source_id: 9001 }))).id, copy.id, 'an integration run finds the copy as the document\'s voucher');
});

test('reverse and re-enter by an accountant: the reversal waits for an Approver, and the copy cannot be submitted until it has posted', gate, async () => {
  const entry = await submit((await make(rent(2100), 'md')).id, 'md');
  const r = await h.call('POST', `/general-accounting/vouchers/${entry.id}/reverse-replace`, { date: '2027-02-10', reason: 'Booked to the wrong department' }, 'acct');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { voucher: reversal, replacement: copy } = r.body;
  assert.deepEqual([reversal.status, copy.status, copy.replaces_voucher_id, copy.created_by_id], ['submitted', 'draft', entry.id, ACT.acct.id]);
  const early = await h.call('POST', `/general-accounting/vouchers/${copy.id}/submit`, null, 'acct');
  assert.deepEqual([early.status, early.body.code], [409, 'GA_NOT_POSTED']);
  assert.match(early.body.error, new RegExp(`re-enters ${entry.number}, whose reversal has not posted yet`));
  assert.equal((await voucherOf(copy.id)).status, 'draft');
  // the accountant corrects the department while the reversal waits
  const lines = [{ ledger_id: RENT, debit_paise: 2100, dims: { [DEPT]: ADMIN } }, { ledger_id: TDS, credit_paise: 2100 }];
  assert.equal((await h.call('PUT', `/general-accounting/vouchers/${copy.id}`, { lines }, 'acct')).status, 200);
  assert.equal((await h.call('POST', `/general-accounting/vouchers/${reversal.id}/approve`, null, 'md')).body.voucher.status, 'posted');
  const sent = await h.call('POST', `/general-accounting/vouchers/${copy.id}/submit`, null, 'acct');
  assert.deepEqual([sent.status, sent.body.voucher.status], [200, 'submitted'], 'a journal of the accountant\'s waits for an Approver, as any does');
  assert.equal((await h.call('POST', `/general-accounting/vouchers/${copy.id}/approve`, null, 'md')).body.voucher.status, 'posted');
});

test('reverse and re-enter refuses what cannot be re-entered, whoever may not, and a second time; each refusal writes nothing', gate, async () => {
  const refused = async (id, body, who, status, code) => {
    const was = await counts();
    const r = await h.call('POST', `/general-accounting/vouchers/${id}/reverse-replace`, body, who);
    assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(r.body));
    assert.deepEqual(await counts(), was);
    return r;
  };
  const why = { date: '2027-02-12', reason: 'Re-entered for a test' };
  const entry = await submit((await make(rent(3100), 'md')).id, 'md');
  await refused(entry.id, { date: '2027-02-12' }, 'md', 400, 'GA_REASON_REQUIRED');
  await refused(entry.id, { date: '2027-01-01', reason: 'too early' }, 'md', 409, 'GA_BAD_DATE');
  await refused(entry.id, why, 'viewer', 403, 'GA_FORBIDDEN');
  await refused(entry.id, why, 'auditor', 403, 'GA_FORBIDDEN');
  await refused(entry.id, why, 'plant', 404, 'GA_NOT_FOUND');
  await refused(entry.id, why, 'dpOnly', 404, 'GA_NOT_FOUND');
  await refused(999999, why, 'md', 404, 'GA_NOT_FOUND');
  const draft = await make(rent(3200), 'md');
  await refused(draft.id, why, 'md', 409, 'GA_NOT_POSTED');
  // done once, it cannot be done again; nor is the reversal itself re-entered
  const first = await h.call('POST', `/general-accounting/vouchers/${entry.id}/reverse-replace`, why, 'md');
  assert.equal(first.status, 200);
  await refused(entry.id, why, 'md', 409, 'GA_ALREADY_REVERSED');
  const rev = await refused(first.body.voucher.id, why, 'md', 409, 'GA_BAD_INPUT');
  assert.match(rev.body.error, /a reversal is not re-entered/);
  // the Opening voucher is rebuilt from the Tally import, never re-entered
  const opening = (await h.db.one(`INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, created_by_id, created_by)
     VALUES ($1, 'opening', '2026-12-31', $2, 'Test MD') RETURNING id`, [CI, ACT.md.id])).id;
  const op = await refused(opening, why, 'md', 409, 'GA_BAD_INPUT');
  assert.match(op.body.error, /rebuilt from the Tally import/);
  // finance staff may enter vouchers, so it may do this too (its reversal waits, as an accountant's does)
  const staffs = await submit((await make(rent(3300), 'md')).id, 'md');
  const staff = await h.call('POST', `/general-accounting/vouchers/${staffs.id}/reverse-replace`, why, 'staff');
  assert.deepEqual([staff.status, staff.body.voucher.status, staff.body.replacement.status], [200, 'submitted', 'draft']);
});

// ── The tax rules in force, and where an audit row came from ───────────────────────────────────────────────────────

test('gaActiveRules: the book\'s active rules in force on the day, of one area or all; a rule is active only once reviewed', gate, async () => {
  const rule = (book, key, version, status, from, to, area = 'gst_rate', reviewed = status === 'active') => h.db.one(
    `INSERT INTO ga_tax_rules (book_id, area, rule_key, version, title, params, applicability, effective_from, effective_to, status, reviewed_by_id, reviewed_by)
     VALUES ($1, $2, $3, $4, $3, $5::jsonb, 'demo', $6, $7, $8, $9, $10) RETURNING id`,
    [book, area, key, version, JSON.stringify({ rate: version }), from, to, status, reviewed ? ACT.md.id : null, reviewed ? 'Test MD' : null]).then(r => r.id);
  const v1 = await rule(CI, 'IN.GST.RATE.4819', 1, 'active', '2025-04-01', '2025-09-21');
  const v2 = await rule(CI, 'IN.GST.RATE.4819', 2, 'active', '2025-09-22', null);
  await rule(CI, 'IN.GST.RATE.4819', 3, 'proposed', '2026-01-01', null);
  await rule(CI, 'IN.GST.RATE.4810', 1, 'retired', '2025-09-22', null);
  await rule(CI, 'IN.GST.RATE.9999', 1, 'rejected', '2025-09-22', null);
  const tds = await rule(CI, 'IN.TDS.393.CONTRACT', 1, 'active', '2026-04-01', null, 'tds_rate');
  await rule(DP, 'IN.GST.RATE.4819', 1, 'active', '2025-04-01', null);
  const ids = async opts => (await tx(qc => TR.gaActiveRules(qc, CI, opts))).map(r => r.id);
  assert.deepEqual(await ids({ date: '2025-09-21' }), [v1]);
  assert.deepEqual(await ids({ date: '2025-09-22' }), [v2]);
  assert.deepEqual(await ids({ date: '2026-11-20' }), [v2, tds]);
  assert.deepEqual(await ids({ area: 'gst_rate', date: '2026-11-20' }), [v2]);
  assert.deepEqual(await ids({ area: 'tds_rate', date: '2026-11-20' }), [tds]);
  assert.deepEqual(await ids({ date: '2025-03-31' }), []);
  const rows = await tx(qc => TR.gaActiveRules(qc, CI, { date: '2026-11-20' }));
  assert.equal(T.gaActiveRule(rows, 'IN.GST.RATE.4819', '2026-11-20').params.rate, 2, 'the pure picker takes the list as it comes');
  await assert.rejects(tx(qc => TR.gaActiveRules(qc, CI, { date: '20-11-2026' })), refusal(400, 'GA_BAD_DATE', 'date'));
  await assert.rejects(tx(qc => TR.gaActiveRules(qc, CI, { area: 'vat', date: '2026-11-20' })), refusal(400, 'GA_BAD_INPUT', 'area'));
  await assert.rejects(tx(qc => TR.gaActiveRules(qc, 'CI', { date: '2026-11-20' })), refusal(400, 'GA_BAD_INPUT', 'book_id'));
  // the table holds the rule: nothing is active unless someone reviewed it, and a window ends after it begins
  await assert.rejects(rule(CI, 'IN.X', 1, 'active', '2026-04-01', null, 'other', false), e => e.constraint === 'ga_tax_rules_active_reviewed');
  await assert.rejects(rule(CI, 'IN.Y', 1, 'proposed', '2026-04-01', '2026-03-31'), e => e.constraint === 'ga_tax_rules_window');
});

test('every audit row says where the change came from: a screen unless told, and only the six sources the table takes', gate, async () => {
  const row = async source => {
    await tx(qc => AU.gaAudit(qc, { bookId: CI, entity: 'probe', action: 'test', userName: 'Test', ...(source ? { source } : {}) }));
    return (await h.db.one(`SELECT source FROM ga_audit_log WHERE entity = 'probe' ORDER BY id DESC LIMIT 1`)).source;
  };
  assert.equal(await row(null), 'ui');
  for (const source of ['ui', 'automation', 'import', 'integration', 'system', 'api']) assert.equal(await row(source), source);
  const was = await counts();
  await assert.rejects(tx(qc => AU.gaAudit(qc, { bookId: CI, entity: 'probe', action: 'test', userName: 'Test', source: 'robot' })), /source is one of/);
  await assert.rejects(make(rent(1), 'acct', { source: 'robot' }), /source is one of/);
  assert.deepEqual(await counts(), was);
  // the database says the same of a row written without the app
  await assert.rejects(h.db.q(`INSERT INTO ga_audit_log (book_id, entity, action, user_name, source) VALUES ($1, 'probe', 'x', 'x', 'robot')`, [CI]),
    e => e.constraint === 'ga_audit_log_source_check');
  // a typed voucher's rows are a screen's
  assert.deepEqual(await h.db.q(`SELECT DISTINCT source FROM ga_audit_log WHERE entity = 'voucher' AND action IN ('edit', 'submit', 'approve', 'reject')`),
    [{ source: 'ui' }]);
});
