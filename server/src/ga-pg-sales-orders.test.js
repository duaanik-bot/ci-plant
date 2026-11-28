// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.6, §8.18; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 8, 9) against a real Postgres: GA's own sales orders — made, amended, closed
// short, reopened and cancelled, each audited — and what is pending on them as invoices bill their lines. Every party, item and figure is
// invented (ga-pg-trade-fixtures.js).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-sales-orders.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { gaTradeBoot } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('sales-orders', { settings: true }); });
after(async () => { await T?.h.close(); });

let seq = 0;
const line = (id, qty, rate, extra = {}) => ({ item: { source: 'product', id }, qty, rate, ...extra });
const order = (over = {}) => ({ book_id: T.CI, party_ledger_id: T.L.pharma, order_no: `PO-${4400 + (seq += 1)}`, order_date: '2027-01-10',
  due_date: '2027-02-10', lines: [line(T.ERP.carton1, '10000', '2.45'), line(T.ERP.carton2, '5000', '3.10', { due_date: '2027-01-25' })], ...over });
const make = (over, who = 'acct') => T.call('POST', '/general-accounting/sales-orders', order(over), who);
const view = id => T.ok('GET', `/general-accounting/sales-orders/${id}`, null, 'viewer');
const audits = id => T.h.db.q(`SELECT action, before, after FROM ga_audit_log WHERE entity = 'sales_order' AND entity_id = $1 ORDER BY id`, [id]);
const bill = (orderLineId, qty, rate = '2.45', extra = {}) => ({ item: { source: 'product', id: T.ERP.carton1 }, qty, rate, order_line_id: orderLineId, ...extra });

test('a new order is open with everything pending, its lines stamped from the ERP and filled from the defaults', gate, async () => {
  const r = await make();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = r.body.order;
  assert.equal(o.shown_status, 'open');
  assert.deepEqual(o.lines.map(l => [l.line_no, l.item_name, l.hsn_sac, l.uqc, Number(l.gst_rate), l.ordered_e3, l.pending_e3, l.billed_e3]), [
    [1, 'Carton DP-110 (Demo)', '48192090', 'NOS', 5, 10000000, 10000000, 0],
    [2, 'Carton DP-220 (Demo)', '48192090', 'NOS', 5, 5000000, 5000000, 0]]);
  assert.deepEqual([o.lines[0].due_date, o.lines[1].due_date], ['2027-02-10', '2027-01-25'], 'a line\'s due date defaults from the header');
  assert.deepEqual((await audits(o.order.id)).map(a => a.action), ['create']);
});

test('the same PO for the same party asks to confirm, then saves with a warning; another party may share it', gate, async () => {
  const first = await make({ order_no: 'PO-DUP-1' });
  assert.equal(first.status, 200);
  const again = await make({ order_no: 'po-dup-1 ' });
  assert.deepEqual([again.status, again.body.code, again.body.order_id], [409, 'GA_ORDER_DUPLICATE', first.body.order.order.id]);
  const confirmed = await make({ order_no: 'PO-DUP-1', confirm_duplicate: true });
  assert.equal(confirmed.status, 200);
  assert.ok(confirmed.body.warnings.some(w => w.kind === 'order_duplicate'));
  const other = await make({ order_no: 'PO-DUP-1', party_ledger_id: T.L.bluepeak, lines: [line(T.ERP.label1, '100', '1.5')] });
  assert.equal(other.status, 200);
  assert.deepEqual(other.body.warnings, []);
});

test('amending a quantity and a rate is audited before and after; a cut below what is billed warns', gate, async () => {
  const o = (await make()).body.order;
  const [l1, l2] = o.lines;
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(l1.id, '4000')] });
  const r = await T.ok('PUT', `/general-accounting/sales-orders/${o.order.id}`, {
    lines: [{ id: l1.id, ...line(T.ERP.carton1, '3000', '2.50') }, { id: l2.id, ...line(T.ERP.carton2, '5000', '3.10') }] });
  assert.deepEqual(r.order.lines.map(l => [l.ordered_e3, Number(l.rate)]), [[3000000, 2.5], [5000000, 3.1]]);
  assert.ok(r.warnings.some(w => w.kind === 'order_cut_below_billed'));
  const a = await audits(o.order.id);
  assert.deepEqual(a.map(x => x.action), ['create', 'edit']);
  assert.equal(a[1].before.lines[0].qty, 10000);
  assert.equal(a[1].after.lines[0].qty, 3000);
});

test('closing a line short leaves the order open; closing the order shows closed; reopening shows open', gate, async () => {
  const o = (await make()).body.order;
  const one = await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/close`, { line_id: o.lines[0].id, reason: 'Customer cut the quantity' });
  assert.deepEqual([one.order.shown_status, one.order.lines[0].pending_e3, one.order.lines[0].closed_e3], ['open', 0, 10000000]);
  const all = await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/close`, { reason: 'Order complete' });
  assert.equal(all.order.shown_status, 'closed');
  assert.equal((await T.call('POST', `/general-accounting/sales-orders/${o.order.id}/close`, { reason: 'again' })).body.code, 'GA_ORDER_NOT_OPEN');
  const back = await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/reopen`, { reason: 'More to come' });
  // final review I5: the order's reopen undoes the order's close; the line closed short on its own before it stays closed
  assert.deepEqual([back.order.order.status, back.order.lines[0].pending_e3, back.order.lines[0].closed_reason], ['open', 0, 'Customer cut the quantity']);
  const line0 = await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/reopen`, { line_id: o.lines[0].id, reason: 'The cut was withdrawn' });
  assert.deepEqual([line0.order.shown_status, line0.order.lines[0].pending_e3], ['open', 10000000]);
  assert.equal((await T.call('POST', `/general-accounting/sales-orders/${o.order.id}/close`, { line_id: o.lines[0].id })).status, 400, 'a reason is needed');
  assert.deepEqual((await audits(o.order.id)).map(x => x.action), ['create', 'close', 'close', 'reopen', 'reopen']);
});

test('an order with nothing billed is cancelled; one with billing is refused and offered close-short', gate, async () => {
  const o = (await make()).body.order;
  const done = await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/cancel`, { reason: 'Entered twice' });
  assert.equal(done.order.shown_status, 'cancelled');
  assert.equal((await T.call('PUT', `/general-accounting/sales-orders/${o.order.id}`, { narration: 'x' })).body.code, 'GA_ORDER_NOT_OPEN');
  const billed = (await make()).body.order;
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(billed.lines[0].id, '100')] });
  const refused = await T.call('POST', `/general-accounting/sales-orders/${billed.order.id}/cancel`, { reason: 'No' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'GA_ORDER_BILLED']);
});

test('a viewer cannot make an order; another book\'s party or a vendor is refused', gate, async () => {
  assert.equal((await make({}, 'viewer')).status, 403);
  const dpLedger = (await T.h.db.q('SELECT id FROM ga_ledgers WHERE book_id = $1 ORDER BY id LIMIT 1', [T.DP]))[0].id;
  const other = await make({ party_ledger_id: dpLedger });
  assert.deepEqual([other.status, other.body.field], [400, 'party_ledger_id']);
  const vendor = await make({ party_ledger_id: T.L.greyleaf });
  assert.deepEqual([vendor.status, vendor.body.field], [400, 'party_ledger_id']);
  const noItem = await make({ lines: [{ qty: '1', rate: '1' }] });
  assert.deepEqual([noItem.status, noItem.body.field], [400, 'lines[0].item']);
});

test('removing a billed line closes its remainder short and warns; removing a line only a draft names is refused', gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '1000', '2.45'), line(T.ERP.carton2, '500', '3.10'), line(T.ERP.carton1, '200', '2.45')] })).body.order;
  const [l1, l2, l3] = o.lines;
  await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(l1.id, '400')] });
  await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(l2.id, '100', '3.10', { item: { source: 'product', id: T.ERP.carton2 } })] });
  const kept = await T.ok('PUT', `/general-accounting/sales-orders/${o.order.id}`, {
    lines: [{ id: l2.id, ...line(T.ERP.carton2, '500', '3.10') }, { id: l3.id, ...line(T.ERP.carton1, '200', '2.45') }] });
  assert.ok(kept.warnings.some(w => w.kind === 'order_line_kept'));
  const k1 = kept.order.lines.find(x => x.id === l1.id);
  assert.deepEqual([k1.billed_e3, k1.closed_e3, k1.pending_e3], [400000, 600000, 0]);
  const drafted = await T.call('PUT', `/general-accounting/sales-orders/${o.order.id}`, { lines: [{ id: l3.id, ...line(T.ERP.carton1, '200', '2.45') }] });
  assert.deepEqual([drafted.status, drafted.body.code], [409, 'GA_ORDER_LINE_ON_DRAFTS']);
});

test('the pending lines of a party, earliest due first, for an invoice to bill', gate, async () => {
  const o = (await make({ party_ledger_id: T.L.bluepeak, order_date: '2027-01-12', due_date: '2027-03-01',
    lines: [line(T.ERP.label1, '300', '1.5'), line(T.ERP.label1, '200', '1.6', { due_date: '2027-01-20' })] })).body.order;
  const r = await T.ok('GET', `/general-accounting/sales-orders/pending-lines?book=${T.CI}&party=${T.L.bluepeak}`, null, 'viewer');
  const mine = r.lines.filter(x => x.order_id === o.order.id);
  assert.deepEqual(mine.map(x => [x.line_no, x.due_date, x.pending_e3]), [[2, '2027-01-20', 200000], [1, '2027-03-01', 300000]]);
  assert.equal(mine[0].order_no, o.order.order_no);
  const list = await T.ok('GET', `/general-accounting/sales-orders?book=${T.CI}&party=${T.L.bluepeak}`, null, 'viewer');
  assert.ok(list.orders.some(x => x.id === o.order.id && x.shown_status === 'open'));
});

// ── Task 9: billing against orders, and what a posting sees ──────────────────────────────────────────────────────────

test('what is billed, on drafts and pending as invoices post, are drafted, go over and are reversed', gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '10000', '2.45')] })).body.order;
  const ol = o.lines[0].id;
  const lineOf = async () => (await view(o.order.id)).lines[0];
  const first = await T.post('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(ol, '6000')] });
  assert.deepEqual([(await lineOf()).billed_e3, (await lineOf()).pending_e3], [6000000, 4000000]);
  const draft = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', lines: [bill(ol, '3000')] });
  assert.deepEqual([(await lineOf()).drafts_e3, (await lineOf()).pending_e3], [3000000, 4000000], 'a draft shows apart and leaves pending alone');
  assert.ok(!draft.warnings.some(w => w.kind === 'order_over'));
  const over = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', lines: [bill(ol, '5000')] });
  assert.ok(over.warnings.some(w => w.kind === 'order_over'), 'the save warns');
  assert.ok(over.warnings.some(w => w.kind === 'order_on_drafts'), 'and says another draft bills the line');
  const postedOver = await T.postEntry(over.voucher.id);
  assert.equal(postedOver.status, 'posted');
  assert.ok((postedOver.warnings ?? []).some(w => w.kind === 'order_over_posted'), 'the posting warns on the true figure');
  assert.deepEqual([(await lineOf()).billed_e3, (await lineOf()).pending_e3, (await lineOf()).over_e3], [11000000, 0, 1000000]);
  const rev = await T.call('POST', `/general-accounting/vouchers/${first.id}/reverse`, { date: '2027-01-20', reason: 'Billed twice' });
  assert.equal(rev.status, 200, JSON.stringify(rev.body));
  if (rev.body.voucher.status !== 'posted') await T.ok('POST', `/general-accounting/vouchers/${rev.body.voucher.id}/approve`, null, 'md');
  assert.deepEqual([(await lineOf()).billed_e3, (await lineOf()).pending_e3], [5000000, 5000000], 'the reversed invoice\'s quantity is free again');
});

test('another party\'s order line and a cancelled order\'s are refused on an invoice', gate, async () => {
  const theirs = (await make({ party_ledger_id: T.L.bluepeak, lines: [line(T.ERP.label1, '100', '1.5')] })).body.order;
  const r = await T.call('POST', '/general-accounting/arap/entries', { book_id: T.CI, kind: 'sales_invoice', client_key: crypto.randomUUID(),
    form: { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(theirs.lines[0].id, '10')] } });
  assert.deepEqual([r.status, r.body.field], [400, 'lines[0].order_line_id']);
});

test('a draft saved, then its line closed short, warns on the next save; with its order cancelled the save is refused', gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '100', '2.45')] })).body.order;
  const ol = o.lines[0].id;
  const form = { party_ledger_id: T.L.pharma, date: '2027-01-15', lines: [bill(ol, '50')] };
  const { voucher } = await T.entry('sales_invoice', form);
  await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/close`, { line_id: ol, reason: 'Short' });
  const again = await T.ok('PUT', `/general-accounting/arap/entries/${voucher.id}`, { kind: 'sales_invoice', form });
  assert.ok(again.warnings.some(w => w.kind === 'order_closed'));
  await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/reopen`, { reason: 'Back' });
  await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/cancel`, { reason: 'Gone' });
  const refused = await T.call('PUT', `/general-accounting/arap/entries/${voucher.id}`, { kind: 'sales_invoice', form });
  assert.deepEqual([refused.status, refused.body.field], [400, 'lines[0].order_line_id']);
});

// ── Task 23 (found in the preview): the live preview of a saved draft ───────────────────────────────────────────────────

test("the preview of a saved draft does not count the draft itself as another invoice on drafts", gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '10000', '2.45')] })).body.order;
  const ol = o.lines[0].id;
  const form = { party_ledger_id: T.L.pharma, date: '2027-01-16', lines: [bill(ol, '4000')] };
  const draft = await T.entry('sales_invoice', form);
  const preview = async extra => (await T.ok('POST', '/general-accounting/arap/preview', { book_id: T.CI, kind: 'sales_invoice', form, ...extra })).preview;
  const kinds = p => (p.warnings ?? []).map(w => w.kind);
  assert.ok(kinds(await preview({})).includes('order_on_drafts'), 'a new form: the saved draft is another invoice billing the line');
  assert.ok(!kinds(await preview({ voucher_id: draft.voucher.id })).includes('order_on_drafts'), 'the draft itself, being edited: not another');
});

// ── Final review I1: an order cancelled after a draft was saved ─────────────────────────────────────────────────────────

test('a draft billing an order line is refused at posting once its order is cancelled, and stays a draft', gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '5000', '2.45')] })).body.order;
  const ol = o.lines[0].id;
  const draft = await T.entry('sales_invoice', { party_ledger_id: T.L.pharma, date: '2027-01-16', lines: [bill(ol, '2000')] });
  const cancel = await T.call('POST', `/general-accounting/sales-orders/${o.order.id}/cancel`, { reason: 'The customer withdrew the PO (Demo)' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const refused = await T.call('POST', `/general-accounting/vouchers/${draft.voucher.id}/submit`);
  assert.deepEqual([refused.status, refused.body.code], [409, 'GA_ORDER_NOT_OPEN']);
  assert.match(refused.body.error, /cancelled/);
  assert.equal((await T.h.db.q('SELECT status FROM ga_vouchers WHERE id = $1', [draft.voucher.id]))[0].status, 'draft', 'nothing posted');
  const figures = (await view(o.order.id)).lines[0];
  assert.deepEqual([figures.billed_e3, figures.drafts_e3], [0, 2000000]);
});

// ── Final review I5: a line closed on its own outlives the order's close and reopen ────────────────────────────────────

test("closing a line, then the order, then reopening the order brings back only what the order's close closed", gate, async () => {
  const o = (await make({ lines: [line(T.ERP.carton1, '5000', '2.45'), line(T.ERP.carton2, '3000', '3.10')] })).body.order;
  const [l1, l2] = o.lines.map(l => l.id);
  const close = body => T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/close`, body);
  await close({ line_id: l1, reason: 'Line one cut by the customer (Demo)' });
  await close({ reason: 'The customer stopped the job (Demo)' });
  const shut = await view(o.order.id);
  assert.deepEqual(shut.lines.map(l => [l.closed_reason, l.pending_e3]), [['Line one cut by the customer (Demo)', 0], ['The customer stopped the job (Demo)', 0]],
    "the order's close leaves the line closed before it as it was");
  await T.ok('POST', `/general-accounting/sales-orders/${o.order.id}/reopen`, { reason: 'Restarted (Demo)' });
  const back = await view(o.order.id);
  assert.equal(back.order.status, 'open');
  assert.deepEqual(back.lines.map(l => [l.closed_reason, l.pending_e3]), [['Line one cut by the customer (Demo)', 0], [null, 3000000]],
    'reopening the order undoes its own close, not the line closed before it');
});
