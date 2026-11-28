import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequestActivity, requestMark, requestsPendingAfter, watchRequest } from '../../client/src/lib/requestWatch.js';
import { gaCodeLoading, gaTrackLoad, onGaCodeChange } from '../../client/src/lib/general-accounting/codeWatch.js';
import { gaOwnRequest, gaSwitchActivity } from '../../client/src/lib/general-accounting/screens.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('watchRequest counts a request from its start to its end, a failed one too', async () => {
  const mark = requestMark();
  const seen = [];
  const stop = onRequestActivity(e => seen.push(e.kind));
  let finish;
  const a = watchRequest(() => new Promise(r => { finish = r; }));
  const b = watchRequest(() => Promise.reject(new Error('refused')));
  assert.equal(requestsPendingAfter(mark), 2);
  await assert.rejects(b, /refused/);
  assert.equal(requestsPendingAfter(mark), 1, 'a failed request counts as settled');
  finish('ok');
  assert.equal(await a, 'ok');
  assert.equal(requestsPendingAfter(mark), 0);
  stop();
  await watchRequest(() => Promise.resolve(1));
  assert.deepEqual(seen, ['start', 'start', 'settle', 'settle']);
});

test('a request started before the mark is not waited for; one that throws at once still settles', async () => {
  let finish;
  const early = watchRequest(() => new Promise(r => { finish = r; }));
  const mark = requestMark();
  assert.equal(requestsPendingAfter(mark), 0);
  await assert.rejects(watchRequest(() => { throw new Error('at once'); }), /at once/);
  assert.equal(requestsPendingAfter(mark), 0);
  finish(1);
  await early;
});

// Final review F9 (spec §8.3, §10): the ERP's shell refetches on realtime pings and on timers, so a switch would wait for requests that
// have nothing to do with the next screen. A hold counts, and its quiet period restarts for, only General Accounting's own requests
// started since its mark.
test("a hold waits only for General Accounting's own requests started since its mark: one of the rest of the ERP, and one of General Accounting's started before the mark, neither hold it nor restart its quiet period (final review F9)", async () => {
  const seen = [];
  const stop = onRequestActivity(e => seen.push(e));
  const ends = {};
  const pending = (name, url) => watchRequest(() => new Promise(r => { ends[name] = r; }), url);
  const early = pending('early', '/general-accounting/books/3/attention?on=2027-01-20');
  const mark = requestMark();
  const erp = pending('erp', '/notifications?limit=20');
  const own = pending('own', '/general-accounting/reports/trial-balance?book=3&to=2027-01-20');
  assert.equal(requestsPendingAfter(mark), 2, 'every request since the mark, counted as before when no rule is given');
  assert.equal(requestsPendingAfter(mark, gaOwnRequest), 1, "only General Accounting's own hold the switch");
  ends.early(1);
  ends.erp(1);
  await Promise.all([early, erp]);
  assert.equal(requestsPendingAfter(mark, gaOwnRequest), 1, 'still waiting for its own');
  ends.own(1);
  await own;
  assert.equal(requestsPendingAfter(mark, gaOwnRequest), 0);
  stop();
  assert.ok(seen.length === 6 && seen.every(e => typeof e.url === 'string'), 'every start and settle says which request it is');
  assert.deepEqual(seen.filter(e => gaSwitchActivity(e, mark)).map(e => `${e.kind} ${e.url}`),
    ['start /general-accounting/reports/trial-balance?book=3&to=2027-01-20', 'settle /general-accounting/reports/trial-balance?book=3&to=2027-01-20'],
    'the settle of the request started before the mark, and the ERP request, restart nothing');
  for (const url of ['/general-accounting', '/general-accounting/me', '/general-accounting?book=3', '/general-accounting/arap/ageing?book=3']) assert.ok(gaOwnRequest(url), url);
  for (const url of ['/customers', '/vendors', '/auth/me', '/notifications', '/general-accountingx/me', '', undefined]) assert.ok(!gaOwnRequest(url), String(url));
});

test('api.js tells the watch each request\'s URL; GaScreens counts and listens through the rule', () => {
  const api = noComments(client('api.js'));
  assert.match(api, /return watchRequest\(\(\) => joinIdentical\(writesOnTheWire, writeKey\(method, url, body, auth\.token\),\s*\(\) => tracked\(method !== 'GET', \(\) => send\(method, url, body\)\)\), url\);/);
  assert.match(api, /responseCache\.noteMutation\(\);[\s\S]*?return data;\s*\}\), url\);\s*\},\s*\};/, 'the upload too');
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  assert.match(src, /const pending = requestsPendingAfter\(mark, gaOwnRequest\);/);
  assert.match(src, /const offRequests = onRequestActivity\(e => \{ if \(gaSwitchActivity\(e, mark\)\) active\(\); \}\);/);
});

test('gaTrackLoad counts a code load while it is on its way, a failed one too', async () => {
  const changes = [];
  const stop = onGaCodeChange(n => changes.push(n));
  let done;
  const p = gaTrackLoad(() => new Promise(r => { done = r; }))();
  assert.equal(gaCodeLoading(), 1);
  done({ default: 'Page' });
  assert.deepEqual(await p, { default: 'Page' });
  assert.equal(gaCodeLoading(), 0);
  await assert.rejects(gaTrackLoad(() => Promise.reject(new Error('404')))(), /404/);
  assert.equal(gaCodeLoading(), 0);
  stop();
  assert.deepEqual(changes, [1, 0, 1, 0]);
});

test('api.js watches every request and upload; GA loads its pages and their parts through gaLazy', () => {
  const api = noComments(client('api.js'));
  assert.match(api, /import \{ watchRequest \} from '\.\/lib\/requestWatch\.js';/);
  assert.match(api, /return watchRequest\(\(\) => joinIdentical\(/);
  assert.match(api, /upload\(url, file, extra = \{\}\) \{\s*return watchRequest\(\(\) => tracked\(true,/);
  for (const f of ['pages/general-accounting/Reports.jsx', 'components/general-accounting/shell/VoucherEntry.jsx', 'pages/general-accounting/GeneralAccounting.jsx']) {
    const src = noComments(client(f));
    assert.match(src, /gaLazy\(/, f);
    assert.ok(!/\blazy\(/.test(src), `${f} loads through gaLazy only`);
  }
});
