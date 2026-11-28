// General Accounting — the tax rules in force, read from the database (design 2026-11-20 §5, §8.0 item 4). ga-tax.js does the
// sums and gaActiveRule picks one rule from a list; this reads the list. Only an ACTIVE rule ever drives a calculation: one that
// is proposed, rejected or retired is never returned, so a rate nobody has reviewed cannot reach a voucher (design §2 anti-goals).
//
// It takes the transaction's `qc` (the pool is one client on Vercel: a pool call made inside a transaction waits for the client
// the transaction is holding). A read route outside any transaction may pass the pool's q, as the routes pass it to
// gaGroupKinds.

import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';

// The areas a rule belongs to, as ga_tax_rules.area takes them.
export const GA_TAX_AREAS = Object.freeze(['gst_rate', 'gst_supply', 'gst_return', 'einvoice', 'ewaybill', 'itc', 'tds_rate', 'tds_return',
  'tds_deposit', 'tcs_rate', 'calendar', 'other']);

const GA_RULE_COLS = `id, book_id, jurisdiction, area, rule_key, version, title, params, applicability, effective_from, effective_to,
  source_title, source_url, source_kind, last_verified_on, verified_by, confidence, status, reviewed_by, reviewed_at, supersedes_id`;

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// The book's active rules in force on `date` (YYYY-MM-DD): their window holds the day, effective_from and effective_to both
// inclusive, effective_to null for open-ended. With `area` (one of GA_TAX_AREAS), that area's only. Ordered by rule_key, the
// newest version first, so gaActiveRule (ga-tax.js) can take the first of a key.
export async function gaActiveRules(qc, bookId, { area = null, date } = {}) {
  const book = gaIdOf(bookId);
  if (book == null) throw gaBad('Say which book the rules are for.', 'book_id');
  if (!gaIsValidDate(date)) throw gaError(400, 'GA_BAD_DATE', "The rules' date isn't a valid date. Write it as YYYY-MM-DD.", { field: 'date' });
  if (area !== null && !GA_TAX_AREAS.includes(area)) throw gaBad(`A rule's area is one of ${GA_TAX_AREAS.join(', ')}.`, 'area');
  return qc(
    `SELECT ${GA_RULE_COLS} FROM ga_tax_rules
      WHERE book_id = $1 AND status = 'active' AND ($2::text IS NULL OR area = $2::text)
        AND effective_from <= $3::text AND (effective_to IS NULL OR effective_to >= $3::text)
      ORDER BY rule_key, version DESC, id DESC`, [book, area, date]);
}
