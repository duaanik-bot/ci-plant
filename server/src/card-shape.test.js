// Phone / upright-iPad cards: which column titles the card (client/src/lib/cardShape.js).
// Owner, 9 Dec 2026: "the name of the product or name of the person is not there. Only the number is there."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyColumns, isNameColumn } from '../../client/src/lib/cardShape.js';

const keys = list => list.map(c => c.key);

test('a register that opens with its number is titled by the name, with the number kept above it', () => {
  const s = classifyColumns([
    { key: 'enquiry_no', label: 'No.' },
    { key: 'received', label: 'Received' },
    { key: 'customer_name', label: 'Customer' },
    { key: 'product_name', label: 'Product' },
    { key: 'quantities', label: 'Quantities' },
    { key: 'band', label: 'Status' },
    { key: 'costing_no', label: 'Costing' },
  ]);
  assert.equal(s.ref.key, 'enquiry_no');
  assert.equal(s.title.key, 'customer_name');
  assert.equal(s.subtitle.key, 'product_name');
  assert.equal(s.status.key, 'band', 'a column labelled Status wears the status chip whatever its key');
  // The key details are on the face, not behind Details.
  assert.deepEqual(keys(s.metrics), ['received', 'quantities', 'costing_no']);
  assert.deepEqual(keys(s.details), []);
});

test('figures keep their place on the face; only spare slots take plain columns', () => {
  const s = classifyColumns([
    { key: 'order_no', label: 'Order' },
    { key: 'party', label: 'Party' },
    { key: 'po_date', label: 'PO date' },
    { key: 'city', label: 'City' },
    { key: 'qty', label: 'Qty', align: 'right' },
    { key: 'value', label: 'Value', align: 'right' },
    { key: 'rate', label: 'Rate', align: 'right' },
  ], 4);
  assert.equal(s.title.key, 'party');
  assert.equal(s.ref.key, 'order_no');
  assert.equal(s.subtitle.key, 'po_date');
  assert.deepEqual(keys(s.metrics), ['qty', 'value', 'rate', 'city']);
});

test('a page that marks its columns keeps exactly that', () => {
  const s = classifyColumns([
    { key: 'code', label: 'Code', card: 'subtitle' },
    { key: 'name', label: 'Name', card: 'title' },
    { key: 'department', label: 'Department' },
    { key: 'status', label: 'Status', card: 'status' },
    { key: 'base', label: 'Current base', align: 'right', card: 'metric' },
    { key: 'bank_last4', label: 'Bank', card: 'detail' },
    { key: '_actions', label: '', card: 'actions' },
  ]);
  assert.equal(s.title.key, 'name');
  assert.equal(s.subtitle.key, 'code');
  assert.equal(s.ref, null);
  assert.deepEqual(keys(s.metrics), ['base', 'department']);
  assert.deepEqual(keys(s.details), ['bank_last4'], "a column marked 'detail' never moves to the face");
  assert.deepEqual(keys(s.actions), ['_actions']);
});

test('with no name column the card is titled as before — by the first column', () => {
  const s = classifyColumns([
    { key: 'grn_no', label: 'GRN' },
    { key: 'received_on', label: 'Received' },
    { key: 'sheets', label: 'Sheets', align: 'right' },
  ]);
  assert.equal(s.title.key, 'grn_no');
  assert.equal(s.ref, null);
  assert.equal(s.subtitle.key, 'received_on');
});

test('codes, numbers and contact details are never taken for a name', () => {
  for (const c of [
    { key: 'product_code', label: 'Product code' }, { key: 'customer_id', label: 'Customer' },
    { key: 'item_no', label: 'Item no.' }, { key: 'contact_email', label: 'Customer email' },
    { key: 'name', label: 'Name', align: 'right' }, { key: '_party', label: 'Party' },
  ]) assert.equal(isNameColumn(c), false, c.key);
  for (const c of [
    { key: 'name', label: 'Name' }, { key: 'customer_name', label: 'Customer' }, { key: 'product', label: 'Product' },
    { key: 'emp', label: 'Employee' }, { key: 'vendor', label: 'Vendor' },
  ]) assert.equal(isNameColumn(c), true, c.key);
});

test("a column marked 'ref' rides above the title, and the leading column is then left to its shape", () => {
  const s = classifyColumns([
    { key: 'received', label: 'Received' },
    { key: 'enquiry_no', label: 'No.', card: 'ref' },
    { key: 'customer_name', label: 'Customer' },
  ]);
  assert.equal(s.ref.key, 'enquiry_no');
  assert.equal(s.title.key, 'customer_name');
  assert.equal(s.subtitle.key, 'received');
});
