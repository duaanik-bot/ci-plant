// General Accounting — its own invoicing next to the ERP integration (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.18;
// plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 16, ruling R10) against a real Postgres: a source of the ERP's invoices
// switched on in a book with General Accounting's own, the first own invoice in a book where the source is on, and the attention strip's
// "Booked twice?" — the months where both fall. A fresh boot of its own: the rule turns on whether the book holds own entries yet, so the
// count must start at zero. Every party, item and figure is invented (ga-pg-trade-fixtures.js).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-double.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gaTradeBoot } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-double', { settings: true }); });
after(async () => { await T?.h.close(); });

const salesMap = () => ({ create_parties: true, sales_ledger: T.L.salesInter, output_cgst: T.L.outCgst, output_sgst: T.L.outSgst, output_igst: T.L.outIgst,
  round_off: T.L.roundOff });
const rule = (body, who = 'acct') => T.call('PUT', '/general-accounting/integrations/rules', { book_id: T.CI, source_type: 'sales.invoice', ...body }, who);
const own = (form, who = 'acct', more = {}) => T.call('POST', '/general-accounting/arap/entries',
  { book_id: T.CI, kind: 'sales_invoice', form, client_key: randomUUID(), ...more }, who);
const drafts = [];

test('the first own invoice where the source is on needs an admin\'s confirm; the second warns', gate, async () => {
  const on = await rule({ enabled: true, mode: 'review', reason: 'The ERP invoices (test)', mapping: salesMap() });
  assert.equal(on.status, 200, `no own invoice yet, nothing to confirm: ${JSON.stringify(on.body)}`);
  const first = await own(T.saleForm());
  assert.deepEqual([first.status, first.body.code], [409, 'GA_DOUBLE_BOOKING'], JSON.stringify(first.body));
  assert.match(first.body.error, /is on in this book: it books the ERP's sales invoices here, so this one may be booked twice\. An admin confirms/);
  assert.equal((await own(T.saleForm(), 'acct', { confirm_double_booking: true })).body.code, 'GA_DOUBLE_BOOKING', 'an accountant cannot confirm it');
  const confirmed = await own(T.saleForm(), 'md', { confirm_double_booking: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  drafts.push(confirmed.body.voucher.id);
  const made = await T.h.db.q(`SELECT after FROM ga_audit_log WHERE entity = 'arap_entry' AND action = 'create' AND entity_id = $1`, [confirmed.body.voucher.id]);
  assert.equal(made[0].after.double_booking_confirmed, true, 'the confirmation is in the audit row');
  const second = await own(T.saleForm({ date: '2027-01-16' }));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  drafts.push(second.body.voucher.id);
  assert.ok(second.body.warnings.some(w => w.kind === 'double_booking'), JSON.stringify(second.body.warnings));
});

test('switching sales.invoice on next to an own invoice is refused, then done by an admin with confirm', gate, async () => {
  assert.equal((await rule({ enabled: false, reason: 'Off for a moment (test)' })).status, 200);
  const refused = await rule({ enabled: true, reason: 'On again (test)' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'GA_DOUBLE_BOOKING'], JSON.stringify(refused.body));
  assert.equal(refused.body.error, '2 own sales invoices are in this book: turning this on books the ERP\'s as well, so the same sale would be booked twice. '
    + 'An admin confirms to go ahead.');
  assert.equal((await rule({ enabled: true, reason: 'On again (test)', confirm_double_booking: true })).body.code, 'GA_DOUBLE_BOOKING', 'not an admin');
  assert.equal((await rule({ enabled: true, reason: 'On again (test)' }, 'md')).body.code, 'GA_DOUBLE_BOOKING', 'an admin who has not confirmed');
  const done = await rule({ enabled: true, reason: 'On again (test)', confirm_double_booking: true }, 'md');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.rule.enabled, true);
  const audit = await T.h.db.q(`SELECT after FROM ga_audit_log WHERE entity = 'posting_rule' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [done.body.rule.id]);
  assert.deepEqual(audit[0].after.double_booking_confirmed, { own_entries: 2 });
  // a discarded draft is no own entry: with both gone, turning it on asks nothing
  for (const id of drafts) assert.equal((await T.call('POST', `/general-accounting/vouchers/${id}/discard`, { reason: 'Not needed (test)' }, 'md')).status, 200);
  assert.equal((await rule({ enabled: false, reason: 'Off (test)' })).status, 200);
  assert.equal((await rule({ enabled: true, reason: 'On (test)' })).status, 200);
});

test('the attention strip counts the month that has both', gate, async () => {
  const roles = (await T.h.db.q('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [T.h.users.acct.id, T.CI]))[0].roles;
  const acct = { id: T.h.users.acct.id, name: 'Test Accountant', roles };
  const { gaCreateTaxedDraft } = await import('./ga-vouchers.js');
  // an ERP invoice, as the integration posts one (its source and id), in January and in February
  for (const [day, sid] of [['2027-01-20', 9101], ['2027-02-03', 9102]]) {
    const v = await T.h.db.tx((qc, oc) => gaCreateTaxedDraft(qc, oc, {
      book_id: T.CI, voucher_type: 'sales', voucher_date: day, narration: 'ERP invoice (Demo)', party_ledger_id: T.L.pharma,
      source_type: 'sales.invoice', source_id: sid,
      lines: [{ ledger_id: T.L.pharma, debit_paise: 105000 }, { ledger_id: T.L.salesInter, credit_paise: 100000 }, { ledger_id: T.L.outIgst, credit_paise: 5000 }],
    }, acct, { source: 'integration' }));
    assert.equal((await T.postEntry(v.id)).status, 'posted');
  }
  const strip = async () => (await T.ok('GET', `/general-accounting/books/${T.CI}/attention?on=2027-02-10`, null, 'md')).double_booking;
  assert.deepEqual(await strip(), { count: 0, months: [] }, 'no own invoice yet');
  // General Accounting's own invoice in January, the first since the source is on: an admin's
  const mine = await own(T.saleForm({ date: '2027-01-22' }), 'md', { confirm_double_booking: true });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal((await T.postEntry(mine.body.voucher.id, 'md')).status, 'posted');
  assert.deepEqual(await strip(), { count: 1, months: ['2027-01'] }, 'January has both; February the ERP\'s alone');
  const { GA_ATTENTION_CHIPS } = await import('../../client/src/components/general-accounting/shell/model.js');
  assert.deepEqual(GA_ATTENTION_CHIPS.find(c => c.id === 'double_booking'),
    { id: 'double_booking', label: 'Booked twice?', field: 'double_booking', to: 'integrations', urgent: true });
});
