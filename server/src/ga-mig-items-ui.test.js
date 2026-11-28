// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 8): Migration › Items, the checking screen. Its rows and moves are
// lib/general-accounting/itemMap.js (PURE, tested here); the screen itself is held by its source, as the other screens' pins are.
//
//   cd server && node --test src/ga-mig-items-ui.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gaItemFlat, gaItemMove, gaItemNextRow, gaItemPatchChoice, gaItemTake } from '../../client/src/lib/general-accounting/itemMap.js';
import { newestAnswerGate } from '../../client/src/lib/newestAnswer.js';
import { gaMigItemCounts } from './ga-mig-items.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const SCREEN = client('components/general-accounting/intake/MigrationItems.jsx');
const MAP = client('lib/general-accounting/itemMap.js');
const USE_REPORT = client('components/general-accounting/useReport.js');

const cand = (id, source = 'product') => ({ source, id, code: `C-${id}`, name: `Item ${id} (Demo)`, score: 0.5, reason: 'words' });
const row = (key, candidates, best = null) => ({ source_key: key, name: key, proposal: { grade: best ? 'confident' : 'doubtful', decision: best ? 'match' : null,
  best, candidates } });

test('↓ walks a row\'s candidates, then the next row; Enter takes the lit candidate and lights the next row', () => {
  const view = { rows: [row('A', [cand(1), cand(2)]), row('B', [cand(3, 'material')], cand(3, 'material')), row('C', [])] };
  const flat = gaItemFlat(view);
  assert.deepEqual(flat.map(e => (e.kind === 'row' ? e.key : `${e.key}:${e.candidate.id}`)), ['A', 'A:1', 'A:2', 'B', 'B:3', 'C']);
  let at = 0;
  for (const want of [1, 2, 3, 4, 5, 5]) { at = gaItemMove(flat, at, 'Down'); assert.equal(at, want); }
  assert.equal(gaItemMove(flat, 2, 'Up'), 1);
  assert.equal(gaItemMove(flat, 0, 'Up'), 0);
  assert.deepEqual(gaItemTake(flat, 2), { source_key: 'A', decision: 'match', item_source: 'product', item_id: 2 });
  assert.equal(gaItemNextRow(flat, 2), 3, 'the next row after the one taken');
  assert.deepEqual(gaItemTake(flat, 3), { source_key: 'B', decision: 'match', item_source: 'material', item_id: 3 }, 'on a row: its best');
  assert.equal(gaItemTake(flat, 0), null, 'a doubtful row has no best to take');
  assert.equal(gaItemNextRow(flat, 5), 5, 'the last row stays lit');
  // a search's results stand in for the lit row's candidates
  const found = gaItemFlat(view, { found: { key: 'C', candidates: [cand(9, 'tool')] } });
  assert.deepEqual(found.slice(-2).map(e => (e.kind === 'row' ? e.key : `${e.key}:${e.candidate.id}`)), ['C', 'C:9']);
  assert.deepEqual([gaItemMove([], 0, 'Down'), gaItemTake([], 0)], [-1, null]);
});

// Final review M8: a saved choice goes on its row; the whole view (thousands of rows on a real book) is not read again for it.
test('a saved choice goes on its row: counted by the server\'s own rule, the order and the other rows as they were (final review M8)', () => {
  const choice = (decision, checked, target = null) => ({ decision, target, target_label: null, checked, reason: null,
    checked_by: checked ? 'Test Accountant' : null, checked_at: null });
  const rows = [
    { ...row('A', [cand(1)]), choice: null },
    { ...row('B', [cand(2)], cand(2)), choice: choice('match', false, { source: 'product', id: 2 }) },
    { ...row('C', []), proposal: { grade: 'none', decision: null, best: null, candidates: [] }, choice: choice('add', false) },
    { ...row('D', [cand(4)], cand(4)), choice: choice('match', true, { source: 'product', id: 4 }) },
  ];
  const view = { import_id: 9, rows, counts: gaMigItemCounts(rows), parties: [], erp_parties: [] };
  assert.deepEqual(view.counts, { doubtful: 1, none: 1, confident: 1, unchecked: 2, checked: 1, total: 4 });
  const saved = choice('match', true, { source: 'product', id: 1 });
  const next = gaItemPatchChoice(view, 'A', saved);
  assert.equal(next.rows[0].choice, saved);
  assert.deepEqual(next.rows.map(r => r.source_key), ['A', 'B', 'C', 'D'], 'no row moves until the view is read again');
  assert.deepEqual(next.counts, gaMigItemCounts(next.rows), 'counted as the server counts');
  assert.deepEqual(next.counts, { doubtful: 0, none: 1, confident: 1, unchecked: 2, checked: 2, total: 4 });
  assert.ok(next.rows[1] === rows[1] && next.rows[3] === rows[3], 'the other rows are the same objects');
  assert.deepEqual([view.rows[0].choice, view.counts.checked], [null, 1], 'the view it was given is not changed');
  assert.equal(next.parties, view.parties);
  assert.equal(gaItemPatchChoice(view, 'Z', saved), view, 'no row of that key: the view as it was');
  assert.equal(gaItemPatchChoice(null, 'A', saved), null);
});

test('Enter, Alt+A, Alt+L and Alt+C put the saved choice on its row without reading the view again; Ctrl+Enter reads it once (final review M8)', () => {
  const code = SCREEN.replace(/\/\/[^\n]*/g, '');
  const saveItem = code.slice(code.indexOf('const saveItem'), code.indexOf('const confirm'));
  assert.match(saveItem, /view\.patch\(data => gaItemPatchChoice\(data, body\.source_key, out\.choice\)\)/);
  assert.doesNotMatch(saveItem, /view\.reload\(/);
  const confirm = code.slice(code.indexOf('const confirm'), code.indexOf('const [confirmOpen'));
  assert.match(confirm, /out\.choices/);
  assert.match(confirm, /gaItemPatchChoice/);
  assert.match(confirm, /else view\.reload\(\)/, 'Ctrl+Enter checks every confident one: the view is read once');
});

test('useReport\'s patch puts a change on the screen as an answer does, so a read begun before it never lands over it (final review M8)', () => {
  const code = USE_REPORT.replace(/\/\/[^\n]*/g, '');
  assert.match(code, /const patch = useCallback\(/);
  const patch = code.slice(code.indexOf('const patch'));
  assert.match(patch, /gate\.current\.accept\(gate\.current\.begin\(\)\)/);
  assert.match(code, /reload: load, patch \}/);
  // the gate it takes its turn in: a read begun before the patch is refused when it lands; one begun after it lands
  const g = newestAnswerGate();
  const before = g.begin();
  assert.equal(g.accept(g.begin()), true, 'the patch');
  assert.equal(g.accept(before), false, 'the older read');
  assert.equal(g.accept(g.begin()), true, 'a read begun after the patch');
});

test('PageDown moves ten rows', () => {
  const view = { rows: Array.from({ length: 25 }, (_, i) => row(`R${i}`, i % 2 ? [cand(i)] : [])) };
  const flat = gaItemFlat(view);
  const rowAt = i => flat[i].key;
  assert.equal(rowAt(gaItemMove(flat, 0, 'PageDown')), 'R10');
  const r1Candidate = flat.findIndex(e => e.kind === 'candidate' && e.key === 'R1');
  assert.equal(rowAt(gaItemMove(flat, r1Candidate, 'PageDown')), 'R11', 'from a candidate, ten rows past its own row');
  assert.equal(rowAt(gaItemMove(flat, gaItemMove(flat, 0, 'PageDown'), 'PageDown')), 'R20');
  assert.equal(rowAt(gaItemMove(flat, flat.findIndex(e => e.key === 'R20'), 'PageDown')), 'R24');
  assert.equal(rowAt(gaItemMove(flat, flat.findIndex(e => e.key === 'R12'), 'PageUp')), 'R2');
  assert.equal(rowAt(gaItemMove(flat, flat.findIndex(e => e.key === 'R5'), 'PageUp')), 'R0');
  assert.equal(gaItemMove(flat, 7, 'Home'), 0);
  assert.equal(rowAt(gaItemMove(flat, 0, 'End')), 'R24');
});

test('MigrationItems.jsx binds Up, Down, Enter, Alt+A, Alt+L, Alt+U, Alt+C, Ctrl+Enter, Alt+1, Alt+2, Alt+3 and Esc in scope \'Migration items\'', () => {
  assert.match(SCREEN, /scope: 'Migration items'/);
  for (const k of ['Up', 'Down', 'Enter', 'Alt+A', 'Alt+L', 'Alt+U', 'Alt+C', 'Ctrl+Enter', 'Alt+1', 'Alt+2', 'Alt+3', 'Esc', 'PageDown', 'PageUp']) {
    assert.ok(SCREEN.includes(`key: '${k}'`), `binds ${k}`);
  }
  // Final review I5: a search typed from the list must never change a choice or a tab first ("cefix" fired C, "amoxy" fired A).
  for (const k of ['A', 'L', 'U', 'C', '1', '2', '3']) assert.ok(!SCREEN.includes(`key: '${k}'`), `${k} alone is a search letter, not a key`);
  assert.doesNotMatch(SCREEN.replace(/\/\/[^\n]*/g, ''), /\[aluc123\]/i, 'every bare printable key typed from the list goes to the search box');
  assert.match(SCREEN, /posted lines named the old choice; they change when the copy is rebuilt/);
});

test('it calls the five item routes, the parties route and the ERP item search', () => {
  for (const route of ['/general-accounting/migration/items?', '/general-accounting/migration/items/choice', '/general-accounting/migration/items/confirm',
    '/general-accounting/migration/additions?', '/general-accounting/migration/additions/results', '/general-accounting/migration/parties/choice',
    '/general-accounting/trade/items?']) assert.ok(SCREEN.includes(route), route);
  assert.match(SCREEN, /scope: 'all'/, 'the search reaches every ERP item');
  assert.match(SCREEN, /download: '1'/, 'the additions download');
});

test('no localStorage, no .at(, no Object.hasOwn', () => {
  for (const [name, text] of [['MigrationItems.jsx', SCREEN], ['itemMap.js', MAP]]) {
    const code = text.replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /localStorage|sessionStorage/, name);
    assert.doesNotMatch(code, /\.at\(/, name);
    assert.doesNotMatch(code, /Object\.hasOwn\b/, name);
    assert.doesNotMatch(code, /sundry (debtors|creditors)/i, name);
  }
});

test('the Migration page opens Migration › Items, and the Tally card offers the items and the check', () => {
  const page = client('pages/general-accounting/Migration.jsx');
  assert.match(page, /import MigrationItems from/);
  assert.match(page, /params\.get\('view'\) === 'items'/);
  const start = client('components/general-accounting/intake/MigrationStart.jsx');
  assert.match(start, /send\('items'\)/);
  assert.match(start, /Import the items/);
  assert.match(start, /Check the items/);
});
