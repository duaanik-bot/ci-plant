// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Tasks 3, 5 and 6): the items import staged, checked and committed, its
// choices and the parties', the additions list, on a real database with the invented samples of docs/ga-samples.
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-tally-items.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTallyBoot, gaTallySample } from './ga-pg-tally-fixtures.js';
import { gaMigItemKeysOf } from './ga-mig-items.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T, h, CI;
before(async () => {
  if (!ON) return;
  T = await gaTallyBoot('tally-items');
  ({ h, CI } = T);
});
after(async () => { await T?.h.close(); });

const DAYBOOK = 'demo-tally-items-daybook.xml';
const MASTERS = 'demo-tally-items-masters.xml';

// ── Task 3: staging ──────────────────────────────────────────────────────────────────────────

test('an items import stages 8 items, 4 groups and 3 units with their use', gate, async () => {
  const id = await T.upload('items', DAYBOOK);
  const rows = await h.db.q('SELECT row_no, kind, source_key, name, parent_name, details, usage, status FROM ga_import_items WHERE import_id = $1 ORDER BY row_no', [id]);
  const count = kind => rows.filter(r => r.kind === kind).length;
  assert.deepEqual([count('stock_item'), count('stock_group'), count('unit')], [8, 4, 3]);
  assert.ok(rows.every(r => r.status === 'ok'), JSON.stringify(rows.filter(r => r.status !== 'ok')));
  const one = rows.find(r => r.source_key === 'demo-item-0001');
  assert.deepEqual([one.name, one.parent_name, one.details.base_unit, one.usage.sales, one.usage.orders, one.usage.credit_note],
    ['OC-101 Amoxy 500 Carton (Demo)', 'Finished Goods (Demo)', 'NOS', 2, 1, 1]);
  assert.deepEqual(one.usage.parties.map(p => [p.name, p.lines]), [['Orchid Pharma (Demo)', 3], ['Orchid Pharma HP (Demo)', 1]]);
  assert.deepEqual(rows.find(r => r.source_key === 'demo-item-0008').usage.parties, []);
  const view = await T.viewOf(id);
  assert.equal(view.import.purpose, 'items');
  assert.deepEqual([view.counts.total, view.counts.ok], [15, 15]);
  assert.deepEqual(view.import.summary.counts, { stock_items: 8, stock_groups: 4, units: 3 });
  const { imports } = await T.ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  assert.ok(imports.some(i => i.id === id && i.purpose === 'items'), 'the list shows it');
});

test('a vouchers import stages inventory and header', gate, async () => {
  const masters = await T.upload('masters', MASTERS);
  await T.commitAll(masters);
  const id = await T.upload('vouchers', DAYBOOK);
  const row = await h.db.one(`SELECT inventory, header, came_as, lines FROM ga_import_vouchers WHERE import_id = $1 AND source_key = 'demo-inv-0001'`, [id]);
  assert.deepEqual(row.inventory.map(e => [e.item_name, e.qty_e3, e.rate, e.order.no]),
    [['OC-101 Amoxy 500 Carton (Demo)', 10000000, '2.45', 'PO-7001'], ['Cefix 200 mg 10x10 Carton (Demo)', 3000000, '3.10', 'PO-7001']]);
  assert.equal(row.lines[row.inventory[0].amount_line].inv, 0);
  assert.deepEqual([row.header.ship_to.name, row.header.irn.ack_no, row.header.ewb[0].number], ['Orchid Pharma Plant 2 (Demo)', '112610000000001', '123456789012']);
  assert.equal(row.came_as, null, 'nothing has come in yet');
  const pur2 = await h.db.one(`SELECT inventory, lines FROM ga_import_vouchers WHERE import_id = $1 AND source_key = 'demo-pur-0002'`, [id]);
  assert.deepEqual(pur2.inventory, []);
  assert.deepEqual(pur2.lines.find(l => l.ledger_name === 'Freight Inward (Demo)').gst,
    { from: 'ledger', rate: 18, igst: null, cgst: null, sgst: null, cess: null, taxability: 'Taxable', hsn_sac: '996511', applicable: true });
  const one = await T.ok('GET', `/general-accounting/migration/imports/${id}/rows/${(await h.db.one(
    `SELECT id FROM ga_import_vouchers WHERE import_id = $1 AND source_key = 'demo-inv-0001'`, [id])).id}`);
  assert.equal(one.row.inventory.length, 2, 'a row\'s view carries its item lines');
  assert.equal(one.row.header.irn.irn.length, 64);
});

test('committing a vouchers import still posts exactly today\'s accounts-only lines', gate, async () => {
  const [imp] = await h.db.q(`SELECT id FROM ga_imports WHERE book_id = $1 AND purpose = 'vouchers' ORDER BY id DESC LIMIT 1`, [CI]);
  const staged = await h.db.q(`SELECT id, source_key, status FROM ga_import_vouchers WHERE import_id = $1 ORDER BY row_no`, [imp.id]);
  const plans = new Map();
  for (const r of staged.filter(x => x.status === 'ok')) {
    const view = await T.ok('GET', `/general-accounting/migration/imports/${imp.id}/rows/${r.id}`);
    assert.ok(view.plan, `${r.source_key} has a plan`);
    plans.set(r.id, view.plan);
  }
  assert.equal(plans.size, 10, 'the 3 Sales Orders are skipped by their type, and INV-4 as cancelled');
  const done = await T.commitAll(imp.id);
  assert.deepEqual(done, { committed: 10, failed: 0 });
  const sum = lines => {
    const m = new Map();
    for (const l of lines) {
      const e = m.get(l.ledger_id) ?? [0, 0];
      m.set(l.ledger_id, [e[0] + Number(l.debit_paise), e[1] + Number(l.credit_paise)]);
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]);
  };
  for (const [rowId, plan] of plans) {
    const r = await h.db.one('SELECT voucher_id, status, came_as FROM ga_import_vouchers WHERE id = $1', [rowId]);
    assert.equal(r.status, 'imported');
    const v = await h.db.one('SELECT status, source_type FROM ga_vouchers WHERE id = $1', [r.voucher_id]);
    assert.deepEqual([v.status, v.source_type], ['posted', 'tally']);
    const posted = await h.db.q(`SELECT ledger_id, round(debit * 100)::bigint AS debit_paise, round(credit * 100)::bigint AS credit_paise
      FROM ga_voucher_lines WHERE voucher_id = $1`, [r.voucher_id]);
    assert.deepEqual(sum(posted), sum(plan.lines), `row ${rowId}: per ledger, the posted lines are the plan's`);
  }
});

// ── Task 5: the items view, the copy's unchecked choices, the additions list, choices and results ────────────────────────────

const key = n => `demo-item-000${n}`;
const withUnchecked = async fn => {
  const saved = process.env.GA_MIG_UNCHECKED;
  process.env.GA_MIG_UNCHECKED = 'use';      // the harness serves the app in this process, so the server reads it at call time (R1)
  try { return await fn(); } finally { if (saved === undefined) delete process.env.GA_MIG_UNCHECKED; else process.env.GA_MIG_UNCHECKED = saved; }
};
const itemsView = (show = 'used') => T.ok('GET', `/general-accounting/migration/items?book=${CI}&show=${show}`);
const maps = async kind => Object.fromEntries((await h.db.q(
  `SELECT source_key, decision, target_item_source, target_item_id, target_party_type, target_party_id, checked, reason, checked_by, checked_at
     FROM ga_import_maps WHERE book_id = $1 AND kind = $2 ORDER BY source_key`, [CI, kind])).map(m => [m.source_key, m]));

test('the items view lists 7 used items, item 3 first, each with its proposal\'s reason', gate, async () => {
  const view = await itemsView();
  assert.deepEqual(view.rows.map(r => r.source_key), [key(3), key(4), key(1), key(2), key(6), key(5), key(7)],
    'doubtful, none, then confident by lines (ties by name)');
  assert.ok(view.rows.every(r => r.proposal.reason), 'each says why');
  const by = Object.fromEntries(view.rows.map(r => [r.source_key, r]));
  assert.deepEqual([by[key(1)].proposal.grade, by[key(1)].proposal.best.id, by[key(1)].proposal.reason], ['confident', T.TALLY.erp.oc101, 'the same code OC-101']);
  assert.deepEqual([by[key(2)].proposal.grade, by[key(2)].proposal.best.id], ['confident', T.TALLY.erp.oc102],
    'Orchid HP is Orchid\'s sibling: its sale is proposed against Orchid\'s products too');
  assert.deepEqual([by[key(3)].proposal.grade, by[key(4)].proposal.grade], ['doubtful', 'none']);
  assert.equal(by[key(5)].proposal.best.id, T.TALLY.erp.duplex);
  assert.equal(by[key(6)].proposal.best.id, T.TALLY.erp.cyan);
  assert.equal(by[key(7)].proposal.decision, 'ledger_lines');
  assert.deepEqual([by[key(2)].hsn, by[key(2)].gst_rate, by[key(2)].group, by[key(2)].unit], ['48192090', 18, 'Finished Goods (Demo)', 'NOS'],
    'the group\'s HSN and rate when the item has none of its own');
  assert.deepEqual([by[key(1)].used, by[key(1)].parties.map(p => p.name)], [4, ['Orchid Pharma (Demo)', 'Orchid Pharma HP (Demo)']]);
  assert.deepEqual(view.counts, { doubtful: 1, none: 1, confident: 5, unchecked: 0, checked: 0, total: 7 });
  assert.equal((await itemsView('all')).rows.length, 8, 'and the unused one when asked');
  const refused = await T.call('GET', `/general-accounting/migration/items?book=${CI}`, null, 'dpOnly');
  assert.equal(refused.status, 403, 'a login without this book sees nothing');
});

test('with GA_MIG_UNCHECKED=use the commit writes unchecked choices: items 1, 2, 5 and 6 match, item 7 ledger lines, items 3 and 4 add; Lotus gets an unchecked party add; without it nothing is written', gate, async () => {
  const partiesBefore = await maps('party');     // the masters commit remembered the links it made (Task 6)
  const plain = await T.upload('items', DAYBOOK);
  await T.commitAll(plain);
  assert.deepEqual([await maps('item'), await maps('party')], [{}, partiesBefore], 'without it, nothing is written');
  const copy = await T.upload('items', DAYBOOK);
  await withUnchecked(() => T.commitAll(copy));
  const items = await maps('item');
  assert.deepEqual(Object.keys(items), [1, 2, 3, 4, 5, 6, 7].map(key), 'the unused item gets no choice');
  const E = T.TALLY.erp;
  for (const [n, source, id] of [[1, 'product', E.oc101], [2, 'product', E.oc102], [5, 'material', E.duplex], [6, 'material', E.cyan]]) {
    assert.deepEqual([items[key(n)].decision, items[key(n)].target_item_source, items[key(n)].target_item_id, items[key(n)].checked], ['match', source, id, false], `item ${n}`);
  }
  assert.deepEqual([items[key(7)].decision, items[key(7)].checked], ['ledger_lines', false]);
  assert.deepEqual([items[key(3)].decision, items[key(4)].decision, items[key(3)].target_item_id], ['add', 'add', null]);
  assert.ok(Object.values(items).every(m => m.reason && m.checked_by === null), 'each says why, and nobody has checked it');
  const parties = await maps('party');
  assert.deepEqual(Object.entries(parties).filter(([, m]) => m.decision === 'add').map(([k]) => k), ['lotus foods (demo)'],
    'Orchid and Kraft are linked; Orchid HP is Orchid\'s sibling');
  assert.deepEqual([parties['lotus foods (demo)'].decision, parties['lotus foods (demo)'].checked], ['add', false]);
  const view = await itemsView();
  assert.deepEqual([view.counts.unchecked, view.counts.checked], [7, 0]);
  assert.equal(view.rows.find(r => r.source_key === key(1)).choice.target_label.code, 'OC-101');
});

test('the additions list: Lotus as an fmcg customer, item 4 as a draft under Lotus\'s key, item 3 as a draft under Orchid; unchecked rows say so', gate, async () => {
  const list = await T.ok('GET', `/general-accounting/migration/additions?book=${CI}`);
  assert.equal(list.book_id, CI);
  assert.match(list.made_at, /^\d{4}-\d{2}-\d{2}T/);
  const by = Object.fromEntries(list.rows.map(r => [r.key, r]));
  assert.deepEqual(Object.keys(by).sort(), ['item:demo-item-0003', 'item:demo-item-0004', 'party:lotus foods (demo)']);
  const lotus = by['party:lotus foods (demo)'];
  assert.deepEqual([lotus.kind, lotus.name, lotus.segment, lotus.gstin, lotus.state_code, lotus.checked, lotus.erp_id],
    ['customer', 'Lotus Foods (Demo)', 'fmcg', T.TALLY.gstin.lotus, '07', false, null]);
  const four = by['item:demo-item-0004'];
  assert.deepEqual([four.kind, four.name, four.customer_id, four.customer_key, four.product_type, four.unit, four.hsn, four.checked],
    ['product', 'Lotus Biscuit Tray (Demo)', null, 'party:lotus foods (demo)', 'carton', 'NOS', '48192090', false]);
  const three = by['item:demo-item-0003'];
  assert.deepEqual([three.kind, three.customer_id, three.customer_key], ['product', T.TALLY.erp.orchid, null]);
  const res = await fetch(`${h.base}/general-accounting/migration/additions?book=${CI}&download=1`,
    { headers: { authorization: `Bearer ${h.users.acct.token}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="erp-additions-CI\.json"/);
  assert.equal((await res.json()).rows.length, 3);
});

test('saving a choice checks it with who and when, and audits before and after; a viewer is refused', gate, async () => {
  const body = { book_id: CI, source_key: key(3), decision: 'match', item_source: 'product', item_id: T.TALLY.erp.oc103 };
  assert.equal((await T.call('PUT', '/general-accounting/migration/items/choice', body, 'viewer')).status, 403);
  const saved = await T.ok('PUT', '/general-accounting/migration/items/choice', body);
  assert.deepEqual([saved.choice.decision, saved.choice.target.id, saved.choice.checked, saved.choice.checked_by, saved.takes_effect, saved.posted_lines, saved.warnings],
    ['match', T.TALLY.erp.oc103, true, 'Test Accountant', 'now', 0, []]);
  const row = (await maps('item'))[key(3)];
  assert.ok(row.checked && row.checked_at, 'checked, with when');
  const audit = await h.db.one(`SELECT before, after, user_name FROM ga_audit_log WHERE book_id = $1 AND entity = 'import_map' AND action = 'item_choice' ORDER BY id DESC LIMIT 1`, [CI]);
  assert.deepEqual([audit.before.decision, audit.before.checked, audit.after.decision, audit.after.checked, audit.user_name], ['add', false, 'match', true, 'Test Accountant']);
  // the other side's item warns, and goes ahead
  const side = await T.ok('PUT', '/general-accounting/migration/items/choice', { book_id: CI, source_key: key(7), decision: 'match', item_source: 'material', item_id: T.TALLY.erp.cyan });
  assert.deepEqual(side.warnings.map(w => w.code), ['item_side']);
  await T.ok('PUT', '/general-accounting/migration/items/choice', { book_id: CI, source_key: key(7), decision: 'ledger_lines' });
  const missing = await T.call('PUT', '/general-accounting/migration/items/choice', { ...body, item_id: 999999 });
  assert.deepEqual([missing.status, missing.body.code], [400, 'GA_BAD_INPUT'], 'an item the ERP doesn\'t hold');
  const unknown = await T.call('PUT', '/general-accounting/migration/items/choice', { ...body, source_key: 'no-such-item' });
  assert.equal(unknown.status, 404);
});

test('confirming the confident ones checks items 1, 2, 5 and 6 only', gate, async () => {
  const done = await T.ok('POST', '/general-accounting/migration/items/confirm', { book_id: CI }, 'md');
  assert.equal(done.confirmed, 4);
  const items = await maps('item');
  assert.deepEqual([1, 2, 5, 6].map(n => items[key(n)].checked), [true, true, true, true]);
  assert.equal(items[key(4)].checked, false, 'an add stays as it is until a person checks it');
  assert.equal(items[key(1)].checked_by, 'Test MD');
  assert.equal((await T.ok('POST', '/general-accounting/migration/items/confirm', { book_id: CI })).confirmed, 0, 'nothing left to confirm');
});

test('taking results back fills the targets and links Lotus\'s ledger', gate, async () => {
  const lotus = (await h.db.one(`INSERT INTO customers (name, state, gstin, segment) VALUES ('Lotus Foods (Demo)', 'Delhi', $1, 'fmcg') RETURNING id`, [T.TALLY.gstin.lotus])).id;
  const tray = (await h.db.one(`INSERT INTO products (customer_id, name, code, board_material_id, product_type, is_draft, spec_incomplete, draft_source)
    VALUES ($1, 'Lotus Biscuit Tray (Demo)', 'LF-001', $2, 'carton', 1, 1, 'tally:demo-item-0004') RETURNING id`, [lotus, T.TALLY.erp.placeholder])).id;
  const out = await T.ok('POST', '/general-accounting/migration/additions/results', { book_id: CI,
    results: [{ key: 'party:lotus foods (demo)', erp_id: lotus }, { key: 'item:demo-item-0004', erp_id: tray }, { key: 'item:nope', erp_id: 1 }] });
  assert.deepEqual(out, { taken: 2, unknown: ['item:nope'] });
  const four = (await maps('item'))[key(4)];
  assert.deepEqual([four.decision, four.target_item_source, four.target_item_id, four.checked], ['add', 'product', tray, false], 'the add keeps its decision and its check');
  const party = (await maps('party'))['lotus foods (demo)'];
  assert.deepEqual([party.target_party_type, party.target_party_id], ['customer', lotus]);
  const ledger = await h.db.one(`SELECT party_type, party_id FROM ga_ledgers WHERE book_id = $1 AND name = 'Lotus Foods (Demo)'`, [CI]);
  assert.deepEqual([ledger.party_type, ledger.party_id], ['customer', lotus]);
  const list = await T.ok('GET', `/general-accounting/migration/additions?book=${CI}`);
  assert.deepEqual(list.rows.filter(r => r.erp_id).map(r => r.key).sort(), ['item:demo-item-0004', 'party:lotus foods (demo)']);
  const trayRow = list.rows.find(r => r.key === 'item:demo-item-0004');
  assert.deepEqual([trayRow.customer_id, trayRow.customer_key], [null, 'party:lotus foods (demo)'],
    "Lotus is itself an addition: the list names it by its key, never by the copy's id, which a live run would trust (final review I3)");
  assert.equal((await T.call('POST', '/general-accounting/migration/additions/results', { book_id: CI, results: [] }, 'viewer')).status, 403);
});

test('an items import with item 2 renamed (same GUID) keeps its choice, and the view shows the new name', gate, async () => {
  const xml = gaTallySample(DAYBOOK).replaceAll('Cefix 200 mg 10x10 Carton (Demo)', 'Cefix 200 mg 10x10 Carton New (Demo)');
  const id = await T.uploadXml('items', xml, 'renamed.xml');
  await T.commitAll(id);
  const two = (await itemsView()).rows.find(r => r.source_key === key(2));
  assert.equal(two.name, 'Cefix 200 mg 10x10 Carton New (Demo)');
  assert.deepEqual([two.choice.decision, two.choice.target.id, two.choice.checked], ['match', T.TALLY.erp.oc102, true]);
  const keys = await gaMigItemKeysOf(h.db.q, CI);
  assert.equal(keys.get('cefix 200 mg 10x10 carton new (demo)'), key(2), 'the new name leads to the GUID (R28)');
  assert.equal(keys.get('cefix 200 mg 10x10 carton (demo)'), undefined, 'the old name is no longer the newest import\'s');
});

// ── Task 6: parties ──────────────────────────────────────────────────────────────────────────

test('committing the masters sample links Orchid 03 and Kraft by proposal and remembers them unchecked with their reasons; Orchid HP stays unlinked as Orchid\'s sibling', gate, async () => {
  const ledger = name => h.db.one('SELECT id, party_type, party_id FROM ga_ledgers WHERE book_id = $1 AND name = $2', [CI, name]);
  assert.deepEqual([(await ledger('Orchid Pharma (Demo)')).party_id, (await ledger('Kraft Boards (Demo)')).party_id], [T.TALLY.erp.orchid, T.TALLY.erp.kraft]);
  assert.equal((await ledger('Orchid Pharma HP (Demo)')).party_id, null);
  const parties = await maps('party');
  assert.deepEqual(['orchid pharma (demo)', 'kraft boards (demo)'].map(k => [parties[k].decision, parties[k].target_party_id, parties[k].checked, parties[k].reason]),
    [['match', T.TALLY.erp.orchid, false, 'the same GSTIN'], ['match', T.TALLY.erp.kraft, false, 'the same GSTIN']]);
  assert.equal(parties['orchid pharma hp (demo)'], undefined, 'nothing proposed, nothing remembered');
  const view = await itemsView();
  const hp = view.parties.find(p => p.key === 'orchid pharma hp (demo)');
  assert.deepEqual([hp.sibling_of, hp.link], ['Orchid Pharma (Demo)', null]);
});

test('Lotus set to add on the Items screen is remembered checked, and the additions list says checked', gate, async () => {
  assert.equal((await T.call('PUT', '/general-accounting/migration/parties/choice', { book_id: CI, key: 'lotus foods (demo)', decision: 'add' }, 'viewer')).status, 403);
  const saved = await T.ok('PUT', '/general-accounting/migration/parties/choice', { book_id: CI, key: 'lotus foods (demo)', decision: 'add' });
  assert.deepEqual([saved.choice.decision, saved.choice.checked, saved.choice.checked_by], ['add', true, 'Test Accountant']);
  const lotus = (await maps('party'))['lotus foods (demo)'];
  assert.deepEqual([lotus.checked, lotus.target_party_type], [true, 'customer'], 'an add keeps the customer its result named');
  const row = (await T.ok('GET', `/general-accounting/migration/additions?book=${CI}`)).rows.find(r => r.key === 'party:lotus foods (demo)');
  assert.equal(row.checked, true);
  const audit = await h.db.one(`SELECT after FROM ga_audit_log WHERE book_id = $1 AND entity = 'import_map' AND action = 'party_choice' ORDER BY id DESC LIMIT 1`, [CI]);
  assert.deepEqual([audit.after.key, audit.after.decision, audit.after.checked], ['lotus foods (demo)', 'add', true]);
  // a match to a party another ledger holds is refused; to the same party, it is the link it was
  const taken = await T.call('PUT', '/general-accounting/migration/parties/choice',
    { book_id: CI, key: 'orchid pharma hp (demo)', decision: 'match', party_type: 'customer', party_id: T.TALLY.erp.orchid });
  assert.deepEqual([taken.status, taken.body.code], [409, 'GA_PARTY_LINKED']);
  const again = await T.ok('PUT', '/general-accounting/migration/parties/choice',
    { book_id: CI, key: 'orchid pharma (demo)', decision: 'match', party_type: 'customer', party_id: T.TALLY.erp.orchid });
  assert.deepEqual([again.choice.decision, again.choice.checked], ['match', true]);
  assert.equal((await T.call('PUT', '/general-accounting/migration/parties/choice', { book_id: CI, key: 'nobody (demo)', decision: 'add' })).status, 404);
});

test('the parties view lists Orchid, Orchid HP (sibling), Lotus and Kraft, but not City Transport, which has no item documents', gate, async () => {
  const { parties } = await itemsView();
  assert.deepEqual(parties.map(p => p.key).sort(), ['kraft boards (demo)', 'lotus foods (demo)', 'orchid pharma (demo)', 'orchid pharma hp (demo)']);
  const by = Object.fromEntries(parties.map(p => [p.key, p]));
  assert.deepEqual([by['kraft boards (demo)'].side, by['orchid pharma (demo)'].side], ['purchase', 'sales']);
  assert.deepEqual([by['orchid pharma (demo)'].link.party_id, by['orchid pharma (demo)'].link.name], [T.TALLY.erp.orchid, 'Orchid Pharma (Demo)']);
  assert.ok(by['orchid pharma (demo)'].used_lines >= 4, 'its lines across the items');
  assert.ok(parties.findIndex(p => !p.choice?.checked) < parties.findIndex(p => p.choice?.checked), 'the ones nobody checked first');
});

test('a sale to the sibling is proposed against Orchid\'s products', gate, async () => {
  const { gaMigItemsContext, gaMigPartyCustomer } = await import('./ga-mig-items.js');
  const ctx = await gaMigItemsContext(h.db.q, CI);
  assert.equal(gaMigPartyCustomer(ctx)('Orchid Pharma HP (Demo)'), T.TALLY.erp.orchid);
  const xml = gaTallySample(DAYBOOK).replace('<PARTYLEDGERNAME>Orchid Pharma (Demo)</PARTYLEDGERNAME>\n      <NARRATION>Order PO-7001 (Demo)</NARRATION>',
    '<PARTYLEDGERNAME>Orchid Pharma HP (Demo)</PARTYLEDGERNAME>\n      <NARRATION>Order PO-7001 (Demo)</NARRATION>');
  assert.notEqual(xml, gaTallySample(DAYBOOK), 'the variant moves SO-1 to the sibling');
  const id = await T.uploadXml('items', xml, 'sibling.xml');
  const view = await itemsView('all');
  const three = view.rows.find(r => r.source_key === key(3));
  assert.ok(three.proposal.candidates.every(c => c.customer_id === T.TALLY.erp.orchid), 'Orchid\'s products only');
  await T.ok('POST', `/general-accounting/migration/imports/${id}/discard`, { reason: 'A variant for the test.' });
});

test("an accountant's party choice may fill an empty ERP link, but moving or clearing one stays an admin's (final review I2)", gate, async () => {
  const ledger = name => h.db.one('SELECT party_type, party_id FROM ga_ledgers WHERE book_id = $1 AND name = $2', [CI, name]);
  const put = (body, who) => T.ok('PUT', '/general-accounting/migration/parties/choice', { book_id: CI, ...body }, who);
  // the accountant (import, not admin) says Kraft is to stay unlinked: the choice is saved, the ledger's link stays as it was
  const saved = await put({ key: 'kraft boards (demo)', decision: 'unlinked' });
  assert.deepEqual([saved.choice.decision, saved.choice.checked], ['unlinked', true]);
  assert.deepEqual(await ledger('Kraft Boards (Demo)'), { party_type: 'vendor', party_id: T.TALLY.erp.kraft }, "clearing a link is an admin's, as in the ledger editor");
  // filling an empty link is the accountant's, as the additions results do
  const city = (await h.db.q(`INSERT INTO vendors (name, city, state, state_code) VALUES ('City Transport (Demo)', 'Mohali', 'Punjab', '03') RETURNING id`))[0].id;
  await put({ key: 'city transport (demo)', decision: 'match', party_type: 'vendor', party_id: city });
  assert.deepEqual(await ledger('City Transport (Demo)'), { party_type: 'vendor', party_id: city });
  // an admin's choice moves it
  await put({ key: 'kraft boards (demo)', decision: 'unlinked' }, 'md');
  assert.deepEqual(await ledger('Kraft Boards (Demo)'), { party_type: null, party_id: null });
  await put({ key: 'kraft boards (demo)', decision: 'match', party_type: 'vendor', party_id: T.TALLY.erp.kraft }, 'md');
  assert.deepEqual(await ledger('Kraft Boards (Demo)'), { party_type: 'vendor', party_id: T.TALLY.erp.kraft });
});

// Final review M8: Alt+C (check a choice as it stands) answers the choice it checked, so the screen puts it on its row without reading the
// whole view again.
test('checking a choice as it stands answers the choice checked, with its label, for the screen to put on its row (final review M8)', gate, async () => {
  const done = await T.ok('POST', '/general-accounting/migration/items/confirm', { book_id: CI, keys: [key(4)] });
  assert.equal(done.confirmed, 1);
  assert.deepEqual(done.choices.map(c => [c.source_key, c.choice.decision, c.choice.checked, c.choice.checked_by]), [[key(4), 'add', true, 'Test Accountant']]);
  assert.deepEqual([done.choices[0].choice.target_label.code, done.choices[0].choice.target_label.name], ['LF-001', 'Lotus Biscuit Tray (Demo)'],
    'as the view labels it');
  const view = await T.ok('GET', `/general-accounting/migration/items?book=${CI}`);
  assert.deepEqual(done.choices[0].choice, view.rows.find(r => r.source_key === key(4)).choice, 'the very choice the view would show');
  const again = await T.ok('POST', '/general-accounting/migration/items/confirm', { book_id: CI, keys: [key(4)] });
  assert.deepEqual([again.confirmed, again.choices], [0, []], 'checked already: nothing to put');
});
