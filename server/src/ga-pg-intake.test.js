// The document inbox (S7b, design 2026-11-20 §8.8) against a real Postgres, through the API: the sample invoice uploaded, kept once,
// served back, read (its fields saved with their confidence and source), found again as a duplicate by its file, by its GSTIN and
// invoice number and by its amount, date and party, and made into a DRAFT purchase bill by the receivables slice's own builder — with
// the document linked, never posted; a receipt; a rejected document; a bank statement sent to Banking; and who may do what.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-intake.test.js
//
// One boot for the file. Every party, GSTIN and figure is invented (docs/ga-samples).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { gaBootPg } from './ga-pg-harness.js';
import { gaIntakePdfLines } from './ga-intake.js';
import { GA_IN_STATES } from './ga-tax-in.js';
import { gaIntakeRead } from '../../client/src/lib/general-accounting/intake.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const PDF = fs.readFileSync(new URL('../../docs/ga-samples/demo-purchase-invoice.pdf', import.meta.url));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a picture of a bill (Demo)')]);

let h;
let CI;
const L = {};
let docId;
let fields;
const call = (method, url, body, who = 'acct') => h.call(method, url, body, who);
const ok = async (method, url, body, who = 'acct') => {
  const r = await call(method, url, body, who);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)?.slice(0, 600)}`);
  return r.body;
};
const upload = (file, name, kind = 'invoice', who = 'acct') => call('POST', '/general-accounting/intake/documents',
  { book_id: CI, kind, file_name: name, content_base64: file.toString('base64') }, who);
const review = over => ({
  kind: 'purchase', party_ledger_id: L.grey, date: '2027-01-05', bill_no: 'GBP/26-27/0415', bill_date: '2026-11-19', ledger_id: L.board,
  hsn_sac: '4810', taxable_paise: 12500000, gst_rate: 18, rate_confirmed: true, total_paise: 14750000, party_gstin: '06AABCG4321T1ZC',
  party_name: 'Greyleaf Boards Pvt Ltd (Demo)', narration: 'Duplex board (Demo)', client_key: randomUUID(), ...over,
});

before(async () => {
  if (!ON) return;
  h = await gaBootPg('intake');
  ({ CI } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const groups = Object.fromEntries((await h.call('GET', `/general-accounting/books/${CI}/groups`)).body.groups.map(g => [g.name, g.id]));
  const ledger = async (group, name, fields = {}) => {
    const r = await h.call('POST', '/general-accounting/ledgers', { book_id: CI, group_id: groups[group], name, ...fields }, 'acct');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.ledger.id;
  };
  L.grey = await ledger('Sundry Creditors', 'Greyleaf Boards Pvt Ltd (Demo)', { gstin: '06AABCG4321T1ZC', credit_days: 30 });
  L.north = await ledger('Sundry Debtors', 'Northwind Remedies Pvt Ltd (Demo)', { gstin: '02AAACN1234Q1ZM' });
  L.board = await ledger('Purchase Accounts', 'Board Purchases (Demo)');
  L.inIgst = await ledger('Duties & Taxes', 'Input IGST (Demo)', { tax_role: 'input_igst' });
  L.inCgst = await ledger('Duties & Taxes', 'Input CGST (Demo)', { tax_role: 'input_cgst' });
  L.inSgst = await ledger('Duties & Taxes', 'Input SGST (Demo)', { tax_role: 'input_sgst' });
  L.bank = await ledger('Bank Accounts', 'Demo Bank Current A/c (Demo)');
});
after(async () => { await h?.close(); });

test('upload: the sample invoice kept as a new inbox document, served back byte for byte, and kept once when sent again', gate, async () => {
  const r = await upload(PDF, 'demo-purchase-invoice.pdf');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const doc = r.body.document;
  docId = doc.id;
  assert.deepEqual([doc.status, doc.kind, doc.mime, doc.size_bytes, doc.from_inbox, doc.extracted, r.body.existing], ['new', 'invoice', 'application/pdf', PDF.length, true, null, false]);
  const res = await fetch(`${h.base}/general-accounting/intake/documents/${docId}/file`, { headers: { authorization: `Bearer ${h.users.viewer.token}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(PDF));
  const again = await upload(PDF, 'the same invoice, renamed.pdf');
  assert.equal(again.body.existing, true);
  assert.equal(again.body.document.id, docId);
  assert.match(again.body.warnings[0], /already in the books as demo-purchase-invoice\.pdf, uploaded by Test Accountant/);
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_documents WHERE sha256 = $1', [doc.sha256])).n, 1);
  const audit = await h.db.q(`SELECT action, source FROM ga_audit_log WHERE entity = 'document' AND entity_id = $1`, [docId]);
  assert.deepEqual(audit.map(a => [a.action, a.source]), [['upload', 'ui']]);
});

test('upload refusals: a file that is not a PDF or a picture, a picture that is not one, a checksum that does not match', gate, async () => {
  const text = await upload(Buffer.from('plain words'), 'notes.txt');
  assert.equal(text.status, 400);
  assert.match(text.body.error, /The inbox reads PDFs and pictures/);
  const fake = await upload(Buffer.from('not a picture'), 'bill.png');
  assert.equal(fake.status, 400);
  const sum = await call('POST', '/general-accounting/intake/documents', { book_id: CI, kind: 'bill', file_name: 'b.png', content_base64: PNG.toString('base64'), sha256: '0'.repeat(64) });
  assert.equal(sum.status, 400);
  assert.match(sum.body.error, /The file changed on its way/);
  assert.equal((await call('POST', '/general-accounting/intake/documents', { book_id: CI, kind: 'payslip', file_name: 'a.pdf', content_base64: PDF.toString('base64') })).status, 400);
});

test('extraction: what the browser read saved with its confidence and source; a viewer may not; the inbox lists it', gate, async () => {
  const { pages, count } = await gaIntakePdfLines(PDF);
  const read = gaIntakeRead(pages, { states: GA_IN_STATES });
  fields = read.fields;
  const body = { engine: 'pdf_text', pages: count, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings };
  assert.equal((await call('PUT', `/general-accounting/intake/documents/${docId}/extraction`, body, 'viewer')).status, 403);
  const saved = (await ok('PUT', `/general-accounting/intake/documents/${docId}/extraction`, body)).document;
  assert.equal(saved.status, 'extracted');
  assert.equal(saved.extraction_engine, 'pdf.js text layer (this computer)');
  assert.deepEqual(saved.extracted.fields.party_gstin.value, '06AABCG4321T1ZC');
  assert.equal(saved.extracted.fields.total_paise.snippet, 'Invoice Total 1,47,500.00');
  const bad = await call('PUT', `/general-accounting/intake/documents/${docId}/extraction`, { engine: 'pdf_text', fields: { total_paise: { value: 12.5 } } });
  assert.equal(bad.status, 400);
  const unknown = await call('PUT', `/general-accounting/intake/documents/${docId}/extraction`, { engine: 'pdf_text', fields: { pan: { value: 'X' } } });
  assert.match(unknown.body.error, /pan is not one of them/);
  const list = await ok('GET', `/general-accounting/intake/documents?book=${CI}`);
  const row = list.documents.find(d => d.id === docId);
  assert.deepEqual([row.party_name, row.invoice_no, row.total_paise, row.read], ['Greyleaf Boards Pvt Ltd (Demo)', 'GBP/26-27/0415', 14750000, true]);
  assert.ok(row.confidence > 0.85);
  assert.equal(list.counts.review, 1);
  const audit = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'document' AND entity_id = $1 ORDER BY id`, [docId]);
  assert.deepEqual(audit.map(a => a.action), ['upload', 'extract']);
});

test('the draft: a purchase bill built by the receivables slice, the document linked to it, never posted; asked again, the same one', gate, async () => {
  const view = await ok('GET', `/general-accounting/intake/documents/${docId}`);
  assert.deepEqual(view.duplicates, [], 'nothing like it is in the books yet');
  // the preview: the receivables slice's build of the reviewed values, written nowhere; a viewer may see it
  const before = (await h.db.one('SELECT COUNT(*)::int AS n FROM ga_vouchers')).n;
  const preview = await ok('POST', `/general-accounting/intake/documents/${docId}/preview`, review(), 'viewer');
  assert.deepEqual([preview.kind, preview.preview.voucher_type, preview.preview.problems, preview.duplicates], ['purchase_bill', 'purchase', [], []]);
  assert.deepEqual([preview.preview.totals.taxable_paise, preview.preview.totals.igst_paise, preview.preview.totals.invoice_total_paise], [12500000, 2250000, 14750000]);
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_vouchers')).n, before, 'a preview writes nothing');
  const unconfirmed = await ok('POST', `/general-accounting/intake/documents/${docId}/preview`, review({ rate_confirmed: false }));
  assert.match(unconfirmed.preview.problems.map(p => p.message).join(' '), /confirm the rate/);
  const made = await ok('POST', `/general-accounting/intake/documents/${docId}/draft`, review());
  const v = made.voucher;
  assert.deepEqual([v.status, v.voucher_type, v.reference, v.party_ledger_id], ['draft', 'purchase', 'GBP/26-27/0415', L.grey]);
  const lines = await h.db.q('SELECT ledger_id, debit::text, credit::text, bill_ref, bill_date FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [v.id]);
  const party = lines.find(l => l.ledger_id === L.grey);
  assert.deepEqual([party.credit, party.bill_ref, party.bill_date], ['147500.00', 'GBP/26-27/0415', '2026-11-19']);
  assert.ok(lines.some(l => l.ledger_id === L.board && l.debit === '125000.00'));
  assert.ok(lines.some(l => l.ledger_id === L.inIgst && l.debit === '22500.00'));
  const [tax] = await h.db.q('SELECT tax_kind, direction, hsn_sac, taxable_value::text, rate::text, igst::text, party_gstin, itc_eligibility FROM ga_voucher_taxes WHERE voucher_id = $1', [v.id]);
  assert.deepEqual([tax.tax_kind, tax.direction, tax.hsn_sac, tax.taxable_value, Number(tax.rate), tax.igst, tax.party_gstin, tax.itc_eligibility],
    ['gst', 'inward', '4810', '125000.00', 18, '22500.00', '06AABCG4321T1ZC', 'eligible']);
  const doc = await h.db.one('SELECT status, voucher_id, extracted FROM ga_documents WHERE id = $1', [docId]);
  assert.deepEqual([doc.status, doc.voucher_id, doc.extracted.review.invoice_no, doc.extracted.review.reviewed_by], ['reviewed', v.id, 'GBP/26-27/0415', 'Test Accountant']);
  assert.ok(await h.db.one(`SELECT id FROM ga_links WHERE document_id = $1 AND entity = 'voucher' AND entity_id = $2`, [docId, v.id]));
  assert.equal((await h.db.one('SELECT status FROM ga_vouchers WHERE id = $1', [v.id])).status, 'draft', 'the inbox never posts');
  const again = await ok('POST', `/general-accounting/intake/documents/${docId}/draft`, review());
  assert.deepEqual([again.existing, again.voucher.id], [true, v.id]);
  const audit = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'document' AND entity_id = $1 ORDER BY id`, [docId]);
  assert.deepEqual(audit.map(a => a.action), ['upload', 'extract', 'link', 'draft']);
  // the voucher view shows the document among the voucher's own (the RecordPanel reads ga_links)
  const listed = await ok('GET', `/general-accounting/intake/documents?book=${CI}&view=drafted`);
  assert.deepEqual(listed.documents.map(d => [d.id, d.voucher.status]), [[docId, 'draft']]);
});

test('duplicates: another document of the same GSTIN and invoice number is found against the draft, and asked about before its own', gate, async () => {
  const pic = await upload(PNG, 'photo-of-the-same-bill.png', 'bill');
  assert.equal(pic.status, 200);
  const id = pic.body.document.id;
  await ok('PUT', `/general-accounting/intake/documents/${id}/extraction`, { engine: 'ocr', pages: 1, fields: {
    party_gstin: fields.party_gstin, invoice_no: fields.invoice_no, invoice_date: fields.invoice_date, total_paise: fields.total_paise,
  } });
  const view = await ok('GET', `/general-accounting/intake/documents/${id}`);
  // each thing found is listed once, under the strongest reason: the first document and its draft, by GSTIN and invoice number
  assert.deepEqual(view.duplicates.map(d => [d.kind, d.document?.id ?? null, d.voucher?.status ?? null]),
    [['gstin_invoice', docId, null], ['gstin_invoice', null, 'draft']]);
  const refused = await call('POST', `/general-accounting/intake/documents/${id}/draft`, review());
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'GA_EXISTS');
  assert.match(refused.body.error, /This looks like something already in the books/);
  assert.ok(refused.body.duplicates.length >= 2);
  // and by amount, date and party alone, against a voucher: what the screen asks with its own values, for a document that names no
  // GSTIN or invoice number
  const bare = await upload(Buffer.concat([PNG, Buffer.from(' another')]), 'unreadable-photo.png', 'bill');
  const asked = await ok('GET', `/general-accounting/intake/documents/${bare.body.document.id}/duplicates?total_paise=14750000&invoice_date=2027-01-05&party_ledger_id=${L.grey}`);
  assert.deepEqual(asked.duplicates.map(d => [d.kind, d.voucher?.status]), [['amount_date_party', 'draft']]);
  assert.match(asked.duplicates[0].message, /of the same party is ₹1,47,500\.00 on 2027-01-05 too/);
  const anyway = await ok('POST', `/general-accounting/intake/documents/${id}/draft`, review({ confirm_duplicates: true, bill_no: 'GBP/26-27/0415-B' }));
  assert.equal(anyway.voucher.status, 'draft');
});

test('a receipt: a customer\'s payment advice made into a draft receipt, on account when it names no open bill', gate, async () => {
  const advice = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('payment advice (Demo)')]);
  const up = await upload(advice, 'payment-advice.pdf', 'receipt');
  const made = await ok('POST', `/general-accounting/intake/documents/${up.body.document.id}/draft`, {
    kind: 'receipt', party_ledger_id: L.north, bank_ledger_id: L.bank, amount_paise: 6000000, date: '2027-01-15', bill_no: 'NOT-A-BILL', client_key: randomUUID(),
  });
  assert.deepEqual([made.voucher.status, made.voucher.voucher_type], ['draft', 'receipt']);
  const lines = await h.db.q('SELECT ledger_id, debit::text, credit::text FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [made.voucher.id]);
  assert.deepEqual(lines, [{ ledger_id: L.bank, debit: '60000.00', credit: '0.00' }, { ledger_id: L.north, debit: '0.00', credit: '60000.00' }]);
});

test('reject and restore, with a reason; a bank statement goes to Banking; a document of another book is not there', gate, async () => {
  const up = await upload(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('a quotation (Demo)')]), 'quotation.pdf', 'other');
  const id = up.body.document.id;
  assert.equal((await call('POST', `/general-accounting/intake/documents/${id}/reject`, {})).status, 400);
  const rejected = await ok('POST', `/general-accounting/intake/documents/${id}/reject`, { reason: 'A quotation, not a bill.' });
  assert.equal(rejected.document.status, 'rejected');
  assert.match(rejected.document.notes, /Rejected by Test Accountant: A quotation, not a bill\./);
  assert.equal((await call('PUT', `/general-accounting/intake/documents/${id}/extraction`, { engine: 'manual', fields: {} })).status, 409);
  assert.equal((await ok('POST', `/general-accounting/intake/documents/${id}/restore`, {})).document.status, 'new');
  assert.equal((await call('POST', `/general-accounting/intake/documents/${docId}/reject`, { reason: 'x' })).status, 409, 'a drafted document is not rejected');
  const csv = await upload(Buffer.from('Txn Date,Description,Withdrawal,Deposit\n15/11/2026,NEFT CR DEMO,,60000.00\n'), 'statement.csv', 'bank_statement');
  assert.equal(csv.status, 200, JSON.stringify(csv.body));
  const statement = await call('POST', `/general-accounting/intake/documents/${csv.body.document.id}/draft`, review());
  assert.equal(statement.status, 409);
  assert.match(statement.body.error, /Banking/);
  assert.equal((await call('GET', `/general-accounting/intake/documents/${docId}`, null, 'plant')).status, 404);
  assert.equal((await call('GET', `/general-accounting/intake/documents/${docId}`, null, 'dpOnly')).status, 404);
  assert.equal((await call('GET', `/general-accounting/intake/documents?book=${CI}`, null, 'dpOnly')).status, 403);
  assert.equal((await call('POST', `/general-accounting/intake/documents/${docId}/draft`, review(), 'viewer')).status, 403);
});
