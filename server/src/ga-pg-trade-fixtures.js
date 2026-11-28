// General Accounting — its own invoicing (plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 1): one boot of the real-database
// harness with what the own-invoicing tests share, for the files that opt in with GA_PG=1. Not a *.test.js, so `npm test` never runs it,
// and no app code imports it.
//
//   const T = await gaTradeBoot('trade-docs', { settings: true });
//   const v = await T.post('sales_invoice', T.saleForm());
//
// Every party, item, GSTIN, PAN, figure and rule here is invented. The ERP rows (customers, a vendor, materials, products, a tool) go in by
// SQL as test setup: General Accounting itself never writes an ERP table. Book CI is in state 03; its books begin 2027-01-01.
//   L     CI ledger ids: pharma, bluepeak (customers linked to the ERP), walkin (a customer with no ERP link), greyleaf (a vendor linked to
//         the ERP), salesInter, salesLocal, salesReturns, purchases, purchaseReturns, freight, roundOff, and the six GST tax-role ledgers
//         outCgst, outSgst, outIgst, inCgst, inSgst, inIgst
//   ERP   ERP ids: pharma, bluepeak (customers), greyleaf (vendor), board, ink (materials), carton1, carton2 (pharma's products), label1
//         (bluepeak's), oldCarton (pharma's, switched off), die (a tool)
//   { settings: true } also writes (SQL) the book's item defaults (product:carton, product:label, material:ink), its ledger rules (sales by
//   supply, sales returns, purchases, purchase returns) and the "GST follows the goods" mark on freight.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaGstinCheckChar } from './ga-tax-in.js';

export const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;

export async function gaTradeBoot(label, { settings = false, booksBegin = null } = {}) {
  const h = await gaBootPg(label, booksBegin ? { booksBegin } : {});
  try {
    return await gaTradeSetup(h, { settings });
  } catch (e) {
    await h.close();      // a setup that fails must not leave its Postgres and server running: the test process would never end
    throw e;
  }
}

async function gaTradeSetup(h, { settings }) {
  const { CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id]));
  const call = (method, url, body, who = 'acct') => h.call(method, url, body, who);
  const ok = async (method, url, body, who = 'acct') => {
    const r = await call(method, url, body, who);
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const strip = name => name.replace(/[^A-Za-z0-9]/g, '');
  const G = Object.fromEntries((await ok('GET', `/general-accounting/books/${CI}/groups`)).groups.map(g => [strip(g.name), g.id]));
  const ledger = async (group, name, fields = {}) => {
    const id = (await ok('POST', '/general-accounting/ledgers', { book_id: CI, group_id: group, name })).ledger.id;
    const cols = Object.keys(fields);
    if (cols.length) await h.db.q(`UPDATE ga_ledgers SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(fields)]);
    return id;
  };
  const one = async (sql, args) => (await h.db.q(sql, args))[0].id;

  // The ERP's masters, as the ERP's own screens would hold them (test setup only).
  const ERP = {};
  ERP.pharma = await one(`INSERT INTO customers (name, city, state, gstin) VALUES ('Demo Pharma Ltd (Demo)', 'Baddi', 'Himachal Pradesh', $1) RETURNING id`, [gstinOf('02', 'AAACD1234E')]);
  ERP.bluepeak = await one(`INSERT INTO customers (name, city, state, gstin) VALUES ('Bluepeak Labs (Demo)', 'Mohali', 'Punjab', $1) RETURNING id`, [gstinOf('03', 'AAKFB5678R')]);
  ERP.greyleaf = await one(`INSERT INTO vendors (name, city, address, state, state_code, gstin) VALUES ('Greyleaf Boards (Demo)', 'Ludhiana', 'Plot 9, Demo Estate', 'Punjab', '03', $1) RETURNING id`,
    [gstinOf('03', 'AABCG4321T')]);
  ERP.board = await one(`INSERT INTO materials (name, category, unit, code, hsn_code) VALUES ('Demo Board 300 GSM (Demo)', 'board', 'sheets', 'MAT-DEMO-1', '48109900') RETURNING id`);
  ERP.ink = await one(`INSERT INTO materials (name, category, unit, code) VALUES ('Demo Ink Black (Demo)', 'ink', 'kg', 'MAT-DEMO-2') RETURNING id`);
  const product = (customer, code, name, type, partyCode = null, active = 1) => one(
    `INSERT INTO products (customer_id, name, code, board_material_id, product_type, party_item_code, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [customer, name, code, ERP.board, type, partyCode, active]);
  ERP.carton1 = await product(ERP.pharma, 'DEMO-CTN-110', 'Carton DP-110 (Demo)', 'carton', 'DP-110');
  ERP.carton2 = await product(ERP.pharma, 'DEMO-CTN-220', 'Carton DP-220 (Demo)', 'carton', 'DP-220');
  ERP.label1 = await product(ERP.bluepeak, 'DEMO-LBL-01', 'Label BL-01 (Demo)', 'label');
  ERP.oldCarton = await product(ERP.pharma, 'DEMO-CTN-OLD', 'Carton DP-OLD (Demo)', 'carton', null, 0);
  ERP.die = await one(`INSERT INTO tools (family, code, title) VALUES ('die', 'DIE-DEMO-9001', 'Die 9001 (Demo)') RETURNING id`);

  // General Accounting's ledgers in CI.
  const L = {};
  L.pharma = await ledger(G.SundryDebtors, 'Demo Pharma Ltd (Demo)', { gstin: gstinOf('02', 'AAACD1234E'), state_code: '02', credit_days: 30, party_type: 'customer', party_id: ERP.pharma });
  L.bluepeak = await ledger(G.SundryDebtors, 'Bluepeak Labs (Demo)', { gstin: gstinOf('03', 'AAKFB5678R'), state_code: '03', credit_days: 45, party_type: 'customer', party_id: ERP.bluepeak });
  L.walkin = await ledger(G.SundryDebtors, 'Walk-in Buyer (Demo)');
  L.greyleaf = await ledger(G.SundryCreditors, 'Greyleaf Boards (Demo)', { gstin: gstinOf('03', 'AABCG4321T'), state_code: '03', credit_days: 30, party_type: 'vendor', party_id: ERP.greyleaf });
  for (const [key, role, name] of [['outCgst', 'output_cgst', 'Output CGST (Demo)'], ['outSgst', 'output_sgst', 'Output SGST (Demo)'],
    ['outIgst', 'output_igst', 'Output IGST (Demo)'], ['inCgst', 'input_cgst', 'Input CGST (Demo)'], ['inSgst', 'input_sgst', 'Input SGST (Demo)'],
    ['inIgst', 'input_igst', 'Input IGST (Demo)']]) L[key] = await ledger(G.DutiesTaxes, name, { tax_role: role });
  L.roundOff = await ledger(G.IndirectExpenses, 'Round Off (Demo)');
  L.salesInter = await ledger(G.SalesAccounts, 'Sales Interstate (Demo)');
  L.salesLocal = await ledger(G.SalesAccounts, 'Sales Local (Demo)');
  L.salesReturns = await ledger(G.SalesAccounts, 'Sales Returns (Demo)');
  L.purchases = await ledger(G.PurchaseAccounts, 'Purchases (Demo)');
  L.purchaseReturns = await ledger(G.PurchaseAccounts, 'Purchase Returns (Demo)');
  L.freight = await ledger(G.IndirectIncomes, 'Freight Outward (Demo)');

  // The GST rules in force (invented test values), as the Compliance slice's registry holds them, reviewed.
  for (const [prefix, rate] of [['4819', 5], ['4821', 18], ['9967', 18], ['4810', 18], ['3215', 18]]) {
    await h.db.q(
      `INSERT INTO ga_tax_rules (book_id, area, rule_key, version, title, params, applicability, effective_from, status, reviewed_by_id, reviewed_by)
       VALUES ($1, 'gst_rate', $2, 1, $3, $4::jsonb, 'test', '2025-04-01', 'active', $5, 'Test MD')`,
      [CI, `IN.GST.RATE.${prefix}`, `GST on ${prefix} (test)`, JSON.stringify({ hsn_prefixes: [prefix], rate }), h.users.md.id]);
  }

  if (settings) {
    for (const [source, kind, hsn, unit, uqc] of [['product', 'carton', '48192090', 'NOS', 'NOS'], ['product', 'label', '48211020', 'NOS', 'NOS'],
      ['material', 'ink', '32151990', 'KG', 'KGS']]) {
      await h.db.q('INSERT INTO ga_item_defaults (book_id, item_source, item_kind, hsn_sac, unit, uqc) VALUES ($1, $2, $3, $4, $5, $6)', [CI, source, kind, hsn, unit, uqc]);
    }
    for (const [purpose, supply, ledgerId] of [['sales', 'inter', L.salesInter], ['sales', 'intra', L.salesLocal], ['sales_return', null, L.salesReturns],
      ['purchase', null, L.purchases], ['purchase_return', null, L.purchaseReturns]]) {
      await h.db.q('INSERT INTO ga_item_ledger_rules (book_id, purpose, supply, ledger_id) VALUES ($1, $2, $3, $4)', [CI, purpose, supply, ledgerId]);
    }
    await h.db.q('UPDATE ga_ledgers SET gst_follows_goods = true WHERE id = $1', [L.freight]);
  }

  const entry = (kind, form, who = 'acct', key = randomUUID()) => ok('POST', '/general-accounting/arap/entries', { book_id: CI, kind, form, client_key: key }, who);
  const submit = (id, who = 'acct') => ok('POST', `/general-accounting/vouchers/${id}/submit`, null, who).then(b => b.voucher);
  const approve = (id, who = 'md') => ok('POST', `/general-accounting/vouchers/${id}/approve`, null, who).then(b => b.voucher);
  // submitted, and approved by the MD when the book's rule makes it wait (a credit note, say): the voucher as it posted
  const postEntry = async (id, who = 'acct') => { const v = await submit(id, who); return v.status === 'submitted' ? approve(v.id) : v; };
  const post = async (kind, form, who = 'acct') => postEntry((await entry(kind, form, who)).voucher.id, who);
  const rowsOf = voucherId => h.db.q('SELECT * FROM ga_arap_lines WHERE voucher_id = $1 ORDER BY line_no', [voucherId]);
  const detailsOf = async voucherId => (await h.db.q('SELECT * FROM ga_arap_details WHERE voucher_id = $1', [voucherId]))[0] ?? null;
  const saleForm = (over = {}) => ({
    party_ledger_id: L.pharma, date: '2027-01-15',
    lines: [{ ledger_id: L.salesInter, description: 'Printed carton (Demo)', hsn_sac: '48192090', qty: '1000', unit: 'NOS', rate: '2.45' }],
    ...over,
  });
  return { h, CI, DP, G, L, ERP, ok, call, entry, submit, approve, postEntry, post, rowsOf, detailsOf, saleForm };
}
