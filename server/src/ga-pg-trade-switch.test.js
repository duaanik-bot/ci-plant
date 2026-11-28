// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.11, §10.4; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 11) against a real Postgres: the switch from Tally, set by an admin in Setup ›
// Numbering — the first of a month, and the sales, credit-note and debit-note series of its year, together. Every figure is invented.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-switch.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTradeBoot } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-switch', { settings: true }); });
after(async () => { await T?.h.close(); });

const series = { sales: { prefix: 'CI/26-27/', suffix: '', width: 4, start_no: 666 }, credit_note: { prefix: 'CI/CN/26-27/', suffix: '', width: 4, start_no: 1 },
  debit_note: { prefix: 'CI/DN/26-27/', suffix: '', width: 4, start_no: 1 } };
const put = (body, who = 'md') => T.call('PUT', '/general-accounting/numbering-switch', { book_id: T.CI, reason: 'Moving off Tally', ...body }, who);
const view = () => T.ok('GET', `/general-accounting/numbering-switch?book=${T.CI}`, null, 'viewer');

test('a date not the 1st, a series of digits only, or a non-admin is refused, and nothing is saved', gate, async () => {
  const mid = await put({ date: '2027-02-15', ...series });
  assert.deepEqual([mid.status, mid.body.field], [400, 'date']);
  const digits = await put({ date: '2027-02-01', ...series, debit_note: { prefix: '', suffix: '', width: 4, start_no: 1 } });
  assert.equal(digits.status, 400);
  assert.equal((await view()).date, null);
  assert.deepEqual(await T.h.db.q(`SELECT voucher_type FROM ga_number_series WHERE book_id = $1`, [T.CI]), [], 'not even the sales series of that request');
  assert.equal((await put({ date: '2027-02-01', ...series }, 'acct')).status, 403);
  const noReason = await put({ date: '2027-02-01', ...series, reason: '' });
  assert.equal(noReason.status, 400);
});

test('an admin sets the date and the three series together, and the view shows them', gate, async () => {
  const r = await put({ date: '2027-02-01', ...series });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = await view();
  assert.equal(v.date, '2027-02-01');
  assert.equal(v.year.label, '2026-27');
  assert.deepEqual(['sales', 'credit_note', 'debit_note'].map(t => [v.series[t].prefix, v.series[t].start_no]),
    [['CI/26-27/', 666], ['CI/CN/26-27/', 1], ['CI/DN/26-27/', 1]]);
  assert.equal(v.top.sales, 0, 'no number of that text in the books yet');
  const audit = await T.h.db.q(`SELECT action, after FROM ga_audit_log WHERE entity = 'numbering_switch' AND book_id = $1`, [T.CI]);
  assert.deepEqual(audit.map(a => [a.action, a.after.date]), [['set', '2027-02-01']]);
});

test('after the switch a sales invoice posts as CI/26-27/0666; one dated the day before warns that Tally issued that month', gate, async () => {
  const v = await T.post('sales_invoice', T.saleForm({ date: '2027-02-05' }));
  assert.equal(v.number, 'CI/26-27/0666');
  const early = await T.entry('sales_invoice', T.saleForm({ date: '2027-01-31' }));
  assert.ok(early.warnings.some(w => w.kind === 'before_switch'));
  assert.equal((await view()).top.sales, 666);
  const ctx = await T.ok('GET', `/general-accounting/arap/context?book=${T.CI}&date=2027-02-05`, null, 'viewer');
  assert.equal(ctx.switch_from, '2027-02-01');
});
