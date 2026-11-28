// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.1, §8.2, §8.5, §8.7–§8.10,
// §8.12; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 7, 10, 15, 16) against a real Postgres: the bill form's rows —
// one line row per line and one details row per form, written from the same form in the same transaction as every save, frozen with the
// voucher — and what reads them. Every party, item and figure is invented (ga-pg-trade-fixtures.js).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-docs.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTradeBoot, gstinOf } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-docs', { settings: true }); });
after(async () => { await T?.h.close(); });

const item = (id, qty, rate, extra = {}) => ({ item: { source: 'product', id }, qty, rate, ...extra });
const freight = (paise, extra = {}) => ({ ledger_id: T.L.freight, description: 'Freight outward', hsn_sac: '996791', amount_paise: paise, ...extra });
const billTo = { name: 'Demo Pharma Ltd', line1: 'Plot 4, Demo Area', place: 'Baddi', pin: '173205', state_code: '02' };
const shipTo = { name: 'Demo Pharma Ltd, Plant 2', line1: 'Khasra 77', place: 'Nalagarh', pin: '174101', state_code: '02' };
const transport = { dispatched_through: 'Demo Roadways', transport_mode: 'road', vehicle_no: 'PB01AB1234', lr_no: 'LR-77', lr_date: '2027-01-15',
  destination: 'Baddi', distance_km: 180 };
let posted;   // the invoice the first test posts, read again by later ones

test('form and rows agree: every row\'s voucher line and GST row say what the row says', gate, async () => {
  posted = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', bill_to: billTo, ship_to: shipTo, details: transport,
    lines: [item(T.ERP.carton1, '10000', '2.45', { description: 'Batch AB12', packages: '20 boxes' }), item(T.ERP.carton2, '500', '3.10'), freight(150000)] });
  assert.equal(posted.status, 'posted');
  const rows = await T.rowsOf(posted.id);
  assert.equal(rows.length, 3);
  for (const r of rows) {
    const line = (await T.h.db.q('SELECT ledger_id, credit FROM ga_voucher_lines WHERE voucher_id = $1 AND line_no = $2', [posted.id, r.voucher_line_no]))[0];
    assert.equal(line.ledger_id, r.ledger_id, `line ${r.line_no}: the ledger`);
    assert.equal(line.credit, r.taxable, `line ${r.line_no}: the value`);
    const tax = (await T.h.db.q(`SELECT taxable_value, rate, hsn_sac FROM ga_voucher_taxes WHERE voucher_id = $1 AND line_no = $2 AND tax_kind = 'gst'`,
      [posted.id, r.voucher_line_no]))[0];
    assert.deepEqual([tax.taxable_value, Number(tax.rate), tax.hsn_sac], [r.taxable, Number(r.gst_rate), r.hsn_sac], `line ${r.line_no}: the GST row`);
  }
  assert.deepEqual(rows.map(r => [r.kind, r.item_source, r.item_id, r.item_name, r.uqc, r.packages]), [
    ['item', 'product', T.ERP.carton1, 'Carton DP-110 (Demo)', 'NOS', '20 boxes'],
    ['item', 'product', T.ERP.carton2, 'Carton DP-220 (Demo)', 'NOS', null],
    ['ledger', null, null, null, null, null]]);
  assert.deepEqual(rows.map(r => [r.ledger_id, Number(r.gst_rate)]), [[T.L.salesInter, 5], [T.L.salesInter, 5], [T.L.freight, 5]],
    'items post by the rule; freight follows the goods');
  const form = (await T.h.db.q('SELECT form FROM ga_arap_forms WHERE voucher_id = $1', [posted.id]))[0].form;
  assert.deepEqual(rows.map(r => r.line_no), form.lines.map((_, i) => i + 1));
  assert.equal(form.lines[0].item.name, 'Carton DP-110 (Demo)', 'the stored form is the stamped one');
});

test('the details row holds the bill-to, ship-to and dispatch as sent, and the entry reads them back', gate, async () => {
  const d = await T.detailsOf(posted.id);
  assert.deepEqual([d.bill_to.place, d.bill_to.pin, d.ship_to.place, d.dispatched_through, d.vehicle_no, d.lr_no, d.distance_km, d.dispatch_from],
    ['Baddi', '173205', 'Nalagarh', 'Demo Roadways', 'PB01AB1234', 'LR-77', 180, null]);
  const view = await T.ok('GET', `/general-accounting/arap/entries/${posted.id}`, null, 'viewer');
  assert.equal(view.rows.lines.length, 3);
  assert.equal(view.rows.effective.vehicle_no, 'PB01AB1234');
});

test('editing the draft rewrites its rows', gate, async () => {
  const { voucher } = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', lines: [item(T.ERP.carton1, '100', '2.45'), item(T.ERP.carton2, '100', '3.1')] });
  assert.equal((await T.rowsOf(voucher.id)).length, 2);
  await T.ok('PUT', `/general-accounting/arap/entries/${voucher.id}`, { kind: 'sales_invoice', form: { party_ledger_id: T.L.pharma, date: '2027-01-16',
    lines: [item(T.ERP.carton2, '50', '3.1')] } });
  const rows = await T.rowsOf(voucher.id);
  assert.deepEqual(rows.map(r => [r.line_no, r.item_id, Number(r.qty)]), [[1, T.ERP.carton2, 50]]);
});

test('once posted, its rows and details refuse update and delete', gate, async () => {
  await assert.rejects(T.h.db.q('UPDATE ga_arap_lines SET description = $2 WHERE voucher_id = $1', [posted.id, 'changed']), /cannot be changed/);
  await assert.rejects(T.h.db.q('DELETE FROM ga_arap_lines WHERE voucher_id = $1', [posted.id]), /cannot be changed/);
  await assert.rejects(T.h.db.q('UPDATE ga_arap_details SET vehicle_no = $2 WHERE voucher_id = $1', [posted.id, 'HR01ZZ0000']), /cannot be changed/);
});

test('an ERP rename after posting leaves the record\'s name; a draft saved again takes the new name, and a switched-off item warns', gate, async () => {
  const id = (await T.h.db.q(`INSERT INTO products (customer_id, name, code, board_material_id, product_type, active) VALUES ($1, 'Carton DP-330 (Demo)', 'DEMO-CTN-330', $2, 'carton', 1) RETURNING id`,
    [T.ERP.pharma, T.ERP.board]))[0].id;
  const done = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-17', lines: [item(id, '10', '2')] });
  const { voucher } = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-17', lines: [item(id, '20', '2')] });
  await T.h.db.q(`UPDATE products SET name = 'Carton DP-330 Mk2 (Demo)', active = 0 WHERE id = $1`, [id]);
  assert.equal((await T.rowsOf(done.id))[0].item_name, 'Carton DP-330 (Demo)', 'the posted record keeps what the ERP said at entry');
  const again = await T.ok('PUT', `/general-accounting/arap/entries/${voucher.id}`, { kind: 'sales_invoice', form: { party_ledger_id: T.L.pharma, date: '2027-01-17',
    lines: [item(id, '20', '2')] } });
  assert.equal((await T.rowsOf(voucher.id))[0].item_name, 'Carton DP-330 Mk2 (Demo)');
  assert.ok(again.warnings.some(w => w.kind === 'item_inactive'));
});

test('the context gives the party\'s addresses and the transport of its last posted invoice', gate, async () => {
  await T.ok('POST', '/general-accounting/trade/addresses', { book_id: T.CI, ledger_id: T.L.pharma, label: 'Head office', line1: 'Plot 4, Demo Area',
    place: 'Baddi', pin: '173205', default_billing: true, default_shipping: true });
  const ctx = await T.ok('GET', `/general-accounting/arap/context?book=${T.CI}&party=${T.L.pharma}&date=2027-01-20`, null, 'viewer');
  assert.deepEqual(ctx.party.addresses.map(a => [a.label, a.default_billing]), [['Head office', true]]);
  assert.deepEqual(ctx.party.last_dispatch, { dispatched_through: 'Demo Roadways', transporter_id: null, transport_mode: 'road', destination: 'Baddi' });
  assert.equal(ctx.switch_from, null);
});

test('an invoice of ledger lines only saves, posts and has ledger rows and a details row', gate, async () => {
  const v = await T.post('sales_invoice', T.saleForm({ date: '2027-01-18' }));
  const rows = await T.rowsOf(v.id);
  assert.deepEqual(rows.map(r => [r.kind, r.ledger_id, Number(r.taxable), Number(r.qty)]), [['ledger', T.L.salesInter, 2450, 1000]]);
  const d = await T.detailsOf(v.id);
  assert.deepEqual([d.bill_to, d.vehicle_no], [null, null]);
});

// ── Task 10: notes against an invoice's lines, and the purchase side ─────────────────────────────────────────────────

test('credit notes against an invoice\'s line: named, posted to sales returns, warned past what is left; a value-only one has no quantity', gate, async () => {
  const inv = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-21', lines: [item(T.ERP.carton1, '10000', '2.45')] });
  const [row] = await T.rowsOf(inv.id);
  const ctx = await T.ok('GET', `/general-accounting/arap/context?book=${T.CI}&party=${T.L.pharma}&against=${inv.id}&date=2027-01-22`, null, 'viewer');
  assert.deepEqual(ctx.against.rows.map(r => [r.id, r.item_name]), [[row.id, 'Carton DP-110 (Demo)']]);
  const cn = { party_ledger_id: T.L.pharma, date: '2027-01-22', against_voucher_id: inv.id };
  const first = await T.post('credit_note', { ...cn, lines: [item(T.ERP.carton1, '1000', '2.45', { against_line_id: row.id })] });
  const [noted] = await T.rowsOf(first.id);
  assert.deepEqual([noted.against_line_id, noted.ledger_id], [row.id, T.L.salesReturns]);
  const second = await T.entry('credit_note', { ...cn, lines: [item(T.ERP.carton1, '9500', '2.45', { against_line_id: row.id })] });
  assert.ok(second.warnings.some(w => w.kind === 'note_over_qty'));
  const rateDiff = await T.entry('credit_note', { ...cn, lines: [{ item: { source: 'product', id: T.ERP.carton1 }, amount_paise: 50000, against_line_id: row.id }] });
  assert.ok(!rateDiff.warnings.some(w => w.kind.startsWith('note_')));
  assert.equal((await T.rowsOf(rateDiff.voucher.id))[0].qty, null);
});

test('a note against an invoice imported from Tally (no rows) with a quantity line warns and posts', gate, async () => {
  const V = await import('./ga-vouchers.js');
  const roles = (await T.h.db.q('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [T.h.users.acct.id, T.CI]))[0].roles;
  const actor = { id: T.h.users.acct.id, name: 'Test Accountant', roles };
  const tally = await T.h.db.tx(async (qc, oc) => {
    const d = await V.gaCreateTaxedDraft(qc, oc, {
      book_id: T.CI, voucher_type: 'sales', voucher_date: '2027-01-12', narration: 'From Tally (test)', reference: 'TL/26-27/0042',
      lines: [{ ledger_id: T.L.pharma, debit_paise: 105000, credit_paise: 0, bill_ref: 'TL/26-27/0042', bill_date: '2027-01-12', due_date: '2027-02-11' },
        { ledger_id: T.L.salesInter, debit_paise: 0, credit_paise: 100000 }, { ledger_id: T.L.outIgst, debit_paise: 0, credit_paise: 5000 }],
      taxes: [], party_ledger_id: T.L.pharma, source_type: 'tally', source_key: 'TEST-GUID-0042',
    }, actor, { source: 'import' });
    return V.gaSubmitVoucher(qc, oc, d.id, actor, { source: 'import' });
  });
  assert.equal(tally.status, 'posted');
  assert.equal((await T.rowsOf(tally.id)).length, 0, 'an imported invoice has no rows');
  const r = await T.entry('credit_note', { party_ledger_id: T.L.pharma, date: '2027-01-25', against_voucher_id: tally.id,
    lines: [{ ledger_id: T.L.salesReturns, description: 'Returned cartons', hsn_sac: '48192090', qty: '10', rate: '2.45' }] });
  assert.ok(r.warnings.some(w => w.kind === 'note_qty_no_line'));
  assert.equal((await T.postEntry(r.voucher.id)).status, 'posted');
});

test('the purchase side: a supplier address in 06 carries its GSTIN and IGST; a vendor debit note against a bill line posts to purchase returns', gate, async () => {
  const g06 = (await import('./ga-pg-trade-fixtures.js')).gstinOf('06', 'AABCG4321T');
  const bill = await T.post('purchase_bill', { party_ledger_id: T.L.greyleaf, date: '2027-01-20', bill_ref: 'GB/301', bill_date: '2027-01-19',
    supplier_address: { name: 'Greyleaf Boards, Sonipat', place: 'Sonipat', pin: '131001', state_code: '06', gstin: g06 },
    lines: [{ item: { source: 'material', id: T.ERP.ink }, qty: '50', rate: '400' }, { ledger_id: T.L.purchases, description: 'Freight inward', hsn_sac: '996511', amount_paise: 50000, gst_rate: '18', rate_confirmed: true }] });
  const taxes = await T.h.db.q(`SELECT party_gstin, igst, cgst FROM ga_voucher_taxes WHERE voucher_id = $1 AND tax_kind = 'gst' ORDER BY line_no`, [bill.id]);
  assert.ok(taxes.every(t => t.party_gstin === g06 && Number(t.igst) > 0 && Number(t.cgst) === 0));
  const rows = await T.rowsOf(bill.id);
  assert.deepEqual(rows.map(r => [r.kind, r.ledger_id, r.uqc]), [['item', T.L.purchases, 'KGS'], ['ledger', T.L.purchases, null]]);
  const dn = await T.post('vendor_debit_note', { party_ledger_id: T.L.greyleaf, date: '2027-01-24', against_voucher_id: bill.id, supplier_address: { state_code: '06', gstin: g06 },
    lines: [{ item: { source: 'material', id: T.ERP.ink }, qty: '5', rate: '400', against_line_id: rows[0].id }] });
  const [dnRow] = await T.rowsOf(dn.id);
  assert.deepEqual([dnRow.against_line_id, dnRow.ledger_id], [rows[0].id, T.L.purchaseReturns]);
});

// ── After posting: dispatch updates, and Cancel and re-enter (plan Task 15; design §8.12) ──────────────────────────────────

// An IRN or an e-way bill active on a voucher, as the GST link keeps one (test setup: the link's own flow is ga-pg-gst-docs.test.js's).
let docSeq = 0;
const gstDoc = async (kind, voucherId, { hoursAgo = 0 } = {}) => {
  docSeq += 1;
  const irn = kind === 'irn';
  const req = (await T.h.db.q(`INSERT INTO ga_gst_requests (book_id, gstin, system, operation, subject, mode, provider, status, finished_at)
    VALUES ($1, $2, $3, $4, $5, 'test', 'standin', 'accepted', now()) RETURNING id`,
    [T.CI, gstinOf('03', 'AAZPD0001Q'), irn ? 'irp' : 'ewb', irn ? 'irnGenerate' : 'ewbGenerate', `voucher ${voucherId}`]))[0].id;
  const at = `now() - interval '${hoursAgo} hours'`;
  return irn
    ? (await T.h.db.q(`INSERT INTO ga_einvoices (book_id, voucher_id, mode, irn, ack_at, request_id) VALUES ($1, $2, 'test', $3, ${at}, $4) RETURNING id`,
      [T.CI, voucherId, String(docSeq).padStart(64, 'a'), req]))[0].id
    : (await T.h.db.q(`INSERT INTO ga_ewaybills (book_id, voucher_id, mode, ewb_no, ewb_at, valid_upto, request_id) VALUES ($1, $2, 'test', $3, ${at}, '2027-01-25', $4) RETURNING id`,
      [T.CI, voucherId, String(351000000000 + docSeq), req]))[0].id;
};
const dispatch = (id, changes, reason = 'Changed on the road (Demo)', who = 'acct') => T.call('POST', `/general-accounting/arap/entries/${id}/dispatch-update`, { changes, reason }, who);
const updatesOf = id => T.h.db.q('SELECT id, changes, before, reason, source, created_by FROM ga_arap_detail_updates WHERE voucher_id = $1 ORDER BY id', [id]);
const entryOf = id => T.ok('GET', `/general-accounting/arap/entries/${id}`, null, 'viewer');

test('a vehicle change after posting shows in the entry\'s effective details; the form is untouched; one update row', gate, async () => {
  const form = (await T.h.db.q('SELECT form FROM ga_arap_forms WHERE voucher_id = $1', [posted.id]))[0].form;
  const r = await dispatch(posted.id, { vehicle_no: 'pb 01 cd 5678', lr_no: 'LR-78' }, 'Truck changed at Ambala (Demo)');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.details.vehicle_no, r.body.details.lr_no, r.body.details.dispatched_through], ['PB01CD5678', 'LR-78', 'Demo Roadways']);
  const shown = await entryOf(posted.id);
  assert.deepEqual([shown.rows.effective.vehicle_no, shown.rows.details.vehicle_no], ['PB01CD5678', 'PB01AB1234'], 'the details row as posted, the update on top');
  assert.deepEqual((await T.h.db.q('SELECT form FROM ga_arap_forms WHERE voucher_id = $1', [posted.id]))[0].form, form, 'the form is untouched');
  assert.deepEqual((await updatesOf(posted.id)).map(u => [u.changes, u.before, u.reason, u.source]),
    [[{ vehicle_no: 'PB01CD5678', lr_no: 'LR-78' }, { vehicle_no: 'PB01AB1234', lr_no: 'LR-77' }, 'Truck changed at Ambala (Demo)', 'ui']]);
  const audit = await T.h.db.q(`SELECT action, after FROM ga_audit_log WHERE entity = 'arap_entry' AND entity_id = $1 AND action = 'dispatch_update'`, [posted.id]);
  assert.equal(audit.length, 1);
  const noReason = await dispatch(posted.id, { lr_no: 'LR-79' }, '');
  assert.deepEqual([noReason.status, noReason.body.code], [400, 'GA_REASON_REQUIRED']);
  assert.equal((await dispatch(posted.id, { lr_no: 'LR-79' }, 'x', 'viewer')).status, 403);
  assert.equal((await updatesOf(posted.id)).length, 1, 'nothing more written');
});

test('a PIN change applies on top', gate, async () => {
  const r = await dispatch(posted.id, { bill_to: { pin: '173 212', line2: 'Near Demo Chowk' } }, 'PIN corrected (Demo)');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body.details.bill_to;
  assert.deepEqual([b.pin, b.line2, b.line1, b.place, b.state_code], ['173212', 'Near Demo Chowk', 'Plot 4, Demo Area', 'Baddi', '02']);
  const last = (await updatesOf(posted.id)).at(-1);
  assert.deepEqual([last.changes, last.before], [{ bill_to: { pin: '173212', line2: 'Near Demo Chowk' } }, { bill_to: { pin: '173205', line2: null } }]);
  assert.equal((await entryOf(posted.id)).rows.effective.vehicle_no, 'PB01CD5678', 'the vehicle change before it stays');
  assert.equal((await dispatch(posted.id, { ship_to: { pin: '012345' } })).status, 400, 'a PIN is checked as the form checks it');
});

test('a GSTIN or the place of supply is refused', gate, async () => {
  const before = (await updatesOf(posted.id)).length;
  for (const [changes, field, said] of [
    [{ bill_to: { gstin: gstinOf('02', 'AAACD1234E') } }, 'changes.bill_to.gstin', 'A GSTIN'],
    [{ ship_to: { state_code: '03' } }, 'changes.ship_to.state_code', 'The state'],
    [{ place_of_supply: '03' }, 'changes.place_of_supply', 'The place of supply'],
    [{ lines: [] }, 'changes.lines', 'A line'],
    [{ transport_mode: 'rail' }, 'changes.transport_mode', 'The mode of transport'],
  ]) {
    const r = await dispatch(posted.id, changes);
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, 'GA_BAD_INPUT', field], JSON.stringify(r.body));
    assert.equal(r.body.error, `${said} is never changed after posting: cancel and re-enter the invoice.`);
  }
  assert.equal((await updatesOf(posted.id)).length, before, 'nothing written');
  const draft = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', bill_to: billTo, lines: [item(T.ERP.carton1, '100', '2.45')] });
  assert.deepEqual([(await dispatch(draft.voucher.id, { lr_no: 'LR-1' })).body.code], ['GA_NOT_POSTED'], 'a draft is edited, not updated');
});

test('with an active test IRN an address change is 409, a vehicle change is fine', gate, async () => {
  posted.irn = await gstDoc('irn', posted.id);
  const r = await dispatch(posted.id, { ship_to: { place: 'Solan' } });
  assert.deepEqual([r.status, r.body.code], [409, 'GA_DOC_ACTIVE'], JSON.stringify(r.body));
  assert.match(r.body.error, /active IRN/);
  assert.equal((await dispatch(posted.id, { vehicle_no: 'HP12A3456' })).status, 200);
});

test('after the IRN is cancelled the address changes; an active e-way bill still blocks it', gate, async () => {
  await T.h.db.q(`UPDATE ga_einvoices SET status = 'cancelled', cancelled_at = now(), cancel_reason = '2 Data entry mistake' WHERE id = $1`, [posted.irn]);
  const moved = await dispatch(posted.id, { ship_to: { place: 'Solan', pin: '173212' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.details.ship_to.place, moved.body.details.ship_to.line1], ['Solan', 'Khasra 77']);
  await gstDoc('ewb', posted.id);
  const r = await dispatch(posted.id, { bill_to: { line1: 'Plot 5, Demo Area' } });
  assert.deepEqual([r.status, r.body.code], [409, 'GA_DOC_ACTIVE'], JSON.stringify(r.body));
  assert.match(r.body.error, /active e-way bill/);
  assert.equal((await dispatch(posted.id, { distance_km: 190 })).status, 200, 'the transport at any time');
});

test('an update row refuses UPDATE and DELETE', gate, async () => {
  const [first] = await updatesOf(posted.id);
  await assert.rejects(T.h.db.q('UPDATE ga_arap_detail_updates SET reason = $2 WHERE id = $1', [first.id, 'rewritten']), /never changed or removed/);
  await assert.rejects(T.h.db.q('DELETE FROM ga_arap_detail_updates WHERE id = $1', [first.id]), /never changed or removed/);
});

test('re-entering an invoice that billed an order puts the quantity back on the order, and the replacement draft has its own form and rows, order link kept, its quantity on drafts', gate, async () => {
  const o = (await T.ok('POST', '/general-accounting/sales-orders', { book_id: T.CI, party_ledger_id: T.L.pharma, order_no: 'PO-RE-1501', order_date: '2027-01-10',
    due_date: '2027-02-10', lines: [item(T.ERP.carton1, '5000', '2.45')] })).order;
  const orderLine = o.lines[0].id;
  const inv = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', bill_to: billTo,
    lines: [item(T.ERP.carton1, '3000', '2.45', { order_line_id: orderLine })] });
  const figures = async () => (await T.ok('GET', `/general-accounting/sales-orders/${o.order.id}`, null, 'viewer')).lines[0];
  assert.deepEqual([(await figures()).billed_e3, (await figures()).pending_e3], [3000000, 2000000]);
  const done = await T.ok('POST', `/general-accounting/arap/entries/${inv.id}/reenter`, { date: '2027-01-20', reason: 'Wrong rate (Demo)' });
  const reversal = done.reversal.status === 'posted' ? done.reversal : await T.approve(done.reversal.id);
  assert.equal(reversal.status, 'posted');
  const f = await figures();
  assert.deepEqual([f.billed_e3, f.pending_e3, f.drafts_e3], [0, 5000000, 3000000], 'back on the order, and on the replacement draft');
  const rep = done.replacement;
  assert.equal(rep.status, 'draft');
  const own = (await T.h.db.q('SELECT kind, form FROM ga_arap_forms WHERE voucher_id = $1', [rep.id]))[0];
  assert.equal(own?.kind, 'sales_invoice', 'its own form row');
  assert.equal(own.form.lines[0].order_line_id, orderLine);
  const rows = await T.rowsOf(rep.id);
  assert.deepEqual(rows.map(r => [r.item_id, Number(r.qty), r.order_line_id]), [[T.ERP.carton1, 3000, orderLine]]);
  assert.deepEqual((await T.detailsOf(rep.id))?.bill_to?.place, 'Baddi', 'and its details');
  const view = await entryOf(rep.id);
  assert.equal(view.form.own, true, 'read back as its own form, not the replaced one\'s');
  const audit = await T.h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'arap_entry' AND entity_id = $1`, [rep.id]);
  assert.deepEqual(audit.map(a => a.action), ['reenter']);
});

test('re-entering with an active IRN is 409; with confirm_portal it goes ahead with a warning', gate, async () => {
  const inv = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', bill_to: billTo, lines: [item(T.ERP.carton2, '400', '3.10')] });
  await gstDoc('irn', inv.id);
  const refused = await T.call('POST', `/general-accounting/arap/entries/${inv.id}/reenter`, { date: '2027-01-20', reason: 'Wrong item (Demo)' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'GA_DOC_ACTIVE'], JSON.stringify(refused.body));
  assert.equal(refused.body.einvoice.can_cancel, true);
  assert.ok(refused.body.einvoice.cancel_until, 'within the IRP\'s 24 hours: the screen offers the cancel');
  assert.equal(refused.body.ewaybill, null);
  assert.match(refused.body.error, /Cancel it first/);
  assert.equal((await T.h.db.q('SELECT reversed_by_id FROM ga_vouchers WHERE id = $1', [inv.id]))[0].reversed_by_id, null, 'nothing reversed');
  // past its 24 hours the IRN can't be cancelled: a note is the right correction
  const old = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', bill_to: billTo, lines: [item(T.ERP.carton2, '300', '3.10')] });
  await gstDoc('irn', old.id, { hoursAgo: 25 });
  const late = await T.call('POST', `/general-accounting/arap/entries/${old.id}/reenter`, { date: '2027-01-20', reason: 'Wrong item (Demo)' });
  assert.deepEqual([late.status, late.body.einvoice.can_cancel], [409, false]);
  assert.match(late.body.error, /a credit or debit note is the right correction; going ahead anyway leaves General Accounting and the GST portal disagreeing/);
  const ahead = await T.ok('POST', `/general-accounting/arap/entries/${inv.id}/reenter`, { date: '2027-01-20', reason: 'Wrong item (Demo)', confirm_portal: true });
  assert.ok(ahead.warnings.some(w => w.kind === 'portal_disagrees'), JSON.stringify(ahead.warnings));
  assert.equal(ahead.replacement.status, 'draft');
});

// ── Task 22: what the print reads from the entry ──────────────────────────────────────────────────────────────────────

test("the entry view carries the active IRN and e-way bill, the orders it bills, a note's original invoice and the state names", gate, async () => {
  const order = async (no, date, id, qty, rate) => (await T.ok('POST', '/general-accounting/sales-orders', { book_id: T.CI, party_ledger_id: T.L.pharma, order_no: no,
    order_date: date, lines: [item(id, qty, rate)] })).order;
  const o1 = await order('PO-PR-2201', '2027-01-05', T.ERP.carton1, '1000', '2.45');
  const o2 = await order('PO-PR-2202', '2027-01-08', T.ERP.carton2, '500', '3.10');
  const inv = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-23', bill_to: billTo,
    lines: [item(T.ERP.carton1, '1000', '2.45', { order_line_id: o1.lines[0].id }), item(T.ERP.carton2, '500', '3.10', { order_line_id: o2.lines[0].id })] });
  const before = await entryOf(inv.id);
  assert.deepEqual([before.einvoice, before.ewaybill, before.against_doc], [null, null, null]);
  assert.deepEqual(before.orders, [{ order_no: 'PO-PR-2201', order_date: '2027-01-05' }, { order_no: 'PO-PR-2202', order_date: '2027-01-08' }]);
  assert.equal(before.states['02'], 'Himachal Pradesh');
  await gstDoc('irn', inv.id);
  await gstDoc('ewb', inv.id);
  const after = await entryOf(inv.id);
  assert.deepEqual([after.einvoice.irn.length, after.einvoice.test, after.einvoice.status], [64, true, 'active']);
  assert.match(after.ewaybill.ewb_no, /^351/);
  const cn = await T.post('credit_note', { party_ledger_id: T.L.pharma, date: '2027-01-24', against_voucher_id: inv.id, lines: [item(T.ERP.carton1, '100', '2.45')] });
  assert.deepEqual((await entryOf(cn.id)).against_doc, { voucher_id: inv.id, number: before.voucher.number, date: '2027-01-23' });
});

// ── Final review C1: a note follows its invoice ──────────────────────────────────────────────────────────────────────

test("a credit note against an invoice billed to another registration carries that invoice's place of supply and GSTIN", gate, async () => {
  const g06 = gstinOf('06', 'AAACD1234E');
  const bill06 = { ...billTo, state_code: '06', gstin: g06, place: 'Sonipat', pin: '131001' };
  const inv = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-25', bill_to: bill06, lines: [item(T.ERP.carton1, '1000', '2.45')] });
  const ctx = await T.ok('GET', `/general-accounting/arap/context?book=${T.CI}&party=${T.L.pharma}&against=${inv.id}&date=2027-01-26`, null, 'viewer');
  assert.deepEqual([ctx.against.place_of_supply, ctx.against.party_gstin, ctx.against.bill_to?.state_code], ['06', g06, '06'], 'the context hands the form its invoice');
  const cn = await T.post('credit_note', { party_ledger_id: T.L.pharma, date: '2027-01-26', against_voucher_id: inv.id, bill_to: billTo,
    lines: [item(T.ERP.carton1, '100', '2.45')] });
  const rows = await T.h.db.q(`SELECT place_of_supply, party_gstin, igst > 0 AS inter FROM ga_voucher_taxes WHERE voucher_id = $1 AND tax_kind = 'gst'`, [cn.id]);
  assert.deepEqual(rows.map(r => [r.place_of_supply, r.party_gstin, r.inter]), [['06', g06, true]]);
});
