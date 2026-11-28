// The ERP additions loader (plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 9; design §8.6, R5): the checks on the
// list, which databases count as local, and the command line's refusal of a remote database before it connects.
//
//   cd server && node --test src/erp-additions.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { erpAdditionsPlan, erpCheckAdditions, erpHostIsLocal, erpUnitOf } from './erp-additions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/erp-additions-load.mjs');

// A row of the additions list as Migration › Items downloads it (ga-mig-items.js gaMigAdditions). Every name here is invented.
const row = over => ({ key: null, kind: null, checked: true, name: null, gstin: null, state_code: null, segment: null, customer_key: null,
  customer_id: null, party_item_code: null, product_type: null, category: null, unit: null, hsn: null, erp_id: null, ...over });
const LIST = { book_id: 1, made_at: '2026-11-28T09:00:00.000Z', rows: [
  row({ key: 'party:lotus remedies (demo)', kind: 'customer', name: 'Lotus Remedies (Demo)', state_code: '03', segment: 'pharma' }),
  row({ key: 'item:demo-item-0004', kind: 'product', name: 'Lotus 650 carton (Demo)', customer_key: 'party:lotus remedies (demo)', product_type: 'carton' }),
] };

test('a remote DATABASE_URL is refused before connecting, without --live', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-additions-'));
  try {
    const list = path.join(dir, 'list.json');
    fs.writeFileSync(list, JSON.stringify(LIST));
    const env = { ...process.env, DATABASE_URL: 'postgresql://u:p@db.example.com:5432/x' };
    delete env.PGHOST;
    for (const mode of [[], ['--apply']]) {
      const run = spawnSync(process.execPath, [CLI, list, ...mode], { cwd: ROOT, encoding: 'utf8', timeout: 60000, env });
      assert.equal(run.status, 2, `${mode.join(' ') || 'dry run'}: ${run.stderr}${run.stdout}`);
      assert.match(run.stderr, /^Refusing db\.example\.com: not a local database\. Pass --live to load the checked rows there\.$/m);
      assert.doesNotMatch(run.stderr + run.stdout, /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo|ETIMEDOUT/, 'it never tried to connect');
      assert.doesNotMatch(run.stderr + run.stdout, /u:p@|Lotus/, 'no password and no names printed');
      assert.deepEqual(fs.readdirSync(dir), ['list.json'], 'no result file');
    }
    const bare = spawnSync(process.execPath, [CLI, list], { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...env, DATABASE_URL: '' } });
    assert.equal(bare.status, 2, 'no DATABASE_URL, no run');
    assert.match(bare.stderr, /DATABASE_URL/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('localhost, 127.0.0.1 and ::1 are local', () => {
  for (const url of ['postgresql://postgres:postgres@localhost:5439/cierp', 'postgresql://u:p@127.0.0.1:55432/x', 'postgresql://u:p@[::1]:5432/x',
    'postgres://u:password@LocalHost/x']) assert.equal(erpHostIsLocal(url), true, url);
  // pg's own reading decides: a ?host= parameter wins over the host before the port
  for (const url of ['postgresql://u:p@db.example.com:5432/x', 'postgresql://u:p@localhost:5432/x?host=db.example.com', 'postgresql://u:p@localhost.example.com/x',
    'postgresql://u:password@127.0.0.2/x', 'not a url', '', null]) assert.equal(erpHostIsLocal(url), false, String(url));
});

test('a product with no customer and a material category the ERP lacks are problems', () => {
  const list = { rows: [
    row({ key: 'party:asha', kind: 'customer', name: 'Asha Pharma (Demo)', segment: 'fmcg' }),
    row({ key: 'party:vasu', kind: 'vendor', name: 'Vasu Boards (Demo)' }),
    row({ key: 'item:p1', kind: 'product', name: 'Asha 10 carton (Demo)', customer_key: 'party:asha' }),
    row({ key: 'item:p2', kind: 'product', name: 'Nobody carton (Demo)' }),
    row({ key: 'item:p3', kind: 'product', name: 'Vasu carton (Demo)', customer_key: 'party:vasu' }),
    row({ key: 'item:p4', kind: 'product', name: 'Old customer carton (Demo)', customer_id: 7 }),
    row({ key: 'item:m1', kind: 'material', name: 'Kraft liner (Demo)', category: 'paper' }),
    row({ key: 'item:m2', kind: 'material', name: 'Gold foil (Demo)', category: 'foil' }),
    row({ key: 'party:bela', kind: 'customer', name: 'Bela Labs (Demo)', segment: 'retail' }),
    row({ key: 'item:x', kind: 'tool', name: 'D-1 (Demo)' }),
    row({ key: 'item:n', kind: 'material', name: '  ', category: 'ink' }),
    row({ key: 'party:asha', kind: 'customer', name: 'Asha Pharma again (Demo)' }),
    row({ key: 'p5', kind: 'product', name: 'Keyless carton (Demo)', customer_key: 'party:asha' }),
  ] };
  const { rows, problems } = erpCheckAdditions(list);
  assert.deepEqual(rows.map(r => r.key), ['party:asha', 'party:vasu', 'item:p1', 'item:p4', 'item:m2']);
  assert.deepEqual(problems.map(p => p.key), ['item:p2', 'item:p3', 'item:m1', 'party:bela', 'item:x', 'item:n', 'party:asha', 'p5']);
  const why = key => problems.filter(p => p.key === key).map(p => p.why).join(' | ');
  assert.match(why('item:p2'), /needs its customer/);
  assert.match(why('item:p3'), /needs its customer/, 'a vendor is no customer');
  assert.match(why('item:m1'), /board, ink, foil, adhesive, laminate, other or trading/);
  assert.match(why('party:bela'), /pharma or fmcg/);
  assert.match(why('item:x'), /customer, a vendor, a material or a product/);
  assert.match(why('item:n'), /key, a kind and a name/);
  assert.match(why('party:asha'), /twice/);
  assert.match(why('p5'), /item:<its Tally GUID>/);
  assert.equal(rows[0].segment, 'fmcg');
  assert.equal(erpCheckAdditions({ rows: [row({ key: 'party:c', kind: 'customer', name: 'Chirag Labs (Demo)' })] }).rows[0].segment, 'pharma',
    'a customer with no segment takes the ERP\'s own default');
  assert.deepEqual(erpCheckAdditions([list.rows[0]]).rows.map(r => r.key), ['party:asha'], 'a bare list of rows is read too');
  assert.deepEqual(erpCheckAdditions(null), { rows: [], problems: [] });
});

test('a load takes customers and vendors, then materials, then products; live leaves the unchecked out, and a product whose customer is left out', () => {
  const list = { rows: [
    row({ key: 'item:p1', kind: 'product', name: 'Asha 10 carton (Demo)', customer_key: 'party:asha' }),
    row({ key: 'item:m1', kind: 'material', name: 'Gold foil (Demo)', category: 'foil', checked: false }),
    row({ key: 'party:asha', kind: 'customer', name: 'Asha Pharma (Demo)', checked: false }),
    row({ key: 'party:vasu', kind: 'vendor', name: 'Vasu Boards (Demo)' }),
    row({ key: 'item:p2', kind: 'product', name: 'Old customer carton (Demo)', customer_id: 7, checked: false }),
  ] };
  assert.deepEqual(erpAdditionsPlan(list).take.map(r => r.key), ['party:asha', 'party:vasu', 'item:m1', 'item:p1', 'item:p2']);
  assert.deepEqual(erpAdditionsPlan(list).left_out, []);
  const live = erpAdditionsPlan(list, { live: true });
  assert.deepEqual(live.take.map(r => r.key), ['party:vasu']);
  assert.deepEqual(live.left_out, [{ key: 'party:asha', why: 'unchecked' }, { key: 'item:m1', why: 'unchecked' }, { key: 'item:p1', why: 'customer left out' },
    { key: 'item:p2', why: 'unchecked' }]);
});

test('a board is kept in sheets; other materials in Tally\'s unit as the ERP writes it, else the material master\'s default', () => {
  assert.deepEqual([erpUnitOf('board', 'Nos'), erpUnitOf('board', 'Kgs'), erpUnitOf('board', null)], ['sheets', 'sheets', 'sheets']);
  assert.deepEqual([erpUnitOf('ink', 'Kgs'), erpUnitOf('ink', ' KG '), erpUnitOf('other', 'No'), erpUnitOf('trading', 'Pc'), erpUnitOf('foil', 'Rolls')],
    ['kg', 'kg', 'nos', 'pcs', 'rolls']);
  assert.deepEqual([erpUnitOf('ink', ''), erpUnitOf('trading', null), erpUnitOf('adhesive', undefined)], ['kg', 'pcs', 'kg']);
});
