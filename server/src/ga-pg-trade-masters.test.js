// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.3, §8.4, §8.5, §8.18;
// plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 3–5) against a real Postgres: the book's trade masters — item HSN, unit
// and UQC by kind and by item, the item posting ledgers, the "GST follows the goods" mark, party addresses, and the item lookup the pickers
// read. Every party, item and figure is invented (ga-pg-trade-fixtures.js).
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-trade-masters.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTradeBoot, gstinOf } from './ga-pg-trade-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T;
before(async () => { if (ON) T = await gaTradeBoot('trade-masters'); });
after(async () => { await T?.h.close(); });

const settings = () => T.ok('GET', `/general-accounting/trade/settings?book=${T.CI}`, null, 'viewer');
const audits = (entity, id) => T.h.db.q('SELECT action, before, after FROM ga_audit_log WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, id]);

// ── Task 3: item defaults, overrides, ledger rules, the follows-goods mark ────────────────────────────────────────────

test('the settings answer is empty, then shows a default saved', gate, async () => {
  const empty = await settings();
  assert.deepEqual([empty.defaults, empty.overrides, empty.rules, empty.follows_goods], [[], [], [], []]);
  assert.ok(empty.kinds.product.includes('carton') && empty.kinds.product.includes(''), 'the ERP\'s product types, and none');
  // 'trading' since the Tally items import (design 2026-11-27 §8.8): the ERP's trading items are materials too
  assert.deepEqual(empty.kinds.material, ['board', 'ink', 'foil', 'adhesive', 'laminate', 'other', 'trading']);
  assert.deepEqual(empty.kinds.tool, ['die', 'plate', 'block', 'shade_card']);
  const { item_default: d } = await T.ok('PUT', '/general-accounting/trade/item-defaults',
    { book_id: T.CI, item_source: 'product', item_kind: 'carton', hsn_sac: '4819 20 90', unit: 'NOS', uqc: 'nos' });
  assert.deepEqual([d.hsn_sac, d.unit, d.uqc], ['48192090', 'NOS', 'NOS'], 'one spelling: the HSN\'s spaces dropped, the UQC in capitals');
  const now = await settings();
  assert.deepEqual(now.defaults.map(x => [x.item_source, x.item_kind, x.hsn_sac]), [['product', 'carton', '48192090']]);
  assert.deepEqual((await audits('item_default', d.id)).map(a => a.action), ['save']);
});

test('a default saved with nothing in it is removed', gate, async () => {
  const { item_default: d } = await T.ok('PUT', '/general-accounting/trade/item-defaults',
    { book_id: T.CI, item_source: 'tool', item_kind: 'die', hsn_sac: '8207', unit: 'NOS', uqc: 'NOS' });
  const gone = await T.ok('PUT', '/general-accounting/trade/item-defaults',
    { book_id: T.CI, item_source: 'tool', item_kind: 'die', hsn_sac: null, unit: '', uqc: null });
  assert.equal(gone.item_default, null);
  assert.equal((await settings()).defaults.some(x => x.item_source === 'tool'), false);
  assert.deepEqual((await audits('item_default', d.id)).map(a => a.action), ['save', 'remove']);
  const bad = await T.call('PUT', '/general-accounting/trade/item-defaults', { book_id: T.CI, item_source: 'product', item_kind: 'carton', hsn_sac: '4' });
  assert.deepEqual([bad.status, bad.body.code, bad.body.field], [400, 'GA_BAD_INPUT', 'hsn_sac']);
});

test('an override names an item of the ERP, and comes back with its name; one the ERP lacks is refused', gate, async () => {
  const none = await T.call('PUT', '/general-accounting/trade/item-overrides', { book_id: T.CI, item_source: 'material', item_id: 999999, hsn_sac: '3215' });
  assert.deepEqual([none.status, none.body.code, none.body.field], [400, 'GA_BAD_INPUT', 'item_id']);
  await T.ok('PUT', '/general-accounting/trade/item-overrides', { book_id: T.CI, item_source: 'material', item_id: T.ERP.ink, hsn_sac: '32151190', uqc: 'KGS' });
  const o = (await settings()).overrides;
  assert.deepEqual(o.map(x => [x.item_source, x.item_id, x.hsn_sac, x.uqc, x.item_name]), [['material', T.ERP.ink, '32151190', 'KGS', 'Demo Ink Black (Demo)']]);
});

test('ledger rules: two active alike are refused; a party\'s or another book\'s ledger is refused; switching one off frees it', gate, async () => {
  const rule = (body, who) => T.call('POST', '/general-accounting/trade/ledger-rules', { book_id: T.CI, ...body }, who);
  const a = await rule({ purpose: 'sales', supply: 'inter', ledger_id: T.L.salesInter });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual([a.body.rule.purpose, a.body.rule.supply, a.body.rule.gst_rate_e4, a.body.rule.ledger_id], ['sales', 'inter', null, T.L.salesInter]);
  const again = await rule({ purpose: 'sales', supply: 'inter', ledger_id: T.L.salesLocal });
  assert.deepEqual([again.status, again.body.code], [409, 'GA_EXISTS']);
  const rated = await rule({ purpose: 'sales', supply: 'inter', gst_rate: '18', ledger_id: T.L.salesLocal });
  assert.equal(rated.status, 200, 'the same purpose and supply at a rate is another rule');
  assert.equal(rated.body.rule.gst_rate_e4, 180000);
  const party = await rule({ purpose: 'sales', ledger_id: T.L.pharma });
  assert.deepEqual([party.status, party.body.field], [400, 'ledger_id']);
  const dpLedger = (await T.h.db.q('SELECT id FROM ga_ledgers WHERE book_id = $1 ORDER BY id LIMIT 1', [T.DP]))[0].id;
  const other = await rule({ purpose: 'purchase', ledger_id: dpLedger });
  assert.deepEqual([other.status, other.body.field], [400, 'ledger_id']);
  const off = await T.ok('PUT', `/general-accounting/trade/ledger-rules/${a.body.rule.id}`, { active: false });
  assert.equal(off.rule.active, false);
  assert.equal((await rule({ purpose: 'sales', supply: 'inter', ledger_id: T.L.salesLocal })).status, 200, 'the combination is free again');
  assert.deepEqual((await audits('item_ledger_rule', a.body.rule.id)).map(x => x.action), ['create', 'edit']);
});

test('a viewer reads the settings but saves none of them', gate, async () => {
  await settings();
  for (const [method, url, body] of [['PUT', '/general-accounting/trade/item-defaults', { book_id: T.CI, item_source: 'product', item_kind: 'label', hsn_sac: '4821' }],
    ['POST', '/general-accounting/trade/ledger-rules', { book_id: T.CI, purpose: 'purchase', ledger_id: T.L.purchases }],
    ['PUT', '/general-accounting/trade/follows-goods', { book_id: T.CI, ledger_id: T.L.freight, on: true }]]) {
    assert.equal((await T.call(method, url, body, 'viewer')).status, 403, url);
  }
});

test('the follows-goods mark is set on a charge ledger and audited; a party\'s ledger is refused', gate, async () => {
  const r = await T.ok('PUT', '/general-accounting/trade/follows-goods', { book_id: T.CI, ledger_id: T.L.freight, on: true });
  assert.equal(r.ledger.gst_follows_goods, true);
  assert.deepEqual((await settings()).follows_goods, [T.L.freight]);
  const a = (await audits('ledger', T.L.freight)).filter(x => x.action === 'follows_goods');
  assert.deepEqual(a.map(x => [x.before.gst_follows_goods, x.after.gst_follows_goods]), [[false, true]]);
  const party = await T.call('PUT', '/general-accounting/trade/follows-goods', { book_id: T.CI, ledger_id: T.L.pharma, on: true });
  assert.deepEqual([party.status, party.body.field], [400, 'ledger_id']);
});

// ── Task 4: party addresses ──────────────────────────────────────────────────────────────────────────────────────────

const addresses = (ledger, who = 'viewer') => T.ok('GET', `/general-accounting/trade/addresses?book=${T.CI}&ledger=${ledger}`, null, who);
const addAddress = (body, who = 'acct') => T.call('POST', '/general-accounting/trade/addresses', { book_id: T.CI, ...body }, who);

test('two addresses; marking the second the billing default clears the first; a blank GSTIN takes the ledger\'s', gate, async () => {
  const a = await addAddress({ ledger_id: T.L.pharma, label: 'Head office', print_name: 'Demo Pharma Ltd', line1: 'Plot 4, Demo Area',
    place: 'Baddi', pin: '173205', default_billing: true, default_shipping: true });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.address.gstin, (await T.h.db.q('SELECT gstin FROM ga_ledgers WHERE id = $1', [T.L.pharma]))[0].gstin);
  assert.equal(a.body.address.state_code, '02', 'the state from the GSTIN');
  const b = await addAddress({ ledger_id: T.L.pharma, label: 'Plant 2', line1: 'Khasra 77', place: 'Nalagarh', pin: '174101', default_billing: true });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const list = (await addresses(T.L.pharma)).addresses;
  assert.deepEqual(list.map(x => [x.label, x.default_billing, x.default_shipping]).sort(),
    [['Head office', false, true], ['Plant 2', true, false]]);
  const audit = await T.h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'party_address' AND entity_id = $1 ORDER BY id`, [a.body.address.id]);
  assert.deepEqual(audit.map(x => x.action), ['create', 'edit'], 'the cleared mark is audited on the address it left');
});

test('an address registered in another state keeps its own GSTIN and state; one that disagrees with its state is refused', gate, async () => {
  const g06 = (await import('./ga-pg-trade-fixtures.js')).gstinOf('06', 'AAACD1234E');
  const ok = await addAddress({ ledger_id: T.L.pharma, label: 'Haryana unit', line1: 'Sector 9', place: 'Sonipat', pin: '131001', gstin: g06 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.address.gstin, ok.body.address.state_code], [g06, '06']);
  const bad = await addAddress({ ledger_id: T.L.pharma, label: 'Wrong', gstin: g06, state_code: '03' });
  assert.deepEqual([bad.status, bad.body.code, bad.body.field], [400, 'GA_BAD_INPUT', 'gstin']);
  const edited = await T.call('PUT', `/general-accounting/trade/addresses/${ok.body.address.id}`, { place: 'Kundli' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.address.place, edited.body.address.gstin], ['Kundli', g06], 'what is not sent stays');
});

test('a party with none, linked to an ERP vendor, gets the vendor\'s address as a suggestion, and nothing is written', gate, async () => {
  const before = (await T.h.db.q('SELECT COUNT(*)::int AS n FROM ga_party_addresses'))[0].n;
  const r = await addresses(T.L.greyleaf);
  assert.deepEqual(r.addresses, []);
  assert.deepEqual([r.erp_suggestion.label, r.erp_suggestion.print_name, r.erp_suggestion.line1, r.erp_suggestion.place, r.erp_suggestion.state_code,
    r.erp_suggestion.default_billing], ['From the ERP', 'Greyleaf Boards (Demo)', 'Plot 9, Demo Estate', 'Ludhiana', '03', true]);
  assert.equal(r.erp_suggestion.gstin, (await T.h.db.q('SELECT gstin FROM vendors WHERE id = $1', [T.ERP.greyleaf]))[0].gstin);
  assert.equal((await T.h.db.q('SELECT COUNT(*)::int AS n FROM ga_party_addresses'))[0].n, before);
  assert.equal((await addresses(T.L.walkin)).erp_suggestion, null, 'no ERP link, no suggestion');
});

test('a viewer cannot add an address; one on another book\'s or a non-party ledger is refused', gate, async () => {
  assert.equal((await addAddress({ ledger_id: T.L.bluepeak, label: 'Office' }, 'viewer')).status, 403);
  const dpLedger = (await T.h.db.q('SELECT id FROM ga_ledgers WHERE book_id = $1 ORDER BY id LIMIT 1', [T.DP]))[0].id;
  const other = await addAddress({ ledger_id: dpLedger, label: 'Office' });
  assert.deepEqual([other.status, other.body.field], [400, 'ledger_id']);
  const sales = await addAddress({ ledger_id: T.L.salesInter, label: 'Office' });
  assert.deepEqual([sales.status, sales.body.field], [400, 'ledger_id']);
});

// ── Task 5: the item lookup the pickers read ─────────────────────────────────────────────────────────────────────────

const items = params => T.ok('GET', `/general-accounting/trade/items?book=${T.CI}&${new URLSearchParams(params)}`, null, 'viewer');
const setDefault = (source, kind, hsn, unit, uqc) => T.h.db.q(
  `INSERT INTO ga_item_defaults (book_id, item_source, item_kind, hsn_sac, unit, uqc) VALUES ($1, $2, $3, $4, $5, $6)
   ON CONFLICT (book_id, item_source, item_kind) DO UPDATE SET hsn_sac = EXCLUDED.hsn_sac, unit = EXCLUDED.unit, uqc = EXCLUDED.uqc`,
  [T.CI, source, kind, hsn, unit, uqc]);

test('the pharma party sees its own cartons, active first, filled from the carton default', gate, async () => {
  await setDefault('product', 'carton', '48192090', 'NOS', 'NOS');
  const r = await items({ party: T.L.pharma, side: 'sales' });
  assert.equal(r.scope, 'party');
  assert.equal(r.no_customer, false);
  assert.deepEqual(r.items.map(i => [i.source, i.id, i.active, i.mine]),
    [['product', T.ERP.carton1, true, true], ['product', T.ERP.carton2, true, true], ['product', T.ERP.oldCarton, false, true]]);
  const c = r.items[0];
  assert.deepEqual([c.code, c.name, c.party_item_code, c.kind], ['DEMO-CTN-110', 'Carton DP-110 (Demo)', 'DP-110', 'carton']);
  assert.deepEqual([c.fill.hsn_sac, c.fill.unit, c.fill.uqc, c.fill.from.hsn_sac], ['48192090', 'NOS', 'NOS', 'kind']);
});

test('scope all lists the party\'s own products first, then the other customers\', then materials, then tools', gate, async () => {
  const r = await items({ party: T.L.pharma, side: 'sales', scope: 'all', q: 'demo', limit: 200 });
  const at = (source, id) => r.items.findIndex(i => i.source === source && i.id === id);
  assert.equal(r.scope, 'all');
  assert.ok(at('product', T.ERP.carton1) >= 0 && at('product', T.ERP.carton1) < at('product', T.ERP.label1), 'its own before another\'s');
  assert.equal(r.items.find(i => i.id === T.ERP.label1 && i.source === 'product').mine, false);
  assert.ok(at('product', T.ERP.label1) < at('material', T.ERP.board) && at('material', T.ERP.board) < at('tool', T.ERP.die));
});

test('a purchase opens on materials, then tools, then products', gate, async () => {
  const r = await items({ party: T.L.greyleaf, side: 'purchase', q: 'demo', limit: 200 });
  const sources = r.items.map(i => i.source);
  assert.equal(sources[0], 'material');
  assert.ok(sources.lastIndexOf('material') < sources.indexOf('tool') && sources.lastIndexOf('tool') < sources.indexOf('product'));
  const tool = r.items.find(i => i.source === 'tool' && i.id === T.ERP.die);
  assert.deepEqual([tool.code, tool.name, tool.kind], ['DIE-DEMO-9001', 'Die 9001 (Demo)', 'die']);
});

test('the party item code finds DP-110; a party with no customer link says so', gate, async () => {
  const r = await items({ party: T.L.pharma, side: 'sales', q: 'dp-110' });
  assert.deepEqual(r.items.map(i => i.id), [T.ERP.carton1]);
  const walkin = await items({ party: T.L.walkin, side: 'sales' });
  assert.deepEqual([walkin.items, walkin.no_customer], [[], true]);
});

test('an override beats the kind default; a material\'s own HSN beats its kind\'s', gate, async () => {
  await T.h.db.q(`INSERT INTO ga_item_overrides (book_id, item_source, item_id, hsn_sac) VALUES ($1, 'product', $2, '48191010')
    ON CONFLICT (book_id, item_source, item_id) DO UPDATE SET hsn_sac = EXCLUDED.hsn_sac`, [T.CI, T.ERP.carton2]);
  await setDefault('material', 'board', '4810', 'SHEETS', 'NOS');
  const r = await items({ party: T.L.pharma, side: 'sales', scope: 'all', q: 'demo', limit: 200 });
  const carton2 = r.items.find(i => i.source === 'product' && i.id === T.ERP.carton2);
  assert.deepEqual([carton2.fill.hsn_sac, carton2.fill.from.hsn_sac, carton2.fill.unit], ['48191010', 'override', 'NOS']);
  const board = r.items.find(i => i.source === 'material' && i.id === T.ERP.board);
  assert.deepEqual([board.fill.hsn_sac, board.fill.from.hsn_sac, board.fill.unit, board.fill.from.unit, board.fill.uqc],
    ['48109900', 'erp', 'sheets', 'erp', 'NOS']);
});

// ── Task 21: the invoice settings' bank details as printed ────────────────────────────────────────────────────────────

test('bank details as printed save and come back in the letterhead', gate, async () => {
  const text = 'Demo Bank Ltd (Demo), Demo Branch\nA/c 000000001234 · IFSC DEMO0000123';
  const saved = await T.ok('PUT', '/general-accounting/arap/settings', { book_id: T.CI, bank_details_printed: text, invoice_terms: 'Demo terms' });
  assert.equal(saved.settings.bank_details_printed, text);
  assert.equal((await T.ok('GET', `/general-accounting/arap/settings?book=${T.CI}`, null, 'viewer')).settings.bank_details_printed, text);
  assert.equal((await T.ok('GET', `/general-accounting/arap/letterhead?book=${T.CI}`, null, 'viewer')).letterhead.bank_details_printed, text);
  // a field left out stays; over 1,000 characters is refused at the field
  await T.ok('PUT', '/general-accounting/arap/settings', { book_id: T.CI, invoice_terms: 'Other demo terms' });
  assert.equal((await T.ok('GET', `/general-accounting/arap/settings?book=${T.CI}`)).settings.bank_details_printed, text);
  const long = await T.call('PUT', '/general-accounting/arap/settings', { book_id: T.CI, bank_details_printed: 'x'.repeat(1001) });
  assert.deepEqual([long.status, long.body.field], [400, 'bank_details_printed']);
  // audited as today, and the switch date is not written here
  const a = await T.h.db.q(`SELECT before, after FROM ga_audit_log WHERE entity = 'arap_settings' AND entity_id = $1 ORDER BY id`, [T.CI]);
  assert.deepEqual(a.map(x => [x.before.bank_details_printed ?? null, x.after.bank_details_printed]), [[null, text], [text, text]]);
  const [row] = await T.h.db.q('SELECT own_invoicing_from FROM ga_arap_settings WHERE book_id = $1', [T.CI]);
  assert.equal(row.own_invoicing_from, null);
  // a blank clears it
  await T.ok('PUT', '/general-accounting/arap/settings', { book_id: T.CI, bank_details_printed: '  ' });
  assert.equal((await T.ok('GET', `/general-accounting/arap/letterhead?book=${T.CI}`)).letterhead.bank_details_printed, null);
});

test("a party's addresses come with the state names the ledger form's picker offers", gate, async () => {
  const r = await T.ok('GET', `/general-accounting/trade/addresses?book=${T.CI}&ledger=${T.L.pharma}`, null, 'viewer');
  assert.deepEqual([r.states['03'], r.states['02'], r.states['97']], ['Punjab', 'Himachal Pradesh', 'Other Territory']);
});

// ── Final review C2: an address in another state, with no registration of its own ───────────────────────────────────

test("an address in another state than the ledger's GSTIN saves without a GSTIN, from the screen and from Tally", gate, async () => {
  const post = body => T.call('POST', '/general-accounting/trade/addresses', { book_id: T.CI, ledger_id: T.L.pharma, ...body });
  const other = await post({ label: 'Depot (Demo)', line1: 'Plot 3, Demo Hub', place: 'Sonipat', pin: '131001', state_code: '06' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.deepEqual([other.body.address.state_code, other.body.address.gstin], ['06', null], 'not the ledger 02 GSTIN, and not refused');
  const own = await post({ label: 'Works (Demo)', line1: 'Plot 8, Demo Area', place: 'Baddi', pin: '173205', state_code: '02' });
  assert.equal(own.body.address.gstin, gstinOf('02', 'AAACD1234E'), "in the ledger GSTIN's state, a blank GSTIN still takes the ledger's");
  const blank = await post({ label: 'Office (Demo)', line1: 'SCO 1, Demo Market', place: 'Baddi', pin: '173205' });
  assert.deepEqual([blank.body.address.state_code, blank.body.address.gstin], ['02', gstinOf('02', 'AAACD1234E')], 'no state: the ledger GSTIN and its state');
  // the Tally ledger import's own call: an address read from Tally keeps the registration it came with, or none
  const { gaCreatePartyAddress } = await import('./ga-trade-masters.js');
  const actor = { id: T.h.users.acct.id, name: 'Demo Accountant' };
  const tally = await T.h.db.tx((qc, oc) => gaCreatePartyAddress(qc, oc, { book_id: T.CI, ledger_id: T.L.pharma, label: 'Tally address 9',
    line1: 'Khasra 12, Demo Road', place: 'Panipat', pin: '132103', state_code: '06' }, actor, { source: 'tally' }));
  assert.deepEqual([tally.address.state_code, tally.address.gstin, tally.address.source], ['06', null, 'tally']);
});
