// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 5): the items import's pure rules — the copy's unchecked choices (R4),
// what an item's choice leads to (R1), the checking screen's order, and what an addition proposes from Tally's group words (calls 7, 8).
//
//   cd server && node --test src/ga-mig-items.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gaMigCategoryOf, gaMigCheckItem, gaMigItemOrder, gaMigItemTarget, gaMigProductTypeOf, gaMigSegmentOf, gaMigUncheckedChoice, gaMigUseUnchecked,
} from './ga-mig-items.js';
import { GA_ERP_MATERIAL_CATEGORIES } from './ga-trade-masters.js';

const confident = { grade: 'confident', decision: 'match', best: { source: 'product', id: 101, code: 'OC-101', name: 'Amoxy 500 carton' }, reason: 'the same code OC-101' };
const doubtful = { grade: 'doubtful', decision: null, best: { source: 'product', id: 103 }, reason: 'not sure: words in common: para' };
const none = { grade: 'none', decision: null, best: null, reason: 'nothing close among 7 products' };
const service = { grade: 'confident', decision: 'ledger_lines', best: null, candidates: [], reason: 'a service in Tally' };

test('the unchecked rule: a confident match is match, a service ledger lines, the rest add', () => {
  assert.deepEqual(gaMigUncheckedChoice(confident), { decision: 'match', target: { source: 'product', id: 101 }, reason: 'the same code OC-101' });
  assert.deepEqual(gaMigUncheckedChoice(service), { decision: 'ledger_lines', target: null, reason: 'a service in Tally' });
  assert.deepEqual(gaMigUncheckedChoice(doubtful), { decision: 'add', target: null, reason: 'doubtful, so added: not sure: words in common: para' });
  assert.deepEqual(gaMigUncheckedChoice(none), { decision: 'add', target: null, reason: 'nothing close among 7 products' });
  assert.ok(gaMigUncheckedChoice({ ...none, reason: 'x'.repeat(400) }).reason.length <= 300, 'a reason fits its column');
});

test('a choice leads to its target only when it is checked, or the copy uses unchecked ones (R1)', () => {
  const match = { decision: 'match', target: { source: 'product', id: 101 }, checked: true };
  assert.deepEqual(gaMigItemTarget(match, { useUnchecked: false }), { source: 'product', id: 101 });
  assert.equal(gaMigItemTarget({ ...match, checked: false }, { useUnchecked: false }), null, 'an unchecked choice is undecided');
  assert.deepEqual(gaMigItemTarget({ ...match, checked: false }, { useUnchecked: true }), { source: 'product', id: 101 });
  assert.equal(gaMigItemTarget({ decision: 'add', target: null, checked: true }, { useUnchecked: true }), null, 'an add before its result comes back');
  assert.deepEqual(gaMigItemTarget({ decision: 'add', target: { source: 'material', id: 9 }, checked: false }, { useUnchecked: true }), { source: 'material', id: 9 });
  assert.equal(gaMigItemTarget({ decision: 'ledger_lines', target: null, checked: false }, { useUnchecked: false }), 'ledger_lines');
  assert.equal(gaMigItemTarget(null, { useUnchecked: true }), null);
  const saved = process.env.GA_MIG_UNCHECKED;
  try {
    delete process.env.GA_MIG_UNCHECKED;
    assert.equal(gaMigUseUnchecked(), false);
    process.env.GA_MIG_UNCHECKED = 'yes';
    assert.equal(gaMigUseUnchecked(), false, 'only the word "use" turns it on');
    process.env.GA_MIG_UNCHECKED = 'use';
    assert.equal(gaMigUseUnchecked(), true);
  } finally {
    if (saved === undefined) delete process.env.GA_MIG_UNCHECKED; else process.env.GA_MIG_UNCHECKED = saved;
  }
});

test('the view\'s order: unchecked doubtful, none, confident, then checked, most lines first', () => {
  const row = (name, grade, used, choice = null) => ({ name, used, proposal: { grade }, choice });
  const rows = [
    row('checked A', 'doubtful', 50, { checked: true }), row('confident A', 'confident', 9), row('none A', 'none', 2), row('doubtful A', 'doubtful', 3),
    row('doubtful B', 'doubtful', 7, { checked: false }), row('none B', 'none', 8), row('confident B', 'confident', 1, { checked: false }),
    row('checked B', 'none', 60, { checked: true }),
  ];
  assert.deepEqual(gaMigItemOrder(rows).map(r => r.name),
    ['doubtful B', 'doubtful A', 'none B', 'none A', 'confident A', 'confident B', 'checked B', 'checked A']);
});

test('an addition\'s segment, product type and category come from the Tally group\'s words', () => {
  assert.equal(gaMigSegmentOf(['FMCG Debtors (Demo)', 'Sundry Debtors']), 'fmcg');
  assert.equal(gaMigSegmentOf(['Sundry Debtors']), 'pharma', 'pharma unless a group says FMCG (call 7)');
  for (const [group, type] of [['Labels (Demo)', 'label'], ['Shipper Labels (Demo)', 'shipper_label'], ['Leaflets (Demo)', 'leaflet'],
    ['Finished Goods (Demo)', 'carton'], ['', 'carton']]) assert.equal(gaMigProductTypeOf(group), type, group);
  for (const [group, category] of [['Boards (Demo)', 'board'], ['Inks (Demo)', 'ink'], ['Foils (Demo)', 'foil'], ['Adhesives (Demo)', 'adhesive'],
    ['Lamination Film (Demo)', 'laminate'], ['Trading Goods (Demo)', 'trading'], ['Spares (Demo)', 'other']]) assert.equal(gaMigCategoryOf(group), category, group);
});

test('the material categories include trading', () => {
  assert.ok(GA_ERP_MATERIAL_CATEGORIES.includes('trading'));
});

test('an items row checked: no name, the same GUID twice, an unknown unit or parent', () => {
  const rows = [
    { id: 1, kind: 'stock_group', source_key: 'g1', name: 'Finished Goods (Demo)', parent_name: null, details: {} },
    { id: 2, kind: 'unit', source_key: 'u1', name: 'NOS', parent_name: null, details: {} },
    { id: 3, kind: 'stock_item', source_key: 'i1', name: 'Carton (Demo)', parent_name: 'Finished Goods (Demo)', details: { base_unit: 'NOS' } },
    { id: 4, kind: 'stock_item', source_key: 'i1', name: 'Carton again (Demo)', parent_name: 'Finished Goods (Demo)', details: { base_unit: 'NOS' } },
    { id: 5, kind: 'stock_item', source_key: 'i2', name: 'Odd (Demo)', parent_name: 'Elsewhere (Demo)', details: { base_unit: 'BOX', file_notes: ['A note.'] } },
    { id: 6, kind: 'stock_item', source_key: 'row:6', name: null, parent_name: null, details: {} },
  ];
  const check = id => gaMigCheckItem(rows.find(r => r.id === id), { rows });
  assert.deepEqual(check(3), { status: 'ok', problems: [] });
  assert.deepEqual([check(4).status, check(4).problems.map(p => p.code)], ['error', ['DUP_IN_FILE']]);
  const odd = check(5);
  assert.deepEqual([odd.status, odd.problems.map(p => [p.level, p.code])], ['ok', [['warning', 'FILE_NOTE'], ['warning', 'UNIT_UNKNOWN'], ['warning', 'PARENT_UNKNOWN']]]);
  assert.deepEqual([check(6).status, check(6).problems.map(p => p.code)], ['error', ['NO_NAME']]);
  assert.equal(gaMigCheckItem(rows[2], { rows, skips: { 3: 'skip' } }).status, 'skipped');
});
