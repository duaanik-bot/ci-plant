// CI Plant's own Gmail line (server/src/gmail.js): the token sealed at rest, the e-mail built right, the consent asked
// for exactly two permissions — and Gmail's send is called from ONE place only, sendToCompany, which can address nobody
// but the company's own mailbox (the order sheet, owner 12 Nov 2026). Invented addresses and figures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
process.env.GMAIL_TOKEN_KEY = 'ab'.repeat(32);
const g = await import('./gmail.js');

test('the refresh token is sealed: it round-trips, is never stored in clear, and a changed byte or key is refused', () => {
  const sealed = g.sealToken('1//refresh-token-xyz');
  assert.doesNotMatch(sealed, /refresh-token-xyz/);
  assert.notEqual(sealed, g.sealToken('1//refresh-token-xyz'), 'a fresh IV each time');
  assert.equal(g.openToken(sealed), '1//refresh-token-xyz');
  const parts = sealed.split('.');
  const body = Buffer.from(parts[3], 'base64'); body[0] ^= 1;
  assert.throws(() => g.openToken([...parts.slice(0, 3), body.toString('base64')].join('.')), e => e.expired === true);
  const was = process.env.GMAIL_TOKEN_KEY;
  process.env.GMAIL_TOKEN_KEY = 'cd'.repeat(32);
  assert.throws(() => g.openToken(sealed), /key changed/);
  process.env.GMAIL_TOKEN_KEY = was;
});

test('consent: offline, compose + read (never "metadata only", which would block reading a thread) plus Drive, the mailbox as the hint', () => {
  const u = new URL(g.consentUrl({ redirectUri: 'https://plant.test/api/gmail/callback', state: 's1', loginHint: 'box@plant.test' }));
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'consent');
  assert.deepEqual(u.searchParams.get('scope').split(' ').sort(),
    ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.readonly']);
  assert.equal(u.searchParams.get('login_hint'), 'box@plant.test');
  assert.equal(u.searchParams.get('state'), 's1');
});

test('not set up: no Google settings → clearly refused, not a crash', () => {
  const was = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_CLIENT_SECRET;
  assert.equal(g.gmailConfigured(), false);
  assert.throws(() => g.consentUrl({ redirectUri: 'x', state: 'y' }), /not set up/);
  process.env.GOOGLE_CLIENT_SECRET = was;
  assert.equal(g.gmailConfigured(), true);
});

test('the e-mail: threaded headers, text + HTML, the PDF attached, Unicode subject encoded, no header injection', () => {
  const pdf = Buffer.from('%PDF-1.4 invented');
  const mime = g.buildMime({
    from: 'box@plant.test', to: ['buyer@customer.test'], subject: 'Re: Rates — ₹ cartons\r\nBcc: evil@x.test',
    text: 'Dear Sir,\nPlease find our quotation.', html: '<p>Dear Sir,</p>', inReplyTo: '<abc@mail.test>', references: '<root@mail.test>',
    attachment: { name: 'CI-QTN-0001.pdf', bytes: pdf }, boundary: 'B',
  });
  const head = mime.split('\r\n\r\n')[0];
  assert.match(head, /^From: box@plant\.test\r\nTo: buyer@customer\.test\r\nSubject: =\?UTF-8\?B\?/);
  assert.doesNotMatch(head, /^Bcc:/m, 'a newline in the subject cannot add a header');
  assert.match(head, /^In-Reply-To: <abc@mail\.test>$/m);
  assert.match(head, /^References: <root@mail\.test> <abc@mail\.test>$/m);
  const subj = /Subject: =\?UTF-8\?B\?(.+)\?=/.exec(head)[1];
  assert.equal(Buffer.from(subj, 'base64').toString('utf8'), 'Re: Rates — ₹ cartons Bcc: evil@x.test');
  assert.ok(mime.includes(Buffer.from('Dear Sir,\nPlease find our quotation.').toString('base64')));
  assert.match(mime, /Content-Disposition: attachment; filename="CI-QTN-0001\.pdf"/);
  assert.ok(mime.includes(pdf.toString('base64')));
  assert.ok(mime.trimEnd().endsWith('--mix_B--'));
  assert.equal(Buffer.from(g.rawOf(mime), 'base64url').toString('utf8'), mime);
});

test('CI Plant sends to nobody but the company: one Gmail send, sendToOwnMailboxes — the order sheet and the artwork notice', () => {
  const SEND = /(messages|drafts)\/send|\/send['"`]\s*,\s*\{\s*raw|users\/me\/messages\/send/g;
  const dirs = [new URL('./', import.meta.url), new URL('./routes/', import.meta.url)];
  const importers = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter(x => x.endsWith('.js') && !x.endsWith('.test.js'))) {
      const src = readFileSync(new URL(f, dir), 'utf8');
      if (/\bsendToCompany\b/.test(src) && f !== 'gmail.js') importers.push(`${f}:company`);
      if (/\bsendToOwnMailboxes\b/.test(src) && f !== 'gmail.js') importers.push(`${f}:own`);
      if (/\bsendDraft\b/.test(src) && f !== 'gmail.js') importers.push(`${f}:draft`);
      if (/\bsendToStaff\b/.test(src) && f !== 'gmail.js') importers.push(`${f}:staff`);
      if (f !== 'gmail.js') assert.doesNotMatch(src, /\bownAddresses\b/, `${f} must not choose who counts as the company's own mailboxes`);
      if (f !== 'gmail.js') assert.doesNotMatch(src, /\bstaffReader\b/, `${f} must not choose who the COA mail goes to`);
      if (f === 'gmail.js') continue;
      assert.doesNotMatch(src, SEND, `${f} calls Gmail send`);
    }
  }
  assert.deepEqual(importers.sort(), ['artwork-flow.js:draft', 'artwork-notice.js:own', 'coa-maker.js:staff', 'enquiries.js:company'],
    'only the order sheet (sendToCompany), the artwork notice (sendToOwnMailboxes), the artwork Send email (sendDraft) and the COA ready mail (sendToStaff) send');
  const gm = readFileSync(new URL('./gmail.js', import.meta.url), 'utf8');
  const hits = [...gm.matchAll(SEND)];
  assert.equal(hits.length, 3, 'three sends in gmail.js: to the company, a reviewed draft, and the COA ready mail to a login and the company');
  const inside = (name, i) => { const from = gm.indexOf(`export async function ${name}`); const to = gm.indexOf('\n}\n', from); return from > 0 && i > from && i < to; };
  assert.ok(hits.every(h => inside('sendToOwnMailboxes', h.index) || inside('sendDraft', h.index) || inside('sendToStaff', h.index)),
    'each inside sendToOwnMailboxes, sendDraft or sendToStaff');
  const writes = [...gm.matchAll(/gmailCall\(token, '(POST|PUT|DELETE|PATCH)', `?'?([^`',]+)/g)].map(m => `${m[1]} ${m[2]}`);
  assert.deepEqual(writes.sort(), ['DELETE /drafts/${encodeURIComponent(draftId)}', 'POST /drafts', 'POST /drafts/send', 'POST /messages/send', 'POST /messages/send', 'PUT /drafts/${encodeURIComponent(draftId)}'].sort(),
    'the only Gmail writes are draft create / update / delete, the company send and sending a reviewed draft');
  const uploads = [...gm.matchAll(/gmailUpload\(token, '([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(uploads, ['/drafts?uploadType=multipart'], 'the upload door only ever makes a draft');
});

test('sendToStaff: the COA ready mail goes to one login\'s own e-mail with the business mailbox copied — never anyone else', async () => {
  const seen = [];
  const was = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen.push({ url: String(url), body: JSON.parse(opts.body) });
    return { status: 200, ok: true, statusText: 'OK', json: async () => ({ id: 'm-9', threadId: 't-9' }) };
  };
  try {
    const reader = staff => async id => { assert.equal(id, 7); return { staff, company: 'office@plant.test' }; };
    const out = await g.sendToStaff('tok', { staffReader: reader('rohit@staff.test'), from: 'office@plant.test', userId: 7, subject: 'COAs ready', text: 'x' });
    assert.deepEqual(out.to, ['rohit@staff.test', 'office@plant.test']);
    const mime = Buffer.from(seen[0].body.raw, 'base64url').toString('utf8');
    assert.match(seen[0].url, /\/messages\/send$/);
    assert.match(mime, /^To: rohit@staff\.test$/m);
    assert.match(mime, /^Cc: office@plant\.test$/m);
    assert.doesNotMatch(mime, /^Bcc:/mi);
    // a login whose e-mail is not a plain address (or is the company's own) → the company mailbox alone
    for (const odd of ['rohit', '', 'a@b.test\r\nBcc: z@w.test', 'office@plant.test']) {
      seen.length = 0;
      const o = await g.sendToStaff('tok', { staffReader: reader(odd), from: 'office@plant.test', userId: 7, subject: 's', text: 't' });
      assert.deepEqual(o.to, ['office@plant.test']);
      const m = Buffer.from(seen[0].body.raw, 'base64url').toString('utf8');
      assert.match(m, /^To: office@plant\.test$/m);
      assert.doesNotMatch(m, /^(Cc|Bcc):/mi);
    }
    // no business mailbox → nothing is sent
    seen.length = 0;
    await assert.rejects(g.sendToStaff('tok', { staffReader: async () => ({ staff: 'rohit@staff.test', company: '' }), from: 'x', userId: 7, subject: 's', text: 't' }),
      /business mailbox/);
    assert.equal(seen.length, 0);
  } finally { globalThis.fetch = was; }
});

test('sendToCompany addresses only the company mailbox: one recipient, no Cc, and refuses a bad address', async () => {
  const seen = [];
  const was = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen.push({ url: String(url), body: JSON.parse(opts.body) });
    return { status: 200, ok: true, statusText: 'OK', json: async () => ({ id: 'm-1', threadId: 't-1' }) };
  };
  try {
    const own = async () => ['office@plant.test'];
    const out = await g.sendToCompany('tok', { ownAddresses: own, from: 'box@plant.test', company: 'Office@Plant.test', subject: 'Order finalised — X',
      text: 'hello', html: '<p>hello</p>', attachments: [{ name: 'KLD 1.pdf', bytes: Buffer.from('%PDF-1.7 a'), mime: 'application/pdf' }] });
    assert.deepEqual(out, { message_id: 'm-1', thread_id: 't-1' });
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/messages\/send$/);
    const mime = Buffer.from(seen[0].body.raw, 'base64url').toString('utf8');
    assert.match(mime, /^To: office@plant\.test$/m);
    assert.doesNotMatch(mime, /^(Cc|Bcc):/mi);
    assert.match(mime, /filename="KLD 1\.pdf"/);
    for (const bad of ['', 'not-an-address', 'a@b.test, c@d.test', 'x@y.test\r\nBcc: z@w.test', null]) {
      await assert.rejects(g.sendToCompany('tok', { ownAddresses: own, from: 'box@plant.test', company: bad, subject: 's', text: 't' }), /company mailbox/);
    }
    assert.equal(seen.length, 1, 'nothing sent for a bad address');
  } finally { globalThis.fetch = was; }
});

test('sendToOwnMailboxes: one or two plain company addresses, once each, no Cc — three or a smuggled header is refused', async () => {
  const seen = [];
  const was = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    return { status: 200, ok: true, statusText: 'OK', json: async () => ({ id: 'm-2', threadId: 't-2' }) };
  };
  const own = async () => ['box@plant.test', 'owner@plant.test'];
  try {
    await g.sendToOwnMailboxes('tok', { ownAddresses: own, from: 'box@plant.test', to: ['Box@Plant.test', 'owner@plant.test', 'box@plant.test'], subject: 'Artwork done', text: 'x' });
    const mime = Buffer.from(seen[0].raw, 'base64url').toString('utf8');
    assert.match(mime, /^To: box@plant\.test, owner@plant\.test$/m);
    assert.doesNotMatch(mime, /^(Cc|Bcc):/mi);
    for (const bad of [[], ['a@b.test', 'c@d.test', 'e@f.test'], ['a@b.test', 'x@y.test\r\nBcc: z@w.test'], ['a@b.test, c@d.test'], [null]]) {
      await assert.rejects(g.sendToOwnMailboxes('tok', { ownAddresses: own, from: 'box@plant.test', to: bad, subject: 's', text: 't' }), /company mailbox/);
    }
    await assert.rejects(g.sendToCompany('tok', { ownAddresses: own, from: 'box@plant.test', company: ['a@b.test', 'c@d.test'], subject: 's', text: 't' }), /company mailbox/);
    // a well-formed address that is not one of the desk's mailboxes — a customer — is refused
    await assert.rejects(g.sendToOwnMailboxes('tok', { ownAddresses: own, from: 'box@plant.test', to: ['box@plant.test', 'buyer@customer.test'], subject: 's', text: 't' }),
      /only to the company's own mailboxes .*buyer@customer\.test/);
    await assert.rejects(g.sendToCompany('tok', { ownAddresses: own, from: 'box@plant.test', company: 'buyer@customer.test', subject: 's', text: 't' }), /own mailboxes/);
    assert.equal(seen.length, 1, 'nothing sent for a bad list');
  } finally { globalThis.fetch = was; }
});

test('reply to everyone: Reply-To (else the sender) in To, everyone else in Cc, never the mailbox itself', () => {
  const hdr = { from: 'Buyer J <buyer@customer.test>', to: 'box@plant.test', cc: 'a@customer.test, "B, Purchase" <b@customer.test>, Box <BOX@plant.test>, sales@plant.test' };
  assert.deepEqual(g.replyAll(hdr, 'box@plant.test'), { to: ['buyer@customer.test'], cc: ['a@customer.test', 'b@customer.test', 'sales@plant.test'] });
  assert.deepEqual(g.replyAll({ ...hdr, replyTo: 'orders@customer.test' }, 'box@plant.test').to, ['orders@customer.test']);
  const mime = g.buildMime({ to: ['buyer@customer.test'], cc: ['a@customer.test', 'b@customer.test'], subject: 'Re: x', text: 'hi', boundary: 'B' });
  assert.match(mime, /^Cc: a@customer\.test, b@customer\.test$/m);
  assert.doesNotMatch(mime, /Content-Disposition: attachment/, 'no attachment unless one is given');
});

test('a connection may read threads only with the read permission and without "metadata only"', () => {
  const C = 'https://www.googleapis.com/auth/gmail.compose', R = 'https://www.googleapis.com/auth/gmail.readonly', M = 'https://www.googleapis.com/auth/gmail.metadata';
  assert.equal(g.readAllowed({ scope: `${C} ${R}` }), true);
  assert.equal(g.readAllowed({ scope: `${C} ${M}` }), false, 'the old connection: headers only');
  assert.equal(g.readAllowed({ scope: `${C} ${R} ${M}` }), false, 'Google refuses full reads while metadata is granted');
  assert.equal(g.readAllowed(null), false);
});
