import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gaBootPg } from './ga-pg-harness.js';
import { plantDateStr } from './plant-calendar.js';
import { gaAddDaysText } from '../../client/src/lib/general-accounting/collab.js';

// Collaboration and access (S7a, design 2026-11-20 §8.7) against a real database: a grant's terms (a department scope, a last day, a
// title) and the last-admin rule they now share; comments, tasks, documents and history on a record, its version comparison; My
// work, the comment threads, the documents of a book; the department picker of Setup › Access; the hard stops of this slice's
// migration; every route's gate; and the demo. Opt-in, because it boots its own throwaway Postgres:
//   cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/ga-pg-collab.test.js
//
// One boot for the file: books CI and DP, the six logins of GA_TEST_USERS (md approver+admin on both, acct accountant on both, appr2
// approver on CI, viewer viewer on CI, dpOnly accountant on DP, plant nothing) and the three stakeholders (staff finance staff, auditor
// auditor, ca advisor titled "External CA", all on CI). The tests share the database and run in order. Every name and figure is
// invented; the PDF is docs/ga-samples' fictional invoice.
const ON = process.env.GA_PG === '1';
const gate = { skip: ON ? false : 'set GA_PG=1' };

let h;
let C;                                    // ga-collab.js, loaded after the boot
let CI, DP;                               // book ids
let RENT, FREIGHT, POSTAGE;               // CI ledgers
let DP_RENT, DP_FREIGHT;                  // DP ledgers
let DEPT, PRINTING, ADMIN, DP_DEPT, DP_PRINT;
let J1, JP, DPJ;                          // vouchers: acct's untagged CI journal, acct's CI journal tagged Printing, acct's DP journal
let YEAR;                                 // CI's 2026-27 year
const PDF = readFileSync(new URL('../../docs/ga-samples/demo-purchase-invoice.pdf', import.meta.url));
const b64 = buf => Buffer.from(buf).toString('base64');
const TODAY = plantDateStr();
const SOON = gaAddDaysText(TODAY, 30);

const call = (method, url, body = null, who = 'md') => h.call(method, url, body, who);
async function ok(p, status = 200) {
  const r = await p;
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
}
async function refused(p, status, code, field) {
  const r = await p;
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(r.body?.code, code, JSON.stringify(r.body));
  if (field) assert.equal(r.body.field, field, JSON.stringify(r.body));
  return r;
}
const counts = async () => h.db.one(`SELECT
  (SELECT COUNT(*)::int FROM ga_audit_log) AS audit, (SELECT COUNT(*)::int FROM ga_access) AS access,
  (SELECT COUNT(*)::int FROM ga_comments) AS comments, (SELECT COUNT(*)::int FROM ga_tasks) AS tasks,
  (SELECT COUNT(*)::int FROM ga_documents) AS documents, (SELECT COUNT(*)::int FROM ga_links) AS links,
  (SELECT COUNT(*)::int FROM ga_vouchers) AS vouchers, (SELECT COUNT(*)::int FROM notifications) AS bells`);
// A refusal that writes nothing at all.
async function refusedQuietly(p, status, code, field) {
  const before = await counts();
  await refused(p(), status, code, field);
  assert.deepEqual(await counts(), before, 'a refused request writes nothing');
}
const auditOf = (entity, id) => h.db.q(
  'SELECT action, user_name, reason, source, before, after FROM ga_audit_log WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, id]);
const grantOf = async (user, book) => (await ok(call('GET', '/general-accounting/access'))).grants.find(g => g.user_id === h.users[user].id && g.book_id === book);
const grant = (user, book, roles, extra = {}, who = 'md') =>
  call('POST', '/general-accounting/access', { user_id: h.users[user].id, book_id: book, roles, ...extra }, who);
const draft = async (book, lines, who = 'acct', narration = 'collab test') => (await ok(call('POST', '/general-accounting/vouchers', {
  book_id: book, voucher_type: 'journal', voucher_date: '2027-01-10', client_key: randomUUID(), narration, lines,
}, who))).voucher;
const lines = (debit, credit, paise, dims = undefined) => [
  { ledger_id: debit, debit_paise: paise, credit_paise: 0, ...(dims ? { dims } : {}) },
  { ledger_id: credit, debit_paise: 0, credit_paise: paise, ...(dims ? { dims } : {}) },
];
const panel = (entity, id, who = 'md') => call('GET', `/general-accounting/records/${entity}/${id}`, null, who);
const download = (id, who, query = '') => fetch(`${h.base}/general-accounting/documents/${id}/content${query}`, {
  headers: { authorization: `Bearer ${h.users[who].token}` },
});

before(async () => {
  if (!ON) return;
  h = await gaBootPg('collab', { stakeholders: true });
  C = await import('./ga-collab.js');
  ({ CI, DP } = Object.fromEntries((await h.db.q('SELECT id, code FROM ga_books')).map(b => [b.code, b.id])));
  const ledger = async (book, group, name) => {
    const groups = (await ok(call('GET', `/general-accounting/books/${book}/groups`))).groups;
    return (await ok(call('POST', '/general-accounting/ledgers', { book_id: book, group_id: groups.find(g => g.name === group).id, name }))).ledger.id;
  };
  RENT = await ledger(CI, 'Indirect Expenses', 'Rent');
  FREIGHT = await ledger(CI, 'Direct Expenses', 'Freight');
  POSTAGE = await ledger(CI, 'Indirect Expenses', 'Postage');
  DP_RENT = await ledger(DP, 'Indirect Expenses', 'Rent');
  DP_FREIGHT = await ledger(DP, 'Direct Expenses', 'Freight');
  // the departments (made in SQL: their screen is the Planning slice's)
  const dim = (book, code, name) => h.db.one(`INSERT INTO ga_dimensions (book_id, code, name, kind) VALUES ($1, $2, $3, 'department') RETURNING id`, [book, code, name]).then(r => r.id);
  const val = (book, dimension, code, name) => h.db.one(
    'INSERT INTO ga_dimension_values (book_id, dimension_id, code, name) VALUES ($1, $2, $3, $4) RETURNING id', [book, dimension, code, name]).then(r => r.id);
  DEPT = await dim(CI, 'DEPT', 'Department');
  PRINTING = await val(CI, DEPT, 'PRINTING', 'Printing');
  ADMIN = await val(CI, DEPT, 'ADMIN', 'Admin');
  DP_DEPT = await dim(DP, 'DEPT', 'Department');
  DP_PRINT = await val(DP, DP_DEPT, 'PRINTING', 'Printing');
  J1 = await draft(CI, lines(RENT, FREIGHT, 150000));
  JP = await draft(CI, lines(RENT, FREIGHT, 50000, { [DEPT]: PRINTING }), 'acct', 'printing journal');
  DPJ = await draft(DP, lines(DP_RENT, DP_FREIGHT, 1000));
  YEAR = (await h.db.one(`SELECT id FROM ga_years WHERE book_id = $1 AND label = '2026-27'`, [CI])).id;
});

after(async () => { await h?.close(); });

// ── Setup › Access: the terms of a grant ─────────────────────────────────────────────────────────────────────────────────────

test('a grant takes a department scope, a last day and a title; each is kept when left out; list, answer and log show them only when set', gate, async () => {
  const plant = h.users.plant.id;
  const made = await ok(grant('plant', CI, ['department_head'], { scope: { dimension_values: [PRINTING, PRINTING] }, expires_on: SOON, title: '  Printing   head ' }));
  const g = made.grant;
  assert.deepEqual(g, {
    id: g.id, user_id: plant, user_name: 'Test Plant Admin', email: 'plant@ga.test', book_id: CI, roles: ['department_head'], can_export: true,
    scope: { dimension_values: [PRINTING] }, expires_on: SOON, title: 'Printing head',
  });
  assert.deepEqual(await grantOf('plant', CI), g, 'the list says what the answer said');
  const row = await h.db.one('SELECT scope, expires_on, title FROM ga_access WHERE id = $1', [g.id]);
  assert.deepEqual(row, { scope: { dimension_values: [PRINTING] }, expires_on: SOON, title: 'Printing head' });
  // a grant with no terms reads exactly as it always has; the CA's title from setup shows
  assert.deepEqual(Object.keys(await grantOf('md', CI)).sort(), ['book_id', 'can_export', 'email', 'id', 'roles', 'user_id', 'user_name']);
  assert.equal((await grantOf('ca', CI)).title, 'External CA');

  // left out, each term is kept; the same again writes nothing
  const wider = (await ok(grant('plant', CI, ['viewer', 'department_head']))).grant;
  assert.deepEqual(wider, { ...g, roles: ['viewer', 'department_head'] });
  const before = await counts();
  assert.deepEqual((await ok(grant('plant', CI, ['viewer', 'department_head'], { scope: { dimension_values: [PRINTING] }, title: 'Printing head' }))).grant, wider);
  assert.deepEqual(await counts(), before, 'a repeat writes nothing');

  // the log says the terms where there are any
  const trail = await auditOf('access', g.id);
  assert.deepEqual(trail.map(r => [r.action, r.before?.title ?? null, r.after.title, r.after.scope ?? null, r.after.expires_on ?? null]), [
    ['grant', null, 'Printing head', { dimension_values: [PRINTING] }, SOON],
    ['grant', 'Printing head', 'Printing head', { dimension_values: [PRINTING] }, SOON],
  ]);

  // null (or a blank title) clears each, and the grant reads as one without terms again
  const plain = (await ok(grant('plant', CI, ['viewer'], { scope: null, expires_on: null, title: '  ' }))).grant;
  assert.deepEqual(Object.keys(plain).sort(), ['book_id', 'can_export', 'email', 'id', 'roles', 'user_id', 'user_name']);
  const last = (await auditOf('access', g.id)).at(-1);
  assert.deepEqual([last.before.title, last.after.title, last.after.scope, last.after.expires_on], ['Printing head', undefined, undefined, undefined]);

  // a term that cannot be is a 400 that names it, and writes nothing
  const PAST = gaAddDaysText(TODAY, -1);
  for (const [extra, field] of [
    [{ scope: [] }, 'scope'], [{ scope: 'PRINTING' }, 'scope'], [{ scope: { dimension_values: 'x' } }, 'scope'], [{ scope: { other: [1] } }, 'scope'],
    [{ scope: { dimension_values: [0] } }, 'scope'], [{ scope: { dimension_values: [DP_PRINT] } }, 'scope'], [{ scope: { dimension_values: [999999] } }, 'scope'],
    [{ expires_on: '2027-02-30' }, 'expires_on'], [{ expires_on: 20270101 }, 'expires_on'], [{ expires_on: PAST }, 'expires_on'],
    [{ title: 5 }, 'title'], [{ title: 'x'.repeat(61) }, 'title'], [{ title: 'a\u0001b' }, 'title'],
  ]) await refusedQuietly(() => grant('plant', CI, ['viewer'], extra), 400, 'GA_BAD_INPUT', field);

  // a grant whose last day has passed may still be edited without being asked to move it (its own day is not "being set")
  await h.db.q('UPDATE ga_access SET expires_on = $2 WHERE id = $1', [g.id, PAST]);
  const lapsed = (await ok(grant('plant', CI, ['viewer'], { title: 'Old access' }))).grant;
  assert.deepEqual([lapsed.expires_on, lapsed.title], [PAST, 'Old access']);
  // ...and it is no grant: the login no longer sees the book
  assert.deepEqual((await ok(call('GET', '/general-accounting/me', null, 'plant'))).books, []);

  // plant from here on: a department head of CI limited to Printing, until SOON
  const head = (await ok(grant('plant', CI, ['department_head'], { scope: { dimension_values: [PRINTING] }, expires_on: SOON, title: null }))).grant;
  assert.deepEqual([head.scope, head.expires_on, head.title], [{ dimension_values: [PRINTING] }, SOON, undefined]);
  assert.deepEqual((await ok(call('GET', '/general-accounting/me', null, 'plant'))).books.map(b => b.code), ['CI']);
  // and /me says what the grant is: limited to some departments, until SOON, with no title; the scope itself stays on the server
  const [onCi] = (await ok(call('GET', '/general-accounting/me', null, 'plant'))).books;
  assert.deepEqual([onCi.scoped, onCi.expires_on, onCi.title, Object.prototype.hasOwnProperty.call(onCi, 'scope')], [true, SOON, null, false]);
});

test('the last admin: a book keeps one admin for the whole book with no last day, and an owner is one', gate, async () => {
  const mdOnDp = await grantOf('md', DP);
  // alone on DP, md may not limit itself, nor give itself a last day
  await refusedQuietly(() => grant('md', DP, ['approver', 'admin'], { expires_on: SOON }), 409, 'GA_LAST_ADMIN');
  await refusedQuietly(() => grant('md', DP, ['approver', 'admin'], { scope: { dimension_values: [DP_PRINT] } }), 409, 'GA_LAST_ADMIN');
  const said = await refused(grant('md', DP, ['approver', 'admin'], { expires_on: SOON }), 409, 'GA_LAST_ADMIN');
  assert.match(said.body.error, /whole book and with no last day/);
  // an owner runs the book: with dpOnly an owner of DP, md may drop admin...
  assert.equal((await grant('dpOnly', DP, ['accountant', 'owner'])).status, 200);
  assert.equal((await grant('md', DP, ['approver'])).status, 200);
  // ...and the owner is then the last one, so it may not go, nor lapse (md no longer administers DP, so the grant is read from the table)
  const dpGrant = await h.db.one('SELECT id FROM ga_access WHERE user_id = $1 AND book_id = $2', [h.users.dpOnly.id, DP]);
  await refusedQuietly(() => call('DELETE', `/general-accounting/access/${dpGrant.id}`, null, 'dpOnly'), 409, 'GA_LAST_ADMIN');
  await refusedQuietly(() => grant('dpOnly', DP, ['accountant', 'owner'], { expires_on: SOON }, 'dpOnly'), 409, 'GA_LAST_ADMIN');
  // an admin with a last day is no admin for the count: md made one, the owner still may not go
  assert.equal((await grant('md', DP, ['approver', 'admin'], { expires_on: SOON }, 'dpOnly')).status, 200);
  await refusedQuietly(() => grant('dpOnly', DP, ['accountant'], {}, 'dpOnly'), 409, 'GA_LAST_ADMIN');
  // put it back: md an admin for good, dpOnly an accountant
  assert.equal((await grant('md', DP, ['approver', 'admin'], { expires_on: null }, 'dpOnly')).status, 200);
  assert.equal((await grant('dpOnly', DP, ['accountant'])).status, 200);
  assert.deepEqual((await grantOf('md', DP)).roles, mdOnDp.roles);
  assert.equal((await grantOf('md', DP)).expires_on, undefined);
});

test('the department picker: every dimension and value on the books the caller administers, and nothing for anyone else', gate, async () => {
  const sc = await ok(call('GET', '/general-accounting/access/scope-choices'));
  assert.deepEqual(sc.books.map(b => b.book_id), [CI, DP]);
  const dept = sc.books.find(b => b.book_id === CI).dimensions.find(d => d.id === DEPT);
  assert.deepEqual([dept.code, dept.name, dept.kind, dept.active], ['DEPT', 'Department', 'department', true]);
  assert.deepEqual(dept.values.map(v => [v.name, v.code, v.active]), [['Admin', 'ADMIN', true], ['Printing', 'PRINTING', true]]);
  assert.deepEqual(sc.books.find(b => b.book_id === DP).dimensions.map(d => d.values.map(v => v.id)), [[DP_PRINT]]);
  for (const who of ['acct', 'viewer', 'auditor', 'ca', 'plant']) await refused(call('GET', '/general-accounting/access/scope-choices', null, who), 403, 'GA_FORBIDDEN');
});

// ── A record's panel ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('the panel: the record, what this login may do on it, and who a task can be given to; a record it cannot see is not there', gate, async () => {
  const p = await ok(panel('voucher', J1.id));
  assert.deepEqual(p.record, { entity: 'voucher', id: J1.id, book_id: CI, label: `Journal draft #${J1.id}`, path: `/general-accounting/vouchers/${J1.id}`, locked: false });
  assert.deepEqual(p.can, { comment: true, download: true, upload: true, assign: true, reviewer: false, scoped: false });
  assert.deepEqual([p.comments, p.tasks, p.documents], [[], [], []]);
  assert.equal(p.today, TODAY);
  const ca = p.people.find(u => u.id === h.users.ca.id);
  assert.deepEqual([ca.name, ca.title, ca.roles, ca.limited], ['Test CA', 'External CA', ['advisor'], false]);
  assert.equal(p.people.find(u => u.id === h.users.plant.id)?.limited, true, 'the department head is listed, as limited');
  assert.equal(p.people.some(u => u.id === h.users.dpOnly.id), false, 'only people of this book');
  // the outside reviewers: they comment and download, and change nothing
  for (const who of ['auditor', 'ca']) {
    const theirs = await ok(panel('voucher', J1.id, who));
    assert.deepEqual(theirs.can, { comment: true, download: true, upload: false, assign: false, reviewer: true, scoped: false }, who);
    assert.deepEqual(theirs.people, [], `${who} gives no tasks, so is told of no one`);
  }
  // a voucher outside a limited grant's departments, a book the login holds nothing on, and anything that is no record: 404
  assert.equal((await ok(panel('voucher', JP.id, 'plant'))).can.scoped, true);
  for (const [url, who] of [
    [`/general-accounting/records/voucher/${J1.id}`, 'plant'], [`/general-accounting/records/voucher/${J1.id}`, 'dpOnly'],
    ['/general-accounting/records/voucher/999999', 'md'], ['/general-accounting/records/voucher/abc', 'md'], ['/general-accounting/records/voucher/0', 'md'],
    ['/general-accounting/records/nonsense/1', 'md'], ['/general-accounting/records/constructor/1', 'md'], ['/general-accounting/records/asset/1', 'md'],
    [`/general-accounting/records/ledger/${RENT}`, 'plant'],
  ]) await refused(call('GET', url, null, who), 404, 'GA_NOT_FOUND');
  // other kinds of record: a ledger opens its statement, a compliance item and a budget open My work over their panel
  assert.deepEqual((await ok(panel('ledger', RENT))).record, { entity: 'ledger', id: RENT, book_id: CI, label: 'Rent', path: `/general-accounting/reports/ledger?ledger=${RENT}`, locked: false });
  const item = (await h.db.one(`INSERT INTO ga_compliance_items (book_id, rule_key, kind, period_key, title, due_on, owner_user_id)
     VALUES ($1, 'IN.GST.RETURN.GSTR1', 'GSTR-1', '2027-01', 'GSTR-1 for January 2027 (Demo)', '2027-02-11', $2) RETURNING id`, [CI, h.users.acct.id])).id;
  assert.deepEqual((await ok(panel('compliance_item', item))).record.path, `/general-accounting/my-work?record=compliance_item:${item}`);
  const budget = (await h.db.one(`INSERT INTO ga_budgets (book_id, year_id, name) VALUES ($1, $2, 'Budget 2026-27 (Demo)') RETURNING id`, [CI, YEAR])).id;
  assert.equal((await ok(panel('budget', budget))).record.label, 'Budget 2026-27 (Demo)');
  await refused(panel('budget', budget, 'plant'), 404, 'GA_NOT_FOUND');
  await h.db.q(`INSERT INTO ga_budget_lines (book_id, budget_id, ledger_id, dims, month_no, amount) VALUES ($1, $2, $3, $4::jsonb, 1, 1000)`,
    [CI, budget, RENT, JSON.stringify({ [DEPT]: PRINTING })]);
  assert.equal((await ok(panel('budget', budget, 'plant'))).record.id, budget, 'a budget with a line of its department is the department head\'s to see');
});

test('comments: anyone who sees the record adds one, the same press twice is one comment, each is logged, and none is ever edited', gate, async () => {
  const url = `/general-accounting/records/voucher/${J1.id}/comments`;
  const c1 = (await ok(call('POST', url, { body: '  Please attach the vendor bill. (Demo)  ' }, 'ca'))).comment;
  assert.deepEqual([c1.body, c1.author, c1.author_id, c1.entity, c1.entity_id, c1.book_id, c1.repeated],
    ['Please attach the vendor bill. (Demo)', 'Test CA', h.users.ca.id, 'voucher', J1.id, CI, false]);
  const again = (await ok(call('POST', url, { body: 'Please attach the vendor bill. (Demo)' }, 'ca'))).comment;
  assert.deepEqual([again.id, again.repeated], [c1.id, true], 'a press sent twice is the same comment');
  assert.deepEqual(await auditOf('comment', c1.id), [{
    action: 'create', user_name: 'Test CA', reason: null, source: 'ui', before: null,
    after: { entity: 'voucher', entity_id: J1.id, record: `Journal draft #${J1.id}`, body: 'Please attach the vendor bill. (Demo)' },
  }]);
  const c2 = (await ok(call('POST', url, { body: 'Will do. (Demo)' }, 'viewer'))).comment;
  assert.deepEqual((await ok(panel('voucher', J1.id))).comments.map(c => c.id), [c1.id, c2.id], 'oldest first');
  for (const [body, field] of [[{ body: '' }, 'body'], [{ body: '   ' }, 'body'], [{ body: 5 }, 'body'], [{ body: 'x'.repeat(4001) }, 'body'], [{}, 'body']]) {
    await refusedQuietly(() => call('POST', url, body, 'acct'), 400, 'GA_BAD_INPUT', field);
  }
  await refusedQuietly(() => call('POST', url, [], 'acct'), 400, 'GA_BAD_INPUT');
  await refusedQuietly(() => call('POST', url, { body: 'hello' }, 'dpOnly'), 404, 'GA_NOT_FOUND');
  await refusedQuietly(() => call('POST', url, { body: 'hello' }, 'plant'), 404, 'GA_NOT_FOUND');
  await assert.rejects(h.db.q('UPDATE ga_comments SET body = $2 WHERE id = $1', [c1.id, 'changed']), e => e.detail === 'GA_COMMENT_APPEND_ONLY');
  // a limited grant comments on what it may see
  assert.equal((await ok(call('POST', `/general-accounting/records/voucher/${JP.id}/comments`, { body: 'Printing checked this. (Demo)' }, 'plant'))).comment.author, 'Test Plant Admin');
});

test('tasks: given to someone of the book, who is told; done by them, cancelled with a reason by the giver; each step logged', gate, async () => {
  const acct = h.users.acct.id;
  const given = await ok(call('POST', '/general-accounting/tasks', {
    entity: 'voucher', entity_id: J1.id, title: ' Attach the vendor bill (Demo) ', details: 'The CA asked for it.', assignee_id: acct, due_on: gaAddDaysText(TODAY, 3),
  }));
  const t = given.task;
  assert.deepEqual(given.warnings, []);
  assert.deepEqual([t.title, t.assignee_id, t.assignee, t.status, t.entity, t.entity_id, t.book_id, t.created_by],
    ['Attach the vendor bill (Demo)', acct, 'Test Accountant', 'open', 'voucher', J1.id, CI, 'Test MD']);
  const bell = () => h.db.one(`SELECT kind, title, body, link, read_at FROM notifications WHERE user_id = $1 AND ref_table = 'ga_tasks' AND ref_id = $2`, [acct, t.id]);
  const rung = await bell();
  assert.deepEqual([rung.kind, rung.title, rung.body, rung.link, rung.read_at],
    ['ga_task', 'General Accounting task for you', 'Attach the vendor bill (Demo) — Test MD', `/general-accounting/my-work?task=${t.id}`, null]);
  const p = await ok(panel('voucher', J1.id, 'acct'));
  assert.deepEqual(p.tasks.map(x => [x.id, x.can]), [[t.id, { done: true, cancel: false }]]);

  // who may give one, to whom, and what a task needs
  await refusedQuietly(() => call('POST', '/general-accounting/tasks', { entity: 'voucher', entity_id: J1.id, title: 'x', assignee_id: acct }, 'auditor'), 403, 'GA_FORBIDDEN');
  await refusedQuietly(() => call('POST', '/general-accounting/tasks', { entity: 'voucher', entity_id: J1.id, title: 'x', assignee_id: acct }, 'ca'), 403, 'GA_FORBIDDEN');
  for (const [body, status, code, field] of [
    [{ entity: 'voucher', entity_id: J1.id, title: 'x', assignee_id: h.users.dpOnly.id }, 400, 'GA_BAD_INPUT', 'assignee_id'],
    [{ entity: 'voucher', entity_id: J1.id, title: 'x' }, 400, 'GA_BAD_INPUT', 'assignee_id'],
    [{ entity: 'voucher', entity_id: J1.id, title: '  ', assignee_id: acct }, 400, 'GA_BAD_INPUT', 'title'],
    [{ entity: 'voucher', entity_id: J1.id, title: 'x'.repeat(201), assignee_id: acct }, 400, 'GA_BAD_INPUT', 'title'],
    [{ entity: 'voucher', entity_id: J1.id, title: 'x', assignee_id: acct, due_on: '2027-13-01' }, 400, 'GA_BAD_DATE', 'due_on'],
    [{ book_id: 'CI', title: 'x', assignee_id: acct }, 400, 'GA_BAD_INPUT', 'book_id'],
    [{ entity: 'voucher', entity_id: 999999, title: 'x', assignee_id: acct }, 404, 'GA_NOT_FOUND', null],
  ]) await refusedQuietly(() => call('POST', '/general-accounting/tasks', body), status, code, field ?? undefined);

  // a task for someone whose departments do not take in the record says so, and is given
  const outside = await ok(call('POST', '/general-accounting/tasks', { entity: 'voucher', entity_id: J1.id, title: 'Look at this (Demo)', assignee_id: h.users.plant.id }));
  assert.match(outside.warnings[0], /limited to some departments, and this voucher is outside them/);
  assert.deepEqual((await ok(call('POST', '/general-accounting/tasks', { entity: 'voucher', entity_id: JP.id, title: 'And this (Demo)', assignee_id: h.users.plant.id }))).warnings, []);

  // done, by the person it is for: the bell is answered; a second done is refused
  const done = (await ok(call('POST', `/general-accounting/tasks/${t.id}/done`, { note: 'Attached. (Demo)' }, 'acct'))).task;
  assert.deepEqual([done.status, done.closed_by, done.closed_by_id], ['done', 'Test Accountant', acct]);
  assert.notEqual((await bell()).read_at, null, 'the bell is answered');
  await refusedQuietly(() => call('POST', `/general-accounting/tasks/${t.id}/done`, {}, 'acct'), 409, 'GA_BAD_TRANSITION');
  assert.deepEqual((await auditOf('task', t.id)).map(r => [r.action, r.user_name, r.reason, r.after.status]),
    [['create', 'Test MD', null, 'open'], ['done', 'Test Accountant', 'Attached. (Demo)', 'done']]);

  // cancelled: not by the person it is for, not without a reason, by the person who gave it
  const t2 = (await ok(call('POST', '/general-accounting/tasks', { entity: 'voucher', entity_id: J1.id, title: 'Second task (Demo)', assignee_id: acct }))).task;
  await refusedQuietly(() => call('POST', `/general-accounting/tasks/${t2.id}/cancel`, { reason: 'No.' }, 'acct'), 403, 'GA_FORBIDDEN');
  await refusedQuietly(() => call('POST', `/general-accounting/tasks/${t2.id}/cancel`, {}, 'md'), 400, 'GA_REASON_REQUIRED');
  await refusedQuietly(() => call('POST', `/general-accounting/tasks/${t2.id}/done`, {}, 'staff'), 403, 'GA_FORBIDDEN');
  await refusedQuietly(() => call('POST', `/general-accounting/tasks/${t2.id}/done`, {}, 'dpOnly'), 404, 'GA_NOT_FOUND');
  assert.equal((await ok(call('POST', `/general-accounting/tasks/${t2.id}/cancel`, { reason: 'Not needed now (Demo)' }))).task.status, 'cancelled');
  assert.deepEqual((await auditOf('task', t2.id)).map(r => [r.action, r.reason]), [['create', null], ['cancel', 'Not needed now (Demo)']]);
  // a task about no record, on a book, for finance staff; the accountant gives it to themself and hears nothing
  const free = (await ok(call('POST', '/general-accounting/tasks', { book_id: CI, title: 'Count the petty cash (Demo)', assignee_id: h.users.staff.id }, 'acct'))).task;
  assert.deepEqual([free.entity, free.entity_id, free.assignee], [null, null, 'Test Finance Staff']);
  const self = (await ok(call('POST', '/general-accounting/tasks', { book_id: CI, title: 'Note to self (Demo)', assignee_id: acct }, 'acct'))).task;
  assert.equal((await h.db.q(`SELECT 1 FROM notifications WHERE ref_table = 'ga_tasks' AND ref_id = $1`, [self.id])).length, 0);
});

test('documents: a file kept once per book, attached to records, downloaded by anyone who sees them, never by the outside reviewers uploaded', gate, async () => {
  const sha = createHash('sha256').update(PDF).digest('hex');
  const up = await ok(call('POST', '/general-accounting/documents', {
    entity: 'voucher', entity_id: J1.id, file_name: 'C:\\fakepath\\demo-purchase-invoice.pdf', kind: 'bill', content_base64: b64(PDF), notes: 'Sample (Demo)',
  }, 'acct'));
  const d = up.document;
  assert.deepEqual([d.file_name, d.mime, d.size_bytes, d.sha256, d.status, d.kind, d.uploaded_by, up.existing, up.link.already, up.warnings],
    ['demo-purchase-invoice.pdf', 'application/pdf', PDF.length, sha, 'reviewed', 'bill', 'Test Accountant', false, false, []]);
  assert.deepEqual((await auditOf('document', d.id)).map(r => [r.action, r.after.entity ?? null, r.after.sha256 ?? null]),
    [['upload', null, sha], ['link', 'voucher', null]]);
  // the same file again: the same copy, already attached; to another record: the same copy, attached there too
  const again = await ok(call('POST', '/general-accounting/documents', { entity: 'voucher', entity_id: J1.id, file_name: 'copy.pdf', content_base64: b64(PDF) }, 'md'));
  assert.deepEqual([again.document.id, again.existing, again.link.already], [d.id, true, true]);
  assert.match(again.warnings[0], /already in the books as demo-purchase-invoice\.pdf, uploaded by Test Accountant/);
  const onJP = await ok(call('POST', '/general-accounting/documents', { entity: 'voucher', entity_id: JP.id, file_name: 'x.pdf', content_base64: b64(PDF) }, 'acct'));
  assert.deepEqual([onJP.document.id, onJP.link.already], [d.id, false]);
  assert.equal((await h.db.one('SELECT COUNT(*)::int AS n FROM ga_documents WHERE sha256 = $1', [sha])).n, 1, 'kept once');
  const listed = (await ok(panel('voucher', J1.id, 'acct'))).documents;
  assert.deepEqual(listed.map(x => [x.id, x.link_id, x.can_unlink]), [[d.id, up.link.id, true]]);
  assert.equal((await ok(panel('voucher', J1.id, 'staff'))).documents[0].can_unlink, false, 'nobody else\'s to take off');

  // the outside reviewers upload nothing; a file that is not what it says, or nothing, or too much, is refused
  for (const who of ['auditor', 'ca']) {
    await refusedQuietly(() => call('POST', '/general-accounting/documents', { entity: 'voucher', entity_id: J1.id, file_name: 'n.pdf', content_base64: b64(PDF) }, who), 403, 'GA_FORBIDDEN');
  }
  const send = extra => call('POST', '/general-accounting/documents', { entity: 'voucher', entity_id: J1.id, file_name: 'f.pdf', content_base64: b64(PDF), ...extra }, 'acct');
  for (const [extra, field] of [
    [{ file_name: 'page.html' }, 'file_name'], [{ file_name: 'logo.svg' }, 'file_name'], [{ file_name: 'noext' }, 'file_name'], [{ file_name: '' }, 'file_name'],
    [{ file_name: 'pic.png', content_base64: b64(Buffer.from('not a picture at all')) }, 'file_name'],
    [{ file_name: 'doc.pdf', content_base64: b64(Buffer.from('plain text, not a PDF')) }, 'file_name'],
    [{ content_base64: '' }, 'content_base64'], [{ content_base64: '###' }, 'content_base64'], [{ content_base64: 12 }, 'content_base64'],
    [{ kind: 'nonsense' }, 'kind'],
    [{ content_base64: b64(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(15728640)])) }, 'content_base64'],
  ]) await refusedQuietly(() => send(extra), 400, 'GA_BAD_INPUT', field);
  // a picture under the wrong extension is served as what it is; a CSV as a CSV
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4d30000000049454e44ae426082', 'hex');
  assert.equal((await ok(send({ file_name: 'scan.jpg', content_base64: b64(png) }))).document.mime, 'image/png');
  assert.equal((await ok(send({ file_name: 'rows.csv', content_base64: b64(Buffer.from('a,b\n1,2\n')) }))).document.mime, 'text/csv');

  // downloads: a PDF is shown in the page, ?download=1 is an attachment and is logged; an outside reviewer downloads
  const shown = await download(d.id, 'auditor');
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get('content-type'), 'application/pdf');
  assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
  assert.match(shown.headers.get('content-disposition'), /^inline; filename="demo-purchase-invoice\.pdf"/);
  assert.ok(Buffer.from(await shown.arrayBuffer()).equals(PDF), 'the bytes as they were uploaded');
  assert.equal((await auditOf('document', d.id)).filter(r => r.action === 'download').length, 0, 'a look in the page is not logged');
  const taken = await download(d.id, 'ca', '?download=1');
  assert.equal(taken.status, 200);
  assert.match(taken.headers.get('content-disposition'), /^attachment; /);
  assert.deepEqual((await auditOf('document', d.id)).filter(r => r.action === 'download').map(r => r.user_name), ['Test CA']);
  const csv = (await h.db.one(`SELECT id FROM ga_documents WHERE mime = 'text/csv' ORDER BY id DESC LIMIT 1`)).id;
  assert.match((await download(csv, 'viewer')).headers.get('content-disposition'), /^attachment; /, 'what no page shows is always a download');
  assert.equal((await download(d.id, 'plant')).status, 200, 'attached to a voucher of its department');
  assert.equal((await download(d.id, 'dpOnly')).status, 404);

  // attaching what is there already: within its book only, by someone who may change things
  await refusedQuietly(() => call('POST', `/general-accounting/documents/${d.id}/links`, { entity: 'voucher', entity_id: DPJ.id }), 409, 'GA_WRONG_BOOK');
  await refusedQuietly(() => call('POST', `/general-accounting/documents/${d.id}/links`, { entity: 'ledger', entity_id: RENT }, 'auditor'), 403, 'GA_FORBIDDEN');
  const onLedger = await ok(call('POST', `/general-accounting/documents/${d.id}/links`, { entity: 'ledger', entity_id: RENT }, 'acct'));
  assert.deepEqual([onLedger.link.entity, onLedger.link.entity_id, onLedger.link.already], ['ledger', RENT, false]);
});

test('taking a document off: with a reason, by whoever put it there, never by a reviewer, never from a posted voucher (the database holds that too)', gate, async () => {
  const d = (await h.db.one(`SELECT id FROM ga_documents WHERE file_name = 'demo-purchase-invoice.pdf'`)).id;
  const linkOf = async (entity, id) => (await h.db.one('SELECT id FROM ga_links WHERE document_id = $1 AND entity = $2 AND entity_id = $3', [d, entity, id])).id;
  const onRent = await linkOf('ledger', RENT);
  const off = (link, body, who) => call('DELETE', `/general-accounting/documents/${d}/links/${link}`, body, who);
  await refusedQuietly(() => off(onRent, { reason: 'x' }, 'auditor'), 403, 'GA_FORBIDDEN');
  await refusedQuietly(() => off(onRent, { reason: 'x' }, 'staff'), 403, 'GA_FORBIDDEN');
  await refusedQuietly(() => off(onRent, {}, 'acct'), 400, 'GA_REASON_REQUIRED');
  await refusedQuietly(() => off(onRent, { reason: 'x' }, 'dpOnly'), 404, 'GA_NOT_FOUND');
  await refusedQuietly(() => call('DELETE', `/general-accounting/documents/${d}/links/999999`, { reason: 'x' }, 'acct'), 404, 'GA_NOT_FOUND');
  assert.deepEqual(await ok(off(onRent, { reason: 'Not this ledger (Demo)' }, 'acct')), { ok: true });
  const unlinked = (await auditOf('document', d)).at(-1);
  assert.deepEqual([unlinked.action, unlinked.reason, unlinked.before.entity, unlinked.before.entity_id], ['unlink', 'Not this ledger (Demo)', 'ledger', RENT]);
  assert.ok(await h.db.one('SELECT id FROM ga_documents WHERE id = $1', [d]), 'the document stays in the books');

  // JP posts (a journal waits for an Approver): what is attached to it stays with it
  assert.equal((await ok(call('POST', `/general-accounting/vouchers/${JP.id}/submit`, null, 'acct'))).voucher.status, 'submitted');
  assert.equal((await ok(call('POST', `/general-accounting/vouchers/${JP.id}/approve`, null, 'md'))).voucher.status, 'posted');
  const onJP = await linkOf('voucher', JP.id);
  assert.equal((await ok(panel('voucher', JP.id))).record.locked, true);
  assert.equal((await ok(panel('voucher', JP.id))).documents.find(x => x.id === d).can_unlink, false);
  await refusedQuietly(() => off(onJP, { reason: 'x' }, 'md'), 409, 'GA_POSTED_IMMUTABLE');
  await assert.rejects(h.db.q('DELETE FROM ga_links WHERE id = $1', [onJP]), e => e.detail === 'GA_POSTED_IMMUTABLE');
  await assert.rejects(h.db.q('UPDATE ga_links SET entity_id = $2 WHERE id = $1', [await linkOf('voucher', J1.id), JP.id]), e => e.detail === 'GA_LINK_MOVE');
  // and a kept file is never replaced; what is about it may change
  await assert.rejects(h.db.q(`UPDATE ga_documents SET content = '\\x00'::bytea WHERE id = $1`, [d]), e => e.detail === 'GA_DOCUMENT_FIXED');
  await assert.rejects(h.db.q(`UPDATE ga_documents SET sha256 = repeat('0', 64) WHERE id = $1`, [d]), e => e.detail === 'GA_DOCUMENT_FIXED');
  await h.db.q(`UPDATE ga_documents SET notes = 'Sample (Demo), checked' WHERE id = $1`, [d]);
});

// ── History: the edit log, version by version ──────────────────────────────────────────────────────────────────────────────

test('history: the record\'s own audit rows, approvals among them, each opened as a field-by-field comparison, or two versions side by side', gate, async () => {
  const put = await ok(call('PUT', `/general-accounting/vouchers/${J1.id}`, {
    voucher_date: '2027-01-10', narration: 'collab test, corrected',
    lines: [{ ledger_id: RENT, debit_paise: 200000, credit_paise: 0 }, { ledger_id: POSTAGE, debit_paise: 0, credit_paise: 200000 }],
  }, 'acct'));
  assert.equal(put.voucher.total_paise, 200000);
  assert.equal((await ok(call('POST', `/general-accounting/vouchers/${J1.id}/submit`, null, 'acct'))).voucher.status, 'submitted');
  assert.equal((await ok(call('POST', `/general-accounting/vouchers/${J1.id}/approve`, null, 'appr2'))).voucher.status, 'posted');

  const hist = await ok(call('GET', `/general-accounting/records/voucher/${J1.id}/history`, null, 'auditor'));
  assert.deepEqual(hist.rows.map(r => [r.action, r.user_name, r.source, r.has_before, r.has_after]), [
    ['create', 'Test Accountant', 'ui', false, true], ['edit', 'Test Accountant', 'ui', true, true], ['submit', 'Test Accountant', 'ui', true, true],
    ['approve', 'Test Second Approver', 'ui', false, false], ['post', 'Test Second Approver', 'ui', true, true],
  ]);
  assert.deepEqual(hist.record.id, J1.id);
  const at = action => hist.rows.find(r => r.action === action).id;
  const compare = (id, query = '', who = 'auditor') => call('GET', `/general-accounting/records/voucher/${J1.id}/history/${id}${query}`, null, who);

  // the edit, field by field: the narration, the amounts in paise, the ledger with its name
  const edit = await ok(compare(at('edit')));
  const by = path => edit.changes.find(c => c.path === path);
  assert.deepEqual([by('narration').kind, by('narration').before, by('narration').after, by('narration').label], ['changed', 'collab test', 'collab test, corrected', 'Narration']);
  assert.deepEqual([by('lines[1].debit_paise').before, by('lines[1].debit_paise').after, by('lines[1].debit_paise').value_type, by('lines[1].debit_paise').label],
    [150000, 200000, 'money', 'Line 1 · Debit']);
  assert.deepEqual([by('lines[2].ledger_id').before, by('lines[2].ledger_id').after, by('lines[2].ledger_id').value_type], [FREIGHT, POSTAGE, 'ledger']);
  assert.deepEqual(edit.names.ledgers, { [FREIGHT]: 'Freight', [POSTAGE]: 'Postage' });
  assert.ok(by('total_paise'), 'the total moved with the lines');
  assert.equal(edit.changes.some(c => c.path === 'updated_at'), false, 'the save stamp is no change of the record');
  assert.deepEqual([edit.row.action, edit.against, edit.truncated], ['edit', null, false]);

  // the first version: everything in it is new; the approval kept no record, so it compares to nothing
  const created = await ok(compare(at('create')));
  assert.ok(created.changes.length > 5 && created.changes.every(c => c.kind === 'added'));
  assert.deepEqual((await ok(compare(at('approve')))).changes, []);
  // two versions side by side, asked either way round: the older first
  const sideBySide = await ok(compare(at('post'), `?against=${at('create')}`));
  const flipped = await ok(compare(at('create'), `?against=${at('post')}`));
  assert.deepEqual(flipped, sideBySide);
  assert.deepEqual([sideBySide.row.action, sideBySide.against.action], ['post', 'create']);
  const status = sideBySide.changes.find(c => c.path === 'status');
  assert.deepEqual([status.before, status.after], ['draft', 'posted']);
  assert.equal(sideBySide.changes.find(c => c.path === 'number').kind, 'added');
  // a row of another record is not this record's; a version that cannot be one is said
  const other = (await h.db.one(`SELECT id FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 ORDER BY id LIMIT 1`, [JP.id])).id;
  await refused(compare(other), 404, 'GA_NOT_FOUND');
  await refused(compare(at('edit'), `?against=${other}`), 404, 'GA_NOT_FOUND');
  await refused(compare(at('edit'), '?against=abc'), 400, 'GA_BAD_INPUT', 'against');
  await refused(compare('abc'), 404, 'GA_NOT_FOUND');
  await refused(compare(at('edit'), '', 'plant'), 404, 'GA_NOT_FOUND');
  // a grant's history compares too: the terms given to plant, by what they were before
  const head = await grantOf('plant', CI);
  const lastGrant = (await h.db.one(`SELECT id FROM ga_audit_log WHERE entity = 'access' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [head.id])).id;
  const changed = await C.gaHistoryCompare({ entity: 'access', id: head.id, bookId: CI, label: 'plant', path: '', locked: false }, lastGrant);
  assert.ok(changed.changes.some(c => c.path === 'scope.dimension_values' && c.value_type === 'dimension_values'), JSON.stringify(changed.changes));
  assert.deepEqual(changed.names.dimension_values, { [PRINTING]: 'Printing' });
});

// ── My work, the threads, the documents of a book ──────────────────────────────────────────────────────────────────────────

test('My work: tasks for me and by me, approvals waiting for me, my drafts sent back, my compliance items, comments on what I made or said', gate, async () => {
  const acct = h.users.acct.id;
  const sentBack = await draft(CI, lines(RENT, FREIGHT, 7000), 'acct', 'to be sent back');
  await ok(call('POST', `/general-accounting/vouchers/${sentBack.id}/submit`, null, 'acct'));
  await ok(call('POST', `/general-accounting/vouchers/${sentBack.id}/reject`, { reason: 'Wrong month (Demo)' }, 'md'));
  const waiting = await draft(CI, lines(RENT, FREIGHT, 9000), 'acct', 'waiting for md');
  await ok(call('POST', `/general-accounting/vouchers/${waiting.id}/submit`, null, 'acct'));

  const mine = await ok(call('GET', '/general-accounting/my-work', null, 'acct'));
  assert.deepEqual(mine.me, { id: acct, name: 'Test Accountant' });
  assert.equal(mine.today, TODAY);
  assert.deepEqual(mine.books.map(b => [b.code, b.title, b.limited, b.reviewer]), [['CI', null, false, false], ['DP', null, false, false]]);
  assert.deepEqual(mine.tasks.map(t => t.title), ['Note to self (Demo)'], 'the open tasks given to me (the bill task is done)');
  assert.deepEqual(mine.assigned.map(t => t.title), ['Count the petty cash (Demo)'], 'the open tasks I gave others');
  assert.deepEqual(mine.approvals, [], 'an accountant approves nothing');
  assert.deepEqual(mine.rejected.map(v => [v.id, v.last_reject_reason, v.last_rejected_by, v.total_paise]), [[sentBack.id, 'Wrong month (Demo)', 'Test MD', 7000]]);
  assert.deepEqual(mine.compliance.map(c => [c.kind, c.title]), [['GSTR-1', 'GSTR-1 for January 2027 (Demo)']]);
  const fromCa = mine.comments.find(c => c.author === 'Test CA');
  assert.ok(fromCa, 'the CA\'s comment on the voucher I made');
  const j1Number = (await h.db.one('SELECT number FROM ga_vouchers WHERE id = $1', [J1.id])).number;
  assert.deepEqual([fromCa.record.label, fromCa.record.path, fromCa.record.visible], [j1Number, `/general-accounting/vouchers/${J1.id}`, true]);
  assert.equal(mine.comments.some(c => c.author_id === acct), false, 'never my own');

  const md = await ok(call('GET', '/general-accounting/my-work', null, 'md'));
  assert.deepEqual(md.approvals.map(v => [v.id, v.created_by, v.total_paise]), [[waiting.id, 'Test Accountant', 9000]]);
  const theCa = await ok(call('GET', '/general-accounting/my-work', null, 'ca'));
  assert.deepEqual(theCa.books.map(b => [b.code, b.title, b.reviewer]), [['CI', 'External CA', true]]);
  assert.ok(theCa.comments.some(c => c.author === 'Test Viewer'), 'an answer on a record the CA commented on');
  // a limited grant: its tasks (the one outside its departments shows no record), nothing to approve
  const head = await ok(call('GET', '/general-accounting/my-work', null, 'plant'));
  assert.deepEqual(head.books.map(b => [b.code, b.limited]), [['CI', true]]);
  const outside = head.tasks.find(t => t.title === 'Look at this (Demo)');
  assert.deepEqual(outside.record, { entity: 'voucher', id: J1.id, visible: false });
  assert.equal(head.tasks.find(t => t.title === 'And this (Demo)').record.visible, true);
  assert.deepEqual(head.approvals, []);
});

test('the threads and the documents of a book: what the outside CA reads, a limited grant within its departments', gate, async () => {
  const threads = (await ok(call('GET', `/general-accounting/threads?book=${CI}`, null, 'ca'))).threads;
  const j1 = threads.find(t => t.entity === 'voucher' && t.entity_id === J1.id);
  assert.deepEqual([j1.comments, j1.people, j1.last_author, j1.mine, j1.record.visible], [2, 2, 'Test Viewer', true, true]);
  assert.ok(threads.some(t => t.entity_id === JP.id));
  const theirs = (await ok(call('GET', `/general-accounting/threads?book=${CI}`, null, 'plant'))).threads;
  assert.deepEqual(theirs.map(t => t.entity_id), [JP.id], 'a limited grant reads its departments\' threads');
  await refused(call('GET', '/general-accounting/threads', null, 'ca'), 400, 'GA_BAD_INPUT', 'book');
  await refused(call('GET', `/general-accounting/threads?book=${CI}`, null, 'dpOnly'), 403, 'GA_FORBIDDEN');

  const docs = (await ok(call('GET', `/general-accounting/documents?book=${CI}`, null, 'ca'))).documents;
  const invoice = docs.find(x => x.file_name === 'demo-purchase-invoice.pdf');
  assert.deepEqual(invoice.records.map(r => [r.entity, r.id]).sort(), [['voucher', J1.id], ['voucher', JP.id]].sort());
  assert.equal(invoice.content, undefined, 'never the file in a list');
  assert.deepEqual((await ok(call('GET', `/general-accounting/documents?book=${CI}&q=purchase`, null, 'ca'))).documents.map(x => x.id), [invoice.id]);
  const forHead = (await ok(call('GET', `/general-accounting/documents?book=${CI}`, null, 'plant'))).documents;
  assert.deepEqual(forHead.map(x => x.id), [invoice.id], 'only what is attached to its departments\' vouchers');
  assert.deepEqual(forHead[0].records.map(r => r.id), [JP.id], 'and only the records it may open');
  const one = await ok(call('GET', `/general-accounting/documents/${invoice.id}`, null, 'ca'));
  assert.deepEqual([one.record.entity, one.document.id, one.document.records.length], ['document', invoice.id, 2]);
  await refused(call('GET', '/general-accounting/documents', null, 'ca'), 400, 'GA_BAD_INPUT', 'book');
});

// ── Every route's gate ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('every route of this router refuses a login with nothing on the book it names: 403 or 404, never an answer', gate, async () => {
  const { default: router } = await import('./routes/ga-collab.js');
  const routes = router.stack.filter(l => l.route).flatMap(l => Object.keys(l.route.methods).map(m => ({ method: m.toUpperCase(), path: l.route.path })));
  assert.equal(routes.length, 16, 'the routes there are');
  const task = (await h.db.one(`SELECT id FROM ga_tasks WHERE book_id = $1 AND status = 'open' ORDER BY id LIMIT 1`, [CI])).id;
  const doc = (await h.db.one(`SELECT id FROM ga_documents WHERE file_name = 'demo-purchase-invoice.pdf'`)).id;
  const link = (await h.db.one('SELECT id FROM ga_links WHERE document_id = $1 ORDER BY id LIMIT 1', [doc])).id;
  const audit = (await h.db.one(`SELECT id FROM ga_audit_log WHERE entity = 'voucher' AND entity_id = $1 ORDER BY id LIMIT 1`, [J1.id])).id;
  const fill = path => path
    .replace(':entity', 'voucher').replace(':auditId', String(audit)).replace(':linkId', String(link))
    .replace(':id', String(path.startsWith('/general-accounting/tasks') ? task : path.startsWith('/general-accounting/documents') ? doc : J1.id));
  const body = { book_id: CI, entity: 'voucher', entity_id: J1.id, body: 'x', title: 'x', assignee_id: h.users.acct.id, reason: 'x',
    file_name: 'f.pdf', content_base64: b64(PDF) };
  const bad = [];
  // dpOnly holds DP only: every CI row is nothing to it. My work answers every login with a grant (dpOnly's is DP's), so a login
  // with none is asked it, at the end of this file.
  for (const r of routes.filter(x => x.path !== '/general-accounting/my-work')) {
    const res = await call(r.method, `${fill(r.path)}?book=${CI}`, r.method === 'GET' ? null : body, 'dpOnly');
    if (![403, 404].includes(res.status) || !['GA_FORBIDDEN', 'GA_NOT_FOUND'].includes(res.body?.code)) bad.push(`${r.method} ${r.path} → ${res.status} ${res.body?.code}`);
  }
  assert.deepEqual(bad, []);
  // and the control: md gets past every GET gate at the very same addresses
  for (const r of routes.filter(x => x.method === 'GET')) {
    const res = await call('GET', `${fill(r.path)}?book=${CI}`, null, 'md');
    assert.equal(res.status, 200, `${r.path}: ${JSON.stringify(res.body)}`);
  }
});

// ── The demo, and the migration replayed ───────────────────────────────────────────────────────────────────────────────────

test('the demo: a purchase bill draft matching the sample invoice, the PDF attached, the CA\'s comment and the answer, a task for the accountant; twice is once', gate, async () => {
  const actors = {
    md: { id: h.users.md.id, name: 'Test MD' }, acct: { id: h.users.acct.id, name: 'Test Accountant' }, ca: { id: h.users.ca.id, name: 'Test CA' },
  };
  const first = await h.db.tx((qc, oc) => C.gaSeedCollabDemo(qc, oc, { bookId: CI, actors }));
  const before = await counts();
  const second = await h.db.tx((qc, oc) => C.gaSeedCollabDemo(qc, oc, { bookId: CI, actors }));
  assert.deepEqual(second, first, 'a second run finds what the first made');
  assert.deepEqual(await counts(), before, 'and makes nothing');
  const v = await h.db.one('SELECT voucher_type, status, total, reference, created_by FROM ga_vouchers WHERE id = $1', [first.voucher_id]);
  assert.deepEqual([v.voucher_type, v.status, v.total, v.reference, v.created_by], ['purchase', 'draft', 147500, 'GBP/26-27/0415', 'Test Accountant']);
  const taxes = await h.db.q('SELECT tax_kind, igst, taxable_value, hsn_sac FROM ga_voucher_taxes WHERE voucher_id = $1', [first.voucher_id]);
  assert.deepEqual(taxes, [{ tax_kind: 'gst', igst: 22500, taxable_value: 125000, hsn_sac: '4810' }]);
  const seen = await ok(panel('voucher', first.voucher_id, 'ca'));
  assert.deepEqual(seen.documents.map(d => [d.id, d.file_name, d.kind]), [[first.document_id, 'demo-purchase-invoice.pdf', 'bill']]);
  assert.deepEqual(seen.comments.map(c => c.author), ['Test CA', 'Test Accountant']);
  assert.deepEqual(seen.tasks.map(t => [t.id, t.assignee, t.created_by, t.status]), [[first.task_id, 'Test Accountant', 'Test MD', 'open']]);
  assert.ok(await h.db.one(`SELECT 1 FROM notifications WHERE kind = 'ga_task' AND ref_id = $1 AND user_id = $2`, [first.task_id, h.users.acct.id]));
  assert.equal((await auditOf('voucher', first.voucher_id))[0].action, 'create');
});

test('the migration replays cleanly: its guards and indexes are there once each', gate, async () => {
  await h.db.init();
  const triggers = await h.db.q(`SELECT c.relname AS tbl, t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE NOT t.tgisinternal AND t.tgname IN ('ga_link_guard', 'ga_document_guard') ORDER BY 1`);
  assert.deepEqual(triggers, [{ tbl: 'ga_documents', name: 'ga_document_guard' }, { tbl: 'ga_links', name: 'ga_link_guard' }]);
  const idx = (await h.db.q(`SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_ga_comments_author', 'idx_ga_comments_book_record',
     'idx_ga_tasks_created_by', 'idx_ga_documents_book_uploaded', 'idx_ga_collab_compliance_owner') ORDER BY 1`)).map(r => r.indexname);
  assert.equal(idx.length, 5);
  // a login with no grant anywhere is told nothing of My work
  const plantGrant = await grantOf('plant', CI);
  assert.equal((await call('DELETE', `/general-accounting/access/${plantGrant.id}`)).status, 200);
  await refused(call('GET', '/general-accounting/my-work', null, 'plant'), 403, 'GA_FORBIDDEN');
});
