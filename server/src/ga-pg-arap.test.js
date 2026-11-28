// Receivables and payables (S2, design 2026-11-20 §8.2) against a real Postgres: the entry forms built and saved as drafts, posted
// by the normal submit and approval, the bills the post hooks raise and the allocations they make, receipts and payments settled
// Auto, Pick, as an advance and on account, credit and debit notes, TDS with a lower-deduction certificate, reverse charge, the
// reversal that cancels bills and undoes allocations, allocations redone later, and the reports. After every scenario: for every
// party, open bills − money on account = the party ledger's balance (GET /general-accounting/arap/check).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-arap.test.js
//
// One boot for the file. Every party, GSTIN, PAN, figure and rule here is invented (the rules are inserted by the test, status
// 'active' with a reviewer, as the Compliance slice's registry will make them).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let CI, DP;
let G;                      // CI's groups by name
const L = {};               // ledger ids
let ACT;                    // actors by login
const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
const RULE = {};            // rule ids

const call = (method, url, body, who = 'acct') => h.call(method, url, body, who);
const ok = async (method, url, body, who = 'acct') => {
  const r = await call(method, url, body, who);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const entry = (kind, form, who = 'acct', key = randomUUID()) => ok('POST', '/general-accounting/arap/entries', { book_id: CI, kind, form, client_key: key }, who);
const submit = (id, who = 'acct') => ok('POST', `/general-accounting/vouchers/${id}/submit`, null, who).then(b => b.voucher);
const approve = (id, who = 'md') => ok('POST', `/general-accounting/vouchers/${id}/approve`, null, who).then(b => b.voucher);
const post = async (kind, form, who = 'acct') => submit((await entry(kind, form, who)).voucher.id, who);
const billsOf = id => h.db.q('SELECT id, ledger_id, side, bill_ref, bill_date, due_date, amount::text, kind, status, line_no FROM ga_bills WHERE voucher_id = $1 ORDER BY id', [id]);
const allocsOf = id => h.db.q(`SELECT a.id, a.bill_id, a.voucher_id, a.amount::text, a.method, a.status, a.undone_by_voucher_id FROM ga_allocations a
  WHERE a.voucher_id = $1 OR a.bill_id IN (SELECT id FROM ga_bills WHERE voucher_id = $1) ORDER BY a.id`, [id]);
const owed = async billId => Number((await h.db.one(`SELECT b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
  FROM ga_bills b WHERE b.id = $1`, [billId])).owed);
const checkAll = async (label, asOn) => {
  const r = await ok('GET', `/general-accounting/arap/check?book=${CI}${asOn ? `&as_on=${asOn}` : ''}`);
  assert.equal(r.ok, true, `${label}: open bills − on account ≠ balance for ${JSON.stringify(r.differing)}`);
  return r;
};
const party = async (side, ledger, asOn = '2027-03-31') => (await ok('GET', `/general-accounting/arap/open-items?book=${CI}&side=${side}&as_on=${asOn}&party=${ledger}`)).parties[0];
const carton = (qty, rate, extra = {}) => ({ ledger_id: L.sales, description: 'Printed carton (Demo)', hsn_sac: '48192010', qty, unit: 'pcs', rate, ...extra });

before(async () => {
  if (!ON) return;
  h = await gaBootPg('arap', { stakeholders: true });
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  G = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [strip(g.name), g.id]));
  const ledger = async (group, name, fields = {}) => {
    const r = await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: group, name }, 'acct');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const id = r.body.ledger.id;
    const cols = Object.keys(fields);
    if (cols.length) await h.db.q(`UPDATE ga_ledgers SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(fields)]);
    return id;
  };
  // customers: Himachal (inter-state), Punjab (intra), Delhi
  L.north = await ledger(G.SundryDebtors, 'Northwind Remedies Pvt Ltd (Demo)', { gstin: '02AAACN1234Q1ZM', state_code: '02', credit_days: 30, credit_limit: 100000 });
  L.blue = await ledger(G.SundryDebtors, 'Bluepeak Pharma LLP (Demo)', { gstin: '03AAKFB5678R1ZQ', state_code: '03', credit_days: 45 });
  L.corala = await ledger(G.SundryDebtors, 'Corala Healthcare (Demo)', { gstin: gstinOf('07', 'AAGFC6789K'), credit_days: 60 });
  L.walkin = await ledger(G.SundryDebtors, 'Walk-in Buyer (Demo)');
  // vendors
  L.grey = await ledger(G.SundryCreditors, 'Greyleaf Boards Pvt Ltd (Demo)', { gstin: '06AABCG4321T1ZC', credit_days: 30, tags: ['msme:micro'] });
  L.road = await ledger(G.SundryCreditors, 'Rapid Roadways Transport (Demo)', { gstin: '03ABQPR2468M1Z1', credit_days: 15, tds_rule_key: 'IN.TDS.393.CONTRACT' });
  L.ink = await ledger(G.SundryCreditors, 'Inkwell Colours (Demo)', { gstin: gstinOf('03', 'AAIFI1357L'), credit_days: 60, tags: ['msme:small'] });
  L.nopan = await ledger(G.SundryCreditors, 'Unregistered Loader (Demo)', { tds_rule_key: 'IN.TDS.393.CONTRACT' });
  // tax ledgers
  for (const [key, role, group, name] of [
    ['outCgst', 'output_cgst', G.DutiesTaxes, 'Output CGST (Demo)'], ['outSgst', 'output_sgst', G.DutiesTaxes, 'Output SGST (Demo)'],
    ['outIgst', 'output_igst', G.DutiesTaxes, 'Output IGST (Demo)'], ['inCgst', 'input_cgst', G.DutiesTaxes, 'Input CGST (Demo)'],
    ['inSgst', 'input_sgst', G.DutiesTaxes, 'Input SGST (Demo)'], ['inIgst', 'input_igst', G.DutiesTaxes, 'Input IGST (Demo)'],
    ['rcm', 'rcm_payable', G.DutiesTaxes, 'GST RCM Payable (Demo)'], ['tdsPay', 'tds_payable', G.DutiesTaxes, 'TDS Payable (Demo)'],
    ['tdsRec', 'tds_receivable', G.LoansAdvancesAsset, 'TDS Receivable (Demo)'], ['tcsPay', 'tcs_payable', G.DutiesTaxes, 'TCS Payable (Demo)'],
  ]) L[key] = await ledger(group, name, { tax_role: role });
  L.round = await ledger(G.IndirectExpenses, 'Round Off (Demo)');
  L.sales = await ledger(G.SalesAccounts, 'Sales of Cartons (Demo)');
  L.scrap = await ledger(G.SalesAccounts, 'Sale of Scrap (Demo)');
  L.board = await ledger(G.PurchaseAccounts, 'Board Purchases (Demo)');
  L.freight = await ledger(G.DirectExpenses, 'Freight Inward (Demo)');
  L.interest = await ledger(G.IndirectIncomes, 'Interest Received (Demo)');
  L.advgst = await ledger(G.LoansAdvancesAsset, 'GST on Advances (Demo)');
  L.bank = await ledger(G.BankAccounts, 'Demo Bank Current A/c (Demo)');
  // the rules in force (as the Compliance slice's registry will hold them, reviewed)
  const rule = async (area, key, params, from = '2025-04-01', version = 1, to = null) => (await h.db.one(
    `INSERT INTO ga_tax_rules (book_id, area, rule_key, version, title, params, applicability, effective_from, effective_to, status, reviewed_by_id, reviewed_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'test', $7, $8, 'active', $9, 'Test MD') RETURNING id`,
    [CI, area, key, version, `${key} (test)`, JSON.stringify(params), from, to, h.users.md.id])).id;
  RULE.carton12 = await rule('gst_rate', 'IN.GST.RATE.4819', { hsn_prefixes: ['481910', '481920'], rate: 12 }, '2025-04-01', 1, '2025-09-21');
  RULE.carton = await rule('gst_rate', 'IN.GST.RATE.4819', { hsn_prefixes: ['481910', '481920'], rate: 5 }, '2025-09-22', 2);
  RULE.board = await rule('gst_rate', 'IN.GST.RATE.4810', { hsn_prefixes: ['4810'], rate: 18 }, '2025-09-22');
  RULE.contract = await rule('tds_rate', 'IN.TDS.393.CONTRACT', { rates: { individual_huf: 1, company: 2, firm: 2, other: 2, no_pan: 20 }, threshold_single: 30000, threshold_aggregate: 100000, section: '393(1)', table_item: '6(i)' }, '2026-04-01');
  RULE.scrap = await rule('tcs_rate', 'IN.TCS.SCRAP', { rate: 1, hsn_prefixes: ['4707'] }, '2026-04-01');
  // a draft-only proposed rule never drives anything
  await h.db.q(`INSERT INTO ga_tax_rules (book_id, area, rule_key, title, params, applicability, effective_from) VALUES ($1, 'gst_rate', 'IN.GST.RATE.9999', 'proposed', '{"hsn_prefixes":["9997"],"rate":28}', 'test', '2025-01-01')`, [CI]);
  const roles = async key => (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, CI]))?.roles ?? [];
  const names = Object.fromEntries((await h.db.q('SELECT id, name FROM users')).map(u => [u.id, u.name]));
  ACT = {};
  for (const key of ['md', 'acct', 'appr2', 'viewer', 'staff', 'auditor', 'ca']) ACT[key] = { id: h.users[key].id, name: names[h.users[key].id], roles: await roles(key) };
});

after(async () => { await h?.close(); });

// ── The migration ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the slice migration: four tables with row-level security, the allocation column, idempotent on a replay', gate, async () => {
  const tables = await h.db.q(`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
    AND relname = ANY($1::text[]) ORDER BY relname`, [['ga_arap_forms', 'ga_arap_party_terms', 'ga_arap_settings', 'ga_tds_certificates']]);
  assert.deepEqual(tables.map(t => [t.relname, t.relrowsecurity]), [['ga_arap_forms', true], ['ga_arap_party_terms', true], ['ga_arap_settings', true], ['ga_tds_certificates', true]]);
  const col = await h.db.one(`SELECT data_type FROM information_schema.columns WHERE table_name = 'ga_allocations' AND column_name = 'undone_by_voucher_id'`);
  assert.equal(col.data_type, 'integer');
  const fs = await import('node:fs');
  const sql = fs.readFileSync(new URL('../../supabase/migrations/20261120132000_ga_arap.sql', import.meta.url), 'utf8');
  await h.db.q(sql);   // a replay changes nothing and refuses nothing
  assert.match(sql, /NOT applied to any remote database/);
});

// ── Building without saving ──────────────────────────────────────────────────────────────────────────────────────────

test('the preview computes the GST from the ACTIVE rule for the HSN, inter-state as IGST, and writes nothing', gate, async () => {
  const was = await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_vouchers) v, (SELECT COUNT(*)::int FROM ga_audit_log) a');
  const { preview } = await ok('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'sales_invoice', form: {
    party_ledger_id: L.north, date: '2027-01-05', lines: [carton('25000', '2.35'), carton('12000', '1.4')],
  } }, 'viewer');
  assert.deepEqual(preview.problems, []);
  assert.equal(preview.totals.taxable_paise, 7555000);
  assert.equal(preview.totals.igst_paise, 377750);              // 5% of ₹75,550 (the v2 rule, not the retired 12%)
  assert.deepEqual([preview.totals.cgst_paise, preview.totals.sgst_paise, preview.totals.intra, preview.totals.place_of_supply], [0, 0, false, '02']);
  assert.equal(preview.totals.invoice_total_paise, 7932800);    // ₹79,327.50 rounded to ₹79,328
  assert.equal(preview.totals.round_off_paise, 50);
  assert.equal(preview.debit_paise, preview.credit_paise);
  assert.deepEqual(preview.lines.map(l => l.role), ['party', 'item', 'item', 'tax', 'round_off']);
  assert.equal(preview.taxes[0].rule_key, 'IN.GST.RATE.4819');
  assert.equal(preview.taxes[0].rule_id, RULE.carton);
  assert.equal(preview.items[0].gst_rate, 5);
  assert.equal(preview.lines[0].due_date, '2027-02-04', 'thirty days of credit');
  assert.deepEqual(await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_vouchers) v, (SELECT COUNT(*)::int FROM ga_audit_log) a'), was);
});

test('no active rule for an HSN: the person picks the rate and confirms it; a rate other than the rule\'s needs the same', gate, async () => {
  const pv = form => ok('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'sales_invoice', form }).then(b => b.preview);
  const base = { party_ledger_id: L.blue, date: '2027-01-05' };
  let p = await pv({ ...base, lines: [{ ledger_id: L.sales, description: 'Sleeve (Demo)', hsn_sac: '39232990', amount_paise: 100000 }] });
  assert.match(p.problems[0].message, /No active rule for HSN 39232990 — pick the rate and confirm it/);
  p = await pv({ ...base, lines: [{ ledger_id: L.sales, hsn_sac: '39232990', amount_paise: 100000, gst_rate: 18 }] });
  assert.match(p.problems[0].message, /No active rule for HSN 39232990 — confirm the rate \(18%\)/);
  assert.equal(p.problems[0].field, 'lines[0].rate_confirmed');
  p = await pv({ ...base, lines: [{ ledger_id: L.sales, hsn_sac: '39232990', amount_paise: 100000, gst_rate: 18, rate_confirmed: true }] });
  assert.deepEqual(p.problems, []);
  assert.deepEqual([p.totals.cgst_paise, p.totals.sgst_paise], [9000, 9000], 'intra-state: Punjab to Punjab');
  assert.ok(p.warnings.some(w => w.kind === 'rate_confirmed'));
  // a proposed rule is no rule
  p = await pv({ ...base, lines: [{ ledger_id: L.sales, hsn_sac: '99971', amount_paise: 100000 }] });
  assert.match(p.problems[0].message, /No active rule/);
  // against the rule: refused until confirmed, then used with a warning
  p = await pv({ ...base, lines: [carton('100', '10', { gst_rate: 12 })] });
  assert.match(p.problems[0].message, /says 5% for HSN 48192010\. Leave the rate to the rule, or confirm 12%/);
  p = await pv({ ...base, lines: [carton('100', '10', { gst_rate: 12, rate_confirmed: true })] });
  assert.equal(p.totals.cgst_paise + p.totals.sgst_paise, 12000);
  assert.ok(p.warnings.some(w => w.kind === 'rate_overridden'));
  // an odd paisa goes to CGST, and the whole is the IGST figure
  p = await pv({ ...base, lines: [{ ledger_id: L.sales, hsn_sac: '48192010', amount_paise: 1010 }] });
  assert.deepEqual([p.totals.cgst_paise, p.totals.sgst_paise], [26, 25]);
  // shapes refused at once, and missing things said as problems
  const bad = await call('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'sales_invoice', form: { lines: [{ qty: 'lots' }] } });
  assert.deepEqual([bad.status, bad.body.code], [400, 'GA_BAD_INPUT']);
  p = await pv({ lines: [] });
  assert.deepEqual(p.problems.map(x => x.field), ['party_ledger_id', 'date']);
  p = await pv({ ...base, party_ledger_id: L.grey, lines: [carton('1', '1')] });
  assert.match(p.problems[0].message, /vendor's ledger; a sales invoice is for a customer/);
});

// ── Sales, receipts, notes ───────────────────────────────────────────────────────────────────────────────────────────

const S = {};

test('a sales invoice posts and raises one bill: ref = its number, due by the credit days, the credit limit warned and never refused', gate, async () => {
  const saved = await entry('sales_invoice', { party_ledger_id: L.north, date: '2027-01-05', lines: [carton('25000', '2.35'), carton('12000', '1.4')] });
  assert.equal(saved.voucher.status, 'draft');
  assert.ok(saved.warnings.some(w => w.kind === 'credit_limit' && /over its credit limit of ₹1,00,000\.00/.test(w.message)) === false, 'under the limit');
  const form = await h.db.one('SELECT kind, settlement, party_ledger_id FROM ga_arap_forms WHERE voucher_id = $1', [saved.voucher.id]);
  assert.deepEqual(form, { kind: 'sales_invoice', settlement: 'new_ref', party_ledger_id: L.north });
  const posted = await submit(saved.voucher.id);
  assert.equal(posted.status, 'posted');
  assert.match(posted.number, /^CI-SV-2627-\d{4}$/);
  const bills = await billsOf(posted.id);
  assert.deepEqual(bills.map(b => [b.ledger_id, b.side, b.bill_ref, b.bill_date, b.due_date, b.amount, b.kind, b.status, b.line_no]),
    [[L.north, 'receivable', posted.number, '2027-01-05', '2027-02-04', '79328.00', 'invoice', 'open', 1]]);
  const taxes = await h.db.q('SELECT line_no, tax_kind, direction, rule_id, igst::text, place_of_supply, supply_type, party_gstin FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id', [posted.id]);
  assert.deepEqual(taxes.map(t => [t.line_no, t.tax_kind, t.direction, t.rule_id, t.place_of_supply, t.supply_type, t.party_gstin]),
    [[2, 'gst', 'outward', RULE.carton, '02', 'b2b', '02AAACN1234Q1ZM'], [3, 'gst', 'outward', RULE.carton, '02', 'b2b', '02AAACN1234Q1ZM']]);
  const audit = await h.db.q(`SELECT entity, action, source FROM ga_audit_log WHERE (entity = 'bill' AND entity_id = $1) OR (entity = 'arap_entry' AND entity_id = $2) ORDER BY id`, [bills[0].id, posted.id]);
  assert.deepEqual(audit, [{ entity: 'arap_entry', action: 'create', source: 'ui' }, { entity: 'bill', action: 'create', source: 'system' }]);
  S.inv1 = posted;
  // a second invoice takes Northwind over its limit: warned, saved all the same
  const over = await entry('sales_invoice', { party_ledger_id: L.north, date: '2027-01-12', lines: [carton('10000', '2.5')] });
  assert.ok(over.warnings.some(w => w.kind === 'credit_limit' && /over its credit limit of ₹1,00,000\.00 by/.test(w.message)), JSON.stringify(over.warnings));
  S.inv2 = await submit(over.voucher.id);
  S.inv2bill = (await billsOf(S.inv2.id))[0];
  // and one for Bluepeak, intra-state
  S.inv3 = await post('sales_invoice', { party_ledger_id: L.blue, date: '2027-01-08', lines: [carton('40000', '1.85')] });
  const t3 = await h.db.q('SELECT cgst::text, sgst::text, igst::text FROM ga_voucher_taxes WHERE voucher_id = $1', [S.inv3.id]);
  assert.deepEqual(t3, [{ cgst: '1850.00', sgst: '1850.00', igst: '0.00' }]);
  assert.equal((await billsOf(S.inv3.id))[0].amount, '77700.00');
  assert.equal((await billsOf(S.inv3.id))[0].due_date, '2027-02-22', 'forty-five days');
  await checkAll('after three invoices');
});

test('a receipt settles Auto, oldest due first; its customer TDS goes to TDS receivable; the rest stays on account', gate, async () => {
  const bank = 7932800 - 7555 + 2000000;      // all of the first invoice, net of the customer's TDS, and ₹20,000 more
  const r = await post('receipt', {
    party_ledger_id: L.north, date: '2027-01-20', bank_ledger_id: L.bank, amount_paise: bank, tds_paise: 7555, tds_base_paise: 7555000,
    tds_section: '194Q', tds_rule_key: 'IN.TDS.393.GOODS', settlement: { mode: 'auto' }, instrument: { kind: 'neft', number: 'NEFT-DEMO-1' },
  });
  assert.equal(r.status, 'posted');
  assert.equal(r.reference, 'NEFT NEFT-DEMO-1');
  const lines = await h.db.q('SELECT ledger_id, debit::text, credit::text FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [r.id]);
  assert.deepEqual(lines, [
    { ledger_id: L.bank, debit: ((bank) / 100).toFixed(2), credit: '0.00' },
    { ledger_id: L.tdsRec, debit: '75.55', credit: '0.00' },
    { ledger_id: L.north, debit: '0.00', credit: ((bank + 7555) / 100).toFixed(2) },
  ]);
  const tds = await h.db.one(`SELECT direction, withheld::text, rate::text, taxable_value::text, rule_key, section_code, party_pan FROM ga_voucher_taxes WHERE voucher_id = $1`, [r.id]);
  assert.deepEqual(tds, { direction: 'receivable', withheld: '75.55', rate: '0.1000', taxable_value: '75550.00', rule_key: 'IN.TDS.393.GOODS', section_code: '194Q', party_pan: 'AAACN1234Q' });
  const allocs = await h.db.q('SELECT bill_id, amount::text, method FROM ga_allocations WHERE voucher_id = $1 ORDER BY id', [r.id]);
  const first = (await billsOf(S.inv1.id))[0];
  assert.deepEqual(allocs, [{ bill_id: first.id, amount: '79328.00', method: 'auto' }, { bill_id: S.inv2bill.id, amount: '20000.00', method: 'auto' }]);
  assert.equal((await billsOf(S.inv1.id))[0].status, 'settled');
  assert.equal(await owed(S.inv2bill.id), 26250 - 20000);
  S.r1 = r;
  await checkAll('after an Auto receipt');
});

test('Pick: a part payment against a chosen bill, an over-allocation trimmed, and an advance kept on account', gate, async () => {
  const bill = (await billsOf(S.inv3.id))[0];
  // the preview says what Pick will do, trimming never refusing
  const { preview } = await ok('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'receipt', form: {
    party_ledger_id: L.blue, date: '2027-01-25', bank_ledger_id: L.bank, amount_paise: 9000000, settlement: { mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 9000000 }] },
  } });
  assert.deepEqual(preview.problems, []);
  assert.ok(preview.warnings.some(w => w.kind === 'pick_trimmed'));
  assert.ok(preview.warnings.some(w => w.kind === 'pick_left' && /₹12,300\.00 isn't set against any bill/.test(w.message)));
  // a part payment
  const part = await post('receipt', { party_ledger_id: L.blue, date: '2027-01-25', bank_ledger_id: L.bank, amount_paise: 5000000,
    settlement: { mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 5000000 }] } });
  assert.deepEqual((await h.db.q('SELECT amount::text, method FROM ga_allocations WHERE voucher_id = $1', [part.id])), [{ amount: '50000.00', method: 'pick' }]);
  assert.equal(await owed(bill.id), 27700);
  assert.equal((await billsOf(S.inv3.id))[0].status, 'open', 'part paid stays open');
  // an over-allocation, trimmed at posting
  const over = await post('receipt', { party_ledger_id: L.blue, date: '2027-01-28', bank_ledger_id: L.bank, amount_paise: 3000000,
    settlement: { mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 3000000 }] } });
  assert.deepEqual((await h.db.q('SELECT amount::text FROM ga_allocations WHERE voucher_id = $1', [over.id])), [{ amount: '27700.00' }]);
  const blue = await party('receivable', L.blue);
  assert.deepEqual([blue.open_paise, blue.on_account_paise, blue.balance_paise], [0, 230000, -230000]);
  // an advance from a walk-in buyer with no bills: on account, and the GST on an advance for services booked (Confirm)
  const adv = await entry('receipt', { party_ledger_id: L.walkin, date: '2027-01-26', bank_ledger_id: L.bank, amount_paise: 1180000,
    settlement: { mode: 'advance' }, advance_gst: { apply: true, hsn_sac: '998912', gst_rate: 18, rate_confirmed: true, adjust_ledger_id: L.advgst } });
  assert.ok(adv.warnings.some(w => w.kind === 'advance_gst_confirm'));
  assert.equal(adv.preview.totals.party_paise, 1180000);
  const advLines = adv.preview.lines.map(l => [l.role, l.debit_paise, l.credit_paise]);
  assert.deepEqual(advLines, [['bank', 1180000, 0], ['party', 0, 1180000], ['advance_gst', 180000, 0], ['tax', 0, 90000], ['tax', 0, 90000]]);
  const posted = await submit(adv.voucher.id);
  assert.equal((await h.db.q('SELECT COUNT(*)::int AS n FROM ga_allocations WHERE voucher_id = $1', [posted.id]))[0].n, 0);
  assert.equal((await h.db.one('SELECT settlement FROM ga_arap_forms WHERE voucher_id = $1', [posted.id])).settlement, 'advance');
  S.advance = posted;
  await checkAll('after Pick and an advance');
});

test('an invoice that adjusts money on account takes the advance against its new bill when it posts', gate, async () => {
  const inv = await entry('sales_invoice', { party_ledger_id: L.walkin, date: '2027-02-02', adjust_on_account: true, place_of_supply: '03',
    lines: [carton('2000', '5')] });
  assert.ok(inv.warnings.some(w => w.kind === 'on_account_used'), JSON.stringify(inv.warnings));
  assert.ok(inv.warnings.some(w => w.kind === 'no_gstin') === false, 'a buyer with no GSTIN is B2C');
  assert.equal(inv.preview.taxes[0].supply_type, 'b2c');
  // the advance carried GST (18% on services, inside its ₹11,800): the share of it on the ₹10,500 this invoice takes comes back from the
  // GST-on-advances ledger (GSTR-1 Table 11B), Dr output CGST and SGST, Cr GST on advances, on a tax row of its own
  const share = Math.round(180000 * 1050000 / 1180000);
  assert.equal(share, 160169);
  const adj = inv.preview.taxes.find(t => t.section_code === 'advance_adjustment');
  assert.ok(adj, JSON.stringify(inv.preview.taxes));
  assert.deepEqual([adj.taxable_value_paise, adj.cgst_paise + adj.sgst_paise, adj.igst_paise, adj.hsn_sac, adj.place_of_supply], [1050000 - share, share, 0, '998912', '03']);
  assert.deepEqual(inv.preview.lines.filter(l => l.role === 'advance_gst').map(l => [l.ledger_id, l.debit_paise, l.credit_paise]), [[L.advgst, 0, share]]);
  assert.ok(inv.warnings.some(w => w.kind === 'advance_gst_adjusted'), JSON.stringify(inv.warnings));
  const posted = await submit(inv.voucher.id);
  assert.deepEqual((await h.db.q(`SELECT section_code, (cgst + sgst)::text AS gst FROM ga_voucher_taxes WHERE voucher_id = $1 AND section_code = 'advance_adjustment'`, [posted.id])),
    [{ section_code: 'advance_adjustment', gst: (share / 100).toFixed(2) }], 'kept on the posted invoice');
  const advGst = await h.db.one('SELECT COALESCE(SUM(ln.debit - ln.credit), 0)::text AS bal FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id WHERE ln.ledger_id = $1 AND v.status = $2', [L.advgst, 'posted']);
  assert.equal(advGst.bal, ((180000 - share) / 100).toFixed(2), 'what is left on GST on advances is the GST of the money still on account');
  const bill = (await billsOf(posted.id))[0];
  const taken = await h.db.q('SELECT voucher_id, amount::text, method FROM ga_allocations WHERE bill_id = $1', [bill.id]);
  assert.deepEqual(taken, [{ voucher_id: S.advance.id, amount: '10500.00', method: 'auto' }]);
  assert.equal((await billsOf(posted.id))[0].status, 'settled');
  const walkin = await party('receivable', L.walkin);
  assert.deepEqual([walkin.open_paise, walkin.on_account_paise], [0, 1180000 - 1050000]);
  await checkAll('after adjusting an advance');
});

test('a credit note against an invoice: the accountant\'s waits for an Approver, and once approved it settles that invoice', gate, async () => {
  const inv = await post('sales_invoice', { party_ledger_id: L.corala, date: '2027-01-09', lines: [carton('18000', '2.5')] });
  const bill = (await billsOf(inv.id))[0];
  assert.equal(bill.amount, '47250.00');
  const cn = await entry('credit_note', { party_ledger_id: L.corala, date: '2027-01-16', against_voucher_id: inv.id,
    lines: [carton('600', '2.5', { description: 'Returned, print fault (Demo)' })] });
  assert.deepEqual(cn.preview.allocation_plan, { mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 157500 }] });
  assert.deepEqual(cn.preview.lines.map(l => [l.role, l.debit_paise, l.credit_paise]), [['party', 0, 157500], ['item', 150000, 0], ['tax', 7500, 0]]);
  const waiting = await submit(cn.voucher.id);
  assert.equal(waiting.status, 'submitted');
  assert.equal((await allocsOf(cn.voucher.id)).length, 0, 'nothing happens to the bills while it waits');
  const posted = await approve(cn.voucher.id);
  assert.equal(posted.status, 'posted');
  assert.equal(await owed(bill.id), 45675, 'rupees: ₹47,250 less the note');
  assert.equal((await h.db.one('SELECT made_by FROM ga_allocations WHERE voucher_id = $1', [posted.id])).made_by, ACT.md.name, 'in the Approver\'s name');
  // a note against another party's invoice, or against nothing, is refused
  const wrong = await call('POST', '/general-accounting/arap/entries', { book_id: CI, kind: 'credit_note', client_key: randomUUID(), form: {
    party_ledger_id: L.blue, date: '2027-01-16', against_voucher_id: inv.id, lines: [carton('1', '1')] } });
  assert.deepEqual([wrong.status, wrong.body.code], [400, 'GA_BAD_INPUT']);
  assert.match(wrong.body.error, /is another party's/);
  S.corala = { inv, bill };
  await checkAll('after a credit note');
});

// ── Purchases, TDS, payments ─────────────────────────────────────────────────────────────────────────────────────────

test('a purchase bill: the vendor\'s bill number is the bill, input IGST from the rule, an MSME vendor warned of its 45 days', gate, async () => {
  const saved = await entry('purchase_bill', { party_ledger_id: L.grey, date: '2027-01-04', bill_ref: 'GB/2207', bill_date: '2027-01-03',
    lines: [{ ledger_id: L.board, description: 'Coated board 300 gsm (Demo)', hsn_sac: '48109200', qty: '18500', unit: 'kg', rate: '10' }] });
  assert.ok(saved.warnings.some(w => w.kind === 'msme' && /pay by 2027-02-02 \(30 days, MSMED Act s\.15\)/.test(w.message)), JSON.stringify(saved.warnings));
  const lines = saved.preview.lines.map(l => [l.role, l.ledger_id, l.debit_paise, l.credit_paise, l.bill_ref]);
  assert.deepEqual(lines, [['party', L.grey, 0, 21830000, 'GB/2207'], ['item', L.board, 18500000, 0, null], ['tax', L.inIgst, 3330000, 0, null]]);
  const posted = await submit(saved.voucher.id);
  const bills = await billsOf(posted.id);
  assert.deepEqual(bills.map(b => [b.side, b.bill_ref, b.bill_date, b.due_date, b.amount, b.kind]), [['payable', 'GB/2207', '2027-01-03', '2027-02-02', '218300.00', 'bill']]);
  // the same vendor bill number again: warned in the preview, and kept apart at posting
  const again = await entry('purchase_bill', { party_ledger_id: L.grey, date: '2027-01-05', bill_ref: 'GB/2207', bill_date: '2027-01-03',
    lines: [{ ledger_id: L.board, hsn_sac: '4810', amount_paise: 100000 }] });
  assert.ok(again.warnings.some(w => w.kind === 'duplicate_bill'));
  const dup = await submit(again.voucher.id);
  assert.equal((await billsOf(dup.id))[0].bill_ref, `GB/2207 (${dup.number})`);
  S.grey = { bill: posted, billRow: bills[0], dup };
  await checkAll('after purchase bills');
});

test('TDS on a contractor\'s bill: 1% for an individual (PAN 4th letter P), reverse charge GST, the vendor credited net', gate, async () => {
  const saved = await entry('purchase_bill', { party_ledger_id: L.road, date: '2027-01-10', bill_ref: 'RRT/045', bill_date: '2027-01-10', reverse_charge: true,
    lines: [{ ledger_id: L.freight, description: 'Goods transport (Demo)', hsn_sac: '996511', amount_paise: 4200000, gst_rate: 5, rate_confirmed: true }],
    tds: { apply: true } });
  const roles = saved.preview.lines.map(l => [l.role, l.ledger_id, l.debit_paise, l.credit_paise]);
  assert.deepEqual(roles, [
    ['party', L.road, 0, 4158000], ['item', L.freight, 4200000, 0], ['tax', L.inCgst, 105000, 0], ['tax', L.inSgst, 105000, 0],
    ['tax', L.rcm, 0, 210000], ['tds', L.tdsPay, 0, 42000],
  ]);
  const tds = saved.preview.taxes.find(t => t.tax_kind === 'tds');
  assert.deepEqual([tds.rule_id, tds.rate, tds.withheld_paise, tds.deductee_kind, tds.party_pan, tds.section_code], [RULE.contract, '1.0000', 42000, 'individual_huf', 'ABQPR2468M', '393(1) 6(i)']);
  assert.ok(saved.preview.taxes.filter(t => t.tax_kind === 'gst').every(t => t.reverse_charge && t.supply_type === 'rcm'));
  const posted = await submit(saved.voucher.id);
  assert.equal((await billsOf(posted.id))[0].amount, '41580.00');
  // As the Compliance slice's returns read it: the reference is the vendor's bill number; every stored tax figure positive; the
  // GST rows with GSTIN, place, supply, HSN, ITC and reverse charge; the TDS row with its rule, section, PAN, kind, base and amount.
  assert.equal((await h.db.one('SELECT reference FROM ga_vouchers WHERE id = $1', [posted.id])).reference, 'RRT/045');
  const stored = await h.db.q(
    `SELECT tax_kind, direction, rule_key, section_code, party_pan, deductee_kind, rate::text, taxable_value::text, withheld::text, cgst::text, sgst::text,
            igst::text, itc_eligibility, reverse_charge, supply_type, hsn_sac, party_gstin, place_of_supply
       FROM ga_voucher_taxes WHERE voucher_id = $1 ORDER BY id`, [posted.id]);
  assert.ok(stored.every(t => [t.taxable_value, t.withheld, t.cgst, t.sgst, t.igst].every(v => Number(v) >= 0)));
  assert.deepEqual(stored.map(t => [t.tax_kind, t.direction]), [['gst', 'inward'], ['tds', 'payable']]);
  const [gstRow, tdsRow] = stored;
  assert.deepEqual([gstRow.party_gstin, gstRow.place_of_supply, gstRow.supply_type, gstRow.hsn_sac, gstRow.itc_eligibility, gstRow.reverse_charge, gstRow.cgst, gstRow.sgst],
    ['03ABQPR2468M1Z1', '03', 'rcm', '996511', 'eligible', true, '1050.00', '1050.00']);
  assert.deepEqual([tdsRow.rule_key, tdsRow.section_code, tdsRow.party_pan, tdsRow.deductee_kind, tdsRow.rate, tdsRow.taxable_value, tdsRow.withheld],
    ['IN.TDS.393.CONTRACT', '393(1) 6(i)', 'ABQPR2468M', 'individual_huf', '1.0000', '42000.00', '420.00']);
  // below the thresholds: TDS may not be due, said and not refused
  const small = await ok('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'purchase_bill', form: {
    party_ledger_id: L.road, date: '2027-02-10', bill_ref: 'RRT/046', lines: [{ ledger_id: L.freight, hsn_sac: '996511', amount_paise: 1000000, gst_rate: 5, rate_confirmed: true }],
    tds: { apply: true } } });
  assert.ok(small.preview.warnings.some(w => w.kind === 'tds_below_threshold' && /₹42,000\.00 so far/.test(w.message)), 'under ₹30,000 a bill and ₹1,00,000 in the year (₹42,000 so far)');
  // no PAN: the rule's no-PAN rate
  const nopan = await ok('POST', '/general-accounting/arap/preview', { book_id: CI, kind: 'purchase_bill', form: {
    party_ledger_id: L.nopan, date: '2027-02-10', bill_ref: 'UL/1', lines: [{ ledger_id: L.freight, tax_type: 'non_gst', amount_paise: 5000000 }],
    tds: { apply: true } } });
  assert.equal(nopan.preview.totals.tds_paise, 1000000, '20% without a PAN');
  assert.ok(nopan.preview.warnings.some(w => w.kind === 'tds_no_pan'));
  S.road = posted;
  await checkAll('after a TDS bill');
});

test('a lower-deduction certificate covers what is left of its limit at its rate, is consumed when the bill posts and given back on reversal', gate, async () => {
  const cert = await ok('POST', '/general-accounting/arap/tds-certificates', { book_id: CI, ledger_id: L.road, rule_key: 'IN.TDS.393.CONTRACT',
    certificate_no: 'LDC-DEMO-01', rate: '0.5', valid_from: '2026-04-01', valid_to: '2027-03-31', amount_limit_paise: 5000000 });
  const dupe = await call('POST', '/general-accounting/arap/tds-certificates', { book_id: CI, ledger_id: L.road, rule_key: 'IN.TDS.393.CONTRACT',
    certificate_no: 'ldc-demo-01', rate: '0.5', valid_from: '2026-04-01', valid_to: '2027-03-31', amount_limit_paise: 5000000 });
  assert.deepEqual([dupe.status, dupe.body.code], [409, 'GA_EXISTS']);
  const notVendor = await call('POST', '/general-accounting/arap/tds-certificates', { book_id: CI, ledger_id: L.north, rule_key: 'X', certificate_no: 'Y',
    rate: 1, valid_from: '2026-04-01', valid_to: '2027-03-31', amount_limit_paise: 100 });
  assert.equal(notVendor.status, 409);
  assert.equal((await call('POST', '/general-accounting/arap/tds-certificates', { book_id: CI, ledger_id: L.road, rule_key: 'X', certificate_no: 'Z',
    rate: 1, valid_from: '2026-04-01', valid_to: '2027-03-31', amount_limit_paise: 100 }, 'viewer')).status, 403);
  const saved = await entry('purchase_bill', { party_ledger_id: L.road, date: '2027-01-20', bill_ref: 'RRT/050', bill_date: '2027-01-20',
    lines: [{ ledger_id: L.freight, hsn_sac: '996511', amount_paise: 8000000, tax_type: 'exempt' }], tds: { apply: true } });
  const parts = saved.preview.taxes.filter(t => t.tax_kind === 'tds').map(t => [t.taxable_value_paise, t.rate, t.withheld_paise]);
  assert.deepEqual(parts, [[5000000, '0.5000', 25000], [3000000, '1.0000', 30000]]);
  assert.deepEqual(saved.preview.certificate, { id: cert.certificate.id, base_paise: 5000000 });
  const posted = await submit(saved.voucher.id);
  assert.equal((await h.db.one('SELECT consumed::text FROM ga_tds_certificates WHERE id = $1', [cert.certificate.id])).consumed, '50000.00');
  const list = await ok('GET', `/general-accounting/arap/tds-certificates?book=${CI}&as_on=2027-01-25`);
  assert.deepEqual([list.certificates[0].left_paise, list.certificates[0].in_force], [0, true]);
  const reversal = await ok('POST', `/general-accounting/vouchers/${posted.id}/reverse`, { date: '2027-01-21', reason: 'entered twice' }, 'md');
  assert.equal(reversal.voucher.status, 'posted');
  assert.equal((await h.db.one('SELECT consumed::text FROM ga_tds_certificates WHERE id = $1', [cert.certificate.id])).consumed, '0.00');
  assert.deepEqual((await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'tds_certificate' AND entity_id = $1 ORDER BY id`, [cert.certificate.id])).map(a => a.action),
    ['create', 'consume', 'release']);
  const edited = await ok('PUT', `/general-accounting/arap/tds-certificates/${cert.certificate.id}`, { active: false });
  assert.equal(edited.certificate.active, false);
  await checkAll('after a certificate');
});

test('payments: a part payment posts; one above the approval limit waits, and settles its bills only when an Approver passes it', gate, async () => {
  const bill = S.grey.billRow;
  const p1 = await post('payment', { party_ledger_id: L.grey, date: '2027-01-18', bank_ledger_id: L.bank, amount_paise: 6000000,
    settlement: { mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 6000000 }] } });
  assert.equal(p1.status, 'posted');
  assert.equal(await owed(bill.id), 158300);
  const p2 = await entry('payment', { party_ledger_id: L.grey, date: '2027-01-25', bank_ledger_id: L.bank, amount_paise: 20000000, settlement: { mode: 'auto' } });
  const waiting = await submit(p2.voucher.id);
  assert.equal(waiting.status, 'submitted', 'over ₹1,00,000: an Approver passes it');
  const docs = await ok('GET', `/general-accounting/arap/documents?book=${CI}&side=payable&list=payments`);
  assert.equal(docs.documents.find(d => d.id === p2.voucher.id).status, 'submitted');
  assert.equal(await owed(bill.id), 158300, 'nothing settled while it waits');
  const posted = await approve(p2.voucher.id);
  assert.equal(posted.status, 'posted');
  assert.equal(await owed(bill.id), 0);
  const grey = await party('payable', L.grey);
  // the duplicate bill (₹1,000 + 18%) is settled too, oldest first; the rest is an advance to the vendor
  assert.deepEqual([grey.open_paise, grey.on_account_paise], [0, 20000000 - 158300 * 100 - 118000]);
  S.p2 = posted;
  await checkAll('after payments');
});

test('a debit note to a vendor against its bill settles that bill; TDS on a payment of an advance is deducted at payment', gate, async () => {
  const ink = await post('purchase_bill', { party_ledger_id: L.ink, date: '2027-02-01', bill_ref: 'INK/77', bill_date: '2027-02-01',
    lines: [{ ledger_id: L.board, description: 'Inks (Demo)', hsn_sac: '3215', amount_paise: 500000, gst_rate: 18, rate_confirmed: true }] });
  const inkBill = (await billsOf(ink.id))[0];
  assert.equal(inkBill.amount, '5900.00');
  const dn = await entry('vendor_debit_note', { party_ledger_id: L.ink, date: '2027-02-05', against_voucher_id: ink.id,
    lines: [{ ledger_id: L.board, description: 'Rate difference (Demo)', hsn_sac: '3215', amount_paise: 50000, gst_rate: 18, rate_confirmed: true }] });
  assert.deepEqual(dn.preview.lines.map(l => [l.role, l.debit_paise, l.credit_paise]), [['party', 59000, 0], ['item', 0, 50000], ['tax', 0, 4500], ['tax', 0, 4500]]);
  await approve((await submit(dn.voucher.id)).id);
  assert.equal(await owed(inkBill.id), 5900 - 590);
  // TDS on an advance paid to the contractor
  const adv = await entry('payment', { party_ledger_id: L.road, date: '2027-02-08', bank_ledger_id: L.bank, amount_paise: 5000000,
    settlement: { mode: 'advance' }, tds: { apply: true } });
  assert.deepEqual(adv.preview.lines.map(l => [l.role, l.debit_paise, l.credit_paise]), [['party', 5000000, 0], ['bank', 0, 4950000], ['tds', 0, 50000]]);
  await submit(adv.voucher.id);
  await checkAll('after a vendor debit note and an advance');
});

// ── Reversal, and allocations redone ─────────────────────────────────────────────────────────────────────────────────

test('reversing an invoice cancels its bill and puts the money that settled it back on account; reversing a receipt reopens its bills', gate, async () => {
  // Northwind: the receipt S.r1 settled the first invoice and part of the second
  const second = S.inv2bill.id;
  const rev = await ok('POST', `/general-accounting/vouchers/${S.inv2.id}/reverse`, { date: '2027-02-10', reason: 'wrong customer' }, 'md');
  assert.equal(rev.voucher.status, 'posted');
  const bill = (await billsOf(S.inv2.id))[0];
  assert.deepEqual([bill.status], ['cancelled']);
  const undone = await h.db.q('SELECT status, undone_by_voucher_id, undo_reason FROM ga_allocations WHERE bill_id = $1', [second]);
  assert.deepEqual(undone, [{ status: 'undone', undone_by_voucher_id: rev.voucher.id, undo_reason: `Reversed by ${rev.voucher.number}` }]);
  let north = await party('receivable', L.north);
  assert.deepEqual([north.open_paise, north.on_account_paise], [0, 2000000], 'the ₹20,000 is on account again');
  // as on a day before the reversal, the invoice is still there and the receipt still settled it
  const was = await party('receivable', L.north, '2027-02-01');
  assert.deepEqual([was.open_paise, was.on_account_paise], [625000, 0]);
  await checkAll('as on the day before the reversal', '2027-02-01');
  // the receipt reversed: the first invoice opens again, all of it
  const rev2 = await ok('POST', `/general-accounting/vouchers/${S.r1.id}/reverse`, { date: '2027-02-11', reason: 'cheque returned' }, 'md');
  assert.equal(rev2.voucher.status, 'posted');
  assert.equal((await billsOf(S.inv1.id))[0].status, 'open');
  north = await party('receivable', L.north);
  assert.deepEqual([north.open_paise, north.on_account_paise, north.balance_paise], [7932800, 0, 7932800]);
  await checkAll('after two reversals');
  await checkAll('as on the day between them', '2027-02-10');
});

test('allocations are undone and made again without reversing anything; Pick trims, never refuses; a reason is required to undo', gate, async () => {
  const { inv, bill } = S.corala;
  const r = await post('receipt', { party_ledger_id: L.corala, date: '2027-02-12', bank_ledger_id: L.bank, amount_paise: 1000000, settlement: { mode: 'on_account' } });
  assert.equal((await allocsOf(r.id)).length, 0);
  // allocate it now, asking for more than there is
  const made = await ok('POST', '/general-accounting/allocations', { book_id: CI, voucher_id: r.id, mode: 'pick', bills: [{ bill_id: bill.id, amount_paise: 99999999 }] });
  assert.deepEqual(made.allocations.map(a => [a.bill_id, a.amount_paise, a.method]), [[bill.id, 1000000, 'pick']]);
  assert.ok(made.warnings.some(w => w.kind === 'trimmed'));
  assert.deepEqual(made.on_account, [{ ledger_id: L.corala, left_paise: 0 }]);
  // nothing left: an answer, not a refusal
  const again = await ok('POST', '/general-accounting/allocations', { book_id: CI, voucher_id: r.id, mode: 'auto' });
  assert.deepEqual([again.allocations.length, again.warnings[0].kind], [0, 'nothing']);
  // undo needs a reason, then the bill owes the money again
  const id = made.allocations[0].id;
  const noReason = await call('POST', `/general-accounting/allocations/${id}/undo`, {});
  assert.deepEqual([noReason.status, noReason.body.code], [400, 'GA_REASON_REQUIRED']);
  const undone = await ok('POST', `/general-accounting/allocations/${id}/undo`, { reason: 'set against the wrong bill' });
  assert.equal(undone.allocation.status, 'undone');
  assert.equal(undone.bill.status, 'open');
  assert.equal(await owed(bill.id), 45675);
  const twice = await call('POST', `/general-accounting/allocations/${id}/undo`, { reason: 'again' });
  assert.equal(twice.status, 409);
  // and made again, Auto
  const redo = await ok('POST', '/general-accounting/allocations', { book_id: CI, voucher_id: r.id, mode: 'auto' });
  assert.equal(redo.allocations[0].amount_paise, 1000000);
  assert.deepEqual((await h.db.q(`SELECT action, source FROM ga_audit_log WHERE entity = 'allocation' AND entity_id = $1 ORDER BY id`, [id])),
    [{ action: 'create', source: 'ui' }, { action: 'undo', source: 'ui' }]);
  // a viewer may not; a draft has no money to allocate
  assert.equal((await call('POST', '/general-accounting/allocations', { book_id: CI, voucher_id: r.id, mode: 'auto' }, 'viewer')).status, 403);
  const draft = await entry('receipt', { party_ledger_id: L.corala, date: '2027-02-13', bank_ledger_id: L.bank, amount_paise: 100, settlement: { mode: 'on_account' } });
  assert.equal((await call('POST', '/general-accounting/allocations', { book_id: CI, voucher_id: draft.voucher.id, mode: 'auto' })).status, 409);
  void inv;
  await checkAll('after allocations redone');
});

test('a journal\'s settling line that names a bill settles it (Tally\'s Agst Ref by name)', gate, async () => {
  const bill = (await billsOf(S.inv1.id))[0];
  const j = await ok('POST', '/general-accounting/vouchers', { book_id: CI, voucher_type: 'journal', voucher_date: '2027-02-15', client_key: randomUUID(),
    narration: 'Written off, rate dispute (Demo)', lines: [
      { ledger_id: L.round, debit_paise: 50 }, { ledger_id: L.north, credit_paise: 50, bill_ref: bill.bill_ref },
    ] }, 'md');
  const posted = await submit(j.voucher.id, 'md');
  assert.equal(posted.status, 'posted');
  assert.deepEqual((await h.db.q('SELECT bill_id, amount::text, method FROM ga_allocations WHERE voucher_id = $1', [posted.id])), [{ bill_id: bill.id, amount: '0.50', method: 'pick' }]);
  await checkAll('after a journal by name');
});

test('reverse and re-enter a sales invoice: the copy reads its form from the original and raises the same ref again when it posts', gate, async () => {
  const inv = await post('sales_invoice', { party_ledger_id: L.blue, date: '2027-02-16', lines: [carton('1000', '3')] });
  const ref = (await billsOf(inv.id))[0].bill_ref;
  const rr = await ok('POST', `/general-accounting/vouchers/${inv.id}/reverse-replace`, { date: '2027-02-16', reason: 'wrong quantity' }, 'md');
  const copy = rr.replacement;
  const view = await ok('GET', `/general-accounting/arap/entries/${copy.id}`, null, 'md');
  assert.deepEqual([view.form.kind, view.form.own], ['sales_invoice', false]);
  const edited = await ok('PUT', `/general-accounting/arap/entries/${copy.id}`, { kind: 'sales_invoice', form: { ...view.form.form, lines: [carton('900', '3')] } }, 'md');
  assert.equal(edited.preview.totals.taxable_paise, 270000);
  assert.equal((await h.db.one('SELECT taxable_value::text FROM ga_voucher_taxes WHERE voucher_id = $1', [copy.id])).taxable_value, '2700.00');
  assert.equal((await h.db.one('SELECT kind FROM ga_arap_forms WHERE voucher_id = $1', [copy.id])).kind, 'sales_invoice', 'its own form now');
  const posted = await submit(copy.id, 'md');
  assert.equal(posted.status, 'posted');
  assert.equal((await billsOf(posted.id))[0].bill_ref, posted.number);
  // The voucher's own view (and its print) shows the reference the bill was raised with, not a dash, when the line's was left blank.
  const shown = await ok('GET', `/general-accounting/vouchers/${posted.id}`);
  assert.ok(shown.lines.some(l => !l.bill_ref && l.posted_bill_ref === posted.number), 'the view names the bill the blank ref posted as');
  assert.notEqual(ref, posted.number);
  await checkAll('after a re-entry');
});

test('an edit replaces the tax rows, only the maker edits, and a posted entry\'s form is frozen', gate, async () => {
  const saved = await entry('sales_invoice', { party_ledger_id: L.blue, date: '2027-02-20', lines: [carton('100', '10')] });
  const id = saved.voucher.id;
  const other = await call('PUT', `/general-accounting/arap/entries/${id}`, { kind: 'sales_invoice', form: { party_ledger_id: L.blue, date: '2027-02-20', lines: [carton('1', '1')] } }, 'md');
  assert.deepEqual([other.status, other.body.code], [403, 'GA_NOT_MAKER']);
  const edited = await ok('PUT', `/general-accounting/arap/entries/${id}`, { kind: 'sales_invoice', form: { party_ledger_id: L.blue, date: '2027-02-21', lines: [carton('200', '10'), carton('5', '10')] } });
  assert.equal(edited.voucher.voucher_date, '2027-02-21');
  assert.equal((await h.db.q('SELECT id FROM ga_voucher_taxes WHERE voucher_id = $1', [id])).length, 2);
  assert.deepEqual((await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'arap_entry' AND entity_id = $1 ORDER BY id`, [id])).map(a => a.action), ['create', 'edit']);
  const kindSwap = await call('PUT', `/general-accounting/arap/entries/${id}`, { kind: 'receipt', form: {} });
  assert.equal(kindSwap.status, 409);
  await submit(id);
  await assert.rejects(h.db.q(`UPDATE ga_arap_forms SET settlement = 'none' WHERE voucher_id = $1`, [id]), e => e.detail === 'GA_POSTED_IMMUTABLE');
  const late = await call('PUT', `/general-accounting/arap/entries/${id}`, { kind: 'sales_invoice', form: { party_ledger_id: L.blue, date: '2027-02-21', lines: [carton('1', '1')] } });
  assert.deepEqual([late.status, late.body.code], [409, 'GA_NOT_DRAFT']);
  await checkAll('after an edit');
});

// ── Reports ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('aging with buckets a person sets, by due date or bill date; the overdue list; open items by party and by bill', gate, async () => {
  const a = await ok('GET', `/general-accounting/arap/ageing?book=${CI}&side=receivable&as_on=2027-03-31&buckets=0-15,16-45,46%2B`);
  assert.deepEqual(a.limits, [15, 45]);
  assert.deepEqual(a.labels, ['0–15', '16–45', 'Over 45']);
  const north = a.parties.find(p => p.ledger_id === L.north);
  assert.equal(north.buckets.reduce((s, v) => s + v, 0) + north.not_due_paise, north.open_paise);
  assert.equal(a.totals.buckets.reduce((s, v) => s + v, 0) + a.totals.not_due_paise, a.totals.open_paise);
  assert.equal(a.totals.net_paise, a.totals.open_paise - a.totals.on_account_paise);
  // On the day a bill falls due it is not yet overdue (the overdue list's rule, the Overview's and the Gateway's: due_date < the day);
  // the next day it is. The Payables and Receivables "Overdue" tile is open less not due, so a bill due today must sit in "Not due".
  const dueBill = a.parties.flatMap(p => p.bills).find(b => b.due_date > b.bill_date && b.due_date <= '2027-03-31');
  assert.ok(dueBill, 'a bill with credit days, due by the year end');
  const onDue = await ok('GET', `/general-accounting/arap/ageing?book=${CI}&side=receivable&as_on=${dueBill.due_date}`);
  assert.equal(onDue.parties.flatMap(p => p.bills).find(b => b.id === dueBill.id).bucket, null, 'on its due date a bill is "Not due"');
  const [y, m, d] = dueBill.due_date.split('-').map(Number);
  const dayAfter = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const after = await ok('GET', `/general-accounting/arap/ageing?book=${CI}&side=receivable&as_on=${dayAfter}`);
  assert.equal(after.parties.flatMap(p => p.bills).find(b => b.id === dueBill.id).bucket, 0, 'the day after, it is in the first bucket');
  const byBill = await ok('GET', `/general-accounting/arap/ageing?book=${CI}&side=receivable&as_on=2027-01-31&by=bill`);
  assert.equal(byBill.totals.not_due_paise, 0, 'by bill date nothing is "not due"');
  const bad = await call('GET', `/general-accounting/arap/ageing?book=${CI}&side=receivable&buckets=60,30`);
  assert.deepEqual([bad.status, bad.body.field], [400, 'buckets']);
  const overdue = await ok('GET', `/general-accounting/arap/overdue?book=${CI}&side=receivable&as_on=2027-03-31`);
  assert.ok(overdue.bills.length > 0);
  assert.ok(overdue.bills.every((b, i, all) => i === 0 || all[i - 1].days_overdue >= b.days_overdue));
  const items = await ok('GET', `/general-accounting/arap/open-items?book=${CI}&side=payable&as_on=2027-03-31`);
  assert.ok(items.parties.every(p => p.difference_paise === 0));
  assert.equal(items.totals.difference_paise, 0);
});

test('a party\'s statement: opening, every entry with its bill or the bills it settled, the running balance and the closing', gate, async () => {
  const st = await ok('GET', `/general-accounting/arap/statement?book=${CI}&party=${L.blue}&from=2027-01-20&to=2027-03-31`);
  assert.equal(st.side, 'receivable');
  assert.equal(st.opening_paise, 7770000, 'the first invoice, before the period');
  const last = st.entries[st.entries.length - 1];
  assert.equal(last.balance_paise, st.closing_paise);
  assert.equal(st.opening_paise + st.total_debit_paise - st.total_credit_paise, st.closing_paise);
  const receipt = st.entries.find(e => e.voucher_type === 'receipt');
  assert.ok(receipt.against.length > 0, 'a receipt says the bills it settled');
  assert.equal(st.open_paise - st.on_account_paise, st.closing_paise);
  const notParty = await call('GET', `/general-accounting/arap/statement?book=${CI}&party=${L.sales}`);
  assert.equal(notParty.status, 400);
});

test('interest on overdue bills: simple and compound, the party\'s rate or the book\'s, and a debit note drafted for it', gate, async () => {
  const none = await ok('GET', `/general-accounting/arap/interest?book=${CI}&side=receivable&as_on=2027-03-31`);
  assert.ok(none.parties.every(p => p.interest_paise === null), 'no rate set anywhere: none worked out');
  await ok('PUT', '/general-accounting/arap/settings', { book_id: CI, interest_rate: '18', interest_grace_days: 0 });
  await ok('PUT', '/general-accounting/arap/party-terms', { book_id: CI, ledger_id: L.north, interest_rate: '24', interest_basis: 'compound', interest_compounding: 'monthly', contact_phone: '9876500000' });
  const rows = await ok('GET', `/general-accounting/arap/interest?book=${CI}&side=receivable&as_on=2027-03-31`);
  const north = rows.parties.find(p => p.ledger_id === L.north);
  assert.deepEqual([north.terms.rate, north.terms.basis, north.terms.source], ['24', 'compound', 'party']);
  const bill = north.bills[0];
  assert.equal(bill.interest_days, 55, '4 Feb to 31 Mar');
  assert.ok(bill.interest_paise > Math.round((bill.outstanding_paise * 24 * 55) / 36500) - 1, 'compound is at least simple');
  const blue = rows.parties.find(p => p.ledger_id === L.blue);
  if (blue) assert.equal(blue.terms.source, 'book');
  const draft = await ok('POST', '/general-accounting/arap/interest/draft', { book_id: CI, party_ledger_id: L.north, side: 'receivable', as_on: '2027-03-31',
    ledger_id: L.interest, client_key: randomUUID() });
  assert.equal(draft.voucher.voucher_type, 'debit_note');
  assert.equal(draft.voucher.total_paise, north.interest_paise);
  assert.ok(draft.warnings.some(w => w.kind === 'gst_on_interest'));
  const posted = await approve((await submit(draft.voucher.id)).id);
  assert.equal((await billsOf(posted.id))[0].kind, 'debit_note');
  const terms = await h.db.one('SELECT contact_phone FROM ga_arap_party_terms WHERE ledger_id = $1', [L.north]);
  assert.equal(terms.contact_phone, '919876500000');
  await checkAll('after interest');
});

test('MSME payables: the 45-day (or 15-day) date, due soon or overdue, the s.43B(h) risk to the year end', gate, async () => {
  const m = await ok('GET', `/general-accounting/arap/msme?book=${CI}&as_on=2027-02-10`);
  assert.equal(m.fy_end, '2027-03-31');
  const ink = m.bills.find(b => b.party_ledger_id === L.ink);
  assert.deepEqual([ink.category, ink.agreed_days, ink.agreed_source, ink.msme_due, ink.state, ink.at_risk], ['small', 45, 'capped_at_45', '2027-03-18', 'due_soon', true]);
  assert.ok(m.vendors.some(v => v.ledger_id === L.grey && v.category === 'micro'));
  assert.ok(!m.bills.some(b => b.party_ledger_id === L.road), 'not an MSME');
  assert.match(m.confirm, /Confirm with CA/);
});

test('payment performance, the documents lists, the letter data and the letterhead', gate, async () => {
  const perf = await ok('GET', `/general-accounting/arap/performance?book=${CI}&side=receivable&from=2027-01-01&to=2027-03-31`);
  const blue = perf.parties.find(p => p.ledger_id === L.blue);
  assert.ok(blue.paid_paise > 0 && blue.avg_days_to_pay > 0);
  assert.equal(typeof blue.on_time_pct, 'number');
  const inv = await ok('GET', `/general-accounting/arap/documents?book=${CI}&side=receivable&list=invoices`);
  assert.ok(inv.documents.some(d => d.voucher_type === 'credit_note'));
  assert.ok(inv.documents.every(d => d.party_name));
  const s = inv.documents.find(d => d.id === S.inv3.id);
  assert.equal(s.outstanding_paise, 0);
  const rec = await ok('GET', `/general-accounting/arap/documents?book=${CI}&side=receivable&list=receipts`);
  assert.ok(rec.documents.some(d => d.on_account_paise > 0));
  assert.equal((await call('GET', `/general-accounting/arap/documents?book=${CI}&side=receivable&list=bills`)).status, 400);
  const letter = await ok('GET', `/general-accounting/arap/letter?book=${CI}&party=${L.north}&kind=reminder&as_on=2027-03-31`);
  assert.equal(letter.party.phone, '919876500000');
  assert.ok(letter.overdue_bills.length > 0);
  assert.equal(letter.letterhead.state_code, '03', "the book's state from its billing entity");
  const head = await ok('GET', `/general-accounting/arap/letterhead?book=${CI}`);
  assert.equal(head.letterhead.book_name, 'Colour Impressions');
  const view = await ok('GET', `/general-accounting/arap/entries/${S.inv1.id}`, null, 'auditor');
  assert.equal(view.form.kind, 'sales_invoice');
  assert.equal(view.bills.length, 1);
  assert.equal(view.voucher.total_paise, 7932800);
});

test('a party\'s card for its drawer: position, aging in the book\'s buckets, last entries and terms in one answer; the form context carries every ledger\'s balance', gate, async () => {
  const card = await ok('GET', `/general-accounting/arap/party?book=${CI}&party=${L.blue}&as_on=2027-03-31`, null, 'viewer');
  assert.equal(card.party.ledger_id, L.blue);
  assert.equal(card.party.difference_paise, 0);
  assert.equal(card.ageing.labels.length, card.ageing.buckets.length);
  assert.ok(card.recent.length > 0 && card.recent.every(r => r.debit_paise > 0 || r.credit_paise > 0));
  assert.equal((await call('GET', `/general-accounting/arap/party?book=${CI}`)).status, 400);
  assert.equal((await call('GET', `/general-accounting/arap/party?book=${CI}&party=${L.sales}`)).status, 404, 'no party');
  const ctx = await ok('GET', `/general-accounting/arap/context?book=${CI}&date=2027-03-31&party=${L.blue}`);
  const bal = Number((await h.db.one(`SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS b FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
    WHERE ln.ledger_id = $1 AND v.status = 'posted'`, [L.bank])).b);
  assert.equal(ctx.balances[L.bank], Math.round(bal * 100));
  assert.equal(ctx.states['03'], 'Punjab');
  assert.ok(ctx.party.raised.some(v => v.id === S.inv3.id), 'the invoices a note may be against');
});

// ── Who may ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('who may: a viewer reads but saves nothing, a DP-only login sees nothing of CI, settings need the ledger right', gate, async () => {
  const form = { party_ledger_id: L.blue, date: '2027-02-22', lines: [carton('1', '1')] };
  assert.equal((await call('POST', '/general-accounting/arap/entries', { book_id: CI, kind: 'sales_invoice', form, client_key: randomUUID() }, 'viewer')).status, 403);
  assert.equal((await call('GET', `/general-accounting/arap/open-items?book=${CI}&side=receivable`, null, 'viewer')).status, 200);
  assert.equal((await call('GET', `/general-accounting/arap/open-items?book=${CI}&side=receivable`, null, 'dpOnly')).status, 403);
  assert.equal((await call('GET', `/general-accounting/arap/entries/${S.inv1.id}`, null, 'dpOnly')).status, 404);
  assert.equal((await call('PUT', '/general-accounting/arap/settings', { book_id: CI, interest_rate: 1 }, 'staff')).status, 403);
  assert.equal((await call('POST', '/general-accounting/arap/preview', { book_id: DP, kind: 'sales_invoice', form }, 'viewer')).status, 403);
  // the advisor reads the reports
  assert.equal((await call('GET', `/general-accounting/arap/msme?book=${CI}`, null, 'ca')).status, 200);
});

test('the settings: saved and audited, bad values refused in plain words', gate, async () => {
  const s = await ok('PUT', '/general-accounting/arap/settings', { book_id: CI, udyam_number: 'udyam-pb-06-0012345', msme_category: 'small', ageing_buckets: '30, 60, 90, 120', invoice_terms: 'Payment within 30 days (Demo).' });
  assert.deepEqual([s.settings.udyam_number, s.settings.ageing_buckets], ['UDYAM-PB-06-0012345', [30, 60, 90, 120]]);
  const bad = await call('PUT', '/general-accounting/arap/settings', { book_id: CI, udyam_number: 'UDYAM-12' });
  assert.deepEqual([bad.status, bad.body.field], [400, 'udyam_number']);
  assert.ok((await h.db.q(`SELECT 1 FROM ga_audit_log WHERE entity = 'arap_settings' AND entity_id = $1`, [CI])).length >= 2);
  const ctx = await ok('GET', `/general-accounting/arap/context?book=${CI}&date=2027-01-05&party=${L.road}`);
  assert.equal(ctx.tax_ledgers.output_cgst.id, L.outCgst);
  assert.equal(ctx.round_off_ledger.id, L.round);
  assert.equal(ctx.book.state_code, '03');
  assert.deepEqual(ctx.rules.gst.map(r => r.rule_key).sort(), ['IN.GST.RATE.4810', 'IN.GST.RATE.4819']);
  assert.ok(ctx.party.open_bills.length >= 1);
  assert.equal(ctx.parties.find(p => p.id === L.grey).msme.category, 'micro');
});

// ── The demo seed ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the demo seed makes its parties and entries through the forms, leaves one payment waiting, and a second run makes nothing new', gate, async () => {
  const { gaSeedArapDemo } = await import('./ga-arap.js');
  const run = () => h.db.tx((qc, oc) => gaSeedArapDemo(qc, oc, { bookId: DP, actors: { accountant: { ...ACT.acct, roles: ['accountant'] }, approver: { ...ACT.md, roles: ['approver', 'admin'] } } }));
  const first = await run();
  assert.equal(first.posted.length, 11);
  assert.ok(first.waiting != null, 'the payment above the limit waits');
  assert.equal((await h.db.one('SELECT status FROM ga_vouchers WHERE id = $1', [first.waiting])).status, 'submitted');
  const counts = async () => h.db.one(`SELECT (SELECT COUNT(*)::int FROM ga_vouchers WHERE book_id = $1) v, (SELECT COUNT(*)::int FROM ga_bills WHERE book_id = $1) b,
    (SELECT COUNT(*)::int FROM ga_allocations WHERE book_id = $1) a`, [DP]);
  const was = await counts();
  const second = await run();
  assert.deepEqual(second.vouchers, first.vouchers);
  assert.deepEqual(await counts(), was);
  const types = await h.db.q(`SELECT DISTINCT t.igst > 0 AS inter FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id WHERE v.book_id = $1 AND v.voucher_type = 'sales'`, [DP]);
  assert.deepEqual(types.map(t => t.inter).sort(), [false, true], 'IGST and CGST+SGST invoices');
  const r = await ok('GET', `/general-accounting/arap/check?book=${DP}`, null, 'md');
  assert.equal(r.ok, true, JSON.stringify(r.differing));
  const tds = await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id WHERE v.book_id = $1 AND t.tax_kind = 'tds' AND t.direction = 'payable'`, [DP]);
  assert.equal(tds.n, 1, 'TDS on the contractor');
});

test('the demo has a sales order, an invoice billed from it, and its pending', gate, async () => {
  // the run above made it, on the ERP seed's own products, through the screens' functions (own invoicing, plan 2026-11-23 Task 23)
  const order = await h.db.one(`SELECT id FROM ga_sales_orders WHERE book_id = $1 AND order_no = 'NW-DEMO-PO-140'`, [DP]);
  const view = await ok('GET', `/general-accounting/sales-orders/${order.id}`, null, 'md');
  assert.deepEqual([view.shown_status, view.lines.length], ['open', 2]);
  assert.ok(view.lines.every(l => l.billed_e3 > 0 && l.pending_e3 > 0), 'each line billed in part, the rest pending');
  const [{ voucher_id: invId }] = await h.db.q(
    'SELECT DISTINCT al.voucher_id FROM ga_arap_lines al JOIN ga_sales_order_lines ol ON ol.id = al.order_line_id WHERE ol.order_id = $1', [order.id]);
  const inv = await ok('GET', `/general-accounting/arap/entries/${invId}`, null, 'md');
  assert.equal(inv.voucher.status, 'posted');
  assert.deepEqual([Boolean(inv.rows.effective.vehicle_no), Boolean(inv.rows.effective.ship_to), inv.rows.lines.filter(r => r.kind === 'ledger').length],
    [true, true, 1], 'its transport, a ship-to and the freight');
  assert.deepEqual(inv.orders.map(o => o.order_no), ['NW-DEMO-PO-140']);
  const notes = await h.db.q(`SELECT voucher_id FROM ga_arap_forms WHERE book_id = $1 AND kind = 'credit_note' AND against_voucher_id = $2`, [DP, invId]);
  assert.equal(notes.length, 1);
  assert.deepEqual((await h.db.q('SELECT qty FROM ga_arap_lines WHERE voucher_id = $1', [notes[0].voucher_id])).map(r => r.qty), [null], 'a value-only note');
  const s = await ok('GET', `/general-accounting/trade/settings?book=${DP}`, null, 'md');
  assert.ok(s.defaults.length >= 1 && s.rules.length >= 2 && s.follows_goods.length === 1, JSON.stringify([s.defaults, s.rules, s.follows_goods]));
  const addresses = await h.db.q('SELECT label FROM ga_party_addresses WHERE book_id = $1 ORDER BY id', [DP]);
  assert.equal(addresses.length, 2);
  const report = await ok('GET', `/general-accounting/reports/pending-orders?book=${DP}`, null, 'md');
  assert.equal(report.rows.filter(r => r.order_id === order.id).length, 2);
  assert.equal((await ok('GET', `/general-accounting/arap/check?book=${DP}`, null, 'md')).ok, true);
});
