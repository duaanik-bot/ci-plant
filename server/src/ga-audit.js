// One line in General Accounting's own audit trail (spec §8.3). Every write in General Accounting appends one, in the same
// transaction as the write, so a change and its record commit or roll back together. The table is
// append-only (spec §7.2), which is why this file only ever inserts.
//
// It takes the transaction's `qc`, never the pool: with one pool client (Vercel), a pool call made inside
// a transaction waits for the client the transaction is holding.
//
// `userId` is users.id, stored bare as everywhere in General Accounting, and null for an action by the system (setup).
// `before` and `after` are anything JSON can hold. They are written as JSON text and cast, never handed to
// node-pg as objects: node-pg turns a JS array into a Postgres array literal, which is not JSON.
// `source` is where the change came from (design 2026-11-20 §5, §6.1): a person on a screen ('ui', the default), an
// automation run, an import, an outside integration, the system itself, or the API. A source the table does not take is a
// bug in the caller, refused here before the database is asked.
export const GA_AUDIT_SOURCES = Object.freeze(['ui', 'automation', 'import', 'integration', 'system', 'api']);

export async function gaAudit(qc, {
  bookId, entity, entityId = null, action, userId = null, userName, reason = null, before = null, after = null, source = 'ui',
}) {
  if (!GA_AUDIT_SOURCES.includes(source)) {
    throw new Error(`An audit row's source is one of ${GA_AUDIT_SOURCES.join(', ')}, not ${JSON.stringify(source)}`);
  }
  await qc(
    `INSERT INTO ga_audit_log (book_id, entity, entity_id, action, user_id, user_name, reason, before, after, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
    [bookId, entity, entityId, action, userId, userName, reason, gaJson(before), gaJson(after), source]);
}

// Absent is SQL NULL, not the JSON value null, so "no before" reads the same everywhere.
const gaJson = value => (value == null ? null : JSON.stringify(value));
