// Who may do what in GeneralAccounting (spec §8; design 2026-11-20 §7). A login's right to a book is a row of its own, in ga_access:
// one row per (user, book), carrying the roles it holds there, whether it may export, and since the Foundation (design §6.1)
// three more things:
//   • scope       {"dimension_values": [value ids]} limits the grant to the voucher lines tagged with those dimension values
//                 (a department head's departments). {} is no limit. A route takes a scoped grant only when it says so
//                 (gaRequire's { scoped: 'allow' }), and such a route filters what it answers to the scope.
//   • expires_on  the last day the grant holds (YYYY-MM-DD, the plant's own date). An expired grant is no grant: it is not read.
//   • title       a label beside the name ("External CA"), for the screens; nothing here reads it.
// The plant `role` in the token is never consulted: five plant logins are `admin`, and none of that is a right to the books
// of account. A login with no row for a book sees nothing of that book.
//
// Looked up per request, like access.js: the token carries only id, name and role, grants change mid-session, and the answer
// is held a few seconds per server instance. A grant that changes on THIS instance is forgotten at once (gaForgetAccess,
// called by the routes that grant and revoke); on another instance it is out of date for 10 s at most, and so is a grant
// that expires at midnight.

import { q } from './db.js';
import { withoutLedger } from './data-tables.js';
import { gaCan, gaRolesWith } from './ga-rules.js';
import { gaError } from './ga-errors.js';
import { plantDateStr } from './plant-calendar.js';

const HOLD_MS = 10_000;
const held = new Map();   // user id -> { at, grants }
const GA_INT4_MAX = 2_147_483_647;

// What a scoped grant is told when a route needs the whole book (design §7: a non-empty scope is refused unless the route
// filters to it). The code is GA_FORBIDDEN, as every refusal of a right is.
const GA_SCOPED_REFUSAL = "This login's access to these books is limited to some departments, and this needs the whole book. Ask the MD.";

export function gaForgetAccess(userId = null) {
  if (userId == null) held.clear(); else held.delete(Number(userId));
}

// A grant's scope as the routes read it, frozen: {} for no limit, or { dimension_values: [value ids] }, the ids whole numbers,
// once each, in order. A scope that names no values (absent, null, or an empty list) is no limit. One that names them in a
// shape that cannot be read, a list with something in it that is not an id, or something that is not a list, keeps the ids it
// can read and stays a limit, possibly to nothing: an unreadable scope never becomes the whole book. PURE.
export function gaScopeOf(scope) {
  const raw = scope !== null && typeof scope === 'object' ? scope.dimension_values : undefined;
  if (raw == null || (Array.isArray(raw) && raw.length === 0)) return Object.freeze({});
  const ids = (Array.isArray(raw) ? raw : [])
    .map(v => (typeof v === 'number' ? v : (typeof v === 'string' && /^[0-9]{1,10}$/.test(v) ? Number(v) : NaN)))
    .filter(n => Number.isInteger(n) && n >= 1 && n <= GA_INT4_MAX);
  return Object.freeze({ dimension_values: Object.freeze([...new Set(ids)].sort((a, b) => a - b)) });
}

// Whether a grant is limited to some dimension values (its scope names any). PURE.
export const gaIsScoped = grant => Array.isArray(grant?.scope?.dimension_values);

// What one login holds, as a Map of book id -> { roles, can_export, scope }. Always a Map: a login with no grants (or no valid
// id at all) gets an empty one, which refuses everything. A grant past its expires_on, by the plant's own date, is not read.
//
// Read outside the request's ledger (data-tables.js), as access.js does for `users`: who may ask is not part of any answer, and
// a read of ga_access here would tie every cached General Accounting response to that table. (GET /general-accounting/me, whose
// answer IS the grants, reads ga_access in the ledger itself.)
//
// The cache holds frozen entries and hands each caller its own Map, so nothing a caller does to what it was given can change
// what the next request is told.
export async function gaAccessOf(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) return new Map();
  const hit = held.get(id);
  if (hit && Date.now() - hit.at < HOLD_MS) return new Map(hit.grants);
  const rows = await withoutLedger(() => q(
    `SELECT book_id, roles, can_export, scope FROM ga_access
      WHERE user_id = $1 AND (expires_on IS NULL OR expires_on >= $2)`, [id, plantDateStr()]));
  const grants = new Map(rows.map(r => [r.book_id, Object.freeze({
    roles: Object.freeze([...r.roles]), can_export: r.can_export, scope: gaScopeOf(r.scope),
  })]));
  held.set(id, { at: Date.now(), grants });
  return new Map(grants);
}

// Whether a route takes a scoped grant: 'refuse' (the default: it answers about the whole book) or 'allow' (it filters to the
// grant's scope itself). Anything else is a bug in the route.
function gaScopedOption(scoped) {
  if (scoped !== 'refuse' && scoped !== 'allow') throw new Error(`gaRequire: scoped is 'refuse' or 'allow', not ${JSON.stringify(scoped)}`);
  return scoped;
}

// The caller's grant on a book, with its scope, or a 403. `cap` is a capability of the caps.js table (view, enter, ledger,
// import, approve, admin, reconcile, compliance, rule_propose, rule_review, budget, collaborate, assign, integrate, audit). A
// login with no grant on the book and one whose grant lacks the capability get the same answer, so a refusal never says
// whether a book exists. A grant limited to some dimension values (design §7) is refused too, in a sentence that says why,
// unless the route passes { scoped: 'allow' }; such a route reads grant.scope.dimension_values and answers within them.
export async function gaRequire(req, cap, bookId, { scoped = 'refuse' } = {}) {
  const takesScoped = gaScopedOption(scoped) === 'allow';
  const grant = (await gaAccessOf(req.user?.id)).get(Number(bookId));
  if (!grant || !gaCan(grant.roles, cap)) throw gaError(403, 'GA_FORBIDDEN');
  if (gaIsScoped(grant) && !takesScoped) throw gaError(403, 'GA_FORBIDDEN', GA_SCOPED_REFUSAL);
  return grant;
}

// The book of a voucher, an import or an activity row that a route names by its id (`id`: a row id already read, or null
// for none), when the caller may see that book. A row that is not there and a row in a book the caller holds no view on
// are the same 404 GA_NOT_FOUND, so a refusal never says whether it is there. A scoped grant sees no such row here unless the
// caller passes { scoped: 'allow' } (the voucher view decides a scoped login's vouchers one by one, gaVoucherView). What the
// caller may do with a row it can see is gaRequire's to say next, for the book this returns. Read through the pool, before
// any transaction.
const GA_BOOK_OF = Object.freeze({
  voucher: 'SELECT book_id FROM ga_vouchers WHERE id = $1',
  import: 'SELECT book_id FROM ga_imports WHERE id = $1',
  activity: 'SELECT book_id FROM ga_audit_log WHERE id = $1',
});
export async function gaSeenBookOf(kind, id, req, { scoped = 'refuse' } = {}) {
  const takesScoped = gaScopedOption(scoped) === 'allow';
  const row = id == null ? null : (await q(GA_BOOK_OF[kind], [id]))[0];
  const grant = row ? (await gaAccessOf(req.user?.id)).get(row.book_id) : undefined;
  if (!grant || !gaCan(grant.roles, 'view') || (gaIsScoped(grant) && !takesScoped)) throw gaError(404, 'GA_NOT_FOUND');
  return row.book_id;
}

// The caller's grants that hold `cap`, by book id, in id order: [[bookId, grant], …]. A scoped grant is left out unless the
// caller passes { scoped: 'allow' }, and then the caller filters each book to its grant's scope.
export async function gaGrantsFor(req, cap = 'view', { scoped = 'refuse' } = {}) {
  const takesScoped = gaScopedOption(scoped) === 'allow';
  const grants = await gaAccessOf(req.user?.id);
  return [...grants].filter(([, g]) => gaCan(g.roles, cap) && (takesScoped || !gaIsScoped(g))).sort((a, b) => a[0] - b[0]);
}

// The books the caller holds `cap` on, by id, for the routes that list across books and must stay inside them (the vouchers
// list, the reports, the activity log). A scoped grant's book is one of them only with { scoped: 'allow' }.
export async function gaBookIdsFor(req, cap = 'view', { scoped = 'refuse' } = {}) {
  return (await gaGrantsFor(req, cap, { scoped })).map(([bookId]) => bookId);
}

// The active logins whose grant on a book holds `approve` (approver or owner), unexpired and not limited to some departments:
// who is told when an entry waits. It takes the transaction's `qc` and nothing else: the posting transactions that call it
// hold the pool's only client on Vercel, so a pool query from inside one would wait for it forever.
export async function gaApproverIds(bookId, qc) {
  if (typeof qc !== 'function') throw new TypeError("gaApproverIds needs the transaction's qc");
  const rows = await qc(
    `SELECT a.user_id FROM ga_access a JOIN users u ON u.id = a.user_id
      WHERE a.book_id = $1 AND a.roles && $2::text[] AND u.active = 1
        AND (a.expires_on IS NULL OR a.expires_on >= $3)
        AND (a.scope -> 'dimension_values' IS NULL OR a.scope -> 'dimension_values' IN ('null'::jsonb, '[]'::jsonb))
      ORDER BY a.user_id`, [bookId, gaRolesWith('approve'), plantDateStr()]);
  return rows.map(r => r.user_id);
}
