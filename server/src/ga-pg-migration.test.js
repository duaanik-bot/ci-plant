// Migration from Tally and spreadsheets (S7b, design 2026-11-20 §8.8) against a real Postgres, through the API: the sample Tally masters
// and Day Book (docs/ga-samples) uploaded, mapped, checked, dry-run, committed and reconciled; the vouchers posted through the normal
// path with their GUIDs (source 'tally'), their bills raised by the receivables post hooks and their Agst Ref settled by an allocation
// plan; a second commit and a second upload posting nothing twice; a spreadsheet import making a ledger "under a group"; the openings
// handed to Setup › Opening Balances; who may do what; and the slice's demo seed.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-migration.test.js
//
// One boot for the file. The books begin on 1 January 2027 (the harness's books), so the sample Day Book, dated November 2026, comes
// before them: it is refused as it is, row by row, and then imported with its dates moved into January 2027. All of it is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gaBootPg } from './ga-pg-harness.js';
import { gaReadTallyXml, gaTallyUploadBody } from '../../client/src/lib/general-accounting/tally-xml.js';
import { gaCsvRows, gaSheetUploadBody, gaSheetVouchers } from '../../client/src/components/general-accounting/intake/sheet.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

const SAMPLES = new URL('../../docs/ga-samples/', import.meta.url);
const MASTERS = fs.readFileSync(new URL('demo-tally-masters.xml', SAMPLES), 'utf8');
const DAYBOOK = fs.readFileSync(new URL('demo-tally-daybook.xml', SAMPLES), 'utf8');
const JANUARY = DAYBOOK.replace(/<DATE>202611(\d\d)<\/DATE>/g, '<DATE>202701$1</DATE>');

let h;
let CI, DP;
const call = (method, url, body, who = 'md') => h.call(method, url, body, who);
const ok = async (method, url, body, who = 'md') => {
  const r = await call(method, url, body, who);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)?.slice(0, 600)}`);
  return r.body;
};
const upload = (book, xml, purpose, fileName, who = 'md') => ok('POST', '/general-accounting/migration/imports',
  gaTallyUploadBody({ bookId: book, read: gaReadTallyXml(xml), purpose, fileName }), who);
const commitAll = async (id, who = 'md') => {
  let last;
  for (let i = 0; i < 20; i += 1) {
    last = await ok('POST', `/general-accounting/migration/imports/${id}/commit`, {}, who);
    if (!last.remaining) break;
  }
  return last;
};
const ledgerNamed = (book, name) => h.db.one('SELECT * FROM ga_ledgers WHERE book_id = $1 AND name = $2', [book, name]);

before(async () => {
  if (!ON) return;
  h = await gaBootPg('migration');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
});
after(async () => { await h?.close(); });

test('the slice migration: the maps table with row-level security, its keys and its one-target rule, idempotent on a replay', gate, async () => {
  const t = await h.db.one(`SELECT relrowsecurity FROM pg_class WHERE relname = 'ga_import_maps'`);
  assert.equal(t.relrowsecurity, true);
  const cons = (await h.db.q(`SELECT conname FROM pg_constraint WHERE conrelid = 'ga_import_maps'::regclass ORDER BY conname`)).map(c => c.conname);
  for (const name of ['ga_import_maps_ledger_book_fk', 'ga_import_maps_group_book_fk', 'ga_import_maps_one_target']) assert.ok(cons.includes(name), name);
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, target_type) VALUES ($1, 'ledger', 'x', 'x', 'sales')`, [CI]),
    e => e.constraint === 'ga_import_maps_one_target');
  const shape = () => h.db.q(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'ga_import_maps'::regclass ORDER BY 1`);
  const before = await shape();
  await h.db.init();
  assert.deepEqual(await shape(), before);
});

test('masters: staged and checked at upload — the group to make, every ledger to make under its Tally group, the openings shown', gate, async () => {
  const view = await upload(CI, MASTERS, 'masters', 'demo-tally-masters.xml');
  assert.equal(view.import.purpose, 'masters');
  assert.deepEqual(view.counts, { total: 14, ok: 14, error: 0, duplicate: 0, skipped: 0, imported: 0, warnings: 0 });
  assert.deepEqual(view.dry_run.groups_to_create, [{ name: 'Factory Expenses (Demo)', parent: 'Direct Expenses' }]);
  assert.equal(view.dry_run.ledgers_to_create.length, 13);
  assert.deepEqual(view.dry_run.openings, { ledgers: 2, dr_paise: 11800000, cr_paise: 23600000, difference_paise: -11800000, bills: 0 });
  const north = view.rows.find(r => r.name === 'Northwind Remedies Pvt Ltd (Demo)');
  assert.match(north.problems.map(p => p.message).join(' '), /Opening balance ₹1,18,000\.00 Dr/);
  assert.equal(view.needs.admin, true, 'making a group needs an Admin');
});

test('masters: an accountant may not make groups; the MD commits; GSTIN, PAN, state, registration and tax roles land on the ledgers', gate, async () => {
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  const id = imports.find(i => i.purpose === 'masters').id;
  const refused = await call('POST', `/general-accounting/migration/imports/${id}/commit`, {}, 'acct');
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /Making groups needs a General Accounting Admin/);
  const done = await commitAll(id);
  assert.equal(done.finished, true);
  assert.deepEqual(done.status_counts, { ok: 0, error: 0, duplicate: 0, skipped: 0, imported: 14 });
  const group = await h.db.one(`SELECT g.name, p.name AS parent, g.nature FROM ga_groups g JOIN ga_groups p ON p.id = g.parent_id WHERE g.book_id = $1 AND g.name = 'Factory Expenses (Demo)'`, [CI]);
  assert.deepEqual(group, { name: 'Factory Expenses (Demo)', parent: 'Direct Expenses', nature: 'expense' });
  const grey = await ledgerNamed(CI, 'Greyleaf Boards Pvt Ltd (Demo)');
  assert.deepEqual([grey.gstin, grey.pan, grey.state_code, grey.gst_registration, grey.tally_name], ['06AABCG4321T1ZC', 'AABCG4321T', '06', 'regular', 'Greyleaf Boards Pvt Ltd (Demo)']);
  assert.equal((await ledgerNamed(CI, 'Output IGST (Demo)')).tax_role, 'output_igst');
  assert.equal((await ledgerNamed(CI, 'Input IGST (Demo)')).tax_role, 'input_igst');
  assert.equal((await ledgerNamed(CI, 'TDS Payable - Contractors (Demo)')).tax_role, 'tds_payable');
  assert.equal((await h.db.one(`SELECT g.name FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id WHERE l.book_id = $1 AND l.name = 'Freight Inward (Demo)'`, [CI])).name,
    'Factory Expenses (Demo)', 'a ledger under a group the same import made');
  const view = await ok('GET', `/general-accounting/migration/imports/${id}`);
  assert.equal(view.import.status, 'used');
  assert.deepEqual(view.reconciliation, { groups: { file: 1, books: 1 }, ledgers: { file: 13, books: 13 }, missing: [], ties: true });
  const audit = await h.db.q(`SELECT action, source FROM ga_audit_log WHERE entity = 'import' AND entity_id = $1 ORDER BY id`, [id]);
  assert.deepEqual(audit.map(a => a.action), ['upload', 'commit']);
  assert.ok(audit.every(a => a.source === 'import'));
  // the same file again: everything is already there, nothing to make
  const again = await upload(CI, MASTERS, 'masters', 'demo-tally-masters.xml');
  assert.deepEqual([again.counts.ok, again.counts.duplicate], [0, 14]);
});

test('committing the masters gives the created ledger its two addresses', gate, async () => {
  // plan 2026-11-23-ga-own-invoicing Task 13 (design §8.17): Bluepeak's two Tally mailing sets, its older Himachal one and its Punjab one
  const blue = await ledgerNamed(CI, 'Bluepeak Pharma LLP (Demo)');
  const rows = await h.db.q(
    `SELECT id, label, print_name, line1, line2, place, pin, state_code, gstin, default_billing, default_shipping, active, source
       FROM ga_party_addresses WHERE ledger_id = $1 ORDER BY id`, [blue.id]);
  assert.deepEqual(rows.map(a => [a.label, a.line1, a.line2, a.place, a.pin, a.state_code, a.gstin, a.default_billing, a.default_shipping, a.source]), [
    ['Tally address 1', 'Plot 12, Demo Industrial Area', 'Phase 2', 'Baddi', '173205', '02', '02AAKFB5678R1ZS', false, false, 'tally'],
    ['Tally address 2', 'SCO 45, Demo Market (Demo)', null, 'Mohali', '160071', '03', '03AAKFB5678R1ZQ', true, true, 'tally']]);
  const audit = await h.db.q(`SELECT action, source FROM ga_audit_log WHERE entity = 'party_address' AND entity_id = ANY($1::int[]) ORDER BY id`, [rows.map(a => a.id)]);
  assert.deepEqual(audit.map(a => [a.action, a.source]), [['create', 'import'], ['create', 'import']]);
  assert.equal((await ok('GET', `/general-accounting/trade/addresses?book=${CI}&ledger=${blue.id}`)).addresses.length, 2, 'the bill forms offer them');
  // the import's row showed them for review, and a ledger that isn't a party's takes none
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  const view = await ok('GET', `/general-accounting/migration/imports/${imports.filter(i => i.purpose === 'masters').sort((a, b) => a.id - b.id)[0].id}`);
  const row = view.rows.find(r => r.name === 'Bluepeak Pharma LLP (Demo)');
  assert.deepEqual(row.addresses.map(a => a.label), ['Tally address 1', 'Tally address 2']);
  assert.equal(row.problems.find(p => p.code === 'ADDRESSES').message, '2 addresses from Tally: Tally address 2 (Punjab) is its billing and shipping address.');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_party_addresses a JOIN ga_ledgers l ON l.id = a.ledger_id
                                 WHERE l.book_id = $1 AND l.name <> 'Bluepeak Pharma LLP (Demo)'`, [CI])).n, 0);
});

test('masters: the opening balances handed to Setup › Opening Balances, as an opening import as at the day before the books begin', gate, async () => {
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  const id = imports.filter(i => i.purpose === 'masters').sort((a, b) => a.id - b.id)[0].id;
  const sent = await ok('POST', `/general-accounting/migration/imports/${id}/openings`, {});
  const opening = await ok('GET', `/general-accounting/imports/${sent.opening_import_id}`);
  assert.deepEqual([opening.import.purpose, opening.import.as_at, opening.import.status], ['opening', '2026-12-31', 'draft']);
  const rows = Object.fromEntries(opening.ledgers.map(r => [r.tally_name, [r.debit_paise, r.credit_paise, r.match_status]]));
  assert.deepEqual(rows['Northwind Remedies Pvt Ltd (Demo)'], [11800000, 0, 'matched']);
  assert.deepEqual(rows['Greyleaf Boards Pvt Ltd (Demo)'], [0, 23600000, 'matched']);
  assert.equal(opening.tie_out.ok, false, "the sample's openings do not balance, and the opening import says so: it is that import's to tie out");
  const list = await ok('GET', `/general-accounting/imports?book=${CI}&purpose=opening`);
  assert.ok(list.imports.some(i => i.id === sent.opening_import_id));
});

test('masters: openings sent on keep a ledger named like its group (a ledger, not a group\'s subtotal), so they tie', gate, async () => {
  const xml = `<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE>
    <LEDGER NAME="Fixed Assets"><PARENT>Fixed Assets</PARENT><OPENINGBALANCE>-50000.00</OPENINGBALANCE></LEDGER>
    <LEDGER NAME="Owners Capital (Demo)"><PARENT>Capital Account</PARENT><OPENINGBALANCE>50000.00</OPENINGBALANCE></LEDGER>
  </TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
  const view = await upload(DP, xml, 'masters', 'named-like-a-group.xml');
  await commitAll(view.import.id);
  assert.ok(await ledgerNamed(DP, 'Fixed Assets'), 'the ledger is made under its group of the same name');
  const sent = await ok('POST', `/general-accounting/migration/imports/${view.import.id}/openings`, {});
  const opening = await ok('GET', `/general-accounting/imports/${sent.opening_import_id}`);
  const rows = Object.fromEntries(opening.ledgers.map(r => [r.tally_name, [r.debit_paise, r.credit_paise, r.match_status]]));
  assert.deepEqual(rows['Fixed Assets'], [5000000, 0, 'matched']);
  assert.deepEqual(rows['Owners Capital (Demo)'], [0, 5000000, 'matched']);
  assert.deepEqual((opening.tie_out.problems ?? []).map(p => p.code).filter(c => c === 'TB_UNBALANCED'), []);
  assert.equal(opening.import.summary?.ignored_rows ?? 0, 0, 'nothing left out as a group\'s total');
});

test('the Day Book as it is: dated before the books begin, every voucher refused by name, and a commit posts nothing', gate, async () => {
  const view = await upload(CI, DAYBOOK, 'vouchers', 'demo-tally-daybook.xml');
  assert.deepEqual([view.counts.total, view.counts.error], [6, 6]);
  assert.ok(view.rows.every(r => r.problems.some(p => p.code === 'BEFORE_BOOKS')));
  assert.match(view.rows[0].problems.find(p => p.code === 'BEFORE_BOOKS').message, /2026-11-03 comes before the books begin on 2027-01-01/);
  const done = await ok('POST', `/general-accounting/migration/imports/${view.import.id}/commit`, {});
  assert.deepEqual([done.committed, done.remaining], [0, 0]);
  await ok('POST', `/general-accounting/migration/imports/${view.import.id}/discard`, { reason: 'Dated before the books (test).' });
});

test('the Day Book in January: types proposed from Tally\'s words, ledgers matched by their Tally names, a dry run by type and ledger', gate, async () => {
  const view = await upload(CI, JANUARY, 'vouchers', 'demo-tally-daybook.xml (January)');
  assert.deepEqual(view.mapping.voucher_types.map(t => [t.name, t.chosen, t.proposal.source]),
    [['Journal', 'journal', 'name'], ['Payment', 'payment', 'name'], ['Purchase', 'purchase', 'name'], ['Receipt', 'receipt', 'name'], ['Sales', 'sales', 'name']]);
  // the masters import remembered every ledger it made (ga_import_maps), so each is proposed from that map
  assert.ok(view.mapping.ledgers.every(l => l.chosen?.action === 'match' && l.proposal.source === 'saved'), JSON.stringify(view.mapping.ledgers));
  assert.deepEqual(view.counts, { total: 6, ok: 6, error: 0, duplicate: 0, skipped: 0, imported: 0, warnings: 0 });
  assert.deepEqual(view.dry_run.by_type.map(t => [t.voucher_type, t.count, t.total_paise]),
    [['journal', 1, 4000000], ['receipt', 1, 6000000], ['payment', 1, 15000000], ['sales', 2, 15750000], ['purchase', 1, 23600000]]);
  const bank = view.dry_run.by_ledger.find(l => l.name === 'Demo Bank Current A/c 1234');
  assert.deepEqual([bank.debit_paise, bank.credit_paise], [6000000, 15000000]);
  assert.equal(view.dry_run.gst_rows, 3);
  assert.match(view.dry_run.notes[0], /no HSN/);
});

test('the Day Book committed: an accountant may not post it; the MD does, oldest first, with GUIDs, bills, the Agst Ref plan and tax rows', gate, async () => {
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  const id = imports.find(i => i.purpose === 'vouchers' && i.status === 'draft').id;
  const refused = await call('POST', `/general-accounting/migration/imports/${id}/commit`, {}, 'acct');
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /needs an Approver/);
  const done = await commitAll(id);
  assert.deepEqual([done.status_counts.imported, done.finished], [6, true]);
  const vouchers = await h.db.q(
    `SELECT v.id, v.voucher_type, v.number, v.status, v.source_type, v.source_key, v.reference, v.self_approved, v.allocation_plan, v.voucher_date
       FROM ga_vouchers v JOIN ga_import_vouchers r ON r.voucher_id = v.id WHERE r.import_id = $1 ORDER BY v.voucher_date, v.id`, [id]);
  assert.equal(vouchers.length, 6);
  assert.ok(vouchers.every(v => v.status === 'posted' && v.source_type === 'tally' && /-0001$/.test(v.source_key)), JSON.stringify(vouchers));
  assert.deepEqual(vouchers.map(v => v.voucher_date), ['2027-01-03', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-15', '2027-01-18'], 'oldest first');
  const byType = Object.fromEntries(vouchers.map(v => [v.voucher_type === 'sales' ? `sales:${v.reference}` : v.voucher_type, v]));
  assert.equal(byType.purchase.reference, 'GBP/0412');
  assert.equal(byType.journal.self_approved, true, "a journal's rule asks for an Approver: the MD, who commits, approves it");
  // the bills the post hooks raised, and what the receipt and the payment settled through their plans
  const bill = async (ledger, ref) => h.db.one(
    `SELECT b.id, b.amount::text, b.status, b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
       FROM ga_bills b JOIN ga_ledgers l ON l.id = b.ledger_id WHERE b.book_id = $1 AND l.name = $2 AND b.bill_ref = $3`, [CI, ledger, ref]);
  const inv = await bill('Northwind Remedies Pvt Ltd (Demo)', 'DEMO/26-27/101');
  assert.deepEqual([inv.amount, Number(inv.owed)], ['105000.00', 45000]);
  const pur = await bill('Greyleaf Boards Pvt Ltd (Demo)', 'GBP/0412');
  assert.deepEqual([pur.amount, Number(pur.owed)], ['236000.00', 136000]);
  assert.deepEqual(byType.receipt.allocation_plan, { mode: 'pick', bills: [{ bill_id: inv.id, amount_paise: 6000000 }] });
  assert.deepEqual(byType.payment.allocation_plan, { mode: 'pick', bills: [{ bill_id: pur.id, amount_paise: 10000000 }] });
  const payLines = await h.db.q('SELECT debit::text, credit::text, bill_ref FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [byType.payment.id]);
  assert.deepEqual(payLines, [{ debit: '100000.00', credit: '0.00', bill_ref: 'GBP/0412' }, { debit: '50000.00', credit: '0.00', bill_ref: 'ADV-DEMO-1' },
    { debit: '0.00', credit: '150000.00', bill_ref: null }], 'the payment split by its allocations: the advance stays on account under its name');
  // the tax rows, as the Compliance slice reads them
  const taxes = await h.db.q(
    `SELECT v.voucher_type, t.tax_kind, t.direction, t.taxable_value::text, t.rate::text, t.igst::text, t.cgst::text, t.withheld::text, t.party_gstin,
            t.party_pan, t.deductee_kind, t.place_of_supply, t.supply_type, t.itc_eligibility
       FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id JOIN ga_import_vouchers r ON r.voucher_id = v.id WHERE r.import_id = $1 ORDER BY v.voucher_date`, [id]);
  assert.deepEqual(taxes.map(t => [t.voucher_type, t.tax_kind, t.direction, t.taxable_value, Number(t.rate), t.igst, t.cgst, t.withheld]), [
    ['sales', 'gst', 'outward', '100000.00', 5, '5000.00', '0.00', '0.00'],
    ['purchase', 'gst', 'inward', '200000.00', 18, '36000.00', '0.00', '0.00'],
    ['journal', 'tds', 'payable', '40000.00', 1, '0.00', '0.00', '400.00'],
    ['sales', 'gst', 'outward', '50000.00', 5, '0.00', '1250.00', '0.00'],
  ]);
  assert.deepEqual([taxes[0].party_gstin, taxes[0].place_of_supply, taxes[0].supply_type], ['02AAACN1234Q1ZM', '02', 'b2b']);
  assert.equal(taxes[1].itc_eligibility, 'eligible');
  assert.deepEqual([taxes[2].party_pan, taxes[2].deductee_kind], ['ABQPR2468M', 'individual_huf']);
  // every voucher's create row says it came from an import, and so does the row of its posting (or its submit for approval)
  const sources = await h.db.q(`SELECT DISTINCT source FROM ga_audit_log WHERE entity = 'voucher' AND action = 'create' AND entity_id = ANY($1::int[])`, [vouchers.map(v => v.id)]);
  assert.deepEqual(sources.map(s => s.source), ['import']);
  const posts = await h.db.q(`SELECT DISTINCT source FROM ga_audit_log WHERE entity = 'voucher' AND action IN ('post', 'submit') AND entity_id = ANY($1::int[])`, [vouchers.map(v => v.id)]);
  assert.deepEqual(posts.map(s => s.source), ['import']);
  // the reconciliation ties: by type and ledger by ledger
  const view = await ok('GET', `/general-accounting/migration/imports/${id}`);
  assert.equal(view.reconciliation.ties, true, JSON.stringify(view.reconciliation.differences));
  assert.ok(view.reconciliation.by_type.every(t => t.file_count === t.books_count && t.file_paise === t.books_paise));
  assert.ok(view.reconciliation.per_ledger.every(l => l.difference_paise === 0));
});

test('nothing posts twice: a second commit finds nothing to do, and the same Day Book uploaded again is all duplicates', gate, async () => {
  const count = async () => (await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_vouchers WHERE book_id = $1 AND source_type = 'tally'`, [CI])).n;
  assert.equal(await count(), 6);
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`);
  const first = imports.find(i => i.purpose === 'vouchers' && i.status === 'used');
  const again = await ok('POST', `/general-accounting/migration/imports/${first.id}/commit`, {});
  assert.deepEqual([again.committed, again.remaining], [0, 0]);
  const second = await upload(CI, JANUARY, 'vouchers', 'demo-tally-daybook.xml (January, again)');
  assert.deepEqual([second.counts.duplicate, second.counts.ok], [6, 0]);
  assert.match(second.rows[0].problems[0].message, /Already in the books as DEMO\/26-27\/101\b/, 'a sales invoice keeps the number Tally issued it with');
  await ok('POST', `/general-accounting/migration/imports/${second.import.id}/commit`, {});
  assert.equal(await count(), 6);
  const keys = await h.db.q(`SELECT source_key, COUNT(*)::int AS n FROM ga_vouchers WHERE book_id = $1 AND source_type = 'tally' GROUP BY source_key`, [CI]);
  assert.ok(keys.every(k => k.n === 1), 'one voucher per GUID');
});

test('mapping: a type mapped to Skip skips its rows, the choice is remembered for the book, and the next import proposes it', gate, async () => {
  const xml = JANUARY.replace(/VCHTYPE="Journal"/, 'VCHTYPE="Freight JV"').replace('<VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>', '<VOUCHERTYPENAME>Freight JV</VOUCHERTYPENAME>')
    .replace(/-0001</g, '-0002<').replace(/REMOTEID="([^"]+)-0001"/g, 'REMOTEID="$1-0002"');
  const view = await upload(DP, xml, 'vouchers', 'renamed type', 'md');
  const jv = view.mapping.voucher_types.find(t => t.name === 'Freight JV');
  assert.equal(jv.chosen, 'journal', 'read by its words');
  const mapped = await ok('PUT', `/general-accounting/migration/imports/${view.import.id}/mapping`, { voucher_types: { 'Freight JV': 'skip' } });
  const row = mapped.rows.find(r => r.tally_type === 'Freight JV');
  assert.deepEqual([row.status, row.problems.map(p => p.code)], ['skipped', ['TYPE_SKIPPED']]);
  const saved = await h.db.one(`SELECT source_name, target_type FROM ga_import_maps WHERE book_id = $1 AND kind = 'voucher_type' AND source_key = 'freight jv'`, [DP]);
  assert.deepEqual(saved, { source_name: 'Freight JV', target_type: 'skip' });
  const next = await upload(DP, xml, 'vouchers', 'renamed type, again', 'md');
  assert.deepEqual(next.mapping.voucher_types.find(t => t.name === 'Freight JV').proposal, { type: 'skip', source: 'saved', why: null });
  // the DP book has none of the ledgers: each is to be mapped, and the rows wait
  assert.ok(next.rows.filter(r => r.status === 'error').every(r => r.problems.some(p => p.code === 'LEDGER_UNMAPPED')));
  const audit = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'import' AND entity_id = $1 ORDER BY id`, [view.import.id]);
  assert.deepEqual(audit.map(a => a.action), ['upload', 'map']);
});

test('a spreadsheet: a ledger the book lacks is made "under a group" at commit, the voucher posts with source sheet, and the row file is kept', gate, async () => {
  const groups = (await ok('GET', `/general-accounting/books/${CI}/groups`)).groups;
  const indirect = groups.find(g => g.name === 'Indirect Expenses').id;
  const csv = 'Date,Voucher Type,Voucher No,Ledger,Debit,Credit,Narration\n'
    + '20-01-2027,Payment,SH-1,Courier Charges (Demo),250.00,,Courier (Demo)\n'
    + '20-01-2027,Payment,SH-1,Demo Bank Current A/c 1234,,250.00,\n';
  const read = gaSheetVouchers(gaCsvRows(csv));
  const view = await ok('POST', '/general-accounting/migration/imports', gaSheetUploadBody({ bookId: CI, purpose: 'vouchers', fileName: 'vouchers.csv', read }));
  assert.equal(view.rows[0].status, 'error');
  assert.deepEqual(view.rows[0].problems.map(p => p.code), ['LEDGER_UNMAPPED']);
  assert.deepEqual(view.rows[0].sheet_rows, [2, 3]);
  const mapped = await ok('PUT', `/general-accounting/migration/imports/${view.import.id}/mapping`,
    { ledgers: { 'Courier Charges (Demo)': { action: 'create', group_id: indirect } } });
  assert.equal(mapped.rows[0].status, 'ok');
  assert.deepEqual(mapped.dry_run.ledgers_to_create, [{ name: 'Courier Charges (Demo)', group: 'Indirect Expenses' }]);
  assert.equal(mapped.needs.ledger, true);
  const done = await commitAll(view.import.id);
  assert.equal(done.status_counts.imported, 1);
  const courier = await ledgerNamed(CI, 'Courier Charges (Demo)');
  assert.ok(courier, 'made under Indirect Expenses');
  const v = await h.db.one(`SELECT v.source_type, v.source_key, v.status, v.voucher_type FROM ga_vouchers v JOIN ga_import_vouchers r ON r.voucher_id = v.id WHERE r.import_id = $1`, [view.import.id]);
  assert.deepEqual([v.source_type, v.status, v.voucher_type], ['sheet', 'posted', 'payment']);
  assert.match(v.source_key, /^sheet:[0-9a-f]{40}$/);
  const map = await h.db.one(`SELECT target_ledger_id FROM ga_import_maps WHERE book_id = $1 AND kind = 'ledger' AND source_key = 'courier charges (demo)'`, [CI]);
  assert.equal(map.target_ledger_id, courier.id);
  // the same sheet again: found by its type, number and date
  const again = await ok('POST', '/general-accounting/migration/imports', gaSheetUploadBody({ bookId: CI, purpose: 'vouchers', fileName: 'vouchers.csv', read }));
  assert.equal(again.rows[0].status, 'duplicate');
});

test('masters from a sheet: a parent the books do not have, mapped onto one of the book\'s groups, and remembered', gate, async () => {
  const groups = (await ok('GET', `/general-accounting/books/${CI}/groups`)).groups;
  const debtors = groups.find(g => g.is_party && g.is_system && g.nature === 'asset');
  const csv = `Kind,Name,Under,GSTIN,State\nLedger,Sunvale Foods Pvt Ltd (Demo),Debtors - North (Demo),,Punjab\n`;
  const { gaSheetMasters } = await import('../../client/src/components/general-accounting/intake/sheet.js');
  const view = await ok('POST', '/general-accounting/migration/imports', { book_id: CI, source: 'sheet', purpose: 'masters', file_name: 'masters.csv', ...gaSheetMasters(gaCsvRows(csv)) });
  assert.deepEqual(view.rows.map(r => [r.status, r.problems.map(p => p.code)]), [['error', ['PARENT_UNKNOWN']]]);
  assert.deepEqual(view.mapping.parents.map(p => [p.name, p.resolved]), [['Debtors - North (Demo)', false]]);
  const mapped = await ok('PUT', `/general-accounting/migration/imports/${view.import.id}/mapping`, { groups: { 'Debtors - North (Demo)': { action: 'match', group_id: debtors.id } } });
  assert.equal(mapped.rows[0].status, 'ok');
  assert.deepEqual(mapped.mapping.parents.map(p => [p.resolved, p.group_id]), [[true, debtors.id]]);
  await commitAll(view.import.id);
  const made = await h.db.one(`SELECT l.state_code, g.id AS group_id FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id WHERE l.book_id = $1 AND l.name = 'Sunvale Foods Pvt Ltd (Demo)'`, [CI]);
  assert.deepEqual([made.group_id, made.state_code], [debtors.id, '03']);
  const map = await h.db.one(`SELECT target_group_id FROM ga_import_maps WHERE book_id = $1 AND kind = 'group' AND source_key = 'debtors - north (demo)'`, [CI]);
  assert.equal(map.target_group_id, debtors.id);
});

test('a row that cannot post at commit is marked with the refusal and the rest go on; the error report names it', gate, async () => {
  const csv = 'Date,Voucher Type,Voucher No,Ledger,Debit,Credit\n'
    + '21-01-2027,Journal,SH-J1,Freight Inward (Demo),10.00,\n21-01-2027,Journal,SH-J1,TDS Payable - Contractors (Demo),,10.00\n'
    + '22-01-2027,Journal,SH-J2,Freight Inward (Demo),20.00,\n22-01-2027,Journal,SH-J2,TDS Payable - Contractors (Demo),,20.00\n';
  const view = await ok('POST', '/general-accounting/migration/imports', gaSheetUploadBody({ bookId: CI, purpose: 'vouchers', fileName: 'two.csv', read: gaSheetVouchers(gaCsvRows(csv)) }));
  assert.equal(view.counts.ok, 2);
  // the ledger of the second is switched off between the check and the commit (by the admin, in another window)
  const tds = await ledgerNamed(CI, 'TDS Payable - Contractors (Demo)');
  await h.db.q('UPDATE ga_ledgers SET active = false WHERE id = $1', [tds.id]);
  const done = await ok('POST', `/general-accounting/migration/imports/${view.import.id}/commit`, {});
  await h.db.q('UPDATE ga_ledgers SET active = true WHERE id = $1', [tds.id]);
  assert.deepEqual([done.committed + done.failed, done.remaining], [2, 0]);
  const rows = (await ok('GET', `/general-accounting/migration/imports/${view.import.id}`)).rows;
  assert.ok(rows.every(r => r.status === 'error'), 'both use the switched-off ledger');
  assert.match(rows[0].problems.find(p => p.level === 'error').message, /switched off/);
  // checked again once it is back on, they go in
  const checked = await ok('POST', `/general-accounting/migration/imports/${view.import.id}/check`, {});
  assert.equal(checked.counts.ok, 2);
  const after = await commitAll(view.import.id);
  assert.equal(after.status_counts.imported, 2);
});

test('who may: a viewer reads an import but may not upload, map or commit one; nobody reaches an opening import through these routes', gate, async () => {
  const { imports } = await ok('GET', `/general-accounting/migration/imports?book=${CI}`, null, 'viewer');
  assert.ok(imports.length >= 3);
  assert.equal((await call('POST', '/general-accounting/migration/imports', gaTallyUploadBody({ bookId: CI, read: gaReadTallyXml(MASTERS), purpose: 'masters' }), 'viewer')).status, 403);
  assert.equal((await call('PUT', `/general-accounting/migration/imports/${imports[0].id}/mapping`, {}, 'viewer')).status, 403);
  assert.equal((await call('POST', `/general-accounting/migration/imports/${imports[0].id}/commit`, {}, 'viewer')).status, 403);
  assert.equal((await call('GET', `/general-accounting/migration/imports/${imports[0].id}`, null, 'plant')).status, 404, 'no grant: not there');
  const opening = await h.db.one(`SELECT id FROM ga_imports WHERE purpose = 'opening' ORDER BY id LIMIT 1`);
  assert.equal((await call('GET', `/general-accounting/migration/imports/${opening.id}`)).status, 404);
  assert.equal((await call('POST', '/general-accounting/migration/imports', { book_id: CI, source: 'tally', purpose: 'vouchers', vouchers: 'nope' })).status, 400);
});

test('the demo seed: the sample invoice in the inbox with its fields read, the masters and the Day Book committed into the book', gate, async () => {
  // The DP book: no ledgers of the samples yet (the mapping test above staged rows there and made nothing), as the local preview's.
  const { gaSeedIntakeDemo } = await import('./ga-intake.js');
  const md = await h.db.one(`SELECT id, name FROM users WHERE email = 'md@ga.test'`);
  const roles = (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [md.id, DP])).roles;
  const actor = { id: md.id, name: md.name, roles };
  const out = await h.db.tx((qc, oc) => gaSeedIntakeDemo(qc, oc, { bookId: DP, actors: { accountant: actor, approver: actor } }));
  assert.ok(out.fields_read >= 10, JSON.stringify(out));
  const doc = await h.db.one('SELECT status, extracted, kind FROM ga_documents WHERE id = $1', [out.document_id]);
  assert.deepEqual([doc.status, doc.kind, doc.extracted.fields.invoice_no.value, doc.extracted.engine], ['extracted', 'invoice', 'GBP/26-27/0415', 'pdf_text']);
  assert.equal(out.masters.imported, 14);
  assert.equal(out.daybook.imported, 6);
  assert.equal(out.vouchers.length, 6);
  assert.ok(out.vouchers.every(v => v.status === 'posted'), JSON.stringify(out.vouchers));
  const moved = await h.db.one(`SELECT file_names FROM ga_imports WHERE id = $1`, [out.daybook_import_id]);
  assert.match(moved.file_names[0], /dates moved 2 months into the open books/);
  // its sales invoices are lettered with the book's code, as each Tally company's own series is: the same sample in two books would
  // otherwise share numbers, which the import refuses (plan 2026-11-23 Task 12)
  const numbers = await h.db.q(`SELECT number FROM ga_vouchers WHERE id = ANY($1::int[]) AND voucher_type = 'sales' ORDER BY number`, [out.vouchers.map(v => v.voucher_id)]);
  assert.deepEqual(numbers.map(n => n.number), ['DP/26-27/101', 'DP/26-27/102']);
  // run again (the local preview boots it every time): it finds its own work and makes nothing new, not even a line of the log
  const counts = () => h.db.one(
    `SELECT (SELECT COUNT(*) FROM ga_imports WHERE book_id = $1)::int AS imports, (SELECT COUNT(*) FROM ga_documents WHERE book_id = $1)::int AS documents,
            (SELECT COUNT(*) FROM ga_vouchers WHERE book_id = $1)::int AS vouchers, (SELECT COUNT(*) FROM ga_audit_log WHERE book_id = $1)::int AS audit`, [DP]);
  const was = await counts();
  const again = await h.db.tx((qc, oc) => gaSeedIntakeDemo(qc, oc, { bookId: DP, actors: { accountant: actor, approver: actor } }));
  assert.deepEqual(await counts(), was);
  assert.deepEqual([again.again, again.document_id, again.masters_import_id, again.daybook_import_id], [true, out.document_id, out.masters_import_id, out.daybook_import_id]);
  assert.deepEqual(again.vouchers.map(v => v.voucher_id).sort((a, b) => a - b), out.vouchers.map(v => v.voucher_id).sort((a, b) => a - b));
  assert.equal(again.daybook.imported, 6);
});

// ── The numbers an import keeps, and the clash guard (plan 2026-11-23-ga-own-invoicing Task 12; design §8.11, §8.17) ────────────
// In CI, after the tests above: the sample's ledgers are there, mapped by their Tally names, and its two invoices carry DEMO/26-27/101 and 102.

// A small Day Book in Tally's shape (the sample's): each voucher { guid, type, number, date (yyyymmdd), party, lines: [[ledger, amount]] },
// a negative amount a debit, as Tally writes it.
const dayBook = vouchers => `<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDATA>${vouchers.map(v => `
<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER REMOTEID="${v.guid}" VCHTYPE="${v.type}" ACTION="Create"><DATE>${v.date}</DATE><GUID>${v.guid}</GUID>
<VOUCHERTYPENAME>${v.type}</VOUCHERTYPENAME><VOUCHERNUMBER>${v.number}</VOUCHERNUMBER><PARTYLEDGERNAME>${v.party}</PARTYLEDGERNAME>${v.lines.map(([ledger, amount]) => `
<ALLLEDGERENTRIES.LIST><LEDGERNAME>${ledger}</LEDGERNAME><ISDEEMEDPOSITIVE>${amount < 0 ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${amount.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>`).join('')}
</VOUCHER></TALLYMESSAGE>`).join('')}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const PARTY = 'Northwind Remedies Pvt Ltd (Demo)';
const SALES_LEDGER = 'Sales - Cartons (Demo)';
const SUPPLIER = 'Greyleaf Boards Pvt Ltd (Demo)';
const BOARD = 'Purchase - Board (Demo)';
const tallySale = (n, day, number = `DEMO/26-27/${n}`) => ({ guid: `t12-sale-${n}`, type: 'Sales', number, date: `202701${day}`, party: PARTY,
  lines: [[PARTY, -1180], [SALES_LEDGER, 1180]] });
const tallyCredit = (number, day, guid = `t12-cn-${number}`) => ({ guid, type: 'Credit Note', number, date: `202701${day}`, party: PARTY,
  lines: [[SALES_LEDGER, -200], [PARTY, 200]] });
const tallyDebit = (number, day) => ({ guid: `t12-dn-${number}`, type: 'Debit Note', number, date: `202701${day}`, party: SUPPLIER,
  lines: [[SUPPLIER, -150], [BOARD, 150]] });
const actorOf = async (email, book) => {
  const u = await h.db.one('SELECT id, name FROM users WHERE email = $1', [email]);
  return { id: u.id, name: u.name, roles: (await h.db.one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [u.id, book])).roles };
};

test('with a sales series set, imported sales invoices post with Tally\'s numbers, a credit note and a debit note with the default numbering and Tally\'s number as reference', gate, async () => {
  const fy = (await h.db.one("SELECT id FROM ga_years WHERE book_id = $1 AND label = '2026-27'", [CI])).id;
  for (const [type, prefix, width] of [['sales', 'DEMO/26-27/', 3], ['credit_note', 'CI/CN/26-27/', 4], ['debit_note', 'CI/DN/26-27/', 4]]) {
    await ok('POST', '/general-accounting/numbering-series', { book_id: CI, year_id: fy, voucher_type: type, prefix, width });
  }
  const view = await upload(CI, dayBook([tallySale(301, '20'), tallySale(302, '21'), tallyCredit('1', '22'), tallyDebit('1', '23')]), 'vouchers', 'kept numbers (test)');
  assert.equal(view.counts.ok, 4, JSON.stringify(view.rows.map(r => [r.tally_type, r.problems])));
  const done = await commitAll(view.import.id);
  assert.equal(done.status_counts.imported, 4, JSON.stringify(done));
  const made = await h.db.q(
    `SELECT v.voucher_type, v.number, v.issued_number, v.reference, v.status FROM ga_vouchers v JOIN ga_import_vouchers r ON r.voucher_id = v.id
      WHERE r.import_id = $1 ORDER BY v.voucher_date`, [view.import.id]);
  assert.deepEqual(made.slice(0, 2).map(v => [v.voucher_type, v.number, v.issued_number, v.reference, v.status]), [
    ['sales', 'DEMO/26-27/301', 'DEMO/26-27/301', 'DEMO/26-27/301', 'posted'], ['sales', 'DEMO/26-27/302', 'DEMO/26-27/302', 'DEMO/26-27/302', 'posted']]);
  const [credit, debit] = made.slice(2);
  assert.deepEqual([credit.voucher_type, credit.issued_number, credit.reference, credit.status], ['credit_note', null, '1', 'posted']);
  assert.match(credit.number, /^CI-CN-2627-\d{4}$/, 'the default numbering, never the credit notes\' series');
  assert.deepEqual([debit.voucher_type, debit.issued_number, debit.reference, debit.status], ['debit_note', null, '1', 'posted']);
  assert.match(debit.number, /^CI-DN-2627-\d{4}$/, 'the default numbering, never the debit notes\' series');
});

test('a GA invoice posted after the import takes one past the highest imported number, even with first number 1', gate, async () => {
  const V = await import('./ga-vouchers.js');
  const md = await actorOf('md@ga.test', CI);
  const spec = { book_id: CI, voucher_type: 'sales', voucher_date: '2027-01-25', narration: 'Cartons (Demo)',
    lines: [{ ledger_id: (await ledgerNamed(CI, PARTY)).id, debit_paise: 59000 }, { ledger_id: (await ledgerNamed(CI, SALES_LEDGER)).id, credit_paise: 59000 }] };
  // only an imported sales invoice keeps a number it was issued with
  for (const [over, source] of [[{}, 'ui'], [{ voucher_type: 'credit_note' }, 'import']]) {
    await assert.rejects(h.db.tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, { ...spec, ...over, issued_number: 'DEMO/26-27/999' }, md, { source })),
      e => e.status === 400 && e.body.field === 'issued_number', JSON.stringify(over));
  }
  const made = await h.db.tx((qc, oc) => V.gaCreateTaxedDraft(qc, oc, spec, md, { source: 'ui' }));
  const posted = (await ok('POST', `/general-accounting/vouchers/${made.id}/submit`, {})).voucher;
  assert.deepEqual([posted.status, posted.number], ['posted', 'DEMO/26-27/303']);
});

test('a Tally invoice whose number a GA invoice holds isn\'t imported', gate, async () => {
  const view = await upload(CI, dayBook([tallySale(303, '26', 'demo/26-27/303'), tallyCredit('1', '27', 't12-cn-1-again')]), 'vouchers', 'numbers held (test)');
  const [invoice, note] = view.rows;
  assert.deepEqual([invoice.status, invoice.problems.map(p => p.code)], ['error', ['NUMBER_TAKEN']]);
  assert.match(invoice.problems[0].message, /^demo\/26-27\/303 is already DEMO\/26-27\/303 \(sales, 2027-01-25\): two documents can't share a number\./);
  assert.deepEqual([note.status, note.problems.map(p => p.code)], ['error', ['NUMBER_TAKEN']], 'Tally\'s credit note 1 of this year is in the books already');
  assert.match(note.problems[0].message, /^1 is already CI-CN-2627-\d{4} \(credit note, 2027-01-22\)/);
  const done = await ok('POST', `/general-accounting/migration/imports/${view.import.id}/commit`, {});
  assert.equal(done.committed, 0);
  assert.deepEqual(await h.db.q(`SELECT id FROM ga_vouchers WHERE source_type = 'tally' AND source_key = ANY($1::text[])`, [['t12-sale-303', 't12-cn-1-again']]), []);
});

test('re-entering an imported invoice gives the replacement a default number', gate, async () => {
  const invoice = await h.db.one(`SELECT id FROM ga_vouchers WHERE book_id = $1 AND number = 'DEMO/26-27/301'`, [CI]);
  const done = await ok('POST', `/general-accounting/vouchers/${invoice.id}/reverse-replace`, { date: '2027-01-28', reason: 'Wrong rate (test)' });
  assert.deepEqual(await h.db.one('SELECT issued_number, source_type, reference FROM ga_vouchers WHERE id = $1', [done.replacement.id]),
    { issued_number: null, source_type: 'tally', reference: 'DEMO/26-27/301' });
  const posted = (await ok('POST', `/general-accounting/vouchers/${done.replacement.id}/submit`, {})).voucher;
  assert.equal(posted.status, 'posted');
  assert.match(posted.number, /^CI-SV-2627-\d{4}$/, 'the default numbering: not the series, and not the number the reversed invoice keeps');
});
