// The migration's pure half (design 2026-11-20 §8.8): Tally's XML read in the browser (lib tally-xml.js), the spreadsheet templates
// (components/intake/sheet.js), and the server's checks of a staged row (ga-migration.js) — on the sample files of docs/ga-samples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  gaReadTallyXml, gaReadTallyXmlFile, gaTallyAmount, gaTallyBillType, gaTallyDueOf, gaTallyUploadBody, gaTallyXmlDate, gaTallyXmlReader,
  gaXmlEncodingOf, gaXmlText,
} from '../../client/src/lib/general-accounting/tally-xml.js';
import {
  GA_SHEET_COLUMNS, gaCsvRows, gaCsvText, gaMigrationErrorCsv, gaSheetDate, gaSheetMasters, gaSheetTemplate, gaSheetUploadBody, gaSheetVouchers,
} from '../../client/src/components/general-accounting/intake/sheet.js';
import {
  gaMigCheckMaster, gaMigCheckVoucher, gaMigCleanMapping, gaMigCleanUpload, gaMigGroupOrder, gaMigRegistrationOf, gaMigSourceKey, gaMigStateCode,
  gaMigDutiesIds, gaMigDutyOfName, gaMigIsSingleGst, gaMigMasterMapping, gaMigSplitHead, gaMigTaxRoleOf, gaMigTaxRows, gaMigTypeOfName,
} from './ga-migration.js';
import { gaMigSiblingsOf } from './ga-mig-items.js';

const SAMPLES = new URL('../../docs/ga-samples/', import.meta.url);
const MASTERS = fs.readFileSync(new URL('demo-tally-masters.xml', SAMPLES), 'utf8');
const DAYBOOK = fs.readFileSync(new URL('demo-tally-daybook.xml', SAMPLES), 'utf8');

// ── The Tally XML reader ─────────────────────────────────────────────────────────────────────

test('the sample masters: one group, thirteen ledgers with GSTIN, PAN, state and opening, Tally\'s sign for the opening', () => {
  const m = gaReadTallyXml(MASTERS);
  assert.equal(m.kind, 'masters');
  assert.equal(m.company, 'Demo Cartons Co (Demo)');
  assert.deepEqual(m.groups.map(g => [g.name, g.parent]), [['Factory Expenses (Demo)', 'Direct Expenses']]);
  assert.equal(m.ledgers.length, 13);
  const north = m.ledgers.find(l => l.name === 'Northwind Remedies Pvt Ltd (Demo)');
  assert.deepEqual([north.parent, north.gstin, north.pan, north.state_name, north.bill_wise, north.gst_registration_type],
    ['Sundry Debtors', '02AAACN1234Q1ZM', 'AAACN1234Q', 'Himachal Pradesh', true, 'Regular']);
  assert.equal(north.opening_paise, 11800000, 'OPENINGBALANCE -118000.00 is ₹1,18,000 Dr: Dr is positive here');
  assert.equal(m.ledgers.find(l => l.name === 'Greyleaf Boards Pvt Ltd (Demo)').opening_paise, -23600000, '236000.00 is Cr');
  // "Duties & Taxes" is written with a raw '&' in the sample: read as the character, as Tally's own import reads it
  assert.equal(m.ledgers.find(l => l.name === 'Output IGST (Demo)').parent, 'Duties & Taxes');
  assert.deepEqual(m.problems, []);
});

test('a ledger with two mailing sets stages two addresses, the latest the default, each with its state\'s GSTIN', () => {
  // plan 2026-11-23-ga-own-invoicing Task 13 (design §8.17): the sample's Bluepeak keeps an older Himachal address and registration
  const m = gaReadTallyXml(MASTERS);
  const name = 'Bluepeak Pharma LLP (Demo)';
  const blue = m.ledgers.find(l => l.name === name);
  // the reader keeps every dated set, oldest first; the latest still fills the ledger's own fields
  assert.deepEqual(blue.mailing.map(s => [s.applicable_from, s.name, s.state, s.pin, s.lines]), [
    ['2024-04-01', name, 'Himachal Pradesh', '173205', ['Plot 12, Demo Industrial Area', 'Phase 2', 'Baddi']],
    ['2025-04-01', name, 'Punjab', '160071', ['SCO 45, Demo Market (Demo)', 'Mohali']]]);
  assert.deepEqual(blue.registrations, [{ applicable_from: '2024-04-01', gstin: '02AAKFB5678R1ZS', state: 'Himachal Pradesh' },
    { applicable_from: '2025-04-01', gstin: '03AAKFB5678R1ZQ', state: 'Punjab' }]);
  assert.deepEqual([blue.gstin, blue.state_name, blue.pincode, blue.address], ['03AAKFB5678R1ZQ', 'Punjab', '160071', ['SCO 45, Demo Market (Demo)', 'Mohali']]);
  const staged = gaMigCleanUpload(gaTallyUploadBody({ bookId: 1, read: m, purpose: 'masters' })).ledgers;
  assert.deepEqual(staged.find(l => l.name === name).addresses, [
    { label: 'Tally address 1', print_name: name, line1: 'Plot 12, Demo Industrial Area', line2: 'Phase 2', place: 'Baddi', pin: '173205', state_code: '02',
      gstin: '02AAKFB5678R1ZS', default_billing: false, default_shipping: false },
    { label: 'Tally address 2', print_name: name, line1: 'SCO 45, Demo Market (Demo)', line2: null, place: 'Mohali', pin: '160071', state_code: '03',
      gstin: '03AAKFB5678R1ZQ', default_billing: true, default_shipping: true },
  ]);
  assert.deepEqual(staged.find(l => l.name === 'Northwind Remedies Pvt Ltd (Demo)').addresses, [], 'no mailing details, no address');
  // what an address can't keep is left off and said; a state the ledger holds no registration in takes no GSTIN; no state takes the GSTIN's
  const odd = gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'masters', ledgers: [{ name: 'Odd Ways (Demo)', parent: 'Sundry Debtors', gstin: '03AAKFB5678R1ZQ',
    mailing: [{ applicable_from: '', name: '', lines: ['One line only'], state: 'Haryana', pin: '0123' },
      { applicable_from: '2025-04-01', name: 'Odd Ways (Demo)', lines: [], state: '', pin: '160 071' }] }] }).ledgers[0];
  assert.deepEqual(odd.addresses.map(a => [a.label, a.print_name, a.line1, a.place, a.pin, a.state_code, a.gstin, a.default_billing]), [
    ['Tally address 1', null, 'One line only', null, null, '06', null, false], ['Tally address 2', 'Odd Ways (Demo)', null, null, '160071', '03', '03AAKFB5678R1ZQ', true]]);
  assert.deepEqual(odd.address_notes, ['Tally address 1: the PIN "0123" isn\'t a PIN code, so it is left off.']);
  // a registration whose state Tally names against its own GSTIN: the GSTIN's state is taken, so an address in the named state gets none
  const moved = gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'masters', ledgers: [{ name: 'Moved Unit (Demo)', parent: 'Sundry Creditors', gstin: '03AAKFB5678R1ZQ',
    registrations: [{ applicable_from: '2024-04-01', gstin: '03AAKFB5678R1ZQ', state: 'Haryana' }],
    mailing: [{ applicable_from: '2024-04-01', name: 'Moved Unit (Demo)', lines: ['Old Unit (Demo)', 'Panchkula'], state: 'Haryana', pin: '134109' },
      { applicable_from: '2025-04-01', name: 'Moved Unit (Demo)', lines: ['New Unit (Demo)', 'Mohali'], state: 'Punjab', pin: '160071' }] }] }).ledgers[0];
  assert.deepEqual(moved.addresses.map(a => [a.label, a.state_code, a.gstin]), [['Tally address 1', '06', null], ['Tally address 2', '03', '03AAKFB5678R1ZQ']]);
  assert.match(moved.address_notes.join(' '), /03AAKFB5678R1ZQ is registered in state 03, not Haryana/);
  // Tally.ERP 9 keeps one set, on the ledger itself
  const erp9 = gaReadTallyXml(`<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE><LEDGER NAME="Old Style (Demo)"><PARENT>Sundry Debtors</PARENT>
    <MAILINGNAME>Old Style (Demo)</MAILINGNAME><ADDRESS.LIST><ADDRESS>Shop 4 (Demo)</ADDRESS><ADDRESS>Ludhiana</ADDRESS></ADDRESS.LIST>
    <LEDSTATENAME>Punjab</LEDSTATENAME><PINCODE>141001</PINCODE></LEDGER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`).ledgers[0];
  assert.deepEqual(erp9.mailing, [{ applicable_from: '', name: 'Old Style (Demo)', lines: ['Shop 4 (Demo)', 'Ludhiana'], state: 'Punjab', pin: '141001' }]);
});

test('the sample day book: six vouchers with their GUIDs, types, numbers and dates; a debit is a negative AMOUNT', () => {
  const d = gaReadTallyXml(DAYBOOK);
  assert.equal(d.kind, 'vouchers');
  assert.deepEqual(d.vouchers.map(v => [v.tally_type, v.number, v.date]), [
    ['Sales', 'DEMO/26-27/101', '2026-11-03'], ['Sales', 'DEMO/26-27/102', '2026-11-06'], ['Purchase', 'GBP/0412', '2026-11-04'],
    ['Journal', 'JV-DEMO-7', '2026-11-05'], ['Receipt', 'RCPT-DEMO-31', '2026-11-15'], ['Payment', 'PAY-DEMO-12', '2026-11-18'],
  ]);
  assert.equal(d.vouchers[0].source_key, '6513270e-269e-0d37-f2a7-4de452e6b438-0001');
  for (const v of d.vouchers) {
    const dr = v.lines.reduce((s, l) => s + l.debit_paise, 0);
    const cr = v.lines.reduce((s, l) => s + l.credit_paise, 0);
    assert.equal(dr, cr, `${v.number} balances`);
    assert.deepEqual(v.problems, [], v.number);
  }
  const sale = d.vouchers[0];
  assert.deepEqual(sale.lines.map(l => [l.ledger_name, l.debit_paise, l.credit_paise]), [
    ['Northwind Remedies Pvt Ltd (Demo)', 10500000, 0], ['Sales - Cartons (Demo)', 0, 10000000], ['Output IGST (Demo)', 0, 500000],
  ]);
  assert.deepEqual(sale.lines[0].bills, [{ name: 'DEMO/26-27/101', type: 'new_ref', amount_paise: 10500000, side: 'dr', due_date: null, credit_days: null }]);
  const payment = d.vouchers[5];
  assert.deepEqual(payment.lines[0].bills.map(b => [b.name, b.type, b.amount_paise, b.side]),
    [['GBP/0412', 'agst_ref', 10000000, 'dr'], ['ADV-DEMO-1', 'advance', 5000000, 'dr']]);
  assert.equal(d.vouchers[4].lines[1].bills[0].type, 'agst_ref');
});

test('streaming: the same records whatever pieces the text arrives in, and a UTF-16 file read in chunks', async () => {
  const whole = gaReadTallyXml(DAYBOOK);
  for (const size of [1, 3, 7, 64, 1000]) {
    const reader = gaTallyXmlReader();
    for (let i = 0; i < DAYBOOK.length; i += size) reader.feed(DAYBOOK.slice(i, i + size));
    const pieces = reader.end();
    assert.deepEqual(pieces.vouchers, whole.vouchers, `pieces of ${size}`);
  }
  // UTF-16LE with a byte-order mark, as Tally's own export writes it, read 97 bytes at a time
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(MASTERS, 'utf16le')]);
  assert.equal(gaXmlEncodingOf(utf16.subarray(0, 4)), 'utf-16le');
  const read = await gaReadTallyXmlFile(new Blob([utf16]), { chunkBytes: 97 });
  assert.equal(read.encoding, 'utf-16le');
  assert.deepEqual(read.ledgers, gaReadTallyXml(MASTERS).ledgers);
  assert.equal(gaXmlEncodingOf(Buffer.from('<ENVELOPE>')), 'utf-8');
  assert.equal(gaXmlEncodingOf(Buffer.from('<E', 'utf16le')), 'utf-16le');
});

test('XML as Tally writes it: entities, CDATA, comments, a stray closing tag, control characters, self-closing tags', () => {
  assert.equal(gaXmlText('A &amp; B &lt;1&gt; &quot;q&quot; &#65;&#x42;&#4; & C'), 'A & B <1> "q" AB & C');
  const xml = `<?xml version="1.0"?><!-- a comment --><ENVELOPE><BODY><TALLYMESSAGE>
    <LEDGER NAME="Rent &amp; Rates (Demo)"><PARENT><![CDATA[Indirect Expenses]]></PARENT><OPENINGBALANCE/></LEDGER></STRAY>
    <GROUP NAME='Plant (Demo)'><PARENT>Fixed Assets</PARENT></GROUP>
    <STOCKITEM NAME="Board"><BASEUNITS>kg</BASEUNITS></STOCKITEM>
  </TALLYMESSAGE></BODY></ENVELOPE>`;
  const r = gaReadTallyXml(xml);
  assert.deepEqual(r.ledgers.map(l => [l.name, l.parent, l.opening_paise]), [['Rent & Rates (Demo)', 'Indirect Expenses', 0]]);
  assert.deepEqual(r.groups.map(g => [g.name, g.parent]), [['Plant (Demo)', 'Fixed Assets']]);
  // a stock item is kept since the items import (plan 2026-11-27 Task 2), no longer only counted
  assert.deepEqual(r.counted, {});
  assert.deepEqual(r.stock_items.map(i => [i.name, i.base_unit]), [['Board', 'kg']]);
  assert.equal(r.kind, 'masters');
});

test('a voucher in invoice mode: the sales ledger from the inventory entries\' accounting allocations; a sign that disagrees is a note, not a problem', () => {
  const xml = `<VOUCHER VCHTYPE="Sales"><DATE>20270105</DATE><GUID>g-1</GUID><VOUCHERNUMBER>S/1</VOUCHERNUMBER>
    <LEDGERENTRIES.LIST><LEDGERNAME>Corala Healthcare (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-1180.00</AMOUNT></LEDGERENTRIES.LIST>
    <LEDGERENTRIES.LIST><LEDGERNAME>Output IGST (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>180.00</AMOUNT></LEDGERENTRIES.LIST>
    <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Carton</STOCKITEMNAME><ACCOUNTINGALLOCATIONS.LIST>
      <LEDGERNAME>Sales - Cartons (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>1000.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
    </ALLINVENTORYENTRIES.LIST></VOUCHER>`;
  const [v] = gaReadTallyXml(xml).vouchers;
  assert.deepEqual(v.lines.map(l => [l.ledger_name, l.debit_paise, l.credit_paise]),
    [['Corala Healthcare (Demo)', 118000, 0], ['Output IGST (Demo)', 0, 18000], ['Sales - Cartons (Demo)', 0, 100000]]);
  assert.equal(v.tally_type, 'Sales', 'VCHTYPE when there is no VOUCHERTYPENAME');
  assert.match(v.notes.join(' '), /ISDEEMEDPOSITIVE says Yes but the amount 180\.00 is a credit/);
  assert.deepEqual(v.problems, [], 'the amount\'s sign is read: nothing for a person to fix');
});

test('Tally\'s amounts, dates, bill types and credit periods', () => {
  assert.equal(gaTallyAmount('-105000.00'), -10500000);
  assert.equal(gaTallyAmount('1,05,000.50'), 10500050);
  assert.equal(gaTallyAmount('-$1,000.00 @ ₹ 82.00/$ = -₹ 82,000.00'), -8200000);
  assert.equal(gaTallyAmount('(100.00)'), -10000);
  assert.equal(gaTallyAmount(''), 0);
  assert.equal(gaTallyAmount('12.300'), 1230);
  assert.equal(gaTallyAmount('abc'), null);
  assert.equal(gaTallyXmlDate('20261103'), '2026-11-03');
  assert.equal(gaTallyXmlDate('20260231'), null);
  assert.equal(gaTallyXmlDate('1-Dec-26'), '2026-12-01');
  assert.deepEqual(['New Ref', 'Agst Ref', 'Advance', 'On Account', 'agst ref', 'Junk'].map(gaTallyBillType), ['new_ref', 'agst_ref', 'advance', 'on_account', 'agst_ref', null]);
  assert.equal(gaTallyDueOf('2027-01-03', '30 Days'), '2027-02-02');
  assert.equal(gaTallyDueOf('2027-01-03', '20270115'), '2027-01-15');
  assert.equal(gaTallyDueOf('2027-01-03', ''), null);
});

test('Tally\'s third decimal: an amount is read to the paisa, half away from zero; a fourth decimal that is not zero is not read', () => {
  assert.equal(gaTallyAmount('12.345'), 1235);
  assert.equal(gaTallyAmount('-12.345'), -1235);
  assert.equal(gaTallyAmount('12.344'), 1234);
  assert.equal(gaTallyAmount('0.005'), 1);
  assert.equal(gaTallyAmount('-0.004'), 0);
  assert.equal(gaTallyAmount('1,05,000.125'), 10500013);
  assert.equal(gaTallyAmount('12.3450'), 1235, 'a fourth decimal of zero');
  assert.equal(gaTallyAmount('12.3456'), null, 'a fourth decimal that is not zero');
});

// Tally keeps a third decimal on the figures it works out (a tax, a quantity times a rate), and each voucher balances to it.
const TALLY_THIRD_DECIMAL = `<VOUCHER VCHTYPE="Sales"><DATE>20270105</DATE><GUID>g-3d</GUID><VOUCHERNUMBER>S/3</VOUCHERNUMBER>
  <LEDGERENTRIES.LIST><LEDGERNAME>Corala Healthcare (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-1296.00</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>Output CGST (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>30.865</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>Output SGST (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>30.865</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>Round Off (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>-0.295</AMOUNT></LEDGERENTRIES.LIST>
  <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Carton</STOCKITEMNAME><ACCOUNTINGALLOCATIONS.LIST>
    <LEDGERNAME>Sales - Cartons (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>1234.565</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
  </ALLINVENTORYENTRIES.LIST></VOUCHER>`;

test('a voucher with Tally\'s third decimal: each line to the paisa, the paisa left over on its round-off line, said as a note', () => {
  const [v] = gaReadTallyXml(TALLY_THIRD_DECIMAL).vouchers;
  assert.deepEqual(v.lines.map(l => [l.ledger_name, l.debit_paise, l.credit_paise]), [
    ['Corala Healthcare (Demo)', 129600, 0], ['Output CGST (Demo)', 0, 3087], ['Output SGST (Demo)', 0, 3087],
    ['Round Off (Demo)', 31, 0], ['Sales - Cartons (Demo)', 0, 123457],
  ]);
  const dr = v.lines.reduce((s, l) => s + l.debit_paise, 0);
  const cr = v.lines.reduce((s, l) => s + l.credit_paise, 0);
  assert.equal(dr, cr, 'it still balances');
  assert.deepEqual(v.problems, []);
  assert.match(v.notes.join(' '), /third decimal/);
  assert.match(v.notes.join(' '), /1 paisa .*Line 4 \(Round Off \(Demo\)\)/);
  assert.match(v.notes.join(' '), /ISDEEMEDPOSITIVE says No but the amount -0\.295 is a debit/);
});

test('no round-off line: the paisa left over goes on the largest line with a third decimal and no bills; nothing left over, nothing moved', () => {
  const xml = `<VOUCHER VCHTYPE="Purchase"><DATE>20270106</DATE><GUID>g-3e</GUID><VOUCHERNUMBER>P/9</VOUCHERNUMBER>
    <LEDGERENTRIES.LIST><LEDGERNAME>Greyleaf Paper (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>1180.00</AMOUNT>
      <BILLALLOCATIONS.LIST><NAME>GP-77</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>1180.00</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
    <LEDGERENTRIES.LIST><LEDGERNAME>Input IGST (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-179.995</AMOUNT></LEDGERENTRIES.LIST>
    <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Board</STOCKITEMNAME><ACCOUNTINGALLOCATIONS.LIST>
      <LEDGERNAME>Purchase - Board (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-1000.005</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
    </ALLINVENTORYENTRIES.LIST></VOUCHER>
    <VOUCHER VCHTYPE="Journal"><DATE>20270106</DATE><GUID>g-3f</GUID>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Rent (Demo)</LEDGERNAME><AMOUNT>-10.005</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Demo Bank</LEDGERNAME><AMOUNT>10.005</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const [bill, journal] = gaReadTallyXml(xml).vouchers;
  assert.deepEqual(bill.lines.map(l => [l.ledger_name, l.debit_paise, l.credit_paise]),
    [['Greyleaf Paper (Demo)', 0, 118000], ['Input IGST (Demo)', 18000, 0], ['Purchase - Board (Demo)', 100000, 0]]);
  assert.deepEqual(bill.lines[0].bills.map(b => b.amount_paise), [118000], 'the party\'s bill is Tally\'s, untouched');
  assert.match(bill.notes.join(' '), /1 paisa .*Line 3 \(Purchase - Board \(Demo\)\)/);
  assert.deepEqual(bill.problems, []);
  assert.deepEqual(journal.lines.map(l => [l.debit_paise, l.credit_paise]), [[1001, 0], [0, 1001]]);
  assert.match(journal.notes.join(' '), /third decimal/);
  assert.doesNotMatch(journal.notes.join(' '), /paisa this leaves|paise this leaves/, 'nothing left over, nothing moved');
});

test('a line of nothing with no ledger is left out without a word; a line of money with no ledger is still a problem', () => {
  const xml = `<VOUCHER VCHTYPE="Journal"><DATE>20270107</DATE><GUID>g-e1</GUID>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Rent (Demo)</LEDGERNAME><AMOUNT>-500.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME/><AMOUNT>0.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Demo Bank</LEDGERNAME><AMOUNT>500.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>
    <VOUCHER VCHTYPE="Journal"><DATE>20270107</DATE><GUID>g-e2</GUID>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Rent (Demo)</LEDGERNAME><AMOUNT>-500.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><AMOUNT>500.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const [quiet, loud] = gaReadTallyXml(xml).vouchers;
  assert.deepEqual(quiet.problems, []);
  assert.equal(quiet.lines.length, 2);
  assert.match(loud.problems.join(' '), /Line 2 has no ledger/);
});

test('a ledger\'s opening and its opening bills with a third decimal: to the paisa, said as a note', () => {
  const xml = `<LEDGER NAME="Bluepeak Pharma (Demo)"><PARENT>Sundry Debtors</PARENT><ISBILLWISEON>Yes</ISBILLWISEON>
    <OPENINGBALANCE>-1234.565</OPENINGBALANCE>
    <BILLALLOCATIONS.LIST><NAME>BP-1</NAME><BILLDATE>20260310</BILLDATE><OPENINGBALANCE>-1234.565</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER>`;
  const [l] = gaReadTallyXml(xml).ledgers;
  assert.equal(l.opening_paise, 123457);
  assert.deepEqual(l.opening_bills.map(b => b.amount_paise), [123457]);
  assert.deepEqual(l.problems, []);
  assert.match(l.notes.join(' '), /third decimal/);
});

test('the upload body a Tally file makes: masters, or vouchers without deleted ones', () => {
  const body = gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml(MASTERS), purpose: 'masters', fileName: 'm.xml' });
  assert.deepEqual([body.book_id, body.source, body.purpose, body.file_name, body.groups.length, body.ledgers.length], [3, 'tally', 'masters', 'm.xml', 1, 13]);
  const v = gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml(DAYBOOK), purpose: 'vouchers', fileName: 'd.xml' });
  assert.equal(v.vouchers.length, 6);
  assert.ok(!('groups' in v));
  const third = gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml(TALLY_THIRD_DECIMAL), purpose: 'vouchers' });
  assert.match(third.vouchers[0].notes.join(' '), /third decimal/, 'a voucher\'s notes ride with it');
  const ledgerNotes = gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml('<LEDGER NAME="A (Demo)"><PARENT>Sundry Debtors</PARENT><OPENINGBALANCE>-1.005</OPENINGBALANCE></LEDGER>'), purpose: 'masters' });
  assert.match(ledgerNotes.ledgers[0].notes.join(' '), /third decimal/, 'a ledger\'s notes ride with it');
});

// ── Spreadsheets ─────────────────────────────────────────────────────────────────────────────

test('CSV as Excel saves it: quotes, commas inside, CRLF, a byte-order mark, semicolons; and back, safe from formulas', () => {
  assert.deepEqual(gaCsvRows('﻿a,"b, c","say ""hi"""\r\n1,2,3\n'), [['a', 'b, c', 'say "hi"'], ['1', '2', '3']]);
  assert.deepEqual(gaCsvRows('x;y\n1;2'), [['x', 'y'], ['1', '2']]);
  assert.equal(gaCsvText([['=SUM(A1)', '-5', 'a,b']]), "'=SUM(A1),-5,\"a,b\"\r\n");
});

test('the vouchers template reads back into balanced vouchers, grouped by date, type and number, with their bills', () => {
  const t = gaSheetTemplate('vouchers');
  assert.deepEqual(t.columns, GA_SHEET_COLUMNS.vouchers);
  const csv = gaCsvText([t.columns, ...t.rows]);
  const { vouchers, problems } = gaSheetVouchers(gaCsvRows(csv));
  assert.deepEqual(problems, []);
  assert.deepEqual(vouchers.map(v => [v.tally_type, v.number, v.date, v.lines.length]), [['Sales', 'DEMO-S-1', '2027-01-03', 3], ['Receipt', 'DEMO-R-1', '2027-01-10', 2]]);
  assert.deepEqual(vouchers[0].lines[0].bills, [{ name: 'DEMO-S-1', type: 'new_ref', amount_paise: 1180000, side: 'dr', due_date: null, credit_days: null }]);
  assert.equal(vouchers[1].lines[1].bills[0].type, 'agst_ref');
  assert.equal(vouchers[1].reference, 'UTR DEMO1');
  assert.deepEqual(vouchers[0].rows, [2, 4]);
  for (const v of vouchers) assert.deepEqual(v.problems, []);
  // a voucher with no number is the run of rows of one date and type until it balances
  const rows = gaCsvRows('Date,Voucher Type,Voucher No,Ledger,Debit,Credit\n05-01-2027,Journal,,A,10,\n05-01-2027,Journal,,B,,10\n05-01-2027,Journal,,C,5,\n05-01-2027,Journal,,D,,5\n');
  assert.equal(gaSheetVouchers(rows).vouchers.length, 2);
  // what cannot be read is said on the voucher, row by row
  const bad = gaSheetVouchers(gaCsvRows('Date,Voucher Type,Voucher No,Ledger,Debit,Credit,Bill Type\n31-02-2027,Journal,J1,A,10,5,Odd Ref\n'));
  assert.match(bad.vouchers[0].problems.join(' '), /Row 2: "31-02-2027" isn't a date.*Row 2: both a debit and a credit.*Bill Type "Odd Ref"/);
  assert.match(gaSheetVouchers([['Name', 'Amount']]).problems[0], /No row of the sheet is a header/);
  assert.equal(gaSheetDate(46390), '2027-01-03', 'an Excel day number');
  assert.equal(gaSheetDate(new Date(Date.UTC(2027, 0, 3))), '2027-01-03');
  assert.equal(gaSheetUploadBody({ bookId: 1, purpose: 'vouchers', fileName: 'v.csv', read: { vouchers } }).vouchers[0].sheet_rows.join('-'), '2-4');
});

test('the masters template reads back into groups and ledgers; a party group is the book\'s word, passed in', () => {
  const t = gaSheetTemplate('masters', { partyGroup: 'Debtors of the book' });
  const { groups, ledgers, problems } = gaSheetMasters(gaCsvRows(gaCsvText([t.columns, ...t.rows])));
  assert.deepEqual(problems, []);
  assert.deepEqual(groups.map(g => [g.name, g.parent]), [['Factory Expenses (Demo)', 'Direct Expenses']]);
  assert.deepEqual(ledgers.map(l => [l.name, l.parent, l.credit_days, l.bill_wise]),
    [['Freight Inward (Demo)', 'Factory Expenses (Demo)', null, null], ['Sunvale Foods Pvt Ltd (Demo)', 'Debtors of the book', 30, true]]);
  const opening = gaSheetMasters(gaCsvRows('Kind,Name,Under,Opening Dr,Opening Cr\nLedger,X (Demo),Capital Account,,500.00\nThing,Y,Z,,\n'));
  assert.equal(opening.ledgers[0].opening_paise, -50000);
  assert.match(opening.problems[0], /Kind is Group or Ledger/);
});

test('the error report: errors first, then duplicates and skips, then warnings, one problem a row', () => {
  const csv = gaMigrationErrorCsv([
    { row_no: 2, kind: 'voucher', voucher_date: '2027-01-02', tally_type: 'Sales', voucher_number: 'S2', status: 'ok', problems: [{ level: 'warning', code: 'CLOSING', message: 'Jan 2027 is closing.' }] },
    { row_no: 1, kind: 'voucher', voucher_date: '2027-01-01', tally_type: 'Sales', voucher_number: 'S1', status: 'error', problems: [{ level: 'error', code: 'UNBALANCED', message: 'Debits ₹1.00 and credits ₹2.00 don\'t match.' }] },
  ]);
  const rows = gaCsvRows(csv);
  assert.deepEqual(rows[0], ['Row', 'Date', 'Type', 'Number / Name', 'Status', 'Level', 'Code', 'Problem']);
  assert.deepEqual(rows.slice(1).map(r => [r[0], r[4], r[6]]), [['1', 'Error', 'UNBALANCED'], ['2', 'Ready', 'CLOSING']]);
});

// ── The server's checks ──────────────────────────────────────────────────────────────────────

test('Tally\'s voucher types to General Accounting\'s, by their words; the non-accounting ones are skipped with the reason', () => {
  const t = name => gaMigTypeOfName(name)?.type ?? null;
  assert.deepEqual(['Sales', 'Purchase', 'Receipt', 'Payment', 'Journal', 'Contra', 'Credit Note', 'Debit Note'].map(t),
    ['sales', 'purchase', 'receipt', 'payment', 'journal', 'contra', 'credit_note', 'debit_note']);
  assert.deepEqual(['Sales GST', 'Bank Payment', 'Sales Return', 'Purchase Return', 'Cash Receipt'].map(t), ['sales', 'payment', 'credit_note', 'debit_note', 'receipt']);
  assert.deepEqual(['Sales Order', 'Purchase Order', 'Delivery Note', 'Receipt Note', 'Rejections In', 'Stock Journal', 'Physical Stock',
    'Memorandum', 'Reversing Journal', 'Payroll', 'Attendance'].map(t), Array(11).fill('skip'));
  assert.match(gaMigTypeOfName('Payroll').why, /HR & Payroll/);
  assert.equal(gaMigTypeOfName('Odd Voucher'), null);
});

test('states, registrations and tax roles as Tally names them', () => {
  assert.deepEqual(['Punjab', 'Himachal Pradesh', 'Jammu & Kashmir', '06', 'Andhra Pradesh', 'New Delhi', 'Narnia', '42'].map(gaMigStateCode),
    ['03', '02', '01', '06', '37', '07', null, null]);
  assert.deepEqual(['Regular', 'Composition', 'Unregistered', 'Consumer', 'Regular - SEZ', 'Unknown'].map(gaMigRegistrationOf),
    ['regular', 'composition', 'unregistered', 'consumer', 'sez', null]);
  assert.deepEqual(['Output IGST (Demo)', 'Input CGST', 'Output SGST', 'IGST', 'TDS Payable - Contractors (Demo)', 'TDS Receivable', 'Sales'].map(name => gaMigTaxRoleOf({ name })),
    ['output_igst', 'input_cgst', 'output_sgst', null, 'tds_payable', 'tds_receivable', null]);
  assert.equal(gaMigTaxRoleOf({ name: 'Input Tax (Demo)', tax_type: 'GST', gst_duty_head: 'Integrated Tax' }), 'input_igst');
});

test('the upload, checked for what a reader could not have made; a file\'s own problems are staged, not refused', () => {
  assert.throws(() => gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'vouchers', vouchers: 'x' }), /The vouchers must be a list/);
  assert.throws(() => gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'vouchers', vouchers: [] }), /holds no vouchers/);
  assert.throws(() => gaMigCleanUpload({ book_id: 1, source: 'fax', purpose: 'vouchers' }), /Tally \(tally\) or a spreadsheet/);
  assert.throws(() => gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'vouchers', vouchers: [{ lines: [{ ledger_name: 'A', debit_paise: 1.5 }] }] }),
    e => e.body.code === 'GA_BAD_AMOUNT');
  assert.throws(() => gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'masters', ledgers: [{ name: 'A' }], vouchers: [{}] }), /takes no vouchers/);
  const up = gaMigCleanUpload({ book_id: 1, source: 'sheet', purpose: 'vouchers', vouchers: [{ date: '31-02-2027', lines: [], problems: ['Row 2: bad'] }] });
  assert.deepEqual([up.vouchers[0].date, up.vouchers[0].date_text, up.vouchers[0].file_problems], [null, '31-02-2027', ['Row 2: bad']]);
});

test('a voucher is found again by its GUID, or (a sheet) by its type, number and date: the same key in every upload', () => {
  const row = { source_key: 'G-1', tally_type: 'Sales', number: 'S/1', date: '2027-01-03', lines: [{ ledger_name: 'A', debit_paise: 1, credit_paise: 0 }] };
  assert.equal(gaMigSourceKey('tally', row), 'G-1');
  assert.equal(gaMigSourceKey('sheet', row), gaMigSourceKey('sheet', { ...row, tally_type: ' sales ' }));
  assert.notEqual(gaMigSourceKey('sheet', row), gaMigSourceKey('sheet', { ...row, number: 'S/2' }));
  assert.match(gaMigSourceKey('tally', { ...row, source_key: '' }), /^tally:[0-9a-f]{40}$/);
});

test('groups are made parents first', () => {
  const order = gaMigGroupOrder([{ name: 'C', parent: 'B' }, { name: 'B', parent: 'A' }, { name: 'A', parent: 'Direct Expenses' }]);
  assert.deepEqual(order.map(g => g.name), ['A', 'B', 'C']);
});

// A book as the checks read it, small: two open months of 2027 after the books begin, a locked March, and a few ledgers.
// What the books hold under a number (gaMigContext's numbersHeld and docNumbersHeld, plan 2026-11-23 Task 12): a sales invoice General
// Accounting posted, and a credit note imported from Tally, kept under Tally's number 7 as its reference.
const HELD_SALE = { id: 77, number: 'CI/26-27/0412', issued_number: null, voucher_type: 'sales', voucher_date: '2027-01-02', status: 'posted',
  book_id: 1, book_code: 'CI', source_type: null, source_key: null };
const HELD_NOTE = { id: 78, number: 'CI-CN-2627-0003', reference: '7', voucher_type: 'credit_note', voucher_date: '2027-01-04', status: 'posted',
  book_id: 1, book_code: 'CI', source_type: 'tally', source_key: 'G-CN-7' };

function fakeContext() {
  const groups = [
    { id: 1, name: 'Sundry Debtors', is_party: true, is_bank_cash: false }, { id: 2, name: 'Bank Accounts', is_party: false, is_bank_cash: true },
    { id: 3, name: 'Sales Accounts', is_party: false, is_bank_cash: false }, { id: 4, name: 'Sundry Creditors', is_party: true, is_bank_cash: false },
  ];
  const ledgers = [
    { id: 11, name: 'Northwind (Demo)', tally_name: 'Northwind (Demo)', group_id: 1, active: true, is_party: true, is_bank_cash: false },
    { id: 12, name: 'Demo Bank', tally_name: null, group_id: 2, active: true, is_party: false, is_bank_cash: true },
    { id: 13, name: 'Sales (Demo)', tally_name: 'Sales (Demo)', group_id: 3, active: true, is_party: false, is_bank_cash: false },
    { id: 14, name: 'Greyleaf (Demo)', tally_name: 'Greyleaf (Demo)', group_id: 4, active: true, is_party: true, is_bank_cash: false },
    { id: 15, name: 'Old Ledger', tally_name: 'Old Ledger', group_id: 3, active: false, is_party: false, is_bank_cash: false },
  ];
  return {
    book: { id: 1, code: 'CI', books_begin: '2027-01-01' },
    periods: [
      { label: 'Dec 2026', start_date: '2026-12-01', end_date: '2026-12-31', status: 'before_books' },
      { label: 'Jan 2027', start_date: '2027-01-01', end_date: '2027-01-31', status: 'open' },
      { label: 'Feb 2027', start_date: '2027-02-01', end_date: '2027-02-28', status: 'closing' },
      { label: 'Mar 2027', start_date: '2027-03-01', end_date: '2027-03-31', status: 'locked' },
    ],
    groupById: new Map(groups.map(g => [g.id, g])),
    ledgerById: new Map(ledgers.map(l => [l.id, l])),
    live: new Map([['tally|G-IN-BOOKS', { id: 99, number: 'CI-SV-2627-0001', status: 'posted' }]]),
    imported: new Map(), handed: new Map(),
    numbersHeld: new Map([['CI/26-27/0412', [HELD_SALE]]]), docNumbersHeld: new Map([['2026-04-01|7', [HELD_NOTE]]]), switchFrom: null,
  };
}
const mapOf = (types, ledgers) => ({ types: new Map(Object.entries(types)), ledgers: new Map(Object.entries(ledgers)) });
const match = id => ({ action: 'match', ledger_id: id });
const MAP = mapOf({ sales: 'sales', receipt: 'receipt', journal: 'journal', payment: 'payment' },
  { 'northwind (demo)': match(11), 'demo bank': match(12), 'sales (demo)': match(13), 'greyleaf (demo)': match(14), 'old ledger': match(15) });
const voucher = (over = {}) => ({
  id: 1, source_key: 'G-1', tally_type: 'Sales', number: 'S/1', date: '2027-01-05', narration: 'n', reference: '', party_name: 'Northwind (Demo)',
  lines: [
    { ledger_name: 'Northwind (Demo)', debit_paise: 11800, credit_paise: 0, bills: [{ name: 'S/1', type: 'new_ref', amount_paise: 11800, side: 'dr', due_date: '2027-02-04' }] },
    { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 11800, bills: [] },
  ],
  ...over,
});

test('a voucher that is ready: its plan carries the bill on the party line, the reference, the party', () => {
  const ctx = fakeContext();
  const c = gaMigCheckVoucher(voucher(), { ...ctx, periods: ctx.periods.slice(0, 2) }, MAP);
  assert.equal(c.status, 'ok', JSON.stringify(c.problems));
  assert.deepEqual(c.plan.lines.map(l => [l.ledger_id, l.debit_paise, l.credit_paise, l.bill_ref, l.due_date]),
    [[11, 11800, 0, 'S/1', '2027-02-04'], [13, 0, 11800, null, null]]);
  assert.deepEqual([c.plan.voucher_type, c.plan.reference, c.plan.party_key, c.plan.total_paise], ['sales', 'S/1', 'northwind (demo)', 11800]);
});

test('the file\'s notes are warnings: a voucher or a ledger with only notes is ready, and the notes are staged with the row', () => {
  const ctx = fakeContext();
  const c = gaMigCheckVoucher(voucher({ file_notes: ['Tally keeps amounts to a third decimal: each is read to the paisa.'] }), { ...ctx, periods: ctx.periods.slice(0, 2) }, MAP);
  assert.equal(c.status, 'ok', JSON.stringify(c.problems));
  assert.deepEqual(c.problems.filter(p => p.code === 'FILE_NOTE').map(p => p.level), ['warning']);
  const up = gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'vouchers', vouchers: [{ source_key: 'G-N', tally_type: 'Sales', date: '2027-01-05',
    lines: [{ ledger_name: 'A', debit_paise: 5, credit_paise: 0, bills: [] }, { ledger_name: 'B', debit_paise: 0, credit_paise: 5, bills: [] }], notes: ['n1'] }] });
  assert.deepEqual(up.vouchers[0].file_notes, ['n1']);
  const lm = gaMigCleanUpload({ book_id: 1, source: 'tally', purpose: 'masters', ledgers: [{ name: 'A (Demo)', parent: 'Sundry Debtors', notes: ['n2'] }] });
  assert.deepEqual(lm.ledgers[0].file_notes, ['n2']);
  const byName = new Map([...ctx.ledgerById.values()].map(l => [l.name.toLowerCase(), [l]]));
  Object.assign(ctx, { ledgerByName: byName, ledgerByTally: new Map(), saved: { ledger: new Map(), group: new Map(), voucher_type: new Map() } });
  const mm = { groups: [], parties: [], resolve: name => (name ? { group_id: 3 } : null) };
  const m = gaMigCheckMaster({ id: 8, kind: 'ledger', name: 'Rates (Demo)', parent_name: 'Sales Accounts', details: { file_notes: ['n3'] } }, ctx, mm);
  assert.notEqual(m.status, 'error', JSON.stringify(m.problems));
  assert.deepEqual(m.problems.filter(p => p.code === 'FILE_NOTE').map(p => [p.level, p.message]), [['warning', 'n3']]);
});

test('the checks: a date before the books, a locked month', () => {
  const ctx = fakeContext();
  const codes = row => gaMigCheckVoucher(row, ctx, MAP).problems.map(p => p.code);
  assert.deepEqual(codes(voucher({ date: '2026-12-20' })), ['BEFORE_BOOKS']);
  assert.deepEqual(codes(voucher({ date: '2027-03-02' })), ['LOCKED']);
  assert.match(gaMigCheckVoucher(voucher({ date: '2026-12-20' }), ctx, MAP).problems[0].message, /comes before the books begin on 2027-01-01/);
});

test('the checks, more: a later locked month refuses an earlier one; closing warns; unmapped and switched-off ledgers; unbalanced; shape', () => {
  const ctx = fakeContext();
  // the months from January on include locked March: an entry in January carries into it (ruling R73)
  const jan = gaMigCheckVoucher(voucher(), { ...ctx, periods: ctx.periods.slice(0, 3) }, MAP);
  assert.equal(jan.status, 'ok');
  const carried = gaMigCheckVoucher(voucher(), ctx, MAP);
  assert.equal(carried.status, 'error');
  assert.match(carried.problems[0].message, /Mar 2027 is locked, and an entry in Jan 2027 carries into it/);
  const closing = gaMigCheckVoucher(voucher({ date: '2027-02-10' }), { ...ctx, periods: ctx.periods.slice(0, 3) }, MAP);
  assert.deepEqual([closing.status, closing.problems.map(p => [p.level, p.code])], ['ok', [['warning', 'CLOSING']]]);
  const open = { ...ctx, periods: ctx.periods.slice(0, 2) };
  const unmapped = gaMigCheckVoucher(voucher({ lines: [{ ledger_name: 'Nobody', debit_paise: 5, credit_paise: 0, bills: [] }, { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 5, bills: [] }] }), open, MAP);
  assert.deepEqual(unmapped.problems.map(p => p.code), ['LEDGER_UNMAPPED']);
  const off = gaMigCheckVoucher(voucher({ lines: [{ ledger_name: 'Old Ledger', debit_paise: 5, credit_paise: 0, bills: [] }, { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 5, bills: [] }] }), open, MAP);
  assert.deepEqual(off.problems.map(p => p.code), ['LEDGER_INACTIVE']);
  const unbalanced = gaMigCheckVoucher(voucher({ lines: [{ ledger_name: 'Northwind (Demo)', debit_paise: 5, credit_paise: 0, bills: [] }, { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 4, bills: [] }] }), open, MAP);
  assert.deepEqual(unbalanced.problems.map(p => p.code), ['UNBALANCED']);
  assert.match(unbalanced.problems[0].message, /difference ₹0\.01/);
  const journalBank = gaMigCheckVoucher(voucher({ tally_type: 'Journal', lines: [{ ledger_name: 'Demo Bank', debit_paise: 5, credit_paise: 0, bills: [] }, { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 5, bills: [] }] }), open, MAP);
  assert.deepEqual(journalBank.problems.map(p => p.code), ['SHAPE']);
  assert.match(journalBank.problems[0].message, /Map this type to Payment, Receipt or Contra/);
  const typeless = gaMigCheckVoucher(voucher({ tally_type: 'Odd' }), open, MAP);
  assert.deepEqual(typeless.problems.map(p => p.code), ['TYPE_UNMAPPED']);
});

test('the checks: skipped (cancelled, optional, a type mapped to Skip, left out by you) and duplicates (GUID in the file, GUID in the books)', () => {
  const ctx = { ...fakeContext() };
  ctx.periods = ctx.periods.slice(0, 2);
  const status = (row, opts = {}, map = MAP) => { const c = gaMigCheckVoucher(row, ctx, map, opts); return [c.status, c.problems[0]?.code ?? null]; };
  assert.deepEqual(status(voucher({ cancelled: true })), ['skipped', 'CANCELLED']);
  assert.deepEqual(status(voucher({ optional: true })), ['skipped', 'OPTIONAL']);
  assert.deepEqual(status(voucher(), {}, mapOf({ sales: 'skip' }, {})), ['skipped', 'TYPE_SKIPPED']);
  assert.deepEqual(status(voucher(), { skips: { 1: 'skip' } }), ['skipped', 'ROW_SKIPPED']);
  const seen = new Set();
  assert.deepEqual(status(voucher(), { seen }), ['ok', null]);
  assert.deepEqual(status(voucher({ id: 2 }), { seen }), ['duplicate', 'DUP_IN_FILE']);
  const inBooks = gaMigCheckVoucher(voucher({ source_key: 'G-IN-BOOKS' }), ctx, MAP);
  assert.deepEqual([inBooks.status, inBooks.voucher_id], ['duplicate', 99]);
  assert.match(inBooks.problems[0].message, /Already in the books as CI-SV-2627-0001/);
});

// ── The numbers an import keeps, and the clash guard (plan 2026-11-23-ga-own-invoicing Task 12; design §8.11, §8.17) ────────────

const NOTES_MAP = mapOf({ sales: 'sales', receipt: 'receipt', 'credit note': 'credit_note', 'debit note': 'debit_note' },
  { 'northwind (demo)': match(11), 'demo bank': match(12), 'sales (demo)': match(13), 'greyleaf (demo)': match(14) });
const openCtx = (over = {}) => { const ctx = fakeContext(); return { ...ctx, periods: ctx.periods.slice(0, 2), ...over }; };
const creditNote = (over = {}) => voucher({
  source_key: 'G-CN-1', tally_type: 'Credit Note', number: '7', date: '2027-01-12',
  lines: [{ ledger_name: 'Sales (Demo)', debit_paise: 2000, credit_paise: 0, bills: [] }, { ledger_name: 'Northwind (Demo)', debit_paise: 0, credit_paise: 2000, bills: [] }],
  ...over,
});
const debitNote = (over = {}) => voucher({
  source_key: 'G-DN-1', tally_type: 'Debit Note', number: '7', date: '2027-01-12', party_name: 'Greyleaf (Demo)',
  lines: [{ ledger_name: 'Greyleaf (Demo)', debit_paise: 1500, credit_paise: 0, bills: [] }, { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 1500, bills: [] }],
  ...over,
});

test('a sales row keeps its number to issue; a credit note\'s stays only its reference', () => {
  const sale = gaMigCheckVoucher(voucher({ number: 'CI/26-27/0413' }), openCtx(), NOTES_MAP);
  assert.equal(sale.status, 'ok', JSON.stringify(sale.problems));
  assert.deepEqual([sale.plan.issued_number, sale.plan.reference], ['CI/26-27/0413', 'CI/26-27/0413']);
  const note = gaMigCheckVoucher(creditNote({ number: '8' }), openCtx(), NOTES_MAP);
  assert.equal(note.status, 'ok', JSON.stringify(note.problems));
  assert.deepEqual([note.plan.voucher_type, note.plan.issued_number, note.plan.reference], ['credit_note', null, '8']);
  // a spreadsheet's sales row keeps its number as its reference only, as before: the numbers kept are Tally's
  const sheet = gaMigCheckVoucher(voucher({ number: 'CI/26-27/0413' }), openCtx(), NOTES_MAP, { source: 'sheet' });
  assert.deepEqual([sheet.status, sheet.plan.issued_number, sheet.plan.reference], ['ok', null, 'CI/26-27/0413']);
  // a number no GST invoice may carry (past 16 characters, or a space in it) goes in as the reference only, and says so
  for (const number of ['CI/26-27/0413/EXPORT', 'CI 0413']) {
    const odd = gaMigCheckVoucher(voucher({ number }), openCtx(), NOTES_MAP);
    assert.deepEqual([odd.status, odd.plan.issued_number, odd.plan.reference], ['ok', null, number]);
    assert.deepEqual(odd.problems.map(p => [p.level, p.code]), [['warning', 'NUMBER_NOT_GST']]);
    assert.match(odd.problems[0].message, new RegExp(`keeps ${number.replace(/[/]/g, '\\/')} as its reference`));
  }
});

test('a sales row whose number the books hold is an error NUMBER_TAKEN with no plan', () => {
  const held = gaMigCheckVoucher(voucher({ number: 'ci/26-27/0412' }), openCtx(), NOTES_MAP);
  assert.deepEqual([held.status, held.plan], ['error', null]);
  const taken = held.problems.find(p => p.code === 'NUMBER_TAKEN');
  assert.equal(taken.level, 'error');
  assert.equal(taken.message, "ci/26-27/0412 is already CI/26-27/0412 (sales, 2027-01-02): two documents can't share a number. Cancel one of them where it was made, then check again.");
  // held in another book, the book is named; an import waiting for approval holds the number it is to be issued with
  const waiting = { ...HELD_SALE, id: 80, number: null, issued_number: 'CI/26-27/0412', status: 'submitted', book_id: 2, book_code: 'DP', source_type: 'tally', source_key: 'G-OTHER' };
  const other = gaMigCheckVoucher(voucher({ number: 'CI/26-27/0412' }), openCtx({ numbersHeld: new Map([['CI/26-27/0412', [waiting]]]) }), NOTES_MAP);
  assert.match(other.problems.find(p => p.code === 'NUMBER_TAKEN').message, /^CI\/26-27\/0412 is already CI\/26-27\/0412 \(sales, 2027-01-02, book DP\): /);
  // the row's own voucher (its GUID) holding the number is the row found again, not a clash
  const own = { ...waiting, book_id: 1, book_code: 'CI', source_key: 'G-1' };
  assert.equal(gaMigCheckVoucher(voucher({ number: 'CI/26-27/0412' }), openCtx({ numbersHeld: new Map([['CI/26-27/0412', [own]]]) }), NOTES_MAP).status, 'ok');
  // the duplicate checks come first: a voucher already in the books is a duplicate, whatever its number
  assert.equal(gaMigCheckVoucher(voucher({ source_key: 'G-IN-BOOKS', number: 'CI/26-27/0412' }), openCtx(), NOTES_MAP).status, 'duplicate');
});

test('a credit note whose number is another credit note\'s in the same year is NUMBER_TAKEN; in another year it imports', () => {
  const same = gaMigCheckVoucher(creditNote({ number: '7' }), openCtx(), NOTES_MAP);
  assert.deepEqual([same.status, same.plan], ['error', null]);
  assert.equal(same.problems.find(p => p.code === 'NUMBER_TAKEN').message,
    "7 is already CI-CN-2627-0003 (credit note, 2027-01-04): two documents can't share a number. Cancel one of them where it was made, then check again.");
  const lastYear = { ...HELD_NOTE, id: 79, number: 'CI-CN-2526-0009', voucher_date: '2026-03-20', source_key: 'G-CN-OLD' };
  const next = gaMigCheckVoucher(creditNote({ number: '7' }), openCtx({ docNumbersHeld: new Map([['2025-04-01|7', [lastYear]]]) }), NOTES_MAP);
  assert.equal(next.status, 'ok', JSON.stringify(next.problems));
  assert.deepEqual([next.plan.issued_number, next.plan.reference], [null, '7']);
  // a sales invoice numbered 7 is not a credit note: the credit notes' numbers are not the sales invoices'
  assert.equal(gaMigCheckVoucher(voucher({ number: '7' }), openCtx(), NOTES_MAP).status, 'ok');
});

test('a debit note is never checked for its number', () => {
  const ctx = openCtx({ numbersHeld: new Map([['7', [{ ...HELD_SALE, number: '7' }]]]), docNumbersHeld: new Map([['2026-04-01|7', [HELD_NOTE]]]) });
  const dn = gaMigCheckVoucher(debitNote({ number: '7' }), ctx, NOTES_MAP);
  assert.equal(dn.status, 'ok', JSON.stringify(dn.problems));
  assert.deepEqual([dn.plan.voucher_type, dn.plan.issued_number, dn.plan.reference], ['debit_note', null, '7']);
});

test('a row on or after the switch warns AFTER_SWITCH and stays ok', () => {
  const months = [{ label: 'Jan 2027', start_date: '2027-01-01', end_date: '2027-01-31', status: 'open' },
    { label: 'Feb 2027', start_date: '2027-02-01', end_date: '2027-02-28', status: 'open' }];
  const ctx = openCtx({ switchFrom: '2027-02-01', periods: months });
  const seen = (row, opts) => { const c = gaMigCheckVoucher(row, ctx, NOTES_MAP, opts); return [c.status, c.problems.map(p => [p.level, p.code])]; };
  assert.deepEqual(seen(voucher({ date: '2027-01-31' })), ['ok', []]);
  assert.deepEqual(seen(voucher({ date: '2027-02-01' })), ['ok', [['warning', 'AFTER_SWITCH']]]);
  assert.deepEqual(seen(creditNote({ number: '9', date: '2027-02-03' })), ['ok', [['warning', 'AFTER_SWITCH']]]);
  assert.deepEqual(seen(debitNote({ date: '2027-02-03' })), ['ok', [['warning', 'AFTER_SWITCH']]]);
  assert.equal(gaMigCheckVoucher(voucher({ date: '2027-02-01' }), ctx, NOTES_MAP).problems[0].message,
    'Tally issued this on 2027-02-01, after General Accounting took over on 2027-02-01. It is imported because it was really issued: check why it was made in Tally.');
  // a receipt is neither an invoice nor a note
  const receipt = voucher({ tally_type: 'Receipt', date: '2027-02-03', lines: [{ ledger_name: 'Demo Bank', debit_paise: 500, credit_paise: 0, bills: [] },
    { ledger_name: 'Northwind (Demo)', debit_paise: 0, credit_paise: 500, bills: [] }] });
  assert.deepEqual(seen(receipt), ['ok', []]);
});

test('bills: a party line split by its allocations — Agst Ref into the pick, Advance and New Ref onto their own lines, the rest on account', () => {
  const ctx = { ...fakeContext() };
  ctx.periods = ctx.periods.slice(0, 2);
  const pay = voucher({
    tally_type: 'Payment', number: 'P/1', party_name: 'Greyleaf (Demo)', lines: [
      { ledger_name: 'Greyleaf (Demo)', debit_paise: 20000, credit_paise: 0, bills: [
        { name: 'GB/1', type: 'agst_ref', amount_paise: 10000, side: 'dr' }, { name: 'ADV-1', type: 'advance', amount_paise: 5000, side: 'dr' },
        { name: '', type: 'on_account', amount_paise: 5000, side: 'dr' }] },
      { ledger_name: 'Demo Bank', debit_paise: 0, credit_paise: 20000, bills: [{ name: 'X', type: 'new_ref', amount_paise: 20000, side: 'cr' }] },
    ],
  });
  const c = gaMigCheckVoucher(pay, ctx, MAP);
  assert.equal(c.status, 'ok', JSON.stringify(c.problems));
  assert.deepEqual(c.plan.lines.map(l => [l.ledger_id, l.debit_paise, l.credit_paise, l.bill_ref, l.bill_type]),
    [[14, 10000, 0, 'GB/1', 'agst_ref'], [14, 5000, 0, 'ADV-1', 'advance'], [14, 5000, 0, null, null], [12, 0, 20000, null, null]]);
  assert.deepEqual(c.plan.picks, [{ key: 'greyleaf (demo)', ref: 'GB/1', amount_paise: 10000 }]);
  assert.deepEqual(c.problems.map(p => p.code), ['BILLS_NOT_PARTY'], 'bills on the bank line are left out, and said');
  // bills that add to more than the line are trimmed, and said
  const over = voucher({ lines: [
    { ledger_name: 'Northwind (Demo)', debit_paise: 100, credit_paise: 0, bills: [{ name: 'A', type: 'new_ref', amount_paise: 80, side: 'dr' }, { name: 'B', type: 'new_ref', amount_paise: 80, side: 'dr' }] },
    { ledger_name: 'Sales (Demo)', debit_paise: 0, credit_paise: 100, bills: [] }] });
  const trimmed = gaMigCheckVoucher(over, ctx, MAP);
  assert.deepEqual(trimmed.plan.lines.map(l => [l.bill_ref, l.debit_paise]).filter(([ref]) => ref), [['A', 80], ['B', 20]]);
  assert.deepEqual(trimmed.problems.map(p => p.code), ['BILLS_EXCEED']);
});

test('a sales or purchase account named for a tax (SALES IGST, PURCHASE CGST) is an item line: only a ledger under Duties & Taxes is guessed by its name', () => {
  const party = { name: 'Corala Healthcare (Demo)', gstin: '02AAACN1234Q1ZM', state_code: '02', is_party: true };
  const sale = gaMigTaxRows('sales', [
    { ledger: { ...party }, debit_paise: 105000, credit_paise: 0 },
    { ledger: { name: 'SALES IGST (Demo)', in_duties: false }, debit_paise: 0, credit_paise: 100000 },
    { ledger: { name: 'IGST (Demo)', in_duties: true }, debit_paise: 0, credit_paise: 5000 },
  ], { party, bookState: '03' });
  assert.deepEqual(sale.warnings, []);
  assert.deepEqual([sale.taxes.length, sale.taxes[0].taxable_value_paise, sale.taxes[0].igst_paise, sale.taxes[0].rate], [1, 100000, 5000, 5]);
  const vendor = { name: 'Greyleaf (Demo)', gstin: '03AAKFB5678R1ZQ', is_party: true };
  const purchase = gaMigTaxRows('purchase', [
    { ledger: { name: 'PURCHASE CGST SGST (Demo)', in_duties: false }, debit_paise: 100000, credit_paise: 0 },
    { ledger: { name: 'CGST (Demo)', in_duties: true }, debit_paise: 9000, credit_paise: 0 },
    { ledger: { name: 'SGST (Demo)', in_duties: true }, debit_paise: 9000, credit_paise: 0 },
    { ledger: { ...vendor }, debit_paise: 0, credit_paise: 118000 },
  ], { party: vendor, bookState: '03' });
  assert.deepEqual([purchase.taxes[0].taxable_value_paise, purchase.taxes[0].cgst_paise, purchase.taxes[0].sgst_paise, purchase.taxes[0].rate], [100000, 9000, 9000, 18]);
  const groups = [{ id: 1, parent_id: null, name: 'Current Liabilities' }, { id: 2, parent_id: 1, name: 'Duties & Taxes' }, { id: 3, parent_id: 2, name: 'GST (Demo)' },
    { id: 4, parent_id: null, name: 'Sales Accounts' }];
  assert.deepEqual([...gaMigDutiesIds(groups)].sort(), [2, 3], 'Duties & Taxes and the groups beneath it');
});

test('a note\'s taxable value is its goods\' side (a credit note\'s debits, a debit note\'s credits), and a round-off is no part of a taxable value', () => {
  const party = { name: 'Corala Healthcare (Demo)', gstin: '02AAACN1234Q1ZM', state_code: '02', is_party: true };
  const note = gaMigTaxRows('credit_note', [
    { ledger: { ...party }, debit_paise: 0, credit_paise: 105000 },
    { ledger: { name: 'IGST (Demo)', in_duties: true }, debit_paise: 5000, credit_paise: 0 },
    { ledger: { name: 'Round Off (Demo)', in_duties: false }, debit_paise: 0, credit_paise: 23 },
    { ledger: { name: 'Sales Return 5% (Demo)', in_duties: false }, debit_paise: 100023, credit_paise: 0 },
  ], { party, bookState: '03' });
  assert.deepEqual(note.warnings, []);
  assert.deepEqual([note.taxes[0].direction, note.taxes[0].taxable_value_paise, note.taxes[0].igst_paise, note.taxes[0].rate, note.taxes[0].line_no],
    ['outward', 100023, 5000, 5, 4]);
  const vendor = { name: 'Greyleaf (Demo)', gstin: '03AAKFB5678R1ZQ', is_party: true };
  const back = gaMigTaxRows('debit_note', [
    { ledger: { ...vendor }, debit_paise: 11800, credit_paise: 0 },
    { ledger: { name: 'Rounded Off (Demo)', in_duties: false }, debit_paise: 7, credit_paise: 0 },
    { ledger: { name: 'Purchase Return 18% (Demo)', in_duties: false }, debit_paise: 0, credit_paise: 10007 },
    { ledger: { name: 'IGST (Demo)', in_duties: true }, debit_paise: 0, credit_paise: 1800 },
  ], { party: vendor, bookState: '03' });
  assert.deepEqual([back.taxes[0].direction, back.taxes[0].taxable_value_paise, back.taxes[0].igst_paise, back.taxes[0].rate], ['inward', 10007, 1800, 18]);
  const sale = gaMigTaxRows('sales', [
    { ledger: { ...party }, debit_paise: 129700, credit_paise: 0 },
    { ledger: { name: 'Sales - Cartons (Demo)', in_duties: false }, debit_paise: 0, credit_paise: 123457 },
    { ledger: { name: 'IGST (Demo)', in_duties: true }, debit_paise: 0, credit_paise: 6173 },
    { ledger: { name: 'ROUND OFF', in_duties: false }, debit_paise: 0, credit_paise: 70 },
  ], { party, bookState: '03' });
  assert.equal(sale.taxes[0].taxable_value_paise, 123457, 'the round-off is left out of what was sold');
});

test('the GST and TDS rows an imported voucher carries: positive figures, the rate worked out, the party\'s GSTIN and state, ITC on a purchase', () => {
  const party = { name: 'Northwind (Demo)', gstin: '02AAACN1234Q1ZM', state_code: '02', is_party: true };
  const sale = gaMigTaxRows('sales', [
    { ledger: { ...party }, debit_paise: 10500000, credit_paise: 0 },
    { ledger: { name: 'Sales - Cartons (Demo)' }, debit_paise: 0, credit_paise: 10000000 },
    { ledger: { name: 'Output IGST (Demo)', tax_role: 'output_igst' }, debit_paise: 0, credit_paise: 500000 },
  ], { party, bookState: '03' });
  assert.deepEqual(sale.warnings, []);
  assert.deepEqual(sale.taxes, [{
    line_no: 2, tax_kind: 'gst', direction: 'outward', taxable_value_paise: 10000000, rate: 5, cgst_paise: 0, sgst_paise: 0, igst_paise: 500000,
    place_of_supply: '02', supply_type: 'b2b', party_gstin: '02AAACN1234Q1ZM', description: 'Worked out on import from the tax ledgers (no HSN in a Tally Day Book)',
  }]);
  const vendor = { name: 'Greyleaf (Demo)', gstin: '06AABCG4321T1ZC', is_party: true };
  const purchase = gaMigTaxRows('purchase', [
    { ledger: { name: 'Purchase - Board (Demo)' }, debit_paise: 20000000, credit_paise: 0 },
    { ledger: { name: 'Input IGST (Demo)' }, debit_paise: 3600000, credit_paise: 0 },
    { ledger: { ...vendor }, debit_paise: 0, credit_paise: 23600000 },
  ], { party: vendor, bookState: '03' });
  assert.deepEqual([purchase.taxes[0].direction, purchase.taxes[0].rate, purchase.taxes[0].igst_paise, purchase.taxes[0].place_of_supply,
    purchase.taxes[0].itc_eligibility, purchase.taxes[0].reverse_charge], ['inward', 18, 3600000, '03', 'eligible', false]);
  const road = { name: 'Rapid Roadways (Demo)', pan: 'ABQPR2468M', gstin: '03ABQPR2468M1Z1', is_party: true, tds_rule_key: 'IN.TDS.393.CONTRACT' };
  const journal = gaMigTaxRows('journal', [
    { ledger: { name: 'Freight Inward (Demo)' }, debit_paise: 4000000, credit_paise: 0 },
    { ledger: { ...road }, debit_paise: 0, credit_paise: 3960000 },
    { ledger: { name: 'TDS Payable - Contractors (Demo)' }, debit_paise: 0, credit_paise: 40000 },
  ], { party: road });
  assert.deepEqual(journal.taxes, [{
    line_no: 3, tax_kind: 'tds', direction: 'payable', rule_key: 'IN.TDS.393.CONTRACT', section_code: null, taxable_value_paise: 4000000, rate: 1,
    withheld_paise: 40000, party_pan: 'ABQPR2468M', deductee_kind: 'individual_huf', description: 'Worked out on import from the TDS ledger',
  }]);
  const odd = gaMigTaxRows('sales', [
    { ledger: { ...party }, debit_paise: 10700, credit_paise: 0 }, { ledger: { name: 'Sales' }, debit_paise: 0, credit_paise: 10000 },
    { ledger: { name: 'Output IGST' }, debit_paise: 0, credit_paise: 700 }], { party });
  assert.equal(odd.taxes[0].rate, 7);
  assert.match(odd.warnings[0], /7% of the taxable value, which is no rate in the schedule/);
});

test('a ledger named like one in the books but for punctuation or spacing is flagged LOOKS_LIKE and still made; the same name is a duplicate', () => {
  const ctx = fakeContext();
  ctx.ledgerById.set(16, { id: 16, name: 'Purchase — Board (Demo)', tally_name: null, group_id: 3, active: true, is_party: false, is_bank_cash: false });
  ctx.ledgerById.set(17, { id: 17, name: 'Demo Bank — Current A/c ••1234', tally_name: null, group_id: 2, active: true, is_party: false, is_bank_cash: true });
  const byName = new Map();
  for (const l of ctx.ledgerById.values()) byName.set(l.name.toLowerCase(), [...(byName.get(l.name.toLowerCase()) ?? []), l]);
  Object.assign(ctx, { ledgerByName: byName, ledgerByTally: new Map(), saved: { ledger: new Map(), group: new Map(), voucher_type: new Map() } });
  const mm = { groups: [], parties: [], resolve: name => (name ? { group_id: 3 } : null) };
  const check = name => gaMigCheckMaster({ id: 7, kind: 'ledger', name, parent_name: 'Sales Accounts', details: {} }, ctx, mm);
  const looks = c => c.problems.filter(p => p.code === 'LOOKS_LIKE');

  const hyphen = check('Purchase - Board (Demo)');
  assert.equal(hyphen.status, 'ok', 'a warning, never a refusal: two names a dash apart may be two ledgers');
  assert.equal(looks(hyphen).length, 1);
  assert.equal(looks(hyphen)[0].level, 'warning');
  assert.match(looks(hyphen)[0].message, /"Purchase — Board \(Demo\)"/);
  assert.match(looks(check('Demo Bank Current A/c 1234'))[0]?.message ?? '', /Demo Bank — Current A\/c ••1234/);
  assert.equal(looks(check('Purchase — Inks (Demo)')).length, 0, 'a different name is no look-alike');
  const same = check('Sales (Demo)');
  assert.equal(same.status, 'duplicate');
  assert.equal(looks(same).length, 0, 'the same name is a duplicate, not a look-alike');
});

test('a mapping as the person sends it: names in one spelling, choices of the right kind, null to forget one', () => {
  const m = gaMigCleanMapping({ voucher_types: { ' Sales GST ': 'sales', Memo: 'skip', Odd: null }, ledgers: { 'SBI CA': { action: 'match', ledger_id: '12' }, New: { action: 'create', group_id: 4 } }, rows: { 7: 'skip' } });
  assert.deepEqual(m.voucher_types, { 'sales gst': 'sales', memo: 'skip', odd: null });
  assert.deepEqual(m.ledgers, { 'sbi ca': { action: 'match', ledger_id: 12 }, new: { action: 'create', group_id: 4 } });
  assert.deepEqual(m.rows, { 7: 'skip' });
  assert.throws(() => gaMigCleanMapping({ voucher_types: { Sales: 'sale' } }), /is one of journal/);
  assert.throws(() => gaMigCleanMapping({ ledgers: { A: { action: 'create' } } }), /names no group/);
});

// ── Tally's items, invoice lines and orders (plan 2026-11-27-ga-tally-items-orders Task 3) ───────────────────────────────────

const ITEMS_DAYBOOK = fs.readFileSync(new URL('demo-tally-items-daybook.xml', SAMPLES), 'utf8');
const ITEMS_READ = gaReadTallyXml(ITEMS_DAYBOOK);

test('the items body carries each item\'s use and the parties it was sold to', () => {
  const body = gaTallyUploadBody({ bookId: 3, read: ITEMS_READ, purpose: 'items', fileName: 'd.xml' });
  assert.deepEqual([body.purpose, body.file_name, body.stock_items.length, body.stock_groups.length, body.units.length], ['items', 'd.xml', 8, 4, 3]);
  assert.ok(!('vouchers' in body) && !('ledgers' in body) && !('groups' in body), 'an items body carries the stock masters only');
  const use = guid => body.stock_items.find(i => i.guid === guid).usage;
  assert.deepEqual(use('demo-item-0001'), { sales: 2, purchase: 0, credit_note: 1, debit_note: 0, orders: 1, parties: [
    { name: 'Orchid Pharma (Demo)', side: 'sales', lines: 3 }, { name: 'Orchid Pharma HP (Demo)', side: 'sales', lines: 1 }] });
  assert.deepEqual(use('demo-item-0003'), { sales: 0, purchase: 0, credit_note: 0, debit_note: 0, orders: 1,
    parties: [{ name: 'Orchid Pharma (Demo)', side: 'sales', lines: 1 }] }, 'INV-4 was cancelled: its line is no use');
  assert.deepEqual(use('demo-item-0006'), { sales: 0, purchase: 2, credit_note: 0, debit_note: 1, orders: 0,
    parties: [{ name: 'Kraft Boards (Demo)', side: 'purchase', lines: 3 }] });
  assert.deepEqual(use('demo-item-0008'), { sales: 0, purchase: 0, credit_note: 0, debit_note: 0, orders: 0, parties: [] });
  const one = body.stock_items.find(i => i.guid === 'demo-item-0001');
  assert.deepEqual([one.name, one.parent, one.base_unit, one.aliases], ['OC-101 Amoxy 500 Carton (Demo)', 'Finished Goods (Demo)', 'NOS', ['Amoxy 500 Ctn']]);
});

test('a vouchers body carries inventory, header, and the ledger master\'s GST on PUR-2\'s freight line', () => {
  const body = gaTallyUploadBody({ bookId: 3, read: ITEMS_READ, purpose: 'vouchers' });
  assert.equal(body.vouchers.length, 14);
  const inv1 = body.vouchers.find(v => v.source_key === 'demo-inv-0001');
  assert.equal(inv1.inventory.length, 2);
  assert.equal(inv1.lines[inv1.inventory[1].amount_line].inv, 1);
  assert.equal(inv1.header.ship_to.name, 'Orchid Pharma Plant 2 (Demo)');
  assert.equal(inv1.header.irn.ack_no, '112610000000001');
  const freightOf = guid => body.vouchers.find(v => v.source_key === guid).lines.find(l => l.ledger_name === 'Freight Inward (Demo)');
  assert.deepEqual(freightOf('demo-pur-0002').gst, { applicable: true, rate: 18, taxability: 'Taxable', hsn_sac: '996511', type_of_supply: 'Services', from: 'ledger' },
    'no GST on the entry: its ledger master\'s, from the same file (call 18)');
  assert.equal(freightOf('demo-pur-0001').gst.from, 'entry', 'GST on the entry wins');
  assert.equal(body.vouchers.find(v => v.source_key === 'demo-pur-0002').lines.find(l => l.ledger_name === 'City Transport (Demo)').gst, undefined,
    'a party ledger with no GST settings gives its line none');
  const old = gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml(DAYBOOK), purpose: 'vouchers' });
  assert.ok(old.vouchers.every(v => Array.isArray(v.inventory) && v.inventory.length === 0 && v.header === null), 'the old sample: no item lines, no header');
});

test('masters, vouchers and items clean; any other purpose is refused', () => {
  const items = gaMigCleanUpload(gaTallyUploadBody({ bookId: 3, read: ITEMS_READ, purpose: 'items', fileName: 'd.xml' }));
  assert.equal(items.purpose, 'items');
  const kinds = items.items.reduce((m, r) => ({ ...m, [r.kind]: (m[r.kind] ?? 0) + 1 }), {});
  assert.deepEqual(kinds, { stock_group: 4, unit: 3, stock_item: 8 });
  assert.deepEqual(items.items.map(r => r.kind).slice(0, 7), ['stock_group', 'stock_group', 'stock_group', 'stock_group', 'unit', 'unit', 'unit'],
    'groups, then units, then items');
  const one = items.items.find(r => r.source_key === 'demo-item-0001');
  assert.deepEqual([one.kind, one.name, one.parent_name, one.details.base_unit, one.details.aliases, one.usage.sales, one.usage.parties.length],
    ['stock_item', 'OC-101 Amoxy 500 Carton (Demo)', 'Finished Goods (Demo)', 'NOS', ['Amoxy 500 Ctn'], 2, 2]);
  const sht = items.items.find(r => r.kind === 'unit' && r.name === 'SHT');
  assert.deepEqual([sht.source_key, sht.details.uqc], ['demo-unit-sht', null]);
  assert.equal(gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'items', stock_items: [{ name: 'Loose Item (Demo)' }] }).items[0].source_key,
    'name:loose item (demo)', 'no GUID: found again by its name');
  const v = gaMigCleanUpload(gaTallyUploadBody({ bookId: 3, read: ITEMS_READ, purpose: 'vouchers' }));
  const inv1 = v.vouchers.find(x => x.source_key === 'demo-inv-0001');
  assert.deepEqual([inv1.inventory.length, inv1.inventory[0].order.no, inv1.header.ewb[0].mode, inv1.lines[inv1.inventory[0].amount_line].inv], [2, 'PO-7001', 'road', 0]);
  assert.equal(gaMigCleanUpload(gaTallyUploadBody({ bookId: 3, read: gaReadTallyXml(MASTERS), purpose: 'masters' })).purpose, 'masters');
  assert.throws(() => gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'stock' }), e => e.body.code === 'GA_BAD_INPUT' && e.body.field === 'purpose');
  assert.throws(() => gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'items', stock_items: [] }), /holds no stock items, stock groups or units/);
  assert.throws(() => gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'items', stock_items: [{ name: 'A' }], vouchers: [{}] }), /takes no vouchers/);
  // the header's text is cut to what the columns keep, never refused
  const long = gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'vouchers', vouchers: [{ source_key: 'g', tally_type: 'Sales', date: '2026-04-20',
    lines: [{ ledger_name: 'A', debit_paise: 100 }, { ledger_name: 'B', credit_paise: 100 }],
    header: { bill_to: { name: 'N'.repeat(300), lines: ['L'.repeat(150), '2', '3', '4', '5', '6', '7'] }, irn: { irn: 'a'.repeat(70), signed_qr: 'q'.repeat(5000) } } }] });
  const h = long.vouchers[0].header;
  assert.deepEqual([h.bill_to.name.length, h.bill_to.lines.length, h.bill_to.lines[0].length, h.irn.irn.length, h.irn.signed_qr.length], [200, 6, 100, 64, 4000]);
});

test('501 inventory entries on one voucher is a FILE problem', () => {
  const entry = { item_name: 'Carton (Demo)', amount_line: null };
  const up = gaMigCleanUpload({ book_id: 3, source: 'tally', purpose: 'vouchers', vouchers: [{ source_key: 'g', tally_type: 'Sales', date: '2026-04-20',
    lines: [{ ledger_name: 'A', debit_paise: 100 }, { ledger_name: 'B', credit_paise: 100 }], inventory: Array.from({ length: 501 }, () => entry) }] });
  assert.equal(up.vouchers[0].inventory.length, 0, 'its item lines are not kept');
  assert.match(up.vouchers[0].file_problems.join(' '), /501 item lines, more than an import reads \(500\)/);
});

// ── Parties: remembered choices, the two new ways out, siblings (plan 2026-11-27 Task 6) ──────────────────────────────────

test('the two Orchid ledgers are siblings; the state-03 one is primary', () => {
  const hp = { key: 'hp', name: 'Orchid Pharma HP (Demo)', gstin: '02AABCO5678F1ZJ', pan: '', state_code: '02', linked: false };
  const pb = { key: 'pb', name: 'Orchid Pharma (Demo)', gstin: '03AABCO5678F1ZH', pan: '', state_code: '03', linked: false };
  const lotus = { key: 'lotus', name: 'Lotus Foods (Demo)', gstin: '07AACCL9012G1ZP', pan: '', state_code: '07', linked: false };
  assert.deepEqual([...gaMigSiblingsOf([hp, pb, lotus], { bookState: '03' })], [['hp', 'pb']], 'the one in the book\'s state is primary');
  assert.deepEqual([...gaMigSiblingsOf([{ ...hp, linked: true }, pb], { bookState: '03' })], [['pb', 'hp']], 'the one linked to an ERP customer wins');
  assert.deepEqual([...gaMigSiblingsOf([hp, pb])], [['hp', 'pb']], 'else the first by name');
  const byPan = { key: 'pan', name: 'Orchid Pharma Export (Demo)', gstin: '', pan: 'AABCO5678F', state_code: null, linked: false };
  assert.deepEqual([...gaMigSiblingsOf([pb, byPan], { bookState: '03' })], [['pan', 'pb']], 'a PAN on its own counts');
  assert.deepEqual([...gaMigSiblingsOf([pb, lotus], { bookState: '03' })], [], 'two companies are no siblings');
});

// A masters context with the groups and ledgers the masters mapping reads, and the book's remembered choices.
function mastersContext({ party = [] } = {}) {
  const ctx = fakeContext();
  const by = (list, keyOf) => { const m = new Map(); for (const x of list) { const k = keyOf(x); if (!k) continue; m.set(k, [...(m.get(k) ?? []), x]); } return m; };
  const low = v => (v ?? '').toLowerCase();
  return { ...ctx, groupByKey: by([...ctx.groupById.values()], g => low(g.name)), ledgerByTally: by([...ctx.ledgerById.values()], l => low(l.tally_name)),
    ledgerByName: by([...ctx.ledgerById.values()], l => low(l.name)),
    saved: { voucher_type: new Map(), ledger: new Map(), group: new Map(), party: new Map(party.map(p => [p.source_key, p])) } };
}
const PARTY_ROWS = [
  { id: 1, kind: 'ledger', name: 'Orchid Pharma (Demo)', parent_name: 'Sundry Debtors', gstin: '03AABCO5678F1ZH' },
  { id: 2, kind: 'ledger', name: 'Lotus Foods (Demo)', parent_name: 'Sundry Debtors', gstin: '07AACCL9012G1ZP' },
];
const ERP_PARTIES = [{ party_type: 'customer', id: 7, name: 'Orchid Pharma (Demo)', gstin: '03AABCO5678F1ZH', active: true },
  { party_type: 'customer', id: 8, name: 'Orchid Pharma Ltd (Demo)', gstin: null, active: true }];

test('the master mapping proposes a remembered party choice before a GSTIN match', () => {
  const plain = gaMigMasterMapping(mastersContext(), PARTY_ROWS, {}, ERP_PARTIES).parties;
  const orchid = plain.find(p => p.name === 'Orchid Pharma (Demo)');
  assert.deepEqual([orchid.proposal.party_id, orchid.proposal.source, orchid.remembered, orchid.checked, orchid.decision, orchid.picked],
    [7, 'gstin', false, null, 'match', false], 'today\'s match by GSTIN, nothing remembered');
  assert.equal(plain.find(p => p.name === 'Lotus Foods (Demo)').proposal, null);
  const remembered = mastersContext({ party: [
    { source_key: 'orchid pharma (demo)', decision: 'match', target_party_type: 'customer', target_party_id: 8, checked: true },
    { source_key: 'lotus foods (demo)', decision: 'add', target_party_type: null, target_party_id: null, checked: false },
  ] });
  const parties = gaMigMasterMapping(remembered, PARTY_ROWS, {}, ERP_PARTIES).parties;
  const o = parties.find(p => p.name === 'Orchid Pharma (Demo)');
  assert.deepEqual([o.proposal.party_id, o.proposal.source, o.remembered, o.checked, o.chosen.party_id, o.decision], [8, 'remembered', true, true, 8, 'match'],
    'the book\'s remembered choice comes first, over the GSTIN');
  const l = parties.find(p => p.name === 'Lotus Foods (Demo)');
  assert.deepEqual([l.proposal, l.chosen, l.remembered, l.checked, l.decision], [null, null, true, false, 'add'], 'a remembered add links nothing');
  const picked = gaMigMasterMapping(remembered, PARTY_ROWS, { parties: { 'orchid pharma (demo)': { action: 'ledger_lines' } } }, ERP_PARTIES).parties;
  assert.deepEqual([picked[0].chosen, picked[0].decision, picked[0].picked], [null, 'ledger_lines', true], 'the person\'s choice on this import wins over both');
});

test('parties accept add and ledger_lines', () => {
  const m = gaMigCleanMapping({ parties: { 'Lotus Foods (Demo)': { action: 'add' }, 'City Transport (Demo)': { action: 'ledger_lines' },
    'Walk In (Demo)': { party_type: 'none' }, 'Orchid Pharma (Demo)': { party_type: 'customer', party_id: 7 } } });
  assert.deepEqual(m.parties, { 'lotus foods (demo)': { action: 'add' }, 'city transport (demo)': { action: 'ledger_lines' },
    'walk in (demo)': { party_type: 'none' }, 'orchid pharma (demo)': { party_type: 'customer', party_id: 7 } });
  assert.throws(() => gaMigCleanMapping({ parties: { x: { action: 'merge' } } }), e => e.body.code === 'GA_BAD_INPUT');
});

// ── The GST split (plan 2026-11-27 Task 7; design §8.8, R16) ──────────────────────────────────────────────────────────────

test('CGST under Duties & Taxes is single; Input CGST and Output CGST are not; a head whose input ledger exists isn\'t split', () => {
  assert.deepEqual(['CGST', 'SGST', 'IGST', 'Central Tax (Demo)'].map(name => gaMigIsSingleGst({ name, in_duties: true })), ['cgst', 'sgst', 'igst', 'cgst']);
  assert.equal(gaMigIsSingleGst({ name: 'Input CGST', in_duties: true }), null);
  assert.equal(gaMigIsSingleGst({ name: 'Output CGST', in_duties: true }), null);
  assert.equal(gaMigIsSingleGst({ name: 'CGST', in_duties: false }), null, 'a sales or purchase account named for a tax is no tax ledger');
  assert.equal(gaMigIsSingleGst({ name: 'TDS Payable', in_duties: true }), null);
  assert.equal(gaMigSplitHead({ name: 'CGST', in_duties: true }, { inputRoles: new Set(['input_cgst']) }), null, 'the book has an input ledger for the head');
  assert.equal(gaMigSplitHead({ name: 'CGST', in_duties: true }, { inputRoles: new Set(['input_igst']) }), 'cgst');
  assert.deepEqual(['CGST', 'state tax', 'Integrated Tax', 'Freight'].map(gaMigDutyOfName), ['cgst', 'sgst', 'igst', null]);
});

// The fake book with Tally's single CGST split: CGST takes sales (output), Input CGST purchases.
function splitContext() {
  const ctx = fakeContext();
  const duties = { id: 5, name: 'Duties & Taxes', is_party: false, is_bank_cash: false };
  const purchases = { id: 6, name: 'Purchase Accounts', is_party: false, is_bank_cash: false };
  const more = [
    { id: 21, name: 'CGST', tally_name: 'CGST', group_id: 5, active: true, is_party: false, is_bank_cash: false, tax_role: 'output_cgst', in_duties: true },
    { id: 22, name: 'Input CGST', tally_name: null, group_id: 5, active: true, is_party: false, is_bank_cash: false, tax_role: 'input_cgst', in_duties: true },
    { id: 23, name: 'Purchases (Demo)', tally_name: 'Purchases (Demo)', group_id: 6, active: true, is_party: false, is_bank_cash: false, in_duties: false },
  ];
  return {
    ...ctx, periods: ctx.periods.slice(0, 2), groupById: new Map([...ctx.groupById, [5, duties], [6, purchases]]),
    ledgerById: new Map([...ctx.ledgerById, ...more.map(l => [l.id, l])]), splitInputOf: new Map([[21, 22]]),
  };
}
const SPLIT_MAP = mapOf({ sales: 'sales', purchase: 'purchase', 'debit note': 'debit_note' },
  { 'northwind (demo)': match(11), 'greyleaf (demo)': match(14), 'sales (demo)': match(13), 'purchases (demo)': match(23), cgst: match(21) });
const line = (ledger_name, debit_paise, credit_paise, bills = []) => ({ ledger_name, debit_paise, credit_paise, bills });

test('a purchase\'s CGST line goes to Input CGST in the plan and its GST row is inward; a sale\'s stays and is outward; a vendor debit note\'s goes; a customer debit note\'s stays and is outward', () => {
  const ctx = splitContext();
  const cases = [
    ['Purchase', 'Greyleaf (Demo)', [line('Greyleaf (Demo)', 0, 1090), line('Purchases (Demo)', 1000, 0), line('CGST', 90, 0)], 22, 'inward'],
    ['Sales', 'Northwind (Demo)', [line('Northwind (Demo)', 1090, 0), line('Sales (Demo)', 0, 1000), line('CGST', 0, 90)], 21, 'outward'],
    ['Debit Note', 'Greyleaf (Demo)', [line('Greyleaf (Demo)', 1090, 0), line('Purchases (Demo)', 0, 1000), line('CGST', 0, 90)], 22, 'inward'],
    ['Debit Note', 'Northwind (Demo)', [line('Northwind (Demo)', 1090, 0), line('Sales (Demo)', 0, 1000), line('CGST', 0, 90)], 21, 'outward'],
  ];
  for (const [type, party, lines, taxLedger, direction] of cases) {
    const c = gaMigCheckVoucher(voucher({ tally_type: type, party_name: party, number: '', reference: 'R/1', lines }), ctx, SPLIT_MAP);
    assert.equal(c.status, 'ok', `${type} to ${party}: ${JSON.stringify(c.problems)}`);
    const tax = c.plan.lines.find(l => l.key === 'cgst');
    assert.equal(tax.ledger_id, taxLedger, `${type} to ${party}: the CGST line's ledger`);
    const withLedgers = c.plan.lines.map(l => ({ ...l, ledger: ctx.ledgerById.get(l.ledger_id) }));
    const { taxes } = gaMigTaxRows(c.plan.voucher_type, withLedgers, { party: ctx.ledgerById.get(c.plan.lines[0].ledger_id), bookState: '03' });
    assert.deepEqual([taxes.length, taxes[0].direction, taxes[0].cgst_paise], [1, direction, 90], `${type} to ${party}: one GST row, ${direction}`);
  }
});
