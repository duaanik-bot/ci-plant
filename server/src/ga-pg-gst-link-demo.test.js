// The GST portal link's demo in the local preview (gaSeedGstLinkDemo: plan Task 5 of docs/superpowers/plans/2026-11-21-ga-gst-portal-link.md,
// the design's "Demo (local preview)"), on a real database. Opt-in: boots its own throwaway Postgres.
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-gst-link-demo.test.js
//
// One boot for the file. Its CI book is set up as ga-dev.mjs sets up the local preview's: the books begin on 1 April 2026, and the demo seeds
// ga-dev runs before this one give it what it reads — compliance (the tax profile's invented GSTIN, the rules, the calendar with the returns
// that fell due recorded as filed), core (the sales series) and arap (the invented customers' invoices, June to November) — all as on
// 21 November 2026, as a preview booted that day has them. Then, in order, as boots of the preview run it: the first run (test mode, the GST
// portal and the IRP connected, October's GSTR-1 sent, a test IRN on October's B2B invoice, nothing filed); a second run (nothing new,
// "already there"); a run after the stand-in forgets everything, as a restart makes it (nothing new); a run in a later month that has a B2B
// invoice never sent (nothing new: each step is once in the book's life); a run after a person switches the link off (nothing, and it stays off).
// Last, the DP book, set up the same way (but for the sales series, which is CI's), where a person did each step first through the screens:
// the seed's first run there makes nothing.
//
// The stand-in is called on the real clock, as ga-dev calls it: every document here is dated on or before 21 November 2026.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg, GA_TEST_GRANTS } from './ga-pg-harness.js';
import { gaFyOfDay } from '../../client/src/lib/general-accounting/compliance.js';

const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

const TODAY = '2026-11-21';
const BOOKS_BEGIN = '2026-04-01';          // ga-dev's: the whole financial year 2026-27
let h, CI, A;

const demo = () => import('./ga-gst-link-demo.js');
const seed = async (today = TODAY, bookId = CI) => (await demo()).gaSeedGstLinkDemo({ bookId, actors: { md: A.md, acct: A.acct }, today });
const one = (sql, params = []) => h.db.one(sql, params);
const rows = (sql, params = []) => h.db.q(sql, params);
// Everything the link keeps for a book, and the audit log's size: what a run that makes nothing must leave exactly as it was.
const kept = async (bookId = CI) => ({
  requests: await rows(`SELECT id, system, operation, subject, mode, status, reference, idempotency_key, made_by_id FROM ga_gst_requests WHERE book_id = $1 ORDER BY id`, [bookId]),
  logins: await rows(`SELECT id, gstin, system, mode, username, status, token_expires_at, connected_by_id, disconnected_at FROM ga_gst_logins WHERE book_id = $1 ORDER BY id`, [bookId]),
  einvoices: await rows(`SELECT id, voucher_id, mode, irn, status, request_id FROM ga_einvoices WHERE book_id = $1 ORDER BY id`, [bookId]),
  connectors: await rows(`SELECT code, status, settings FROM ga_connectors WHERE book_id = $1 ORDER BY code`, [bookId]),
  items: await rows(`SELECT id, kind, period_key, status, filed_reference, filed_on, confirmed_by_integration, confirmed_at FROM ga_compliance_items WHERE book_id = $1 ORDER BY id`, [bookId]),
  audit: (await one('SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1', [bookId])).n,
});
// The demo seeds ga-dev runs before this one that give it what it reads, on a book, each in a transaction of its own, as ga-dev runs them.
// `series: false` leaves out core's sales series (DCC/26-27/), which only one book can have: a number is used once across the books.
const bookLikeTheDemo = async (bookId, { series = true } = {}) => {
  const { gaSeedComplianceDemo } = await import('./ga-compliance.js');
  const { gaSeedCoreDemo } = await import('./ga-numbering.js');
  const { gaSeedArapDemo } = await import('./ga-arap.js');
  await h.db.tx((qc, oc) => gaSeedComplianceDemo(qc, oc, { bookId, actors: { acct: A.acct, md: A.md }, today: TODAY }));
  if (series) await h.db.tx((qc, oc) => gaSeedCoreDemo(qc, oc, { bookId, actors: { admin: A.md } }));
  await h.db.tx((qc, oc) => gaSeedArapDemo(qc, oc, { bookId, actors: { accountant: A.acct, approver: A.md }, today: TODAY }));
};

before(async () => {
  if (!ON) return;
  h = await gaBootPg('gst-link-demo', { setup: false });
  const { gaSetupBooks } = await import('./ga-setup.js');
  await h.db.tx((qc, oc) => gaSetupBooks(qc, oc, { booksBegin: BOOKS_BEGIN, grants: GA_TEST_GRANTS }));
  CI = (await one(`SELECT id FROM ga_books WHERE code = 'CI'`)).id;
  const actor = async key => {
    const u = await one('SELECT id, name FROM users WHERE id = $1', [h.users[key].id]);
    return { id: u.id, name: u.name, roles: (await one('SELECT roles FROM ga_access WHERE user_id = $1 AND book_id = $2', [u.id, CI])).roles };
  };
  A = { md: await actor('md'), acct: await actor('acct') };
  await bookLikeTheDemo(CI);
  (await import('./ga-gsp/standin.js')).gaStandinReset();
});

after(async () => { await h?.close(); });

test('the first run sets test mode as the MD, connects the GST portal and the IRP as the accountant, sends October\'s GSTR-1 and gets a test IRN on its B2B invoice; nothing is filed', gate, async () => {
  const S = await import('./ga-gsp/standin.js');
  const { GA_LINK_DEMO } = await demo();
  const was = await kept();
  assert.deepEqual([was.requests.length, was.logins.length, was.einvoices.length, was.connectors.length], [0, 0, 0, 0], 'a book the link has never touched');
  const sale = await one(`SELECT id, number, voucher_date FROM ga_vouchers WHERE book_id = $1 AND voucher_type = 'sales' AND number = 'DCC/26-27/0005'`, [CI]);
  assert.equal(sale.voucher_date.slice(0, 7), '2026-10', 'non-vacuous: the demo\'s October invoice, to a registered buyer');

  const out = await seed();
  assert.equal(out.mode, 'test');
  assert.deepEqual(out.made, ['mode', 'gst_login', 'irp_login', 'gstr1', 'irn'], JSON.stringify(out));
  assert.deepEqual(out.skipped, []);
  assert.equal(out.note, 'test mode · GST portal connected · IRP connected · GSTR-1 2026-10 sent (not filed) · test IRN on DCC/26-27/0005');

  // The mode: test, set by the MD, audited; test never makes a connector 'configured', the condition a filing needs to be confirmed.
  const now = await kept();
  const gsp = now.connectors.find(c => c.code === 'gsp');
  assert.equal(gsp.settings.mode, 'test');
  assert.equal(gsp.settings.provider, 'standin');
  assert.equal(gsp.settings.mode_set_by_id, A.md.id);
  assert.ok(gsp.settings.mode_set_at, 'the mode was set, so no later boot sets it again');
  assert.deepEqual(now.connectors.map(c => [c.code, c.status]), [['ewaybill', 'not_configured'], ['gsp', 'not_configured'], ['irp_einvoice', 'not_configured']]);
  const modeAudit = await rows(`SELECT user_id, before->>'mode' AS was, after->>'mode' AS now FROM ga_audit_log WHERE book_id = $1 AND entity = 'gst_link' AND action = 'mode'`, [CI]);
  assert.deepEqual(modeAudit.map(r => [r.user_id, r.was, r.now]), [[A.md.id, 'off', 'test']]);

  // The logins: the GST portal's by OTP and the IRP's API user, both in test mode, by the accountant, holding the stand-in's own session
  // and never a password.
  const gstin = (await import('./ga-compliance.js')).GA_DEMO_PROFILE.gstin;
  const logins = await rows(`SELECT gstin, system, mode, username, status, connected_by_id, secret_enc, token_enc FROM ga_gst_logins WHERE book_id = $1 ORDER BY system`, [CI]);
  assert.deepEqual(logins.map(l => [l.gstin, l.system, l.mode, l.username, l.status, l.connected_by_id, l.secret_enc]), [
    [gstin, 'gst', 'test', 'demo_ci_user', 'connected', A.acct.id, null], [gstin, 'irp', 'test', 'demo_ci_user', 'connected', A.acct.id, null],
  ]);
  assert.match(logins[0].token_enc, /^test:gst:/);
  assert.match(logins[1].token_enc, /^test:irp:/);

  // The request log: five calls, each accepted by the stand-in in test mode, each the accountant's.
  assert.deepEqual(now.requests.map(r => r.operation), ['requestOtp', 'verifyOtp', 'authenticate', 'gstr1Save', 'irnGenerate']);
  for (const r of now.requests) assert.deepEqual([r.mode, r.status, r.made_by_id], ['test', 'accepted', A.acct.id], r.operation);
  const send = now.requests.find(r => r.operation === 'gstr1Save');
  assert.deepEqual([send.subject, send.idempotency_key], ['2026-10', 'demo-gstr1-2026-10']);
  assert.match(send.reference, /^TEST-R1-/);
  const sent = (await one('SELECT payload FROM ga_gst_requests WHERE id = $1', [send.id])).payload;
  assert.equal(sent.counts.first, true, 'the whole month, the first send of it');
  assert.deepEqual(sent.payload.b2b.flatMap(g => g.inv.map(i => i.inum)), ['DCC/26-27/0005']);

  // The IRN: the stand-in's, on October's B2B invoice, with what the books do not hold invented — the buyer's address, place and PIN,
  // and the line's quantity — and its TEST marker, so it is never the IRP's IRN of the same invoice.
  const irnReq = now.requests.find(r => r.operation === 'irnGenerate');
  assert.deepEqual([irnReq.system, irnReq.subject, irnReq.idempotency_key], ['irp', 'DCC/26-27/0005', `demo-irn-${sale.id}`]);
  assert.deepEqual(now.einvoices.map(e => [e.voucher_id, e.mode, e.status, e.request_id]), [[sale.id, 'test', 'active', irnReq.id]]);
  const fy = gaFyOfDay(sale.voucher_date).label;
  assert.equal(now.einvoices[0].irn, S.gaStandinIrn(gstin, fy, 'INV', 'DCC/26-27/0005'));
  assert.notEqual(now.einvoices[0].irn, S.gaIrpIrn(gstin, fy, 'INV', 'DCC/26-27/0005'));
  const asked = (await one('SELECT payload FROM ga_gst_requests WHERE id = $1', [irnReq.id])).payload.einvoice;
  assert.deepEqual([asked.BuyerDtls.Addr1, asked.BuyerDtls.Loc, asked.BuyerDtls.Pin], [GA_LINK_DEMO.buyer.address, GA_LINK_DEMO.buyer.place, Number(GA_LINK_DEMO.buyer.pin)]);
  assert.match(asked.BuyerDtls.Addr1, /\(Demo\)/, 'an invented address, and it says so');
  // the quantity is the invoice's own, from its rows (plan 2026-11-23-ga-own-invoicing Task 14, design §8.13): the demo invents one only
  // for an invoice that holds none
  assert.deepEqual(asked.ItemList.map(i => [i.Qty, i.Unit]), [[20000, 'NOS']], 'the line\'s own 20,000 cartons');

  // Nothing filed: no EVC OTP asked for, no return filed, and no compliance item touched (October's GSTR-1 stays as the compliance demo
  // recorded it, filed outside).
  assert.equal(now.requests.filter(r => ['requestEvcOtp', 'fileReturn'].includes(r.operation)).length, 0);
  assert.deepEqual(now.items, was.items, 'no compliance item changed');
  assert.equal(now.items.find(i => i.kind === 'GSTR-1' && i.period_key === '2026-10').status, 'filed_outside');

  // Nothing secret kept: the IRP password the demo typed and the OTP are in no request, login or audit row.
  const pass = `%${GA_LINK_DEMO.irp_password}%`;
  assert.equal((await one(`SELECT COUNT(*)::int AS n FROM ga_gst_requests WHERE book_id = $1 AND (payload::text LIKE $2 OR summary::text LIKE $2 OR payload::text LIKE '%"otp"%'
     OR payload::text LIKE '%"password"%')`, [CI, pass])).n, 0);
  assert.equal((await one(`SELECT COUNT(*)::int AS n FROM ga_gst_logins WHERE book_id = $1 AND (secret_enc LIKE $2 OR token_enc LIKE $2)`, [CI, pass])).n, 0);
  assert.equal((await one(`SELECT COUNT(*)::int AS n FROM ga_audit_log WHERE book_id = $1 AND (before::text LIKE $2 OR after::text LIKE $2 OR reason LIKE $2)`, [CI, pass])).n, 0);

  // Every screen of the link has something to show, read as the accountant reads it.
  const panel = await h.call('GET', `/general-accounting/books/${CI}/gst-link`, null, 'acct');
  assert.equal(panel.status, 200, JSON.stringify(panel.body));
  assert.deepEqual([panel.body.mode, panel.body.logins.gst?.state, panel.body.logins.irp?.state, panel.body.logins.ewb], ['test', 'connected', 'connected', null]);
  const log = await h.call('GET', `/general-accounting/books/${CI}/gst-link/requests`, null, 'acct');
  assert.equal(log.status, 200, JSON.stringify(log.body));
  assert.equal(log.body.total, 5);
  assert.ok(log.body.requests.every(r => r.test === true), 'every request labelled TEST');
  const r1 = await h.call('GET', `/general-accounting/books/${CI}/gst-link/gstr1/2026-10`, null, 'acct');
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.deepEqual([r1.body.test, r1.body.sent?.reference, r1.body.changed_since_send, r1.body.filing], [true, send.reference, false, null]);
  const docs = await h.call('GET', `/general-accounting/books/${CI}/gst-link/vouchers/${sale.id}/docs`, null, 'acct');
  assert.equal(docs.status, 200, JSON.stringify(docs.body));
  assert.deepEqual([docs.body.einvoice.active?.irn, docs.body.einvoice.active?.test], [now.einvoices[0].irn, true]);
});

test('a second run makes nothing new and answers "already there"', gate, async () => {
  const was = await kept();
  assert.ok(was.requests.length === 5 && was.einvoices.length === 1, 'non-vacuous: the first run\'s demo is there');
  const out = await seed();
  assert.equal(out.note, 'already there', JSON.stringify(out));
  assert.deepEqual([out.mode, out.made, out.skipped], ['test', [], []]);
  assert.deepEqual(await kept(), was, 'no request, login, IRN, connector, compliance item or audit row');
});

test('a restart forgets the stand-in\'s memory (its OTPs, saves and IRNs); a run after it still makes nothing new', gate, async () => {
  (await import('./ga-gsp/standin.js')).gaStandinReset();
  const was = await kept();
  const out = await seed();
  assert.equal(out.note, 'already there', JSON.stringify(out));
  assert.deepEqual(await kept(), was);
});

test('a boot in a later month, with a B2B invoice of the month before never sent, sends no second GSTR-1 and gets no second IRN: each step is once in the book\'s life', gate, async () => {
  // The integrations demo posts the ERP's invoices of November to registered buyers, numbered as the ERP issued them.
  const { gaSeedIntegrationsDemo } = await import('./ga-integrations.js');
  await h.db.tx((qc, oc) => gaSeedIntegrationsDemo(qc, oc, { bookId: CI, actors: { accountant: A.acct, approver: A.md }, erpDocs: true, today: TODAY }));
  const { gaGstr1Data } = await import('./ga-compliance-gst.js');
  const november = (await gaGstr1Data(h.db.q, CI, { period: '2026-11' })).sections.b2b;
  assert.ok(november.length > 0, 'non-vacuous: November has B2B invoices, never sent');
  const panel = await h.call('GET', `/general-accounting/books/${CI}/gst-link`, null, 'acct');
  assert.deepEqual([panel.body.logins.gst?.state, panel.body.logins.irp?.state], ['connected', 'connected'], 'non-vacuous: the sessions would still take a send');
  const was = await kept();
  const out = await seed('2026-12-10');
  assert.equal(out.note, 'already there', JSON.stringify(out));
  assert.deepEqual(await kept(), was);
});

test('after a person switches the link off, a run does nothing and leaves it off', gate, async () => {
  const off = await h.call('PUT', `/general-accounting/books/${CI}/gst-link/mode`, { mode: 'off' }, 'md');
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.mode, 'off');
  const was = await kept();
  const out = await seed();
  assert.equal(out.mode, 'off');
  assert.deepEqual([out.made, out.skipped], [[], []]);
  assert.equal(out.note, 'the GST link is off: left as it is');
  assert.deepEqual(await kept(), was);
  const { gaLinkModeOf } = await import('./ga-gst-link.js');
  assert.equal(await gaLinkModeOf(h.db.q, CI), 'off');
});

test('on a book where a person did each step first, through the screens (test mode, both logins, October\'s GSTR-1 sent, a test IRN on its invoice), the first run makes nothing', gate, async () => {
  const S = await import('./ga-gsp/standin.js');
  const { gaGstr1Data } = await import('./ga-compliance-gst.js');
  const DP = (await one(`SELECT id FROM ga_books WHERE code = 'DP'`)).id;
  await bookLikeTheDemo(DP, { series: false });
  const [first] = (await gaGstr1Data(h.db.q, DP, { period: '2026-10' })).sections.b2b
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || String(a.doc_no).localeCompare(String(b.doc_no)));
  assert.ok(first, 'non-vacuous: October has a B2B invoice in this book too');
  const path = `/general-accounting/books/${DP}/gst-link`;
  const ok = async (call, what) => { const r = await call; assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.body)}`); return r.body; };
  await ok(h.call('PUT', `${path}/mode`, { mode: 'test' }, 'md'), 'test mode');
  await ok(h.call('POST', `${path}/otp`, { username: 'dp_books_user' }, 'acct'), 'the OTP');
  await ok(h.call('POST', `${path}/otp/verify`, { username: 'dp_books_user', otp: S.GA_STANDIN_OTP }, 'acct'), 'the GST portal login');
  await ok(h.call('POST', `${path}/logins`, { system: 'irp', username: 'dp_books_user', password: 'Fictional#DpIrpPass2026' }, 'acct'), 'the IRP login');
  await ok(h.call('POST', `${path}/gstr1/2026-10/send`, { idempotency_key: 'k-person-gstr1-0001' }, 'acct'), 'the send');
  const view = await ok(h.call('GET', `${path}/vouchers/${first.voucher_id}/docs`, null, 'acct'), 'the docs view');
  await ok(h.call('POST', `${path}/vouchers/${first.voucher_id}/irn`, {
    idempotency_key: 'k-person-irn-0001',
    details: { buyer: { address: '9 Mill Lane (Demo)', place: 'Demo Village', pin: '160017' }, items: view.einvoice.items.map(() => ({ qty: 500 })) },
  }, 'acct'), 'the IRN');
  const was = await kept(DP);
  assert.deepEqual([was.requests.length, was.logins.length, was.einvoices.length], [5, 2, 1], 'non-vacuous: what the person made');
  const out = await seed(TODAY, DP);
  assert.equal(out.note, 'already there', JSON.stringify(out));
  assert.deepEqual([out.mode, out.made, out.skipped], ['test', [], []]);
  assert.deepEqual(await kept(DP), was, 'no second send of the month, no IRN asked again, nothing the person did changed');
});

test('the demo has a sales order, an invoice billed from it, and its pending', gate, async () => {
  // the arap demo makes it after its other entries (own invoicing, plan 2026-11-23 Task 23), in November: October's GSTR-1 and its invoice stay
  const order = await one(`SELECT id FROM ga_sales_orders WHERE book_id = $1 AND order_no = 'NW-DEMO-PO-140'`, [CI]);
  const lines = await rows('SELECT id FROM ga_sales_order_lines WHERE order_id = $1 ORDER BY id', [order.id]);
  const { gaOrderFiguresOf } = await import('./ga-sales-orders.js');
  const figures = [...(await gaOrderFiguresOf(h.db.q, lines.map(l => l.id))).values()];
  assert.equal(figures.length, 2);
  assert.ok(figures.every(f => f.billed_e3 > 0 && f.pending_e3 > 0), JSON.stringify(figures));
  const inv = await one(`SELECT v.voucher_date FROM ga_vouchers v WHERE v.id = (SELECT DISTINCT al.voucher_id FROM ga_arap_lines al
    JOIN ga_sales_order_lines ol ON ol.id = al.order_line_id WHERE ol.order_id = $1)`, [order.id]);
  assert.equal(inv.voucher_date.slice(0, 7), '2026-11');
});
