import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gaBootPg } from './ga-pg-harness.js';

// Reports, overview and exports (S6, design 2026-11-20 §8.6) on a real database. Opt-in, because it boots its own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-reports-ext.test.js
//
// One boot for the file. Book CI begins on 1 Jan 2027 (FY 2026-27). The fixture, all invented and marked (Demo):
//   Opening voucher, 31 Dec 2026: Dr Bank 5,00,000 · Cash 50,000 · Machinery 10,00,000 · Closing Stock 2,00,000 · Board Purchases
//     3,00,000 · Factory Rent 60,000 / Cr Carton Sales 6,00,000 · Capital 15,10,000 (so ₹2,40,000 of profit is carried in from Tally)
//   Jan: sale 1,00,000 + CGST 9,000 + SGST 9,000 (V1, GST row); purchase 50,000 on credit; receipt of the sale; rent 20,000 by bank;
//        depreciation 10,000; closing stock entered 2,30,000 as at 31 Jan (a journal of +30,000, drafted, submitted, approved)
//   Feb: interest 5,000 received (class investing); machine 2,00,000 bought by bank; loan 3,00,000 taken; freight 12,000 paid in cash;
//        a cash loan of 25,000; a machine 40,000 bought on credit; closing stock 1,80,000 as at 28 Feb (a journal of -50,000)
//   Mar: a journal and its reversal (nets to nothing)
// The figures every test checks were worked out by hand from this, and are written out where they are used.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const R = 100;

let h;
let CI;
let L = {};          // ledger ids by short name
let G = {};          // CI group ids by name without punctuation
let DIM, DEPT;       // a department dimension and its value, tagged on the January rent
const V = {};

const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
const call = (method, url, body, who = 'md') => h.call(method, url, body, who);
const get = async (url, who = 'md') => {
  const r = await call('GET', url, null, who);
  assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const ledger = async (group, name, extra = {}) => {
  const r = await call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: G[group], name }, 'acct');
  assert.equal(r.status, 200, `ledger ${name}: ${JSON.stringify(r.body)}`);
  const id = r.body.ledger.id;
  for (const [col, value] of Object.entries(extra)) await h.db.q(`UPDATE ga_ledgers SET ${col} = $2 WHERE id = $1`, [id, value]);
  return id;
};
const line = (ledger_id, debit, credit, more = {}) => ({ ledger_id, debit_paise: debit * R, credit_paise: credit * R, ...more });
// A voucher made through the ONE builder (gaCreateTaxedDraft) as the MD, then submitted by the MD through the API: it posts at once.
async function post(voucher_type, voucher_date, lines, extra = {}) {
  const { gaCreateTaxedDraft } = await import('./ga-vouchers.js');
  const md = h.users.md;
  const draft = await h.db.tx((qc, oc) => gaCreateTaxedDraft(qc, oc, { book_id: CI, voucher_type, voucher_date, narration: `${voucher_type} (Demo)`, lines, ...extra },
    { id: md.id, name: 'Test MD', roles: ['approver', 'admin'] }));
  const r = await call('POST', `/general-accounting/vouchers/${draft.id}/submit`, null, 'md');
  assert.equal(r.status, 200, `submit ${voucher_type}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.voucher.status, 'posted', `${voucher_type} posts`);
  return r.body.voucher;
}
// A closing-stock entry by the accountant, its journal submitted and approved by the MD.
async function closingStock(as_on, amount) {
  const r = await call('POST', '/general-accounting/closing-stock', {
    book_id: CI, as_on, amount_paise: amount * R, stock_ledger_id: L.stock, change_ledger_id: L.change, basis: 'Physical count at cost (Demo)', client_key: randomUUID(),
  }, 'acct');
  assert.equal(r.status, 200, `closing stock ${as_on}: ${JSON.stringify(r.body)}`);
  if (r.body.voucher) {
    const sent = await call('POST', `/general-accounting/vouchers/${r.body.voucher.id}/submit`, null, 'acct');
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const ok = await call('POST', `/general-accounting/vouchers/${r.body.voucher.id}/approve`, null, 'md');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.voucher.status, 'posted');
  }
  return r.body;
}

before(async () => {
  if (!ON) return;
  h = await gaBootPg('reports-ext');
  CI = (await h.db.one(`SELECT id FROM ga_books WHERE code = 'CI'`)).id;
  G = Object.fromEntries((await h.db.q('SELECT id, name FROM ga_groups WHERE book_id = $1', [CI])).map(g => [strip(g.name), g.id]));
  L.cash = (await h.db.one(`SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Cash'`, [CI])).id;
  L.bank = await ledger('BankAccounts', 'Demo Bank — Current A/c 1234');
  L.sales = await ledger('SalesAccounts', 'Carton Sales (Demo)');
  L.purch = await ledger('PurchaseAccounts', 'Board Purchases (Demo)');
  L.freight = await ledger('DirectExpenses', 'Freight Inward (Demo)');
  L.change = await ledger('DirectExpenses', 'Changes in Inventories (Demo)');
  L.rent = await ledger('IndirectExpenses', 'Factory Rent (Demo)');
  L.depr = await ledger('IndirectExpenses', 'Depreciation (Demo)');
  L.interest = await ledger('IndirectIncomes', 'Interest Received (Demo)', { cash_flow_class: 'investing' });
  L.cust = await ledger('SundryDebtors', 'Northwind Remedies Pvt Ltd (Demo)');
  L.vend = await ledger('SundryCreditors', 'Greyleaf Boards Pvt Ltd (Demo)', { tags: ['msme'] });
  L.mach = await ledger('FixedAssets', 'Plant & Machinery (Demo)', { cash_flow_class: 'investing' });
  L.capital = await ledger('CapitalAccount', 'Proprietor Capital (Demo)', { cash_flow_class: 'financing' });
  L.loan = await ledger('SecuredLoans', 'Term Loan (Demo)', { cash_flow_class: 'financing' });
  L.lender = await ledger('UnsecuredLoans', 'Cash Loan from a Friend (Demo)');
  L.stock = await ledger('StockinHand', 'Closing Stock (Demo)');
  L.cgst = await ledger('DutiesTaxes', 'Output CGST (Demo)', { tax_role: 'output_cgst' });
  L.sgst = await ledger('DutiesTaxes', 'Output SGST (Demo)', { tax_role: 'output_sgst' });

  // The Opening voucher, made as the database tests make one: a draft with its lines, then posted, in one transaction.
  const december = (await h.db.one(`SELECT id FROM ga_periods WHERE book_id = $1 AND start_date = '2026-12-01'`, [CI])).id;
  await h.db.tx(async (qc, oc) => {
    const v = await oc(`INSERT INTO ga_vouchers (book_id, voucher_type, voucher_date, total, narration)
                        VALUES ($1, 'opening', '2026-12-31', 2110000, 'Opening balances (Demo)') RETURNING id`, [CI]);
    const lines = [[L.bank, 500000, 0], [L.cash, 50000, 0], [L.mach, 1000000, 0], [L.stock, 200000, 0], [L.purch, 300000, 0], [L.rent, 60000, 0],
      [L.sales, 0, 600000], [L.capital, 0, 1510000]];
    let n = 0;
    for (const [id, dr, cr] of lines) {
      n += 1;
      await qc('INSERT INTO ga_voucher_lines (voucher_id, book_id, line_no, ledger_id, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)', [v.id, CI, n, id, dr, cr]);
    }
    await qc(`UPDATE ga_vouchers SET status = 'posted', number = 'CI-OB-2627-0001', period_id = $2, posted_at = now() WHERE id = $1`, [v.id, december]);
  });

  // A department and its value, for the dimension filter, the scoped Overview and budget against actual.
  DIM = (await h.db.one(`INSERT INTO ga_dimensions (book_id, code, name, kind) VALUES ($1, 'DEPT', 'Department', 'department') RETURNING id`, [CI])).id;
  DEPT = (await h.db.one(`INSERT INTO ga_dimension_values (book_id, dimension_id, code, name) VALUES ($1, $2, 'ADMIN', 'Admin (Demo)') RETURNING id`, [CI, DIM])).id;
  const dims = { [String(DIM)]: DEPT };

  V.sale = await post('sales', '2027-01-10', [line(L.cust, 118000, 0), line(L.sales, 0, 100000), line(L.cgst, 0, 9000), line(L.sgst, 0, 9000)], {
    party_ledger_id: L.cust,
    taxes: [{ line_no: 2, tax_kind: 'gst', direction: 'outward', taxable_value_paise: 100000 * R, rate: 18, cgst_paise: 9000 * R, sgst_paise: 9000 * R,
      place_of_supply: '03', supply_type: 'b2b', party_gstin: '03AAKFB5678R1ZQ', hsn_sac: '48191010' }],
  });
  V.purchase = await post('purchase', '2027-01-12', [line(L.purch, 50000, 0), line(L.vend, 0, 50000)], { party_ledger_id: L.vend });
  V.receipt = await post('receipt', '2027-01-20', [line(L.bank, 118000, 0), line(L.cust, 0, 118000)]);
  V.rent = await post('payment', '2027-01-25', [line(L.rent, 20000, 0, { dims }), line(L.bank, 0, 20000)]);
  V.depr = await post('journal', '2027-01-31', [line(L.depr, 10000, 0), line(L.mach, 0, 10000)]);
  V.interest = await post('receipt', '2027-02-05', [line(L.bank, 5000, 0), line(L.interest, 0, 5000)]);
  V.machine = await post('payment', '2027-02-10', [line(L.mach, 200000, 0), line(L.bank, 0, 200000)]);
  V.loan = await post('receipt', '2027-02-15', [line(L.bank, 300000, 0), line(L.loan, 0, 300000)]);
  V.freight = await post('payment', '2027-02-20', [line(L.freight, 12000, 0), line(L.cash, 0, 12000)]);
  V.cashLoan = await post('receipt', '2027-02-22', [line(L.cash, 25000, 0), line(L.lender, 0, 25000)]);
  V.credit = await post('journal', '2027-02-25', [line(L.mach, 40000, 0), line(L.vend, 0, 40000)]);
  V.march = await post('journal', '2027-03-05', [line(L.freight, 3000, 0), line(L.rent, 0, 3000)]);
  const back = await call('POST', `/general-accounting/vouchers/${V.march.id}/reverse`, { date: '2027-03-06', reason: 'posted twice (Demo)' }, 'md');
  assert.equal(back.status, 200, JSON.stringify(back.body));

  V.stockJan = await closingStock('2027-01-31', 230000);
  V.stockFeb = await closingStock('2027-02-28', 180000);
});

after(async () => { await h?.close(); });

const plOf = async query => get(`/general-accounting/reports/profit-loss?book=${CI}&${query}`);
const bsOf = async query => get(`/general-accounting/reports/balance-sheet?book=${CI}&${query}`);
const rowsOf = side => Object.fromEntries(side.rows.map(r => [r.label, r.values]));

// ── Profit and loss ──────────────────────────────────────────────────────────────────────────────────────────────

test('closing stock: the journals bring the stock ledger to the values entered, and a second draft waits for the first', gate, async () => {
  assert.equal(V.stockJan.entry.book_balance_paise, 200000 * R, 'the opening stock was in the books on 31 Jan');
  assert.equal(V.stockJan.entry.adjustment_paise, 30000 * R);
  assert.equal(V.stockFeb.entry.book_balance_paise, 230000 * R);
  assert.equal(V.stockFeb.entry.adjustment_paise, -50000 * R);
  const list = await get(`/general-accounting/closing-stock?book=${CI}`);
  assert.deepEqual(list.days.map(d => [d.as_on, d.entered_paise, d.in_books_paise, d.difference_paise]).sort(),
    [['2027-01-31', 230000 * R, 230000 * R, 0], ['2027-02-28', 180000 * R, 180000 * R, 0]]);
  // A draft left waiting stops the next entry: both would be worked out on the same balance.
  const first = await call('POST', '/general-accounting/closing-stock', { book_id: CI, as_on: '2027-03-31', amount_paise: 190000 * R, stock_ledger_id: L.stock, change_ledger_id: L.change }, 'acct');
  assert.equal(first.status, 200);
  assert.equal(first.body.entry.adjustment_paise, 10000 * R);
  const second = await call('POST', '/general-accounting/closing-stock', { book_id: CI, as_on: '2027-03-31', amount_paise: 195000 * R, stock_ledger_id: L.stock, change_ledger_id: L.change }, 'acct');
  assert.equal(second.status, 409);
  assert.match(second.body.error, /still a draft/);
  const gone = await call('POST', `/general-accounting/vouchers/${first.body.voucher.id}/discard`, null, 'acct');
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  // A stock ledger must be under Stock-in-Hand, the change ledger an income or expense one; a viewer may not enter it.
  const wrong = await call('POST', '/general-accounting/closing-stock', { book_id: CI, as_on: '2027-03-31', amount_paise: 1, stock_ledger_id: L.bank, change_ledger_id: L.change }, 'acct');
  assert.equal(wrong.status, 409);
  const viewer = await call('POST', '/general-accounting/closing-stock', { book_id: CI, as_on: '2027-03-31', amount_paise: 1, stock_ledger_id: L.stock, change_ledger_id: L.change }, 'viewer');
  assert.equal(viewer.status, 403);
});

test("January in Tally's layout: opening and closing stock in the Trading account, the change ledger through them, the profit carried in apart", gate, async () => {
  const pl = await plOf('from=2027-01-01&to=2027-01-31');
  assert.equal(pl.format, 'tally');
  const [trading, plac] = pl.sections;
  const dr = rowsOf(trading.dr);
  const cr = rowsOf(trading.cr);
  assert.deepEqual(dr['Opening Stock'], [200000 * R]);
  assert.deepEqual(dr['Purchase Accounts'], [50000 * R]);
  assert.equal(dr['Direct Expenses'], undefined, 'the change ledger is shown through the stock, so Direct Expenses has nothing in January');
  assert.deepEqual(cr['Sales Accounts'], [100000 * R]);
  assert.deepEqual(cr['Closing Stock'], [230000 * R]);
  assert.deepEqual(dr['Gross Profit c/o'], [80000 * R]);
  assert.deepEqual(trading.totals, [330000 * R]);
  assert.deepEqual(rowsOf(plac.dr)['Indirect Expenses'], [30000 * R]);
  assert.deepEqual(rowsOf(plac.cr)['Gross Profit b/f'], [80000 * R]);
  assert.deepEqual(rowsOf(plac.dr)['Nett Profit'], [50000 * R]);
  assert.deepEqual(pl.net_profit, [50000 * R]);
  assert.deepEqual(pl.carried_in.values, [240000 * R], 'Apr–Dec 2026 came in with the opening balances');
  assert.deepEqual(pl.carried_in.with_period.values, [290000 * R]);
});

test('February: a gross loss stands on the Cr side, and so does the nett loss; the stock fall is the change ledger\'s 50,000', gate, async () => {
  const pl = await plOf('from=2027-02-01&to=2027-02-28');
  const [trading, plac] = pl.sections;
  assert.deepEqual(rowsOf(trading.dr)['Opening Stock'], [230000 * R]);
  assert.deepEqual(rowsOf(trading.cr)['Closing Stock'], [180000 * R]);
  assert.deepEqual(rowsOf(trading.dr)['Direct Expenses'], [12000 * R]);
  assert.deepEqual(rowsOf(trading.cr)['Gross Loss c/o'], [62000 * R]);
  assert.deepEqual(rowsOf(plac.dr)['Gross Loss b/f'], [62000 * R]);
  assert.deepEqual(rowsOf(plac.cr)['Nett Loss'], [57000 * R]);
  assert.deepEqual(pl.net_profit, [-57000 * R]);
  assert.equal(pl.carried_in, null, 'a period that starts after the books began carries nothing in');
});

test('the statutory format: every ledger in its line, the change ledger in Changes in inventories, the same profit', gate, async () => {
  const pl = await plOf('from=2027-01-01&to=2027-01-31&format=schedule3');
  const lines = Object.fromEntries(pl.sections.flatMap(s => s.rows.filter(r => r.kind === 'line').map(r => [r.line, r.values[0]])));
  assert.equal(lines.revenue, 100000 * R);
  assert.equal(lines.materials, 50000 * R);
  assert.equal(lines.changes_in_inventories, -30000 * R, 'stock rose, so the change is a negative expense');
  assert.equal(lines.other_expenses, 30000 * R);
  assert.deepEqual(pl.net_profit, [50000 * R]);
  assert.equal(pl.mapping.status, 'unconfirmed');
  assert.match(pl.mapping.note, /needs professional confirmation/);
});

test('a comparative: February beside January (the previous whole month), and the quarter month by month with a total', gate, async () => {
  const pl = await plOf('from=2027-02-01&to=2027-02-28&compare=previous_period');
  assert.deepEqual(pl.columns.map(c => [c.from, c.to]), [['2027-02-01', '2027-02-28'], ['2027-01-01', '2027-01-31']]);
  assert.deepEqual(pl.net_profit, [-57000 * R, 50000 * R]);
  const m = await get(`/general-accounting/reports/columnar?book=${CI}&report=profit-loss&mode=monthly&from=2027-01-01&to=2027-03-31`);
  assert.deepEqual(m.columns.map(c => c.label), ['Jan 2027', 'Feb 2027', 'Mar 2027', 'Total']);
  assert.deepEqual(m.net_profit, [50000 * R, -57000 * R, 0, -7000 * R], 'the March journal and its reversal net to nothing');
  assert.equal(m.total_column, true);
  const bad = await call('GET', `/general-accounting/reports/columnar?book=${CI}&report=profit-loss&mode=monthly&from=2026-01-01&to=2027-03-31`);
  assert.equal(bad.status, 400, 'fifteen months is more columns than a report takes');
});

test('the dimension filter counts only the lines tagged with the value', gate, async () => {
  const pl = await plOf(`from=2027-01-01&to=2027-01-31&dim=${DIM}:${DEPT}`);
  assert.deepEqual(pl.net_profit, [-20000 * R], 'only the tagged rent');
  const bad = await call('GET', `/general-accounting/reports/profit-loss?book=${CI}&from=2027-01-01&to=2027-01-31&dim=nonsense`);
  assert.equal(bad.status, 400);
});

// ── Balance sheet ────────────────────────────────────────────────────────────────────────────────────────────────

test("the balance sheet as at 31 Mar balances, with the year's profit (the carried-in part with it) carried to reserves", gate, async () => {
  const bs = await bsOf('to=2027-03-31');
  const [liab, assets] = bs.sides;
  assert.deepEqual(liab.totals, assets.totals);
  assert.deepEqual(assets.totals, [2176000 * R]);
  const l = rowsOf(liab);
  const a = rowsOf(assets);
  assert.deepEqual(l['Profit & Loss A/c'], [233000 * R]);
  assert.deepEqual(l['Current Period'], [233000 * R], 'all of it is this financial year\'s: 2,40,000 carried in less 7,000');
  assert.deepEqual(l['Opening Balance'], [0]);
  assert.deepEqual(a['Closing Stock (Demo)'], [180000 * R]);
  assert.deepEqual(a['Fixed Assets'], [1230000 * R]);
  assert.deepEqual(bs.difference, [0]);
  assert.deepEqual(bs.profit.year, [233000 * R]);
});

test('the balance sheet in the ICAI format and Schedule III, a column beside it for the previous year-end, and every line foots', gate, async () => {
  for (const format of ['icai_noncorp', 'schedule3']) {
    const bs = await bsOf(`to=2027-01-31&format=${format}&compare=previous_period`);
    assert.deepEqual(bs.columns.map(c => c.to), ['2027-01-31', '2026-03-31']);
    const [liab, assets] = bs.sides;
    assert.deepEqual(liab.totals, assets.totals, format);
    assert.equal(assets.totals[0], 1868000 * R, format);
    const lines = Object.fromEntries([...liab.rows, ...assets.rows].filter(r => r.kind === 'line').map(r => [r.line, r.values[0]]));
    assert.equal(lines.reserves, 290000 * R, `${format}: the unclosed profit is in reserves`);
    assert.equal(lines.inventories, 230000 * R);
    assert.equal(lines.trade_payables, 50000 * R);
    assert.equal(lines.cash, 648000 * R);
    assert.equal(lines.ppe, 990000 * R);
    assert.equal(lines[format === 'icai_noncorp' ? 'owners_capital' : 'share_capital'], 1510000 * R);
  }
});

// ── Mapping ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('the mapping: defaults with their reasons, an override moves a ledger and unconfirms, an Approver confirms', gate, async () => {
  const m = await get(`/general-accounting/reports/mapping?book=${CI}&template=schedule3`);
  const rent = m.ledgers.find(x => x.id === L.rent);
  assert.deepEqual([rent.line, rent.source], ['other_expenses', 'default']);
  assert.equal(m.ledgers.find(x => x.id === L.change).line, 'changes_in_inventories');
  const moved = await call('PUT', '/general-accounting/reports/mapping', { book_id: CI, template: 'schedule3', overrides: { groups: {}, ledgers: { [L.rent]: 'finance_costs' } } }, 'acct');
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.ledgers.find(x => x.id === L.rent).line, 'finance_costs');
  assert.equal(moved.body.status, 'unconfirmed');
  const notMine = await call('POST', '/general-accounting/reports/mapping/confirm', { book_id: CI, template: 'schedule3' }, 'acct');
  assert.equal(notMine.status, 403, 'confirming is an Approver\'s');
  const ok = await call('POST', '/general-accounting/reports/mapping/confirm', { book_id: CI, template: 'schedule3', note: 'Reviewed with Meridian & Co (Demo)' }, 'md');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'confirmed');
  assert.equal(ok.body.confirmed_by, 'Test MD');
  const crossed = await call('PUT', '/general-accounting/reports/mapping', { book_id: CI, template: 'schedule3', overrides: { ledgers: { [L.rent]: 'trade_payables' } } }, 'acct');
  assert.equal(crossed.status, 400, 'an expense ledger takes a profit and loss line');
  const pl = await plOf('from=2027-01-01&to=2027-01-31&format=schedule3');
  assert.equal(pl.mapping.status, 'confirmed');
  const fc = pl.sections.flatMap(s => s.rows).find(r => r.line === 'finance_costs');
  assert.deepEqual(fc.values, [20000 * R]);
  const again = await call('PUT', '/general-accounting/reports/mapping', { book_id: CI, template: 'schedule3', overrides: { groups: {}, ledgers: {} } }, 'acct');
  assert.equal(again.body.status, 'unconfirmed', 'a change is a new version, to confirm again');
  assert.ok(await h.db.one(`SELECT id FROM ga_audit_log WHERE entity = 'report_mapping' AND action = 'confirm'`));
});

// ── Cash flow ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the cash flow, direct: each cash movement by the class of the ledger on its other side, unclassified shown, from 5,50,000 to 7,66,000', gate, async () => {
  const cf = await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31`);
  assert.deepEqual([cf.opening_paise, cf.closing_paise, cf.net_change_paise], [550000 * R, 766000 * R, 216000 * R]);
  const total = Object.fromEntries(cf.sections.map(s => [s.key, s.total_paise]));
  assert.deepEqual(total, { operating: -32000 * R, investing: -195000 * R, financing: 300000 * R, unclassified: 143000 * R });
  const unclassified = cf.sections.find(s => s.key === 'unclassified').rows.map(r => [r.label, r.amount_paise, r.suggestion]);
  assert.deepEqual(unclassified, [['Northwind Remedies Pvt Ltd (Demo)', 118000 * R, 'operating'], ['Cash Loan from a Friend (Demo)', 25000 * R, 'financing']]);
  const suggested = await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31&suggest=1`);
  assert.deepEqual(Object.fromEntries(suggested.sections.map(s => [s.key, s.total_paise])),
    { operating: 86000 * R, investing: -195000 * R, financing: 325000 * R, unclassified: 0 });
});

test('the cash flow, indirect: the net profit, depreciation added back, working capital, and the same 86,000 from operations', gate, async () => {
  const cf = await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31&method=indirect&suggest=1`);
  assert.equal(cf.net_profit_paise, -7000 * R, 'the Opening voucher is the opening position, so its carried-in profit is not cash that moved');
  const adds = Object.fromEntries(cf.adjustments.map(a => [a.label, a.amount_paise]));
  assert.equal(adds['Plant & Machinery (Demo)'], 10000 * R, 'depreciation, a non-cash item');
  assert.equal(adds['Interest Received (Demo)'], -5000 * R, 'interest, shown under investing');
  const sections = Object.fromEntries(cf.sections.map(s => [s.key, s.total_paise]));
  assert.deepEqual(sections, { operating: 86000 * R, investing: -195000 * R, financing: 325000 * R, unclassified: 0 });
  assert.equal(cf.net_change_paise, cf.closing_paise - cf.opening_paise);
  assert.ok(cf.notes.some(n => /moved no cash/.test(n)), 'the machine bought on credit is left out (AS 3)');
});

// ── Registers, general ledger, ratios ────────────────────────────────────────────────────────────────────────────

test('the sales register: party, GST and total; the day book every type; a reversed voucher marked and out of the totals', gate, async () => {
  const sales = await get(`/general-accounting/reports/register?book=${CI}&kind=sales&from=2027-01-01&to=2027-03-31`);
  assert.equal(sales.vouchers.length, 1);
  const v = sales.vouchers[0];
  assert.deepEqual([v.party_name, v.taxable_paise, v.cgst_paise, v.sgst_paise, v.igst_paise, v.total_paise, v.party_gstin],
    ['Northwind Remedies Pvt Ltd (Demo)', 100000 * R, 9000 * R, 9000 * R, 0, 118000 * R, '03AAKFB5678R1ZQ']);
  assert.deepEqual(sales.months.map(m => [m.month, m.count]), [['2027-01', 1]]);
  const purchase = await get(`/general-accounting/reports/register?book=${CI}&kind=purchase&from=2027-01-01&to=2027-03-31`);
  assert.equal(purchase.vouchers[0].party_name, 'Greyleaf Boards Pvt Ltd (Demo)');
  const day = await get(`/general-accounting/reports/register?book=${CI}&kind=day-book&from=2027-03-01&to=2027-03-31`);
  const march = day.vouchers.find(x => x.id === V.march.id);
  assert.equal(march.reversed, true);
  assert.equal(day.totals.reversed, 1);
  assert.equal(day.totals.count, day.vouchers.length - 1, 'the reversed original is listed but not counted');
});

test('the general ledger: every ledger with a posted line, running balances that close on the trial balance', gate, async () => {
  const gl = await get(`/general-accounting/reports/general-ledger?book=${CI}&from=2027-01-01&to=2027-03-31`);
  const tb = await get(`/general-accounting/reports/trial-balance?book=${CI}&from=2027-01-01&to=2027-03-31`);
  const closing = Object.fromEntries(tb.ledgers.map(l => [l.id, l.closing_paise]));
  for (const l of gl.ledgers) {
    assert.equal(l.closing_paise, closing[l.id] ?? 0, l.name);
    assert.equal(l.opening_paise + l.debit_paise - l.credit_paise, l.closing_paise, `${l.name} adds up`);
    if (l.entries.length) assert.equal(l.entries[l.entries.length - 1].balance_paise, l.closing_paise, `${l.name} runs to its closing`);
  }
  const bank = gl.ledgers.find(l => l.id === L.bank);
  assert.equal(bank.opening_paise, 500000 * R);
  assert.equal(bank.entries.length, 5);
  assert.equal(gl.truncated, false);
});

test('the ratios: each with its figures, and none worked out on a nil divisor', gate, async () => {
  const r = await get(`/general-accounting/reports/ratios?book=${CI}&from=2027-01-01&to=2027-03-31`);
  const by = Object.fromEntries(r.ratios.map(x => [x.key, x]));
  // Current assets as at 31 Mar: bank 7,03,000 + cash 63,000 + stock 1,80,000 = 9,46,000. Current liabilities: creditors 90,000 +
  // CGST and SGST 18,000 = 1,08,000 (the two loans are long-term borrowings in the default mapping).
  assert.equal(by.current.parts[0].paise, 946000 * R);
  assert.equal(by.current.parts[1].paise, 108000 * R);
  assert.equal(by.current.value, Math.round((946000 / 108000) * 100) / 100);
  assert.equal(by.quick.parts[0].paise, 766000 * R);
  assert.equal(by.gp_pct.parts[1].paise, 100000 * R, 'revenue: the quarter\'s Sales Accounts');
  assert.equal(by.np_pct.value, Math.round((-7000 / 100000) * 100 * 100) / 100);
  const empty = await get(`/general-accounting/reports/ratios?book=${CI}&from=2027-03-01&to=2027-03-31`);
  assert.equal(Object.fromEntries(empty.ratios.map(x => [x.key, x])).gp_pct.value, null, 'no sales in March: no gross profit %');
});

// ── Exceptions, projection, Overview ─────────────────────────────────────────────────────────────────────────────

test('tax-audit exceptions: rule not active until it is, then the cash freight and the cash loan', gate, async () => {
  const before = await get(`/general-accounting/reports/exceptions?book=${CI}&from=2027-01-01&to=2027-03-31`);
  assert.ok(before.checks.every(c => c.status === 'rule_not_active'), 'no IN.ITAUDIT rule is active yet');
  const md = h.users.md.id;
  const activate = (key, params) => h.db.q(
    `INSERT INTO ga_tax_rules (book_id, area, rule_key, version, title, params, applicability, effective_from, status, reviewed_by_id, reviewed_by, reviewed_at, confidence)
     VALUES ($1, 'other', $2, 1, $2, $3::jsonb, 'test (Demo)', '2026-04-01', 'active', $4, 'Test MD', now(), 'verified')`, [CI, key, JSON.stringify(params), md]);
  await activate('IN.ITAUDIT.CASH_PAYMENT', { section: '36(4)', limit: 10000, goods_carriage_limit: 35000, compare: 'exceeds' });
  await activate('IN.ITAUDIT.CASH_LOAN_TAKEN', { section: '185(1)', limit: 20000, compare: 'at_least' });
  await activate('IN.ITAUDIT.MSME', { note: 'days to confirm' });
  const x = await get(`/general-accounting/reports/exceptions?book=${CI}&from=2027-01-01&to=2027-03-31`);
  const by = Object.fromEntries(x.checks.map(c => [c.rule_key, c]));
  assert.equal(by['IN.ITAUDIT.CASH_PAYMENT'].status, 'exceptions');
  assert.deepEqual(by['IN.ITAUDIT.CASH_PAYMENT'].items.map(i => [i.party, i.amount_paise, i.limit_paise]), [['Freight Inward (Demo)', 12000 * R, 10000 * R]]);
  assert.equal(by['IN.ITAUDIT.CASH_LOAN_TAKEN'].items[0].amount_paise, 25000 * R);
  assert.equal(by['IN.ITAUDIT.CASH_RECEIPT'].status, 'rule_not_active');
  assert.equal(by['IN.ITAUDIT.MSME'].status, 'needs_data', 'the seeded rule gives no days yet');
  assert.equal(by['IN.ITAUDIT.CASH_PAYMENT'].rule.section, '36(4)');
});

test('the cash-flow projection starts from the cash and bank before its first day and moves only by bills and recurring entries', gate, async () => {
  const p = await get(`/general-accounting/reports/cash-projection?book=${CI}&from=2027-04-01&bucket=month&periods=3`);
  assert.equal(p.opening_paise, 766000 * R);
  assert.equal(p.buckets.length, 3);
  const last = p.buckets[p.buckets.length - 1];
  assert.equal(last.closing_paise, p.opening_paise + p.buckets.reduce((s, b) => s + b.net_paise, 0));
  assert.ok(p.notes.some(n => /Nothing else is assumed/.test(n)));
});

test('the Overview as on 31 Jan: the month and the year to date, cash and bank, GST in the books, what waits; a viewer approves nothing', gate, async () => {
  const o = await get(`/general-accounting/overview?book=${CI}&on=2027-01-31`);
  assert.equal(o.tiles.profit_month.net_paise, 50000 * R);
  assert.equal(o.tiles.profit_ytd.with_carried_paise, 290000 * R);
  assert.equal(o.tiles.cash_bank.total_paise, 648000 * R);
  assert.equal(o.tiles.gst.payable_paise, 18000 * R);
  assert.equal(o.tiles.approvals.available, true);
  // Receivables and payables are bill-wise where the Receivables and Payables slice keeps bills; worked out here the same way.
  const bills = await h.db.q(
    `SELECT b.side, b.due_date, b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a JOIN ga_vouchers sv ON sv.id = a.voucher_id
            WHERE a.bill_id = b.id AND a.status = 'active' AND sv.voucher_date <= '2027-01-31'), 0) AS left
       FROM ga_bills b LEFT JOIN ga_vouchers rv ON rv.id = b.voucher_id
      WHERE b.book_id = $1 AND b.status <> 'cancelled' AND COALESCE(b.bill_date, rv.voucher_date) <= '2027-01-31'`, [CI]);
  const owed = side => bills.filter(b => b.side === side && Number(b.left) > 0).reduce((s, b) => s + Math.round(Number(b.left) * 100), 0);
  assert.equal(o.tiles.receivables.total_paise, owed('receivable'));
  assert.equal(o.tiles.payables.total_paise, owed('payable'));
  assert.equal(o.tiles.payables.ledger_balance_paise, 50000 * R, 'the creditor ledger, whatever the bills say');
  const viewer = await get(`/general-accounting/overview?book=${CI}&on=2027-01-31`, 'viewer');
  assert.equal(viewer.tiles.approvals.available, false);
});

test('budget against actual by department, and a grant limited to a department sees only its own lines', gate, async () => {
  const year = (await h.db.one(`SELECT id FROM ga_years WHERE book_id = $1 AND start_date = '2026-04-01'`, [CI])).id;
  const budget = (await h.db.one(`INSERT INTO ga_budgets (book_id, year_id, name, status, approved_by, approved_at) VALUES ($1, $2, 'FY 2026-27 (Demo)', 'approved', 'Test MD', now()) RETURNING id`, [CI, year])).id;
  await h.db.q(`INSERT INTO ga_budget_lines (book_id, budget_id, ledger_id, dims, month_no, amount) VALUES ($1, $2, $3, $4::jsonb, 10, 25000), ($1, $2, $3, $4::jsonb, 11, 25000)`,
    [CI, budget, L.rent, JSON.stringify({ [String(DIM)]: DEPT })]);
  const o = await get(`/general-accounting/overview?book=${CI}&on=2027-01-31`);
  const admin = o.tiles.departments.rows.find(r => r.value_id === DEPT);
  assert.deepEqual([admin.expense.budget_paise, admin.expense.actual_paise, admin.expense.variance_paise], [25000 * R, 20000 * R, 5000 * R], 'January only: the budget to date');
  // The plant admin, who has no grant, is given a department head's grant limited to Admin.
  await h.db.q(`INSERT INTO ga_access (user_id, book_id, roles, can_export, scope) VALUES ($1, $2, ARRAY['department_head'], true, $3::jsonb)`,
    [h.users.plant.id, CI, JSON.stringify({ dimension_values: [DEPT] })]);
  const scoped = await get(`/general-accounting/overview?book=${CI}&on=2027-01-31`, 'plant');
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.tiles.profit_month.net_paise, -20000 * R, 'only the rent tagged Admin');
  assert.equal(scoped.tiles.cash_bank.available, false);
  assert.equal(scoped.tiles.departments.rows.length, 1);
  const refused = await call('GET', `/general-accounting/reports/profit-loss?book=${CI}&from=2027-01-01&to=2027-01-31`, null, 'plant');
  assert.equal(refused.status, 403, 'a whole-book report refuses a scoped grant');
});

// ── Saved views and tiles ────────────────────────────────────────────────────────────────────────────────────────

test('saved views are the login\'s own: save, replace by name, make default, rename, delete; another login\'s is a 404', gate, async () => {
  const made = await call('POST', '/general-accounting/saved-views', { book_id: CI, report: 'profit-loss', name: 'Quarter', params: { from: '2027-01-01', to: '2027-03-31', hidden: ['tc-g9'] } }, 'acct');
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const again = await call('POST', '/general-accounting/saved-views', { book_id: CI, report: 'profit-loss', name: 'quarter', params: { from: '2027-01-01', to: '2027-02-28' }, is_default: true }, 'acct');
  assert.equal(again.body.view.id, made.body.view.id, 'the same name, capitals aside, replaces it');
  const list = await get(`/general-accounting/saved-views?book=${CI}&report=profit-loss`, 'acct');
  assert.equal(list.views.length, 1);
  assert.equal(list.views[0].is_default, true);
  assert.deepEqual(list.views[0].params, { from: '2027-01-01', to: '2027-02-28' });
  assert.equal((await get(`/general-accounting/saved-views?book=${CI}&report=profit-loss`, 'md')).views.length, 0, 'nobody sees another\'s views');
  assert.equal((await call('PUT', `/general-accounting/saved-views/${made.body.view.id}`, { name: 'Theirs' }, 'md')).status, 404);
  const renamed = await call('PUT', `/general-accounting/saved-views/${made.body.view.id}`, { name: 'Q4 so far' }, 'acct');
  assert.equal(renamed.body.view.name, 'Q4 so far');
  assert.equal((await call('DELETE', `/general-accounting/saved-views/${made.body.view.id}`, null, 'acct')).status, 200);
  assert.equal((await get(`/general-accounting/saved-views?book=${CI}&report=profit-loss`, 'acct')).views.length, 0);
  const tiles = await call('PUT', '/general-accounting/overview/tiles', { book_id: CI, tiles: ['cash_bank', 'profit_month', 'approvals'] }, 'acct');
  assert.equal(tiles.status, 200);
  assert.deepEqual((await get(`/general-accounting/overview?book=${CI}&on=2027-01-31`, 'acct')).layout, ['cash_bank', 'profit_month', 'approvals']);
  const actions = (await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'saved_view' ORDER BY id`)).map(r => r.action);
  assert.deepEqual(actions.slice(0, 4), ['create', 'update', 'update', 'delete']);
});

// ── Exports ──────────────────────────────────────────────────────────────────────────────────────────────────────

const download = async (path, body, who = 'md') => {
  const res = await fetch(`${h.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${h.users[who].token}` }, body: JSON.stringify(body) });
  return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), buffer: Buffer.from(await res.arrayBuffer()) };
};

test('a report exports as CSV and as Excel, headed with the letterhead, and every export is audited; a grant without export is refused', gate, async () => {
  const csv = await download('/general-accounting/exports/report', { book_id: CI, report: 'profit-loss', format: 'csv', params: { from: '2027-01-01', to: '2027-01-31' } });
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  const text = csv.buffer.toString('utf8');
  assert.match(text, /^﻿Colour Impressions/);
  assert.match(text, /Gross Profit c\/o,80000\.00/);
  assert.match(text, /Nett Profit,50000\.00/);
  const xlsx = await download('/general-accounting/exports/report', { book_id: CI, report: 'balance-sheet', format: 'xlsx', params: { to: '2027-03-31', format: 'icai_noncorp' } });
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.buffer.subarray(0, 2).toString(), 'PK', 'an Excel workbook is a zip');
  for (const report of ['trial-balance', 'cash-flow', 'general-ledger', 'ratios', 'exceptions', 'cash-projection', 'closing-stock', 'journal-register', 'self-approved']) {
    const r = await download('/general-accounting/exports/report', { book_id: CI, report, format: 'csv', params: { from: '2027-01-01', to: '2027-03-31' } });
    assert.equal(r.status, 200, `${report}: ${r.buffer.toString('utf8').slice(0, 200)}`);
  }
  const reg = await download('/general-accounting/exports/report', { book_id: CI, report: 'register', format: 'xlsx', params: { kind: 'sales', from: '2027-01-01', to: '2027-03-31' } });
  assert.equal(reg.status, 200);
  const led = await download('/general-accounting/exports/report', { book_id: CI, report: 'ledger', format: 'csv', params: { ledger: L.bank, from: '2027-01-01', to: '2027-03-31' } });
  assert.equal(led.status, 200);
  const col = await download('/general-accounting/exports/report', { book_id: CI, report: 'columnar', format: 'xlsx', params: { report: 'trial-balance', mode: 'monthly', from: '2027-01-01', to: '2027-03-31' } });
  assert.equal(col.status, 200);
  const refused = await download('/general-accounting/exports/report', { book_id: CI, report: 'profit-loss', format: 'csv', params: { from: '2027-01-01', to: '2027-01-31' } }, 'viewer');
  assert.equal(refused.status, 403, 'the viewer\'s grant does not export');
  const rows = await h.db.q(`SELECT entity, action, source, after FROM ga_audit_log WHERE action = 'export' AND book_id = $1 ORDER BY id`, [CI]);
  assert.ok(rows.length >= 14);
  assert.ok(rows.every(r => r.source === 'ui'));
  assert.deepEqual(rows[0].after.report, 'profit-loss');
  assert.deepEqual(rows[0].after.params, { from: '2027-01-01', to: '2027-01-31' });
  const printed = await call('POST', '/general-accounting/exports/audit', { book_id: CI, report: 'balance-sheet', format: 'print', params: { to: '2027-03-31' } });
  assert.equal(printed.status, 200);
  const history = await get(`/general-accounting/exports/history?book=${CI}`);
  assert.equal(history.exports[0].format, 'print');
});

test('the audit pack and the whole book: one workbook, one JSON of every ga_* row of the book, both audited; neither for a viewer', gate, async () => {
  const pack = await download('/general-accounting/exports/audit-pack', { book_id: CI, from: '2027-01-01', to: '2027-03-31' });
  assert.equal(pack.status, 200);
  assert.equal(pack.buffer.subarray(0, 2).toString(), 'PK');
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(pack.buffer);
  assert.deepEqual(wb.worksheets.map(w => w.name), ['Read me', 'General ledger', 'Vouchers', 'Approvals', 'Audit log', 'Rules in force', 'Trial balance']);
  const book = await download('/general-accounting/exports/book', { book_id: CI });
  assert.equal(book.status, 200);
  const json = JSON.parse(book.buffer.toString('utf8'));
  assert.equal(json.tables.ga_books.length, 1);
  assert.equal(json.tables.ga_books[0].id, CI);
  assert.ok(json.tables.ga_vouchers.every(v => v.book_id === CI));
  assert.ok(json.tables.ga_vouchers.length >= 15);
  assert.ok(json.manifest.tables.some(t => t.table === 'ga_saved_views'));
  assert.equal((await download('/general-accounting/exports/book', { book_id: CI }, 'viewer')).status, 403);
  const audit = await h.db.q(`SELECT entity FROM ga_audit_log WHERE action = 'export' AND entity IN ('audit_pack', 'book')`);
  assert.deepEqual(audit.map(a => a.entity).sort(), ['audit_pack', 'book']);
});

test('the letterhead: the book\'s name, address and GSTIN; the reads refuse a book the login does not hold', gate, async () => {
  const lh = await get(`/general-accounting/reports/letterhead?book=${CI}`);
  assert.equal(lh.name, 'Colour Impressions');
  assert.ok(lh.address);
  assert.match(lh.gstin, /^[0-9]{2}[A-Z]{5}/);
  const dp = (await h.db.one(`SELECT id FROM ga_books WHERE code = 'DP'`)).id;
  assert.equal((await call('GET', `/general-accounting/reports/balance-sheet?book=${dp}&to=2027-03-31`, null, 'viewer')).status, 403);
  assert.equal((await call('GET', `/general-accounting/reports/balance-sheet?book=${CI}&to=nonsense`)).status, 400);
});

test('the local backup: one CSV per ga_* table and a manifest, read in one snapshot, changing nothing (not even the audit log)', gate, async () => {
  const before = await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_audit_log) AS audit, (SELECT COUNT(*)::int FROM ga_vouchers) AS vouchers');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ga-export-test-')), 'backup');
  const script = fileURLToPath(new URL('../../scripts/ga-export.mjs', import.meta.url));
  const said = execFileSync(process.execPath, [script, '--out', dir], { env: { ...process.env }, encoding: 'utf8' });
  assert.match(said, /ga-export: \d+ tables/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const tables = Object.fromEntries(manifest.tables.map(t => [t.table, t]));
  for (const t of ['ga_books', 'ga_vouchers', 'ga_voucher_lines', 'ga_audit_log', 'ga_saved_views', 'ga_report_mappings', 'ga_closing_stock']) assert.ok(tables[t], t);
  assert.equal(tables.ga_vouchers.rows, before.vouchers);
  const csv = fs.readFileSync(path.join(dir, 'ga_vouchers.csv'), 'utf8').split('\r\n');
  assert.equal(csv[0].split(',')[0], 'id');
  assert.equal(csv.filter(Boolean).length, before.vouchers + 1, 'a header and a line a voucher');
  const after = await h.db.one('SELECT (SELECT COUNT(*)::int FROM ga_audit_log) AS audit, (SELECT COUNT(*)::int FROM ga_vouchers) AS vouchers');
  assert.deepEqual(after, before, 'it only read');
  const again = (() => { try { execFileSync(process.execPath, [script, '--out', dir], { env: { ...process.env }, encoding: 'utf8', stdio: 'pipe' }); return 0; } catch (e) { return e.status; } })();
  assert.equal(again, 2, 'a folder that is not empty is refused');
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

// ── Year-end close (S8): left out of every period profit, kept by the balance sheet and the as-at trial balance ─────
// The closing journals as the Core slice makes them (ga-yearend.js): dated the year's last day, source_type 'yearend', source_key
// '<year>:pl:<n>' or '<year>:capital:<n>', a ledger's balance closed by each dimension combination. Last in the file: it closes the year.
test('a year-end close and its reversal are no period\'s profit: the statements, columns, ratios, Overview and cash flow leave them out; the balance sheet keeps them', gate, async () => {
  const before = {
    pl: await plOf('from=2027-01-01&to=2027-03-31'),
    cols: await get(`/general-accounting/reports/columnar?book=${CI}&report=profit-loss&mode=monthly&from=2027-01-01&to=2027-03-31`),
    ratios: await get(`/general-accounting/reports/ratios?book=${CI}&from=2027-01-01&to=2027-03-31`),
    cf: await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31&method=indirect&suggest=1`),
  };
  assert.deepEqual(before.pl.net_profit, [-7000 * R]);
  const plAc = (await h.db.one(`SELECT id FROM ga_ledgers WHERE book_id = $1 AND name = 'Profit & Loss A/c'`, [CI])).id;
  const dims = { [String(DIM)]: DEPT };
  const close = await post('journal', '2027-03-31', [
    line(L.sales, 700000, 0), line(L.interest, 5000, 0),
    line(L.purch, 0, 350000), line(L.rent, 0, 20000, { dims }), line(L.rent, 0, 60000), line(L.depr, 0, 10000), line(L.freight, 0, 12000),
    line(L.change, 0, 20000), line(plAc, 0, 233000),
  ], { source_type: 'yearend', source_key: '2026-27:pl:1', narration: 'Year-end close 2026-27 (Demo)' });
  await post('journal', '2027-03-31', [line(plAc, 233000, 0), line(L.capital, 0, 233000)], { source_type: 'yearend', source_key: '2026-27:capital:1' });

  // Every period profit is what it was.
  const pl = await plOf('from=2027-01-01&to=2027-03-31');
  assert.deepEqual(pl.net_profit, [-7000 * R], 'the quarter\'s profit is not emptied by the close');
  assert.deepEqual(pl.carried_in.with_period.values, [233000 * R]);
  assert.deepEqual(rowsOf(pl.sections[0].cr)['Sales Accounts'], [100000 * R]);
  assert.ok(pl.notes.some(n => /year-end closing journal/.test(n)));
  assert.deepEqual((await plOf('from=2027-03-01&to=2027-03-31&format=icai_noncorp')).net_profit, [0], 'March: the close is no March income or expense');
  const cols = await get(`/general-accounting/reports/columnar?book=${CI}&report=profit-loss&mode=monthly&from=2027-01-01&to=2027-03-31`);
  assert.deepEqual(cols.net_profit, before.cols.net_profit);
  const ratios = await get(`/general-accounting/reports/ratios?book=${CI}&from=2027-01-01&to=2027-03-31`);
  assert.deepEqual(ratios.ratios.filter(r => r.key === 'gp_pct' || r.key === 'np_pct').map(r => [r.key, r.value]),
    before.ratios.ratios.filter(r => r.key === 'gp_pct' || r.key === 'np_pct').map(r => [r.key, r.value]));
  const cf = await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31&method=indirect&suggest=1`);
  assert.equal(cf.net_profit_paise, -7000 * R);
  assert.deepEqual(cf.sections.map(s => [s.key, s.total_paise]), before.cf.sections.map(s => [s.key, s.total_paise]));
  const o = await get(`/general-accounting/overview?book=${CI}&on=2027-03-31`);
  assert.equal(o.tiles.profit_ytd.with_carried_paise, 233000 * R);
  assert.equal(o.tiles.departments.rows.find(r => r.value_id === DEPT).expense.actual_paise, 20000 * R, 'the close of the tagged rent is no department\'s spending');

  // The balance sheet keeps the close: the profit is in the capital now, and the Profit & Loss A/c says how it got there.
  const bs = await bsOf('to=2027-03-31');
  const [liab, assets] = bs.sides;
  assert.deepEqual(liab.totals, assets.totals);
  assert.deepEqual(assets.totals, [2176000 * R]);
  const l = rowsOf(liab);
  assert.deepEqual([l['Profit & Loss A/c'], l['Opening Balance'], l['Current Period'], l['Transferred at the year end (to the capital)']],
    [[0], [0], [233000 * R], [-233000 * R]]);
  assert.deepEqual(l['Capital Account'], [1743000 * R]);
  const icai = await bsOf('to=2027-03-31&format=icai_noncorp');
  const lines = Object.fromEntries(icai.sides.flatMap(s => s.rows).filter(r => r.kind === 'line').map(r => [r.line, r.values[0]]));
  assert.equal(lines.owners_capital, 1743000 * R);
  assert.equal(lines.reserves, 0, 'the year\'s profit and its close net to nothing in reserves');
  assert.deepEqual(icai.sides[0].totals, icai.sides[1].totals);
  const tb = await get(`/general-accounting/reports/trial-balance?book=${CI}&to=2027-03-31`);
  const closing = Object.fromEntries(tb.ledgers.map(x => [x.id, x.closing_paise]));
  assert.equal(closing[L.sales] ?? 0, 0, 'the as-at trial balance keeps the close: the income ledgers are closed');
  assert.equal(closing[L.capital], -1743000 * R);
  const tbCols = await get(`/general-accounting/reports/columnar?book=${CI}&report=trial-balance&cols=2027-01-01:2027-03-31`);
  assert.equal((tbCols.sections[0].rows.find(r => r.ledger_id === L.sales)?.values ?? [0])[0], 0);

  // A reversal of the close has no source of its own: it is left out because what it reverses is a close.
  const back = await call('POST', `/general-accounting/vouchers/${close.id}/reverse`, { date: '2027-03-31', reason: 'closed too early (Demo)' }, 'md');
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.voucher.status, 'posted');
  assert.deepEqual((await plOf('from=2027-01-01&to=2027-03-31')).net_profit, [-7000 * R], 'the reversal of the close is no profit either');
  const after = await bsOf('to=2027-03-31');
  assert.deepEqual(after.sides[0].totals, after.sides[1].totals);
  const la = rowsOf(after.sides[0]);
  assert.deepEqual([la['Profit & Loss A/c'], la['Opening Balance'], la['Current Period'], la['Transferred at the year end (to the capital)']],
    [[0], [0], [233000 * R], [-233000 * R]]);
  const cfAfter = await get(`/general-accounting/reports/cash-flow?book=${CI}&from=2027-01-01&to=2027-03-31&method=indirect&suggest=1`);
  assert.equal(cfAfter.net_change_paise, before.cf.net_change_paise);
});
