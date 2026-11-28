// General Accounting — Collaboration (S7a, design 2026-11-20 §8.7; master design rows A "stakeholders", B32, B63, C4): the people
// around a record of the books. On any record — a voucher, a bill, a bank reconciliation, a compliance item, a budget, a tax rule, a
// document, a ledger, a fixed asset — its comments (append-only), its tasks (given to someone who works in the books, with a due day,
// done or cancelled), its documents (a file kept in the database, attached to it), and its history (its own audit rows, approvals
// included, each opened as a field-by-field comparison: the edit log). Beside them: My work, the comment threads of a book (the
// outside CA's view), the book's documents, and the department values a grant's scope can name (Setup › Access).
//
// Who sees a record: anyone who may view its book (ga-access.js). A grant limited to some departments sees a voucher with a line
// tagged with one of them, a bill raised by such a voucher, a budget with such a line, and a document attached to such a voucher or
// that it uploaded itself; no other record (gaSeesRecord). A record a login cannot see is 404 GA_NOT_FOUND, the answer for one that
// is not there. What a login may DO is collab.js's (gaCollabCan, gaTaskCan, gaUnlinkCan): the outside reviewers (auditor, advisor)
// comment and download and change nothing.
//
// Every write takes the qc / oc of the route's transaction and nothing else (the pool is one client on Vercel), and appends ONE
// audit row per change in that transaction, under its own entity: comment (create), task (create, done, cancel), document (upload,
// link, unlink, download). Reads go through the pool, inside the request's ledger (data-tables.js), BEFORE any transaction.
//
// A task given to someone rings their bell through the app's own notify (helpers.js), kind 'ga_task', in the same transaction, the
// way ga-vouchers.js rings 'ga_approval'; closing the task answers that bell.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { q } from './db.js';
import { notify } from './helpers.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaAccessOf, gaGrantsFor, gaIsScoped, gaScopeOf } from './ga-access.js';
import { gaCreateLedger, gaIdOf, gaOptionalText } from './ga-masters.js';
import { GA_VOUCHER_TYPES, gaCan } from './ga-rules.js';
import { gaCreateTaxedDraft } from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_COMMENT_MAX, GA_DOC_KINDS, GA_DOC_MAX_BYTES, GA_REASON_MAX, GA_TASK_DETAILS_MAX, GA_TASK_TITLE_MAX,
  gaAddDaysText, gaAuditDiff, gaCollabCan, gaDayText, gaDiffRefs, gaDocTypeOf, gaIsRecordEntity, gaIsReviewer, gaRecordNoun, gaRecordPath,
  gaTaskCan, gaUnlinkCan,
} from '../../client/src/lib/general-accounting/collab.js';

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting, the way the audit log wants it. A write with nobody to blame is a bug in the caller.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A General Accounting write needs to know who is acting: pass { id, name }');
  return { id: Number.isInteger(actor.id) ? actor.id : null, name };
}

// The roles a grant may use for an admin's override (closing someone's task, taking off someone's document): none for a grant limited
// to some departments, which administers nothing (ga-access.js refuses it every whole-book route).
const gaOverrideRoles = (roles, scoped) => (scoped ? (roles ?? []).filter(r => r !== 'admin' && r !== 'owner') : roles ?? []);

// A grant's scope is non-empty (as ga-access.js reads it): the SQL a list query uses for "limited to some departments".
const GA_LIMITED_SQL = `(a.scope -> 'dimension_values' IS NOT NULL AND a.scope -> 'dimension_values' NOT IN ('null'::jsonb, '[]'::jsonb))`;

// ── The records ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// What each kind of record is read from: its book, who made it (made_by, for My work and the history), and what it is called.
// Each takes a list of ids ($1) and answers a row per id that exists.
const GA_RECORD_ROWS = Object.freeze({
  voucher: `SELECT v.id, v.book_id, v.created_by_id AS made_by, v.voucher_type, v.number, v.status FROM ga_vouchers v WHERE v.id = ANY($1::int[])`,
  bill: `SELECT b.id, b.book_id, b.created_by_id AS made_by, b.bill_ref, b.voucher_id, l.name AS ledger_name
           FROM ga_bills b JOIN ga_ledgers l ON l.id = b.ledger_id WHERE b.id = ANY($1::int[])`,
  bank_recon: `SELECT r.id, r.book_id, r.created_by_id AS made_by, r.as_on, l.name AS ledger_name
                 FROM ga_bank_recons r JOIN ga_bank_accounts ba ON ba.id = r.bank_account_id JOIN ga_ledgers l ON l.id = ba.ledger_id
                WHERE r.id = ANY($1::int[])`,
  compliance_item: `SELECT c.id, c.book_id, c.created_by_id AS made_by, c.title, c.kind, c.period_key FROM ga_compliance_items c WHERE c.id = ANY($1::int[])`,
  budget: `SELECT b.id, b.book_id, b.created_by_id AS made_by, b.name, b.version FROM ga_budgets b WHERE b.id = ANY($1::int[])`,
  tax_rule: `SELECT t.id, t.book_id, COALESCE(t.proposed_by_id, t.created_by_id) AS made_by, t.rule_key, t.version FROM ga_tax_rules t WHERE t.id = ANY($1::int[])`,
  document: `SELECT d.id, d.book_id, d.uploaded_by_id AS made_by, d.file_name FROM ga_documents d WHERE d.id = ANY($1::int[])`,
  ledger: `SELECT l.id, l.book_id, NULL::int AS made_by, l.name FROM ga_ledgers l WHERE l.id = ANY($1::int[])`,
  // The fixed-asset register is the Fixed assets slice's (S10, its own migration); until its table is there, no asset is.
  asset: `SELECT a.id, a.book_id, NULL::int AS made_by FROM ga_assets a WHERE a.id = ANY($1::int[])`,
});
const GA_RECORD_TITLE = Object.freeze({
  voucher: r => r.number || `${GA_VOUCHER_TYPES[r.voucher_type]?.label ?? 'Voucher'} ${r.status === 'draft' ? 'draft' : 'entry'} #${r.id}`,
  bill: r => `Bill ${r.bill_ref} · ${r.ledger_name}`,
  bank_recon: r => `${r.ledger_name} · reconciled as on ${gaDayText(r.as_on)}`,
  compliance_item: r => r.title || `${r.kind} ${r.period_key}`,
  budget: r => (r.version > 1 ? `${r.name} · version ${r.version}` : r.name),
  tax_rule: r => `${r.rule_key} · version ${r.version}`,
  document: r => r.file_name,
  ledger: r => r.name,
  asset: r => `Fixed asset #${r.id}`,
});

// The rows of `ids` of one kind of record, through `run` (the pool's q, or a transaction's qc). A table a slice has not landed yet in
// this copy (the asset register) is asked about first, so a transaction is never broken by a table that is not there.
async function gaRecordRows(run, entity, ids) {
  if (!gaIsRecordEntity(entity) || !ids.length) return [];
  if (entity === 'asset' && !(await run(`SELECT to_regclass('public.ga_assets') IS NOT NULL AS here`))[0]?.here) return [];
  return run(GA_RECORD_ROWS[entity], [ids]);
}

// A record as the routes pass it around: what it is, its book, who made it, what it is called, where it opens, and whether it is a
// posted voucher (whose attached documents stay with it).
const gaRecordShape = (entity, row, extra = {}) => Object.freeze({
  entity, id: row.id, bookId: row.book_id, madeBy: row.made_by ?? null, label: GA_RECORD_TITLE[entity](row),
  path: gaRecordPath(entity, row.id, row), locked: entity === 'voucher' && row.status === 'posted', ...extra,
});
export const gaRecordOut = record => ({
  entity: record.entity, id: record.id, book_id: record.bookId, label: record.label, path: record.path, locked: record.locked,
});

// Whether a grant limited to some dimension values (scope { dimension_values }) sees a record: a voucher with a line tagged with one
// of them; a bill raised by such a voucher; a budget with a line tagged so; a document attached to such a voucher, or uploaded by the
// login itself. Every other kind of record is the whole book's, and a limited grant sees none.
const gaVoucherInScope = (voucher, values) => `EXISTS (SELECT 1 FROM ga_voucher_lines sl CROSS JOIN LATERAL jsonb_each_text(sl.dims) sd
  WHERE sl.voucher_id = ${voucher} AND sd.value = ANY(${values}::text[]))`;
const GA_RECORD_IN_SCOPE = Object.freeze({
  voucher: { sql: `SELECT ${gaVoucherInScope('$1::int', '$2')} AS seen` },
  bill: { sql: `SELECT EXISTS (SELECT 1 FROM ga_bills b WHERE b.id = $1::int AND b.voucher_id IS NOT NULL AND ${gaVoucherInScope('b.voucher_id', '$2')}) AS seen` },
  budget: { sql: `SELECT EXISTS (SELECT 1 FROM ga_budget_lines bl CROSS JOIN LATERAL jsonb_each_text(bl.dims) bd
                    WHERE bl.budget_id = $1::int AND bd.value = ANY($2::text[])) AS seen` },
  document: {
    withUser: true,
    sql: `SELECT (EXISTS (SELECT 1 FROM ga_documents d WHERE d.id = $1::int AND d.uploaded_by_id = $3::int)
             OR EXISTS (SELECT 1 FROM ga_links k WHERE k.document_id = $1::int AND k.entity = 'voucher' AND ${gaVoucherInScope('k.entity_id', '$2')})
             OR EXISTS (SELECT 1 FROM ga_documents d WHERE d.id = $1::int AND d.voucher_id IS NOT NULL AND ${gaVoucherInScope('d.voucher_id', '$2')})) AS seen`,
  },
});
export async function gaSeesRecord(run, entity, id, scope, userId) {
  const spec = Object.prototype.hasOwnProperty.call(GA_RECORD_IN_SCOPE, entity) ? GA_RECORD_IN_SCOPE[entity] : null;
  const values = Array.isArray(scope?.dimension_values) ? scope.dimension_values.map(String) : [];
  if (!spec || !values.length) return false;
  const [row] = await run(spec.sql, spec.withUser ? [id, values, gaIdOf(userId)] : [id, values]);
  return row?.seen === true;
}

// The record a route names (/records/:entity/:id), and the caller's grant on its book, when the caller may see it. Anything else —
// a kind the panel does not sit on, an id that cannot be one, a record that is not there, one in a book the caller holds no view on,
// one outside a limited grant's departments — is the same 404, so a refusal never says whether a record exists. Read through the pool,
// BEFORE any transaction. What the caller may do with it is the route's to ask next (gaRequire on record.bookId).
export async function gaRecordOf(req, entity, rawId) {
  if (!gaIsRecordEntity(entity)) throw gaMissing();
  const id = gaIdOf(rawId);
  if (id == null) throw gaMissing();
  const [row] = await gaRecordRows(q, entity, [id]);
  const grant = row ? (await gaAccessOf(req.user?.id)).get(row.book_id) : undefined;
  if (!grant || !gaCan(grant.roles, 'view')) throw gaMissing();
  const scoped = gaIsScoped(grant);
  if (scoped && !(await gaSeesRecord(q, entity, id, grant.scope, req.user.id))) throw gaMissing();
  return gaRecordShape(entity, row, { grant, scoped });
}

// The same record, read in a transaction, with no grant asked: for the demo seed and for the writes that already know the caller.
export async function gaRecordIn(run, entity, id) {
  const [row] = await gaRecordRows(run, entity, [id]);
  if (!row) throw gaMissing();
  return gaRecordShape(entity, row);
}

// Many records at once, by "entity:id", for the lists (My work, the threads, the documents): what each is called and where it opens,
// and whether this login may open it (`grants` is the login's Map of book id → grant). A record that is gone is not in the answer.
async function gaRecordLabels(pairs, grants, userId) {
  const wanted = new Map();
  for (const p of pairs) {
    const id = gaIdOf(p?.entity_id);
    if (!gaIsRecordEntity(p?.entity) || id == null) continue;
    if (!wanted.has(p.entity)) wanted.set(p.entity, new Set());
    wanted.get(p.entity).add(id);
  }
  const out = new Map();
  for (const [entity, ids] of wanted) {
    for (const row of await gaRecordRows(q, entity, [...ids])) {
      const grant = grants.get(row.book_id);
      const scoped = gaIsScoped(grant);
      const visible = Boolean(grant) && (!scoped || await gaSeesRecord(q, entity, row.id, grant.scope, userId));
      out.set(`${entity}:${row.id}`, { ...gaRecordOut(gaRecordShape(entity, row)), visible });
    }
  }
  return out;
}

// ── The panel: one read for its comments, tasks and documents ───────────────────────────────────────────────────────────────

const GA_COMMENT_COLS = 'id, book_id, entity, entity_id, body, author_id, author, created_at';
const GA_TASK_COLS = 'id, book_id, entity, entity_id, title, details, assignee_id, assignee, due_on, status, closed_by_id, closed_by, closed_at, created_by_id, created_by, created_at';
const GA_DOC_COLS = 'id, book_id, kind, file_name, mime, size_bytes, sha256, status, notes, voucher_id, uploaded_by_id, uploaded_by, uploaded_at';
const GA_LINK_COLS = 'id, book_id, document_id, entity, entity_id, linked_by_id, linked_by, linked_at';
const GA_PANEL_COMMENTS = 500;

// The logins who work in a book (an active login with a grant that has not lapsed): who a task can be given to.
const gaPeopleOf = (run, bookId) => run(
  `SELECT u.id, u.name, a.roles, a.title, ${GA_LIMITED_SQL} AS limited
     FROM ga_access a JOIN users u ON u.id = a.user_id
    WHERE a.book_id = $1 AND u.active = 1 AND (a.expires_on IS NULL OR a.expires_on >= $2)
    ORDER BY lower(u.name), u.id`, [bookId, plantDateStr()]);

// The documents of a record: those attached to it (ga_links), and, for a voucher, a document the inbox made it from (voucher_id).
async function gaRecordDocuments(record) {
  const linked = await q(
    `SELECT d.id, d.kind, d.file_name, d.mime, d.size_bytes, d.status, d.notes, d.uploaded_by_id, d.uploaded_by, d.uploaded_at,
            k.id AS link_id, k.linked_by_id, k.linked_by, k.linked_at
       FROM ga_links k JOIN ga_documents d ON d.id = k.document_id
      WHERE k.book_id = $1 AND k.entity = $2 AND k.entity_id = $3
      ORDER BY k.linked_at, k.id`, [record.bookId, record.entity, record.id]);
  if (record.entity !== 'voucher') return linked;
  const made = await q(
    `SELECT d.id, d.kind, d.file_name, d.mime, d.size_bytes, d.status, d.notes, d.uploaded_by_id, d.uploaded_by, d.uploaded_at,
            NULL::int AS link_id, NULL::int AS linked_by_id, NULL::text AS linked_by, d.uploaded_at AS linked_at
       FROM ga_documents d
      WHERE d.book_id = $1 AND d.voucher_id = $2
        AND NOT EXISTS (SELECT 1 FROM ga_links k WHERE k.document_id = d.id AND k.entity = 'voucher' AND k.entity_id = $2)
      ORDER BY d.id`, [record.bookId, record.id]);
  return [...linked, ...made];
}

// GET /general-accounting/records/:entity/:id — everything the panel draws but the history: the record, what this login may do on it,
// its comments (oldest first, the newest GA_PANEL_COMMENTS), its tasks (open ones first), its documents, and — for a login that may
// give tasks — who a task can be given to.
export async function gaRecordPanel(record, req) {
  const userId = req.user.id;
  const roles = record.grant.roles;
  const can = gaCollabCan(roles);
  const override = gaOverrideRoles(roles, record.scoped);
  const comments = (await q(
    `SELECT ${GA_COMMENT_COLS} FROM ga_comments WHERE book_id = $1 AND entity = $2 AND entity_id = $3 ORDER BY id DESC LIMIT ${GA_PANEL_COMMENTS}`,
    [record.bookId, record.entity, record.id])).reverse();
  const tasks = await q(
    `SELECT ${GA_TASK_COLS} FROM ga_tasks WHERE book_id = $1 AND entity = $2 AND entity_id = $3
      ORDER BY (status = 'open') DESC, due_on NULLS LAST, id`, [record.bookId, record.entity, record.id]);
  const documents = await gaRecordDocuments(record);
  return {
    record: gaRecordOut(record),
    can: { ...can, scoped: record.scoped },
    today: plantDateStr(),
    comments,
    tasks: tasks.map(t => ({ ...t, can: gaTaskCan(t, userId, override) })),
    documents: documents.map(d => ({
      ...d, can_unlink: d.link_id != null && gaUnlinkCan({ link: d, document: d, userId, roles: override, locked: record.locked }),
    })),
    people: can.assign ? await gaPeopleOf(q, record.bookId) : [],
  };
}

// ── Comments (append-only: the database's ga_comment_guard refuses an edit or a delete) ────────────────────────────────────────

// Add a comment to a record. A repeat of the same words by the same person on the same record within a minute is the same comment (a
// press that was sent twice): it is answered as it is and nothing is written. Audited as comment / create.
export async function gaAddComment(qc, oc, record, input, actor) {
  const by = gaWho(actor);
  const body = gaOptionalText(input?.body, 'body', GA_COMMENT_MAX);
  if (!body) throw gaBad('Write the comment first.', 'body');
  await oc('SELECT pg_advisory_xact_lock(764137, hashtext($1))', [`comment:${record.bookId}:${record.entity}:${record.id}:${by.id}`]);
  const again = await oc(
    `SELECT ${GA_COMMENT_COLS} FROM ga_comments
      WHERE book_id = $1 AND entity = $2 AND entity_id = $3 AND author_id IS NOT DISTINCT FROM $4::int AND body = $5
        AND created_at > now() - interval '1 minute'
      ORDER BY id DESC LIMIT 1`, [record.bookId, record.entity, record.id, by.id, body]);
  if (again) return { ...again, repeated: true };
  const comment = await oc(
    `INSERT INTO ga_comments (book_id, entity, entity_id, body, author_id, author, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $5, $6) RETURNING ${GA_COMMENT_COLS}`,
    [record.bookId, record.entity, record.id, body, by.id, by.name]);
  await gaAudit(qc, {
    bookId: record.bookId, entity: 'comment', entityId: comment.id, action: 'create', userId: by.id, userName: by.name,
    after: { entity: record.entity, entity_id: record.id, record: record.label, body },
  });
  return { ...comment, repeated: false };
}

// ── Tasks ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const gaTaskSnapshot = (task, recordLabel = null) => ({
  title: task.title, details: task.details, assignee_id: task.assignee_id, assignee: task.assignee, due_on: task.due_on, status: task.status,
  entity: task.entity, entity_id: task.entity_id, ...(recordLabel ? { record: recordLabel } : {}),
});

// Give a task: on a record (`record`, whose book it is in) or on the book alone (`bookId`). It is for a login that works in the book
// (an active login with a grant that has not lapsed); a due day is optional. What is worth knowing but stops nothing comes back as
// `warnings`: the person's access is limited to departments the record is outside, or the due day has already gone. The person is
// told (ga_task), unless they gave it to themselves. Audited as task / create.
export async function gaCreateTask(qc, oc, { bookId, record = null }, input, actor) {
  const by = gaWho(actor);
  const book = record ? record.bookId : gaIdOf(bookId);
  if (book == null) throw gaBad('Say which book the task is for.', 'book_id');
  const title = gaOptionalText(input?.title, 'title', GA_TASK_TITLE_MAX);
  if (!title) throw gaBad('Give the task a title: what is to be done.', 'title');
  const details = gaOptionalText(input?.details, 'details', GA_TASK_DETAILS_MAX);
  const assigneeId = gaIdOf(input?.assignee_id);
  if (assigneeId == null) throw gaBad('Say who the task is for.', 'assignee_id');
  let due = null;
  if (input?.due_on != null && input.due_on !== '') {
    if (!gaIsValidDate(input.due_on)) throw gaError(400, 'GA_BAD_DATE', 'Write the due day as a date, YYYY-MM-DD.', { field: 'due_on' });
    due = input.due_on;
  }
  const today = plantDateStr();
  const person = await oc(
    `SELECT u.id, u.name, a.scope FROM ga_access a JOIN users u ON u.id = a.user_id
      WHERE a.book_id = $1 AND a.user_id = $2 AND u.active = 1 AND (a.expires_on IS NULL OR a.expires_on >= $3)`, [book, assigneeId, today]);
  if (!person) throw gaBad('Give the task to someone who works in these books.', 'assignee_id');

  const warnings = [];
  const scope = gaScopeOf(person.scope);
  if (record && scope.dimension_values && !(await gaSeesRecord(qc, record.entity, record.id, scope, person.id))) {
    const noun = gaRecordNoun(record.entity);
    warnings.push(`${person.name}'s access is limited to some departments, and this ${noun} is outside them: they will see the task but not the ${noun}.`);
  }
  if (due && due < today) warnings.push('The due day has already gone.');

  const task = await oc(
    `INSERT INTO ga_tasks (book_id, entity, entity_id, title, details, assignee_id, assignee, due_on, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${GA_TASK_COLS}`,
    [book, record?.entity ?? null, record?.id ?? null, title, details, person.id, person.name, due, by.id, by.name]);
  await gaAudit(qc, {
    bookId: book, entity: 'task', entityId: task.id, action: 'create', userId: by.id, userName: by.name, after: gaTaskSnapshot(task, record?.label),
  });
  if (task.assignee_id !== by.id) {
    await notify([task.assignee_id], {
      kind: 'ga_task', title: 'General Accounting task for you', body: `${title} — ${by.name}`,
      link: `/general-accounting/my-work?task=${task.id}`, refTable: 'ga_tasks', refId: task.id,
    }, qc);
  }
  return { task, warnings };
}

// The book of a task the route names, when the caller may see it (it holds a view on the task's book). Otherwise the same 404 as a
// task that is not there. A pool read, before the transaction.
export async function gaTaskBookOf(req, rawId) {
  const id = gaIdOf(rawId);
  const [row] = id == null ? [] : await q('SELECT book_id FROM ga_tasks WHERE id = $1', [id]);
  const grant = row ? (await gaAccessOf(req.user?.id)).get(row.book_id) : undefined;
  if (!grant || !gaCan(grant.roles, 'view')) throw gaMissing();
  return { id, bookId: row.book_id, grant, scoped: gaIsScoped(grant) };
}

// Close a task: done (the person it is for, the person who gave it, or an admin of the book) or cancelled (the person who gave it, or
// an admin), a reason for a cancel. Only an open one (409 GA_BAD_TRANSITION). The task's bell, if it still rings, is answered. Audited
// as task / done or task / cancel, with the note as the reason.
export async function gaCloseTask(qc, oc, taskId, { status, note }, actor, { roles = [], scoped = false } = {}) {
  const by = gaWho(actor);
  const id = gaIdOf(taskId);
  if (id == null) throw gaMissing();
  if (status !== 'done' && status !== 'cancelled') throw new Error(`gaCloseTask: status is 'done' or 'cancelled', not ${JSON.stringify(status)}`);
  const why = gaOptionalText(note, 'note', GA_REASON_MAX);
  const before = await oc(`SELECT ${GA_TASK_COLS} FROM ga_tasks WHERE id = $1 FOR UPDATE`, [id]);
  if (!before) throw gaMissing();
  if (before.status !== 'open') {
    throw gaError(409, 'GA_BAD_TRANSITION', before.status === 'done' ? 'This task is already done.' : 'This task was cancelled.');
  }
  const can = gaTaskCan(before, by.id, gaOverrideRoles(roles, scoped));
  if (status === 'done' && !can.done) {
    throw gaError(403, 'GA_FORBIDDEN', 'Only the person the task is for, the person who gave it, or an admin of these books can mark it done.');
  }
  if (status === 'cancelled' && !can.cancel) {
    throw gaError(403, 'GA_FORBIDDEN', 'Only the person who gave the task, or an admin of these books, can cancel it.');
  }
  if (status === 'cancelled' && !why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the task is cancelled: it goes to the person it was for.');
  const after = await oc(
    `UPDATE ga_tasks SET status = $2, closed_by_id = $3, closed_by = $4, closed_at = now() WHERE id = $1 RETURNING ${GA_TASK_COLS}`,
    [id, status, by.id, by.name]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'task', entityId: id, action: status === 'done' ? 'done' : 'cancel', userId: by.id, userName: by.name,
    reason: why, before: gaTaskSnapshot(before), after: gaTaskSnapshot(after),
  });
  await qc(`UPDATE notifications SET read_at = now() WHERE kind = 'ga_task' AND ref_table = 'ga_tasks' AND ref_id = $1 AND read_at IS NULL`, [id]);
  return after;
}

// ── Documents ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

// A file's name as it is kept: the last part of a path, without control characters, at most 255 characters.
export function gaCleanFileName(value) {
  if (typeof value !== 'string') throw gaBad('Send the file with its name.', 'file_name');
  const base = value.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!base) throw gaBad('Send the file with its name.', 'file_name');
  if (base.length > 255) throw gaBad('A file name is 255 characters at most.', 'file_name');
  return base;
}

// The bytes of a file sent as base64 text (a data: URL's prefix is allowed). Not base64, nothing, or more than 15 MB is a 400.
export function gaDecodeFile(text) {
  if (typeof text !== 'string' || !text) throw gaBad('Send the file as base64 text.', 'content_base64');
  const clean = text.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
  if (clean.length > Math.ceil(GA_DOC_MAX_BYTES / 3) * 4 + 4) throw gaBad('That file is larger than 15 MB.', 'content_base64');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw gaBad("That file didn't arrive whole. Send it again.", 'content_base64');
  const bytes = Buffer.from(clean, 'base64');
  if (bytes.length === 0) throw gaBad('That file is empty.', 'content_base64');
  if (bytes.length > GA_DOC_MAX_BYTES) throw gaBad('That file is larger than 15 MB.', 'content_base64');
  return bytes;
}

// What a file is served as. The name says what kind of file it is (collab.js gaDocTypeOf, which takes nothing a browser would run);
// for the kinds a browser draws in the page (PDF, PNG, JPEG, GIF, WebP) the bytes must say so too, and what they say wins: a picture
// saved under the wrong extension is served as what it is, and a file that is no PDF or picture at all is refused.
const GA_DRAWN = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export function gaSniffMime(bytes, fileName) {
  const type = gaDocTypeOf(fileName);
  if (!type) throw gaBad('The books keep PDFs, pictures (PNG, JPEG, GIF, WebP, TIFF), spreadsheets, Word files, CSV, text, XML and JSON.', 'file_name');
  const text = (from, to) => bytes.subarray(from, to).toString('latin1');
  const starts = sig => sig.every((b, i) => bytes[i] === b);
  const sniffed = text(0, 5) === '%PDF-' ? 'application/pdf'
    : starts([0x89, 0x50, 0x4e, 0x47]) ? 'image/png'
      : starts([0xff, 0xd8, 0xff]) ? 'image/jpeg'
        : text(0, 4) === 'GIF8' ? 'image/gif'
          : text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP' ? 'image/webp'
            : null;
  if (GA_DRAWN.includes(type.mime)) {
    if (!sniffed) throw gaBad(`That file is named .${type.ext} but is not a ${type.ext === 'pdf' ? 'PDF' : 'picture'}.`, 'file_name');
    return sniffed;
  }
  return type.mime;
}

const gaDocOut = d => ({
  id: d.id, book_id: d.book_id, kind: d.kind, file_name: d.file_name, mime: d.mime, size_bytes: d.size_bytes, sha256: d.sha256, status: d.status,
  notes: d.notes, voucher_id: d.voucher_id, uploaded_by_id: d.uploaded_by_id, uploaded_by: d.uploaded_by, uploaded_at: d.uploaded_at,
});
const gaDocSnapshot = d => ({ file_name: d.file_name, kind: d.kind, mime: d.mime, size_bytes: d.size_bytes, sha256: d.sha256, status: d.status, notes: d.notes });

// Attach a document to a record of its own book, once: attaching it again answers the link that is there (already: true) and writes
// nothing. Audited as document / link.
async function gaLinkIn(qc, oc, record, doc, by) {
  if (doc.book_id !== record.bookId) throw gaError(409, 'GA_WRONG_BOOK', 'That document belongs to a different book: a document is attached to records of its own book.');
  const link = await oc(
    `INSERT INTO ga_links (book_id, document_id, entity, entity_id, linked_by_id, linked_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $5, $6) ON CONFLICT (document_id, entity, entity_id) DO NOTHING RETURNING ${GA_LINK_COLS}`,
    [record.bookId, doc.id, record.entity, record.id, by.id, by.name]);
  if (!link) {
    const there = await oc(`SELECT ${GA_LINK_COLS} FROM ga_links WHERE document_id = $1 AND entity = $2 AND entity_id = $3`, [doc.id, record.entity, record.id]);
    return { ...there, already: true };
  }
  await gaAudit(qc, {
    bookId: record.bookId, entity: 'document', entityId: doc.id, action: 'link', userId: by.id, userName: by.name,
    after: { entity: record.entity, entity_id: record.id, record: record.label, file_name: doc.file_name },
  });
  return { ...link, already: false };
}

// Upload a file and attach it to a record (POST /general-accounting/documents). The file is kept once per book: the same bytes
// uploaded again (the same SHA-256) are the document already there, attached here too, and the answer says so (existing, a warning).
// A new document is kept as 'reviewed' — a person filed it against a record — so it never waits in the inbox, which holds the files
// still to be read. Audited as document / upload (never the bytes), then document / link.
export async function gaUploadDocument(qc, oc, record, input, actor) {
  const by = gaWho(actor);
  const fileName = gaCleanFileName(input?.file_name);
  const bytes = gaDecodeFile(input?.content_base64);
  const mime = gaSniffMime(bytes, fileName);
  const kind = input?.kind == null || input.kind === '' ? 'other' : input.kind;
  if (!GA_DOC_KINDS.some(k => k.key === kind)) throw gaBad(`A document's kind is one of ${GA_DOC_KINDS.map(k => k.key).join(', ')}.`, 'kind');
  const notes = gaOptionalText(input?.notes, 'notes', 2000);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  await oc('SELECT pg_advisory_xact_lock(764137, hashtext($1))', [`document:${record.bookId}:${sha256}`]);
  let doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE book_id = $1 AND sha256 = $2 AND status <> 'archived' ORDER BY id LIMIT 1`,
    [record.bookId, sha256]);
  const existing = Boolean(doc);
  const warnings = [];
  if (doc) {
    warnings.push(`This file is already in the books as ${doc.file_name}${doc.uploaded_by ? `, uploaded by ${doc.uploaded_by}` : ''}: that copy is attached here.`);
  } else {
    doc = await oc(
      `INSERT INTO ga_documents (book_id, kind, file_name, mime, size_bytes, sha256, content, status, notes, uploaded_by_id, uploaded_by, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'reviewed', $8, $9, $10, $9, $10) RETURNING ${GA_DOC_COLS}`,
      [record.bookId, kind, fileName, mime, bytes.length, sha256, bytes, notes, by.id, by.name]);
    await gaAudit(qc, {
      bookId: record.bookId, entity: 'document', entityId: doc.id, action: 'upload', userId: by.id, userName: by.name, after: gaDocSnapshot(doc),
    });
  }
  const link = await gaLinkIn(qc, oc, record, doc, by);
  return { document: gaDocOut(doc), link, existing, warnings };
}

// Attach a document already in the books to a record (POST /general-accounting/documents/:id/links).
export async function gaLinkDocument(qc, oc, record, documentId, actor) {
  const by = gaWho(actor);
  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1`, [gaIdOf(documentId)]);
  if (!doc) throw gaMissing();
  return { document: gaDocOut(doc), link: await gaLinkIn(qc, oc, record, doc, by) };
}

// The link a route names (/documents/:id/links/:linkId), read before the transaction: it must be the named document's. 404 otherwise.
export async function gaLinkOf(documentId, linkId) {
  const [link] = await q(`SELECT ${GA_LINK_COLS} FROM ga_links WHERE id = $1 AND document_id = $2`, [gaIdOf(linkId), gaIdOf(documentId)]);
  if (!link) throw gaMissing();
  return link;
}

// Take a document off a record, with a reason: whoever attached or uploaded it, or an admin of the book; never a reviewer; never from a
// posted voucher (409 GA_POSTED_IMMUTABLE — and the database's ga_link_guard says the same). The document stays in the books, with its
// other links. Audited as document / unlink, the link as it was in `before`.
export async function gaUnlinkDocument(qc, oc, linkId, input, actor, { roles = [], scoped = false } = {}) {
  const by = gaWho(actor);
  const id = gaIdOf(linkId);
  if (id == null) throw gaMissing();
  const why = gaOptionalText(input?.reason, 'reason', GA_REASON_MAX);
  const link = await oc(`SELECT ${GA_LINK_COLS} FROM ga_links WHERE id = $1 FOR UPDATE`, [id]);
  if (!link) throw gaMissing();
  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1`, [link.document_id]);
  const voucher = link.entity === 'voucher' ? await oc('SELECT status FROM ga_vouchers WHERE id = $1', [link.entity_id]) : null;
  if (voucher?.status === 'posted') {
    throw gaError(409, 'GA_POSTED_IMMUTABLE', 'A document attached to a posted voucher stays with it: posted entries are never changed. Add a comment to say what is wrong with it.');
  }
  if (!gaUnlinkCan({ link, document: doc, userId: by.id, roles: gaOverrideRoles(roles, scoped), locked: false })) {
    throw gaError(403, 'GA_FORBIDDEN', 'Only whoever attached or uploaded this document, or an admin of these books, can take it off.');
  }
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the document is taken off: the reason stays in the history.');
  await qc('DELETE FROM ga_links WHERE id = $1', [id]);
  await gaAudit(qc, {
    bookId: link.book_id, entity: 'document', entityId: link.document_id, action: 'unlink', userId: by.id, userName: by.name, reason: why,
    before: { entity: link.entity, entity_id: link.entity_id, file_name: doc?.file_name ?? null, linked_by: link.linked_by },
  });
  return { ok: true };
}

// A document's bytes and what they are, for the download route, which has already decided the caller may see it (gaRecordOf).
export async function gaDocumentContent(id) {
  const [row] = await q('SELECT id, book_id, file_name, mime, size_bytes, content FROM ga_documents WHERE id = $1', [id]);
  if (!row || row.content == null) throw gaError(404, 'GA_NOT_FOUND', "That document's file is not kept in the books.");
  return row;
}

// A download, in the log: who took a copy of what (document / download). Previews in the page are not logged.
export async function gaAuditDownload(qc, record, actor) {
  const by = gaWho(actor);
  await gaAudit(qc, { bookId: record.bookId, entity: 'document', entityId: record.id, action: 'download', userId: by.id, userName: by.name });
}

// The documents of a book (GET /general-accounting/documents?book=), newest first, each with the records it is attached to, for My
// work and the outside CA: `search` narrows them by file name, `only` to one document (GET …/documents/:id). A grant limited to some departments sees what it uploaded and what is
// attached to (or was made into) a voucher of its departments, and only those of its records it may open.
export async function gaListDocuments(req, bookId, grant, { search = null, only = null } = {}) {
  const scoped = gaIsScoped(grant);
  const args = [bookId];
  const arg = value => { args.push(value); return `$${args.length}`; };
  const where = ['d.book_id = $1'];
  if (only != null) where.push(`d.id = ${arg(only)}::int`);
  if (search) where.push(`d.file_name ILIKE ${arg(`%${search.replace(/[!%_]/g, '!$&')}%`)} ESCAPE '!'`);
  if (scoped) {
    const values = arg(grant.scope.dimension_values.map(String));
    where.push(`(d.uploaded_by_id = ${arg(req.user.id)}::int
      OR EXISTS (SELECT 1 FROM ga_links k WHERE k.document_id = d.id AND k.entity = 'voucher' AND ${gaVoucherInScope('k.entity_id', values)})
      OR (d.voucher_id IS NOT NULL AND ${gaVoucherInScope('d.voucher_id', values)}))`);
  }
  const docs = await q(
    `SELECT ${GA_DOC_COLS.split(', ').map(c => `d.${c}`).join(', ')} FROM ga_documents d
      WHERE ${where.join(' AND ')} ORDER BY d.uploaded_at DESC, d.id DESC LIMIT 501`, args);
  const ids = docs.slice(0, 500).map(d => d.id);
  const links = ids.length ? await q(`SELECT ${GA_LINK_COLS} FROM ga_links WHERE document_id = ANY($1::int[]) ORDER BY id`, [ids]) : [];
  const grants = new Map([[bookId, grant]]);
  const labels = await gaRecordLabels([
    ...links.map(l => ({ entity: l.entity, entity_id: l.entity_id })),
    ...docs.filter(d => d.voucher_id != null).map(d => ({ entity: 'voucher', entity_id: d.voucher_id })),
  ], grants, req.user.id);
  const recordOf = (entity, id) => labels.get(`${entity}:${id}`) ?? null;
  return {
    documents: docs.slice(0, 500).map(d => {
      const attached = links.filter(l => l.document_id === d.id).map(l => ({ link_id: l.id, ...recordOf(l.entity, l.entity_id) }))
        .filter(r => r.visible);
      if (d.voucher_id != null && !attached.some(r => r.entity === 'voucher' && r.id === d.voucher_id)) {
        const made = recordOf('voucher', d.voucher_id);
        if (made?.visible) attached.push({ link_id: null, ...made });
      }
      return { ...gaDocOut(d), records: attached };
    }),
    truncated: docs.length > 500,
  };
}

// ── History: the record's own audit rows, and one of them opened as a comparison ────────────────────────────────────────────────

// GET /general-accounting/records/:entity/:id/history — every audit row of the record, oldest first: who, when, what, why, where
// from, and whether a version was kept before and after. The records themselves are not sent (a voucher's carries every line, ruling
// R71): each row is opened on its own, compared (gaHistoryCompare).
export async function gaRecordHistory(record) {
  const rows = await q(
    `SELECT id, at, user_id, user_name, action, reason, source, (before IS NOT NULL) AS has_before, (after IS NOT NULL) AS has_after
       FROM ga_audit_log WHERE book_id = $1 AND entity = $2 AND entity_id = $3 ORDER BY id`, [record.bookId, record.entity, record.id]);
  return { record: gaRecordOut(record), rows };
}

// The names a comparison mentions by id (ledgers, dimensions and their values), looked up in the record's book: id → name.
async function gaDiffNames(bookId, refs) {
  const pick = async (sql, ids) => (ids.length ? Object.fromEntries((await q(sql, [bookId, ids])).map(r => [String(r.id), r.name])) : {});
  return {
    ledgers: await pick('SELECT id, name FROM ga_ledgers WHERE book_id = $1 AND id = ANY($2::int[])', refs.ledgers),
    dimensions: await pick('SELECT id, name FROM ga_dimensions WHERE book_id = $1 AND id = ANY($2::int[])', refs.dimensions),
    dimension_values: await pick('SELECT id, name FROM ga_dimension_values WHERE book_id = $1 AND id = ANY($2::int[])', refs.dimension_values),
  };
}

const gaHistoryRowOut = r => ({ id: r.id, at: r.at, user_id: r.user_id, user_name: r.user_name, action: r.action, reason: r.reason, source: r.source });

// GET /general-accounting/records/:entity/:id/history/:auditId[?against=<auditId>] — one version compared, field by field (collab.js
// gaAuditDiff): the record before the change and after it; or, with `against`, the record as one change left it beside the record
// as another left it (the older one first, whichever way they were asked). Both rows must be this record's (404 otherwise). The
// ledgers, dimensions and values the changes name come with their names.
export async function gaHistoryCompare(record, rawAuditId, rawAgainst) {
  const auditId = gaIdOf(rawAuditId);
  if (auditId == null) throw gaMissing();
  const asked = rawAgainst === undefined || rawAgainst === null || rawAgainst === '' ? null : gaIdOf(rawAgainst);
  if (rawAgainst !== undefined && rawAgainst !== null && rawAgainst !== '' && asked == null) throw gaBad('Compare with a version of this record: against is a history row id.', 'against');
  const rows = await q(
    `SELECT id, at, user_id, user_name, action, reason, source, before, after FROM ga_audit_log
      WHERE id = ANY($1::bigint[]) AND book_id = $2 AND entity = $3 AND entity_id = $4`,
    [[auditId, asked].filter(x => x != null), record.bookId, record.entity, record.id]);
  let row = rows.find(r => r.id === auditId);
  let against = asked == null ? null : rows.find(r => r.id === asked);
  if (!row || (asked != null && !against)) throw gaMissing();
  if (against && against.id > row.id) [row, against] = [against, row];
  const from = against ? (against.after ?? against.before) : row.before;
  const to = against ? (row.after ?? row.before) : row.after;
  const diff = gaAuditDiff(from, to);
  return {
    record: gaRecordOut(record), row: gaHistoryRowOut(row), against: against ? gaHistoryRowOut(against) : null,
    ...diff, names: await gaDiffNames(record.bookId, gaDiffRefs(diff.changes)),
  };
}

// ── My work ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_MY_WORK_MAX = 300;
const GA_MY_COMMENTS = 60;
const gaMoneyOut = ({ total, ...row }) => ({ ...row, total_paise: total == null ? null : gaToPaise(total) });

// GET /general-accounting/my-work — what is waiting for the caller, across every book it may view (a grant limited to some departments
// included, within them): the tasks given to it and still open, the tasks it gave others still open, the entries waiting for its
// approval (in the books where it approves, for the whole book, made by someone else), its drafts that were sent back, the compliance
// items it owns that are not filed yet, and the newest comments by others on the records it made or commented on (30 days). And its own
// grants' terms (title, last day, departments), which /general-accounting/me does not carry, and — in each book where it may give tasks —
// who a task can be given to (`people`, by book id). A login with no grant at all is refused (403).
export async function gaMyWork(req) {
  const userId = req.user.id;
  const visible = await gaGrantsFor(req, 'view', { scoped: 'allow' });
  if (!visible.length) throw gaError(403, 'GA_FORBIDDEN');
  const grants = new Map(visible);
  const bookIds = visible.map(([id]) => id);
  const approveIn = visible.filter(([, g]) => gaCan(g.roles, 'approve') && !gaIsScoped(g)).map(([id]) => id);

  const books = await q(
    `SELECT b.id, b.code, b.name, a.title, a.expires_on, ${GA_LIMITED_SQL} AS limited
       FROM ga_access a JOIN ga_books b ON b.id = a.book_id
      WHERE a.user_id = $1 AND a.book_id = ANY($2::int[]) ORDER BY b.id`, [userId, bookIds]);
  const tasks = await q(
    `SELECT ${GA_TASK_COLS} FROM ga_tasks
      WHERE book_id = ANY($1::int[]) AND assignee_id = $2 AND status = 'open'
      ORDER BY due_on NULLS LAST, id LIMIT ${GA_MY_WORK_MAX}`, [bookIds, userId]);
  const assigned = await q(
    `SELECT ${GA_TASK_COLS} FROM ga_tasks
      WHERE book_id = ANY($1::int[]) AND created_by_id = $2 AND assignee_id IS DISTINCT FROM $2::int AND status = 'open'
      ORDER BY due_on NULLS LAST, id LIMIT ${GA_MY_WORK_MAX}`, [bookIds, userId]);
  const approvals = approveIn.length ? await q(
    `SELECT v.id, v.book_id, v.number, v.voucher_type, v.voucher_date, v.total, v.narration, v.created_by, v.submitted_at
       FROM ga_vouchers v
      WHERE v.book_id = ANY($1::int[]) AND v.status = 'submitted' AND v.created_by_id IS DISTINCT FROM $2::int
      ORDER BY v.submitted_at NULLS LAST, v.id LIMIT ${GA_MY_WORK_MAX}`, [approveIn, userId]) : [];
  const rejected = await q(
    `SELECT v.id, v.book_id, v.voucher_type, v.voucher_date, v.total, v.narration, v.last_rejected_by, v.last_rejected_at, v.last_reject_reason
       FROM ga_vouchers v
      WHERE v.book_id = ANY($1::int[]) AND v.status = 'draft' AND v.created_by_id = $2 AND v.last_reject_reason IS NOT NULL
      ORDER BY v.last_rejected_at DESC NULLS LAST, v.id DESC LIMIT ${GA_MY_WORK_MAX}`, [bookIds, userId]);
  const compliance = await q(
    `SELECT c.id, c.book_id, c.kind, c.title, c.period_key, c.due_on, c.status
       FROM ga_compliance_items c
      WHERE c.book_id = ANY($1::int[]) AND c.owner_user_id = $2 AND c.status IN ('upcoming', 'in_preparation', 'prepared')
      ORDER BY c.due_on, c.id LIMIT ${GA_MY_WORK_MAX}`, [bookIds, userId]);
  const comments = await q(
    `SELECT c.id, c.book_id, c.entity, c.entity_id, left(c.body, 600) AS body, c.author_id, c.author, c.created_at
       FROM ga_comments c
      WHERE c.book_id = ANY($1::int[]) AND c.author_id IS DISTINCT FROM $2::int AND c.created_at > now() - interval '30 days'
        AND (EXISTS (SELECT 1 FROM ga_comments m WHERE m.book_id = c.book_id AND m.entity = c.entity AND m.entity_id = c.entity_id AND m.author_id = $2)
          OR EXISTS (SELECT 1 FROM ga_audit_log a WHERE a.entity = c.entity AND a.entity_id = c.entity_id AND a.book_id = c.book_id
                        AND a.action = 'create' AND a.user_id = $2))
      ORDER BY c.id DESC LIMIT ${GA_MY_COMMENTS}`, [bookIds, userId]);

  // who a task can be given to, in each book where the caller may give one (My work's "New task")
  const people = {};
  for (const [bookId, g] of visible) if (gaCan(g.roles, 'assign')) people[bookId] = await gaPeopleOf(q, bookId);

  const labels = await gaRecordLabels([...tasks, ...assigned, ...comments].filter(r => r.entity != null), grants, userId);
  const recordOf = r => (r.entity == null ? null : labels.get(`${r.entity}:${r.entity_id}`) ?? null);
  const withRecord = t => {
    const record = recordOf(t);
    return { ...t, record: record?.visible ? record : (t.entity ? { entity: t.entity, id: t.entity_id, visible: false } : null) };
  };
  return {
    me: { id: userId, name: req.user.name },
    today: plantDateStr(),
    books: books.map(b => ({ ...b, roles: grants.get(b.id)?.roles ?? [], reviewer: gaIsReviewer(grants.get(b.id)?.roles) })),
    tasks: tasks.map(t => ({ ...withRecord(t), can: gaTaskCan(t, userId, gaOverrideRoles(grants.get(t.book_id)?.roles, gaIsScoped(grants.get(t.book_id)))) })),
    assigned: assigned.map(t => ({ ...withRecord(t), can: gaTaskCan(t, userId, gaOverrideRoles(grants.get(t.book_id)?.roles, gaIsScoped(grants.get(t.book_id)))) })),
    approvals: approvals.map(gaMoneyOut),
    rejected: rejected.map(gaMoneyOut),
    compliance,
    comments: comments.map(c => ({ ...c, record: recordOf(c) })).filter(c => c.record?.visible),
    people,
  };
}

// GET /general-accounting/threads?book= — the comment threads of a book, the newest first: each record that has comments, how many,
// who wrote last and what, and how many people took part. The outside CA's view of the book's conversation; a grant limited to some
// departments sees only the threads of records it may open.
export async function gaThreads(req, bookId, grant) {
  const rows = await q(
    `SELECT c.entity, c.entity_id, COUNT(*)::int AS comments, MAX(c.created_at) AS last_at, MAX(c.id) AS last_id,
            (array_agg(c.author ORDER BY c.id DESC))[1] AS last_author,
            (array_agg(left(c.body, 280) ORDER BY c.id DESC))[1] AS last_body,
            COUNT(DISTINCT c.author_id)::int AS people,
            COALESCE(bool_or(c.author_id = $2), false) AS mine
       FROM ga_comments c WHERE c.book_id = $1
      GROUP BY c.entity, c.entity_id
      ORDER BY MAX(c.id) DESC LIMIT 200`, [bookId, req.user.id]);
  const labels = await gaRecordLabels(rows, new Map([[bookId, grant]]), req.user.id);
  return {
    threads: rows.map(r => ({ ...r, record: labels.get(`${r.entity}:${r.entity_id}`) ?? null })).filter(r => r.record?.visible),
  };
}

// ── Setup › Access: the department values a grant's scope can name ──────────────────────────────────────────────────────────────

// GET /general-accounting/access/scope-choices — every dimension and its values on the books the caller administers (the route has
// worked them out), for the Access form's "Limited to" picker: { books: [{ book_id, dimensions: [{ id, code, name, kind, active,
// values: [{ id, code, name, parent_id, active }] }] }] }. A value switched off is listed (a grant may still name it), marked so.
export async function gaScopeChoices(bookIds) {
  const dims = await q(
    `SELECT id, book_id, code, name, kind, active FROM ga_dimensions WHERE book_id = ANY($1::int[]) ORDER BY book_id, sort, lower(name), id`, [bookIds]);
  const values = await q(
    `SELECT id, book_id, dimension_id, code, name, parent_id, active FROM ga_dimension_values
      WHERE book_id = ANY($1::int[]) ORDER BY dimension_id, lower(name), id`, [bookIds]);
  return {
    books: bookIds.map(bookId => ({
      book_id: bookId,
      dimensions: dims.filter(d => d.book_id === bookId).map(({ book_id, ...d }) => ({
        ...d, values: values.filter(v => v.dimension_id === d.id).map(({ book_id: _b, dimension_id: _d, ...v }) => v),
      })),
    })),
  };
}

// ── The demo (local preview only) ─────────────────────────────────────────────────────────────────────────────────────────────

// A save key that is the same on every run, so a second run finds the draft the first made (gaCreateTaxedDraft's replay).
function gaCollabDemoKey(bookId, step) {
  const hex = createHash('sha256').update(`ga-collab-demo:${bookId}:${step}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const GA_DEMO_INVOICE = Object.freeze({
  ref: 'GBP/26-27/0415', date: '2026-11-19', taxable_paise: 12500000, igst_paise: 2250000, total_paise: 14750000,
  vendor: 'Greyleaf Boards Pvt Ltd (Demo)', vendor_gstin: '06AABCG4321T1ZC', place_of_supply: '03',
});

// Make the collaboration demo of the local preview (the S7a brief), through this slice's own functions so every row is a real,
// audited workflow, in the book `bookId`:
//   • a purchase bill draft that matches docs/ga-samples/demo-purchase-invoice.pdf (Greyleaf Boards (Demo), GBP/26-27/0415: board
//     ₹1,25,000.00 + IGST 18% ₹22,500.00 = ₹1,47,500.00), made through gaCreateTaxedDraft as the accountant, dated the invoice's own
//     day (19 Nov 2026) when that day is open in the books, else the book's first open day + 2; its party, purchase and input-IGST
//     ledgers found by name (the receivables slice's names) or made;
//   • that PDF uploaded by the accountant and attached to it;
//   • a comment on it from the external CA, and the accountant's answer;
//   • a task on it, given by the MD to the accountant, due a week after the bill's date.
// `actors` is { md, acct, ca } (or { owner, accountant, advisor }), each { id, name }; `pdf` the sample's bytes (read from docs/ga-samples
// when left out). A second run finds everything the first made and makes nothing twice. Answers the ids it made or found.
export async function gaSeedCollabDemo(qc, oc, { bookId, actors, pdf = null } = {}) {
  const md = actors?.md ?? actors?.owner ?? actors?.approver;
  const acct = actors?.acct ?? actors?.accountant;
  const ca = actors?.ca ?? actors?.advisor ?? actors?.auditor;
  if (!md || !acct || !ca) throw new Error('gaSeedCollabDemo needs actors { md, acct, ca }, each { id, name }');
  const groups = new Map((await qc('SELECT id, name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.name.toLowerCase(), g.id]));
  const ledgerOf = async (name, groupName) => {
    const found = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
    if (found) return found.id;
    const groupId = groups.get(groupName.toLowerCase());
    if (groupId == null) throw new Error(`gaSeedCollabDemo: the book has no group "${groupName}"`);
    return (await gaCreateLedger(qc, oc, { book_id: bookId, group_id: groupId, name }, acct)).id;
  };
  const vendor = await ledgerOf(GA_DEMO_INVOICE.vendor, 'Sundry Creditors');
  const board = await ledgerOf('Purchase — Board (Demo)', 'Purchase Accounts');
  const igst = await ledgerOf('Input IGST (Demo)', 'Duties & Taxes');

  // The bill is entered on the vendor's invoice date when that day is in an open month of the books (the local preview, whose books
  // begin on 1 April); otherwise (a test boot whose books begin later) two days into the book's first open month.
  const month = await oc(`SELECT start_date FROM ga_periods WHERE book_id = $1 AND status = 'open' ORDER BY start_date LIMIT 1`, [bookId]);
  if (!month) throw new Error('gaSeedCollabDemo: the book has no open month');
  const onInvoiceDay = await oc(`SELECT 1 FROM ga_periods WHERE book_id = $1 AND status = 'open' AND start_date <= $2 AND end_date >= $2`, [bookId, GA_DEMO_INVOICE.date]);
  const day = onInvoiceDay ? GA_DEMO_INVOICE.date : gaAddDaysText(month.start_date, 2);
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: bookId, voucher_type: 'purchase', voucher_date: day, client_key: gaCollabDemoKey(bookId, 'purchase'),
    narration: 'Duplex board 300 GSM, 2,000 kg, vendor invoice GBP/26-27/0415 (Demo)', reference: GA_DEMO_INVOICE.ref,
    party_ledger_id: vendor,
    lines: [
      { ledger_id: board, debit_paise: GA_DEMO_INVOICE.taxable_paise, credit_paise: 0, narration: 'Duplex Board 300 GSM (Demo)' },
      { ledger_id: igst, debit_paise: GA_DEMO_INVOICE.igst_paise, credit_paise: 0, narration: 'IGST 18% (Demo)' },
      { ledger_id: vendor, debit_paise: 0, credit_paise: GA_DEMO_INVOICE.total_paise, bill_ref: GA_DEMO_INVOICE.ref, bill_date: GA_DEMO_INVOICE.date,
        due_date: gaAddDaysText(GA_DEMO_INVOICE.date, 30) },
    ],
    taxes: [{
      line_no: 1, tax_kind: 'gst', direction: 'inward', rule_key: 'IN.GST.RATE.4810', hsn_sac: '4810', description: 'Duplex Board 300 GSM (Demo)',
      taxable_value_paise: GA_DEMO_INVOICE.taxable_paise, rate: '18', cgst_paise: 0, sgst_paise: 0, igst_paise: GA_DEMO_INVOICE.igst_paise,
      cess_paise: 0, withheld_paise: 0, place_of_supply: GA_DEMO_INVOICE.place_of_supply, supply_type: 'b2b', party_gstin: GA_DEMO_INVOICE.vendor_gstin,
      itc_eligibility: 'eligible',
    }],
  }, acct);
  const record = await gaRecordIn(qc, 'voucher', voucher.id);

  const bytes = pdf ?? fs.readFileSync(new URL('../../docs/ga-samples/demo-purchase-invoice.pdf', import.meta.url));
  const upload = await gaUploadDocument(qc, oc, record, {
    file_name: 'demo-purchase-invoice.pdf', kind: 'bill', content_base64: Buffer.from(bytes).toString('base64'),
    notes: 'Vendor invoice GBP/26-27/0415, a fictional sample file (Demo)',
  }, acct);

  const said = async (who, body) => {
    const there = await oc('SELECT id FROM ga_comments WHERE book_id = $1 AND entity = $2 AND entity_id = $3 AND author_id = $4 AND body = $5',
      [bookId, 'voucher', voucher.id, who.id, body]);
    return there ? there.id : (await gaAddComment(qc, oc, record, { body }, who)).id;
  };
  const caComment = await said(ca, "The vendor's invoice is attached and agrees with this bill: board ₹1,25,000.00 and IGST 18% ₹22,500.00. "
    + 'Please keep the e-way bill with it before it is posted. (Demo)');
  const acctComment = await said(acct, 'The e-way bill comes with the goods receipt; I will attach it before I submit the bill. (Demo)');

  const title = 'Attach the e-way bill and submit the Greyleaf board bill (Demo)';
  const open = await oc(`SELECT id FROM ga_tasks WHERE book_id = $1 AND entity = 'voucher' AND entity_id = $2 AND title = $3`, [bookId, voucher.id, title]);
  const task = open ? { id: open.id } : (await gaCreateTask(qc, oc, { bookId, record }, {
    title, details: 'The CA asked for the e-way bill before this is posted.', assignee_id: acct.id, due_on: gaAddDaysText(day, 7),
  }, md)).task;

  return { voucher_id: voucher.id, document_id: upload.document.id, comment_ids: [caComment, acctComment], task_id: task.id };
}
