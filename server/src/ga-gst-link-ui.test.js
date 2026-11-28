// General Accounting — the GST portal link's screens, without a browser (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md,
// plan Task 3): the words and rules the screens share (client/src/lib/general-accounting/gstLink.js, pure), and the screens read as source,
// the way General Accounting tests its screens — the link panel on Compliance › Connectors (GstLinkPanel.jsx), the GST returns' link bar
// and its dialogs (GstLinkBar.jsx, from GstTab.jsx), the shared link pieces (compliance/parts.jsx), and the refusals api.js leaves to them.
// What the screens call is pinned on the server's side by ga-gst-link.test.js and ga-gst-returns.test.js (and their GA_PG suites).
//   cd server && node --test src/ga-gst-link-ui.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as G from '../../client/src/lib/general-accounting/gstLink.js';
import { HANDLED_BY } from '../../client/src/api.js';
import { GA_LINK_MODES, GA_LINK_MODE_INFO, gaIdempotencyKey, gaLiveConfirmPhrase } from './ga-gst-link.js';
import { GA_TEST_FILING } from './ga-gst-returns.js';
import { GA_SENTENCES } from './ga-errors.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
const client = rel => read(`../../client/src/${rel}`);
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const PANEL = 'components/general-accounting/compliance/GstLinkPanel.jsx';
const BAR = 'components/general-accounting/compliance/GstLinkBar.jsx';
const TAB = 'components/general-accounting/compliance/ConnectorsTab.jsx';
const GST = 'components/general-accounting/compliance/GstTab.jsx';
const PARTS = 'components/general-accounting/compliance/parts.jsx';
const LIB = 'lib/general-accounting/gstLink.js';
const MIGRATION = read('../../supabase/migrations/20261121120000_ga_gst_link.sql');
const checkOf = re => [...re.exec(MIGRATION)[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
const err = (status, data, message = data?.error) => Object.assign(new Error(message), { status, data });

// ── The words and rules (gstLink.js) ───────────────────────────────────────────────────────────────────────────────

test('the words: every mode, login state and request status the server writes has a label and a tone; test and sandbox are TEST', () => {
  assert.deepEqual([...GA_LINK_MODES], ['off', 'test', 'sandbox', 'live']);
  for (const m of GA_LINK_MODES) {
    assert.equal(G.GA_LINK_MODE_WORDS[m], GA_LINK_MODE_INFO[m].label, `${m}: the server's own label`);
    assert.ok(G.GA_LINK_MODE_TONES[m], m);
  }
  assert.deepEqual([G.GA_LINK_MODE_TONES.test, G.GA_LINK_MODE_TONES.sandbox], ['test', 'test'], 'a test system reads as TEST');
  assert.equal(G.GA_LINK_MODE_TONES.live, 'live');
  assert.equal(G.GA_LINK_MODE_TONES.off, 'muted');
  const statuses = checkOf(/status TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/);
  assert.deepEqual(statuses, ['sent', 'accepted', 'rejected', 'failed'], 'non-vacuous: the request log\'s statuses, from the migration');
  for (const s of statuses) assert.ok(G.GA_REQUEST_STATUSES[s] && G.GA_REQUEST_TONES[s], s);
  assert.equal(G.GA_REQUEST_TONES.accepted, 'good');
  assert.deepEqual([G.GA_REQUEST_TONES.rejected, G.GA_REQUEST_TONES.failed], ['bad', 'bad']);
  const states = checkOf(/status TEXT NOT NULL DEFAULT 'connected' CHECK \(status IN \(([^)]*)\)\)/);
  assert.deepEqual(states, ['connected', 'expired', 'disconnected'], 'non-vacuous: a login\'s statuses, from the migration');
  for (const s of states) assert.ok(G.GA_LOGIN_STATES[s] && G.GA_LOGIN_TONES[s], s);
  assert.equal(G.GA_LOGIN_TONES.connected, 'good');
  assert.equal(G.gaLinkLabel(G.GA_REQUEST_STATUSES, 'accepted'), G.GA_REQUEST_STATUSES.accepted);
  assert.equal(G.gaLinkLabel(G.GA_REQUEST_STATUSES, 'something_new'), 'something_new', 'a word the screen does not know is shown as it came');
  assert.equal(G.gaLinkLabel(G.GA_REQUEST_STATUSES, null), '—');
  assert.equal(G.gaLinkLabel(G.GA_REQUEST_STATUSES, 'constructor'), 'constructor', 'own words only');
  assert.equal(G.gaLinkTone(G.GA_REQUEST_TONES, 'something_new'), 'muted');
  for (const a of ['no_action', 'accept', 'reject', 'pending']) assert.ok(G.GA_IMS_PORTAL_ACTIONS[a], `IMS on the portal: ${a}`);
});

test('gaLinkKey: a fresh idempotency key the server takes, from the clock and Math.random, a new one every time', () => {
  for (const prefix of ['gstr1-send-2026-10', 'GSTR3B-file', 'x', '', null, undefined, '../a bad prefix!', 'é', '-leading', '.dot', 'a'.repeat(200)]) {
    const key = G.gaLinkKey(prefix);
    assert.match(key, G.GA_LINK_KEY, String(prefix));
    assert.match(key, /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,99}$/, `${String(prefix)}: the server's own shape`);
    assert.equal(gaIdempotencyKey(key), key, `${String(prefix)}: the server takes it as it is`);
  }
  assert.ok(G.gaLinkKey('gstr1-send-2026-10').startsWith('gstr1-send-2026-10.'), 'the prefix says what the key is for');
  const at = (now, random) => G.gaLinkKey('ims-push', { now: () => now, random: () => random });
  assert.notEqual(at(1, 0.1), at(1, 0.2), 'two keys of one moment differ by Math.random');
  assert.notEqual(at(1, 0.5), at(2, 0.5), 'and by the clock');
  assert.equal(at(1, 0.5), at(1, 0.5), 'nothing else goes into it');
  for (const r of [0, 1e-12, 0.5, 0.999999999999]) assert.match(at(0, r), G.GA_LINK_KEY, `random ${r}`);
  assert.equal(new Set(Array.from({ length: 300 }, () => G.gaLinkKey('gstr1-send'))).size, 300, 'the real clock and Math.random: never the same key twice');
});

test('the TEST badge: shown for test === true, and for nothing else', () => {
  assert.equal(G.gaShowsTest({ test: true }), true);
  for (const x of [{ test: false }, {}, null, undefined, { test: 'true' }, { test: 1 }]) assert.equal(G.gaShowsTest(x), false, JSON.stringify(x));
});

test('a filing reads as filed only when it is live: test and sandbox say "Test filing — nothing filed", never a green Filed', () => {
  assert.equal(G.GA_TEST_FILING, GA_TEST_FILING, 'the server\'s own words');
  const t = G.gaFilingShown({ test: true, filed: false, arn: 'TEST03R1102026ABC123', message: GA_TEST_FILING });
  assert.deepEqual([t.real, t.test, t.text, t.arn], [false, true, GA_TEST_FILING, 'TEST03R1102026ABC123']);
  const live = G.gaFilingShown({ test: false, filed: true, arn: 'AA031026001234Z', message: 'GSTR-1 for October 2026 is filed: ARN AA031026001234Z.' });
  assert.equal(live.real, true);
  assert.equal(live.text, 'GSTR-1 for October 2026 is filed: ARN AA031026001234Z.');
  assert.equal(G.gaFilingShown({ test: false, arn: 'AA1' }).real, true, 'a link view\'s filing carries no `filed`: live by its test flag');
  for (const r of [{ test: false, filed: false, arn: 'X' }, { test: false, filed: true, arn: '' }, { filed: true, arn: 'X' }, { test: 'false', filed: true, arn: 'X' }, { test: true, filed: true, arn: 'X' }]) {
    const s = G.gaFilingShown(r);
    assert.equal(s.real, false, JSON.stringify(r));
    assert.doesNotMatch(s.text, /^Filed/, `${JSON.stringify(r)}: nothing short of a live filing with its ARN reads as filed`);
  }
  assert.equal(G.gaFilingShown(null), null);
});

test('the month a link call is for, and its days: the link sends and files a month at a time', () => {
  assert.equal(G.gaLinkMonth('2026-10'), '2026-10');
  for (const no of ['2026-27-Q3', '2026-27', '2026-13', '2026-00', '2026-1', '', null, undefined, '2026-10-01', 202610]) assert.equal(G.gaLinkMonth(no), null, String(no));
  assert.deepEqual(G.gaLinkDays('2027-02'), { from: '2027-02-01', to: '2027-02-28' });
  assert.deepEqual(G.gaLinkDays('2028-02'), { from: '2028-02-01', to: '2028-02-29' }, 'a leap year');
  assert.deepEqual(G.gaLinkDays('2026-12'), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(G.gaLinkDays('2027-04'), { from: '2027-04-01', to: '2027-04-30' });
  assert.equal(G.gaLinkDays('2026-27-Q3'), null);
});

test('a refusal becomes the sentence a dialog shows, and says whether its key is used up', () => {
  const refused = G.gaLinkProblem(err(409, {
    error: 'That OTP is not the one sent. Check it and try again.', code: 'GA_GSP_REFUSED', request_id: 7, gsp_code: 'GSP_WRONG_OTP', portal_code: null, test: true, details: null,
  }));
  assert.equal(refused.text, 'That OTP is not the one sent. Check it and try again.', 'the GST system\'s own words');
  assert.deepEqual([refused.code, refused.gspCode, refused.test, refused.keySpent, refused.requestId], ['GA_GSP_REFUSED', 'GSP_WRONG_OTP', true, true, 7]);
  assert.equal(G.gaLinkProblem(err(502, { error: GA_SENTENCES.GA_GSP_FAILED, code: 'GA_GSP_FAILED', request_id: 8, test: false })).keySpent, true,
    'no answer from the GST system is final too: its key answers the same again, so the next try is a new request');
  for (const code of ['GA_LINK_BUSY', 'GA_NOT_KEPT', 'GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_BAD_INPUT', 'GA_LINK_MODE_CHANGED', 'GA_LINK_OFF', 'GA_GSP_NOT_READY', 'GA_GST_NOT_SENT']) {
    assert.equal(G.gaLinkProblem(err(409, { error: 'x', code })).keySpent, false, `${code}: the same key goes again`);
  }
  const lost = G.gaLinkProblem(new Error('Failed to fetch'));
  assert.equal(lost.code, null);
  assert.equal(lost.keySpent, false, 'no answer from the server: the same key, so a retry is never a second send');
  assert.match(lost.text, /same/);
  assert.equal(G.gaLinkProblem(err(400, { error: 'The OTP is the six digits sent to the authorised signatory.', code: 'GA_BAD_INPUT', field: 'otp' })).field, 'otp');
  assert.equal(G.gaLinkProblem(err(409, { error: 'x', code: 'GA_GSP_REFUSED', test: 'yes' })).test, false, 'TEST only when the server says test: true');
  const changed = { error: 'The books have changed…', code: 'GA_GST_CHANGED', changes: { added: 1, changed: 0, deleted: 0, tables: [] } };
  assert.deepEqual(G.gaLinkProblem(err(409, changed)).data.changes, changed.changes, 'the body rides along for the screen that answers it');
  assert.match(G.gaLinkProblem(err(500, {}, '')).text, /^[A-Z].*\.$/, 'a refusal with no words still says something plain');
  assert.equal(G.gaLinkProblem(err(403, null, 'No.')).code, null);
});

test('after a refused OTP: a wrong one is typed again; one expired or never asked for is asked for afresh', () => {
  assert.equal(G.gaOtpStepAfter('GSP_WRONG_OTP'), 'otp');
  for (const c of ['GSP_OTP_EXPIRED', 'GSP_NO_OTP']) assert.equal(G.gaOtpStepAfter(c), 'ask', c);
  assert.equal(G.gaOtpStepAfter(null), 'otp');
  const standin = read('./ga-gsp/standin.js');
  for (const c of ['GSP_WRONG_OTP', 'GSP_OTP_EXPIRED', 'GSP_NO_OTP']) assert.ok(standin.includes(`'${c}'`), `non-vacuous: the stand-in refuses with ${c}`);
});

test('what changed since a send, and what a send carried, in words', () => {
  assert.equal(G.gaChangesText({ added: 2, changed: 1, deleted: 1, tables: ['hsn', 'doc_issue'] }, 'GSTR1'), '2 added, 1 changed, 1 gone; hsn, doc_issue moved');
  assert.equal(G.gaChangesText({ added: 0, changed: 0, deleted: 0, tables: [] }, 'GSTR1'), '0 added, 0 changed, 0 gone');
  assert.equal(G.gaChangesText({ added: 0, changed: 0, deleted: 0, tables: ['3.1(a)', '4A'] }, 'GSTR3B'), 'in 3.1(a), 4A');
  assert.equal(G.gaChangesText(null, 'GSTR1'), '');
  assert.equal(G.gaSentCountsText({ first: true, unchanged: false, documents: 12, added: 12, changed: 0, deleted: 0, tables: ['b2cs', 'hsn'] }, 'GSTR1'),
    'the whole return (12 documents and b2cs, hsn)');
  assert.equal(G.gaSentCountsText({ first: true, unchanged: false, documents: 1, added: 1, changed: 0, deleted: 0, tables: [] }, 'GSTR1'), 'the whole return (1 document)');
  assert.equal(G.gaSentCountsText({ first: false, unchanged: false, documents: 13, added: 1, changed: 2, deleted: 1, tables: [] }, 'GSTR1'), '1 added, 2 changed, 1 deleted');
  assert.equal(G.gaSentCountsText({ first: false, unchanged: false, documents: 13, added: 0, changed: 0, deleted: 0, tables: ['hsn'] }, 'GSTR1'), '0 added, 0 changed, 0 deleted; hsn sent again');
  assert.equal(G.gaSentCountsText({ first: true, unchanged: false, tables: ['3.1(a)'] }, 'GSTR3B'), 'the whole return');
  assert.equal(G.gaSentCountsText({ first: false, unchanged: false, tables: ['4A'] }, 'GSTR3B'), 'the whole return again (changed in 4A)');
  assert.equal(G.gaSentCountsText(null, 'GSTR1'), '');
  // a send forced when nothing had changed (Send again, whole return): the whole return again, and what it deleted
  assert.equal(G.gaSentCountsText({ first: false, forced: true, unchanged: false, documents: 13, added: 0, changed: 0, deleted: 1, tables: ['hsn', 'doc_issue'] }, 'GSTR1'),
    'the whole return again (13 documents and hsn, doc_issue; 1 deleted)');
  assert.equal(G.gaSentCountsText({ first: false, forced: true, unchanged: false, documents: 1, added: 0, changed: 0, deleted: 0, tables: [] }, 'GSTR1'),
    'the whole return again (1 document)');
  assert.equal(G.gaSentCountsText({ first: false, forced: true, unchanged: false, tables: [] }, 'GSTR3B'), 'the whole return again, unchanged');
  assert.equal(G.gaSentCountsText({ first: false, forced: true, unchanged: false, tables: ['4A'] }, 'GSTR3B'), 'the whole return again (changed in 4A)');
});

test('going live takes the book\'s own phrase, typed exactly (trimmed, as the server reads it)', () => {
  const phrase = gaLiveConfirmPhrase({ code: 'CI' });
  assert.equal(G.gaLiveConfirmed(phrase, phrase), true);
  assert.equal(G.gaLiveConfirmed(`  ${phrase} `, phrase), true, 'the server trims what is typed');
  for (const no of ['go live ci', 'GO LIVE', 'GO LIVE DP', 'GO  LIVE CI', 'GO LIVE CI.', '', null, undefined]) assert.equal(G.gaLiveConfirmed(no, phrase), false, String(no));
  assert.equal(G.gaLiveConfirmed('GO LIVE', ''), false, 'no phrase, no going live');
  assert.equal(G.gaLiveConfirmed('', ''), false);
  assert.equal(G.gaLiveConfirmed('x', null), false);
});

test('the Connectors note is true for the link\'s mode, and for a login that cannot see the link', () => {
  for (const m of GA_LINK_MODES) {
    const note = G.gaConnectorsNote({ mode: m, mode_label: GA_LINK_MODE_INFO[m].label, mode_does: GA_LINK_MODE_INFO[m].does });
    assert.ok(note.includes(GA_LINK_MODE_INFO[m].label) && note.includes(GA_LINK_MODE_INFO[m].does), `${m}: the mode and what it does`);
    assert.match(note, /other connectors are not built in this version/, m);
    assert.doesNotMatch(note, /No connection is made/, `${m}: the old line, untrue once the link is on`);
  }
  assert.match(G.gaConnectorsNote({ mode: 'test', mode_label: GA_LINK_MODE_INFO.test.label, mode_does: GA_LINK_MODE_INFO.test.does }), /nothing leaves the machine/);
  assert.match(G.gaConnectorsNote({ mode: 'live' }), /Live/, 'the screen\'s own word when the answer carries none');
  assert.match(G.gaConnectorsNote(null), /other connectors are not built/, 'before the link has come');
  assert.match(G.gaConnectorsNote(null, { scoped: true }), /whole book/);
  assert.doesNotMatch(G.gaConnectorsNote(null, { scoped: true }), /GST link: /);
});

test('the shapes a dialog checks before it sends: six digits, a PAN, a username', () => {
  assert.equal(G.gaIsSixDigits('575757'), true);
  assert.equal(G.gaIsSixDigits(' 575757 '), true);
  for (const no of ['57575', '5757577', 'abcdef', '', null, '57 575']) assert.equal(G.gaIsSixDigits(no), false, String(no));
  assert.equal(G.gaLooksPan('AAZPD0001Q'), true);
  assert.equal(G.gaLooksPan(' aazpd0001q '), true, 'typed in small letters');
  for (const no of ['AAZPD0001', 'AAZPD00011', '1AZPD0001Q', '', null]) assert.equal(G.gaLooksPan(no), false, String(no));
  assert.equal(G.gaLooksUsername('demo_user'), true);
  for (const no of ['ab', 'with space', '', null, 'x'.repeat(101)]) assert.equal(G.gaLooksUsername(no), false, String(no));
});

test('the lib is pure: it imports nothing, draws nothing, keeps nothing', () => {
  const lib = noComments(client(LIB));
  assert.doesNotMatch(lib, /^import /m, 'no imports');
  assert.doesNotMatch(lib, /React|document\.|window\.|fetch\(|localStorage|sessionStorage/);
});

// ── Compliance › Connectors: the GST link panel ────────────────────────────────────────────────────────────────────

test('Connectors: the link panel in place of the GSP card, the top note true for the mode, the IRP and e-way bill going through it', () => {
  const tab = noComments(client(TAB));
  assert.doesNotMatch(tab, /No connection is made from General Accounting/, 'the old top note');
  assert.match(tab, /import GstLinkPanel from '\.\/GstLinkPanel\.jsx';/);
  assert.match(tab, /<Note tone="quiet">\{gaConnectorsNote\(link\.data, \{ scoped: book\.scoped === true \}\)\}<\/Note>/);
  assert.match(tab, /<GstLinkPanel link=\{link\} connector=/);
  assert.match(tab, /\.filter\(c => c\.code !== 'gsp'\)/, 'the panel stands in place of the GSP card');
  // a login limited to some departments: the link view refuses it, so it is never asked
  assert.match(tab, /useReport\(book\.scoped \? null : `\/general-accounting\/books\/\$\{book\.id\}\/gst-link`, version\)/);
  // the IRP and e-way bill cards say they go through the link, with its mode and their login
  assert.match(tab, /c\.link && /);
  assert.match(tab, /Through the GST link above/);
  assert.match(tab, /c\.link\.login/);
});

test('the panel: the mode with what it does; sandbox and live greyed with why_not; live behind the book\'s phrase typed exactly', () => {
  const panel = noComments(client(PANEL));
  assert.match(panel, /^export default function GstLinkPanel\(\{ link, connector \}\) \{/m);
  assert.match(panel, /view\.mode_does/);
  assert.match(panel, /view\.modes\.map\(m => /);
  assert.match(panel, /disabled=\{!view\.can\.mode \|\| !m\.offered \|\| m\.mode === view\.mode\}/, 'only an admin changes it, and only to a mode offered');
  assert.match(panel, /!m\.offered && m\.why_not && /, 'what keeps a mode from being offered');
  // live: its own dialog, what live does, the phrase typed exactly
  assert.match(panel, /m\.mode === 'live' \? setGoingLive\(true\) : setSwitching\(m\)/);
  assert.match(panel, /const ok = gaLiveConfirmed\(typed, view\.live_confirm\);/);
  assert.match(panel, /disabled=\{!ok\}/);
  assert.match(panel, /api\.put\(`\$\{base\}\/mode`, \{ mode: 'live', confirm: typed\.trim\(\) \}\)/);
  assert.match(panel, /\{view\.live_confirm\}/, 'the phrase is shown to be typed');
  assert.match(panel, /live\?\.does/, 'what live does');
  // the other modes: a plain confirmation
  assert.match(panel, /<ConfirmDialog open=\{Boolean\(switching\)\}/);
  assert.match(panel, /api\.put\(`\$\{base\}\/mode`, \{ mode: switching\.mode \}\)/);
  // the provider and its variables: names, set or not — never a value
  assert.match(panel, /view\.env\.map\(v => /);
  assert.match(panel, /v\.present \? /);
  assert.doesNotMatch(panel, /v\.value|process\.env/);
  assert.match(panel, /view\.provider\.reason/);
  // the book's GSTIN, or what it needs first
  assert.match(panel, /view\.gstin_needed/);
});

test('the panel connects: the GST portal by OTP, the IRP and e-way bill by username and password; disconnect after a confirm; rights from can', () => {
  const panel = noComments(client(PANEL));
  // the OTP dialog: username → Ask for OTP → six digits → Log in
  assert.match(panel, /Ask for OTP/);
  assert.match(panel, /Log in/);
  assert.match(panel, /api\.post\(`\$\{base\}\/otp`, \{ username: username\.trim\(\), idempotency_key: key \}\)/);
  assert.match(panel, /api\.post\(`\$\{base\}\/otp\/verify`, \{ username: username\.trim\(\), otp: code, idempotency_key: key \}\)/);
  assert.match(panel, /inputMode="numeric"/);
  assert.match(panel, /maxLength=\{6\}/);
  assert.match(panel, /gaOtpStepAfter\(r\.problem\.gspCode\)/);
  // in test mode the stand-in's OTP is shown, beside a TEST badge
  assert.match(panel, /asked\.test_otp && \([\s\S]{0,240}<TestBadge \/>/);
  // the API user: a password field that is never filled in by the browser, sent once
  assert.match(panel, /<Input type="password" autoComplete="off" value=\{password\}/);
  assert.match(panel, /api\.post\(`\$\{base\}\/logins`, \{ system, username: username\.trim\(\), password: sent, idempotency_key: key \}\)/);
  // the password and the OTP are cleared as they are sent
  assert.match(panel, /const sent = password;\s*setPassword\(''\);/);
  assert.match(panel, /const code = otp\.trim\(\);\s*setOtp\(''\);/);
  // which login connects how, from the server
  assert.match(panel, /s\.connects_by === 'otp'/);
  // disconnect, after a confirm
  assert.match(panel, /<ConfirmDialog open=\{Boolean\(dropping\)\}/);
  assert.match(panel, /api\.post\(`\$\{base\}\/logins\/\$\{dropping\.id\}\/disconnect`\)/);
  // rights: what the server says the login may do
  assert.match(panel, /view\.can\.connect && /);
  assert.match(panel, /view\.can\.disconnect && /);
  // each login: its state, its expiry, who connected it
  for (const f of ['login.state', 'login.token_expires_at', 'login.connected_by', 'login.username']) assert.ok(panel.includes(f), f);
});

test('the request log: a page at a time, newest first, each row with its status and a TEST badge unless live', () => {
  const panel = noComments(client(PANEL));
  assert.match(panel, /useReport\(view \? `\/general-accounting\/books\/\$\{book\.id\}\/gst-link\/requests\?page=\$\{page\}` : null, version\)/,
    'asked once the link has come: one read at a time');
  assert.match(panel, /defaultSort=\{\{ key: 'id', dir: 'desc' \}\}/, 'DataTable sorts by its first column unless told: the log stays newest first');
  assert.match(panel, /gaShowsTest\(r\) && <TestBadge/);
  assert.match(panel, /gaLinkLabel\(GA_REQUEST_STATUSES, r\.status\)/);
  assert.match(panel, /setPage\(p => p \+ 1\)/);
  assert.match(panel, /setPage\(p => p - 1\)/);
  assert.match(panel, /log\.data\.pages/);
});

// ── Compliance › GST returns: the link bar and its dialogs ─────────────────────────────────────────────────────────

test('GSTR-1 and GSTR-3B: a link bar for the shown month — Send to portal, Check status, File with OTP; GSTR-3B adds Check liability', () => {
  const gst = noComments(client(GST));
  const bar = noComments(client(BAR));
  assert.match(gst, /import \{ Gstr2bLinkBar, Gstr2bTestPulls, ReturnLinkBar \} from '\.\/GstLinkBar\.jsx';/);
  assert.match(gst, /<ReturnLinkBar form="GSTR1" period=\{period\} ready=\{Boolean\(data\)\} \/>/);
  assert.match(gst, /<ReturnLinkBar form="GSTR3B" period=\{period\} ready=\{Boolean\(data\)\} \/>/);
  assert.match(bar, /^export function ReturnLinkBar\(\{ form, period, ready \}\) \{/m);
  assert.match(bar, /const month = gaLinkMonth\(period\);/);
  assert.match(bar, /useReport\(ready && month && !book\.scoped \? base : null, version\)/, 'after the return\'s own read, never for a scoped book');
  assert.match(bar, /return <ReturnBar key=\{`\$\{form\}-\$\{period\}`\} /, 'a bar of its own for each month: its own key, its own answers');
  assert.match(bar, /const base = `\/general-accounting\/books\/\$\{book\.id\}\/gst-link\/\$\{form === 'GSTR1' \? 'gstr1' : 'gstr3b'\}\/\$\{month\}`;/);
  for (const label of ['Send to portal', 'Check status', 'File with OTP', 'Check liability']) assert.ok(bar.includes(label), label);
  assert.match(bar, /form === 'GSTR3B' && view\.sent && \([\s\S]{0,200}Check liability/);
  assert.match(bar, /api\.post\(`\$\{base\}\/send`, \{ idempotency_key: key \}\)/);
  assert.match(bar, /api\.post\(`\$\{base\}\/status`\)/);
  assert.match(bar, /api\.post\(`\$\{base\}\/liability`\)/);
  // the last send, the changes since it as a warning, an unchanged send answered plainly
  assert.match(bar, /view\.sent\.reference/);
  assert.match(bar, /gaSentCountsText\(view\.sent\.counts, form\)/);
  assert.match(bar, /view\.changed_since_send && /);
  assert.match(bar, /gaChangesText\(view\.changes, form\)/);
  assert.match(bar, /sent\.unchanged \?/);
  // a quarter: a month at a time
  assert.match(bar, /!month/);
  // the link off: no link buttons, a quiet line to Compliance › Connectors
  assert.match(bar, /!view\.linked/);
  assert.match(bar, /Compliance › Connectors/);
  // rights: sending, filing, pulling and pushing are compliance's
  assert.match(bar, /const may = can\('compliance'\);/);
});

test('File with OTP: the signatory\'s PAN each time, the EVC OTP asked for, six digits, File; a TEST result never reads as filed', () => {
  const bar = noComments(client(BAR));
  assert.match(bar, /Ask for the EVC OTP/);
  assert.match(bar, /const \[pan, setPan\] = useState\(''\);/, 'the PAN lives in the dialog and goes with it');
  assert.match(bar, /api\.post\(`\$\{base\}\/evc-otp`, \{ pan: pan\.trim\(\)\.toUpperCase\(\), idempotency_key: key \}\)/);
  assert.match(bar, /api\.post\(`\$\{base\}\/file`, \{ \.\.\.body, idempotency_key: key \}\)/);
  assert.match(bar, /const code = otp\.trim\(\);\s*setOtp\(''\);/, 'the OTP is cleared as it is sent');
  assert.match(bar, /inputMode="numeric"/);
  assert.match(bar, /maxLength=\{6\}/);
  // in test mode the stand-in's EVC OTP is shown, beside a TEST badge
  assert.match(bar, /asked\.test_otp && \([\s\S]{0,240}<TestBadge \/>/);
  // the result: green only when real (live, with its ARN); else the server's TEST words with the badge
  assert.match(bar, /const shown = gaFilingShown\(/);
  assert.match(bar, /shown\.real \? \(/);
  assert.match(bar, /shown\.test && <TestBadge/);
});

test('the refusals the bar answers itself: the books changed since the send, the set-off pending, a filing not kept, still on its way', () => {
  const bar = noComments(client(BAR));
  // GA_GST_CHANGED: what changed, and File what was sent — the same key, file_as_sent
  assert.match(bar, /p\.code === 'GA_GST_CHANGED'/);
  assert.match(bar, /File what was sent/);
  assert.match(bar, /file_as_sent: true/);
  assert.match(bar, /gaChangesText\(changed\.changes, form\)/);
  // GA_GST_SETOFF_PENDING: the sentence, the amount, Check again (the liability POST)
  assert.match(bar, /p\.code === 'GA_GST_SETOFF_PENDING'/);
  assert.match(bar, /Check again/);
  assert.match(bar, /setoff\.payable_paise/);
  // GA_NOT_KEPT, and a view's filing not kept: Record the filing — the same key sent again
  assert.match(bar, /p\.code === 'GA_NOT_KEPT'/);
  assert.match(bar, /Record the filing/);
  assert.match(bar, /idempotency_key: view\.filing\.retry_key/);
  assert.match(bar, /view\.filing\.not_kept/);
  // GA_LINK_BUSY: still on its way, asked again with the same key
  assert.match(bar, /p\.code === 'GA_LINK_BUSY'/);
  assert.match(bar, /still on its way/);
  // the GST system's own refusal: an OTP to type again or ask for afresh
  assert.match(bar, /p\.code === 'GA_GSP_REFUSED' && gaOtpStepAfter\(p\.gspCode\) === 'ask'/);
});

// The two fixes the screens' walk found (plan Task 4): test mode could not finish a GSTR-3B with tax payable, and a send could not be
// repeated once nothing had changed (a restarted stand-in, or a hand edit on the real portal, left File refused for good).
test('test mode finishes a GSTR-3B with tax payable: Mark set off (test), badged TEST, on GSTR-3B\'s bar while the liability is pending in test mode', () => {
  const bar = noComments(client(BAR));
  assert.match(bar, /\{form === 'GSTR3B' && view\.mode === 'test' && view\.liability\?\.pending && may && \(/, 'test mode only, while the liability is pending');
  assert.match(bar, /<TestBadge \/>\s*<Button size="sm" variant="secondary" onClick=\{markSetOff\}>Mark set off \(test\)<\/Button>/, 'the button wears the TEST badge');
  assert.match(bar, /const r = await run\(\(\) => api\.post\(`\$\{base\}\/test-set-off`\)\);\s*if \(r\.ok\) \{ setLiability\(r\.out\); reload\(\); \}/,
    'the answer is the liability, read again; the bar reloads');
  assert.equal((bar.match(/test-set-off/g) || []).length, 1, 'one call, on the bar');
  assert.doesNotMatch(bar.slice(bar.indexOf('function FileDialog(')), /test-set-off/, 'the filing dialog keeps its Check again');
});

test('a send can be repeated when nothing changed: Send again (whole return), with force; its confirmation says what it does, and GSTR-3B\'s that a save undoes a set-off', () => {
  const bar = noComments(client(BAR));
  assert.match(bar, /const current = Boolean\(view\.sent\) && view\.changed_since_send === false;/, 'the last send is current: the books have not changed since');
  assert.match(bar, /\{!filed && \(current\s*\? <Button size="sm" onClick=\{\(\) => setAgain\(true\)\}>Send again \(whole return\)<\/Button>\s*: <Button size="sm" onClick=\{send\}>Send to portal<\/Button>\)\}/);
  assert.match(bar, /const r = await run\(key => api\.post\(`\$\{base\}\/send`, \{ idempotency_key: key, force: true \}\), sendKey\);/, 'keyed as any send');
  assert.match(bar, /<ConfirmDialog open=\{again\} onClose=\{\(\) => setAgain\(false\)\} confirmLabel="Send again \(whole return\)"/);
  assert.match(bar, /onConfirm=\{sendAgain\}/);
  const message = /message=\{([\s\S]*?)\}\s*onConfirm=\{sendAgain\}/.exec(bar)?.[1] ?? '';
  assert.match(message, /form === 'GSTR3B'/, 'the words are the return\'s own');
  assert.match(bar, /A save on the GST portal undoes a set-off/);
  assert.match(bar, /whole/i);
  assert.match(bar, /import \{ Button, ConfirmDialog, DataTable, Field, Input \} from '\.\.\/\.\.\/ui\.jsx';/);
  assert.match(bar, /import Modal from '\.\.\/shell\/GaDialog\.jsx';/, 'its dialogs are GaDialog (Task 1 of 2026-11-21)');
});

test('GSTR-2B: Pull from portal, its result, the test pulls under a TEST heading and never in the match; IMS: Pull the shown days, Send actions', () => {
  const gst = noComments(client(GST));
  const bar = noComments(client(BAR));
  assert.match(gst, /<Gstr2bLinkBar period=\{period\} ready=\{Boolean\(data\)\} onRecordIms=/);
  assert.match(gst, /\{data\?\.test && <Gstr2bTestPulls test=\{data\.test\} \/>\}/);
  assert.match(gst, /const rows = \(data\?\.match\?\.rows \?\? \[\]\)/, 'the match is the real import\'s alone');
  assert.doesNotMatch(gst.replace('{data?.test && <Gstr2bTestPulls test={data.test} />}', ''), /data\??\.test\b/, 'the test block reaches its own section and nothing else');
  assert.match(bar, /^export function Gstr2bLinkBar\(\{ period, ready, onRecordIms \}\) \{/m);
  assert.match(bar, /Pull from portal/);
  assert.match(bar, /api\.post\(`\$\{base\}\/gstr2b\/\$\{month\}\/pull`, \{ idempotency_key: key \}\)/);
  assert.match(bar, /pulled\.import/);
  assert.match(bar, /pulled\.differences/);
  assert.match(bar, /^export function Gstr2bTestPulls\(\{ test \}\) \{/m);
  assert.match(bar, /<TestBadge \/> Test pulls/);
  assert.match(bar, /test\.note/);
  // IMS: the shown month's days, and the actions recorded here
  assert.match(bar, /const days = gaLinkDays\(month\);/);
  assert.match(bar, /api\.post\(`\$\{base\}\/ims\/pull`, \{ from: days\.from, to: days\.to \}\)/);
  assert.match(bar, /api\.post\(`\$\{base\}\/ims\/push`, \{ idempotency_key: key \}\)/);
  assert.match(bar, /Send actions/);
  assert.match(bar, /pushed\.message/, 'the server\'s words: in test mode, that nothing was marked sent');
  assert.match(bar, /onRecordIms\(d\)/, 'a pulled document opens the IMS action already on the page');
  // the 2B screen's own notes stay true with the link on
  assert.doesNotMatch(gst, /\(Not connected\)/);
  assert.doesNotMatch(gst, /Nothing is fetched from the portal\./, 'said by the bar, while the link is off');
  assert.match(bar, /Nothing is fetched from the portal/);
});

test('GSTR-1A shows the number as issued and whether the filing came through the link; the link-off line opens Connectors', () => {
  const gst = noComments(client(GST));
  assert.match(gst, /key: 'doc_no', label: 'Number as issued'/);
  assert.match(gst, /r\.filed_by === 'gsp' \? 'filed through the GST link' : 'recorded as filed by hand'/);
  const page = noComments(client('pages/general-accounting/Compliance.jsx'));
  assert.match(page, /openTab: key => \{ if \(TAB_KEYS\.includes\(key\)\) go\(key\); \}/);
  assert.match(page, /\[me, book, can, setBook, version, bump, go\]\)/);
  assert.match(noComments(client(BAR)), /openTab\('connectors'\)/);
});

test('TEST badges wherever a link result shows in test or sandbox', () => {
  const panel = noComments(client(PANEL));
  const bar = noComments(client(BAR));
  // the mode, the logins, the log, the stand-in's OTP
  assert.match(panel, /view\.test && <TestBadge/);
  assert.match(panel, /gaShowsTest\(login\) && <TestBadge/);
  assert.match(panel, /gaShowsTest\(l\) && <TestBadge/, 'the logins kept from other modes');
  // the bars' mode (one chip for both), the last send, a send's and a status's answer, the liability, the 2B pull, IMS pulled and pushed
  assert.match(bar, /function ModeChip\(\{ view \}\) \{[\s\S]{0,400}gaShowsTest\(view\) && <TestBadge \/>/);
  assert.match(bar, /<ModeChip view=\{view\} \/>/, 'GSTR-1 and GSTR-3B');
  assert.match(bar, /<ModeChip view=\{link\} \/>/, 'GSTR-2B and IMS');
  for (const what of ['view', 'view.sent', 'sent', 'status', 'liability', 'pulled', 'ims', 'pushed']) {
    assert.ok(bar.includes(`gaShowsTest(${what}) && <TestBadge`), `${what} is badged`);
  }
  // the filing dialog says the mode too, and a test filing files nothing
  assert.match(bar, /gaShowsTest\(view\) && <Note>\{view\.mode_label\}: a test filing files nothing/);
  // the IRP and e-way bill cards
  assert.match(noComments(client(TAB)), /c\.link && gaShowsTest\(c\.link\) && <TestBadge \/>/);
  const parts = noComments(client(PARTS));
  assert.match(parts, /export function LinkProblem\(/);
  assert.match(parts, /problem\.test && <TestBadge/, 'a refusal from a test system says TEST');
  assert.match(parts, /export function TestBadge\(/);
});

test('keys: one per action, made when its dialog or bar opens, the same on every retry, a new one once the action has its answer', () => {
  const parts = noComments(client(PARTS));
  assert.match(parts, /export function useLinkKey\(prefix\) \{/);
  assert.match(parts, /if \(ref\.current == null\) ref\.current = gaLinkKey\(prefix\);/, 'made once, when the dialog or bar mounts');
  assert.match(parts, /export function useLinkCall\(\) \{/);
  assert.match(parts, /holder\?\.renew\(\);\s*return \{ ok: true, out, problem: null \};/, 'an answer: the next press is a new action');
  assert.match(parts, /if \(problem\.keySpent\) holder\?\.renew\(\);/, 'the system\'s refusal or silence used it up');
  for (const f of [PANEL, BAR]) {
    const src = noComments(client(f));
    assert.match(src, /useLinkKey\(/, f);
    assert.doesNotMatch(src, /idempotency_key: gaLinkKey\(|Date\.now\(\)|Math\.random\(\)/, `${f}: no key made inline, so a retry is the same request`);
    // the calls that can meet the refusals api.js leaves to these screens go through run, which keeps the problem to show
    const calls = src.split('\n').filter(l => /api\.(post|put)\(/.test(l) && /\/(?:(?:otp|send|status|evc-otp|file|liability|pull|push)\b|logins`)/.test(l));
    assert.ok(calls.length >= (f === PANEL ? 3 : 8), `${f}: non-vacuous (${calls.length} calls)`);
    for (const line of calls) assert.match(line, /run\(/, `${f}: ${line.trim()}`);
  }
});

test('no secret is drawn, kept, logged or put in a URL: the password, the OTPs and the PAN go in the body of their one request', () => {
  for (const f of [PANEL, BAR, PARTS, LIB]) {
    const src = noComments(client(f));
    assert.doesNotMatch(src, />\s*\{\s*(password|otp|pan|typed)\s*\}/, `${f}: a secret is never drawn as text`);
    for (const m of src.matchAll(/`([^`]*\/general-accounting[^`]*)`/g)) assert.doesNotMatch(m[1], /\$\{\s*(password|otp|pan|code|sent|typed)\b/, `${f}: ${m[1]}`);
    assert.doesNotMatch(src, /safeStorage|localStorage|sessionStorage|\bstorage\./, `${f}: nothing is kept in the browser`);
    assert.doesNotMatch(src, /console\./, `${f}: nothing is logged`);
    for (const line of src.split('\n').filter(l => /toast/.test(l))) assert.doesNotMatch(line, /\b(password|otp|pan|code)\b/, `${f}: ${line.trim()}`);
  }
});

test('api.js leaves to these screens exactly the refusals they say themselves, and none another screen can meet', () => {
  const mine = ['GA_GST_CHANGED', 'GA_GST_SETOFF_PENDING', 'GA_NOT_KEPT', 'GA_LINK_BUSY', 'GA_GSP_REFUSED'];
  for (const code of mine) {
    const e = HANDLED_BY[code];
    assert.ok(e, `${code} is listed`);
    assert.equal(e.says, code, `${code}: the screens branch on it by name`);
    for (const at of e.at) {
      assert.ok([PANEL, BAR].includes(at), `${code}: ${at}`);
      assert.ok(noComments(client(at)).includes(`'${code}'`), `${code}: ${at} branches on it`);
    }
  }
  assert.deepEqual(HANDLED_BY.GA_GST_CHANGED.at, [BAR]);
  assert.deepEqual(HANDLED_BY.GA_GSP_REFUSED.at, [PANEL, BAR]);
  for (const code of ['GA_BAD_INPUT', 'GA_FORBIDDEN', 'GA_NOT_FOUND', 'GA_EXISTS', 'GA_GSP_FAILED', 'GA_LINK_OFF', 'GA_GSP_NOT_READY', 'GA_GSP_KEY', 'GA_GST_NOT_SENT']) {
    assert.ok(!HANDLED_BY[code], `${code} stays with the central toast (the screens also say it beside the action)`);
  }
  // Every one of them is thrown by the link alone…
  const serverFiles = readdirSync(new URL('./', import.meta.url)).filter(f => f.endsWith('.js') && !f.endsWith('.test.js'));
  for (const code of mine) {
    const throwers = serverFiles.filter(f => noComments(read(`./${f}`)).includes(`'${code}'`)).sort();
    assert.ok(throwers.length > 0, `non-vacuous: ${code} is thrown`);
    for (const f of throwers) assert.ok(['ga-errors.js', 'ga-gst-link.js', 'ga-gst-returns.js'].includes(f), `${code} is thrown by ${f}, outside the link`);
  }
  // …and the link's routes are called from these screens alone, so a silenced refusal always lands where it is said.
  const files = [];
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(new URL(`${e.name}/`, dir));
      else if (/\.jsx?$/.test(e.name)) files.push(new URL(e.name, dir));
    }
  };
  const root = new URL('../../client/src/', import.meta.url);
  walk(root);
  const callers = files.filter(u => noComments(readFileSync(u, 'utf8')).includes('/gst-link')).map(u => u.href.slice(root.href.length)).sort();
  // own invoicing (plan 2026-11-23 Task 22): an entry's IRN and e-way bill are got from its drawer, which says every silenced refusal itself
  const DOCS = 'components/general-accounting/trade/GstDocsPanel.jsx';
  assert.deepEqual(callers, [BAR, PANEL, TAB, DOCS].sort());
  for (const code of mine) assert.ok(noComments(client(DOCS)).includes(`'${code}'`), `${DOCS} says ${code} itself`);
});

test('the client baseline for the link\'s files: static imports, no Object.hasOwn, no .at(, no crypto.randomUUID, the server only through api.js', () => {
  for (const f of [PANEL, BAR, LIB]) {
    const src = noComments(client(f));
    assert.doesNotMatch(src, /\bObject\.hasOwn\s*\(/, f);
    assert.doesNotMatch(src, /\.at\(/, f);
    assert.doesNotMatch(src, /randomUUID/, f);
    assert.doesNotMatch(src, /\bimport\(/, `${f}: static imports`);
    assert.doesNotMatch(src, /\bfetch\(|XMLHttpRequest/, `${f}: the server through api.js`);
  }
  for (const f of [PANEL, BAR]) assert.match(noComments(client(f)), /import \{ api(, fmt)? \} from '\.\.\/\.\.\/\.\.\/api\.js';/, f);
  for (const f of [TAB, GST, PARTS]) {
    const src = noComments(client(f));
    assert.doesNotMatch(src, /\bObject\.hasOwn\s*\(|\.at\(|randomUUID|localStorage|sessionStorage/, f);
  }
});
