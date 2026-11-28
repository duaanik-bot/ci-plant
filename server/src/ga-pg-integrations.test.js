// Integrations and automation (S4, design 2026-11-20 §8.4) against a real Postgres: posting rules saved, versioned and refused where
// they must be; a preview that writes nothing but its run row; runs that post ERP sales invoices, receipts, purchase bills, GRNs,
// materials issued, payroll (with ESI from the breakdown), salary payment batches and staff advances through gaCreateTaxedDraft and the
// normal submit / post; a second run that posts nothing twice, and two runs AT ONCE (two pools) that post each document once; documents
// changed and deleted at the ERP becoming exceptions, kept, reversed (posted at once by an Approver, or waiting for one and settled
// once approved) and posted afresh; a failure, and a document left unposted; the post mode within and above its auto limit; one book
// only for a source with no billing entity; and the drill-through from a voucher to its ERP document.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-integrations.test.js
//
// One boot for the file. Every party, GSTIN, person and figure here is invented and marked (Demo); the ERP documents are inserted in the
// ERP's own shapes, as the ERP writes them, dated inside the books (which begin 2027-01-01 in a test boot).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { gaBootPg } from './ga-pg-harness.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let CI, DP, ENTITY_CI, MAT;
const L = {};
const call = (method, url, body, who = 'acct') => h.call(method, url, body, who);
const ok = async (method, url, body, who = 'acct') => {
  const r = await call(method, url, body, who);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const ruleOf = async (type, book = CI) => (await ok('GET', `/general-accounting/integrations/rule?book=${book}&source_type=${type}`)).rule;
const save = async (type, body, who = 'acct', book = CI) => {
  const version = (await ruleOf(type, book)).version;
  return call('PUT', '/general-accounting/integrations/rules', { book_id: book, source_type: type, version, ...body }, who);
};
const run = (type, body = {}, who = 'acct') => ok('POST', '/general-accounting/integrations/run', { book_id: CI, source_type: type, ...body }, who);
const preview = (type, body = {}, who = 'acct') => ok('POST', '/general-accounting/integrations/preview', { book_id: CI, source_type: type, ...body }, who);
const live = (type, sid) => h.db.q(
  `SELECT id, number, status, voucher_type, total::text, source_fingerprint, approved_by FROM ga_vouchers
    WHERE book_id = $1 AND source_type = $2 AND (source_id::text = $3 OR source_key = $3) AND status IN ('draft', 'submitted', 'posted')
      AND reversed_by_id IS NULL AND reversal_of_id IS NULL`, [CI, type, String(sid)]);
const linesOf = id => h.db.q('SELECT line_no, ledger_id, debit::float8 AS dr, credit::float8 AS cr, bill_ref, bill_date FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [id]);
const taxesOf = id => h.db.q('SELECT line_no, tax_kind, direction, rate::float8 AS rate, taxable_value::float8 AS taxable, cgst::float8 AS cgst, sgst::float8 AS sgst, igst::float8 AS igst, supply_type, place_of_supply, party_gstin, itc_eligibility FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id', [id]);
const linkOf = (type, sid) => h.db.one('SELECT * FROM ga_source_links WHERE book_id = $1 AND source_type = $2 AND source_id = $3', [CI, type, String(sid)]);
const exceptionCount = async () => (await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_source_links WHERE book_id = $1 AND status IN ('changed', 'deleted', 'failed')`, [CI])).n;
const round2 = x => Math.round(x * 100) / 100;

// An ERP direct (trading) invoice of board, in the ERP's own shape: lines at 5%, the tax split by where the customer is, rounded to the rupee.
let invNo = 0;
async function erpInvoice({ customer, intra = true, lines = [[1000, 7.5]], date = '2027-01-10', entity = ENTITY_CI, gst = 5 }) {
  invNo += 1;
  const amounts = lines.map(([qty, rate]) => round2(qty * rate));
  const subtotal = round2(amounts.reduce((s, a) => s + a, 0));
  const tax = round2(subtotal * gst / 100);
  const cgst = intra ? round2(Math.ceil(tax * 50) / 100) : 0;
  const sgst = intra ? round2(tax - cgst) : 0;
  const igst = intra ? 0 : tax;
  const gross = round2(subtotal + cgst + sgst + igst);
  const total = Math.round(gross);
  const inv = await h.db.one(
    `INSERT INTO invoices (invoice_number, customer_id, invoice_date, subtotal, cgst, sgst, igst, round_off, total, billing_entity_id, kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'direct') RETURNING id, invoice_number, total`,
    [`CI-TRD-T${String(invNo).padStart(3, '0')}`, customer, date, subtotal, cgst, sgst, igst, round2(total - gross), total, entity]);
  for (let i = 0; i < lines.length; i += 1) {
    await h.db.q(`INSERT INTO direct_invoice_lines (invoice_id, item_type, material_id, description, hsn, unit, qty, rate, amount, gst_pct)
                  VALUES ($1, 'board', $2, 'Board (Demo)', '48101900', 'sheets', $3, $4, $5, $6)`, [inv.id, MAT, lines[i][0], lines[i][1], amounts[i], gst]);
  }
  return inv;
}

before(async () => {
  if (!ON) return;
  h = await gaBootPg('integrations');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  ENTITY_CI = (await h.db.one('SELECT billing_entity_id FROM ga_books WHERE id = $1', [CI])).billing_entity_id;
  MAT = (await h.db.one("SELECT id FROM materials WHERE category = 'board' ORDER BY id LIMIT 1")).id;
  const groups = Object.fromEntries((await ok('GET', `/general-accounting/books/${CI}/groups`)).groups.map(g => [g.name, g.id]));
  const ledger = async (key, group, name) => {
    L[key] = (await ok('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name })).ledger.id;
  };
  await ledger('sales', 'Sales Accounts', 'Sales of board (Demo)');
  await ledger('cgst', 'Duties & Taxes', 'Output CGST (Demo)');
  await ledger('sgst', 'Duties & Taxes', 'Output SGST (Demo)');
  await ledger('igst', 'Duties & Taxes', 'Output IGST (Demo)');
  await ledger('icgst', 'Duties & Taxes', 'Input CGST (Demo)');
  await ledger('isgst', 'Duties & Taxes', 'Input SGST (Demo)');
  await ledger('iigst', 'Duties & Taxes', 'Input IGST (Demo)');
  await ledger('round', 'Indirect Expenses', 'Round off (Demo)');
  await ledger('bank', 'Bank Accounts', 'Demo Bank — Current A/c ••1234');
  await ledger('purchases', 'Purchase Accounts', 'Purchases (Demo)');
  await ledger('stock', 'Stock-in-Hand', 'Stock of materials (Demo)');
  await ledger('grni', 'Current Liabilities', 'Goods received, bill pending (Demo)');
  await ledger('consumed', 'Direct Expenses', 'Materials consumed (Demo)');
  await ledger('salaries', 'Direct Expenses', 'Salaries and wages (Demo)');
  await ledger('payable', 'Current Liabilities', 'Salaries payable (Demo)');
  await ledger('esi', 'Duties & Taxes', 'ESI payable (Demo)');
  await ledger('advances', 'Loans & Advances (Asset)', 'Staff advances (Demo)');
  await ledger('recoveries', 'Indirect Incomes', 'Recoveries from staff (Demo)');
  L.cash = (await h.db.one("SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Cash'", [CI])).id;
});

after(async () => { if (h) await h.close(); });

let NORTH, BLUE;
test('a rule is saved, versioned and audited; switching on asks for a complete mapping; the post mode is an Admin\'s', gate, async () => {
  NORTH = (await h.db.one(`INSERT INTO customers (name, city, state, gstin, segment, billing_entity_id) VALUES ('Northwind Remedies Pvt Ltd (Demo)',
    'Baddi', 'Himachal Pradesh', '02AAACN1234Q1ZM', 'pharma', $1) RETURNING id`, [ENTITY_CI])).id;
  BLUE = (await h.db.one(`INSERT INTO customers (name, city, state, gstin, segment, billing_entity_id) VALUES ('Bluepeak Pharma LLP (Demo)',
    'Mohali', 'Punjab', '03AAKFB5678R1ZQ', 'pharma', $1) RETURNING id`, [ENTITY_CI])).id;

  const blank = await ruleOf('sales.invoice');
  assert.equal(blank.id, null);
  assert.equal(blank.enabled, false, 'nothing is switched on by default');
  assert.equal(blank.mode, 'review');

  const refused = await save('sales.invoice', { enabled: true, mapping: { create_parties: true } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'GA_BAD_INPUT');
  assert.ok(refused.body.problems.some(p => p.field === 'mapping.sales_ledger'), JSON.stringify(refused.body));

  const viewer = await save('sales.invoice', { mapping: { sales_ledger: L.sales } }, 'viewer');
  assert.equal(viewer.status, 403, 'integrate is needed');

  const first = await save('sales.invoice', {
    mode: 'submit', reason: 'Post the ERP invoices (test)',
    mapping: { create_parties: true, sales_ledger: L.sales, output_cgst: L.cgst, output_sgst: L.sgst, output_igst: L.igst, round_off: L.round },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.rule.version, 1);
  const on = await save('sales.invoice', { enabled: true, reason: 'Switch on' });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.rule.version, 2);
  assert.equal(on.body.rule.enabled, true);

  const stale = await call('PUT', '/general-accounting/integrations/rules', { book_id: CI, source_type: 'sales.invoice', version: 1, notes: 'late' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'GA_CHANGED');

  const same = await save('sales.invoice', { enabled: true });
  assert.equal(same.body.unchanged, true, 'a save that changes nothing writes nothing');

  const post = await save('sales.invoice', { mode: 'post', auto_limit_paise: 100_00 });
  assert.equal(post.status, 403, 'the post mode is an Admin\'s');

  const versions = await h.db.q('SELECT version, reason FROM ga_posting_rule_versions WHERE rule_id = $1 ORDER BY version', [on.body.rule.id]);
  assert.deepEqual(versions.map(v => v.version), [1, 2]);
  const audit = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'posting_rule' AND entity_id = $1 ORDER BY id`, [on.body.rule.id]);
  assert.deepEqual(audit.map(a => a.action), ['create', 'edit']);

  const foreign = await save('sales.invoice', { mapping: { sales_ledger: 999999 } });
  assert.equal(foreign.status, 409);
  assert.equal(foreign.body.code, 'GA_WRONG_BOOK');
});

let INV1, INV2, INV3;
test('a preview writes nothing but its run row, and says what a run would post', gate, async () => {
  INV1 = await erpInvoice({ customer: BLUE, intra: true, lines: [[1000, 7.5], [333, 2.25]], date: '2027-01-10' });
  INV2 = await erpInvoice({ customer: NORTH, intra: false, lines: [[800, 8.1]], date: '2027-01-12' });
  INV3 = await erpInvoice({ customer: BLUE, intra: true, lines: [[150, 6.6]], date: '2026-12-15' });   // before the books begin
  const counts = async () => h.db.one(`SELECT (SELECT COUNT(*)::int FROM ga_vouchers) AS v, (SELECT COUNT(*)::int FROM ga_source_links) AS s,
    (SELECT COUNT(*)::int FROM ga_ledgers) AS l, (SELECT COUNT(*)::int FROM ga_integration_runs) AS r`);
  const before = await counts();
  const p = await preview('sales.invoice', { from: '2026-12-01', to: '2027-03-31' });
  const after = await counts();
  assert.deepEqual({ v: after.v, s: after.s, l: after.l }, { v: before.v, s: before.s, l: before.l }, 'no voucher, link or ledger is written');
  assert.equal(after.r, before.r + 1, 'one run row');
  assert.equal(p.run.kind, 'preview');
  assert.equal(p.counts.new, 2);
  assert.equal(p.counts.skipped, 1, 'the invoice dated before the books begin is left to the opening balances');
  const one = p.items.find(i => i.source_id === String(INV1.id));
  assert.equal(one.state, 'new');
  assert.equal(one.plan.total_paise, Math.round(Number(INV1.total) * 100));
  assert.ok(one.plan.notes.some(n => /Makes the ledger "Bluepeak Pharma LLP \(Demo\)" under Sundry Debtors/.test(n)), JSON.stringify(one.plan.notes));
  assert.equal(p.totals.new, Math.round((Number(INV1.total) + Number(INV2.total)) * 100));
});

test('a run posts each invoice once, through gaCreateTaxedDraft and the normal submit, with its tax rows, its party and its trail', gate, async () => {
  const r = await run('sales.invoice');
  assert.equal(r.counts.posted, 2, JSON.stringify(r.counts));
  for (const inv of [INV1, INV2]) {
    const [v] = await live('sales.invoice', inv.id);
    assert.equal(v.status, 'posted');
    assert.equal(v.voucher_type, 'sales');
    assert.equal(Number(v.total), Number(inv.total));
    const lines = await linesOf(v.id);
    assert.equal(round2(lines.reduce((s, l) => s + l.dr, 0)), round2(lines.reduce((s, l) => s + l.cr, 0)), 'balanced');
    assert.equal(lines[0].bill_ref, inv.invoice_number, 'the customer line carries the invoice as its bill');
    const erp = await h.db.one('SELECT cgst, sgst, igst FROM invoices WHERE id = $1', [inv.id]);
    const taxes = await taxesOf(v.id);
    assert.ok(taxes.length >= 1);
    assert.equal(round2(taxes.reduce((s, t) => s + t.cgst, 0)), Number(erp.cgst), 'the tax rows add up to the invoice\'s CGST');
    assert.equal(round2(taxes.reduce((s, t) => s + t.igst, 0)), Number(erp.igst));
    for (const t of taxes) {
      assert.equal(t.direction, 'outward');
      assert.equal(t.supply_type, 'b2b');
      assert.ok(t.line_no >= 1 && lines[t.line_no - 1].ledger_id === L.sales, 'each tax row names the sales line that carries its value');
    }
    const link = await linkOf('sales.invoice', inv.id);
    assert.equal(link.status, 'posted');
    assert.equal(link.voucher_id, v.id);
    assert.equal(link.doc_url, `/invoices/${inv.id}`);
    const trail = await h.db.q(`SELECT action, source, reason FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 ORDER BY id`, [v.id]);
    assert.ok(trail.some(a => a.action === 'create' && a.source === 'automation'), 'made by automation');
    assert.ok(trail.some(a => a.action === 'automation' && a.source === 'automation' && /version 2/.test(a.reason)), 'and names the rule and its version');
  }
  const party = await h.db.one(`SELECT l.id, l.party_type, l.party_id, g.name AS grp FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id
    WHERE l.book_id = $1 AND l.party_type = 'customer' AND l.party_id = $2`, [CI, BLUE]);
  assert.equal(party.grp, 'Sundry Debtors', 'a ledger made for the customer, under Sundry Debtors, linked');
  const [v2] = await live('sales.invoice', INV2.id);
  const taxes2 = await taxesOf(v2.id);
  assert.equal(taxes2[0].place_of_supply, '02', 'Himachal: inter-state, place of supply 02');
  assert.equal(taxes2[0].party_gstin, '02AAACN1234Q1ZM');
  const bill = await h.db.one('SELECT kind, status, bill_ref FROM ga_bills WHERE voucher_id = $1', [v2.id]);
  assert.equal(bill.kind, 'invoice', 'Receivables raised the bill on posting');
});

test('a second run posts nothing twice', gate, async () => {
  const before = (await h.db.one("SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE source_type = 'sales.invoice'")).n;
  const r = await run('sales.invoice');
  assert.equal(r.counts.posted ?? 0, 0);
  assert.equal(r.counts.existing, 2);
  assert.equal((await h.db.one("SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE source_type = 'sales.invoice'")).n, before);
});

test('two runs at once, on two connections, post each new document exactly once', gate, async () => {
  const fresh = [];
  for (let i = 0; i < 6; i += 1) fresh.push(await erpInvoice({ customer: i % 2 ? NORTH : BLUE, intra: i % 2 === 0, lines: [[100 + i * 10, 5.5]], date: '2027-01-20' }));
  const { gaIntRun } = await import('./ga-integrations.js');
  const pool2 = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  pool2.on('error', () => {});
  const read2 = async (text, params = []) => (await pool2.query(text, params)).rows;
  const tx2 = async fn => {
    const client = await pool2.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(async (t, p = []) => (await client.query(t, p)).rows, async (t, p = []) => (await client.query(t, p)).rows[0] ?? null);
      await client.query('COMMIT');
      return out;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  };
  try {
    const acct = await h.db.one("SELECT id, name FROM users WHERE email = 'acct@ga.test'");
    const actor = { ...acct, roles: ['accountant'] };
    const [a, b] = await Promise.all([
      gaIntRun({ bookId: CI, sourceType: 'sales.invoice', actor }),
      gaIntRun({ bookId: CI, sourceType: 'sales.invoice', actor, read: read2, itemTx: tx2 }),
    ]);
    const made = (a.counts.posted ?? 0) + (b.counts.posted ?? 0);
    assert.equal(made, fresh.length, `the two runs posted ${a.counts.posted ?? 0} and ${b.counts.posted ?? 0}`);
    for (const inv of fresh) {
      const all = await h.db.q(`SELECT id FROM ga_vouchers WHERE source_type = 'sales.invoice' AND source_id = $1 AND status <> 'discarded'`, [inv.id]);
      assert.equal(all.length, 1, `invoice ${inv.invoice_number} has one voucher, not ${all.length}`);
    }
  } finally { await pool2.end(); }
});


// An ERP edit of a direct invoice, in the ERP's own way: the lines rewritten and the header worked out again.
async function erpEdit(inv, lines, { intra = true, gst = 5 } = {}) {
  await h.db.q('DELETE FROM direct_invoice_lines WHERE invoice_id = $1', [inv.id]);
  const amounts = lines.map(([qty, rate]) => round2(qty * rate));
  for (let i = 0; i < lines.length; i += 1) {
    await h.db.q(`INSERT INTO direct_invoice_lines (invoice_id, item_type, material_id, description, hsn, unit, qty, rate, amount, gst_pct)
                  VALUES ($1, 'board', $2, 'Board (Demo)', '48101900', 'sheets', $3, $4, $5, $6)`, [inv.id, MAT, lines[i][0], lines[i][1], amounts[i], gst]);
  }
  const subtotal = round2(amounts.reduce((s, a) => s + a, 0));
  const tax = round2(subtotal * gst / 100);
  const cgst = intra ? round2(Math.ceil(tax * 50) / 100) : 0;
  const sgst = intra ? round2(tax - cgst) : 0;
  const igst = intra ? 0 : tax;
  const gross = round2(subtotal + cgst + sgst + igst);
  const total = Math.round(gross);
  await h.db.q('UPDATE invoices SET subtotal = $2, cgst = $3, sgst = $4, igst = $5, round_off = $6, total = $7 WHERE id = $1',
    [inv.id, subtotal, cgst, sgst, igst, round2(total - gross), total]);
  return total;
}

test('a document changed at the ERP is an exception; kept with a reason, it is in the books again', gate, async () => {
  await erpEdit(INV1, [[1000, 7.6], [333, 2.25]]);
  const r = await run('sales.invoice');
  assert.equal(r.counts.changed, 1, JSON.stringify(r.counts));
  const link = await linkOf('sales.invoice', INV1.id);
  assert.equal(link.status, 'changed');
  assert.notEqual(link.seen_fingerprint, link.fingerprint);
  assert.equal(await exceptionCount(), 1, 'the Overview and the Gateway count it');
  const again = await run('sales.invoice');
  assert.equal(again.counts.changed, 1, 'still an exception, flagged once');
  assert.equal((await h.db.q(`SELECT id FROM ga_integration_run_items WHERE run_id = $1 AND outcome = 'changed'`, [again.run.id])).length, 0, 'not written twice');

  const list = await ok('GET', `/general-accounting/integrations/links?book=${CI}&exceptions=1`);
  const ex = list.links.find(l => l.source_id === String(INV1.id));
  assert.deepEqual([ex.can.reverse, ex.can.accept, ex.can.discard], [true, true, false]);
  const noReason = await call('POST', `/general-accounting/integrations/links/${ex.id}/accept`, {});
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, 'GA_REASON_REQUIRED');
  await ok('POST', `/general-accounting/integrations/links/${ex.id}/accept`, { reason: 'A rate correction the customer will be billed separately for (test)' });
  assert.equal(await exceptionCount(), 0);
  const after = await run('sales.invoice');
  assert.equal(after.counts.changed ?? 0, 0, 'what was accepted is in the books');
});

test('changed again and reversed by an Approver: the reversal posts, and the next run posts the document as it now stands', gate, async () => {
  const [old] = await live('sales.invoice', INV1.id);
  const total = await erpEdit(INV1, [[1000, 7.8], [333, 2.25]]);
  await run('sales.invoice');
  const link = await linkOf('sales.invoice', INV1.id);
  assert.equal(link.status, 'changed');
  const out = await ok('POST', `/general-accounting/integrations/links/${link.id}/reverse`, { reason: 'Re-post at the corrected rate (test)' }, 'md');
  assert.equal(out.reversal.status, 'posted', "an Approver's reversal posts at once, self-approved");
  assert.equal((await linkOf('sales.invoice', INV1.id)).status, 'pending');
  assert.equal(await exceptionCount(), 0);
  const r = await run('sales.invoice');
  assert.equal(r.counts.posted, 1);
  const now = await live('sales.invoice', INV1.id);
  assert.equal(now.length, 1, 'one live entry for the document');
  assert.notEqual(now[0].id, old.id);
  assert.equal(Number(now[0].total), total);
  assert.ok((await h.db.one('SELECT reversed_by_id FROM ga_vouchers WHERE id = $1', [old.id])).reversed_by_id, 'the old one is reversed');
});

test('a document deleted at the ERP: an accountant\'s reversal waits for an Approver, and once approved the link is settled', gate, async () => {
  const [v] = await live('sales.invoice', INV2.id);
  await h.db.q('DELETE FROM direct_invoice_lines WHERE invoice_id = $1', [INV2.id]);
  await h.db.q('DELETE FROM invoices WHERE id = $1', [INV2.id]);
  const r = await run('sales.invoice');
  assert.equal(r.counts.deleted, 1, JSON.stringify(r.counts));
  const link = await linkOf('sales.invoice', INV2.id);
  assert.equal(link.status, 'deleted');
  const out = await ok('POST', `/general-accounting/integrations/links/${link.id}/reverse`, { reason: 'The invoice was deleted at the ERP (test)' }, 'acct');
  assert.equal(out.reversal.status, 'submitted', "an accountant's reversal waits (the book's reversal rule)");
  assert.equal((await linkOf('sales.invoice', INV2.id)).status, 'deleted', 'still open while it waits');
  const again = await call('POST', `/general-accounting/integrations/links/${link.id}/reverse`, { reason: 'twice' }, 'acct');
  assert.equal(again.status, 409, 'a second reversal is refused');
  await ok('POST', `/general-accounting/vouchers/${out.reversal.id}/approve`, null, 'md');
  assert.ok((await h.db.one('SELECT reversed_by_id FROM ga_vouchers WHERE id = $1', [v.id])).reversed_by_id);
  await run('sales.invoice');
  const settled = await linkOf('sales.invoice', INV2.id);
  assert.equal(settled.status, 'skipped');
  assert.equal(settled.resolution, 'reversed');
  assert.equal(await exceptionCount(), 0);
});

test('a receipt from the ERP settles the invoice it names, Pick, and the sub-ledger stays whole', gate, async () => {
  const saved = await save('sales.receipt', { enabled: true, mode: 'submit', mapping: { create_parties: true, bank_ledger: L.bank, cash_ledger: L.cash } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const wrongBank = await save('sales.receipt', { mapping: { create_parties: true, bank_ledger: L.sales, cash_ledger: L.cash } });
  assert.equal(wrongBank.status, 409, 'a receipt needs a bank or cash ledger');
  const total = Number((await h.db.one('SELECT total FROM invoices WHERE id = $1', [INV1.id])).total);
  const pay = await h.db.one(`INSERT INTO payments (payment_number, customer_id, invoice_id, amount, mode, reference, received_at)
    VALUES ('CI-RCPT-T001', $1, $2, $3, 'neft', 'UTR-DEMO-1', '2027-02-02 12:00+05:30') RETURNING id`, [BLUE, INV1.id, total - 100]);
  const r = await run('sales.receipt');
  assert.equal(r.counts.posted, 1, JSON.stringify(r));
  const [v] = await live('sales.receipt', pay.id);
  assert.equal(v.voucher_type, 'receipt');
  const plan = (await h.db.one('SELECT allocation_plan FROM ga_vouchers WHERE id = $1', [v.id])).allocation_plan;
  assert.equal(plan.mode, 'pick');
  const [inv] = await live('sales.invoice', INV1.id);
  const bill = await h.db.one('SELECT id FROM ga_bills WHERE voucher_id = $1', [inv.id]);
  assert.equal(plan.bills[0].bill_id, bill.id, 'the bill of the invoice the receipt names');
  const alloc = await h.db.one(`SELECT amount::float8 AS amount FROM ga_allocations WHERE voucher_id = $1 AND status = 'active'`, [v.id]);
  assert.equal(alloc.amount, total - 100);
  const check = await ok('GET', `/general-accounting/arap/check?book=${CI}`);
  assert.equal(check.ok, true, JSON.stringify(check));
});

let VENDOR, BILL_BAD;
test('a document that cannot post is a failure that says why; left unposted with a reason, it stops being an exception', gate, async () => {
  VENDOR = (await h.db.one(`INSERT INTO vendors (name, city, categories) VALUES ('Greyleaf Boards Pvt Ltd (Demo)', 'Ambala', 'board') RETURNING id`)).id;
  BILL_BAD = (await h.db.one(`INSERT INTO purchase_bills (bill_number, vendor_id, vendor_bill_no, bill_date, subtotal, tax, round_off, total)
    VALUES ('CI-PB-T001', $1, 'GB/77', '2027-01-15', 1000, 180, 0, 1180) RETURNING id`, [VENDOR])).id;
  await h.db.q(`INSERT INTO purchase_bill_lines (bill_id, description, qty, rate, amount, gst_pct) VALUES ($1, 'Board (Demo)', 1, 1000, 1000, 18)`, [BILL_BAD]);
  const saved = await save('purchase.bill', { enabled: true, mode: 'submit', mapping: {
    create_parties: true, stock_ledger: L.purchases, value_ledger: L.grni, input_cgst: L.icgst, input_sgst: L.isgst, input_igst: L.iigst, round_off: L.round } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const r = await run('purchase.bill');
  assert.equal(r.counts.failed, 1, JSON.stringify(r.counts));
  const link = await linkOf('purchase.bill', BILL_BAD);
  assert.equal(link.status, 'failed');
  assert.match(link.message, /no GSTIN and no state/);
  assert.equal(await exceptionCount(), 1);
  // The vendor's state given at the ERP, a retry posts it: intra-state (Punjab, like the book), halves of the GST.
  await h.db.q(`UPDATE vendors SET state = 'Punjab', state_code = '03' WHERE id = $1`, [VENDOR]);
  const retry = await run('purchase.bill', { source_ids: [String(BILL_BAD)] });
  assert.equal(retry.counts.posted, 1, JSON.stringify(retry));
  const [v] = await live('purchase.bill', BILL_BAD);
  const taxes = await taxesOf(v.id);
  assert.deepEqual([taxes[0].cgst, taxes[0].sgst, taxes[0].igst, taxes[0].itc_eligibility], [90, 90, 0, 'eligible']);
  assert.equal((await h.db.one('SELECT reference FROM ga_vouchers WHERE id = $1', [v.id])).reference, 'GB/77', "the vendor's bill number is the reference");
  const lines = await linesOf(v.id);
  assert.deepEqual([lines[0].bill_ref, lines[0].bill_date], ['GB/77', '2027-01-15']);
  assert.equal(await exceptionCount(), 0);

  // Another bill fails the same way and is left unposted, with a reason.
  const other = (await h.db.one(`INSERT INTO vendors (name) VALUES ('Brightfoil Industries (Demo)') RETURNING id`)).id;
  const bill2 = (await h.db.one(`INSERT INTO purchase_bills (bill_number, vendor_id, bill_date, subtotal, tax, round_off, total)
    VALUES ('CI-PB-T002', $1, '2027-01-16', 500, 90, 0, 590) RETURNING id`, [other])).id;
  await h.db.q(`INSERT INTO purchase_bill_lines (bill_id, description, qty, rate, amount, gst_pct) VALUES ($1, 'Foil (Demo)', 1, 500, 500, 18)`, [bill2]);
  await run('purchase.bill');
  const failed = await linkOf('purchase.bill', bill2);
  assert.equal(failed.status, 'failed');
  await ok('POST', `/general-accounting/integrations/links/${failed.id}/ignore`, { reason: 'Entered by hand in Payables (test)' });
  assert.equal((await linkOf('purchase.bill', bill2)).status, 'skipped');
  assert.equal(await exceptionCount(), 0);
  const quiet = await run('purchase.bill');
  assert.equal(quiet.counts.failed ?? 0, 0, 'not retried while it says what it said');
});

test('one book only for a source that names no billing entity', gate, async () => {
  const groups = Object.fromEntries((await ok('GET', `/general-accounting/books/${DP}/groups`)).groups.map(g => [g.name, g.id]));
  const dpPurchases = (await ok('POST', '/general-accounting/ledgers', { book_id: DP, group_id: groups['Purchase Accounts'], name: 'Purchases DP (Demo)' })).ledger.id;
  const r = await save('purchase.bill', { enabled: true, mapping: { stock_ledger: dpPurchases, value_ledger: dpPurchases } }, 'acct', DP);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'GA_EXISTS');
  assert.match(r.body.error, /Colour Impressions/);
});

test("the post mode posts within its auto limit and submits above it (an Admin's policy)", gate, async () => {
  const po = (await h.db.one(`INSERT INTO purchase_orders (po_number, vendor_id, status) VALUES ('CI-VPO-T001', $1, 'open') RETURNING id`, [VENDOR])).id;
  const pol = (await h.db.one('INSERT INTO po_lines (purchase_order_id, material_id, qty, rate, discount_pct) VALUES ($1, $2, 30000, 6.5, 2) RETURNING id', [po, MAT])).id;
  const grn = async (n, qty, status = 'accepted') => (await h.db.one(
    `INSERT INTO grns (grn_number, purchase_order_id, po_line_id, material_id, qty, batch_no, status, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '2027-01-18 11:00+05:30') RETURNING id`, [n, po, pol, MAT, qty, `B-${n}`, status])).id;
  const small = await grn('CI-GRN-T001', 100);
  const big = await grn('CI-GRN-T002', 20000);
  const waiting = await grn('CI-GRN-T003', 50, 'quarantine');
  const acctTry = await save('stock.grn', { enabled: true, mode: 'post', auto_limit_paise: 100_000_00, mapping: { inventory_ledger: L.stock, grni_ledger: L.grni } });
  assert.equal(acctTry.status, 403);
  const md = await save('stock.grn', { enabled: true, mode: 'post', auto_limit_paise: 100_000_00, mapping: { inventory_ledger: L.stock, grni_ledger: L.grni },
    reason: 'Post GRNs automatically up to ₹1,00,000 (test)' }, 'md');
  assert.equal(md.status, 200, JSON.stringify(md.body));
  const r = await run('stock.grn');
  assert.equal(r.counts.posted, 1, JSON.stringify(r.counts));
  assert.equal(r.counts.submitted, 1);
  const [s] = await live('stock.grn', small);
  assert.equal(s.status, 'posted');
  assert.equal(s.approved_by, null, 'posted by the policy, within the limit');
  assert.equal(Number(s.total), round2(100 * 6.5 * 0.98));
  const [b] = await live('stock.grn', big);
  assert.equal(b.status, 'submitted', 'above the limit: an Approver decides');
  assert.equal((await live('stock.grn', waiting)).length, 0, 'a GRN in quarantine waits for QC');
  const item = r.items.find(i => i.source_id === String(waiting));
  assert.equal(item.outcome, 'skipped');
});

test('payroll: a finalised run posts its totals, ESI from the breakdown to its payable; a confirmed batch pays it; advances post by kind', gate, async () => {
  await h.db.q(`INSERT INTO hr.pay_channels (code, label, kind, bank_name) VALUES ('T-BANK', 'Test bank (Demo)', 'bank', 'Demo Bank') ON CONFLICT DO NOTHING`);
  const person = async code => (await h.db.one(`INSERT INTO hr.people (code, name, pay_channel) VALUES ($1, $2, 'T-BANK') RETURNING id`, [code, `${code} (Demo)`])).id;
  const p1 = await person('T-01');
  const p2 = await person('T-02');
  const runId = (await h.db.one(`INSERT INTO hr.runs (month, status, days_in_month, finalised_at) VALUES ('2027-01', 'finalised', 31, '2027-02-02 10:00+05:30') RETURNING id`)).id;
  const esi = [{ code: 'ADJ:91', label: 'ESI', kind: 'deduction', qty: '1', rate: '75.00', formula: 'Approved adjustment for this month', amount: '75.00' }];
  await h.db.q(`INSERT INTO hr.run_lines (run_id, person_id, basic, ot_amount, gross, adj_deductions, advance_recovery, total_deductions, net, payable, rounding, breakdown)
    VALUES ($1, $2, 10000, 500, 10500, 75, 1000, 1075, 9425, 9425, 0, $3::jsonb)`, [runId, p1, JSON.stringify(esi)]);
  await h.db.q(`INSERT INTO hr.run_lines (run_id, person_id, basic, gross, misc_deduction, total_deductions, net, payable, rounding, breakdown)
    VALUES ($1, $2, 8000.40, 8000.40, 100, 100, 7900.40, 7900, -0.40, '[]'::jsonb)`, [runId, p2]);
  const saved = await save('hr.run', { enabled: true, mode: 'submit', mapping: {
    salary_expense: L.salaries, salary_payable: L.payable, staff_advances: L.advances, other_recoveries: L.recoveries, esi_payable: L.esi, round_off: L.round } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const r = await run('hr.run');
  assert.equal(r.counts.submitted, 1, `a journal waits for an Approver: ${JSON.stringify(r.counts)}`);
  const [v] = await live('hr.run', runId);
  assert.equal(v.voucher_type, 'journal');
  const lines = await linesOf(v.id);
  const on = id => lines.filter(l => l.ledger_id === id).reduce((s, l) => s + l.dr - l.cr, 0);
  assert.equal(round2(on(L.salaries)), 18500.4);
  assert.equal(round2(on(L.esi)), -75, 'ESI payable credited from the breakdown');
  assert.equal(round2(on(L.recoveries)), -100, 'the other deductions');
  assert.equal(round2(on(L.advances)), -1000);
  assert.equal(round2(on(L.payable)), -17325);
  assert.equal(round2(on(L.round)), -0.4);
  assert.equal((await h.db.one('SELECT narration FROM ga_vouchers WHERE id = $1', [v.id])).narration.includes('T-01'), false, "no person's pay is named");

  const batch = (await h.db.one(`INSERT INTO hr.payment_batches (run_id, pay_channel, count, total, status, reference, paid_on, confirmed_at, batch_no)
    VALUES ($1, 'T-BANK', 2, 17325, 'confirmed', 'NEFT-T1', '2027-02-05', now(), 'CI-PAY-T001') RETURNING id`, [runId])).id;
  const pb = await save('hr.payment_batch', { enabled: true, mode: 'submit', mapping: { salary_payable: L.payable, channel_ledgers: { 'T-BANK': L.bank } } });
  assert.equal(pb.status, 200, JSON.stringify(pb.body));
  const r2 = await run('hr.payment_batch');
  assert.equal(r2.counts.posted, 1, JSON.stringify(r2.counts));
  const [pv] = await live('hr.payment_batch', batch);
  assert.equal(pv.voucher_type, 'payment');
  assert.equal(Number(pv.total), 17325);

  await h.db.q(`INSERT INTO hr.advance_txns (person_id, txn_date, kind, amount, source) VALUES ($1, '2027-01-08', 'given', 2000, 'manual')`, [p1]);
  await h.db.q(`INSERT INTO hr.advance_txns (person_id, txn_date, kind, amount, run_id, source) VALUES ($1, '2027-01-31', 'recovered', 1000, $2, 'payroll')`, [p1, runId]);
  const adv = await save('hr.advance', { enabled: true, mode: 'submit', mapping: { staff_advances: L.advances, paid_from: L.cash } });
  assert.equal(adv.status, 200, JSON.stringify(adv.body));
  const r3 = await run('hr.advance');
  assert.equal(r3.counts.posted, 1, JSON.stringify(r3.counts));
  assert.equal(r3.counts.skipped, 1, 'the payroll recovery is in the run');
});

test('materials issued post one journal a day at the batch GRN rate, only for days that are over', gate, async () => {
  const batch = (await h.db.one(`INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status, grn_id)
    VALUES ($1, 'B-T-1', 1000, 1000, 'sheets', 'available', (SELECT id FROM grns WHERE grn_number = 'CI-GRN-T001')) RETURNING id`, [MAT])).id;
  for (const [qty, at] of [[-100, '2027-01-21 09:00'], [-50, '2027-01-21 15:00'], [10, '2027-01-21 16:00'], [-40, '2027-01-22 10:00']]) {
    await h.db.q(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, created_at) VALUES ($1, $2, 'consumption', $3, 'job_card', $4::timestamptz)`,
      [MAT, batch, qty, `${at}+05:30`]);
  }
  const saved = await save('stock.consumption', { enabled: true, mode: 'draft', mapping: { consumption_ledger: L.consumed, inventory_ledger: L.stock } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const { gaIntRun } = await import('./ga-integrations.js');
  const acct = await h.db.one("SELECT id, name FROM users WHERE email = 'acct@ga.test'");
  const out = await gaIntRun({ bookId: CI, sourceType: 'stock.consumption', actor: { ...acct, roles: ['accountant'] }, today: '2027-01-22' });
  assert.equal(out.counts.drafted, 1, JSON.stringify(out.counts));
  assert.equal(out.counts.skipped, 1, 'the 22nd is not over yet');
  const [v] = await live('stock.consumption', '2027-01-21');
  assert.equal(v.status, 'draft');
  assert.equal(Number(v.total), round2(140 * 6.5 * 0.98), '100 + 50 issued, 10 returned, at the GRN rate less its discount');
});

test("a voucher names its ERP document, and a reversal names the one it reverses", gate, async () => {
  const [inv] = await live('sales.invoice', INV1.id);
  const src = await ok('GET', `/general-accounting/vouchers/${inv.id}/source`);
  assert.deepEqual([src.source_type, src.source_id, src.url], ['sales.invoice', INV1.id, `/invoices/${INV1.id}`]);
  assert.match(src.label, /^Sales invoice CI-TRD-T/);
  const reversal = await h.db.one(`SELECT r.id FROM ga_vouchers r JOIN ga_vouchers o ON o.id = r.reversal_of_id
    WHERE o.source_type = 'sales.invoice' AND o.source_id = $1 AND r.status = 'posted' LIMIT 1`, [INV1.id]);
  const rs = await ok('GET', `/general-accounting/vouchers/${reversal.id}/source`);
  assert.equal(rs.reverses, true);
  assert.match(rs.label, /^Reverses the posting of Sales invoice/);
  const typed = await h.db.one("SELECT id FROM ga_vouchers WHERE source_type IS NULL AND reversal_of_id IS NULL LIMIT 1");
  if (typed) assert.equal((await ok('GET', `/general-accounting/vouchers/${typed.id}/source`)).source_type, null);
  const outsider = await call('GET', `/general-accounting/vouchers/${inv.id}/source`, null, 'plant');
  assert.equal(outsider.status, 404, 'a login with no grant sees nothing');
});

test('the sources, the runs, a run opened, and the summary', gate, async () => {
  const s = await ok('GET', `/general-accounting/integrations/sources?book=${CI}`);
  assert.equal(s.sources.length, 11);
  const sales = s.sources.find(x => x.type === 'sales.invoice');
  assert.equal(sales.rule.enabled, true);
  assert.ok(sales.counts.posted >= 7);
  assert.ok(s.erp_only.length >= 5);
  const runs = await ok('GET', `/general-accounting/integrations/runs?book=${CI}&source_type=sales.invoice`);
  assert.ok(runs.runs.length >= 5);
  const first = runs.runs.find(x => x.kind === 'run' && (x.counts.posted ?? 0) > 0);
  const view = await ok('GET', `/general-accounting/integrations/runs/${first.id}`);
  assert.ok(view.items.some(i => i.outcome === 'posted' && i.voucher?.number));
  const sum = await ok('GET', `/general-accounting/integrations/summary?book=${CI}`);
  assert.equal(sum.exceptions.total, 0);
  assert.ok(sum.rules_on >= 6);
  const auditRun = await h.db.one(`SELECT source FROM ga_audit_log WHERE entity = 'integration_run' AND entity_id = $1`, [first.id]);
  assert.equal(auditRun.source, 'automation');
});
