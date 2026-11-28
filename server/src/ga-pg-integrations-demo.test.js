// The Integrations demo (gaSeedIntegrationsDemo, the common brief's DEMO DATA) on a fresh test boot: the Sales invoices and HR salary
// payment batches rules switched on and mapped to demo ledgers, the local ERP's fictional "(Demo)" documents written (the ERP demo seed
// holds no invoice and no payroll), one run each that posts them, and an invoice edited at the ERP afterwards that the next run flags,
// so the Exceptions tab has a real "changed since posting". Run twice, it doubles nothing.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-integrations-demo.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
let h, CI, actors;

before(async () => {
  if (!ON) return;
  h = await gaBootPg('integrations-demo');
  CI = (await h.db.one("SELECT id FROM ga_books WHERE code = 'CI'")).id;
  const user = async email => h.db.one('SELECT id, name FROM users WHERE email = $1', [email]);
  actors = { accountant: { ...(await user('acct@ga.test')), roles: ['accountant'] }, approver: { ...(await user('md@ga.test')), roles: ['approver', 'admin'] } };
});
after(async () => { if (h) await h.close(); });

test('the demo switches on three rules (sales invoices, payroll months, salary payments), posts the ERP\'s demo documents through them, and leaves one real exception', gate, async () => {
  const { gaSeedIntegrationsDemo } = await import('./ga-integrations.js');
  const made = await h.db.tx((qc, oc) => gaSeedIntegrationsDemo(qc, oc, { bookId: CI, actors }));
  assert.deepEqual(made.rules.map(r => r.source_type).sort(), ['hr.payment_batch', 'hr.run', 'sales.invoice']);
  assert.equal(made.erp.invoices.length, 2);
  assert.equal(made.erp.batches.length, 1);
  const rules = await h.db.q('SELECT source_type, enabled, mode FROM ga_posting_rules WHERE book_id = $1 ORDER BY source_type', [CI]);
  assert.deepEqual(rules.map(r => [r.source_type, r.enabled]), [['hr.payment_batch', true], ['hr.run', true], ['sales.invoice', true]]);
  const posted = await h.db.q(`SELECT source_type, status FROM ga_vouchers WHERE book_id = $1 AND source_type IS NOT NULL ORDER BY id`, [CI]);
  assert.equal(posted.filter(v => v.source_type === 'sales.invoice' && v.status === 'posted').length, 2, JSON.stringify(posted));
  assert.equal(posted.filter(v => v.source_type === 'hr.run' && v.status === 'posted').length, 1, 'the finalised month is booked: salaries, and what is payable');
  assert.equal(posted.filter(v => v.source_type === 'hr.payment_batch' && v.status === 'posted').length, 1);
  // The month booked and then paid: Salaries payable nets to nothing (the payment alone left it a debit).
  const payable = await h.db.one(`SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS net FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
     JOIN ga_ledgers g ON g.id = l.ledger_id WHERE v.book_id = $1 AND v.status = 'posted' AND g.name = 'Salaries payable (Demo)'`, [CI]);
  assert.equal(Number(payable.net), 0, 'Salaries payable nets to nothing once the month is booked and paid');
  const changed = await h.db.q(`SELECT source_id, status FROM ga_source_links WHERE book_id = $1 AND status = 'changed'`, [CI]);
  assert.equal(changed.length, 1, 'the invoice edited after posting is an exception');
  const ex = await h.call('GET', `/general-accounting/integrations/links?book=${CI}&exceptions=1`, null, 'acct');
  assert.equal(ex.status, 200);
  assert.equal(ex.body.links.length, 1);
  assert.equal(ex.body.links[0].can.reverse, true);
  const names = (await h.db.q("SELECT name FROM customers WHERE name LIKE '%(Demo)%' ORDER BY name")).map(c => c.name);
  assert.deepEqual(names, ['Bluepeak Pharma LLP (Demo)', 'Northwind Remedies Pvt Ltd (Demo)'], 'invented parties only');

  const written = async () => h.db.one(`SELECT (SELECT COUNT(*)::int FROM ga_posting_rule_versions WHERE book_id = $1) AS versions,
      (SELECT COUNT(*)::int FROM ga_integration_runs WHERE book_id = $1) AS runs, (SELECT COUNT(*)::int FROM ga_audit_log WHERE book_id = $1) AS audit`, [CI]);
  const was = await written();
  const again = await h.db.tx((qc, oc) => gaSeedIntegrationsDemo(qc, oc, { bookId: CI, actors }));
  assert.equal(again.erp.invoices.length, 0, 'the ERP has documents now: no more are written');
  const after = await h.db.q(`SELECT id FROM ga_vouchers WHERE book_id = $1 AND source_type IS NOT NULL AND status <> 'discarded'`, [CI]);
  assert.equal(after.length, posted.length, 'nothing posted twice');
  // and nothing else either: the rules saved as they are make no new version, and a source the demo has run is not run again
  assert.deepEqual(await written(), was, 'a second run writes no rule version, no run and no audit row');
  assert.deepEqual(again.runs, []);
});

// The receivables demo, run first on the local preview, makes ledgers of the same names as the ERP's demo customers; the run never takes a
// same-named ledger over by itself, so the demo links them to the ERP's customers first, as a person would in Setup, through the ledger edit.
test('a ledger of a demo customer\'s name, linked to nothing, is linked to the ERP\'s customer before the run, once', gate, async () => {
  const { gaSeedIntegrationsDemo } = await import('./ga-integrations.js');
  const entity = (await h.db.one('SELECT billing_entity_id FROM ga_books WHERE id = $1', [CI])).billing_entity_id;
  const debtors = (await h.db.one(`SELECT id FROM ga_groups WHERE book_id = $1 AND name = 'Sundry Debtors'`, [CI])).id;
  const customer = (await h.db.one(`INSERT INTO customers (name, city, state, billing_entity_id) VALUES ('Linkwell Labs (Demo)', 'Mohali', 'Punjab', $1) RETURNING id`, [entity])).id;
  const ledger = (await h.db.one(`INSERT INTO ga_ledgers (book_id, group_id, name, created_by) VALUES ($1, $2, 'Linkwell Labs (Demo)', 'test') RETURNING id`, [CI, debtors])).id;
  const made = await h.db.tx((qc, oc) => gaSeedIntegrationsDemo(qc, oc, { bookId: CI, actors }));
  assert.deepEqual(made.linked, ['Linkwell Labs (Demo)']);
  const row = await h.db.one('SELECT party_type, party_id FROM ga_ledgers WHERE id = $1', [ledger]);
  assert.deepEqual([row.party_type, row.party_id], ['customer', customer]);
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE entity = 'ledger' AND entity_id = $1 AND action = 'edit'`, [ledger])).n, 1, 'audited as an edit');
  const again = await h.db.tx((qc, oc) => gaSeedIntegrationsDemo(qc, oc, { bookId: CI, actors }));
  assert.deepEqual(again.linked, [], 'linked once');
});
