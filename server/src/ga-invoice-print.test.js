// General Accounting — its own invoicing: the printed tax invoice's model (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md
// §8.14; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 22). Pure: client/src/lib/general-accounting/invoice-print.js takes
// the entry's view (GET /general-accounting/arap/entries/:id) and gives what the A4 page draws. Every party, item and figure is invented.
//
//   cd server && node --test src/ga-invoice-print.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GA_INVOICE_COPIES, gaInvoicePrintModel } from '../../client/src/lib/general-accounting/invoice-print.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');

// A posted interstate sale: 2,000 cartons at ₹5 (5%) and 10 kg of trays at ₹100 (18%), IGST, to a party in another state.
const BILL_TO = { name: 'Demo Pharma Ltd (Demo)', line1: 'Plot 4, Demo Area', line2: null, place: 'Baddi', pin: '173205', state_code: '02', gstin: '02AAACD1234E1ZQ' };
const sale = (over = {}) => ({
  voucher: { id: 7, number: 'DEMO/26-27/0012', voucher_type: 'sales', voucher_date: '2026-07-14', status: 'posted', party_ledger_id: 3, total_paise: 1168000,
    reference: null, ...over.voucher },
  lines: [
    { line_no: 1, ledger_id: 3, ledger_name: 'Demo Pharma Ltd (Demo)', debit_paise: 1168000, credit_paise: 0, narration: null },
    { line_no: 2, ledger_id: 11, ledger_name: 'Sales 5% (Demo)', debit_paise: 0, credit_paise: 1000000, narration: null },
    { line_no: 3, ledger_id: 12, ledger_name: 'Sales 18% (Demo)', debit_paise: 0, credit_paise: 100000, narration: null },
    { line_no: 4, ledger_id: 20, ledger_name: 'Output IGST (Demo)', debit_paise: 0, credit_paise: 68000, narration: null },
  ],
  taxes: [
    { tax_kind: 'gst', line_no: 2, hsn_sac: '48192020', taxable_value_paise: 1000000, rate: 5, igst_paise: 50000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0,
      place_of_supply: '02', supply_type: 'taxable', reverse_charge: false },
    { tax_kind: 'gst', line_no: 3, hsn_sac: '39231090', taxable_value_paise: 100000, rate: 18, igst_paise: 18000, cgst_paise: 0, sgst_paise: 0, cess_paise: 0,
      place_of_supply: '02', supply_type: 'taxable', reverse_charge: false },
  ],
  form: { kind: 'sales_invoice', form: { lines: [] }, against_voucher_id: null, own: true },
  party: { id: 3, name: 'Demo Pharma Ltd (Demo)', gstin: '02AAACD1234E1ZQ', state_code: '02' },
  letterhead: { name: 'Demo Books Pvt Ltd (Demo)', book_name: 'Demo Books', address: 'Unit 1, Demo Estate', city: 'Mohali', state: 'Punjab', state_code: '03',
    gstin: '03AAACB9999K1ZT', pan: 'AAACB9999K', bank: null, bank_details_printed: 'Demo Bank (Demo), Demo Branch\nA/c 000000001234 · IFSC DEMO0000123',
    terms: null, declaration: null },
  rows: {
    lines: [
      { line_no: 1, voucher_line_no: 2, kind: 'item', ledger_id: 11, item_name: 'Carton DP-110 (Demo)', party_item_code: 'DP-110', description: 'Printed carton, four colours',
        hsn_sac: '48192020', qty: 2000, unit: 'NOS', uqc: 'NOS', rate: 5, taxable_paise: 1000000, gst_rate: 5, packages: '10 boxes' },
      { line_no: 2, voucher_line_no: 3, kind: 'item', ledger_id: 12, item_name: 'Demo Tray (Demo)', party_item_code: null, description: null, hsn_sac: '39231090',
        qty: 10, unit: 'KGS', uqc: 'KGS', rate: 100, taxable_paise: 100000, gst_rate: 18, packages: null },
    ],
    effective: { bill_to: BILL_TO, ship_to: null, payment_terms: '30 days', dispatched_through: 'Demo Roadways (Demo)', vehicle_no: 'PB10AB1234', lr_no: 'LR-55',
      lr_date: '2026-07-14', destination: 'Baddi' },
  },
  states: { '02': 'Himachal Pradesh', '03': 'Punjab' },
  einvoice: null, ewaybill: null, orders: [], against_doc: null,
  ...over.view,
});
const box = (model, label) => model.boxes.flat().find(b => b.label === label)?.value ?? null;

test('three copies, three labels', () => {
  assert.deepEqual(GA_INVOICE_COPIES, ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER', 'TRIPLICATE FOR SUPPLIER']);
  const models = GA_INVOICE_COPIES.map(copy => gaInvoicePrintModel(sale(), { copy }));
  assert.deepEqual(models.map(m => [m.title, m.copy_label]), GA_INVOICE_COPIES.map(c => ['TAX INVOICE', c]));
  assert.deepEqual(models.map(m => m.number), ['DEMO/26-27/0012', 'DEMO/26-27/0012', 'DEMO/26-27/0012']);
  assert.throws(() => gaInvoicePrintModel(sale(), { copy: 'QUADRUPLICATE' }), /copy/);
});

test('a draft has no number and the draft line', () => {
  const m = gaInvoicePrintModel(sale({ voucher: { status: 'draft', number: null } }), { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual([m.draft, m.number, box(m, 'Invoice No.')], ['DRAFT: not a tax invoice', null, '']);
  const posted = gaInvoicePrintModel(sale(), { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual([posted.draft, box(posted, 'Invoice No.')], [null, 'DEMO/26-27/0012']);
});

test('a reversed invoice prints as cancelled, naming its reversal', () => {
  const m = gaInvoicePrintModel(sale({ voucher: { reversed_by_id: 9, reversed_by_number: 'DEMO/JV/0004' } }), { copy: GA_INVOICE_COPIES[0] });
  assert.equal(m.cancelled, 'CANCELLED: reversed by DEMO/JV/0004');
  assert.equal(gaInvoicePrintModel(sale(), { copy: GA_INVOICE_COPIES[0] }).cancelled, null);
});

test('the HSN summary of a 5% and an 18% line, interstate', () => {
  const m = gaInvoicePrintModel(sale(), { copy: GA_INVOICE_COPIES[0] });
  assert.equal(m.hsn_summary.interstate, true);
  assert.deepEqual(m.hsn_summary.rows.map(r => [r.hsn_sac, r.rate, r.taxable_paise, r.igst_paise, r.cgst_paise, r.sgst_paise, r.tax_paise]), [
    ['48192020', 5, 1000000, 50000, 0, 0, 50000],
    ['39231090', 18, 100000, 18000, 0, 0, 18000],
  ]);
  assert.deepEqual([m.hsn_summary.total.taxable_paise, m.hsn_summary.total.tax_paise], [1100000, 68000]);
  assert.deepEqual([m.totals.taxable_paise, m.totals.igst_paise, m.totals.cgst_paise, m.totals.total_paise], [1100000, 68000, 0, 1168000]);
  assert.deepEqual(m.items.map(i => [i.sl, i.name, i.sub, i.hsn_sac, i.qty, i.unit, i.rate, i.amount_paise]), [
    [1, 'Carton DP-110 (Demo) · DP-110', 'Printed carton, four colours · 10 boxes', '48192020', '2000', 'NOS', '5.00', 1000000],
    [2, 'Demo Tray (Demo)', '', '39231090', '10', 'KGS', '100.00', 100000],
  ]);
  // the buyer is the bill-to, and the consignee the bill-to as well when nothing ships elsewhere
  assert.deepEqual([m.buyer.name, m.buyer.gstin, m.buyer.state, m.consignee.name], ['Demo Pharma Ltd (Demo)', '02AAACD1234E1ZQ', 'Himachal Pradesh (02)', 'Demo Pharma Ltd (Demo)']);
  assert.deepEqual([box(m, 'Dispatched through'), box(m, 'Motor Vehicle No.'), box(m, 'LR/RR No. & date')], ['Demo Roadways (Demo)', 'PB10AB1234', 'LR-55 dt. 14 Jul 2026']);
  assert.equal(m.bank, 'Demo Bank (Demo), Demo Branch\nA/c 000000001234 · IFSC DEMO0000123');
  // within the state the summary splits central and state tax
  const intra = sale();
  intra.taxes = intra.taxes.map(t => ({ ...t, igst_paise: 0, cgst_paise: t.igst_paise / 2, sgst_paise: t.igst_paise / 2, place_of_supply: '03' }));
  const mi = gaInvoicePrintModel(intra, { copy: GA_INVOICE_COPIES[0] });
  assert.equal(mi.hsn_summary.interstate, false);
  assert.deepEqual(mi.hsn_summary.rows.map(r => [r.cgst_paise, r.sgst_paise, r.tax_paise]), [[25000, 25000, 50000], [9000, 9000, 18000]]);
});

test("final review I7: the buyer's GSTIN printed is the one the tax rows carry, when the bill-to has none of its own", () => {
  const v = sale();
  v.rows = { ...v.rows, effective: { ...v.rows.effective, bill_to: { ...BILL_TO, gstin: null } } };
  v.taxes = v.taxes.map(t => ({ ...t, party_gstin: '02AAACD1234E1ZQ' }));
  const m = gaInvoicePrintModel(v, { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual([m.buyer.gstin, m.consignee.gstin], ['02AAACD1234E1ZQ', '02AAACD1234E1ZQ']);
  const b2c = sale();
  b2c.rows = { ...b2c.rows, effective: { ...b2c.rows.effective, bill_to: { ...BILL_TO, gstin: null } } };
  b2c.taxes = b2c.taxes.map(t => ({ ...t, party_gstin: null }));
  assert.equal(gaInvoicePrintModel(b2c, { copy: GA_INVOICE_COPIES[0] }).buyer.gstin, null, 'an unregistered buyer prints none');
});

test('several orders each listed with their dates', () => {
  const m = gaInvoicePrintModel(sale({ view: { orders: [{ order_no: 'PO-77', order_date: '2026-06-02' }, { order_no: 'PO-81', order_date: '2026-06-20' }] } }),
    { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual(m.boxes.flat().filter(b => b.label === "Buyer's Order No." || b.label === 'Dated').map(b => b.value).slice(1),
    ['PO-77\nPO-81', '02 Jun 2026\n20 Jun 2026']);
});

test('a credit note names its original invoice', () => {
  const note = sale({ voucher: { voucher_type: 'credit_note', number: 'DEMO/CN/26-27/0003' }, view: { against_doc: { number: 'DEMO/26-27/0012', date: '2026-07-14' } } });
  const m = gaInvoicePrintModel(note, { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual([m.title, box(m, 'Note No.'), box(m, 'Original Invoice No.')], ['CREDIT NOTE', 'DEMO/CN/26-27/0003', 'DEMO/26-27/0012']);
  assert.equal(m.boxes.flat().filter(b => b.label === 'Dated')[1].value, '14 Jul 2026', "the original invoice's date");
  assert.equal(gaInvoicePrintModel(sale({ voucher: { voucher_type: 'debit_note' } }), { copy: GA_INVOICE_COPIES[0] }).title, 'DEBIT NOTE');
});

test('amounts in words', () => {
  const m = gaInvoicePrintModel(sale(), { copy: GA_INVOICE_COPIES[0] });
  assert.equal(m.words, 'Rupees Eleven Thousand Six Hundred Eighty Only');
  assert.equal(m.tax_words, 'Rupees Six Hundred Eighty Only');
  const paise = sale({ voucher: { total_paise: 1168050 } });
  paise.lines[0] = { ...paise.lines[0], debit_paise: 1168050 };
  assert.equal(gaInvoicePrintModel(paise, { copy: GA_INVOICE_COPIES[0] }).words, 'Rupees Eleven Thousand Six Hundred Eighty and Fifty Paise Only');
  assert.deepEqual(gaInvoicePrintModel(sale(), { copy: GA_INVOICE_COPIES[0] }).signatory, ['for Demo Books Pvt Ltd (Demo)', 'Authorised Signatory']);
});

test('the print lazy-loads the QR library', () => {
  const qr = client('lib/general-accounting/invoice-qr.js');
  assert.match(qr, /import\('qrcode-generator'\)/);
  for (const f of ['lib/general-accounting/invoice-qr.js', 'components/general-accounting/arap/TaxInvoicePrint.jsx', 'lib/general-accounting/invoice-print.js']) {
    assert.doesNotMatch(client(f), /^import [^\n]*'qrcode-generator'/m, `${f}: never a static import`);
  }
  const print = client('components/general-accounting/arap/TaxInvoicePrint.jsx');
  assert.match(print, /print-page-break/);
  assert.doesNotMatch(print, /INR \{m\.(words|tax_words)\}/, 'the words already say Rupees');
  assert.match(client('components/general-accounting/arap/Prints.jsx'), /export \{ default as InvoicePrint \} from '\.\/TaxInvoicePrint\.jsx'/);
});

test("the entry's actions call the dispatch-update and reenter routes", () => {
  const update = client('components/general-accounting/trade/DispatchUpdateDialog.jsx');
  assert.match(update, /\/general-accounting\/arap\/entries\/\$\{[^}]+\}\/dispatch-update`/);
  const reenter = client('components/general-accounting/trade/ReenterDialog.jsx');
  assert.match(reenter, /\/general-accounting\/arap\/entries\/\$\{[^}]+\}\/reenter`/);
  assert.match(reenter, /confirm_portal: true/);
  assert.match(reenter, /GA_DOC_ACTIVE/);
  const drawer = client('components/general-accounting/arap/EntryDrawer.jsx');
  for (const tag of ['<DispatchUpdateDialog ', '<ReenterDialog ']) assert.ok(drawer.includes(tag), tag);
  const docs = client('components/general-accounting/trade/GstDocsPanel.jsx');
  for (const path of ['/docs`', '/irn`', '/irn/cancel`', '/ewb`', '/ewb/vehicle`']) assert.ok(docs.includes(path), path);
  assert.match(docs, /GA_GST_DOC_MISSING/);
});
