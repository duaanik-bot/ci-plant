// COA Register: newest COA at the top (owner, 15 Dec 2026), and the invoice column sorts by date, not by series text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { coaSortKey, dayNumber, invoiceSortKey, trailingNumber } from '../../client/src/lib/coaSort.js';

const rows = [
  { coa_no: 'CI-COA-0402', invoice_no: 'DPP/26-27/196', invoice_date: '2026-11-28', date_generated: '2026-11-28' },
  { coa_no: 'CI-COA-0526', invoice_no: 'CI/26-27/0730', invoice_date: '2026-12-14', date_generated: '2026-12-14' },
  { coa_no: 'CI-COA-0327', invoice_no: 'DPP/26-27/150', invoice_date: '2026-11-02', date_generated: '2026-11-02' },
  { coa_no: 'CI-COA-0521', invoice_no: 'CI/26-27/0729', invoice_date: '2026-12-14', date_generated: '2026-12-14' },
  { coa_no: 'CI-COA-1000', invoice_no: 'CI/26-27/0800', invoice_date: '2027-01-05', date_generated: '2027-01-05' },
  { coa_no: 'Manual', invoice_no: '', invoice_date: null, date_generated: '2026-12-01' },
];
const desc = key => [...rows].sort((a, b) => key(b) - key(a)).map(r => r.coa_no);

test('the default order is the newest COA first — by number, past 999, whatever the invoice series', () => {
  assert.deepEqual(desc(coaSortKey), ['CI-COA-1000', 'CI-COA-0526', 'CI-COA-0521', 'CI-COA-0402', 'CI-COA-0327', 'Manual']);
});

test('the invoice column sorts by invoice date, then number — a DPP invoice no longer jumps above a newer CI one', () => {
  assert.deepEqual(desc(invoiceSortKey), ['CI-COA-1000', 'CI-COA-0526', 'CI-COA-0521', 'CI-COA-0402', 'CI-COA-0327', 'Manual']);
  // same day: the higher invoice number first
  assert.ok(invoiceSortKey(rows[1]) > invoiceSortKey(rows[3]));
});

test('the helpers read what the register holds', () => {
  assert.equal(trailingNumber('CI-COA-0526'), 526);
  assert.equal(trailingNumber('DPP/26-27/196'), 196);
  assert.equal(trailingNumber(null), 0);
  assert.equal(dayNumber('2026-12-14T00:00:00.000Z'), dayNumber('2026-12-14'));
  assert.equal(dayNumber(''), 0);
  assert.ok(Number.isSafeInteger(coaSortKey({ coa_no: 'CI-COA-999999', date_generated: '2099-12-31' })));
  assert.ok(Number.isSafeInteger(invoiceSortKey({ invoice_no: 'X/999999', invoice_date: '2099-12-31' })));
});

test('the COA Register page uses them: COA No. descending by default', () => {
  const page = readFileSync(new URL('../../client/src/pages/CoaRegister.jsx', import.meta.url), 'utf8');
  assert.match(page, /defaultSort=\{\{ key: 'coa_no', dir: 'desc' \}\}/);
  assert.match(page, /key: 'coa_no'[^\n]*sortValue: coaSortKey/);
  assert.match(page, /key: 'invoice_no'[^\n]*sortValue: invoiceSortKey/);
});
