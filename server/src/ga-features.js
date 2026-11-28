// General Accounting — a book's feature switches (Core slice S8, master design row C1: Tally's F11, "Company features"; Setup › Features).
//
// What a book uses, switched on and off per book: GST, TDS, TCS, bill-wise details, dimensions, budgets, cheques, fixed assets, the
// document inbox, ERP postings, and multi-currency (off: it comes in a later build). The table of features and their defaults is
// client/src/lib/general-accounting/core.js GA_FEATURES, the ONE definition the screens read too. ga_books.features keeps what a
// person set; gaFeaturesOf lays it over the defaults. A switch only decides what the screens offer: nothing recorded is deleted or
// hidden from the books, the reports or an export, and switching a feature back on finds everything as it was. The other slices read a
// book's switches with gaBookFeatures (server) or useGaFeatures (client: components/general-accounting/core/useGaFeatures.js).
//
// A change is the admin's (the route asks), takes the book's row FOR NO KEY UPDATE (two admins at once go one after the other; a posting
// only key-shares the book, so it never waits), and is audited: entity 'book', action 'features', the switches before and after.

import { one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { GA_FEATURES, gaFeatureChanges, gaFeatureOf, gaFeaturesOf } from '../../client/src/lib/general-accounting/core.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// A book's switches, every feature present (true or false). `run` is a transaction's oc when the caller is inside one (never the
// pool inside a transaction), else the pool's `one`. A book that is not there is a 404.
export async function gaBookFeatures(bookId, run = one) {
  const id = gaIdOf(bookId);
  const row = id == null ? null : await run('SELECT features FROM ga_books WHERE id = $1', [id]);
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  return gaFeaturesOf(row.features);
}

// What records of a book a feature serves, counted, for the sentence that warns before it is switched off ("nothing is deleted").
// Only the Foundation's tables, which every copy of the books has.
const GA_IN_USE_SQL = `
SELECT (SELECT COUNT(*)::int FROM ga_voucher_taxes t WHERE t.book_id = $1 AND t.tax_kind = 'gst') AS gst,
       (SELECT COUNT(*)::int FROM ga_voucher_taxes t WHERE t.book_id = $1 AND t.tax_kind = 'tds') AS tds,
       (SELECT COUNT(*)::int FROM ga_voucher_taxes t WHERE t.book_id = $1 AND t.tax_kind = 'tcs') AS tcs,
       (SELECT COUNT(*)::int FROM ga_bills b WHERE b.book_id = $1 AND b.status = 'open') AS bill_wise,
       (SELECT COUNT(*)::int FROM ga_dimensions d WHERE d.book_id = $1 AND d.active) AS dimensions,
       (SELECT COUNT(*)::int FROM ga_budgets b WHERE b.book_id = $1 AND b.status <> 'archived') AS budgets,
       (SELECT COUNT(*)::int FROM ga_documents d WHERE d.book_id = $1) AS documents_inbox,
       (SELECT COUNT(*)::int FROM ga_posting_rules r WHERE r.book_id = $1 AND r.enabled) AS integrations`;
const GA_IN_USE_WORDS = {
  gst: 'GST rows on vouchers', tds: 'TDS rows on vouchers', tcs: 'TCS rows on vouchers', bill_wise: 'open bills',
  dimensions: 'dimensions switched on', budgets: 'budgets', documents_inbox: 'documents', integrations: 'posting rules switched on',
};

// The Features screen's read: the switches, the table they come from, who changed them last, and what each serves now.
export async function gaFeaturesView(bookId) {
  const id = gaIdOf(bookId);
  const row = id == null ? null : await one('SELECT id, code, name, features, features_updated_by, features_updated_at FROM ga_books WHERE id = $1', [id]);
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  const used = await one(GA_IN_USE_SQL, [id]);
  return {
    book: { id: row.id, code: row.code, name: row.name },
    features: gaFeaturesOf(row.features),
    catalogue: GA_FEATURES,
    in_use: Object.fromEntries(Object.keys(GA_IN_USE_WORDS).map(k => [k, used?.[k] ?? 0])),
    updated_by: row.features_updated_by,
    updated_at: row.features_updated_at,
  };
}

// Switch a book's features (body: { features: { <key>: true | false, … } }): only the keys sent move. Refused: a body that is not an
// object of switches (400), a key that is not a feature (400, naming it), a value that is not true or false (400), a feature of a later
// build switched on (400). Answers { features, changes, warnings }: the switches as they now stand, what moved, and for each feature
// switched off with records behind it, the sentence that says those records stay.
export async function gaSetFeatures(qc, oc, bookId, input, actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('gaSetFeatures needs to know who is acting: pass { id, name }');
  const by = { id: Number.isSafeInteger(actor.id) ? actor.id : null, name };
  const asked = input?.features;
  if (asked === null || typeof asked !== 'object' || Array.isArray(asked)) throw gaBad('Send the switches as { features: { gst: true, … } }.', 'features');
  for (const [key, value] of Object.entries(asked)) {
    const f = gaFeatureOf(key);
    if (!f) throw gaBad(`${key} isn't a feature of General Accounting.`, `features.${key}`);
    if (typeof value !== 'boolean') throw gaBad(`${f.label} is switched on or off: true or false.`, `features.${key}`);
    if (f.locked && value !== f.default) throw gaBad(`${f.label} comes in a later build of General Accounting, so it can't be switched on yet.`, `features.${key}`);
  }
  const id = gaIdOf(bookId);
  const row = id == null ? null : await oc('SELECT id, features FROM ga_books WHERE id = $1 FOR NO KEY UPDATE', [id]);
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  const before = gaFeaturesOf(row.features);
  const kept = { ...(row.features ?? {}) };
  for (const [key, value] of Object.entries(asked)) if (!gaFeatureOf(key).locked) kept[key] = value;
  const after = gaFeaturesOf(kept);
  const changes = gaFeatureChanges(before, after);
  if (!changes.length) return { features: after, changes, warnings: [] };

  await oc(
    'UPDATE ga_books SET features = $2::jsonb, features_updated_by = $3, features_updated_at = now() WHERE id = $1 RETURNING id',
    [id, JSON.stringify(kept), by.name]);
  await gaAudit(qc, {
    bookId: id, entity: 'book', entityId: id, action: 'features', userId: by.id, userName: by.name,
    before: { features: before }, after: { features: after, changes },
  });
  const used = await oc(GA_IN_USE_SQL, [id]);
  const warnings = changes
    .filter(c => !c.to && (used?.[c.key] ?? 0) > 0)
    .map(c => ({
      key: c.key,
      message: `${c.label} is off. Its ${used[c.key]} ${GA_IN_USE_WORDS[c.key]} stay in the books, the reports and the exports; switch it back on to work with them again.`,
    }));
  return { features: after, changes, warnings };
}
