import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { needsFire, fireText, fireTextAll, passHash, mintPass, tokenHint, cloudView, cloudKeys, REFIRE_AFTER_MIN, CLOUD_MAILBOXES, FETCH_MAILBOXES } from './enquiry-cloud.js';

// Claude in the cloud for the Enquiry desk (enquiry-cloud.js): the start note, the pass, and when a waiting fetch is
// started again. The routes are tested against a real Postgres in enquiry-pg.test.js.

test('the start note carries the job and a one-time pass, and nothing the routine should act on beyond them', () => {
  const pass = mintPass();
  assert.ok(pass.length >= 30 && /^[A-Za-z0-9_-]+$/.test(pass));
  assert.notEqual(mintPass(), pass);
  const note = fireText({ id: 42, mailbox_email: 'trial@example.test' }, pass);
  assert.match(note, /^JOB=42$/m);
  assert.match(note, new RegExp(`^CI_JOB_TOKEN=${pass}$`, 'm'));
  // Kept as a hash only.
  assert.equal(passHash(pass).length, 64);
  assert.notEqual(passHash(pass), passHash(`${pass}x`));
});

test('a waiting fetch is started again only when it never started, its start failed, or it has waited too long', () => {
  const now = Date.parse('2026-11-12T06:00:00Z');
  const ago = min => new Date(now - min * 60e3).toISOString();
  assert.equal(needsFire(null), false);
  assert.equal(needsFire({ status: 'working', fire_status: 'cloud_failed' }, now), false);
  assert.equal(needsFire({ status: 'queued', fire_status: 'waiting', brief: {} }, now), true);
  assert.equal(needsFire({ status: 'queued', fire_status: 'cloud_failed', brief: {} }, now), true);
  assert.equal(needsFire({ status: 'queued', fire_status: 'cloud', brief: { fired_at: ago(2) } }, now), false);
  assert.equal(needsFire({ status: 'queued', fire_status: 'cloud', brief: { fired_at: ago(REFIRE_AFTER_MIN + 1) } }, now), true);
});

test('the desk sees whether the cloud is linked; only an admin sees the URL, and the token only as its last four characters', () => {
  const cfg = { routine_fire_url: 'https://api.anthropic.com/v1/claude_code/routines/trig_abc123/fire', routine_token: 'sk-ant-oat01-secretvalue9z' };
  assert.deepEqual(cloudView(cfg, false), { linked: true });
  assert.deepEqual(cloudView(cfg, true), { linked: true, fire_url: cfg.routine_fire_url, token_hint: '…ue9z' });
  assert.ok(!JSON.stringify(cloudView(cfg, true)).includes('secretvalue'));
  assert.deepEqual(cloudView({ routine_fire_url: '', routine_token: '' }, false), { linked: false });
  assert.equal(tokenHint(''), '');
});

// Each mailbox has its own routine (14 Nov 2026: the company mailbox's lives on the company Claude account, beside the
// AVS check routine, because that account's Gmail is the company mailbox): its own keys, never the AVS routine's.
test('each mailbox keeps its own routine link, under its own keys — never the AVS check routine\'s', () => {
  assert.deepEqual({ ...cloudKeys('trial') }, { url: 'enquiry_routine_fire_url', token: 'enquiry_routine_token' });
  assert.deepEqual({ ...cloudKeys('business') }, { url: 'enquiry_business_routine_fire_url', token: 'enquiry_business_routine_token' });
  assert.throws(() => cloudKeys('nonsense'), /mailbox/);
  const all = ['trial', 'business'].flatMap(k => Object.values(cloudKeys(k)));
  assert.equal(new Set(all).size, 4);
  assert.ok(!all.some(k => ['routine_fire_url', 'routine_token'].includes(k)));
});

test('the company routine\'s prompt: the company mailbox only, two values from the start note, read-only Gmail, CI Plant only through desk.py', () => {
  const p = readFileSync(new URL('../../client/src/lib/enquiry-robot/company-routine-prompt.md', import.meta.url), 'utf8');
  assert.match(p, /mppchd@gmail\.com/);
  assert.doesNotMatch(p, /dua\.anik/);
  assert.match(p, /JOB=<number> and\s+CI_JOB_TOKEN=<pass>/);
  for (const route of ['/api/avs/robot/enquiry-desk/desk.py', '/api/avs/robot/enquiry-desk/procedure']) assert.ok(p.includes(route), route);
  assert.match(p, /x-enquiry-job-token/);
  assert.match(p, /Never send, reply, forward or draft/);
  assert.doesNotMatch(p, /x-avs-robot-key|robot_key|execute_sql|supabase/i);
});

// Fetch from mail, both mailboxes at one press (owner, 16 Dec 2026): ONE routine on the owner's Claude, with both Gmail
// connectors, started once for every job; each job carries its mailbox and its own pass.
test('the routine for both mailboxes has keys of its own, and the one Fetch queues the company mailbox, then the trial one', () => {
  assert.deepEqual({ ...cloudKeys('both') }, { url: 'enquiry_both_routine_fire_url', token: 'enquiry_both_routine_token' });
  const all = CLOUD_MAILBOXES.flatMap(k => Object.values(cloudKeys(k)));
  assert.equal(new Set(all).size, all.length);
  assert.ok(!all.some(k => ['routine_fire_url', 'routine_token'].includes(k)));
  assert.deepEqual([...FETCH_MAILBOXES], ['business', 'trial']);
});

test('the start note for both mailboxes gives each job its mailbox and its own pass, one block per job', () => {
  const a = mintPass(); const b = mintPass();
  const note = fireTextAll([
    { id: 7, mailbox_email: 'mppchd@example.test', pass: a },
    { id: 8, mailbox_email: 'trial@example.test', pass: b },
  ]);
  const blocks = note.split(/\n\s*\n/).slice(1);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0].trim().split('\n'), ['JOB=7', 'MAILBOX=mppchd@example.test', `CI_JOB_TOKEN=${a}`]);
  assert.deepEqual(blocks[1].trim().split('\n'), ['JOB=8', 'MAILBOX=trial@example.test', `CI_JOB_TOKEN=${b}`]);
});

test('the prompt for both mailboxes: three values per job, each job through its own mailbox\'s Gmail, read-only, CI Plant only through desk.py', () => {
  const p = readFileSync(new URL('../../client/src/lib/enquiry-robot/both-routine-prompt.md', import.meta.url), 'utf8');
  assert.match(p, /dua\.anik@gmail\.com/);
  assert.match(p, /mppchd@gmail\.com/);
  assert.match(p, /JOB=<number>, MAILBOX=<address> and CI_JOB_TOKEN=<pass>/);
  assert.match(p, /Use only that connector for\s+this job/);
  for (const route of ['/api/avs/robot/enquiry-desk/desk.py', '/api/avs/robot/enquiry-desk/procedure']) assert.ok(p.includes(route), route);
  assert.match(p, /x-enquiry-job-token/);
  assert.match(p, /Never send, reply, forward or draft/);
  assert.doesNotMatch(p, /x-avs-robot-key|robot_key|execute_sql|supabase/i);
});
