// General Accounting — its own invoicing's reports (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.15; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 17) against a real Postgres: pending sales orders, the item-wise sales and
// purchase registers, the items waiting for the ERP, each read by its route and exported through POST /general-accounting/exports/report.
// Every party, item and figure is invented (ga-pg-trade-fixtures.js).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-reports.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTradeBoot } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-reports', { settings: true }); });
after(async () => { await T?.h.close(); });

const item = (id, qty, rate, extra = {}) => ({ item: { source: 'product', id }, qty, rate, ...extra });
const get = (path, query) => T.ok('GET', `/general-accounting/reports/${path}?${new URLSearchParams({ book: String(T.CI), ...query })}`, null, 'viewer');
const download = async body => {
  const res = await fetch(`${T.h.base}/general-accounting/exports/report`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${T.h.users.md.token}` }, body: JSON.stringify(body),
  });
  return { status: res.status, type: res.headers.get('content-type'), text: Buffer.from(await res.arrayBuffer()).toString('utf8') };
};
const FEB = { from: '2027-02-01', to: '2027-02-28' };

test('pending orders lists open lines with figures and filters to overdue', gate, async () => {
  const o = (await T.ok('POST', '/general-accounting/sales-orders', { book_id: T.CI, party_ledger_id: T.L.pharma, order_no: 'PO-7001', order_date: '2027-01-05',
    due_date: '2027-02-10', lines: [item(T.ERP.carton1, '10000', '2.45'), item(T.ERP.carton2, '5000', '3.10', { due_date: '2027-01-25' })] })).order;
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-12', lines: [item(T.ERP.carton1, '4000', '2.45', { order_line_id: o.lines[0].id })] });
  const all = await get('pending-orders', { as_on: '2027-01-31' });
  assert.deepEqual(all.rows.map(r => [r.order_no, r.party_name, r.item_name, r.ordered_e3, r.billed_e3, r.pending_e3, r.pending_value_paise, r.due_date, r.days_overdue]), [
    ['PO-7001', 'Demo Pharma Ltd (Demo)', 'Carton DP-220 (Demo)', 5000000, 0, 5000000, 1550000, '2027-01-25', 6],
    ['PO-7001', 'Demo Pharma Ltd (Demo)', 'Carton DP-110 (Demo)', 10000000, 4000000, 6000000, 1470000, '2027-02-10', 0]], 'by when they are due');
  assert.deepEqual(all.totals, { lines: 2, pending_value_paise: 3020000 });
  assert.deepEqual((await get('pending-orders', { as_on: '2027-01-31', overdue: '1' })).rows.map(r => r.item_name), ['Carton DP-220 (Demo)']);
  assert.deepEqual((await get('pending-orders', { as_on: '2027-01-31', item: `product:${T.ERP.carton1}` })).rows.map(r => r.pending_e3), [6000000]);
  assert.deepEqual((await get('pending-orders', { as_on: '2027-01-31', party: String(T.L.bluepeak) })).rows, []);
});

test('the item-wise sales register by item totals quantity and value', gate, async () => {
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-02-03', lines: [item(T.ERP.carton1, '1000', '2.45'), item(T.ERP.carton2, '500', '3.10')] });
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-02-05', lines: [item(T.ERP.carton1, '2000', '2.45')] });
  const byItem = await get('item-register', { side: 'sales', ...FEB, by: 'item' });
  assert.deepEqual(byItem.rows.map(r => [r.label, r.qty_e3, r.unit, r.taxable_paise, r.igst_paise, r.total_paise, r.lines]), [
    ['Carton DP-110 (Demo)', 3000000, 'NOS', 735000, 36750, 771750, 2], ['Carton DP-220 (Demo)', 500000, 'NOS', 155000, 7750, 162750, 1]]);
  assert.deepEqual([byItem.totals.taxable_paise, byItem.totals.total_paise, byItem.totals.lines], [890000, 934500, 3]);
  const lines = await get('item-register', { side: 'sales', ...FEB });
  assert.deepEqual(lines.rows.map(r => [r.date, r.party_name, r.item_name, r.qty, r.unit, r.rate, r.taxable_paise, r.igst_paise, r.total_paise]), [
    ['2027-02-03', 'Demo Pharma Ltd (Demo)', 'Carton DP-110 (Demo)', 1000, 'NOS', 2.45, 245000, 12250, 257250],
    ['2027-02-03', 'Demo Pharma Ltd (Demo)', 'Carton DP-220 (Demo)', 500, 'NOS', 3.1, 155000, 7750, 162750],
    ['2027-02-05', 'Demo Pharma Ltd (Demo)', 'Carton DP-110 (Demo)', 2000, 'NOS', 2.45, 490000, 24500, 514500]]);
  assert.ok(lines.rows.every(r => /^CI-SV-2627-\d{4}$/.test(r.number)));
  assert.deepEqual((await get('item-register', { side: 'sales', ...FEB, by: 'party' })).rows.map(r => [r.label, r.taxable_paise]), [['Demo Pharma Ltd (Demo)', 890000]]);
  assert.deepEqual((await get('item-register', { side: 'sales', from: '2027-01-01', to: '2027-02-28', by: 'month' })).rows.map(r => [r.label, r.taxable_paise]),
    [['2027-01', 980000], ['2027-02', 890000]]);
  assert.equal((await T.call('GET', `/general-accounting/reports/item-register?book=${T.CI}&side=both&from=2027-02-01&to=2027-02-28`, null, 'viewer')).status, 400);
});

test('the purchase register shows the expense line beside the item line', gate, async () => {
  const freightIn = (await T.ok('POST', '/general-accounting/ledgers', { book_id: T.CI, group_id: T.G.IndirectExpenses, name: 'Freight Inward (Demo)' })).ledger.id;
  await T.post('purchase_bill', { party_ledger_id: T.L.greyleaf, date: '2027-02-06', bill_ref: 'GB/401', bill_date: '2027-02-05',
    lines: [{ item: { source: 'material', id: T.ERP.ink }, qty: '20', rate: '450' },
      { ledger_id: freightIn, description: 'Freight inward', hsn_sac: '996511', amount_paise: 50000, gst_rate: '18', rate_confirmed: true }] });
  const reg = await get('item-register', { side: 'purchase', ...FEB });
  assert.deepEqual(reg.rows.map(r => [r.kind, r.name, r.ledger_name, r.qty, r.unit, r.taxable_paise, r.cgst_paise + r.sgst_paise]), [
    ['item', 'Demo Ink Black (Demo)', 'Purchases (Demo)', 20, 'kg', 900000, 162000], ['ledger', 'Freight inward', 'Freight Inward (Demo)', null, null, 50000, 9000]],
    'the unit as the line keeps it (the ERP\'s, for the ink)');
  assert.deepEqual(reg.rows.map(r => r.number), ['GB/401', 'GB/401'], 'a purchase goes by the supplier\'s bill number');
});

test('a flagged ledger line is on the waiting list', gate, async () => {
  const flagged = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-02-08', lines: [{ ledger_id: T.L.salesInter,
    description: 'Carton DP-330, not in the ERP yet (Demo)', hsn_sac: '48192090', qty: '300', unit: 'NOS', rate: '2.80', erp_missing: true }] });
  const w = await get('waiting-items', FEB);
  assert.deepEqual(w.rows.map(r => [r.voucher_id, r.status, r.number, r.party_name, r.description, r.qty, r.unit]), [
    [flagged.voucher.id, 'draft', null, 'Demo Pharma Ltd (Demo)', 'Carton DP-330, not in the ERP yet (Demo)', 300, 'NOS']], 'a draft is on the list too');
  assert.deepEqual((await get('waiting-items', { from: '2027-03-01', to: '2027-03-31' })).rows, []);
});

test('each exports through POST /general-accounting/exports/report', gate, async () => {
  for (const [report, params, says] of [['pending_orders', { as_on: '2027-01-31' }, /Carton DP-220/], ['item_register', { side: 'sales', ...FEB, by: 'item' }, /Carton DP-110/],
    ['waiting_items', FEB, /Carton DP-330/]]) {
    const r = await download({ book_id: T.CI, report, format: 'csv', params });
    assert.equal(r.status, 200, `${report}: ${r.text.slice(0, 300)}`);
    assert.match(r.type, /text\/csv/);
    assert.match(r.text, says, report);
  }
  const audit = await T.h.db.q(`SELECT after->>'report' AS report FROM ga_audit_log WHERE entity = 'report' AND action = 'export' AND book_id = $1 ORDER BY id`, [T.CI]);
  assert.deepEqual(audit.map(a => a.report).slice(-3), ['pending_orders', 'item_register', 'waiting_items'], 'each export audited');
});
