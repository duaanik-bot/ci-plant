// General Accounting — Tally's documents through the bill form (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Tasks 12
// and 13; design §8.8): "as in Tally", the migration commit's own way into the form, on a real database with the invented samples of
// docs/ga-samples. Every party, item and figure is invented.
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-tally-forms.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { gaTallyBoot, gaTallyChain } from './ga-pg-tally-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };
const DAYBOOK = 'demo-tally-items-daybook.xml';

// The real-books copy takes its unchecked choices as made (R1): so does every commit of this file.
const UNCHECKED = process.env.GA_MIG_UNCHECKED;
let T, h, CI, ledger, acct, md, chain, later;
before(async () => {
  if (!ON) return;
  process.env.GA_MIG_UNCHECKED = 'use';
  T = await gaTallyBoot('tally-forms');
  ({ h, CI } = T);
  chain = await gaTallyChain(T);
  const ids = new Map((await h.db.q('SELECT id, name FROM ga_ledgers WHERE book_id = $1', [CI])).map(l => [l.name, l.id]));
  ledger = name => { assert.ok(ids.has(name), name); return ids.get(name); };
  const actor = async (key, name) => ({ id: h.users[key].id, name,
    roles: (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users[key].id, CI])).roles });
  acct = await actor('acct', 'Test Accountant');
  md = await actor('md', 'Test MD');
});
after(async () => {
  if (UNCHECKED === undefined) delete process.env.GA_MIG_UNCHECKED; else process.env.GA_MIG_UNCHECKED = UNCHECKED;
  await T?.h.close();
});

// ── Task 12: as in Tally ─────────────────────────────────────────────────────────────────────

test('an as-in-Tally sales invoice is imported everywhere: source_type tally, its GUID, Tally\'s number, no double-booking refusal and no attention chip; a credit note takes the default number with Tally\'s as reference', gate, async () => {
  const { gaArapCreateEntry } = await import('./ga-arap.js');
  const { gaCreateTaxedDraft, gaSubmitVoucher } = await import('./ga-vouchers.js');
  const orchid = ledger('Orchid Pharma (Demo)');
  const salesLocal = ledger('Sales Local (Demo)');
  const [cgst, sgst, igst] = ['CGST', 'SGST', 'IGST'].map(ledger);
  // The ERP's invoices are booked into this book by its integration: switched on, with one of them posted in April.
  const on = await T.call('PUT', '/general-accounting/integrations/rules', { book_id: CI, source_type: 'sales.invoice', enabled: true, mode: 'review',
    reason: 'The ERP invoices (test)', mapping: { create_parties: true, sales_ledger: salesLocal, output_cgst: cgst, output_sgst: sgst, output_igst: igst,
      round_off: ledger('Round Off') } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const erp = await h.db.tx((qc, oc) => gaCreateTaxedDraft(qc, oc, {
    book_id: CI, voucher_type: 'sales', voucher_date: '2026-04-18', narration: 'ERP invoice (Demo)', party_ledger_id: orchid, source_type: 'sales.invoice',
    source_id: 9201, lines: [{ ledger_id: orchid, debit_paise: 11800 }, { ledger_id: salesLocal, credit_paise: 10000 }, { ledger_id: cgst, credit_paise: 900 },
      { ledger_id: sgst, credit_paise: 900 }],
  }, acct, { source: 'integration' }));
  assert.equal((await T.postEntry(erp.id)).status, 'posted');

  const form = { party_ledger_id: orchid, date: '2026-04-20', narration: 'Cartons (Demo)', reference: 'CI/26-27/9001', bill_ref: 'CI/26-27/9001',
    lines: [{ item: { source: 'product', id: T.TALLY.erp.oc101 }, ledger_id: salesLocal, hsn_sac: '48192090', qty: '10', unit: 'NOS', rate: '10',
      amount_paise: 10000, tax_type: 'taxable', gst_rate: '18' }], round_off: false };
  const asInTally = { taxes: { cgst_paise: 900, sgst_paise: 900, igst_paise: 0 }, round_off_paise: 0, tolerance_paise: 100,
    identity: { source_type: 'tally', source_key: 'demo-forms-0001', source_fingerprint: 'a'.repeat(64), issued_number: 'CI/26-27/9001', reference: 'CI/26-27/9001' } };
  const made = await h.db.tx(async (qc, oc) => {
    // made and submitted by the committing Approver, as the migration commit does; with no confirm_double_booking, which an admin would need
    const out = await gaArapCreateEntry(qc, oc, { book_id: CI, kind: 'sales_invoice', form }, md, { asInTally });
    return { ...out, posted: await gaSubmitVoucher(qc, oc, out.voucher.id, md, { source: 'import' }) };
  });
  assert.deepEqual(made.notes.map(n => n.kind), ['rates_from_tally']);
  const v = await h.db.one('SELECT number, status, source_type, source_key, source_fingerprint, reference FROM ga_vouchers WHERE id = $1', [made.voucher.id]);
  assert.deepEqual(v, { number: 'CI/26-27/9001', status: 'posted', source_type: 'tally', source_key: 'demo-forms-0001', source_fingerprint: 'a'.repeat(64),
    reference: 'CI/26-27/9001' }, "Tally's number, its GUID, imported");
  const audit = await h.db.q(`SELECT source FROM ga_audit_log WHERE entity = 'arap_entry' AND action = 'create' AND entity_id = $1`, [made.voucher.id]);
  assert.deepEqual(audit.map(a => a.source), ['import']);
  assert.ok(await h.db.one('SELECT id FROM ga_arap_forms WHERE voucher_id = $1', [made.voucher.id]), 'its form is kept, as an own entry\'s is');
  const strip = (await T.ok('GET', `/general-accounting/books/${CI}/attention?on=2026-04-30`, null, 'md')).double_booking;
  assert.deepEqual(strip, { count: 0, months: [] }, 'an imported invoice next to the ERP\'s is no booking twice');
  const own = await T.call('POST', '/general-accounting/arap/entries', { book_id: CI, kind: 'sales_invoice', client_key: randomUUID(),
    form: { party_ledger_id: orchid, date: '2026-04-21', lines: [{ item: { source: 'product', id: T.TALLY.erp.oc101 }, ledger_id: salesLocal, qty: '10', rate: '10' }] } },
  'acct');
  assert.deepEqual([own.status, own.body.code], [409, 'GA_DOUBLE_BOOKING'],
    `the book's first own invoice is still to be confirmed: the imported one is not own. ${JSON.stringify(own.body)}`);

  const note = await h.db.tx(async (qc, oc) => {
    const out = await gaArapCreateEntry(qc, oc, { book_id: CI, kind: 'credit_note', form: { party_ledger_id: orchid, date: '2026-05-10', reference: '7',
      against_voucher_id: made.voucher.id, lines: [{ item: { source: 'product', id: T.TALLY.erp.oc101 }, ledger_id: salesLocal, hsn_sac: '48192090',
        amount_paise: 1000, tax_type: 'taxable', gst_rate: '18' }], round_off: false } }, md,
    { asInTally: { taxes: { cgst_paise: 90, sgst_paise: 90, igst_paise: 0 }, round_off_paise: 0, tolerance_paise: 100,
      identity: { source_type: 'tally', source_key: 'demo-forms-0002', source_fingerprint: 'b'.repeat(64), issued_number: null, reference: '7' } } });
    return gaSubmitVoucher(qc, oc, out.voucher.id, md, { source: 'import' });
  });
  const cn = await h.db.one('SELECT number, reference, status, source_type FROM ga_vouchers WHERE id = $1', [note.id]);
  assert.equal(cn.status, 'posted');
  assert.deepEqual([cn.reference, cn.source_type], ['7', 'tally']);
  assert.notEqual(cn.number, '7', 'the default number');
  assert.ok(cn.number, 'a number of the book\'s own');
  const off = await T.call('PUT', '/general-accounting/integrations/rules', { book_id: CI, source_type: 'sales.invoice', enabled: false, reason: 'Off again (test)' });
  assert.equal(off.status, 200, JSON.stringify(off.body));
});

test('pin: routes/ga-arap.js never passes a fifth argument to gaArapCreateEntry', () => {
  const routes = new URL('./routes/', import.meta.url);
  const calls = [];
  for (const file of fs.readdirSync(routes).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(new URL(file, routes), 'utf8');
    for (let at = src.indexOf('gaArapCreateEntry('); at >= 0; at = src.indexOf('gaArapCreateEntry(', at + 1)) {
      let depth = 0;
      let args = 1;
      for (let i = at + 'gaArapCreateEntry'.length; i < src.length; i += 1) {
        const c = src[i];
        if ('([{'.includes(c)) depth += 1;
        else if (')]}'.includes(c)) { depth -= 1; if (depth === 0) break; } else if (c === ',' && depth === 1) args += 1;
      }
      calls.push({ file, args });
    }
  }
  assert.ok(calls.some(c => c.file === 'ga-arap.js'), 'the route makes entries');
  assert.deepEqual(calls.filter(c => c.args !== 4), [], 'every route passes (qc, oc, input, actor): "as in Tally" is the migration commit\'s alone');
});

// ── Task 13: committing documents through the form, with the check and the fallback ────────────────────────────────────────

const rowOf = async guid => h.db.one(`SELECT r.status, r.came_as, r.problems, r.voucher_id, v.number, v.status AS voucher_status FROM ga_import_vouchers r
  LEFT JOIN ga_vouchers v ON v.id = r.voucher_id WHERE r.source_key = $1 ORDER BY r.id DESC LIMIT 1`, [guid]);
const linesOf = voucherId => h.db.q(`SELECT line_no, kind, item_source, item_id, qty, taxable, order_line_id, against_line_id FROM ga_arap_lines
  WHERE voucher_id = $1 ORDER BY line_no`, [voucherId]);
const postedOf = async voucherId => Object.fromEntries((await h.db.q(`SELECT g.name, SUM(round(l.debit * 100))::bigint AS dr, SUM(round(l.credit * 100))::bigint AS cr
  FROM ga_voucher_lines l JOIN ga_ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = $1 GROUP BY g.name`, [voucherId])).map(r => [r.name, [Number(r.dr), Number(r.cr)]]));
const orderLines = async orderNo => h.db.q(`SELECT ol.id, ol.line_no, ol.item_source, ol.item_id, ol.qty, ol.closed_qty, ol.closed_reason FROM ga_sales_order_lines ol
  JOIN ga_sales_orders o ON o.id = ol.order_id WHERE o.book_id = $1 AND o.order_no = $2 AND o.source_type = 'tally' ORDER BY ol.line_no`, [CI, orderNo]);
const pendingOf = async orderNo => {
  const [o] = await h.db.q(`SELECT id FROM ga_sales_orders WHERE book_id = $1 AND order_no = $2 AND source_type = 'tally'`, [CI, orderNo]);
  return (await T.ok('GET', `/general-accounting/sales-orders/${o.id}`)).lines;
};
const codesOf = r => r.problems.map(p => p.code);
// Extra entries, written inline as Tally exports them (every name and figure invented).
const RATES = '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>CGST</GSTRATEDUTYHEAD><GSTRATE> 9</GSTRATE></RATEDETAILS.LIST>'
  + '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>SGST/UTGST</GSTRATEDUTYHEAD><GSTRATE> 9</GSTRATE></RATEDETAILS.LIST>'
  + '<RATEDETAILS.LIST><GSTRATEDUTYHEAD>IGST</GSTRATEDUTYHEAD><GSTRATE> 18</GSTRATE></RATEDETAILS.LIST>';
const tray = (qty, paise, sign, order = '') => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Lotus Biscuit Tray (Demo)</STOCKITEMNAME><GSTOVRDNTAXABILITY>Taxable</GSTOVRDNTAXABILITY>
  <GSTHSNNAME>48192090</GSTHSNNAME><ISDEEMEDPOSITIVE>${sign < 0 ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><RATE>10.00/NOS</RATE><AMOUNT>${paise}</AMOUNT>
  <ACTUALQTY> ${qty} NOS</ACTUALQTY><BILLEDQTY> ${qty} NOS</BILLEDQTY>${order ? `<BATCHALLOCATIONS.LIST><ORDERNO>${order}</ORDERNO><AMOUNT>${paise}</AMOUNT></BATCHALLOCATIONS.LIST>` : ''}
  <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales Interstate (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>${sign < 0 ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${paise}</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
  ${RATES}</ALLINVENTORYENTRIES.LIST>`;
// Invented IRNs (64 hex characters) for the two entries below: the sale's live, the note's cancelled in Tally.
const IRN_13 = `13${'ab'.repeat(31)}`;
const IRN_CN_13 = `c3${'de'.repeat(31)}`;
// A sale to Lotus whose bill is a New Ref beside an Agst Ref (an advance): it falls back with BILLS_DONT_FIT, and bills 100 of LF-22's line.
const INV_13 = `<VOUCHER REMOTEID="demo-inv-0013" VCHTYPE="Sales"><DATE>20260515</DATE><GUID>demo-inv-0013</GUID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
  <VOUCHERNUMBER>CI/26-27/0013</VOUCHERNUMBER><PARTYLEDGERNAME>Lotus Foods (Demo)</PARTYLEDGERNAME><NARRATION>Trays, part against an advance (Demo)</NARRATION>
  <ISINVOICE>Yes</ISINVOICE><IRN>${IRN_13}</IRN><IRNACKNO>112610000000013</IRNACKNO><IRNACKDATE>20260515</IRNACKDATE>
  <IRNQRCODE>eyDemo.SignedQrOfInv13.Demo</IRNQRCODE><IRNCANCELLED>No</IRNCANCELLED>
  <LEDGERENTRIES.LIST><LEDGERNAME>Lotus Foods (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-1180.00</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>CI/26-27/0013</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-680.00</AMOUNT></BILLALLOCATIONS.LIST>
    <BILLALLOCATIONS.LIST><NAME>ADV-9</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>-500.00</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>IGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>180.00</AMOUNT></LEDGERENTRIES.LIST>
  ${tray(100, '1000.00', 1, 'LF-22')}</VOUCHER>`;
// A credit note against it: ten trays back, with a quantity.
const CN_13 = `<VOUCHER REMOTEID="demo-cn-0013" VCHTYPE="Credit Note"><DATE>20260518</DATE><GUID>demo-cn-0013</GUID><VOUCHERTYPENAME>Credit Note</VOUCHERTYPENAME>
  <VOUCHERNUMBER>13</VOUCHERNUMBER><REFERENCE>CI/26-27/0013</REFERENCE><PARTYLEDGERNAME>Lotus Foods (Demo)</PARTYLEDGERNAME><NARRATION>Ten trays back (Demo)</NARRATION>
  <ISINVOICE>Yes</ISINVOICE><IRN>${IRN_CN_13}</IRN><IRNACKNO>112610000000014</IRNACKNO><IRNACKDATE>20260518</IRNACKDATE>
  <IRNQRCODE>eyDemo.SignedQrOfCn13.Demo</IRNQRCODE><IRNCANCELLED>Yes</IRNCANCELLED><IRNCANCELDATE>20260519</IRNCANCELDATE>
  <IRNCANCELREASON>Wrong quantity (Demo)</IRNCANCELREASON><IRNCANCELCODE>2</IRNCANCELCODE>
  <LEDGERENTRIES.LIST><LEDGERNAME>Lotus Foods (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>118.00</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>CI/26-27/0013</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>118.00</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>IGST</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-18.00</AMOUNT></LEDGERENTRIES.LIST>
  ${tray(10, '-100.00', -1)}</VOUCHER>`;
const envelope = vouchers => `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${vouchers.map(v => `<TALLYMESSAGE>${v}</TALLYMESSAGE>`).join('')}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;

test('INV-1 came in through the form', gate, async () => {
  const r = await rowOf('demo-inv-0001');
  assert.deepEqual([r.status, r.came_as, r.voucher_status, r.number], ['imported', 'form', 'posted', 'CI/26-27/0001'], JSON.stringify(r.problems));
  const [po1, po2] = await orderLines('PO-7001');
  const E = T.TALLY.erp;
  assert.deepEqual((await linesOf(r.voucher_id)).map(l => [l.kind, l.item_source, l.item_id, Number(l.qty), l.order_line_id]),
    [['item', 'product', E.oc101, 10000, po1.id], ['item', 'product', E.oc102, 3000, po2.id]], "OC-101, OC-102 and PO-7001's lines");
  assert.deepEqual((await pendingOf('PO-7001')).slice(0, 2).map(l => l.pending_e3), [0, 2000000], 'pending is 0 and 2,000');
  assert.deepEqual(await postedOf(r.voucher_id), { 'Orchid Pharma (Demo)': [3988400, 0], CGST: [0, 304200], SGST: [0, 304200], 'Sales Local (Demo)': [0, 3380000] },
    "its accounts are its plan's");
  assert.ok(await h.db.one('SELECT id FROM ga_arap_forms WHERE voucher_id = $1', [r.voucher_id]), 'its form is kept');
  assert.ok(!codesOf(r).includes('FORM_FALLBACK'));
});

test('CN-1 names INV-1 and its first line; DN-1 names PUR-1 and item 6\'s line', gate, async () => {
  const inv1 = await rowOf('demo-inv-0001');
  const cn = await rowOf('demo-cn-0001');
  assert.equal(cn.came_as, 'form', JSON.stringify(cn.problems));
  assert.equal((await h.db.one('SELECT against_voucher_id FROM ga_arap_forms WHERE voucher_id = $1', [cn.voucher_id])).against_voucher_id, inv1.voucher_id);
  const [first] = await linesOf(inv1.voucher_id);
  assert.deepEqual((await linesOf(cn.voucher_id)).map(l => [l.item_id, l.against_line_id, l.qty]), [[T.TALLY.erp.oc101, (await h.db.one(
    'SELECT id FROM ga_arap_lines WHERE voucher_id = $1 AND line_no = 1', [inv1.voucher_id])).id, null]]);
  assert.equal(first.item_id, T.TALLY.erp.oc101);
  const pur1 = await rowOf('demo-pur-0001');
  const dn = await rowOf('demo-dn-0001');
  assert.equal(dn.came_as, 'form', JSON.stringify(dn.problems));
  assert.equal((await h.db.one('SELECT against_voucher_id FROM ga_arap_forms WHERE voucher_id = $1', [dn.voucher_id])).against_voucher_id, pur1.voucher_id);
  const six = (await h.db.one('SELECT id FROM ga_arap_lines WHERE voucher_id = $1 AND item_id = $2', [pur1.voucher_id, T.TALLY.erp.cyan])).id;
  assert.deepEqual((await linesOf(dn.voucher_id)).map(l => [l.item_id, l.against_line_id]), [[T.TALLY.erp.cyan, six]]);
});

test('PUR-1\'s GST is on Input CGST and Input SGST', gate, async () => {
  const r = await rowOf('demo-pur-0001');
  assert.equal(r.came_as, 'form', JSON.stringify(r.problems));
  const posted = await postedOf(r.voucher_id);
  assert.deepEqual([posted['Input CGST'], posted['Input SGST'], posted.CGST ?? null], [[270600, 0], [270600, 0], null]);
  assert.deepEqual((await linesOf(r.voucher_id)).map(l => [l.kind, l.item_source]), [['item', 'material'], ['item', 'material'], ['ledger', null]]);
});

test('PUR-2 came in through the form with ledger lines only', gate, async () => {
  const r = await rowOf('demo-pur-0002');
  assert.equal(r.came_as, 'form', JSON.stringify(r.problems));
  assert.deepEqual((await linesOf(r.voucher_id)).map(l => [l.kind, Number(l.taxable)]), [['ledger', 2000]]);
});

test('PUR-3 fell back with BILLS_DONT_FIT and posted as today', gate, async () => {
  const r = await rowOf('demo-pur-0003');
  assert.deepEqual([r.status, r.came_as, r.voucher_status], ['imported', 'voucher', 'posted']);
  const fb = r.problems.find(p => p.code === 'FORM_FALLBACK');
  assert.deepEqual([fb?.level, fb?.reason], ['warning', 'BILLS_DONT_FIT']);
  assert.equal((await h.db.q('SELECT id FROM ga_arap_forms WHERE voucher_id = $1', [r.voucher_id])).length, 0, 'no form');
  assert.deepEqual(await postedOf(r.voucher_id), { 'Kraft Boards (Demo)': [0, 241900], 'Input CGST': [18450, 0], 'Input SGST': [18450, 0], 'Purchase Local (Demo)': [205000, 0] },
    "Tally's accounts, the split included");
});

test('INV-2 (the sibling) has one items_of_another_customer note; PO-6001 isn\'t in the books, so there\'s no link and one note', gate, async () => {
  const r = await rowOf('demo-inv-0002');
  assert.equal(r.came_as, 'form', JSON.stringify(r.problems));
  const notes = r.problems.filter(p => p.code === 'FORM_NOTE');
  assert.equal(notes.filter(n => n.kind === 'items_of_another_customer').length, 1, JSON.stringify(notes));
  const order = notes.filter(n => n.kind === 'order_not_in_books');
  assert.equal(order.length, 1);
  assert.match(order[0].message, /PO-6001/);
  assert.deepEqual((await linesOf(r.voucher_id)).map(l => l.order_line_id), [null, null]);
});

test('INV-3\'s round-off is Tally\'s', gate, async () => {
  const r = await rowOf('demo-inv-0003');
  assert.equal(r.came_as, 'form', JSON.stringify(r.problems));
  const posted = await postedOf(r.voucher_id);
  assert.deepEqual([posted['Round Off'], posted.IGST, posted['Lotus Foods (Demo)']], [[12, 0], [0, 140112], [918500, 0]]);
  const lf = (await linesOf(r.voucher_id)).find(l => l.item_id === chain.erp.four);
  assert.equal(lf.order_line_id, (await orderLines('LF-22'))[0].id, "the tray bills LF-22's line");
});

test('an invoice that falls back closes its order line short by its quantity, naming it', gate, async () => {
  const id = await T.uploadXml('vouchers', envelope([INV_13, CN_13]), 'later.xml');
  later = id;
  const done = await T.commitAll(id);
  assert.equal(done.failed, 0);
  const r = await rowOf('demo-inv-0013');
  assert.deepEqual([r.status, r.came_as, r.problems.find(p => p.code === 'FORM_FALLBACK')?.reason], ['imported', 'voucher', 'BILLS_DONT_FIT']);
  const [lf] = await orderLines('LF-22');
  assert.deepEqual([Number(lf.closed_qty), lf.closed_reason], [100, 'Billed by CI/26-27/0013 in Tally, which came in without its lines']);
  const audit = await h.db.q(`SELECT source, after FROM ga_audit_log WHERE entity = 'sales_order' AND action = 'close' AND (after->>'line_id')::int = $1`, [lf.id]);
  assert.deepEqual(audit.map(a => [a.source, a.after.from, a.after.voucher_id]), [['import', 'tally', r.voucher_id]]);
});

test('a re-run posts nothing and makes no second form', gate, async () => {
  const count = async () => h.db.one(`SELECT (SELECT COUNT(*) FROM ga_vouchers WHERE book_id = $1)::int AS vouchers,
    (SELECT COUNT(*) FROM ga_arap_forms WHERE book_id = $1)::int AS forms`, [CI]);
  const before = await count();
  const again = await T.upload('vouchers', DAYBOOK);
  await T.commitAll(again);
  assert.deepEqual(await count(), before);
  const rows = await h.db.q(`SELECT status FROM ga_import_vouchers WHERE import_id = $1`, [again]);
  assert.ok(rows.every(x => x.status === 'duplicate' || x.status === 'skipped'), JSON.stringify(rows));
});

test('the per-ledger reconciliation ties', gate, async () => {
  const view = await T.viewOf(chain.vouchers);
  assert.equal(view.reconciliation.ties, true, JSON.stringify(view.reconciliation.differences));
  assert.ok(view.dry_run.forms, 'the dry run says what comes through the form');
});

test('a later invoice billing PO-7001\'s pre-closed line warns order_closed and shows it over', gate, async () => {
  const [, , three] = await orderLines('PO-7001');
  const made = await T.ok('POST', '/general-accounting/arap/entries', { book_id: CI, kind: 'sales_invoice', client_key: randomUUID(), form: {
    party_ledger_id: ledger('Orchid Pharma (Demo)'), date: '2026-06-10',
    lines: [{ item: { source: three.item_source, id: three.item_id }, ledger_id: ledger('Sales Local (Demo)'), qty: '1600', rate: '1.80', order_line_id: three.id }] } });
  const kinds = made.warnings.map(w => w.kind);
  assert.ok(kinds.includes('order_closed') && kinds.includes('order_over'), JSON.stringify(kinds));
  assert.equal((await T.postEntry(made.voucher.id)).status, 'posted');
  const line = (await pendingOf('PO-7001'))[2];
  assert.deepEqual([line.pending_e3, line.over_e3], [0, 100000], 'billed 1,600 of the 1,500 left open: 100 over');
});

test('a credit note against an invoice that fell back comes in with against_voucher_id only and warns note_qty_no_line', gate, async () => {
  const inv = await rowOf('demo-inv-0013');
  const cn = await rowOf('demo-cn-0013');
  assert.deepEqual([cn.status, cn.came_as], ['imported', 'form'], JSON.stringify(cn.problems));
  assert.equal((await h.db.one('SELECT against_voucher_id FROM ga_arap_forms WHERE voucher_id = $1', [cn.voucher_id])).against_voucher_id, inv.voucher_id);
  assert.deepEqual((await linesOf(cn.voucher_id)).map(l => l.against_line_id), [null]);
  assert.ok(cn.problems.some(p => p.code === 'FORM_WARNING' && p.kind === 'note_qty_no_line'), JSON.stringify(cn.problems));
});

test('changing item 1\'s choice after posting answers takes_effect rebuild, with its posted lines', gate, async () => {
  const out = await T.ok('PUT', '/general-accounting/migration/items/choice', { book_id: CI, source_key: 'demo-item-0001', decision: 'match',
    item_source: 'product', item_id: T.TALLY.erp.oc102 });
  assert.equal(out.takes_effect, 'rebuild');
  assert.ok(out.posted_lines >= 3, `INV-1, INV-2 and CN-1 name it: ${out.posted_lines}`);
});

// ── Task 14: the IRN and e-way bill as made in Tally, and the guards ───────────────────────────────────────────────────────

const gstDocsOf = async voucherId => ({
  einvoices: await h.db.q(`SELECT e.irn, e.ack_no, e.ack_date, e.signed_qr, e.mode, e.status, e.cancel_reason, to_char(e.cancelled_at, 'YYYY-MM-DD') AS cancelled_on,
      r.system, r.operation, r.provider, r.mode AS request_mode, r.status AS request_status, r.idempotency_key, r.payload, r.summary, r.gstin
    FROM ga_einvoices e JOIN ga_gst_requests r ON r.id = e.request_id WHERE e.voucher_id = $1 ORDER BY e.id`, [voucherId]),
  ewaybills: await h.db.q(`SELECT w.ewb_no, w.ewb_date, w.valid_upto, w.transport, w.mode, w.status, r.operation, r.provider, r.idempotency_key
    FROM ga_ewaybills w JOIN ga_gst_requests r ON r.id = w.request_id WHERE w.voucher_id = $1 ORDER BY w.id`, [voucherId]),
});
const requestCount = async () => (await h.db.one('SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1', [CI])).n;

test('INV-1\'s IRN, ack and QR are recorded under a tally request in live mode, with its e-way bill by road at 12 km', gate, async () => {
  const r = await rowOf('demo-inv-0001');
  const { einvoices, ewaybills } = await gstDocsOf(r.voucher_id);
  const { gaTaxProfileView } = await import('./ga-compliance.js');
  const gstin = (await gaTaxProfileView(h.db.q, CI)).effective.gstin;
  assert.match(gstin, /^[0-9]{2}[0-9A-Z]{13}$/, "the book's GSTIN, as a request carries it");
  assert.deepEqual(einvoices, [{ irn: '41fae053579ce0de08c7049ab06b0887f51279f8046589106be1eb21a72681ce', ack_no: '112610000000001', ack_date: '2026-04-20',
    signed_qr: 'eyDemo.SignedQrOfInv1.Demo', mode: 'live', status: 'active', cancel_reason: null, cancelled_on: null, system: 'irp', operation: 'irnRecord',
    provider: 'tally', request_mode: 'live', request_status: 'accepted', idempotency_key: 'tally:irn:demo-inv-0001', payload: {}, summary: { from: 'tally' }, gstin }]);
  assert.deepEqual(ewaybills.map(w => [w.ewb_no, w.ewb_date, w.valid_upto, w.transport.mode_label, w.transport.distance_km, w.transport.vehicle_no, w.mode,
    w.status, w.operation, w.provider, w.idempotency_key]),
  [['123456789012', '2026-04-20', '2026-04-21', 'Road', 12, 'PB10AB1234', 'live', 'active', 'ewbRecord', 'tally', 'tally:ewb:demo-inv-0001:1']]);
  // whether it came through the form or fell back: CN-1 came through it, the sale of CI/26-27/0013 fell back
  assert.equal((await gstDocsOf((await rowOf('demo-cn-0001')).voucher_id)).einvoices[0]?.irn, 'f4b5f0c079af133761289ac170af4521148d76156e85740b62e8d46fe2f31be2');
  assert.deepEqual((await gstDocsOf((await rowOf('demo-inv-0013')).voucher_id)).einvoices.map(e => [e.irn, e.status]), [[IRN_13, 'active']]);
});

test('the entry view shows them, and the print model has the QR', gate, async () => {
  const r = await rowOf('demo-inv-0001');
  const view = await T.ok('GET', `/general-accounting/arap/entries/${r.voucher_id}?book=${CI}`);
  assert.deepEqual([view.einvoice?.irn?.slice(0, 8), view.einvoice?.mode, view.ewaybill?.ewb_no], ['41fae053', 'live', '123456789012']);
  const { gaInvoicePrintModel, GA_INVOICE_COPIES } = await import('../../client/src/lib/general-accounting/invoice-print.js');
  const model = gaInvoicePrintModel(view, { copy: GA_INVOICE_COPIES[0] });
  assert.deepEqual([model.irn?.qr, model.irn?.ack_no, model.irn?.test], ['eyDemo.SignedQrOfInv1.Demo', '112610000000001', false]);
});

test('cancel, fetch, extend and vehicle are refused GA_GST_DOC_IMPORTED and log no request', gate, async () => {
  const r = await rowOf('demo-inv-0001');
  const before = await requestCount();
  const base = `/general-accounting/books/${CI}/gst-link/vouchers/${r.voucher_id}`;
  const asks = [['/irn/cancel', { reason_code: 1, remark: 'Test (Demo)' }], ['/irn/fetch', {}],
    ['/ewb/extend', { remaining_km: 5, reason_code: 1, remark: 'Test (Demo)', from_place: 'Mohali' }], ['/ewb/cancel', { reason_code: 1, remark: 'Test (Demo)' }],
    ['/ewb/vehicle', { vehicle_no: 'PB10AB9999', from_place: 'Mohali', reason_code: 1, remark: 'Test (Demo)' }], ['/irn', {}], ['/ewb', {}]];
  for (const [path, body] of asks) {
    const res = await T.call('POST', base + path, { ...body, idempotency_key: `test-${randomUUID()}` }, 'md');
    assert.deepEqual([res.status, res.body.code], [409, 'GA_GST_DOC_IMPORTED'], `${path}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /imported from Tally/);
  }
  assert.equal(await requestCount(), before, 'no request logged');
});

test('a re-run records nothing twice', gate, async () => {
  const counts = () => h.db.one(`SELECT (SELECT COUNT(*) FROM ga_einvoices WHERE book_id = $1)::int AS e, (SELECT COUNT(*) FROM ga_ewaybills WHERE book_id = $1)::int AS w,
    (SELECT COUNT(*) FROM ga_gst_requests WHERE book_id = $1)::int AS r`, [CI]);
  const before = await counts();
  await T.commitAll(await T.upload('vouchers', DAYBOOK));
  assert.deepEqual(await counts(), before, 'a second import of the file');
  const { gaRecordTallyDocs } = await import('./ga-gst-docs.js');
  const r = await rowOf('demo-inv-0001');
  const { header } = await h.db.one(`SELECT header FROM ga_import_vouchers WHERE source_key = 'demo-inv-0001' AND voucher_id IS NOT NULL ORDER BY id LIMIT 1`);
  const out = await h.db.tx((qc, oc) => gaRecordTallyDocs(qc, oc, { bookId: CI, voucherId: r.voucher_id, guid: 'demo-inv-0001', header }, md));
  assert.deepEqual([out.irn?.made, out.ewb.map(w => w.made)], [false, [false]]);
  assert.deepEqual(await counts(), before, 'the record asked again');
});

test('an IRN cancelled in Tally is recorded cancelled', gate, async () => {
  const { einvoices } = await gstDocsOf((await rowOf('demo-cn-0013')).voucher_id);
  assert.deepEqual(einvoices.map(e => [e.irn, e.status, e.cancelled_on, e.cancel_reason, e.operation]),
    [[IRN_CN_13, 'cancelled', '2026-05-19', 'Cancelled in Tally (code 2): Wrong quantity (Demo)', 'irnRecord']]);
});

test('an e-way bill block with no number (Tally kept only its transport details) records nothing and says nothing', gate, async () => {
  const { gaRecordTallyDocs } = await import('./ga-gst-docs.js');
  const r = await rowOf('demo-inv-0001');
  const counts = () => h.db.one(`SELECT (SELECT COUNT(*) FROM ga_ewaybills WHERE book_id = $1)::int AS w, (SELECT COUNT(*) FROM ga_gst_requests WHERE book_id = $1)::int AS r`, [CI]);
  const before = await counts();
  const header = { irn: null, ewb: [{ number: '', date: null, distance_km: 12, mode: 'road', from_place: 'Mohali (Demo)', to_place: 'Ludhiana (Demo)' }] };
  const out = await h.db.tx((qc, oc) => gaRecordTallyDocs(qc, oc, { bookId: CI, voucherId: r.voucher_id, guid: 'demo-inv-blank-ewb', header }, md));
  assert.deepEqual([out.ewb, out.notes], [[], []], 'no e-way bill was made: nothing to record, and no "isn\'t 12 digits" note');
  assert.deepEqual(await counts(), before);
});

test('the bulk e-invoice export leaves INV-1 out', gate, async () => {
  const inv1 = (await rowOf('demo-inv-0001')).voucher_id;
  const own = (await h.db.one(`SELECT id FROM ga_vouchers WHERE book_id = $1 AND voucher_type = 'sales' AND status = 'posted' AND source_type IS NULL
    ORDER BY id DESC LIMIT 1`, [CI])).id;
  const out = await T.ok('POST', '/general-accounting/gst/einvoice/export', { book_id: CI, from: '2026-04-01', to: '2026-06-30', voucher_ids: [inv1, own] }, 'md');
  assert.equal(out.left_out_imported, 1);
  assert.equal(out.json.length, 1, 'the own invoice alone');
  const only = await T.call('POST', '/general-accounting/gst/einvoice/export', { book_id: CI, from: '2026-04-01', to: '2026-06-30', voucher_ids: [inv1] }, 'md');
  assert.equal(only.status, 409);
  assert.match(only.body.error, /imported/);
});

// ── Task 15: the reconciliation's new parts ──────────────────────────────────────────────────────────────────────────────

// A sale of item 3 to Orchid, which names no order.
const INV_23 = `<VOUCHER REMOTEID="demo-inv-0023" VCHTYPE="Sales"><DATE>20260620</DATE><GUID>demo-inv-0023</GUID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
  <VOUCHERNUMBER>CI/26-27/0023</VOUCHERNUMBER><PARTYLEDGERNAME>Orchid Pharma (Demo)</PARTYLEDGERNAME><NARRATION>Strip cartons (Demo)</NARRATION><ISINVOICE>Yes</ISINVOICE>
  <LEDGERENTRIES.LIST><LEDGERNAME>Orchid Pharma (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-212.40</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>CI/26-27/0023</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-212.40</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>CGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>16.20</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>SGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>16.20</AMOUNT></LEDGERENTRIES.LIST>
  <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Para 650 Strip Carton (Demo)</STOCKITEMNAME><GSTOVRDNTAXABILITY>Taxable</GSTOVRDNTAXABILITY><GSTHSNNAME>48192090</GSTHSNNAME>
    <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><RATE>1.80/NOS</RATE><AMOUNT>180.00</AMOUNT><ACTUALQTY> 100 NOS</ACTUALQTY><BILLEDQTY> 100 NOS</BILLEDQTY>
    <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales Local (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>180.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
    ${RATES}</ALLINVENTORYENTRIES.LIST></VOUCHER>`;

test('by document, every row that came through the form ties, and PUR-3\'s lines show as not in the books', gate, async () => {
  const doc = (await T.viewOf(chain.vouchers)).reconciliation.by_document;
  assert.equal(doc.checked, 8, 'the sample\'s sales, purchases and notes (the cancelled INV-4 is no part of the books)');
  assert.equal(doc.same, 7);
  assert.deepEqual(doc.rows.map(r => [r.number, r.came_as, r.file, r.books]),
    [['3', 'voucher', { lines: 1, qty_e3: 5000, paise: 205000 }, { lines: 0, qty_e3: 0, paise: 0 }]]);
  assert.equal(doc.rows[0].row_id, (await h.db.one(`SELECT id FROM ga_import_vouchers WHERE import_id = $1 AND source_key = 'demo-pur-0003'`, [chain.vouchers])).id);
});

test('pending by order line ties, with the fallback closures counted as closed', gate, async () => {
  const { gaMigOrderReconciliation } = await import('./ga-mig-orders.js');
  const all = await gaMigOrderReconciliation(h.db.q, CI, [chain.orders, chain.vouchers, later]);
  assert.deepEqual([all.ties, all.lines], [true, []]);
  // without the later file, Tally billed nothing more of LF-22, while the books closed 100 of it short for CI/26-27/0013
  const without = await gaMigOrderReconciliation(h.db.q, CI, [chain.orders, chain.vouchers]);
  assert.equal(without.ties, false);
  assert.deepEqual(without.lines.map(l => [l.order_no, l.line_no, l.item, l.file, l.books]), [['LF-22', 1, 'Lotus Biscuit Tray (Demo)',
    { ordered: 1000, closed: 0, billed: 607, pending: 393 }, { ordered: 1000, closed: 100, billed: 607, pending: 293 }]]);
  const view = await T.viewOf(chain.orders);
  assert.equal(view.reconciliation.ties, true, JSON.stringify(view.reconciliation.lines));
});

test('by item, item 3\'s lines show as flagged until its choice is checked', gate, async () => {
  const id = await T.uploadXml('vouchers', envelope([INV_23]), 'item-three.xml');
  assert.equal((await T.commitAll(id)).failed, 0);
  const three = async () => (await T.viewOf(id)).reconciliation.by_item.find(i => i.item === 'Para 650 Strip Carton (Demo)');
  const saved = process.env.GA_MIG_UNCHECKED;
  delete process.env.GA_MIG_UNCHECKED;      // the server everywhere but the copy: an unchecked choice is undecided (R1)
  try {
    assert.deepEqual(await three(), { item: 'Para 650 Strip Carton (Demo)', item_lines: 0, flagged_lines: 1, ledger_lines: 0 });
    await T.ok('PUT', '/general-accounting/migration/items/choice', { book_id: CI, source_key: 'demo-item-0003', decision: 'match', item_source: 'product',
      item_id: chain.erp.three });
    assert.deepEqual(await three(), { item: 'Para 650 Strip Carton (Demo)', item_lines: 1, flagged_lines: 0, ledger_lines: 0 });
  } finally { process.env.GA_MIG_UNCHECKED = saved; }
  const seven = (await T.viewOf(chain.vouchers)).reconciliation.by_item.find(i => i.item === 'Freight Charges (Demo)');
  assert.deepEqual(seven, { item: 'Freight Charges (Demo)', item_lines: 0, flagged_lines: 0, ledger_lines: 1 }, 'item 7 is kept as ledger lines');
});

// R7's second half: Tally can record a pre-closure on the invoice line that bills an order (ORDERPRECLOSUREQTY on the invoice's batch
// allocation), not only on the order entry. INV-24 bills 1,000 of PO-7001's Cefix line and closes the rest; INV-25 bills 50 of the Para 650
// line, which the order entry already pre-closed, and carries a pre-closure too — the order entry's stands (never both).
const INV_24 = `<VOUCHER REMOTEID="demo-inv-0024" VCHTYPE="Sales"><DATE>20260625</DATE><GUID>demo-inv-0024</GUID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
  <VOUCHERNUMBER>CI/26-27/0024</VOUCHERNUMBER><PARTYLEDGERNAME>Orchid Pharma (Demo)</PARTYLEDGERNAME><NARRATION>The last cartons, the rest closed (Demo)</NARRATION><ISINVOICE>Yes</ISINVOICE>
  <LEDGERENTRIES.LIST><LEDGERNAME>Orchid Pharma (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-3658.00</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>CI/26-27/0024</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-3658.00</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>CGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>279.00</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>SGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>279.00</AMOUNT></LEDGERENTRIES.LIST>
  <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Cefix 200 mg 10x10 Carton (Demo)</STOCKITEMNAME><GSTOVRDNTAXABILITY>Taxable</GSTOVRDNTAXABILITY><GSTHSNNAME>48192090</GSTHSNNAME>
    <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><RATE>3.10/NOS</RATE><AMOUNT>3100.00</AMOUNT><ACTUALQTY> 1000 NOS</ACTUALQTY><BILLEDQTY> 1000 NOS</BILLEDQTY>
    <BATCHALLOCATIONS.LIST><GODOWNNAME>Main Location</GODOWNNAME><BATCHNAME>Primary Batch</BATCHNAME><ORDERNO>PO-7001</ORDERNO><ORDERDUEDATE P="5-May-26">5-May-26</ORDERDUEDATE>
      <ORDERPRECLOSUREQTY> 1000 NOS</ORDERPRECLOSUREQTY><ORDERPRECLOSUREDATE>20260625</ORDERPRECLOSUREDATE><ORDERCLOSUREREASON>Rest taken from stock (Demo)</ORDERCLOSUREREASON>
      <AMOUNT>3100.00</AMOUNT><ACTUALQTY> 1000 NOS</ACTUALQTY><BILLEDQTY> 1000 NOS</BILLEDQTY></BATCHALLOCATIONS.LIST>
    <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales Local (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>3100.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
    ${RATES}</ALLINVENTORYENTRIES.LIST></VOUCHER>`;
const INV_25 = `<VOUCHER REMOTEID="demo-inv-0025" VCHTYPE="Sales"><DATE>20260626</DATE><GUID>demo-inv-0025</GUID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
  <VOUCHERNUMBER>CI/26-27/0025</VOUCHERNUMBER><PARTYLEDGERNAME>Orchid Pharma (Demo)</PARTYLEDGERNAME><NARRATION>Strip cartons (Demo)</NARRATION><ISINVOICE>Yes</ISINVOICE>
  <LEDGERENTRIES.LIST><LEDGERNAME>Orchid Pharma (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-106.20</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>CI/26-27/0025</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-106.20</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>CGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>8.10</AMOUNT></LEDGERENTRIES.LIST>
  <LEDGERENTRIES.LIST><LEDGERNAME>SGST</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>8.10</AMOUNT></LEDGERENTRIES.LIST>
  <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Para 650 Strip Carton (Demo)</STOCKITEMNAME><GSTOVRDNTAXABILITY>Taxable</GSTOVRDNTAXABILITY><GSTHSNNAME>48192090</GSTHSNNAME>
    <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><RATE>1.80/NOS</RATE><AMOUNT>90.00</AMOUNT><ACTUALQTY> 50 NOS</ACTUALQTY><BILLEDQTY> 50 NOS</BILLEDQTY>
    <BATCHALLOCATIONS.LIST><GODOWNNAME>Main Location</GODOWNNAME><BATCHNAME>Primary Batch</BATCHNAME><ORDERNO>PO-7001</ORDERNO><ORDERDUEDATE P="30 Days">30 Days</ORDERDUEDATE>
      <ORDERPRECLOSUREQTY> 50 NOS</ORDERPRECLOSUREQTY><ORDERPRECLOSUREDATE>20260626</ORDERPRECLOSUREDATE><ORDERCLOSUREREASON>Closed again (Demo)</ORDERCLOSUREREASON>
      <AMOUNT>90.00</AMOUNT><ACTUALQTY> 50 NOS</ACTUALQTY><BILLEDQTY> 50 NOS</BILLEDQTY></BATCHALLOCATIONS.LIST>
    <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales Local (Demo)</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>90.00</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
    ${RATES}</ALLINVENTORYENTRIES.LIST></VOUCHER>`;

test("an invoice line's pre-closure closes its order line short, unless the order entry pre-closed it (R7: never both)", gate, async () => {
  const id = await T.uploadXml('vouchers', envelope([INV_24, INV_25]), 'preclosed.xml');
  const done = await T.commitAll(id);
  assert.equal(done.failed, 0);
  for (const g of ['demo-inv-0024', 'demo-inv-0025']) assert.equal((await rowOf(g)).came_as, 'form', g);
  const po = await orderLines('PO-7001');
  const cefix = po.find(l => Number(l.line_no) === 2), para = po.find(l => Number(l.line_no) === 3);
  assert.deepEqual([Number(cefix.closed_qty), cefix.closed_reason], [1000, 'Closed in Tally on 2026-06-25: Rest taken from stock (Demo)']);
  assert.deepEqual([Number(para.closed_qty), para.closed_reason], [500, 'Closed in Tally on 2026-06-01: Customer cut the order'], "the order entry's own pre-closure stands");
  const rec = (await T.viewOf(chain.orders)).reconciliation;
  assert.deepEqual([rec.ties, rec.lines], [true, []], "the file side counts the invoice line's pre-closure too");
});

test("an imported document's advice that can't be acted on is one note per kind, naming its lines; what can be acted on stays a warning (final review I4)", gate, async () => {
  const folded = ['item_default_changed', 'no_uqc', 'no_hsn', 'on_account_available', 'credit_limit'];
  const rows = await h.db.q(`SELECT source_key, problems FROM ga_import_vouchers WHERE import_id = $1 AND came_as = 'form'`, [chain.vouchers]);
  const warned = rows.flatMap(r => r.problems.filter(p => p.code === 'FORM_WARNING' && folded.includes(p.kind)).map(p => `${r.source_key} ${p.kind}`));
  assert.deepEqual(warned, [], 'none of these is a warning on an imported document');
  const notesOf = (key, kind) => rows.find(r => r.source_key === key).problems.filter(p => p.code === 'FORM_NOTE' && p.kind === kind);
  const pur1 = notesOf('demo-pur-0001', 'item_default_changed');
  assert.deepEqual([pur1.length, pur1[0]?.lines], [1, [1, 2]], "one note for PUR-1's two lines whose unit isn't the ERP item's");
  const dn1 = notesOf('demo-dn-0001', 'item_default_changed');
  assert.deepEqual([dn1.length, dn1[0]?.lines], [1, [1]], "DN-1's line whose unit isn't the ERP item's: a note");
});
