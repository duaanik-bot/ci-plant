// Global search — the header box on every page (routes/search.js on the server,
// lib/globalSearch.js + components/GlobalSearch.jsx in the client).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GROUPS, groupsFor, likeOf, sqlFor, wordsOf } from './routes/search.js';
import { matchPages, pageOf, pagesFor, recordVisit, suggestionsFor } from '../../client/src/lib/globalSearch.js';
import { MODULES } from '../../client/src/modules.js';

test('search words: trimmed, split on any space, capped', () => {
  assert.deepEqual(wordsOf('  CI-JC  0002 '), ['CI-JC', '0002']);
  assert.deepEqual(wordsOf(''), []);
  assert.deepEqual(wordsOf(null), []);
  assert.equal(wordsOf('a b c d e f g').length, 5);
});

test('a typed % or _ is a literal, never a wildcard', () => {
  assert.equal(likeOf('50%'), '%50\\%%');
  assert.equal(likeOf('a_b'), '%a\\_b%');
  assert.equal(likeOf('x\\y'), '%x\\\\y%');
});

test('every group asks for every word, and the limit last', () => {
  for (const g of GROUPS) {
    const sql = sqlFor(g, 3);
    assert.equal((sql.match(/ILIKE \$\d/g) || []).length, 3, g.key);
    assert.match(sql, /LIMIT \$4$/, g.key);
    assert.doesNotMatch(sql, /\$\{|undefined/, g.key);
  }
});

test('every group is gated by a real module key', () => {
  const keys = new Set(MODULES.map(m => m.key));
  for (const g of GROUPS) assert.ok(keys.has(g.module), `${g.key} → ${g.module}`);
});

test('search obeys module ticks: a login sees only its modules’ records', () => {
  assert.equal(groupsFor({ role: 'admin', modules: null }).length, GROUPS.length);
  const press = groupsFor({ role: 'production', modules: ['floor'] });
  assert.deepEqual(press.map(g => g.key), []);
  const sales = groupsFor({ role: 'planner', modules: ['orders', 'dispatch_invoice'] }).map(g => g.key);
  assert.ok(sales.includes('order') && sales.includes('invoice'));
  assert.ok(!sales.includes('product') && !sales.includes('purchase_order'));
  // Costing is tick-only: an unrestricted login does not get enquiries.
  assert.ok(!groupsFor({ role: 'planner', modules: null }).some(g => g.key === 'enquiry'));
  // A customer's own Fluence login searches nothing of the plant.
  assert.deepEqual(groupsFor({ role: 'planner', modules: ['fluence'] }), []);
  assert.deepEqual(groupsFor(null), []);
});

test('record links land on routes the app really has', () => {
  const app = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  for (const g of GROUPS) {
    const link = g.link({ id: 7, title: 'X-1', meta: 'plate' });
    const path = link.split('?')[0];
    const route = path.replace(/\/7$/, '/:id');
    assert.ok(app.includes(`path="${route}"`) || app.includes(`path="${path}"`), `${g.key} → ${link}`);
  }
});

const PAGES = pagesFor({
  groups: [
    { group: 'Sales', items: [{ label: 'Sales Orders', to: '/orders' }, { label: 'Costing', to: '/costing' }] },
    { group: 'Supply', items: [{ label: 'Dispatch & Invoice', to: '/dispatch-invoice' }, { label: 'Warehouse', to: '/inventory' }] },
    { group: 'Admin', items: [{ label: 'Masters', to: '/masters' }] },
    { group: 'Plant Floor', items: [{ label: 'Live Floor', floor: true }] },
  ],
  floor: [{ label: 'Printing', path: '/floor/printing' }],
  isAdmin: false,
});

test('pages: the menu plus its tabs, no admin-only tab for a non-admin', () => {
  const tos = PAGES.map(p => p.to);
  assert.ok(tos.includes('/orders'));
  assert.ok(tos.includes('/dispatch-invoice?tab=invoices'));
  assert.ok(tos.includes('/masters?tab=customers'));
  assert.ok(tos.includes('/floor/printing'));
  assert.ok(!tos.includes('/masters?tab=users'));
  assert.ok(pagesFor({ groups: [{ group: 'Admin', items: [{ label: 'Masters', to: '/masters' }] }], isAdmin: true })
    .some(p => p.to === '/masters?tab=users'));
});

test('pages: found by name, by the floor’s own words, best first', () => {
  assert.equal(matchPages(PAGES, 'sales')[0].to, '/orders');
  assert.ok(matchPages(PAGES, 'challan').some(p => p.to.startsWith('/dispatch-invoice')));
  assert.ok(matchPages(PAGES, 'stock').some(p => p.to === '/inventory'));
  assert.equal(matchPages(PAGES, 'invoices')[0].to, '/dispatch-invoice?tab=invoices');
  assert.deepEqual(matchPages(PAGES, ''), []);
  assert.deepEqual(matchPages(PAGES, 'zzzz'), []);
});

test('a URL is counted against its page', () => {
  assert.equal(pageOf(PAGES, '/orders', '?order=5').to, '/orders');
  assert.equal(pageOf(PAGES, '/dispatch-invoice', '?tab=fg').to, '/dispatch-invoice?tab=fg');
  assert.equal(pageOf(PAGES, '/floor/printing', '').to, '/floor/printing');
  assert.equal(pageOf(PAGES, '/nowhere', ''), null);
});

test('most used and recently opened', () => {
  let v = {};
  v = recordVisit(v, '/orders', 1);
  v = recordVisit(v, '/orders', 2);
  v = recordVisit(v, '/inventory', 3);
  v = recordVisit(v, '/costing', 9);
  const { mostUsed, recently } = suggestionsFor(PAGES, v, { most: 2, recent: 2 });
  assert.deepEqual(mostUsed.map(p => p.to), ['/orders', '/costing']);
  assert.deepEqual(recently.map(p => p.to), ['/inventory']);
  // Nothing opened yet: the login's own menu, from the top.
  assert.equal(suggestionsFor(PAGES, {}).mostUsed[0].to, '/orders');
  // The map stays small.
  let big = {};
  for (let i = 0; i < 80; i += 1) big = recordVisit(big, `/p${i}`, i);
  assert.equal(Object.keys(big).length, 60);
  assert.ok(big['/p79'] && !big['/p0']);
});
