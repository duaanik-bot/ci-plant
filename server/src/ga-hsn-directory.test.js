// General Accounting — GSTN's HSN/SAC list, without a database (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md
// §D, plan Task 3; research docs/superpowers/specs/2026-11-21-ga-hsn-directory-notes.md): reading GSTN's workbook and cleaning it, the difference
// between a file and the list in use, the download (a fake fetch: these tests never touch the network), the upload's file and its 4 MB ceiling,
// and the migration's shape. What needs a database is ga-pg-hsn-directory.test.js (GA_PG=1); the screens are ga-hsn-ui.test.js.
//
// GSTN's own file is never in the repository (GSTN's terms; the repository is public): every workbook here is built in memory, with
// invented descriptions.
//   cd server && node --test src/ga-hsn-directory.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GA_HSN_DOWNLOAD_MAX_BYTES, GA_HSN_PORTAL_SEARCH, GA_HSN_SOURCE_URL, GA_HSN_UPLOAD_MAX_BYTES, gaHsnCleanCode, gaHsnCleanText, gaHsnDiff,
  gaHsnCheck, gaHsnDownload, gaHsnParseWorkbook, gaHsnUploadOf,
} from './ga-hsn-directory.js';
import { GA_SENTENCES } from './ga-errors.js';

const ExcelJS = (await import('exceljs')).default;
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

// A workbook in memory: [[sheet name, rows], …], each row an array of cells (a number stays a number).
async function xlsx(sheets) {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of sheets) {
    const ws = wb.addWorksheet(name);
    for (const row of rows) ws.addRow(row);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const HSN_HEAD = ['HSN_CD', 'HSN_Description'];
const SAC_HEAD = ['SAC_CD', 'SAC_Description'];
const SAC_ONE = ['SAC_MSTR', [SAC_HEAD, [99, 'Invented: every service (test)']]];
const codes = list => list.map(r => r.code);
const textOf = (list, code) => list.find(r => r.code === code)?.description;

// ── Reading GSTN's workbook ────────────────────────────────────────────────────────────────────────────────────────

test('gaHsnParseWorkbook restores a lost leading zero by the digit count', async () => {
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD,
    ['1', 'Invented chapter one (test)'],
    ['0105', 'Invented heading of chapter one (test)'],
    ['305', 'Invented heading that lost its zero (test)'],
    [30559, 'Invented six digits typed as a number (test)'],
    ['3074330', 'Invented eight digits that lost a zero (test)'],
    ['4819', 'Invented boxes (test)'],
    ['48191010', 'Invented corrugated boxes (test)'],
  ]], SAC_ONE]);
  const parsed = await gaHsnParseWorkbook(file);
  assert.deepEqual(codes(parsed.goods), ['01', '0105', '0305', '030559', '03074330', '4819', '48191010'], 'sorted, every code 2, 4, 6 or 8 digits');
  assert.equal(textOf(parsed.goods, '030559'), 'Invented six digits typed as a number (test)');
  assert.equal(textOf(parsed.goods, '03074330'), 'Invented eight digits that lost a zero (test)');
  // the repair is said, for the person who reviews the file
  assert.ok(parsed.problems.some(p => p.includes('"30559"') && p.includes('030559')), parsed.problems.join(' | '));
  assert.ok(parsed.problems.some(p => p.includes('"3074330"') && p.includes('03074330')));
  assert.ok(!parsed.problems.some(p => p.includes('48191010')), 'a code written whole needs no word');
  // the cleaning of one code, on its own
  for (const [raw, code] of [['1', '01'], ['305', '0305'], ['30559', '030559'], ['3074330', '03074330'], ['4819', '4819'], ['48191010', '48191010'],
    [30559, '030559'], ['2307 00', '230700'], [' 48 19 10 ', '481910'], ['4819 10', '481910']]) {
    assert.equal(gaHsnCleanCode(raw), code, JSON.stringify(raw));
  }
  for (const raw of ['', null, undefined, 'abc', '48.19', '481910101', '-4819', 4.5, '48a1']) assert.equal(gaHsnCleanCode(raw), null, JSON.stringify(raw));
});

test('gaHsnParseWorkbook removes inner spaces and _x000D_ and ~', async () => {
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD,
    ['2307 00', 'Invented chapter words~Invented heading words'],
    ['48 19', 'Invented line one\r\ninvented line two'],
    ['4820', '   Invented   text   with    doubled spaces  '],
    ['4821', 'Invented tab\there~~'],
    ['4822', '~Invented leading mark'],
  ]], SAC_ONE]);
  const parsed = await gaHsnParseWorkbook(file);
  assert.deepEqual(codes(parsed.goods), ['230700', '4819', '4820', '4821', '4822']);
  assert.equal(textOf(parsed.goods, '230700'), 'Invented chapter words — Invented heading words', 'the ~ that joins a chapter to a heading reads as a dash');
  assert.equal(textOf(parsed.goods, '4819'), 'Invented line one invented line two');
  assert.equal(textOf(parsed.goods, '4820'), 'Invented text with doubled spaces');
  assert.equal(textOf(parsed.goods, '4821'), 'Invented tab here');
  assert.equal(textOf(parsed.goods, '4822'), 'Invented leading mark');
  assert.ok(parsed.problems.some(p => p.includes('"2307 00"') && p.includes('230700')));
  // Excel's escaped carriage return, as some readers leave it, and the control characters a database's JSON refuses
  assert.equal(gaHsnCleanText('Invented one_x000D_\nInvented two'), 'Invented one Invented two');
  assert.equal(gaHsnCleanText('Invented_x000d_three'), 'Invented three');
  assert.equal(gaHsnCleanText('Invented\u0000four\u0007five'), 'Invented four five');
  assert.equal(gaHsnCleanText('A~B~C'), 'A — B — C');
  assert.equal(gaHsnCleanText({ richText: [{ text: 'Invented ' }, { text: 'rich text' }] }), 'Invented rich text');
  assert.equal(gaHsnCleanText({ formula: 'A1', result: 'Invented result' }), 'Invented result');
  // text Excel took for a formula ("--- X" typed into a cell is the formula =--- X, whose result is #NAME?) is the text that was typed
  assert.equal(gaHsnCleanText({ formula: '--- INVENTED WRAP', result: { error: '#NAME?' } }), '--- INVENTED WRAP');
  assert.equal(gaHsnCleanText({ formula: 'A1+1', result: 7 }), '7', 'a formula that worked is its result');
  for (const blank of [null, undefined, '', '   ', '~', ' ~ ~ ', { error: '#N/A' }, { formula: 'A1', result: '' }]) {
    assert.equal(gaHsnCleanText(blank), '', JSON.stringify(blank));
  }
});

test('gaHsnParseWorkbook reads a description Excel took for a formula as the text that was typed, and says so', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('HSN_MSTR');
  ws.addRow(HSN_HEAD);
  ws.addRow(['520831', 'Invented plain weave (test)']);
  ws.addRow(['52083110', null]);
  ws.getCell('B3').value = { formula: '--- INVENTED WRAP', result: { error: '#NAME?' } };
  const sac = wb.addWorksheet('SAC_MSTR');
  sac.addRow(SAC_HEAD);
  sac.addRow([99, 'Invented: every service (test)']);
  const parsed = await gaHsnParseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.deepEqual(parsed.goods, [{ code: '520831', description: 'Invented plain weave (test)' }, { code: '52083110', description: '--- INVENTED WRAP' }]);
  assert.ok(parsed.problems.some(p => /HSN_MSTR row 3: 52083110's description was saved in Excel as a formula/.test(p)), parsed.problems.join(' | '));
});

test('gaHsnParseWorkbook reads SAC numbers as text', async () => {
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD, ['4819', 'Invented boxes (test)']]],
    ['SAC_MSTR', [SAC_HEAD, [99, 'Invented: every service (test)'], [9954, 'Invented building services (test)'], [995411, 'Invented house building (test)'],
      ['998912', 'Invented printing, written as text (test)']]]]);
  const parsed = await gaHsnParseWorkbook(file);
  assert.deepEqual(parsed.services, [
    { code: '99', description: 'Invented: every service (test)' },
    { code: '9954', description: 'Invented building services (test)' },
    { code: '995411', description: 'Invented house building (test)' },
    { code: '998912', description: 'Invented printing, written as text (test)' },
  ]);
  assert.ok(parsed.services.every(r => typeof r.code === 'string'));
  assert.deepEqual(codes(parsed.goods), ['4819']);
  assert.deepEqual(parsed.problems, [], 'a code that is a number is no problem');
});

test('gaHsnParseWorkbook keeps the first of a duplicate and says so', async () => {
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD,
    ['4819', 'Invented first text (test)'],
    ['4819', 'Invented second text (test)'],
    // Ruling: a code GSTN wrote whole wins over the same code that needed repair, wherever it stands; between two of a kind, the first
    ['2307 00', 'Invented repaired text (test)'],
    ['230700', 'Invented whole text (test)'],
    [30559, 'Invented repaired again (test)'],
  ]], ['SAC_MSTR', [SAC_HEAD, [9954, 'Invented first service (test)'], ['9954', 'Invented second service (test)']]]]);
  const parsed = await gaHsnParseWorkbook(file);
  assert.deepEqual(codes(parsed.goods), ['030559', '230700', '4819'], 'each code once');
  assert.equal(textOf(parsed.goods, '4819'), 'Invented first text (test)', 'the first is kept');
  assert.equal(textOf(parsed.goods, '230700'), 'Invented whole text (test)', 'the code written whole is kept over the repaired one');
  assert.equal(textOf(parsed.services, '9954'), 'Invented first service (test)');
  const twice = parsed.problems.filter(p => /twice/.test(p));
  assert.equal(twice.length, 3, parsed.problems.join(' | '));
  assert.ok(twice.some(p => p.startsWith('4819 is in the file twice') && /HSN_MSTR row 2/.test(p) && /HSN_MSTR row 3/.test(p) && /kept HSN_MSTR row 2/.test(p)), twice.join(' | '));
  assert.ok(twice.some(p => p.startsWith('230700 is in the file twice') && /kept HSN_MSTR row 5/.test(p)), twice.join(' | '));
  assert.ok(twice.some(p => p.startsWith('9954 is in the file twice')));
});

test('gaHsnParseWorkbook finds the sheets and columns by name, not position', async () => {
  const file = await xlsx([
    ['Read me', [['Invented notes for a test workbook'], ['HSN_CD', 'HSN_Description'], ['0000', 'not a code sheet']]],
    ['SAC_MSTR', [['Notes', 'SAC_Description', 'SAC_CD'], ['x', 'Invented printing service (test)', 998912]]],
    ['hsn_mstr', [['Invented list title'], ['', 'HSN_Description', 'Extra', 'HSN_CD'], ['', 'Invented boxes (test)', 'ignored', '4819'],
      [null, null, null, null], ['', 'Invented corrugated (test)', '', '481910']]],
  ]);
  const parsed = await gaHsnParseWorkbook(file);
  assert.deepEqual(parsed.goods, [{ code: '4819', description: 'Invented boxes (test)' }, { code: '481910', description: 'Invented corrugated (test)' }]);
  assert.deepEqual(parsed.services, [{ code: '998912', description: 'Invented printing service (test)' }]);
  assert.deepEqual(parsed.problems, []);
});

test('gaHsnParseWorkbook refuses a workbook without HSN_MSTR with a plain problem', async () => {
  const noSheet = await gaHsnParseWorkbook(await xlsx([['Sheet1', [HSN_HEAD, ['4819', 'Invented boxes (test)']]], SAC_ONE]));
  assert.deepEqual(noSheet.goods, []);
  assert.ok(noSheet.problems.some(p => /no sheet named HSN_MSTR/.test(p) && /not GSTN's HSN\/SAC list/.test(p)), noSheet.problems.join(' | '));
  const noColumn = await gaHsnParseWorkbook(await xlsx([['HSN_MSTR', [['Code', 'Text'], ['4819', 'Invented (test)']]], SAC_ONE]));
  assert.deepEqual(noColumn.goods, []);
  assert.ok(noColumn.problems.some(p => /HSN_MSTR has no HSN_CD column/.test(p)), noColumn.problems.join(' | '));
  const noText = await gaHsnParseWorkbook(await xlsx([['HSN_MSTR', [['HSN_CD', 'Text'], ['4819', 'Invented (test)']]], SAC_ONE]));
  assert.ok(noText.problems.some(p => /HSN_MSTR has no HSN_Description column/.test(p)), noText.problems.join(' | '));
  const notExcel = await gaHsnParseWorkbook(Buffer.from('<html><body>Invented maintenance page</body></html>'));
  assert.deepEqual([notExcel.goods, notExcel.services], [[], []]);
  assert.match(notExcel.problems[0], /could not be read as an Excel workbook/);
  // a row with no code, or no description, is left out and said
  const gaps = await gaHsnParseWorkbook(await xlsx([['HSN_MSTR', [HSN_HEAD, ['', 'Invented orphan text (test)'], ['4819', ''], ['48A1', 'Invented bad code (test)'],
    ['4820', 'Invented kept (test)']]], SAC_ONE]));
  assert.deepEqual(codes(gaps.goods), ['4820']);
  assert.ok(gaps.problems.some(p => /HSN_MSTR row 2 has a description but no code/.test(p)), gaps.problems.join(' | '));
  assert.ok(gaps.problems.some(p => /HSN_MSTR row 3: 4819 has no description/.test(p)));
  assert.ok(gaps.problems.some(p => /HSN_MSTR row 4: "48A1" is not a code of 2 to 8 digits/.test(p)));
});

// ── The difference between a file and the list in use ──────────────────────────────────────────────────────────────

test('gaHsnDiff: added, changed, gone and counts', () => {
  const current = [
    { code: '48', kind: 'goods', description: 'Invented chapter', active: true },
    { code: '4819', kind: 'goods', description: 'Invented boxes', active: true },
    { code: '4820', kind: 'goods', description: 'Invented registers', active: true },
    { code: '4821', kind: 'goods', description: 'Invented labels', active: false },     // gone from an earlier file, back in this one
    { code: '4822', kind: 'goods', description: 'Invented bobbins', active: false },    // gone before, still gone: not gone again
    { code: '9954', kind: 'services', description: 'Invented building', active: true },
  ];
  const parsed = {
    goods: [{ code: '48', description: 'Invented chapter' }, { code: '4819', description: 'Invented boxes, renamed' },
      { code: '4821', description: 'Invented labels' }, { code: '4823', description: 'Invented other articles' }],
    services: [{ code: '9954', description: 'Invented building' }, { code: '998912', description: 'Invented printing' }],
    problems: [],
  };
  const d = gaHsnDiff(current, parsed);
  assert.deepEqual(d.added, [{ code: '4823', description: 'Invented other articles', kind: 'goods' }, { code: '998912', description: 'Invented printing', kind: 'services' }]);
  assert.deepEqual(d.changed, [{ code: '4819', from: 'Invented boxes', to: 'Invented boxes, renamed' }]);
  assert.deepEqual(d.gone, ['4820']);
  assert.deepEqual(d.back, ['4821']);
  assert.deepEqual(d.counts, { added: 2, added_goods: 1, added_services: 1, changed: 1, gone: 1, back: 1, unchanged: 2, goods: 4, services: 2 });
  // the first file: every code to add
  const first = gaHsnDiff([], parsed);
  assert.equal(first.added.length, 6);
  assert.deepEqual([first.counts.added_goods, first.counts.added_services, first.counts.changed, first.counts.gone, first.counts.back], [4, 2, 0, 0, 0]);
  // the same file again: nothing
  const same = gaHsnDiff([...parsed.goods.map(r => ({ ...r, kind: 'goods', active: true })), ...parsed.services.map(r => ({ ...r, kind: 'services', active: true }))], parsed);
  assert.deepEqual([same.added, same.changed, same.gone, same.back, same.counts.unchanged], [[], [], [], [], 6]);
  // a re-appearing code whose text changed too is back AND changed
  const both = gaHsnDiff([{ code: '4821', kind: 'goods', description: 'Old invented', active: false }], { goods: [{ code: '4821', description: 'New invented' }], services: [] });
  assert.deepEqual([both.back, both.changed], [['4821'], [{ code: '4821', from: 'Old invented', to: 'New invented' }]]);
});

// ── The download (a fake fetch: no network) ────────────────────────────────────────────────────────────────────────

const refusedAs = (code, status, message) => e => {
  assert.equal(e.status, status, e.message);
  assert.equal(e.body?.code, code, e.message);
  if (message) assert.match(e.message, message);
  return true;
};
const fakeResponse = ({ status = 200, headers = {}, chunks = [], url = GA_HSN_SOURCE_URL } = {}) => {
  let i = 0;
  return {
    ok: status >= 200 && status < 300, status, url,
    headers: new Headers(headers),
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) },
  };
};

test('gaHsnDownload: a failed or slow fetch is GA_HSN_DOWNLOAD_FAILED; an oversized file is refused', async t => {
  t.mock.method(console, 'error', () => {});   // each refusal is also a line of the server's log (read by the tests below): not this output's
  assert.equal(GA_HSN_DOWNLOAD_MAX_BYTES, 5_000_000);
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD, ['4819', 'Invented boxes (test)']]], SAC_ONE]);
  // it goes: one GET of GSTN's file, nothing sent with it
  const calls = [];
  const got = await gaHsnDownload({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return new Response(file, { status: 200, headers: { 'last-modified': 'Wed, 18 Nov 2026 13:14:25 GMT', etag: '"inv-123"' } });
  } });
  assert.ok(Buffer.isBuffer(got.buffer) && got.buffer.equals(file));
  assert.deepEqual([got.lastModified, got.etag], ['Wed, 18 Nov 2026 13:14:25 GMT', '"inv-123"']);
  assert.equal(got.url, GA_HSN_SOURCE_URL);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GA_HSN_SOURCE_URL);
  assert.ok(!calls[0].init?.method || calls[0].init.method === 'GET', 'a plain GET');
  assert.equal(calls[0].init?.body, undefined, 'nothing is sent');
  assert.ok(calls[0].init?.signal, 'and it can be cut off');

  const failed = refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /could not be downloaded just now\. Download it from the GST portal and upload it here\./);
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => { throw new TypeError('fetch failed'); } }), failed);
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => new Response('Invented: busy', { status: 503 }) }), failed);
  // slow: cut off at the timeout, whether the fetch listens to the signal or not
  for (const fetchImpl of [
    (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    () => new Promise(() => {}),
  ]) {
    const started = Date.now();
    await assert.rejects(gaHsnDownload({ fetchImpl, timeoutMs: 40 }), failed);
    assert.ok(Date.now() - started < 2000, 'it gives up at the timeout');
  }
  // a body that stalls half-way is cut off too
  const stalled = { ...fakeResponse({ chunks: [] }), body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } };
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => stalled, timeoutMs: 40 }), failed);

  // oversized: refused by what the server says it will send, and by what it sends
  const tooBig = refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /larger than 5 MB/);
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => fakeResponse({ headers: { 'content-length': String(GA_HSN_DOWNLOAD_MAX_BYTES + 1) }, chunks: [file] }) }), tooBig);
  const big = new Uint8Array(600 * 1024);
  big.set(file.subarray(0, 4));
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => fakeResponse({ chunks: Array(9).fill(big) }) }), tooBig, 'no length given, the bytes counted');
  await assert.rejects(gaHsnDownload({ maxBytes: 1000, fetchImpl: async () => fakeResponse({ chunks: [file] }) }), refusedAs('GA_HSN_DOWNLOAD_FAILED', 502));
  // a page that is no Excel file (GSTN's site under maintenance, a login page) is no file of GSTN's list
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => new Response('<html>Invented maintenance</html>', { status: 200 }) }),
    refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /not an Excel file/));
  await assert.rejects(gaHsnDownload({ fetchImpl: async () => new Response(new Uint8Array(0), { status: 200 }) }), refusedAs('GA_HSN_DOWNLOAD_FAILED', 502));
  // the sentence the screens fall back to is the brief's
  assert.equal(GA_SENTENCES.GA_HSN_DOWNLOAD_FAILED, "GSTN's file could not be downloaded just now. Download it from the GST portal and upload it here.");
  assert.match(GA_SENTENCES.GA_HSN_BAD_FILE, /^That file is not GSTN's HSN\/SAC list\./);
});

// ── What fails is said in the server's log, and a server fault is not a bad file (final review, 2026-11-21) ───────────────────

// console.error, caught while `run` runs: the lines written.
async function logged(run) {
  const lines = [];
  const was = console.error;
  console.error = (...parts) => { lines.push(parts.map(p => (typeof p === 'string' ? p : String(p))).join(' ')); };
  try { await run(); } finally { console.error = was; }
  return lines;
}
const ACTOR = { id: 1, name: 'Invented Person (test)' };
// gaHsnCheck before it touches a list: the lock taken, no file waiting, none in use (no database: what it asks answers nothing).
const NO_DB = { qc: async () => [], oc: async () => null };

test('a download that fails says why in one line of the server\'s log — the error or the HTTP status and type, the address, the bytes — and is refused as before', async () => {
  const failed = refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /could not be downloaded just now\. Download it from the GST portal and upload it here\./);
  // the fetch itself fails: no route to GSTN (Node's fetch puts the reason in its cause)
  const unreachable = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND tutorial.gst.gov.in'), { code: 'ENOTFOUND' }) });
  };
  let lines = await logged(() => assert.rejects(gaHsnDownload({ fetchImpl: unreachable }), failed));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], /^\[ga-hsn\] GA_HSN_DOWNLOAD_FAILED /);
  assert.match(lines[0], /error: TypeError: fetch failed \(cause ENOTFOUND: getaddrinfo ENOTFOUND tutorial\.gst\.gov\.in\)/);
  assert.ok(lines[0].includes(`url: ${GA_HSN_SOURCE_URL}`), lines[0]);
  // GSTN refuses the request (a host it will not serve): the status and the content type, never what the page said
  const refusing = async () => new Response('Invented: Access Denied page', { status: 403, headers: { 'content-type': 'text/html', 'content-length': '28' } });
  lines = await logged(() => assert.rejects(gaHsnDownload({ fetchImpl: refusing }), failed));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], /status: 403 \| type: text\/html \| bytes: 28/);
  assert.ok(lines[0].includes(`url: ${GA_HSN_SOURCE_URL}`), lines[0]);
  assert.doesNotMatch(lines[0], /Access Denied/);
  // a page that is no Excel file (a maintenance page): what it was and how big, never what it held
  const page = '<html>Invented maintenance page SECRET-WORDS</html>';
  const maintenance = async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  lines = await logged(() => assert.rejects(gaHsnDownload({ fetchImpl: maintenance }), refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /not an Excel file/)));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], new RegExp(`status: 200 \\| type: text/html; charset=utf-8 \\| bytes: ${Buffer.byteLength(page)}`));
  assert.doesNotMatch(lines[0], /SECRET-WORDS|maintenance/);
  // too slow: one line saying so, and none more when the fetch then gives up on the abort
  const listening = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  lines = await logged(async () => {
    await assert.rejects(gaHsnDownload({ fetchImpl: listening, timeoutMs: 40 }), failed);
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  assert.deepEqual(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], /error: no answer within 40 ms/);
  // too big, by what the server said it would send
  lines = await logged(() => assert.rejects(gaHsnDownload({ fetchImpl: async () => fakeResponse({ headers: { 'content-length': String(GA_HSN_DOWNLOAD_MAX_BYTES + 1) } }) }),
    refusedAs('GA_HSN_DOWNLOAD_FAILED', 502, /larger than 5 MB/)));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], new RegExp(`bytes: ${GA_HSN_DOWNLOAD_MAX_BYTES + 1} \\(declared\\)`));
  for (const line of lines) assert.doesNotMatch(line, /[\r\n]/, 'one line');
});

test('exceljs that will not load is the server\'s fault, never "not an Excel workbook": loaded outside the parse\'s try, its error passed on by the parse and the check', async () => {
  const fn = read('./ga-hsn-directory.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .match(/export async function gaHsnParseWorkbook\([\s\S]*?\n\}\n/)?.[0] ?? '';
  const guarded = [...fn.matchAll(/try \{([\s\S]*?)\} catch/g)].map(m => m[1]);
  assert.ok(guarded.length >= 1 && guarded.some(t => /xlsx\.load\(/.test(t)), 'the file\'s read is still guarded');
  for (const t of guarded) assert.doesNotMatch(t, /import\(|loadExcel\(|new ExcelJS\.Workbook\(/, 'the module is loaded, and the workbook made, outside the try');
  assert.match(fn, /await loadExcel\(\)/);
  // behaviour: a loader that fails is passed on as itself — by the parse, and by the check (whose route maps it to a 500 that app.js logs)
  const file = await xlsx([['HSN_MSTR', [HSN_HEAD, ['4819', 'Invented boxes (test)']]], SAC_ONE]);
  const broken = Object.assign(new Error("Cannot find package 'exceljs' (invented)"), { code: 'ERR_MODULE_NOT_FOUND' });
  const loadExcel = async () => { throw broken; };
  await assert.rejects(gaHsnParseWorkbook(file, { loadExcel }), e => e === broken);
  await assert.rejects(gaHsnCheck(NO_DB.qc, NO_DB.oc, { bookId: 1, actor: ACTOR, file: { buffer: file, source: 'upload' }, loadExcel }),
    e => e === broken && e.body?.code !== 'GA_HSN_BAD_FILE');
});

test('a file that is not GSTN\'s list is GA_HSN_BAD_FILE as before, said in the log with its cause and size, never its cells', async () => {
  const badFile = e => e.status === 400 && e.body?.code === 'GA_HSN_BAD_FILE';
  // no workbook at all
  const junk = Buffer.from('Invented: SECRET-CELL, not a workbook');
  let lines = await logged(() => assert.rejects(gaHsnCheck(NO_DB.qc, NO_DB.oc, { bookId: 1, actor: ACTOR, file: { buffer: junk, source: 'upload' } }), badFile));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], /^\[ga-hsn\] GA_HSN_BAD_FILE /);
  assert.match(lines[0], new RegExp(`source: upload \\| bytes: ${junk.length} \\| goods: 0 \\| services: 0 \\| problems: 1 \\| cause: the workbook could not be read: `));
  assert.doesNotMatch(lines[0], /SECRET-CELL/);
  // a workbook laid out otherwise: its layout said, not its cells
  const other = await xlsx([['Sheet1', [HSN_HEAD, ['4819', 'Invented SECRET-CELL (test)']]], SAC_ONE]);
  lines = await logged(() => assert.rejects(gaHsnCheck(NO_DB.qc, NO_DB.oc, { bookId: 1, actor: ACTOR, file: { buffer: other, source: 'download', url: GA_HSN_SOURCE_URL } }), badFile));
  assert.equal(lines.length, 1, lines.join(' / '));
  assert.match(lines[0], /source: download \| url: \S+ \| bytes: \d+ \| goods: 0 \| services: 1 \| problems: 1 \| cause: no sheet named HSN_MSTR$/);
  assert.doesNotMatch(lines[0], /SECRET-CELL/);
});

test('the source and the portal: GSTN\'s file and the GST portal\'s search, nothing else', () => {
  assert.equal(GA_HSN_SOURCE_URL, 'https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx');
  assert.equal(GA_HSN_PORTAL_SEARCH, 'https://services.gst.gov.in/services/searchhsnsac');
  const code = read('./ga-hsn-directory.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.deepEqual([...code.matchAll(/https?:\/\/[^'"`\s)]+/g)].map(m => m[0]), [], 'the module names no address of its own: both are the shared lib\'s');
  assert.doesNotMatch(code, /method: 'POST'|body: /, 'it sends nothing anywhere');
});

// ── The upload ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('the upload: the file as base64 in JSON, at most 3 MB (what the path\'s 4 MB of JSON carries), refused plainly otherwise', () => {
  assert.equal(GA_HSN_UPLOAD_MAX_BYTES, 3 * 1024 * 1024);
  const bytes = Buffer.from('PK\u0003\u0004invented workbook bytes');
  const file = gaHsnUploadOf({ file_name: 'HSN_SAC.xlsx', content_base64: bytes.toString('base64') });
  assert.ok(file.buffer.equals(bytes));
  assert.deepEqual([file.source, file.url, file.lastModified, file.etag, file.fileName], ['upload', null, null, null, 'HSN_SAC.xlsx']);
  assert.ok(gaHsnUploadOf({ content_base64: `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${bytes.toString('base64')}` }).buffer.equals(bytes));
  assert.equal(gaHsnUploadOf({ content_base64: bytes.toString('base64') }).fileName, null);
  const bad = field => e => { assert.equal(e.status, 400); assert.equal(e.body?.code, 'GA_BAD_INPUT'); assert.equal(e.body?.field, field); return true; };
  for (const body of [{}, { content_base64: '' }, { content_base64: 5 }, { content_base64: '###' }, { content_base64: 'abcde' }]) {
    assert.throws(() => gaHsnUploadOf(body), bad('content_base64'), JSON.stringify(body));
  }
  assert.throws(() => gaHsnUploadOf({ content_base64: Buffer.alloc(GA_HSN_UPLOAD_MAX_BYTES + 1).toString('base64') }), e => bad('content_base64')(e) && /larger than 3 MB/.test(e.message));
  assert.equal(gaHsnUploadOf({ content_base64: Buffer.alloc(GA_HSN_UPLOAD_MAX_BYTES, 1).toString('base64') }).buffer.length, GA_HSN_UPLOAD_MAX_BYTES, '3 MB is allowed');
  assert.throws(() => gaHsnUploadOf({ content_base64: bytes.toString('base64'), file_name: 'x'.repeat(300) }), bad('file_name'));
});

test('the upload path takes 4 MB of JSON; check, apply and discard keep the standard ceiling', async () => {
  const { default: app } = await import('./app.js');
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, size) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content_base64: 'A'.repeat(size) }) }).then(r => r.status);
    const MB = 1024 * 1024;
    // a body the parser takes goes on to the login check (401, no token); one it refuses is a 413 before it
    assert.equal(await post('/api/general-accounting/books/7/hsn-directory/upload', Math.floor(3.9 * MB)), 401, 'under 4 MB is taken');
    assert.equal(await post('/api/general-accounting/books/7/hsn-directory/upload', Math.ceil(4.2 * MB)), 413, 'over 4 MB is not (Vercel refuses 4.5 MB)');
    for (const path of ['/api/general-accounting/books/7/hsn-directory/check', '/api/general-accounting/books/7/hsn-directory/loads/3/apply',
      '/api/general-accounting/books/7/hsn-directory/uploads', '/api/general-accounting/books/x/hsn-directory/upload']) {
      assert.equal(await post(path, 200 * 1024), 413, `${path} keeps the standard 100 KB`);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
  const appSrc = read('./app.js');
  assert.match(appSrc, /const GA_HSN_UPLOAD_PATH = \/\^\\\/api\\\/general-accounting\\\/books\\\/\\d\+\\\/hsn-directory\\\/upload\$\/;/);
  assert.match(appSrc, /const gaHsnFileJson = express\.json\(\{ limit: '4mb' \}\);/);
});

// ── The migration ──────────────────────────────────────────────────────────────────────────────────────────────────

const MIGRATION = read('../../supabase/migrations/20261121130000_ga_hsn_directory.sql');
const MIGRATION_CODE = MIGRATION.replace(/--[^\n]*/g, '');

test('the migration: the module\'s header, a short lock, idempotent, local only; two tables, RLS on, both API roles revoked; the ping on the loads only', () => {
  assert.match(MIGRATION, /^-- GENERAL ACCOUNTING — /);
  assert.match(MIGRATION, /set local lock_timeout = '1s';/);
  assert.match(MIGRATION, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(MIGRATION, /NOT applied to any remote database/);
  for (const m of MIGRATION_CODE.matchAll(/\bcreate\s+(?:unique\s+)?(table|index)\s+(?!if\s+not\s+exists)\S+/gi)) assert.fail(`${m[0]} without IF NOT EXISTS`);
  assert.doesNotMatch(MIGRATION_CODE, /drop\s+(table|trigger)|^\s*truncate\b/im);
  assert.doesNotMatch(MIGRATION_CODE, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i, 'it loads no data: GSTN\'s file is never in the repository');
  const created = [...MIGRATION.matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.deepEqual(created, ['ga_hsn_directory', 'ga_hsn_directory_loads']);
  for (const t of created) assert.match(MIGRATION, new RegExp(`alter table ${t} enable row level security;`), t);
  const revokes = [...MIGRATION.matchAll(/revoke all on table ([\s\S]*?) from (anon|authenticated);/g)];
  assert.deepEqual(revokes.map(m => m[2]), ['anon', 'authenticated']);
  for (const [, list] of revokes) assert.deepEqual(list.split(',').map(s => s.trim()), created);
  // the realtime ping on the loads only: applying a file writes some 22,000 rows of the directory, and the load's row is what announces it
  const loop = /foreach target_table in array array\[([^\]]*)\] loop/.exec(MIGRATION);
  assert.deepEqual([...loop[1].matchAll(/'(ga_\w+)'/g)].map(m => m[1]), ['ga_hsn_directory_loads']);
  assert.match(MIGRATION, /to_regprocedure\('public\.ci_erp_realtime_ping\(\)'\) is null/);
  const targets = [
    ...[...MIGRATION_CODE.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...MIGRATION_CODE.matchAll(/REFERENCES (?:public\.)?(\w+)/gi)].map(m => m[1]),
    ...[...MIGRATION_CODE.matchAll(/INDEX IF NOT EXISTS \w+\s+ON (?:public\.)?(\w+)/gi)].map(m => m[1]),
  ];
  assert.ok(targets.length >= 5, `non-vacuous: ${targets.length}`);
  assert.deepEqual(targets.filter(t => !t.startsWith('ga_')), [], 'nothing outside General Accounting');
});

test('the migration: a code is 2 to 8 digits, goods or services by its chapter; one file waits at a time, across the books; rows only while it waits', () => {
  assert.match(MIGRATION, /\n  code TEXT PRIMARY KEY CHECK \(code ~ '\^\[0-9\]\{2,8\}\$'\),/);
  assert.match(MIGRATION, /\n  kind TEXT NOT NULL CHECK \(kind IN \('goods', 'services'\)\),/);
  assert.match(MIGRATION, /\n  description TEXT NOT NULL CHECK \(btrim\(description\) <> ''\),/);
  assert.match(MIGRATION, /\n  active BOOLEAN NOT NULL DEFAULT true,/);
  assert.match(MIGRATION, /CONSTRAINT ga_hsn_directory_kind_by_chapter CHECK \(\(kind = 'services'\) = \(code LIKE '99%'\)\)/);
  assert.match(MIGRATION, /\n  book_id INTEGER NOT NULL REFERENCES ga_books\(id\),/);
  assert.match(MIGRATION, /\n  source TEXT NOT NULL CHECK \(source IN \('download', 'upload'\)\),/);
  assert.match(MIGRATION, /\n  sha256 TEXT NOT NULL CHECK \(sha256 ~ '\^\[0-9a-f\]\{64\}\$'\),/);
  assert.match(MIGRATION, /\n  status TEXT NOT NULL CHECK \(status IN \('pending', 'applied', 'discarded'\)\),/);
  assert.match(MIGRATION, /\n  diff JSONB NOT NULL CHECK \(jsonb_typeof\(diff\) = 'object'\),/);
  assert.match(MIGRATION, /CREATE UNIQUE INDEX IF NOT EXISTS ga_hsn_directory_loads_one_pending ON ga_hsn_directory_loads \(status\) WHERE status = 'pending';/);
  assert.match(MIGRATION, /CONSTRAINT ga_hsn_directory_loads_rows_while_pending CHECK \(\(status = 'pending'\) = \(rows IS NOT NULL\)\)/);
  assert.match(MIGRATION, /CONSTRAINT ga_hsn_directory_loads_decided CHECK \(\(status = 'pending'\) = \(decided_at IS NULL\)\)/);
  assert.match(MIGRATION, /CREATE INDEX IF NOT EXISTS idx_fk_ga_hsn_directory_loads_book_id ON ga_hsn_directory_loads \(book_id, id\);/);
  // the directory names its loads bare: a load is never deleted, and some 22,000 rows need no index for it
  assert.doesNotMatch(MIGRATION_CODE, /added_load_id INTEGER REFERENCES|changed_load_id INTEGER REFERENCES/);
});
