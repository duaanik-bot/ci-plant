// The document inbox's pure half (design 2026-11-20 §8.8): the reading of a bill (lib/general-accounting/intake.js) on the text of the
// sample invoice (docs/ga-samples/demo-purchase-invoice.pdf, read by pdf.js as the browser reads it) and on typed samples, and the
// server's own pieces: the review form, checked, and the purchase bill or receipt form it becomes for the receivables slice's builder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  GA_INTAKE_FIELD_KEYS, gaIntakeAmountsIn, gaIntakeConfidence, gaIntakeConfidenceBand, gaIntakeDateIn, gaIntakeFormFrom, gaIntakeGstinOk, gaIntakeGstinsIn,
  gaIntakeInvoiceKey, gaIntakeLinesFromWords, gaIntakePagesFromText, gaIntakePartyOf, gaIntakeRead,
} from '../../client/src/lib/general-accounting/intake.js';
import { GA_IN_STATES, gaGstinCheckChar, gaGstinProblem } from './ga-tax-in.js';
import { gaIntakeArapForm, gaIntakeCleanReview, gaIntakePdfLines } from './ga-intake.js';

const PDF = fs.readFileSync(new URL('../../docs/ga-samples/demo-purchase-invoice.pdf', import.meta.url));
const value = (read, key) => read.fields[key]?.value ?? null;

test('the sample invoice, read as the browser reads it: every field, each with its source line and a high confidence', async () => {
  const { pages, count } = await gaIntakePdfLines(PDF);
  assert.equal(count, 1);
  assert.equal(pages[0].lines[0].text, 'TAX INVOICE');
  const read = gaIntakeRead(pages, { states: GA_IN_STATES });
  assert.deepEqual(read.warnings, []);
  assert.deepEqual(Object.fromEntries(GA_INTAKE_FIELD_KEYS.map(k => [k, value(read, k)])), {
    party_name: 'Greyleaf Boards Pvt Ltd (Demo)', party_gstin: '06AABCG4321T1ZC', invoice_no: 'GBP/26-27/0415', invoice_date: '2026-11-19',
    due_date: null, taxable_paise: 12500000, cgst_paise: null, sgst_paise: null, igst_paise: 2250000, total_paise: 14750000, hsn: '4810',
    gst_rate: 18, place_of_supply: '03',
  });
  for (const key of ['party_gstin', 'invoice_no', 'invoice_date', 'taxable_paise', 'igst_paise', 'total_paise', 'gst_rate']) {
    assert.ok(read.fields[key].confidence >= 0.9, `${key} ${read.fields[key].confidence}`);
  }
  assert.equal(read.fields.party_gstin.snippet, 'GSTIN: 06AABCG4321T1ZC State: Haryana (06)');
  assert.equal(read.fields.party_gstin.page, 1);
  assert.equal(read.fields.hsn.how, 'the HSN column');
  assert.equal(gaIntakeConfidenceBand(read.fields.hsn.confidence), 'high');
  assert.ok(gaIntakeConfidence(read.fields) > 0.85);
});

test('the buyer\'s GSTIN is never the party\'s: the book\'s own is left out, and so is one in the "Bill To" block', () => {
  const text = [
    'TAX INVOICE', 'Inkwell Colours (Demo)', '12, Demo Lane, Ludhiana 141001', 'GSTIN 03AAIFI1357L1Z' + gaGstinCheckChar('03AAIFI1357L1Z'),
    'Invoice No. IC/77  Dated 05-01-2027', 'Bill To: Demo Cartons Co (Demo)', 'GSTIN: 03AAAFD9999K1ZW',
    'Printing ink (Demo)  3215  10 kg  1,000.00', 'Sub Total 1,000.00', 'CGST @ 9% 90.00', 'SGST @ 9% 90.00', 'Grand Total 1,180.00',
  ].join('\n');
  const read = gaIntakeRead(gaIntakePagesFromText(text), { ownGstins: ['03AAAFD9999K1ZW'] });
  assert.equal(value(read, 'party_gstin'), `03AAIFI1357L1Z${gaGstinCheckChar('03AAIFI1357L1Z')}`);
  assert.equal(value(read, 'party_name'), 'Inkwell Colours (Demo)');
  assert.deepEqual([value(read, 'invoice_no'), value(read, 'invoice_date')], ['IC/77', '2027-01-05']);
  assert.deepEqual([value(read, 'taxable_paise'), value(read, 'cgst_paise'), value(read, 'sgst_paise'), value(read, 'total_paise'), value(read, 'gst_rate')],
    [100000, 9000, 9000, 118000, 18]);
  assert.equal(value(read, 'place_of_supply'), '03', "the buyer's state, from its GSTIN, when the document names no place of supply");
  assert.deepEqual(read.warnings, []);
});

test('a scan\'s misreading: an O for a 0 in a GSTIN is mended, at a lower confidence; figures that do not add up are said', () => {
  const good = '06AABCG4321T1ZC';
  const misread = good.replace('0', 'O');
  const found = gaIntakeGstinsIn(`GSTIN: ${misread}`);
  assert.deepEqual(found, [{ gstin: good, mended: true }]);
  const read = gaIntakeRead(gaIntakePagesFromText(`Greyleaf Boards Pvt Ltd (Demo)\nGSTIN: ${misread}\nTaxable Value 100.00\nIGST 18% 18.00\nTotal 200.00`));
  assert.equal(value(read, 'party_gstin'), good);
  assert.ok(read.fields.party_gstin.confidence <= 0.6);
  assert.match(read.warnings.join(' '), /Taxable value plus tax is 118 and the total reads 200/);
});

test('GSTINs: the browser\'s check agrees with the server\'s on every sample and on mistakes', () => {
  const samples = fs.readFileSync(new URL('../../docs/ga-samples/demo-gstins.txt', import.meta.url), 'utf8').match(/[0-9]{2}[A-Z0-9]{13}/g);
  assert.equal(samples.length, 4);
  for (const g of [...samples, '03AAAFD9999K1ZW', '06AABCG4321T1ZD', '99AABCG4321T1ZC', '06AABCG4321T1Z', 'hello']) {
    assert.equal(gaIntakeGstinOk(g), gaGstinProblem(g) === null, g);
  }
});

test('figures and dates as invoices write them', () => {
  assert.deepEqual(gaIntakeAmountsIn('IGST @ 18% 22,500.00').map(a => [a.paise, a.percent]), [[1800, true], [2250000, false]]);
  assert.deepEqual(gaIntakeAmountsIn('Total ₹ 1,47,500.00 on 19/11/2026').map(a => a.paise), [14750000]);
  assert.deepEqual(gaIntakeAmountsIn('Western 125,000.50').map(a => a.paise), [12500050]);
  assert.deepEqual(['Invoice Date: 19/11/2026', 'dated 5-Jan-27', '19 November 2026', 'Nov 19, 2026', '2026-11-19', '31/02/2026', 'no date'].map(gaIntakeDateIn),
    ['2026-11-19', '2027-01-05', '2026-11-19', '2026-11-19', '2026-11-19', null, null]);
  assert.equal(gaIntakeInvoiceKey(' gbp/26-27/ 0415 '), 'GBP/26-27/0415');
});

test('OCR words become lines by their height, left to right', () => {
  const { lines } = gaIntakeLinesFromWords([
    { text: 'Total', x0: 300, y0: 500, x1: 340, y1: 515 }, { text: 'Invoice', x0: 10, y0: 100, x1: 60, y1: 114 },
    { text: '1,180.00', x0: 400, y0: 502, x1: 460, y1: 516 }, { text: 'No:', x0: 65, y0: 101, x1: 85, y1: 115 },
  ], 2);
  assert.deepEqual(lines.map(l => l.text), ['Invoice No:', 'Total 1,180.00']);
});

test('the review form a reading fills: the party found by its GSTIN among the book\'s parties, the bill number, the total', () => {
  const read = gaIntakeRead(gaIntakePagesFromText('Greyleaf Boards Pvt Ltd (Demo)\nGSTIN: 06AABCG4321T1ZC\nInvoice No: G/9 Invoice Date: 04-01-2027\nTaxable Value 1,000.00\nIGST @ 18% 180.00\nInvoice Total 1,180.00'));
  const parties = [{ id: 7, name: 'Greyleaf Boards Pvt Ltd (Demo)', gstin: '06AABCG4321T1ZC' }, { id: 8, name: 'Other (Demo)', gstin: null }];
  assert.deepEqual(gaIntakePartyOf(read.fields, parties), { ledger_id: 7, how: 'gstin' });
  assert.deepEqual(gaIntakePartyOf({ party_name: { value: 'other (demo).' } }, parties), { ledger_id: 8, how: 'name' });
  const form = gaIntakeFormFrom(read.fields, { parties, today: '2027-01-10', lastLedgerOf: id => (id === 7 ? 31 : null) });
  assert.deepEqual([form.party_ledger_id, form.bill_no, form.bill_date, form.date, form.taxable_paise, form.total_paise, form.gst_rate, form.ledger_id],
    [7, 'G/9', '2027-01-04', '2027-01-04', 100000, 118000, 18, 31]);
  assert.equal(form.narration, 'Bill G/9 from Greyleaf Boards Pvt Ltd (Demo)');
  const receipt = gaIntakeFormFrom({ total_paise: { value: 5000 } }, { kind: 'receipt', today: '2027-01-10' });
  assert.deepEqual([receipt.amount_paise, receipt.taxable_paise, receipt.date], [5000, null, '2027-01-10']);
});

test('the reviewed values, checked, and the receivables slice\'s purchase bill and receipt forms they become', () => {
  const review = gaIntakeCleanReview({
    kind: 'purchase', party_ledger_id: 7, date: '2027-01-04', bill_no: 'G/9', bill_date: '2027-01-04', ledger_id: '31', hsn_sac: '48 10',
    taxable_paise: 100000, gst_rate: 18, rate_confirmed: true, total_paise: 118000, party_gstin: '06aabcg4321t1zc',
  });
  assert.deepEqual([review.hsn_sac, review.ledger_id, review.party_gstin, review.itc, review.round_off], ['4810', 31, '06AABCG4321T1ZC', 'eligible', true]);
  const form = gaIntakeArapForm(review);
  assert.deepEqual([form.reference, form.bill_ref, form.bill_date, form.lines[0].amount_paise, form.lines[0].gst_rate, form.lines[0].rate_confirmed, form.tds.apply],
    ['G/9', 'G/9', '2027-01-04', 100000, 18, true, false], "the supplier's invoice number is the reference and the party line's bill ref");
  const receipt = gaIntakeArapForm(gaIntakeCleanReview({ kind: 'receipt', party_ledger_id: 5, bank_ledger_id: 6, amount_paise: 6000000, date: '2027-01-15', bill_no: 'S/1' }), { billId: 44 });
  assert.deepEqual(receipt.settlement, { mode: 'pick', bills: [{ bill_id: 44, amount_paise: 6000000 }] });
  assert.deepEqual(gaIntakeArapForm(gaIntakeCleanReview({ kind: 'receipt', amount_paise: 1 })).settlement, { mode: 'on_account' });
  assert.throws(() => gaIntakeCleanReview({ kind: 'sales' }), /purchase bill \(purchase\), an expense bill \(expense\) or a receipt/);
  assert.throws(() => gaIntakeCleanReview({ kind: 'purchase', hsn_sac: '12x' }), /2 to 8 digits/);
  assert.throws(() => gaIntakeCleanReview({ kind: 'purchase', taxable_paise: 1.5 }), e => e.body.code === 'GA_BAD_AMOUNT');
});
