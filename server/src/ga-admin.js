// General Accounting — who may do what, and when an Approver is needed: the writes behind Setup → Approval Rules and
// Setup → Access (spec §6.8, §8.1, §8.3), and the two lists those screens read.
//
// A write takes the `qc` / `oc` of the transaction its route opened, and uses nothing else: the pool is one client
// on Vercel, and a pool call made while the transaction holds it would wait for it forever. The route has already
// asked gaRequire for the admin right on the row's book, BEFORE it opened the transaction. Each write appends ONE
// gaAudit row in the same transaction, with before and after, so a change and its record commit or roll back
// together; a call that changes nothing writes nothing and says nothing. Only the two lists (gaListRules,
// gaListAccess) read through the pool, inside the request's ledger (data-tables.js), so a browser's copy of either
// is voided the moment a rule, a grant or a login changes.
//
// Not here: the 10 s hold of who-may-do-what (ga-access.js). A function in this file runs INSIDE the
// transaction and cannot know when it commits, so the route forgets the login's held grants (gaForgetAccess) once
// the transaction has returned. gaGrantAccess and gaRevokeAccess hand back the grant, user_id included, for that.
//
// What each writes to the audit log (entity / action):
//   • rule   / edit    before and after are { rule_key, mode, limit_paise }
//   • access / grant   a new grant, or a change to one: a grant is an upsert on (user, book). before is null for a new one
//   • access / revoke  before is the grant that went, after is null
// An access snapshot is { user_id, user_name, email, roles, can_export }: what ga-setup.js writes for a grant, with the
// login's name added (the name is null if the login has since been deleted), and the grant's terms where it has them.
//
// The terms of a grant (design 2026-11-20 §6.1, the Collaboration and access slice): `scope`, the department values it is limited
// to ({ dimension_values: [ids] }, each a value of the grant's own book; {} is the whole book), `expires_on`, its last day (an
// expired grant is no grant, ga-access.js), and `title`, a label beside the name ("External CA"). A grant shows and logs a term
// only when it has one (as ga-setup.js does for a title), so a grant without terms reads exactly as it always has. A body may leave
// any term out, and then the grant keeps what it has (a new grant: none), as it does for can_export (R31); a last day that is
// being set must be today or later (one in the past would end the access at once: that is a revoke). collab.js checks the shapes.
//
// The limit of a rule is NUMERIC in rupees in the table and whole paise everywhere else (gaToPaise, gaFromPaise),
// so it goes in as a safe integer and comes out as one. It is also kept under GA_MAX_PAISE, as every typed amount is:
// above about ₹70 lakh crore a double can no longer hold a rupee amount to the paisa, and a limit read back one paisa
// out (or as an unsafe integer, which gaNeedsApproval refuses) would stop every payment in the book.
//
// The last admin. A book needs at least one General Accounting Admin, or nobody could change a rule, a grant or a group in it
// again (GA_LAST_ADMIN). An admin, since the nine roles, is a grant that holds the admin capability (admin or owner, caps.js)
// for the whole book and with no last day (collab.js gaRunsTheBook): a grant limited to some departments administers
// nothing, and one with a last day would one day leave nobody. So no grant stops being one, whether by losing the role, by
// being limited, by being given a last day, or by being revoked, unless another grant on the book is one too, for a login that
// is switched on (a login that is switched off cannot sign in, so the role on its grant counts for nothing). Two admins removing each other at the same moment must not
// both pass, so before counting, ALL the book's grants are locked FOR UPDATE, in id order: two of these meet at the
// first grant and never each hold one the other waits for. The count is its own statement, taken once the locks are
// won, so the second sees whatever the first committed. Nothing else locks these rows (posting only reads them), and
// the guard takes no lock of its own on any other table.

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { GA_ROLES, gaRolesWith } from './ga-rules.js';
import { q } from './db.js';
import { plantDateStr } from './plant-calendar.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { gaRunsTheBook, gaScopeIds, gaTermsChange, gaTermsPastProblem } from '../../client/src/lib/general-accounting/collab.js';

const GA_RULE_MODES = Object.freeze(['always', 'above_limit', 'never']);
const GA_RULE_COLS = 'id, book_id, rule_key, mode, limit_amount, updated_by, updated_at';

// A grant as the screens read it: the login's name and email come from users, read here and never written. A
// grant whose login has been deleted still lists (the join is a LEFT one), so that an admin can revoke it.
const GA_GRANT_COLS = 'a.id, a.user_id, u.name AS user_name, u.email, a.book_id, a.roles, a.can_export, a.scope, a.expires_on, a.title';
const GA_GRANT_FROM = 'FROM ga_access a LEFT JOIN users u ON u.id = a.user_id';

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────

// 400. `field` names what is wrong so a form can say where; it goes in `body`, as every structured field does.
const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting, the way the audit log wants it. A write with nobody to blame is a bug in the caller.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A General Accounting write needs to know who is acting: pass { id, name }');
  return { id: Number.isInteger(actor.id) ? actor.id : null, name };
}

// ── Approval rules ───────────────────────────────────────────────────────────────────────────

// What a rule's body must say: when an Approver is needed, and above what. The limit goes with the mode
// 'above_limit' and with no other, which is what the table's CHECK says too: the limit is set if and only if the
// mode is above_limit. An absent limit and a null one are the same nothing. Returns { mode, limit_paise }.
export function gaRuleChange(input) {
  const { mode, limit_paise } = input ?? {};
  if (typeof mode !== 'string' || !GA_RULE_MODES.includes(mode)) {
    throw gaBad('Say when an Approver is needed: always, above_limit or never.', 'mode');
  }
  const hasLimit = limit_paise !== undefined && limit_paise !== null;
  if (mode !== 'above_limit') {
    if (hasLimit) throw gaBad('Only a rule that applies above a limit has a limit. Leave it out for always and never.', 'limit_paise');
    return { mode, limit_paise: null };
  }
  if (!hasLimit) throw gaBad('A rule that applies above a limit needs the limit.', 'limit_paise');
  if (!Number.isSafeInteger(limit_paise) || limit_paise < 0 || limit_paise >= GA_MAX_PAISE) {
    throw gaBad('The limit must be a whole number of paise, 0 or more, and under ₹1 lakh crore.', 'limit_paise');
  }
  return { mode, limit_paise };
}

// A rule as the API says it: the limit in whole paise, and null for a mode with none.
export function gaRuleOut(row) {
  return {
    id: row.id, book_id: row.book_id, rule_key: row.rule_key, mode: row.mode,
    limit_paise: row.limit_amount == null ? null : gaToPaise(row.limit_amount),
    updated_by: row.updated_by, updated_at: row.updated_at,
  };
}

const gaRuleSnapshot = rule => ({ rule_key: rule.rule_key, mode: rule.mode, limit_paise: rule.limit_paise });

// A book's rules, in the order they were made, which is the order of the spec's table (setup inserts them so).
export async function gaListRules(bookId) {
  const rows = await q(`SELECT ${GA_RULE_COLS} FROM ga_approval_rules WHERE book_id = $1 ORDER BY id`, [bookId]);
  return { rules: rows.map(gaRuleOut) };
}

// Change when an Approver is needed for one rule. The rule is locked FOR NO KEY UPDATE, so two admins editing it at
// the same moment go one after the other and the second one's `before` is what the first left. Posting reads a rule
// without locking it, so an edit never makes a posting wait. A save that changes nothing writes nothing.
export async function gaUpdateRule(qc, oc, ruleId, input, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(ruleId);
  if (id == null) throw gaMissing();
  const next = gaRuleChange(input);

  const found = await oc(`SELECT ${GA_RULE_COLS} FROM ga_approval_rules WHERE id = $1 FOR NO KEY UPDATE`, [id]);
  if (!found) throw gaMissing();
  const before = gaRuleOut(found);
  if (before.mode === next.mode && before.limit_paise === next.limit_paise) return before;

  const after = gaRuleOut(await oc(
    `UPDATE ga_approval_rules SET mode = $2, limit_amount = $3::numeric, updated_by = $4, updated_at = now()
      WHERE id = $1 RETURNING ${GA_RULE_COLS}`,
    [id, next.mode, next.limit_paise == null ? null : gaFromPaise(next.limit_paise), by.name]));
  await gaAudit(qc, {
    bookId: after.book_id, entity: 'rule', entityId: id, action: 'edit', userId: by.id, userName: by.name,
    before: gaRuleSnapshot(before), after: gaRuleSnapshot(after),
  });
  return after;
}

// ── Access ───────────────────────────────────────────────────────────────────────────────────

// The roles a grant holds: a non-empty list of roles General Accounting knows, once each, in the order of GA_ROLES, so the
// same set is always stored (and compared) the same way. Anything else is a 400.
export function gaRolesOf(value) {
  const list = Array.isArray(value) ? Array.from(value) : [];
  if (list.length === 0) throw gaBad('Pick at least one role.', 'roles');
  if (!list.every(role => typeof role === 'string' && GA_ROLES.includes(role))) {
    throw gaBad(`A role is one of ${GA_ROLES.join(', ')}.`, 'roles');
  }
  return GA_ROLES.filter(role => list.includes(role));
}

const gaSameRoles = (a, b) => a.length === b.length && b.every(role => a.includes(role));

// A grant's terms, only those it has: { scope? , expires_on?, title? } (see the header).
const gaTermsShown = grant => ({
  ...(gaScopeIds(grant?.scope).length ? { scope: { dimension_values: gaScopeIds(grant.scope) } } : {}),
  ...(grant?.expires_on ? { expires_on: grant.expires_on } : {}),
  ...(grant?.title ? { title: grant.title } : {}),
});

// A grant as the list and the answers say it: the seven fields every grant has, and its terms where it has them.
const gaGrantOut = row => (row ? {
  id: row.id, user_id: row.user_id, user_name: row.user_name, email: row.email, book_id: row.book_id, roles: row.roles, can_export: row.can_export,
  ...gaTermsShown(row),
} : null);

const gaGrantSnapshot = grant => ({
  user_id: grant.user_id, user_name: grant.user_name, email: grant.email, roles: grant.roles, can_export: grant.can_export,
  ...gaTermsShown(grant),
});

// Two grants hold the same terms: the same departments, the same last day, the same title.
const gaSameTerms = (a, b) => JSON.stringify(gaScopeIds(a?.scope)) === JSON.stringify(gaScopeIds(b?.scope))
  && (a?.expires_on ?? null) === (b?.expires_on ?? null) && (a?.title ?? null) === (b?.title ?? null);

// The grants on the books named, with the login behind each, and every login that can be given one (those switched
// on). The caller has worked out the books: only those it administers are passed.
export async function gaListAccess(bookIds) {
  const grants = await q(
    `SELECT ${GA_GRANT_COLS} ${GA_GRANT_FROM}
      WHERE a.book_id = ANY($1::int[])
      ORDER BY a.book_id, lower(u.name), a.id`, [bookIds]);
  const users = await q('SELECT id, name, email, role FROM users WHERE active = 1 ORDER BY lower(name), id');
  return { grants: grants.map(gaGrantOut), users };
}

// Hold every grant of the book until this transaction ends. See the header: this is what makes the count below true.
const gaLockBookAccess = (qc, bookId) => qc('SELECT id FROM ga_access WHERE book_id = $1 ORDER BY id FOR UPDATE', [bookId]);

// This grant is about to stop being an admin of the book (see the header: the admin capability, the whole book, no last day).
// 409 GA_LAST_ADMIN unless another grant on the book is one, for a login that is switched on. `why` says what would take it away:
// 'role' (the role goes, or the grant does) is the code's own sentence; 'terms' (a limit or a last day) says so. Call it with the
// book's grants locked.
async function gaKeepAnAdmin(oc, bookId, grantId, why = 'role') {
  const { others } = await oc(
    `SELECT COUNT(*)::int AS others
       FROM ga_access a JOIN users u ON u.id = a.user_id
      WHERE a.book_id = $1 AND a.id <> $2 AND a.roles && $3::text[] AND u.active = 1
        AND a.expires_on IS NULL
        AND (a.scope -> 'dimension_values' IS NULL OR a.scope -> 'dimension_values' IN ('null'::jsonb, '[]'::jsonb))`,
    [bookId, grantId, gaRolesWith('admin')]);
  if (others === 0) {
    throw gaError(409, 'GA_LAST_ADMIN', why === 'terms'
      ? 'Every book needs at least one General Accounting Admin for the whole book and with no last day. Make someone else such an admin first.'
      : undefined);
  }
}

// Give a login its roles in a book, or change them: one grant per (login, book). The roles are written whole: what is
// sent replaces what was there. Export is the one field a body may leave out (ruling R31): a grant that is new exports
// (true, the table's own default), and a grant that exists keeps what it has, so widening someone's roles can never
// switch back on an export an admin turned off. ga-setup.js never does either. Only an explicit true does, and
// that is a change like any other. The terms (scope, expires_on, title; see the header) may be left out the same way: each is
// kept from the grant, and a new grant has none. A department a scope names must be a dimension value of this book (400, field
// scope), and a last day being set must not be past (400, field expires_on). The login must exist and be switched on (400).
// Taking the book's last admin away, by its role or by a limit or a last day, is GA_LAST_ADMIN (409). A grant that is already
// exactly this writes nothing. Returns the grant, as the list shows it.
export async function gaGrantAccess(qc, oc, input, actor) {
  const by = gaWho(actor);
  const { user_id, book_id, roles, can_export } = input ?? {};
  const userId = gaIdOf(user_id);
  if (userId == null) throw gaBad('Say which login this is for.', 'user_id');
  const bookId = gaIdOf(book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const held = gaRolesOf(roles);
  if (can_export !== undefined && typeof can_export !== 'boolean') throw gaBad('can_export must be true or false.', 'can_export');
  const asked = gaTermsChange(input ?? {});
  if (!asked.ok) throw gaBad(asked.message, asked.field);
  const sent = key => Object.prototype.hasOwnProperty.call(asked.terms, key);

  const user = await oc('SELECT id, name, email FROM users WHERE id = $1 AND active = 1', [userId]);
  if (!user) throw gaBad("That login doesn't exist or is switched off.", 'user_id');
  if (!await oc('SELECT id FROM ga_books WHERE id = $1', [bookId])) throw gaMissing();
  const askedIds = gaScopeIds(asked.terms.scope);
  if (askedIds.length) {
    const known = await qc('SELECT id FROM ga_dimension_values WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, askedIds]);
    if (known.length !== askedIds.length) throw gaBad("A department in the scope isn't one of this book's dimension values.", 'scope');
  }

  await gaLockBookAccess(qc, bookId);
  const had = gaGrantOut(await oc(`SELECT ${GA_GRANT_COLS} ${GA_GRANT_FROM} WHERE a.user_id = $1 AND a.book_id = $2`, [userId, bookId]));
  const canExport = can_export ?? had?.can_export ?? true;          // sent, else what the grant has (read under the lock), else a new grant's true
  const terms = {                                                    // the same for each term: sent, else what the grant has, else none
    scope: sent('scope') ? asked.terms.scope : (had?.scope ?? {}),
    expires_on: sent('expires_on') ? asked.terms.expires_on : (had?.expires_on ?? null),
    title: sent('title') ? asked.terms.title : (had?.title ?? null),
  };
  const late = gaTermsPastProblem(terms, had, plantDateStr());
  if (late) throw gaBad(late, 'expires_on');
  if (had && gaSameRoles(had.roles, held) && gaSameTerms(had, terms) && had.can_export === canExport) return had;
  if (had && gaRunsTheBook(had) && !gaRunsTheBook({ roles: held, ...terms })) {
    await gaKeepAnAdmin(oc, bookId, had.id, gaRunsTheBook({ roles: held }) ? 'terms' : 'role');
  }

  const scopeIds = gaScopeIds(terms.scope);
  const row = await oc(
    `INSERT INTO ga_access (user_id, book_id, roles, can_export, granted_by, scope, expires_on, title)
     VALUES ($1, $2, $3::text[], $4, $5, $6::jsonb, $7, $8)
     ON CONFLICT (user_id, book_id) DO UPDATE
       SET roles = EXCLUDED.roles, can_export = EXCLUDED.can_export, granted_by = EXCLUDED.granted_by,
           scope = EXCLUDED.scope, expires_on = EXCLUDED.expires_on, title = EXCLUDED.title, updated_at = now()
     RETURNING id`,
    [userId, bookId, held, canExport, by.name, JSON.stringify(scopeIds.length ? { dimension_values: scopeIds } : {}), terms.expires_on, terms.title]);
  const after = { id: row.id, user_id: user.id, user_name: user.name, email: user.email, book_id: bookId, roles: held, can_export: canExport };
  const grant = gaGrantOut({ ...after, ...terms });
  await gaAudit(qc, {
    bookId, entity: 'access', entityId: row.id, action: 'grant', userId: by.id, userName: by.name,
    before: had && gaGrantSnapshot(had), after: gaGrantSnapshot(grant),
  });
  return grant;
}

// Take a grant away. Revoking the book's last admin (see the header) is GA_LAST_ADMIN (409). A grant that is already gone is a 404.
// Returns the grant that went, with its user_id, for the route to forget what it held for that login.
export async function gaRevokeAccess(qc, oc, grantId, actor) {
  const by = gaWho(actor);
  const id = gaIdOf(grantId);
  if (id == null) throw gaMissing();
  const found = await oc('SELECT book_id FROM ga_access WHERE id = $1', [id]);
  if (!found) throw gaMissing();

  await gaLockBookAccess(qc, found.book_id);
  const had = gaGrantOut(await oc(`SELECT ${GA_GRANT_COLS} ${GA_GRANT_FROM} WHERE a.id = $1`, [id]));
  if (!had) throw gaMissing();                                  // revoked by someone else while this waited
  if (gaRunsTheBook(had)) await gaKeepAnAdmin(oc, had.book_id, id);

  await qc('DELETE FROM ga_access WHERE id = $1', [id]);
  await gaAudit(qc, {
    bookId: had.book_id, entity: 'access', entityId: id, action: 'revoke', userId: by.id, userName: by.name,
    before: gaGrantSnapshot(had), after: null,
  });
  return had;
}
