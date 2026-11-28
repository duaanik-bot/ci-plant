// General Accounting — Tally's items, invoice lines and Sales Orders through the import (plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 7; design §8.8, R16): Tally's single CGST, SGST and IGST ledgers split
// on a masters import, purchases' GST on the Input ledgers, the reconciliation pairing them.
//
// Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-tally-gst-split.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaTallyBoot } from './ga-pg-tally-fixtures.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let T, h, CI;
before(async () => {
  if (!ON) return;
  T = await gaTallyBoot('tally-split');
  ({ h, CI } = T);
});
after(async () => { await T?.h.close(); });

const MASTERS = 'demo-tally-items-masters.xml';
const DAYBOOK = 'demo-tally-items-daybook.xml';
const HEADS = ['CGST', 'SGST', 'IGST'];

test('committing the items masters sample gives CGST, SGST and IGST the output roles and makes the three Input ledgers with the input roles; a second masters import makes none', gate, async () => {
  const id = await T.upload('masters', MASTERS);
  await T.commitAll(id);
  const ledgers = await h.db.q(`SELECT name, tax_role, group_id, active FROM ga_ledgers WHERE book_id = $1 AND name = ANY($2::text[]) ORDER BY name`,
    [CI, [...HEADS, ...HEADS.map(x => `Input ${x}`)]]);
  assert.deepEqual(ledgers.map(l => [l.name, l.tax_role, l.active]), [
    ['CGST', 'output_cgst', true], ['IGST', 'output_igst', true], ['Input CGST', 'input_cgst', true], ['Input IGST', 'input_igst', true],
    ['Input SGST', 'input_sgst', true], ['SGST', 'output_sgst', true]]);
  for (const head of HEADS) {
    assert.equal(ledgers.find(l => l.name === head).group_id, ledgers.find(l => l.name === `Input ${head}`).group_id, `${head}'s pair sits in one group`);
  }
  const row = await h.db.one(`SELECT problems FROM ga_import_masters WHERE import_id = $1 AND name = 'CGST'`, [id]);
  assert.deepEqual(row.problems.filter(p => p.code === 'GST_SPLIT').map(p => p.message), ['CGST takes sales; Input CGST is added for purchases.']);
  const again = await T.upload('masters', MASTERS);
  await T.commitAll(again);
  const { n } = await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_ledgers WHERE book_id = $1 AND name LIKE 'Input %GST'`, [CI]);
  assert.equal(n, 3, 'a second masters import makes no second Input ledger');
});

test('PUR-1, imported, posts its GST on the Input ledgers and INV-1 on Tally\'s; the reconciliation shows CGST with Input CGST as one row, and it ties', gate, async () => {
  const id = await T.upload('vouchers', DAYBOOK);
  const done = await T.commitAll(id);
  assert.equal(done.failed, 0);
  const posted = async guid => {
    const r = await h.db.one(`SELECT voucher_id FROM ga_import_vouchers WHERE import_id = $1 AND source_key = $2`, [id, guid]);
    const lines = await h.db.q(`SELECT g.name, round(l.debit * 100)::bigint AS dr, round(l.credit * 100)::bigint AS cr FROM ga_voucher_lines l
      JOIN ga_ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = $1 ORDER BY l.line_no`, [r.voucher_id]);
    const taxes = await h.db.q(`SELECT direction, round(cgst * 100)::bigint AS cgst, round(sgst * 100)::bigint AS sgst FROM ga_voucher_taxes
      WHERE voucher_id = $1 AND tax_kind = 'gst'`, [r.voucher_id]);
    return { lines, taxes, on: name => lines.filter(l => l.name === name).reduce((s, l) => s + Number(l.dr) - Number(l.cr), 0) };
  };
  const pur1 = await posted('demo-pur-0001');
  assert.deepEqual([pur1.on('Input CGST'), pur1.on('Input SGST'), pur1.on('CGST'), pur1.on('SGST')], [270600, 270600, 0, 0]);
  // through the bill form (Task 13) the GST rows are the form's, one per line; their CGST is Tally's
  assert.deepEqual([...new Set(pur1.taxes.map(t => t.direction))], ['inward']);
  assert.equal(pur1.taxes.reduce((s, t) => s + Number(t.cgst), 0), 270600);
  const inv1 = await posted('demo-inv-0001');
  assert.deepEqual([inv1.on('CGST'), inv1.on('Input CGST')], [-304200, 0]);
  assert.deepEqual([...new Set(inv1.taxes.map(t => t.direction))], ['outward']);
  const dn1 = await posted('demo-dn-0001');
  assert.deepEqual([dn1.on('Input CGST'), dn1.on('CGST')], [-7380, 0], 'a vendor debit note\'s GST goes to the Input ledger too');
  const cn1 = await posted('demo-cn-0001');
  assert.deepEqual([cn1.on('CGST'), cn1.on('Input CGST')], [9000, 0], 'a credit note stays on Tally\'s ledger');
  const view = await T.viewOf(id);
  const pair = view.reconciliation.per_ledger.find(e => e.name === 'CGST (with Input CGST)');
  assert.ok(pair, JSON.stringify(view.reconciliation.per_ledger.map(e => e.name)));
  assert.equal(pair.difference_paise, 0);
  assert.equal(pair.books_dr_paise - pair.books_cr_paise, pair.file_dr_paise - pair.file_cr_paise);
  assert.ok(!view.reconciliation.per_ledger.some(e => e.name === 'Input CGST'), 'the Input ledger is no row of its own');
  assert.equal(view.reconciliation.ties, true, JSON.stringify(view.reconciliation.differences));
});
