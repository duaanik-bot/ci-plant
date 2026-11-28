// General Accounting — GSTN's HSN/SAC list on screen, without a browser (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md
// §D, plan Task 3): the small rules the code field and the server share (client/src/lib/general-accounting/hsn.js, pure), and the screens read as
// source, the way General Accounting tests its screens — the code field's lookup (compliance/HsnLookup.jsx), the HSN/SAC panel's head (the file
// in use, Check for a new list, Upload the file, a file's review: compliance/HsnDirectoryHead.jsx) and the add/alter dialog and drawer
// (compliance/TaxCodesTab.jsx) — and, last, that no file of GSTN's list is anywhere in the repository (GSTN's terms; the repository is public).
// What the screens call is pinned on the server's side by ga-hsn-directory.test.js and ga-pg-hsn-directory.test.js.
//   cd server && node --test src/ga-hsn-ui.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as H from '../../client/src/lib/general-accounting/hsn.js';
import { HANDLED_BY } from '../../client/src/api.js';
import { GA_HSN_PORTAL_SEARCH, GA_HSN_SOURCE_URL, GA_HSN_UPLOAD_MAX_BYTES } from './ga-hsn-directory.js';
import { GA_UNANNOUNCED_TABLES } from '../../client/src/lib/general-accounting/tables.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const client = rel => read(`../../client/src/${rel}`);
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const LOOKUP = 'components/general-accounting/compliance/HsnLookup.jsx';
const HEAD = 'components/general-accounting/compliance/HsnDirectoryHead.jsx';
const TAB = 'components/general-accounting/compliance/TaxCodesTab.jsx';
const LIB = 'lib/general-accounting/hsn.js';

// ── The rules (hsn.js) ─────────────────────────────────────────────────────────────────────────────────────────────

test('gaHsnHeadingCodes: the 2-, 4- and 6-digit headings above a code', () => {
  assert.deepEqual(H.gaHsnHeadingCodes('48191010'), ['48', '4819', '481910']);
  assert.deepEqual(H.gaHsnHeadingCodes('481910'), ['48', '4819']);
  assert.deepEqual(H.gaHsnHeadingCodes('4819'), ['48']);
  assert.deepEqual(H.gaHsnHeadingCodes('48'), []);
  assert.deepEqual(H.gaHsnHeadingCodes('48191'), ['48', '4819'], 'a code still being typed');
  assert.deepEqual(H.gaHsnHeadingCodes('998912'), ['99', '9989']);
  for (const none of ['', '4', 'abcd', '481910101', null, undefined, 4819, '48 19']) assert.deepEqual(H.gaHsnHeadingCodes(none), [], JSON.stringify(none));
});

test('gaHsnKind: services for a code of chapter 99 (SAC), goods for every other (HSN); nothing for what is no code', () => {
  assert.equal(H.gaHsnKind('99'), 'services');
  assert.equal(H.gaHsnKind('998912'), 'services');
  assert.equal(H.gaHsnKind('4819'), 'goods');
  assert.equal(H.gaHsnKind('0999'), 'goods', 'chapter 09, not 99');
  assert.equal(H.gaHsnKind('48191010'), 'goods');
  for (const none of ['', '9', '9x', null, undefined, '999999999']) assert.equal(H.gaHsnKind(none), null, JSON.stringify(none));
  assert.equal(H.gaHsnKindLabel('goods'), 'Goods (HSN)');
  assert.equal(H.gaHsnKindLabel('services'), 'Services (SAC)');
  assert.equal(H.gaHsnKindLabel(null), '');
});

test('gaHsnQuery: digits are a code (spaces, dots and dashes taken out), anything with a letter is words, under 2 characters is nothing', () => {
  assert.deepEqual(H.gaHsnQuery('48191010'), { code: '48191010' });
  assert.deepEqual(H.gaHsnQuery(' 4819 10 '), { code: '481910' });
  assert.deepEqual(H.gaHsnQuery('4819.10'), { code: '481910' });
  assert.deepEqual(H.gaHsnQuery('4819-10'), { code: '481910' });
  assert.deepEqual(H.gaHsnQuery('48'), { code: '48' });
  assert.deepEqual(H.gaHsnQuery('corrugated boxes'), { words: ['corrugated', 'boxes'] });
  assert.deepEqual(H.gaHsnQuery('  Boxes,  cartons; trays '), { words: ['Boxes', 'cartons', 'trays'] });
  assert.deepEqual(H.gaHsnQuery('48 boxes'), { words: ['48', 'boxes'] }, 'a letter makes it words');
  assert.deepEqual(H.gaHsnQuery('a b c d e f g h'), { words: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'six words at most');
  for (const none of ['', '   ', '4', 'a', ' 9 ', '!!', '%', '4/8', null, undefined, 4819]) assert.equal(H.gaHsnQuery(none), null, JSON.stringify(none));
});

test('the file a list comes from, in words: GSTN\'s file of the day it carries, else the day it was uploaded (India\'s day)', () => {
  assert.equal(H.gaHsnFileText({ last_modified: 'Wed, 18 Nov 2026 13:14:25 GMT', created_at: '2026-11-21T06:00:00.000Z' }), "GSTN's file of 18 Nov 2026");
  assert.equal(H.gaHsnFileText({ last_modified: null, created_at: '2026-11-21T06:00:00.000Z' }), "GSTN's file of 21 Nov 2026", 'an upload: the day it came');
  assert.equal(H.gaHsnFileText({ last_modified: 'Wed, 18 Nov 2026 20:00:00 GMT' }), "GSTN's file of 19 Nov 2026", '01:30 the next morning in India');
  assert.equal(H.gaHsnFileText({ last_modified: 'Fri, 06 Mar 2026 00:00:00 GMT' }), "GSTN's file of 06 Mar 2026");
  assert.equal(H.gaHsnFileText({ last_modified: 'not a date', created_at: null }), "GSTN's file");
  assert.equal(H.gaHsnFileText(null), "GSTN's file");
  assert.equal(H.gaHsnSourceText({ last_modified: 'Wed, 18 Nov 2026 13:14:25 GMT' }), 'HSN/SAC list: GSTN, file of 18 Nov 2026', 'the source, acknowledged');
  assert.equal(H.gaHsnSourceText(null), 'HSN/SAC list: GSTN');
});

test('who brought a file in and who applied it, as a book\'s panel says it: a name only for what was done from this book (final review)', () => {
  const mine = { source: 'download', checked_here: true, created_by: 'Invented Person (test)', decided_here: true, decided_by: 'Invented Person (test)' };
  assert.equal(H.gaHsnCheckedByText(mine), 'Downloaded from GSTN by Invented Person (test)');
  assert.equal(H.gaHsnCheckedByText({ ...mine, source: 'upload' }), 'Uploaded by Invented Person (test)');
  assert.equal(H.gaHsnCheckedByText({ source: 'download', checked_here: false, created_by: null }), 'Checked from another book (downloaded from GSTN)');
  assert.equal(H.gaHsnCheckedByText({ source: 'upload', checked_here: false, created_by: null }), 'Checked from another book (uploaded)');
  assert.equal(H.gaHsnAppliedByText(mine), 'applied by Invented Person (test)');
  assert.equal(H.gaHsnAppliedByText({ decided_here: false, decided_by: null }), 'applied from another book');
  assert.equal(H.gaHsnAppliedByText({ decided_here: false, decided_by: 'Invented Person (test)' }), 'applied from another book', 'a name is said only for this book');
  assert.equal(H.gaHsnCheckedByText({ source: 'upload', checked_here: false, created_by: 'Invented Person (test)' }), 'Checked from another book (uploaded)');
  const src = noComments(client(HEAD));
  assert.match(src, /gaHsnAppliedByText\(current\)/);
  assert.match(src, /gaHsnCheckedByText\(pending\)/);
  assert.doesNotMatch(src, /current\.decided_by|pending\.created_by/, 'the head names a person only through those two');
});

test('a picked code fills "What it covers" only when it is empty or still the official text it last filled', () => {
  assert.equal(H.gaHsnPickedText('', null, 'Invented official'), 'Invented official');
  assert.equal(H.gaHsnPickedText('   ', null, 'Invented official'), 'Invented official');
  assert.equal(H.gaHsnPickedText('Invented official', 'Invented official', 'Invented next official'), 'Invented next official');
  assert.equal(H.gaHsnPickedText('Our own words', 'Invented official', 'Invented next official'), 'Our own words', 'what a person typed stays');
  assert.equal(H.gaHsnPickedText('Our own words', null, 'Invented official'), 'Our own words');
  assert.equal(H.gaHsnPickedText('Kept', 'Official', ''), 'Kept', 'nothing official to fill');
  assert.equal(H.gaHsnPickedText(undefined, null, 'Invented official'), 'Invented official');
  // GSTN's file gives twenty codes the bare description "-": shown as GSTN wrote it, but no text to fill a form with
  assert.equal(H.gaHsnPickedText('', null, '-'), '');
  assert.equal(H.gaHsnPickedText('Invented official', 'Invented official', ' - '), 'Invented official');
  assert.equal(H.gaHsnPickedText('', null, '--- INVENTED WRAP'), '--- INVENTED WRAP', 'a dash before words is text');
});

test('what a file changes, in words: the first file\'s codes to add, a later file\'s changes, nothing', () => {
  assert.equal(H.gaHsnDiffText({ added: 22609, added_goods: 21928, added_services: 681, changed: 0, gone: 0, back: 0, unchanged: 0 }),
    '21,928 goods codes and 681 service codes to add');
  assert.equal(H.gaHsnDiffText({ added: 12, changed: 3, gone: 2, back: 1, unchanged: 22000 }),
    '12 codes to add · 3 descriptions changed · 2 codes gone (kept, marked inactive) · 1 code back');
  assert.equal(H.gaHsnDiffText({ added: 1, changed: 1, gone: 1, back: 0, unchanged: 5 }), '1 code to add · 1 description changed · 1 code gone (kept, marked inactive)');
  assert.equal(H.gaHsnDiffText({ added: 0, changed: 0, gone: 0, back: 0, unchanged: 9 }), 'Nothing changes: every code and description is the same.');
  assert.equal(H.gaHsnDiffText(null), '');
  // and what an apply did, as the server counted it
  assert.equal(H.gaHsnAppliedText({ added: 22609, changed: 0, back: 0, gone: 0 }), '22,609 codes added');
  assert.equal(H.gaHsnAppliedText({ added: 1, changed: 2, back: 1, gone: 1 }), '1 code added · 2 descriptions changed · 1 code made inactive · 1 code back');
  assert.equal(H.gaHsnAppliedText({ added: 0, changed: 0, back: 0, gone: 0 }), 'Nothing changed');
  assert.equal(H.gaHsnAppliedText(undefined), '');
});

test('the shared constants are the server\'s: GSTN\'s file, the portal\'s search, the upload\'s cap, the table that announces a new list', () => {
  assert.equal(H.GA_HSN_SOURCE_URL, GA_HSN_SOURCE_URL);
  assert.equal(H.GA_HSN_PORTAL_SEARCH, GA_HSN_PORTAL_SEARCH);
  assert.equal(H.GA_HSN_PORTAL_SEARCH, 'https://services.gst.gov.in/services/searchhsnsac');
  assert.equal(H.GA_HSN_UPLOAD_MAX_BYTES, GA_HSN_UPLOAD_MAX_BYTES);
  assert.equal(H.GA_HSN_LOOKUP_DELAY_MS, 250);
  assert.deepEqual([...H.GA_HSN_TABLES], ['ga_hsn_directory_loads'], 'the loads announce a new list; the directory itself never pings');
  assert.deepEqual([...GA_UNANNOUNCED_TABLES], ['ga_hsn_directory']);
  assert.ok(Object.isFrozen(H.GA_HSN_TABLES));
});

// ── The code field (HsnLookup.jsx) ─────────────────────────────────────────────────────────────────────────────────

test('HsnLookup links to the GST portal\'s search in a new tab with noopener', () => {
  const src = noComments(client(LOOKUP));
  const anchors = [...src.matchAll(/<a\b[^>]*>/g)].map(m => m[0]);
  const portal = anchors.filter(a => a.includes('GA_HSN_PORTAL_SEARCH'));
  assert.ok(portal.length >= 1, 'non-vacuous: the portal\'s link');
  for (const a of anchors) {
    assert.match(a, /target="_blank"/, a);
    assert.match(a, /rel="noopener noreferrer"/, a);
  }
  for (const a of portal) assert.match(a, /href=\{GA_HSN_PORTAL_SEARCH\}/, 'the portal\'s address as it is: nothing typed is sent with it');
  assert.doesNotMatch(src, /GA_HSN_PORTAL_SEARCH\s*\+|\$\{GA_HSN_PORTAL_SEARCH\}/);
  assert.match(src, />Verify on the GST portal ↗</);
  assert.match(src, /import \{[^}]*\bGA_HSN_PORTAL_SEARCH\b[^}]*\} from '\.\.\/\.\.\/\.\.\/lib\/general-accounting\/hsn\.js';/);
});

test('HsnLookup: the official text as you type (debounced), its headings, the codes under it to pick, words, a warning for a code not in the list', () => {
  const src = noComments(client(LOOKUP));
  assert.match(src, /^export default function HsnLookup\(\{ bookId, value, onChange, onPick,/m);
  assert.match(src, /setTimeout\([\s\S]*?, GA_HSN_LOOKUP_DELAY_MS\)/, 'asked 250 ms after the typing stops');
  assert.match(src, /clearTimeout\(/);
  assert.match(src, /api\.get\(`\/general-accounting\/hsn-directory\?book=\$\{bookId\}&q=\$\{encodeURIComponent\(q\)\}`\)/);
  assert.match(src, /gaHsnQuery\(/, 'nothing is asked for what is no query');
  assert.match(src, /Not in GSTN's HSN\/SAC list — check the code/);
  assert.match(src, /text-amber-/, 'the warning is amber');
  assert.match(src, /GSTN's HSN\/SAC list is not loaded yet/);
  assert.match(src, /Check for a new list/, 'with the right, a pointer to where the list is loaded');
  assert.match(src, /onPick\?\.\(/);
  assert.match(src, /gaHsnSourceText\(/, 'the source, acknowledged');
  assert.match(src, /No longer in GSTN's current list/, 'an inactive code is marked');
  assert.match(src, /^export function HsnOfficial\(/m, 'the drawer\'s read-only view of a code');
  // a code not in the list is a warning, never a refusal: nothing here stops a save
  assert.doesNotMatch(src, /disabled=\{[^}]*exact/);
});

// ── The add/alter dialog and the drawer (TaxCodesTab.jsx) ──────────────────────────────────────────────────────────

test('HsnModal uses HsnLookup for its code', () => {
  const tab = noComments(client(TAB));
  assert.match(tab, /^import HsnLookup, \{ HsnOfficial \} from '\.\/HsnLookup\.jsx';$/m);
  assert.match(tab, /^import HsnDirectoryHead from '\.\/HsnDirectoryHead\.jsx';$/m);
  const modal = tab.slice(tab.indexOf('function HsnModal('), tab.indexOf('export function HsnPanel('));
  assert.ok(modal.length > 300, 'non-vacuous: the dialog is where this pin looks for it');
  assert.match(modal, /<HsnLookup bookId=\{book\.id\} value=\{f\.code\}/);
  assert.match(modal, /onPick=\{pick\}/);
  assert.doesNotMatch(modal, /<Input[^>]*value=\{f\.code\}/, 'the plain code input is gone');
  // a picked code fills "What it covers" when it is empty or still the previous official text, and sets goods or services
  assert.match(modal, /description: gaHsnPickedText\(prev\.description, prev\.official, entry\.description\)/);
  assert.match(modal, /official: entry\.description/);
  assert.match(modal, /gaHsnKindLabel\(gaHsnKind\(f\.code\)\)/);
  assert.match(modal, /const \{ official, \.\.\.form \} = f;/, 'the official text is the dialog\'s own, never sent');
  // the panel's head, and the drawer's official text and headings
  const panel = tab.slice(tab.indexOf('export function HsnPanel('), tab.indexOf('function CodesPanel('));
  assert.match(panel, /<HsnDirectoryHead bookId=\{book\.id\} canChange=\{can\('compliance'\)\} version=\{version\} \/>/);
  assert.match(panel, /<HsnOfficial bookId=\{book\.id\} code=\{openCode\.code\} \/>/);
  assert.ok(tab.split('\n').length < 260, `TaxCodesTab grows modestly: ${tab.split('\n').length} lines`);
});

// ── The panel's head (HsnDirectoryHead.jsx) ────────────────────────────────────────────────────────────────────────

test('the panel\'s head: the file in use, Check for a new list, Upload the file, and a file\'s review with Apply and Set aside', () => {
  const src = noComments(client(HEAD));
  assert.match(src, /^export default function HsnDirectoryHead\(\{ bookId, canChange, version \}\)/m);
  assert.match(src, /useReport\(`\/general-accounting\/books\/\$\{bookId\}\/hsn-directory`, version\)/);
  assert.match(src, /useRealtimeRefresh\(reload, GA_HSN_TABLES\)/, 'a list applied by another login shows at once');
  assert.match(src, /api\.post\(`\/general-accounting\/books\/\$\{bookId\}\/hsn-directory\/check`, \{\}\)/);
  assert.match(src, /api\.post\(`\/general-accounting\/books\/\$\{bookId\}\/hsn-directory\/upload`, \{ file_name: file\.name, content_base64: /);
  assert.match(src, /api\.post\(`\/general-accounting\/books\/\$\{bookId\}\/hsn-directory\/loads\/\$\{pending\.id\}\/apply`, \{\}\)/);
  assert.match(src, /api\.post\(`\/general-accounting\/books\/\$\{bookId\}\/hsn-directory\/loads\/\$\{pending\.id\}\/discard`, \{\}\)/);
  for (const words of ['Check for a new list', 'Upload the file', 'Apply this list', 'Set it aside']) assert.match(src, new RegExp(`>${words}<`), words);
  assert.match(src, /gaHsnSourceText\(current\)/);
  assert.match(src, /gaHsnDiffText\(pending\.diff\?\.counts\)/);
  // the changes only for a login with the right: the buttons sit behind canChange
  for (const action of ['check', 'chooseFile', 'applyIt', 'setAside']) assert.match(src, new RegExp(`canChange && [^\\n]*onClick=\\{${action}\\}`), action);
  // a download that failed is said beside the upload, with the way to fetch the file by hand; a file that is not GSTN's list, with what was wrong
  assert.match(src, /e\?\.data\?\.code === 'GA_HSN_DOWNLOAD_FAILED'/);
  assert.match(src, /e\?\.data\?\.code === 'GA_HSN_BAD_FILE'/);
  assert.match(src, /href=\{GA_HSN_SOURCE_URL\} target="_blank" rel="noopener noreferrer"/);
  assert.match(src, /file\.size > GA_HSN_UPLOAD_MAX_BYTES/, 'a file too large for the upload is said before it is sent');
  assert.match(src, /accept="\.xlsx,application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet"/);
});

test('the refusals the HSN screens say themselves are left to them, and only the HSN screens call the HSN routes', () => {
  for (const c of ['GA_HSN_DOWNLOAD_FAILED', 'GA_HSN_BAD_FILE']) {
    assert.deepEqual(HANDLED_BY[c], { at: [HEAD], says: c }, c);
    assert.ok(noComments(client(HEAD)).includes(`'${c}'`), `${c}: the head branches on it`);
  }
  const serverFiles = readdirSync(new URL('./', import.meta.url)).filter(f => f.endsWith('.js') && !f.endsWith('.test.js'));
  for (const c of ['GA_HSN_DOWNLOAD_FAILED', 'GA_HSN_BAD_FILE']) {
    const throwers = serverFiles.filter(f => noComments(read(`./${f}`)).includes(`'${c}'`)).sort();
    assert.deepEqual(throwers, ['ga-hsn-directory.js'], `${c} is thrown by the HSN module alone (ga-errors.js only holds its sentence)`);
    assert.ok(noComments(read('./ga-errors.js')).includes(`${c}: `), `${c} has its sentence`);
  }
  const files = [];
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(new URL(`${e.name}/`, dir));
      else if (/\.jsx?$/.test(e.name)) files.push(new URL(e.name, dir));
    }
  };
  const root = new URL('../../client/src/', import.meta.url);
  walk(root);
  const callers = files.filter(u => noComments(readFileSync(u, 'utf8')).includes('/hsn-directory')).map(u => u.href.slice(root.href.length)).sort();
  assert.deepEqual(callers, [HEAD, LOOKUP].sort());
});

test('the client baseline for the HSN files: no Object.hasOwn, no .at(, no crypto.randomUUID, no storage, the server only through api.js', () => {
  for (const f of [LOOKUP, HEAD, LIB, TAB]) {
    const src = noComments(client(f));
    assert.doesNotMatch(src, /\bObject\.hasOwn\s*\(/, f);
    assert.doesNotMatch(src, /\.at\(/, f);
    assert.doesNotMatch(src, /randomUUID/, f);
    assert.doesNotMatch(src, /localStorage|sessionStorage/, f);
    assert.doesNotMatch(src, /\bfetch\(|XMLHttpRequest/, `${f}: the server through api.js`);
  }
  assert.doesNotMatch(noComments(client(LIB)), /^\s*import\b/m, 'the lib takes no imports: the server reads it as written');
  for (const f of [LOOKUP, HEAD]) assert.match(noComments(client(f)), /import \{ api \} from '\.\.\/\.\.\/\.\.\/api\.js';/, f);
});

// ── GSTN's file is never in the repository ─────────────────────────────────────────────────────────────────────────

test('no file of GSTN\'s list is in the repository', async () => {
  const root = new URL('../../', import.meta.url);
  const found = [];
  let seen = 0;
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const at = new URL(e.isDirectory() ? `${e.name}/` : e.name, dir);
      if (e.isDirectory()) walk(at);
      else if (e.isFile()) { seen += 1; if (/\.xlsx$/i.test(e.name)) found.push(at); }
    }
  };
  walk(root);
  assert.ok(seen > 1000, `non-vacuous: ${seen} files walked`);
  const ExcelJS = (await import('exceljs')).default;
  const offenders = [];
  for (const at of found) {
    const name = decodeURIComponent(at.pathname.split('/').pop());
    if (/^hsn_sac\.xlsx$/i.test(name)) { offenders.push(`${at.pathname}: GSTN's file name`); continue; }
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(readFileSync(at)); } catch { continue; }
    if (wb.worksheets.some(ws => ws.name.trim().toUpperCase() === 'HSN_MSTR')) offenders.push(`${at.pathname}: holds a HSN_MSTR sheet`);
  }
  assert.deepEqual(offenders, [], 'GSTN\'s terms let its file be downloaded, not redistributed, and this repository is public');
});
