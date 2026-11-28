// Fixed assets (S10) against a real database (GA_PG=1): the register from a posted voucher line and from an opening, depreciation runs
// as draft journals that post through the normal approval path, idempotent by period and save key, refused when they overlap; a
// discarded run freeing its period; the lock on depreciation terms; a dated transfer splitting a run between departments; a disposal
// with its catch-up depreciation and profit or loss, as a receipt when the money comes into cash; the register set against the ledgers;
// the income-tax block schedule from rules proposed and reviewed in the registry; who may do what; and the demo seed.
//
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-assets.test.js
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';
import { gaAccumAt, gaDepFor, gaTermsOf } from '../../client/src/lib/general-accounting/assets.js';

const ON = process.env.GA_PG === '1';
let h;
const s = {};   // what the tests share, in order

const ok = (r, what) => { assert.equal(r.status, 200, `${what}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const refused = (r, status, code, what) => {
  assert.equal(r.status, status, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
  if (code) assert.equal(r.body?.code, code, `${what}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const uuid = () => crypto.randomUUID();

before(async () => {
  if (!ON) return;
  h = await gaBootPg('assets', { stakeholders: true });
  const me = ok(await h.call('GET', '/general-accounting/me', null, 'md'), 'me');
  s.CI = me.books.find(b => b.code === 'CI').id;
  s.DP = me.books.find(b => b.code === 'DP').id;
});
after(async () => { if (h) await h.close(); });

const post = (path, body, who = 'acct') => h.call('POST', path, body, who);
const get = (path, who = 'acct') => h.call('GET', path, null, who);

test('setup: ledgers, a department dimension, and the categories (a bank or cash ledger is refused for depreciation)', { skip: !ON }, async () => {
  const groups = ok(await get(`/general-accounting/books/${s.CI}/groups`), 'groups').groups;
  const gid = name => groups.find(g => g.name === name).id;
  const ledger = async (name, group) => ok(await post('/general-accounting/ledgers', { book_id: s.CI, group_id: gid(group), name }), name).ledger.id;
  s.L = {
    pm: await ledger('Plant & Machinery', 'Fixed Assets'),
    accum: await ledger('Accumulated Depreciation - Plant & Machinery', 'Fixed Assets'),
    dep: await ledger('Depreciation', 'Indirect Expenses'),
    gain: await ledger('Profit on Sale of Fixed Assets', 'Indirect Incomes'),
    loss: await ledger('Loss on Sale of Fixed Assets', 'Indirect Expenses'),
    vendor: await ledger('Kestrel Print Machinery (Demo)', 'Sundry Creditors'),
  };
  const ledgers = ok(await get(`/general-accounting/books/${s.CI}/ledgers`), 'ledgers').ledgers;
  s.L.cash = ledgers.find(l => l.name === 'Cash').id;
  const dim = ok(await post(`/general-accounting/books/${s.CI}/dimensions`, { name: 'Department', kind: 'department' }), 'dimension').dimension;
  s.dim = dim.id;
  s.printing = ok(await post(`/general-accounting/dimensions/${dim.id}/values`, { name: 'Printing' }), 'value').value.id;
  s.cutting = ok(await post(`/general-accounting/dimensions/${dim.id}/values`, { name: 'Die Cutting' }), 'value').value.id;

  refused(await post('/general-accounting/assets/categories', {
    book_id: s.CI, code: 'BAD', name: 'Bad', method: 'wdv', rate: '15', asset_ledger_id: s.L.pm, expense_ledger_id: s.L.cash,
  }), 400, 'GA_BAD_INPUT', 'cash as the depreciation ledger');
  refused(await post('/general-accounting/assets/categories', { book_id: s.CI, code: 'X', name: 'X', method: 'wdv', asset_ledger_id: s.L.pm, expense_ledger_id: s.L.dep }),
    400, 'GA_BAD_INPUT', 'WDV without a rate');
  const slm = ok(await post('/general-accounting/assets/categories', {
    book_id: s.CI, code: 'PM', name: 'Plant & machinery', method: 'slm', life_months: 180, salvage_pct: '5', asset_ledger_id: s.L.pm,
    accum_ledger_id: s.L.accum, expense_ledger_id: s.L.dep, gain_ledger_id: s.L.gain, loss_ledger_id: s.L.loss, it_block_key: 'IN.ITDEP.BLOCK.PLANT',
  }), 'category PM').category;
  const wdv = ok(await post('/general-accounting/assets/categories', {
    book_id: s.CI, code: 'DC', name: 'Die-cutting machines', method: 'wdv', rate: '15', asset_ledger_id: s.L.pm,
    accum_ledger_id: s.L.accum, expense_ledger_id: s.L.dep, gain_ledger_id: s.L.gain, loss_ledger_id: s.L.loss, it_block_key: 'IN.ITDEP.BLOCK.PLANT',
  }), 'category DC').category;
  s.catPM = slm.id;
  s.catDC = wdv.id;
  refused(await post('/general-accounting/assets/categories', { book_id: s.CI, code: 'PM', name: 'Again', method: 'slm', life_months: 12, asset_ledger_id: s.L.pm, expense_ledger_id: s.L.dep }),
    409, 'GA_EXISTS', 'a second PM');
  const list = ok(await get(`/general-accounting/assets/categories?book=${s.CI}`), 'categories').categories;
  assert.deepEqual(list.map(c => c.code).sort(), ['DC', 'PM']);
  assert.equal(list.find(c => c.code === 'PM').accum_ledger_name, 'Accumulated Depreciation - Plant & Machinery');
});

test('additions: a posted purchase entry on a fixed-asset ledger is offered, and the register draws no more than its line', { skip: !ON }, async () => {
  const draft = ok(await post('/general-accounting/vouchers', {
    book_id: s.CI, voucher_type: 'journal', voucher_date: '2027-01-05', narration: 'Die cutter bought (Demo)',
    lines: [{ ledger_id: s.L.pm, debit_paise: 6_00_000_00 }, { ledger_id: s.L.vendor, credit_paise: 6_00_000_00 }],
  }), 'purchase draft').voucher;
  ok(await post(`/general-accounting/vouchers/${draft.id}/submit`, {}), 'submit');
  s.purchase = ok(await post(`/general-accounting/vouchers/${draft.id}/approve`, {}, 'md'), 'approve').voucher;
  assert.equal(s.purchase.status, 'posted');
  let adds = ok(await get(`/general-accounting/assets/additions?book=${s.CI}`), 'additions').lines;
  const line = adds.find(l => l.voucher_id === s.purchase.id);
  assert.deepEqual([line.line_no, line.left_paise, line.party_name, line.party_ledger_id], [1, 6_00_000_00, 'Kestrel Print Machinery (Demo)', s.L.vendor],
    'the vendor is the party the entry credits, here a ledger under Sundry Creditors');
  const dc = ok(await post('/general-accounting/assets', {
    book_id: s.CI, category_id: s.catDC, name: 'Automatic die-cutting machine (Demo)', location: 'Press hall', dims: { [s.dim]: s.printing },
    vendor_ledger_id: s.L.vendor, source_voucher_id: s.purchase.id, source_line_no: 1, purchase_date: '2027-01-05', put_to_use_date: '2027-01-10',
    cost_paise: 6_00_000_00,
  }), 'asset from the line').asset;
  assert.deepEqual([dc.code, dc.method, dc.rate, dc.salvage_paise], ['DC-001', 'wdv', '15', 0]);
  s.dc = dc;
  refused(await post('/general-accounting/assets', {
    book_id: s.CI, category_id: s.catDC, name: 'More', source_voucher_id: s.purchase.id, source_line_no: 1, purchase_date: '2027-01-05', cost_paise: 1,
  }), 409, 'GA_BAD_AMOUNT', 'more than the line');
  refused(await post('/general-accounting/assets', {
    book_id: s.CI, category_id: s.catDC, name: 'From a credit', source_voucher_id: s.purchase.id, source_line_no: 2, purchase_date: '2027-01-05', cost_paise: 1,
  }), 400, 'GA_BAD_INPUT', 'from the credit line');
  adds = ok(await get(`/general-accounting/assets/additions?book=${s.CI}`), 'additions').lines;
  assert.equal(adds.find(l => l.voucher_id === s.purchase.id).left_paise, 0);
});

test('an asset brought over with the depreciation charged before the register', { skip: !ON }, async () => {
  const terms = { cost_paise: 32_00_000_00, salvage_paise: 1_60_000_00, method: 'slm', life_months: 180, put_to_use_date: '2026-04-20' };
  s.pmOpening = gaAccumAt(gaTermsOf(terms), '2026-12-31');
  const pm = ok(await post('/general-accounting/assets', {
    book_id: s.CI, category_id: s.catPM, name: 'Offset printing machine, 4-colour (Demo)', dims: { [s.dim]: s.printing }, vendor_name: 'Kestrel (Demo)',
    purchase_date: '2026-04-10', put_to_use_date: '2026-04-20', cost_paise: 32_00_000_00, opening_accum_paise: s.pmOpening, dep_charged_to: '2026-12-31',
  }), 'asset with an opening').asset;
  assert.deepEqual([pm.code, pm.salvage_paise, pm.life_months], ['PM-001', 1_60_000_00, 180], 'the category\'s salvage and life');
  s.pm = pm;
  refused(await post('/general-accounting/assets', {
    book_id: s.CI, category_id: s.catPM, name: 'Bad', purchase_date: '2026-04-10', put_to_use_date: '2026-04-20', cost_paise: 100, opening_accum_paise: 50,
  }), 400, 'GA_BAD_INPUT', 'an opening with no date');
});

test('a run: previewed, made as ONE draft journal, the same again answered with it, an overlap or a run across years refused', { skip: !ON }, async () => {
  const prev = ok(await get(`/general-accounting/assets/runs/preview?book=${s.CI}&from=2027-01-01&to=2027-01-31`), 'preview');
  const pmJan = gaDepFor(gaTermsOf({ ...s.pm }), '2027-01-01', '2027-01-31');
  const dcJan = gaDepFor(gaTermsOf({ ...s.dc }), '2027-01-01', '2027-01-31');
  assert.deepEqual(prev.charges.map(c => [c.code, c.amount_paise]).sort(), [['DC-001', dcJan], ['PM-001', pmJan]]);
  assert.equal(prev.total_paise, pmJan + dcJan);
  assert.equal(prev.journal.reduce((x, l) => x + l.debit_paise, 0), prev.journal.reduce((x, l) => x + l.credit_paise, 0));
  assert.equal(prev.existing, null);
  const key = uuid();
  const made = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-01-01', to: '2027-01-31', client_key: key }), 'run');
  assert.equal(made.existing, false);
  assert.deepEqual([made.run.status, made.run.frequency, made.run.total_paise, made.run.asset_count], ['draft', 'month', pmJan + dcJan, 2]);
  const v = ok(await get(`/general-accounting/vouchers/${made.run.voucher_id}`), 'voucher');
  assert.deepEqual([v.voucher.voucher_type, v.voucher.voucher_date, v.voucher.source_type, v.voucher.source_key], ['journal', '2027-01-31', 'assets', 'dep:2027-01-01:2027-01-31']);
  assert.ok(v.lines.every(l => l.dims[String(s.dim)] === s.printing), 'every line tagged with the department');
  // the register's journal is one the app builds, like a reversal: never edited by hand (the register makes it again)
  assert.equal(v.can.edit, false, 'Edit is not offered');
  const edit = refused(await h.call('PUT', `/general-accounting/vouchers/${made.run.voucher_id}`, { narration: 'by hand' }, 'acct'), 409, 'GA_BAD_INPUT', 'a hand edit by its maker');
  assert.match(edit.error, /fixed-asset register/);
  const again = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-01-01', to: '2027-01-31', client_key: key }), 'again');
  assert.deepEqual([again.existing, again.run.voucher_id], [true, made.run.voucher_id]);
  const third = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-01-01', to: '2027-01-31' }), 'third');
  assert.deepEqual([third.existing, third.run.id], [true, made.run.id]);
  refused(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-01-15', to: '2027-02-15' }), 409, 'GA_EXISTS', 'overlap');
  refused(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-01-01', to: '2027-04-30' }), 400, 'GA_BAD_DATE', 'across years');
  s.jan = made.run;
});

test('the run posts by the normal path (an accountant submits, an approver approves) and the register books it', { skip: !ON }, async () => {
  const sub = ok(await post(`/general-accounting/vouchers/${s.jan.voucher_id}/submit`, {}), 'submit').voucher;
  assert.equal(sub.status, 'submitted');
  ok(await post(`/general-accounting/vouchers/${s.jan.voucher_id}/approve`, {}, 'md'), 'approve');
  const runs = ok(await get(`/general-accounting/assets/runs?book=${s.CI}`), 'runs').runs;
  assert.deepEqual([runs[0].status, runs[0].edited], ['posted', false]);
  // posted, it is reversed like any entry, but never reversed-and-re-entered: the register runs it again
  const posted = ok(await get(`/general-accounting/vouchers/${s.jan.voucher_id}`), 'posted voucher');
  assert.deepEqual([posted.can.reverse, posted.can.reverse_replace], [true, false]);
  const rr = refused(await post(`/general-accounting/vouchers/${s.jan.voucher_id}/reverse-replace`, { reason: 'wrong rate', date: '2027-01-31' }), 409, 'GA_BAD_INPUT', 're-enter');
  assert.match(rr.error, /run the depreciation or record the disposal again/);
  assert.equal(ok(await get(`/general-accounting/vouchers/${s.jan.voucher_id}`), 'still posted').voucher.reversed_by_id, null, 'and nothing was reversed');
  const reg = ok(await get(`/general-accounting/assets?book=${s.CI}&as_at=2027-01-31`), 'register');
  const pm = reg.assets.find(a => a.code === 'PM-001');
  assert.equal(pm.booked_paise, s.pmOpening + gaDepFor(gaTermsOf(s.pm), '2027-01-01', '2027-01-31'));
  assert.equal(pm.booked_paise, pm.policy_paise, 'the books and the policy agree when every period is run');
  assert.equal(pm.status, 'in_use');
});

test('a period skipped is warned, never refused; a discarded run frees its period and the next run is a new one', { skip: !ON }, async () => {
  const mar = ok(await get(`/general-accounting/assets/runs/preview?book=${s.CI}&from=2027-03-01&to=2027-03-31`), 'March preview');
  assert.ok(mar.warnings.some(w => w.kind === 'gap'), JSON.stringify(mar.warnings));
  const feb = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-02-01', to: '2027-02-28' }), 'Feb');
  ok(await post(`/general-accounting/vouchers/${feb.run.voucher_id}/discard`, {}), 'discard');
  const runs = ok(await get(`/general-accounting/assets/runs?book=${s.CI}`), 'runs').runs;
  assert.equal(runs.find(r => r.id === feb.run.id).status, 'discarded');
  const feb2 = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-02-01', to: '2027-02-28' }), 'Feb again');
  assert.equal(feb2.existing, false);
  assert.notEqual(feb2.run.voucher_id, feb.run.voucher_id);
  ok(await post(`/general-accounting/vouchers/${feb2.run.voucher_id}/submit`, {}), 'submit Feb');
  ok(await post(`/general-accounting/vouchers/${feb2.run.voucher_id}/approve`, {}, 'md'), 'approve Feb');
});

test('once a run used them, the depreciation terms are fixed and a move is a dated transfer, never backdated into a run', { skip: !ON }, async () => {
  refused(await h.call('PUT', `/general-accounting/assets/${s.pm.id}`, { cost_paise: 33_00_000_00 }, 'acct'), 409, 'GA_IN_USE', 'cost after a run');
  refused(await h.call('PUT', `/general-accounting/assets/${s.dc.id}`, { dims: { [s.dim]: s.cutting } }, 'acct'), 409, 'GA_IN_USE', 'dims after a run');
  const renamed = ok(await h.call('PUT', `/general-accounting/assets/${s.pm.id}`, { name: 'Offset press, 4-colour (Demo)', serial_no: 'KPM-1 (Demo)' }, 'acct'), 'rename').asset;
  assert.equal(renamed.name, 'Offset press, 4-colour (Demo)');
  refused(await post(`/general-accounting/assets/${s.dc.id}/transfers`, { transfer_date: '2027-02-20', to_dims: { [s.dim]: s.cutting }, to_location: 'Die-cutting bay', reason: 'Moved' }),
    409, 'GA_BAD_DATE', 'into a posted run');
  refused(await post(`/general-accounting/assets/${s.dc.id}/transfers`, { transfer_date: '2027-03-11', to_dims: { [s.dim]: s.cutting }, to_location: 'Die-cutting bay' }),
    400, 'GA_BAD_INPUT', 'no reason');
  const moved = ok(await post(`/general-accounting/assets/${s.dc.id}/transfers`, {
    transfer_date: '2027-03-11', to_dims: { [s.dim]: s.cutting }, to_location: 'Die-cutting bay', reason: 'Moved to the die-cutting bay (Demo)',
  }), 'transfer');
  assert.deepEqual([moved.asset.location, moved.asset.dims[String(s.dim)], moved.transfer.from_location], ['Die-cutting bay', s.cutting, 'Press hall']);
  const mar = ok(await post('/general-accounting/assets/runs', { book_id: s.CI, from: '2027-03-01', to: '2027-03-31' }), 'March');
  const dcLines = mar.lines.filter(l => l.asset_id === s.dc.id);
  assert.deepEqual(dcLines.map(l => [l.seg_from, l.seg_to, l.days, l.dims[String(s.dim)]]),
    [['2027-03-01', '2027-03-10', 10, s.printing], ['2027-03-11', '2027-03-31', 21, s.cutting]]);
  assert.equal(dcLines.reduce((x, l) => x + l.amount_paise, 0), gaDepFor(gaTermsOf(s.dc), '2027-03-01', '2027-03-31'));
  s.mar = mar.run;
});

test('a disposal: refused while a run of it is a draft, or when a posted run charged it past the day; then a receipt with its catch-up and loss', { skip: !ON }, async () => {
  let pv = ok(await get(`/general-accounting/assets/${s.dc.id}/disposal-preview?disposal_date=2027-03-20&kind=sale&proceeds_paise=50000000&proceeds_ledger_id=${s.L.cash}`), 'preview');
  assert.match(pv.problem, /still a draft/);
  ok(await post(`/general-accounting/vouchers/${s.mar.voucher_id}/submit`, {}), 'submit March');
  ok(await post(`/general-accounting/vouchers/${s.mar.voucher_id}/approve`, {}, 'md'), 'approve March');
  pv = ok(await get(`/general-accounting/assets/${s.dc.id}/disposal-preview?disposal_date=2027-03-20&kind=sale&proceeds_paise=50000000&proceeds_ledger_id=${s.L.cash}`), 'preview 2');
  assert.match(pv.problem, /depreciated DC-001 up to 31 Mar 2027/);
  ok(await post('/general-accounting/years', { book_id: s.CI, label: '2027-28' }, 'md'), 'the next year');
  pv = ok(await get(`/general-accounting/assets/${s.dc.id}/disposal-preview?disposal_date=2027-06-15&kind=sale&proceeds_paise=50000000&proceeds_ledger_id=${s.L.cash}`), 'preview 3');
  assert.equal(pv.problem, '');
  assert.equal(pv.voucher_type, 'receipt', 'money into cash makes it a receipt');
  assert.equal(pv.catch_up_paise, gaDepFor(gaTermsOf(s.dc), '2027-04-01', '2027-06-14'));
  const booked = gaAccumAt(gaTermsOf(s.dc), '2027-03-31');
  assert.equal(pv.booked_paise, booked);
  assert.equal(pv.gain_loss_paise, 5_00_000_00 - (6_00_000_00 - booked - pv.catch_up_paise));
  refused(await post(`/general-accounting/assets/${s.dc.id}/disposals`, { disposal_date: '2027-06-15', kind: 'sale', proceeds_paise: 5_00_000_00 }),
    409, 'GA_BAD_INPUT', 'no proceeds ledger');
  const key = uuid();
  const made = ok(await post(`/general-accounting/assets/${s.dc.id}/disposals`, {
    disposal_date: '2027-06-15', kind: 'sale', proceeds_paise: 5_00_000_00, proceeds_ledger_id: s.L.cash, reason: 'Sold to a dealer (Demo)', client_key: key,
  }), 'dispose');
  assert.equal(made.disposal.status, 'draft');
  const twice = ok(await post(`/general-accounting/assets/${s.dc.id}/disposals`, {
    disposal_date: '2027-06-15', kind: 'sale', proceeds_paise: 5_00_000_00, proceeds_ledger_id: s.L.cash, client_key: key,
  }), 'the same save again');
  assert.deepEqual([twice.existing, twice.disposal.id], [true, made.disposal.id]);
  refused(await post(`/general-accounting/assets/${s.dc.id}/disposals`, { disposal_date: '2027-06-20', kind: 'discard' }), 409, 'GA_BAD_INPUT', 'a second disposal');
  const posted = ok(await post(`/general-accounting/vouchers/${made.disposal.voucher_id}/submit`, {}), 'submit the receipt').voucher;
  assert.deepEqual([posted.voucher_type, posted.status], ['receipt', 'posted'], 'a receipt needs no approver by the default rules');
  const view = ok(await get(`/general-accounting/assets/${s.dc.id}`), 'asset view');
  assert.equal(view.status, 'disposed');
  const april = ok(await get(`/general-accounting/assets/runs/preview?book=${s.CI}&from=2027-04-01&to=2027-04-30`), 'April preview');
  assert.deepEqual(april.charges.map(c => c.code), ['PM-001'], 'the disposed asset is left out');
  assert.ok(april.warnings.some(w => w.kind === 'disposal'));
});

test('the register against the ledgers: what is not in the books is said, never corrected', { skip: !ON }, async () => {
  const reg = ok(await get(`/general-accounting/assets?book=${s.CI}&as_at=2027-06-30`), 'register');
  const cost = reg.reconcile.find(r => r.ledger_id === s.L.pm);
  const accum = reg.reconcile.find(r => r.ledger_id === s.L.accum);
  assert.equal(cost.register_paise, 32_00_000_00, 'PM-001 only: DC-001 is gone');
  assert.equal(cost.books_paise, 0, 'bought for 6 lakh, sold: the ledger is back at nil (PM-001 came in no voucher here)');
  assert.equal(cost.difference_paise, -32_00_000_00);
  const pmBooked = reg.assets.find(a => a.code === 'PM-001').booked_paise;
  assert.equal(accum.register_paise, -pmBooked);
  assert.equal(accum.difference_paise, s.pmOpening, 'the opening of PM-001 is not in these books (no opening voucher)');
  const before = ok(await get(`/general-accounting/assets?book=${s.CI}&as_at=2027-06-01`), 'register before the sale');
  assert.equal(before.assets.find(a => a.code === 'DC-001').status, 'in_use', 'as at a day before its posted sale, it was in use');
  const sched = ok(await get(`/general-accounting/assets/reports/schedule?book=${s.CI}&from=2027-04-01&to=2027-06-30`), 'schedule');
  const dc = sched.assets.find(a => a.code === 'DC-001');
  assert.deepEqual([dc.cost_bf_paise, dc.disposals_paise, dc.cost_cf_paise, dc.dep_cf_paise], [6_00_000_00, 6_00_000_00, 0, 0]);
  const pm = sched.assets.find(a => a.code === 'PM-001');
  assert.equal(pm.not_run_paise, gaDepFor(gaTermsOf(s.pm), '2027-04-01', '2027-06-30'), 'nothing run for the quarter yet');
  const moves = ok(await get(`/general-accounting/assets/reports/movements?book=${s.CI}&from=2027-01-01&to=2027-06-30`), 'movements');
  assert.deepEqual(moves.additions.map(a => a.code), ['DC-001']);
  assert.deepEqual(moves.disposals.map(d => [d.code, d.status]), [['DC-001', 'posted']]);
});

test('income tax: rules proposed through the registry drive nothing until reviewed; then the block schedule rolls forward', { skip: !ON }, async () => {
  let sched = ok(await get(`/general-accounting/assets/tax/schedule?book=${s.CI}&year=2026-27`), 'schedule before');
  let plant = sched.blocks.find(b => b.block_key === 'IN.ITDEP.BLOCK.PLANT');
  assert.equal(plant.row.depreciation_paise, null);
  assert.match(plant.note, /Compliance → Rules/);
  const first = ok(await post('/general-accounting/assets/tax/rules/propose', { book_id: s.CI }), 'propose');
  assert.equal(first.proposed.length, 13, 'the build\'s eleven and the research\'s two (the energy block, actual cost)');
  assert.ok(first.proposed.every(r => r.status === 'proposed'));
  const second = ok(await post('/general-accounting/assets/tax/rules/propose', { book_id: s.CI }), 'propose again');
  assert.deepEqual([second.proposed.length, second.already.length], [0, 13]);
  refused(await post('/general-accounting/assets/tax/rules/propose', { book_id: s.CI }, 'viewer'), 403, 'GA_FORBIDDEN', 'a viewer proposes');
  for (const rule of first.proposed.filter(r => r.confidence === 'verified')) {
    refused(await post(`/general-accounting/tax-rules/${rule.id}/review`, { decision: 'approve' }, 'acct'), 403, null, 'the proposer reviews');
    ok(await post(`/general-accounting/tax-rules/${rule.id}/review`, { decision: 'approve' }, 'md'), `review ${rule.rule_key}`);
  }
  ok(await h.call('PUT', '/general-accounting/assets/tax/openings', { book_id: s.CI, block_key: 'IN.ITDEP.BLOCK.PLANT', tax_year: '2026-27', opening_wdv_paise: 18_40_000_00, source_note: 'From the 2025-26 return (Demo)' }, 'ca'), 'the CA types the opening');
  sched = ok(await get(`/general-accounting/assets/tax/schedule?book=${s.CI}&year=2026-27`), 'schedule 2026-27');
  plant = sched.blocks.find(b => b.block_key === 'IN.ITDEP.BLOCK.PLANT');
  // PM-001 (in use from 20 Apr 2026: full rate) and DC-001 (in use from 10 Jan 2027: 81 days, half rate)
  assert.deepEqual([plant.row.additions_full_paise, plant.row.additions_short_paise], [32_00_000_00, 6_00_000_00]);
  assert.equal(plant.row.depreciation_paise, 7_56_000_00 + 45_000_00);
  assert.equal(plant.row.closing_paise, 18_40_000_00 + 38_00_000_00 - 8_01_000_00);
  sched = ok(await get(`/general-accounting/assets/tax/schedule?book=${s.CI}&year=2027-28`), 'schedule 2027-28');
  plant = sched.blocks.find(b => b.block_key === 'IN.ITDEP.BLOCK.PLANT');
  assert.equal(plant.row.moneys_paise, 5_00_000_00, 'DC-001 sold in 2027-28');
  assert.equal(plant.row.depreciation_paise, Math.round((48_39_000_00 - 5_00_000_00) * 0.15));
  assert.ok(sched.rules.some(r => r.rule_key === 'IN.ITDEP.ADDITIONAL' && r.status === 'proposed'), 'the one to confirm with the CA stays proposed');
});

test('who may do what: viewers read, the department-free grants enter, exports are audited and refused without the export flag', { skip: !ON }, async () => {
  ok(await get(`/general-accounting/assets?book=${s.CI}`, 'viewer'), 'a viewer reads the register');
  refused(await post('/general-accounting/assets', { book_id: s.CI, category_id: s.catPM, name: 'X', purchase_date: '2027-01-01', cost_paise: 100 }, 'viewer'), 403, 'GA_FORBIDDEN', 'a viewer registers');
  refused(await get(`/general-accounting/assets/${s.pm.id}`, 'dpOnly'), 404, 'GA_NOT_FOUND', 'another book\'s asset');
  refused(await get(`/general-accounting/assets?book=${s.CI}`, 'plant'), 403, 'GA_FORBIDDEN', 'no grant');
  refused(await post('/general-accounting/assets/categories', { book_id: s.CI, code: 'Z', name: 'Z', method: 'slm', life_months: 12, asset_ledger_id: s.L.pm, expense_ledger_id: s.L.dep }, 'staff'),
    403, 'GA_FORBIDDEN', 'finance staff set the policy');
  const staffAsset = ok(await post('/general-accounting/assets', { book_id: s.CI, category_id: s.catPM, name: 'Guillotine (Demo)', purchase_date: '2027-02-01', cost_paise: 2_00_000_00 }, 'staff'), 'finance staff register').asset;
  assert.equal(staffAsset.code, 'PM-002');
  refused(await post('/general-accounting/assets', { book_id: s.CI, category_id: s.catPM, name: 'Y', purchase_date: '2027-01-01', cost_paise: 100 }, 'ca'), 403, 'GA_FORBIDDEN', 'the CA registers');
  refused(await post('/general-accounting/assets/exports/audit', { book_id: s.CI, report: 'register', format: 'xlsx', rows: 2 }, 'auditor'), 403, 'GA_FORBIDDEN', 'no export flag');
  ok(await post('/general-accounting/assets/exports/audit', { book_id: s.CI, report: 'register', format: 'xlsx', rows: 2 }, 'md'), 'export audited');
  const logged = await h.db.q(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND entity = 'asset_report' AND action = 'export'`, [s.CI]);
  assert.equal(logged[0].n, 1);
  ok(await h.call('DELETE', `/general-accounting/assets/${staffAsset.id}`, null, 'acct'), 'delete an unused asset');
  refused(await h.call('DELETE', `/general-accounting/assets/${s.pm.id}`, null, 'acct'), 409, 'GA_IN_USE', 'delete one with runs');
  const history = await h.db.q(`SELECT action FROM ga_audit_log WHERE entity = 'asset' AND entity_id = $1 ORDER BY id`, [s.dc.id]);
  assert.deepEqual(history.map(r => r.action), ['create', 'transfer', 'dispose'], 'the record panel\'s History reads these');
});

test('the demo seed: three fictional assets, two categories, the rules reviewed, and the H1 FY 2026-27 run as a draft journal; twice is once', { skip: !ON }, async () => {
  const actors = {
    acct: { id: h.users.acct.id, name: 'Test Accountant', roles: ['accountant'] },
    md: { id: h.users.md.id, name: 'Test MD', roles: ['approver', 'admin'] },
  };
  const { gaSeedAssetsDemo } = await import('./ga-assets.js');
  const once = await h.db.tx((qc, oc) => gaSeedAssetsDemo(qc, oc, { bookId: s.DP, actors }));
  assert.deepEqual(once.assets, ['PM-001', 'DC-001', 'IT-001']);
  assert.deepEqual(once.categories, ['PM', 'COMP']);
  assert.equal(once.run.existing, false);
  assert.deepEqual([once.run.run.period_from, once.run.run.period_to, once.run.run.status, once.run.run.frequency], ['2026-04-01', '2026-09-30', 'draft', 'half_year']);
  const active = await h.db.q(`SELECT COUNT(*)::int AS n FROM ga_tax_rules WHERE book_id = $1 AND rule_key LIKE 'IN.ITDEP.%' AND status = 'active'`, [s.DP]);
  assert.equal(active[0].n, 10, 'the verified ten reviewed; the three to confirm stay proposed');
  const twice = await h.db.tx((qc, oc) => gaSeedAssetsDemo(qc, oc, { bookId: s.DP, actors }));
  assert.deepEqual([twice.assets, twice.categories, twice.run.existing, twice.run.run.id], [[], [], true, once.run.run.id]);
  // The books begin on 1 Jan 2027 here, so the H1 journal can be drafted but not posted: the months before are Tally's.
  refused(await post(`/general-accounting/vouchers/${once.run.run.voucher_id}/submit`, {}), 409, 'GA_BEFORE_BOOKS', 'H1 is before the books begin');
  // Asked to post it (the local preview, whose books begin on 1 April 2026), here it cannot: it stays a draft and says why, and nothing
  // the seed made is lost with it.
  const posting = await h.db.tx((qc, oc) => gaSeedAssetsDemo(qc, oc, { bookId: s.DP, actors, post: true }));
  assert.equal(posting.posted, false);
  assert.match(posting.post_note ?? '', /before the books begin/i, posting.post_note);
  assert.equal((await h.db.one('SELECT status FROM ga_vouchers WHERE id = $1', [once.run.run.voucher_id])).status, 'draft');
  assert.equal((await h.db.one(`SELECT COUNT(*)::int AS n FROM ga_assets WHERE book_id = $1`, [s.DP])).n, 3);
  const tax = ok(await get(`/general-accounting/assets/tax/schedule?book=${s.DP}&year=2026-27`), 'DP tax schedule');
  assert.ok(tax.blocks.find(b => b.block_key === 'IN.ITDEP.BLOCK.COMPUTERS').row.depreciation_paise > 0);
});
