// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 16): the Migration import screens — the Tally card's four imports, an orders
// import's rows, how a voucher came in, the dry run's forms and the reconciliation's new sections. Held by their source, as the other
// screens' pins are; the figures they draw are the server's (ga-pg-tally-forms.test.js).
//
//   cd server && node --test src/ga-mig-ui.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const START = client('components/general-accounting/intake/MigrationStart.jsx');
const IMPORT = client('components/general-accounting/intake/MigrationImport.jsx');
const SERVER = readFileSync(new URL('./ga-migration.js', import.meta.url), 'utf8');
const noComments = s => s.replace(/\/\/[^\n]*/g, '');

test('the Tally card offers the four imports by what the file holds', () => {
  for (const purpose of ['masters', 'items', 'orders', 'vouchers']) assert.ok(START.includes(`send('${purpose}')`), purpose);
  assert.match(START, /Import the orders/);
  assert.match(START, /gaTallyUseOf\(/, "a Sales Order is told by its type or its type's parent (R26)");
  assert.match(START, /Masters first, then the items[^.]*then the orders[^.]*then the vouchers/i, 'the order of the imports is said');
});

test('an orders import shows its lines and pre-closures', () => {
  assert.match(IMPORT, /purpose === 'orders'/);
  for (const key of ["key: 'order_no'", "key: 'party_name'", "key: 'lines'", "key: 'preclosures'"]) assert.ok(IMPORT.includes(key), key);
  assert.match(IMPORT, /function OrderLines\(/, 'the row drawer draws its lines');
  assert.match(IMPORT, /preclosure/);
  assert.match(SERVER, /preclosures: r\.lines\.filter\(l => l\.preclosure\)\.length/, 'the list counts them');
  assert.match(IMPORT, /purpose === 'items'/, 'an items import has screens of its own too');
  assert.match(IMPORT, /details\.base_unit/, "an item row's drawer shows what Tally holds of it, not an empty drawer");
  assert.match(IMPORT, /An items import puts nothing in the books/, "its last step says what it did, not \"commit it first\" (its view has no reconciliation)");
});

test('a vouchers row shows how it came in', () => {
  assert.match(IMPORT, /Through the form/);
  assert.match(IMPORT, /Accounts only: /);
  assert.match(IMPORT, /'FORM_FALLBACK'/);
  assert.match(IMPORT, /came_as/);
  for (const code of ['BILLS_DONT_FIT', 'CASH_PARTY', 'NOTE_INVOICE_MISSING', 'NO_SUPPLIER_BILL_NO', 'TDS_TCS_LINE', 'ITEM_NO_LEDGER', 'TAX_DIFFERS', 'ACCOUNTS_DIFFER',
    'SPLIT_HEAD_MANY', 'FORM_REFUSED']) assert.ok(IMPORT.includes(code), `the fallback ${code} has words`);
  assert.match(SERVER, /came_as: r\.came_as/, 'the list carries it');
  assert.match(IMPORT, /dry\.forms/, "the dry run's forms counts");
});

test('the reconciliation draws its three new sections', () => {
  assert.match(IMPORT, /rec\.by_document/);
  assert.match(IMPORT, /rec\.by_item/);
  assert.match(IMPORT, /Pending by order line/);
  assert.match(IMPORT, /\(with /, 'the GST pair rows are said');
  const code = noComments(IMPORT);
  assert.doesNotMatch(code, /localStorage|sessionStorage/);
  assert.doesNotMatch(code, /\.at\(/);
  assert.doesNotMatch(code, /Object\.hasOwn\b/);
  assert.doesNotMatch(code, /sundry (debtors|creditors)/i);
});
