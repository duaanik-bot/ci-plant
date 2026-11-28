// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 4): an item's proposals against the ERP's items, on the plan's invented
// dataset (the ERP rows ga-pg-tally-fixtures.js inserts, and the trade fixture's beside them). PURE.
//
//   cd server && node --test src/ga-mig-item-match.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gaBoardSpecOf, gaDraftCustomerOf, gaItemCodesIn, gaItemNumbers, gaItemSideOf, gaItemWords, gaProposeItem, gaProposeItems, gaServiceItem,
} from './ga-mig-item-match.js';

const ORCHID = 11;
const PHARMA = 12;      // the trade fixture's customer
const product = (id, code, name, customer = ORCHID, partyCode = null, kind = 'carton') => ({ source: 'product', id, code, name, party_item_code: partyCode,
  kind, customer_id: customer, gsm: null, sheet_w: null, sheet_h: null });
const material = (id, code, name, kind, gsm = null, w = null, h = null) => ({ source: 'material', id, code, name, party_item_code: null, kind,
  customer_id: null, gsm, sheet_w: w, sheet_h: h });
const tool = (id, code, name) => ({ source: 'tool', id, code, name, party_item_code: null, kind: 'die', customer_id: null, gsm: null, sheet_w: null, sheet_h: null });
const ERP = {
  products: [
    product(101, 'OC-101', 'Amoxy 500 carton'), product(102, 'OC-102', 'Cefix 200mg 10x10 carton'), product(103, 'OC-103', 'Para 500 strip carton'),
    product(104, 'OC-104', 'Para 650 box'),
    product(201, 'DEMO-CTN-110', 'Carton DP-110 (Demo)', PHARMA, 'DP-110'), product(202, 'DEMO-CTN-220', 'Carton DP-220 (Demo)', PHARMA, 'DP-220'),
    product(203, 'DEMO-LBL-01', 'Label BL-01 (Demo)', 13, null, 'label'),
  ],
  materials: [
    material(301, 'MAT-TALLY-0', 'Unspecified board (Demo)', 'board'), material(302, 'MAT-TALLY-1', 'Duplex 300 gsm 23 x 36', 'board', 300, 23, 36),
    material(303, 'MAT-TALLY-2', 'Cyan process ink', 'ink'), material(304, 'MAT-DEMO-1', 'Demo Board 300 GSM (Demo)', 'board'),
    material(305, 'MAT-DEMO-2', 'Demo Ink Black (Demo)', 'ink'),
  ],
  tools: [tool(401, 'D-77', 'D-77 die (Demo)'), tool(402, 'DIE-DEMO-9001', 'Die 9001 (Demo)')],
};
const SOLD = { sales: 2, purchase: 0, credit_note: 0, debit_note: 0, orders: 1, parties: [{ name: 'Orchid Pharma (Demo)', side: 'sales', lines: 3 }] };
const BOUGHT = { sales: 0, purchase: 2, credit_note: 0, debit_note: 1, orders: 0, parties: [{ name: 'Kraft Boards (Demo)', side: 'purchase', lines: 3 }] };
const partyCustomer = name => (name === 'Orchid Pharma (Demo)' || name === 'Orchid Pharma HP (Demo)' ? ORCHID : null);
const item = (key, name, { group = 'Finished Goods (Demo)', unit = 'NOS', aliases = [], usage = SOLD } = {}) => ({ source_key: key, name, aliases, group, unit, usage });
const ITEMS = [
  item('demo-item-0001', 'OC-101 Amoxy 500 Carton (Demo)', { aliases: ['Amoxy 500 Ctn'] }),
  item('demo-item-0002', 'Cefix 200 mg 10x10 Carton (Demo)'),
  item('demo-item-0003', 'Para 650 Strip Carton (Demo)', { usage: { ...SOLD, sales: 0 } }),
  item('demo-item-0004', 'Lotus Biscuit Tray (Demo)', { usage: { ...SOLD, parties: [{ name: 'Lotus Foods (Demo)', side: 'sales', lines: 2 }] } }),
  item('demo-item-0005', 'Duplex Board 300 GSM 23x36 (Demo)', { group: 'Boards (Demo)', unit: 'KGS', usage: BOUGHT }),
  item('demo-item-0006', 'Process Ink Cyan (Demo)', { group: 'Inks (Demo)', unit: 'KGS', usage: BOUGHT }),
  item('demo-item-0007', 'Freight Charges (Demo)', { group: 'Services (Demo)', usage: { ...SOLD, orders: 0 } }),
];
const proposals = gaProposeItems(ITEMS, ERP, { partyCustomer });
const of = n => proposals.get(`demo-item-000${n}`);

test('the words, numbers and codes of a name', () => {
  assert.deepEqual(gaItemWords('Cefix 200 mg 10x10 Carton (Demo)'), ['cefix', 'mg', 'demo']);
  assert.deepEqual(gaItemWords('Cefix 200mg 10x10 carton'), ['cefix', 'mg'], 'a strength written together reads the same');
  assert.deepEqual(gaItemNumbers('Cefix 200 mg 10x10'), ['200', '10', '10']);
  assert.deepEqual(gaItemNumbers('23x36'), ['23', '36']);
  assert.deepEqual(gaItemCodesIn(['OC-101 Amoxy 500 Carton (Demo)', 'kb889 lot']), ['OC-101', 'KB889']);
  assert.deepEqual(gaItemCodesIn(['Cefix 200mg 10x10']), [], 'a strength or a pack size is no code');
  assert.equal(gaItemSideOf(SOLD), 'product');
  assert.equal(gaItemSideOf(BOUGHT), 'material');
  assert.equal(gaItemSideOf({ sales: 0, purchase: 0, credit_note: 1, debit_note: 0, orders: 0, parties: [] }), 'product', 'a credit note is a sale\'s');
  assert.ok(gaServiceItem({ group: 'Services (Demo)', unit: 'NOS' }));
  assert.ok(gaServiceItem({ group: 'Misc (Demo)', unit: 'Freight' }));
  assert.ok(!gaServiceItem({ group: 'Finished Goods (Demo)', unit: 'NOS' }));
});

test('item 1 is confident by the code OC-101', () => {
  const p = of(1);
  assert.deepEqual([p.grade, p.decision, p.best.id, p.reason], ['confident', 'match', 101, 'the same code OC-101']);
});

test('item 2 is confident by words and numbers', () => {
  const p = of(2);
  assert.deepEqual([p.grade, p.decision, p.best.id], ['confident', 'match', 102]);
  assert.match(p.reason, /cefix/);
  assert.ok(p.candidates.every(c => c.customer_id === ORCHID), 'only the products of the customer its parties link to');
});

test('item 3 is doubtful: OC-103 shares words but not 650, OC-104 shares 650 but fewer words', () => {
  const p = of(3);
  assert.deepEqual([p.grade, p.decision], ['doubtful', null]);
  assert.deepEqual(p.candidates.slice(0, 2).map(c => c.id).sort(), [103, 104]);
  assert.ok(p.candidates.every(c => typeof c.score === 'number' && c.reason), 'each candidate says why');
  assert.ok(p.candidates.length <= 5);
});

test('item 4 is none: against all products, nothing comes close', () => {
  const p = of(4);
  assert.deepEqual([p.grade, p.decision, p.best], ['none', null, null]);
  assert.match(p.reason, /nothing close/);
});

test('item 5 is confident by GSM and size', () => {
  const p = of(5);
  assert.deepEqual([p.grade, p.decision, p.best.source, p.best.id, p.reason], ['confident', 'match', 'material', 302, 'the same GSM and size']);
});

test('item 6 is confident by words', () => {
  const p = of(6);
  assert.deepEqual([p.grade, p.decision, p.best.id], ['confident', 'match', 303]);
});

test('item 7 is a service: ledger lines', () => {
  assert.deepEqual(of(7), { grade: 'confident', decision: 'ledger_lines', best: null, candidates: [], reason: 'a service in Tally' });
});

test('a code two products share is doubtful, naming both', () => {
  const twice = { ...ERP, products: [...ERP.products, product(105, 'OC-105', 'Amoxy 500 carton, new (Demo)', ORCHID, 'OC-101')] };
  const p = gaProposeItem({ name: 'OC-101 Amoxy 500 Carton (Demo)', aliases: [], group: 'Finished Goods (Demo)', unit: 'NOS', side: 'product' },
    twice.products.filter(c => c.customer_id === ORCHID));
  assert.equal(p.grade, 'doubtful');
  assert.deepEqual(p.candidates.slice(0, 2).map(c => c.id).sort(), [101, 105]);
  assert.match(p.reason, /OC-101/);
});

test('gaBoardSpecOf reads "300 GSM 23x36" and "23 x 36 300gsm", and gives null for "300 GSM"', () => {
  assert.deepEqual(gaBoardSpecOf('Duplex Board 300 GSM 23x36 (Demo)'), { gsm: 300, w: 23, h: 36 });
  assert.deepEqual(gaBoardSpecOf('Board 36 x 23 300gsm'), { gsm: 300, w: 23, h: 36 }, 'the size normalised, the smaller side first');
  assert.deepEqual(gaBoardSpecOf('23 x 36 300gsm'), { gsm: 300, w: 23, h: 36 });
  assert.equal(gaBoardSpecOf('300 GSM'), null);
  assert.equal(gaBoardSpecOf('23x36'), null);
});

// Final review M8, re-graded by its effect: on the real copy Migration › Items took 7 s a load, 97% of it in the proposals, because each ERP
// item's name was split into words again for every Tally item scored against it. Its words are worked out once a run.
const SYL = ['zo', 'ra', 'mi', 'tel', 'vex', 'dor', 'pin', 'lu', 'sa', 'gen', 'tor', 'ka', 'nu', 'be', 'qui', 'fa'];
const word = i => SYL[i % 16] + SYL[(i >> 4) % 16] + SYL[(i >> 8) % 16] + SYL[(i >> 12) % 16];      // 65,536 invented words

test('an ERP item\'s name is split into words once a run, however many Tally items are scored against it (final review M8)', () => {
  let reads = 0;
  const watched = p => { const { name } = p; return Object.defineProperty({ ...p }, 'name', { enumerable: true, get() { reads += 1; return name; } }); };
  const products = Array.from({ length: 400 }, (_, i) => watched(product(1000 + i, `INV-${1000 + i}`, `${word(i)} ${word(i + 400)} ${(i % 5 + 1) * 100} mg carton (Demo)`)));
  const items = Array.from({ length: 60 }, (_, i) => item(`demo-m8-${i}`, `${word(i * 6)} ${word(i * 6 + 400)} ${((i * 6) % 5 + 1) * 100} mg (Demo)`));
  const out = gaProposeItems(items, { products, materials: [], tools: [] }, { partyCustomer });
  assert.equal(out.size, 60);
  assert.equal(out.get('demo-m8-0').grade, 'confident');
  assert.equal(out.get('demo-m8-0').best.id, 1000, 'the item named as product 1000 is proposed it');
  // 400 to split each name once, and a few for each of the five candidates an item shows (its reason, its label)
  assert.ok(reads <= 400 + 60 * 5 * 6, `the 400 names were read ${reads} times for 60 items`);
});

test('1,000 Tally items against 2,500 ERP products, no customer linked, are proposed in under 2 seconds (final review M8)', () => {
  const packs = ['10x10', '1x10', '2x15'];
  const products = Array.from({ length: 2500 }, (_, i) => product(5000 + i, `INV-${5000 + i}`,
    `${word(i)} ${word(i + 2500)} ${(i % 7 + 1) * 50} mg ${packs[i % 3]} carton (Demo)`, 900 + (i % 40)));
  const items = Array.from({ length: 1000 }, (_, i) => item(`demo-m8-scale-${i}`, `${word(i * 2)} ${word(i * 2 + 2500)} ${((i * 2) % 7 + 1) * 50} mg ${packs[(i * 2) % 3]} (Demo)`,
    { usage: { ...SOLD, parties: [{ name: 'Unlinked Pharma (Demo)', side: 'sales', lines: 2 }] } }));
  const started = performance.now();
  const out = gaProposeItems(items, { products, materials: [], tools: [] }, { partyCustomer });
  const ms = performance.now() - started;
  assert.equal(out.size, 1000);
  assert.equal(out.get('demo-m8-scale-7').best.id, 5014, 'each item finds the product named as it, among all 2,500');
  assert.ok(ms < 2000, `1,000 items against 2,500 products took ${ms.toFixed(0)} ms`);
});

test('the draft customer is the party with more lines', () => {
  const usage = { ...SOLD, parties: [{ name: 'Orchid Pharma HP (Demo)', side: 'sales', lines: 1 }, { name: 'Orchid Pharma (Demo)', side: 'sales', lines: 3 },
    { name: 'Kraft Boards (Demo)', side: 'purchase', lines: 9 }] };
  assert.deepEqual(gaDraftCustomerOf(usage, partyCustomer), { party: 'Orchid Pharma (Demo)', customer_id: ORCHID });
  const tie = { ...SOLD, parties: [{ name: 'Lotus Foods (Demo)', side: 'sales', lines: 2 }, { name: 'Beta Foods (Demo)', side: 'sales', lines: 2 }] };
  assert.deepEqual(gaDraftCustomerOf(tie, partyCustomer), { party: 'Beta Foods (Demo)', customer_id: null }, 'a tie goes to the first by name');
  assert.equal(gaDraftCustomerOf(BOUGHT, partyCustomer), null, 'nobody bought it');
});
