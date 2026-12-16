import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWaitText, fetchQueuedText, fetchAllText, fetchProgress, latestPress } from '../../client/src/lib/enquiryUi.js';

// What the desk says while a Fetch waits (owner, 14 Nov 2026, "Cloud trigger instead"). The office computer is Windows,
// with no watcher: a company-mailbox Fetch starts at once only through the company's cloud routine, and without it the
// office AVS's next run reads it — the desk never promises "within a minute" for it.

test('a company-mailbox fetch waiting for the office says when the office reads it, never "within a minute"', () => {
  const t = fetchWaitText({ mailbox: 'business', fire_status: 'office' }, { business: { linked: false } });
  assert.match(t, /office computer's next AVS run/);
  assert.match(t, /7:30 am, 1 pm, 3:30 pm or 5:30 pm/);
  assert.doesNotMatch(t, /within a minute/);
});

test('a fetch started in the cloud says so; one whose start failed says what happens next for its own mailbox', () => {
  assert.match(fetchWaitText({ mailbox: 'business', fire_status: 'cloud', fired_at: '2026-11-14T08:00:00Z' }, {}),
    /started in the cloud .* land here in a few minutes/);
  const biz = fetchWaitText({ mailbox: 'business', fire_status: 'cloud_failed', fire_error: 'rate limited' }, { business: { linked: true } });
  assert.match(biz, /did not start: rate limited/);
  assert.match(biz, /office computer's next AVS run/);
  assert.doesNotMatch(biz, /link Claude/);
  const trial = fetchWaitText({ mailbox: 'trial', fire_status: 'cloud_failed', fire_error: '' }, { trial: { linked: false } });
  assert.match(trial, /did not start: no answer/);
  assert.match(trial, /link Claude in Settings/);
  assert.doesNotMatch(trial, /office/);
});

test('a trial-mailbox fetch waits for the Mac, which starts within a minute', () => {
  assert.equal(fetchWaitText({ mailbox: 'trial', fire_status: 'waiting' }, {}), 'Waiting for the Mac — its Claude starts within a minute when the Mac is on.');
});

test('pressing Fetch says who reads the mail and when', () => {
  assert.equal(fetchQueuedText('business', 51), "Fetch queued (job 51) — the office computer's next AVS run reads it (7:30 am, 1 pm, 3:30 pm or 5:30 pm)");
  assert.match(fetchQueuedText('trial', 52), /^Fetch queued \(job 52\) — the Mac starts within a minute when it is on/);
});

// One Fetch from mail for both mailboxes (owner, 16 Dec 2026).
test('Fetch from mail says what happened to both mailboxes', () => {
  const jobs = [{ id: 61, mailbox: 'business', mailbox_email: 'mppchd@example.test' }, { id: 62, mailbox: 'trial', mailbox_email: 'trial@example.test' }];
  const ok = fetchAllText({ jobs, linked: true, cloud: { ok: true } });
  assert.equal(ok.tone, 'success');
  assert.match(ok.text, /jobs 61 and 62/);
  assert.match(ok.text, /both mailboxes in the cloud/);
  const bad = fetchAllText({ jobs, linked: true, cloud: { ok: false, error: 'rate limited' } });
  assert.equal(bad.tone, 'error');
  assert.match(bad.text, /did not start: rate limited/);
  assert.match(fetchAllText({ jobs, linked: true, cloud: null }).text, /already with Claude/);
  const old = fetchAllText({ jobs, linked: false, cloud: null });
  assert.match(old.text, /mppchd@example\.test: the office computer's next AVS run/);
  assert.match(old.text, /trial@example\.test: the Mac, within a minute/);
});

test('a fetch whose cloud start failed does not ask to link Claude when the routine for both mailboxes is linked', () => {
  const t = fetchWaitText({ mailbox: 'trial', fire_status: 'cloud_failed', fire_error: 'x' }, { trial: { linked: false }, both: { linked: true } });
  assert.doesNotMatch(t, /link Claude/);
});

// The progress bar after Fetch from mail (owner, 16 Dec 2026), like AVS and the COA register.
test('the fetch bar moves with the job and says how many mails were already on the desk — never filed again', () => {
  assert.equal(fetchProgress({ status: 'queued', fire_status: 'cloud' }).pct, 12);
  const mid = fetchProgress({ status: 'working', live: { calls: 2, mails: 3, enquiries: 5, already: 2 } });
  assert.equal(mid.pct, 60);
  assert.match(mid.text, /5 new enquiries/);
  assert.match(mid.text, /2 already on the desk — not filed again/);
  assert.equal(fetchProgress({ status: 'working', live: { calls: 40 } }).pct, 90, 'never full before it is done');
  const done = fetchProgress({ status: 'done', live: { calls: 1, already: 4 } });
  assert.deepEqual([done.pct, done.tone], [100, 'ok']);
  assert.match(done.text, /4 already on the desk/);
  assert.equal(fetchProgress({ status: 'failed', error: 'x' }).tone, 'bad');
  assert.match(fetchProgress({ status: 'done', result: { filed: 2, skipped: 1 } }).text, /2 mails filed · 1 already on the desk/);
});

test('the latest press is the newest fetch and the one queued with it, company mailbox first', () => {
  const t = '2026-12-16T10:00:00Z';
  const jobs = [
    { id: 9, kind: 'fetch', mailbox: 'trial', queued_at: t },
    { id: 8, kind: 'fetch', mailbox: 'business', queued_at: '2026-12-16T09:59:58Z' },
    { id: 7, kind: 'draft', mailbox: 'trial', queued_at: t },
    { id: 6, kind: 'fetch', mailbox: 'trial', queued_at: '2026-12-16T08:00:00Z' },
  ];
  assert.deepEqual(latestPress(jobs).map(j => j.id), [8, 9]);
  assert.deepEqual(latestPress([]), []);
});
