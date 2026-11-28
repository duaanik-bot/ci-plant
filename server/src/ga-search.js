// General Accounting — the shell's two reads (master design 2026-11-20 §3, §5; S9): the Gateway's Attention strip and the global
// search behind Alt+F, Alt+G and Ctrl+G. Both only read, so both go through the pool (a plain read is what lets the response carry
// the tables it was built from, data-tables.js, and so be cached until one of them changes), after the route's gaRequire.
//
//   gaAttention(q, { bookId, grant, userId, on })   what needs this login in one book, as on a day (the Gateway's current date)
//   gaSearch(q, { bookId, grant, text, limit })     ledgers and parties, vouchers, bills and documents that match a search
//
// `q` is db.js' q (rows) or a transaction's qc: the same function shape. `grant` is gaRequire's answer for the book.
//
// A grant limited to some departments (design §7, a department head) is answered within its scope, the way the vouchers list is:
//   • vouchers: only those with a line tagged with one of the grant's dimension values (the same test gaListVouchers makes);
//   • bills and documents: only those a voucher in its scope raised or is linked to;
//   • ledgers and parties: none (the chart of accounts is a whole-book read, which such a grant is refused);
//   • the attention strip: its own drafts, tasks and the vouchers in scope; every whole-book figure is null ("not yours to see"),
//     never a count of things it could not open.
// Figures are counts and whole paise. Money is summed in the database (NUMERIC) and read back as text, so no float ever carries a
// rupee figure (db.js reads NUMERIC as a float).
import { gaError } from './ga-errors.js';
import { gaIsScoped } from './ga-access.js';
import { gaCan } from './ga-rules.js';
import { gaGroupKinds, gaIsPartyLedger } from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import { gaFromPaise, gaToPaiseTyped } from '../../client/src/lib/general-accounting/money.js';
import { GA_OWN_KINDS_OF_SOURCE } from '../../client/src/lib/general-accounting/trade.js';
import { GA_IMPORT_SOURCES } from '../../client/src/lib/general-accounting/compliance.js';

// The import sources as SQL text, for the attention strip's own entries: an imported document's form is not the book's own.
const GA_IMPORTED_SQL = GA_IMPORT_SOURCES.map(s => `'${s.replace(/'/g, "''")}'`).join(', ');

// The ERP sources and the own kinds they book (lib trade.js GA_OWN_KINDS_OF_SOURCE), as a VALUES list of fixed words for the attention SQL.
const GA_OWN_SOURCE_VALUES = Object.entries(GA_OWN_KINDS_OF_SOURCE).flatMap(([source, kinds]) => kinds.map(k => `('${source}', '${k}')`)).join(', ');

export const GA_SEARCH_MIN = 2;          // characters, unless the text is an amount
export const GA_SEARCH_MAX = 100;
export const GA_SEARCH_LIMIT = 8;        // rows per kind, by default
export const GA_SEARCH_LIMIT_MAX = 25;
export const GA_SEARCH_KINDS = Object.freeze(['parties', 'ledgers', 'vouchers', 'bills', 'documents']);

// The windows of the strip: payables falling due within a week are shown with the overdue ones, and compliance due within thirty days.
export const GA_PAYABLES_WINDOW_DAYS = 7;
export const GA_COMPLIANCE_WINDOW_DAYS = 30;

const bad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

// A day moved by whole days, in the calendar (no clock, no zone). PURE.
export function gaAddDays(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// NUMERIC text ('1234.50', '-0.05', '7') to whole paise, digit by digit: no float on the way. PURE.
export function gaPaiseOfText(text) {
  if (text == null) return 0;
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  if (!m) throw new Error(`Not an amount: ${String(text).slice(0, 30)}`);
  const paise = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' && paise !== 0 ? -paise : paise;
}

// The `on` a strip is asked for: a real day, or today at the plant when none is given. PURE apart from the clock.
export function gaAttentionDay(on) {
  if (on === undefined || on === null || on === '') return plantDateStr();
  if (!isDay(on)) throw bad('on must be a date written YYYY-MM-DD.', 'on');
  return on;
}

// What a search is for, read from what was typed. PURE.
//   text          the text, trimmed, every run of spaces one space
//   like          an ILIKE pattern for "contains", with ! escaping % _ and ! (used with ESCAPE '!')
//   code          the letters and digits only, in capitals: what a GSTIN or PAN is compared on ('03aaapz 1234c' finds 03AAAPZ1234C…)
//   amount_paise  the text read as an amount in rupees (₹ and Rs. allowed, Indian or Western grouping), or null
//   short         too little to search on: fewer than GA_SEARCH_MIN characters and not an amount
export function gaSearchTerms(text) {
  if (text !== undefined && text !== null && typeof text !== 'string') throw bad('q must be text.', 'q');
  const clean = (text ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length > GA_SEARCH_MAX) throw bad(`A search is at most ${GA_SEARCH_MAX} characters.`, 'q');
  let amount = null;
  const money = clean.replace(/^(₹|rs\.?|inr)\s*/i, '').replace(/\s*(\/-|dr|cr)$/i, '').trim();
  if (/^[0-9][0-9,]*(\.[0-9]{1,2})?$/.test(money)) {
    try { amount = gaToPaiseTyped(money); } catch { amount = null; }
    if (amount === 0) amount = null;
  }
  const code = clean.toUpperCase().replace(/[^0-9A-Z]/g, '');
  return Object.freeze({
    text: clean,
    like: `%${clean.replace(/[!%_]/g, '!$&')}%`,
    code,
    amount_paise: amount,
    short: clean.length < GA_SEARCH_MIN && amount === null,
  });
}

// How many rows of each kind: a whole number from 1 to GA_SEARCH_LIMIT_MAX, GA_SEARCH_LIMIT when none is given. PURE.
export function gaSearchLimit(limit) {
  if (limit === undefined || limit === null || limit === '') return GA_SEARCH_LIMIT;
  const n = typeof limit === 'number' ? limit : (/^[0-9]{1,3}$/.test(String(limit)) ? Number(limit) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > GA_SEARCH_LIMIT_MAX) throw bad(`limit is a whole number from 1 to ${GA_SEARCH_LIMIT_MAX}.`, 'limit');
  return n;
}

// The scope test for "the voucher whose id is `expr`", as gaListVouchers makes it: a line of it is tagged with one of the values.
// `arg(valueIds)` adds the parameter and answers its placeholder.
const inScope = (expr, placeholder) => `EXISTS (SELECT 1 FROM ga_voucher_lines sl CROSS JOIN LATERAL jsonb_each_text(sl.dims) sd
   WHERE sl.voucher_id = ${expr} AND sd.value = ANY(${placeholder}::text[]))`;

// A small parameter list: arg(v) pushes v and answers its $n.
function params(first) {
  const list = [...first];
  return { list, arg: value => { list.push(value); return `$${list.length}`; } };
}

// ── The Attention strip ─────────────────────────────────────────────────────────────────────────────────────────────

// What needs this login in the book, as on the day `on`. Each figure is null when this login is not one to see it (an approver's
// queue for a login that approves nothing; a whole-book figure for a scoped grant); a number, possibly 0, otherwise.
//   last_entry          the latest posted voucher (date, number, type): Tally's "date of last entry"
//   daybook_on          posted vouchers dated `on`
//   approvals           entries waiting for an approver, other than this login's own (it cannot approve its own)
//   drafts / rejected   this login's drafts, and those of them an approver sent back
//   receivables_overdue open receivable bills past their due date, with what is still owed on them
//   payables_due        open payable bills due within GA_PAYABLES_WINDOW_DAYS or overdue, and the overdue part of them
//   compliance_due      compliance items not filed, due within GA_COMPLIANCE_WINDOW_DAYS or overdue
//   bank_unmatched      statement lines not yet matched or set aside
//   integration_exceptions  ERP documents whose posting failed, or that changed or vanished after it
//   tasks               this login's open tasks in the book, and how many are overdue
//   inbox               documents uploaded and not yet reviewed
export async function gaAttention(q, { bookId, grant, userId, on }) {
  const day = gaAttentionDay(on);
  const scoped = gaIsScoped(grant);
  const values = scoped ? grant.scope.dimension_values.map(String) : null;
  const can = cap => gaCan(grant?.roles, cap);
  const p = params([bookId, day, userId ?? null]);
  const scopeOf = expr => (scoped ? `AND ${inScope(expr, p.arg(values))}` : '');

  const parts = [
    `(SELECT row_to_json(x) FROM (SELECT v.id, v.voucher_date, v.number, v.voucher_type FROM ga_vouchers v
        WHERE v.book_id = $1 AND v.status = 'posted' ${scopeOf('v.id')}
        ORDER BY v.voucher_date DESC, v.id DESC LIMIT 1) x) AS last_entry`,
    `(SELECT COUNT(*)::int FROM ga_vouchers v WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date = $2 ${scopeOf('v.id')}) AS daybook_on`,
    `(SELECT COUNT(*)::int FROM ga_vouchers v WHERE v.book_id = $1 AND v.status = 'draft' AND v.created_by_id = $3::int) AS drafts`,
    `(SELECT COUNT(*)::int FROM ga_vouchers v WHERE v.book_id = $1 AND v.status = 'draft' AND v.created_by_id = $3::int
        AND v.last_reject_reason IS NOT NULL) AS rejected`,
    `(SELECT COUNT(*)::int FROM ga_tasks t WHERE t.book_id = $1 AND t.status = 'open' AND t.assignee_id = $3::int) AS tasks`,
    `(SELECT COUNT(*)::int FROM ga_tasks t WHERE t.book_id = $1 AND t.status = 'open' AND t.assignee_id = $3::int
        AND t.due_on < $2) AS tasks_overdue`,
  ];
  if (!scoped) {
    const week = p.arg(gaAddDays(day, GA_PAYABLES_WINDOW_DAYS));
    const month = p.arg(gaAddDays(day, GA_COMPLIANCE_WINDOW_DAYS));
    parts.push(
      `(SELECT COUNT(*)::int FROM ga_vouchers v WHERE v.book_id = $1 AND v.status = 'submitted'
          AND v.created_by_id IS DISTINCT FROM $3::int) AS approvals`,
      `(SELECT row_to_json(x) FROM (
          SELECT COUNT(*) FILTER (WHERE side = 'receivable' AND due_date < $2)::int AS receivable_count,
                 COALESCE(SUM(owed) FILTER (WHERE side = 'receivable' AND due_date < $2), 0)::text AS receivable_owed,
                 COUNT(*) FILTER (WHERE side = 'payable' AND due_date <= ${week})::int AS payable_count,
                 COALESCE(SUM(owed) FILTER (WHERE side = 'payable' AND due_date <= ${week}), 0)::text AS payable_owed,
                 COUNT(*) FILTER (WHERE side = 'payable' AND due_date < $2)::int AS payable_overdue_count,
                 COALESCE(SUM(owed) FILTER (WHERE side = 'payable' AND due_date < $2), 0)::text AS payable_overdue_owed
            FROM (SELECT b.side, b.due_date, b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a
                                                                   WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
                    FROM ga_bills b WHERE b.book_id = $1 AND b.status = 'open' AND b.due_date IS NOT NULL) open_bills
           WHERE owed > 0) x) AS bills`,
      `(SELECT row_to_json(x) FROM (
          SELECT COUNT(*)::int AS count, (COUNT(*) FILTER (WHERE c.due_on < $2))::int AS overdue
            FROM ga_compliance_items c
           WHERE c.book_id = $1 AND c.status IN ('upcoming', 'in_preparation', 'prepared') AND c.due_on <= ${month}) x) AS compliance`,
      `(SELECT COUNT(*)::int FROM ga_bank_lines l WHERE l.book_id = $1 AND l.status = 'unmatched') AS bank_unmatched`,
      `(SELECT COUNT(*)::int FROM ga_source_links s WHERE s.book_id = $1 AND s.status IN ('changed', 'deleted', 'failed')) AS integration_exceptions`,
      `(SELECT COUNT(*)::int FROM ga_documents d WHERE d.book_id = $1 AND d.status IN ('new', 'extracted')) AS inbox`,
      // the months where a posted ERP document of a source and an own entry of its kind both fall: booked twice? (own invoicing, §8.18)
      `(SELECT row_to_json(x) FROM (SELECT COUNT(*)::int AS count, COALESCE(json_agg(m ORDER BY m), '[]'::json) AS months FROM (
          SELECT DISTINCT left(v.voucher_date::text, 7) AS m
            FROM ga_vouchers v JOIN (VALUES ${GA_OWN_SOURCE_VALUES}) AS sk(source, kind) ON sk.source = v.source_type
           WHERE v.book_id = $1 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
             AND EXISTS (SELECT 1 FROM ga_arap_forms f JOIN ga_vouchers o ON o.id = f.voucher_id
                          WHERE f.book_id = $1 AND f.kind = sk.kind AND o.status <> 'discarded' AND o.reversed_by_id IS NULL
                            AND (o.source_type IS NULL OR o.source_type NOT IN (${GA_IMPORTED_SQL}))
                            AND left(o.voucher_date::text, 7) = left(v.voucher_date::text, 7))) both_months) x) AS double_booking`,
    );
  }
  const [row] = await q(`SELECT ${parts.join(',\n       ')}`, p.list);
  const bills = row.bills ?? null;
  return {
    book_id: bookId,
    on: day,
    scoped,
    last_entry: row.last_entry ?? null,
    daybook_on: row.daybook_on,
    approvals: !scoped && can('approve') ? row.approvals : null,
    drafts: can('enter') ? row.drafts : null,
    rejected: can('enter') ? row.rejected : null,
    receivables_overdue: bills ? { count: bills.receivable_count, owed_paise: gaPaiseOfText(bills.receivable_owed) } : null,
    payables_due: bills ? {
      count: bills.payable_count, owed_paise: gaPaiseOfText(bills.payable_owed),
      overdue_count: bills.payable_overdue_count, overdue_paise: gaPaiseOfText(bills.payable_overdue_owed),
    } : null,
    compliance_due: row.compliance ? { count: row.compliance.count, overdue: row.compliance.overdue } : null,
    bank_unmatched: scoped ? null : row.bank_unmatched,
    integration_exceptions: scoped ? null : row.integration_exceptions,
    tasks: { count: row.tasks, overdue: row.tasks_overdue },
    inbox: scoped ? null : row.inbox,
    double_booking: scoped ? null : row.double_booking ?? { count: 0, months: [] },
  };
}

// ── Global search ───────────────────────────────────────────────────────────────────────────────────────────────────

// Up to `limit` rows of each kind that match, newest or nearest first, each kind with `more` when there were further rows.
//   parties    ledgers that are a party's (linked to a customer or vendor, or under Sundry Debtors/Creditors: gaIsPartyLedger),
//              by name, Tally name, code, the ERP party's name, GSTIN or PAN
//   ledgers    every other ledger, by name, Tally name or code
//   vouchers   by number, reference or narration, or by amount (the voucher's total or any line's): discarded drafts are left out
//   bills      by reference, or by amount; with what is still owed on them
//   documents  by file name (the content is never read here)
export async function gaSearch(q, { bookId, grant, text, limit }) {
  const terms = gaSearchTerms(text);
  const per = gaSearchLimit(limit);
  const empty = { q: terms.text, short: terms.short, amount_paise: terms.amount_paise, scoped: gaIsScoped(grant) };
  const answer = { ...empty, parties: [], ledgers: [], vouchers: [], bills: [], documents: [], more: {} };
  for (const kind of GA_SEARCH_KINDS) answer.more[kind] = false;
  if (terms.short) return answer;

  const scoped = gaIsScoped(grant);
  const values = scoped ? grant.scope.dimension_values.map(String) : null;
  const take = (rows, kind, shape) => {
    answer.more[kind] = rows.length > per;
    answer[kind] = rows.slice(0, per).map(shape);
  };
  const amountText = terms.amount_paise === null ? null : gaFromPaise(terms.amount_paise);

  // ── vouchers
  {
    const p = params([bookId, terms.like]);
    const match = [`v.number ILIKE $2 ESCAPE '!'`, `v.reference ILIKE $2 ESCAPE '!'`, `v.narration ILIKE $2 ESCAPE '!'`];
    if (amountText) {
      const a = p.arg(amountText);
      match.push(`v.total = ${a}::numeric`,
        `EXISTS (SELECT 1 FROM ga_voucher_lines al WHERE al.voucher_id = v.id AND (al.debit = ${a}::numeric OR al.credit = ${a}::numeric))`);
    }
    const scope = scoped ? `AND ${inScope('v.id', p.arg(values))}` : '';
    const rows = await q(
      `SELECT v.id, v.number, v.voucher_date, v.voucher_type, v.status, v.reference, v.narration, v.total::text AS total,
              v.reversed_by_id, v.reversal_of_id
         FROM ga_vouchers v
        WHERE v.book_id = $1 AND v.status <> 'discarded' AND (${match.join(' OR ')}) ${scope}
        ORDER BY (v.number IS NOT NULL AND upper(v.number) = upper(${p.arg(terms.text)})) DESC, v.voucher_date DESC, v.id DESC
        LIMIT ${p.arg(per + 1)}`, p.list);
    take(rows, 'vouchers', v => ({
      id: v.id, number: v.number, voucher_date: v.voucher_date, voucher_type: v.voucher_type, status: v.status,
      reference: v.reference, narration: v.narration, total_paise: gaPaiseOfText(v.total),
      reversed: v.reversed_by_id != null, reversal: v.reversal_of_id != null,
    }));
  }

  // ── bills
  {
    const p = params([bookId, terms.like]);
    const match = [`b.bill_ref ILIKE $2 ESCAPE '!'`];
    if (amountText) match.push(`b.amount = ${p.arg(amountText)}::numeric`);
    const scope = scoped ? `AND b.voucher_id IS NOT NULL AND ${inScope('b.voucher_id', p.arg(values))}` : '';
    const rows = await q(
      `SELECT b.id, b.bill_ref, b.bill_date, b.due_date, b.side, b.kind, b.status, b.voucher_id, b.ledger_id, l.name AS ledger_name,
              b.amount::text AS amount,
              (b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0))::text AS owed
         FROM ga_bills b JOIN ga_ledgers l ON l.id = b.ledger_id AND l.book_id = b.book_id
        WHERE b.book_id = $1 AND (${match.join(' OR ')}) ${scope}
        ORDER BY b.bill_date DESC NULLS LAST, b.id DESC
        LIMIT ${p.arg(per + 1)}`, p.list);
    take(rows, 'bills', b => ({
      id: b.id, bill_ref: b.bill_ref, bill_date: b.bill_date, due_date: b.due_date, side: b.side, kind: b.kind, status: b.status,
      voucher_id: b.voucher_id, ledger_id: b.ledger_id, ledger_name: b.ledger_name,
      amount_paise: gaPaiseOfText(b.amount), owed_paise: gaPaiseOfText(b.owed),
    }));
  }

  // ── documents
  {
    const p = params([bookId, terms.like]);
    const scope = scoped
      ? `AND ((d.voucher_id IS NOT NULL AND ${inScope('d.voucher_id', p.arg(values))})
           OR EXISTS (SELECT 1 FROM ga_links k WHERE k.document_id = d.id AND k.entity = 'voucher' AND ${inScope('k.entity_id', `$${p.list.length}`)}))`
      : '';
    const rows = await q(
      `SELECT d.id, d.file_name, d.kind, d.status, d.size_bytes, d.voucher_id, d.uploaded_by, d.uploaded_at
         FROM ga_documents d
        WHERE d.book_id = $1 AND d.file_name ILIKE $2 ESCAPE '!' ${scope}
        ORDER BY d.uploaded_at DESC, d.id DESC
        LIMIT ${p.arg(per + 1)}`, p.list);
    take(rows, 'documents', d => ({
      id: d.id, file_name: d.file_name, kind: d.kind, status: d.status, size_bytes: d.size_bytes, voucher_id: d.voucher_id,
      uploaded_by: d.uploaded_by, uploaded_at: d.uploaded_at,
    }));
  }

  // ── ledgers and parties: the whole chart, which a scoped grant does not read
  if (!scoped) {
    const p = params([bookId, terms.like]);
    const match = [`l.name ILIKE $2 ESCAPE '!'`, `l.tally_name ILIKE $2 ESCAPE '!'`, `l.code ILIKE $2 ESCAPE '!'`,
      `COALESCE(c.name, vd.name) ILIKE $2 ESCAPE '!'`];
    if (terms.code.length >= 2) {
      const code = p.arg(`%${terms.code}%`);
      match.push(`upper(l.gstin) LIKE ${code}`, `upper(l.pan) LIKE ${code}`);
    }
    // Twice the rows asked for: they are split into parties and other ledgers afterwards, and each side needs its own "more".
    const rows = await q(
      `SELECT l.id, l.group_id, g.name AS group_name, l.name, l.code, l.tally_name, l.gstin, l.pan, l.party_type, l.party_id,
              COALESCE(c.name, vd.name) AS party_name, l.active
         FROM ga_ledgers l
         JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
         LEFT JOIN customers c ON l.party_type = 'customer' AND c.id = l.party_id
         LEFT JOIN vendors vd ON l.party_type = 'vendor' AND vd.id = l.party_id
        WHERE l.book_id = $1 AND (${match.join(' OR ')})
        ORDER BY (lower(l.name) = lower(${p.arg(terms.text)})) DESC, l.active DESC, lower(l.name), l.id
        LIMIT ${p.arg(2 * per + 1)}`, p.list);
    const kinds = rows.length ? await gaGroupKinds(q, bookId) : new Map();
    const shape = l => ({
      id: l.id, name: l.name, code: l.code, group_name: l.group_name, gstin: l.gstin, pan: l.pan, party_name: l.party_name,
      party_type: l.party_type, active: l.active,
    });
    const parties = rows.filter(l => gaIsPartyLedger(l, kinds));
    const others = rows.filter(l => !gaIsPartyLedger(l, kinds));
    answer.more.parties = parties.length > per || (rows.length > 2 * per && parties.length >= per);
    answer.more.ledgers = others.length > per || (rows.length > 2 * per && others.length >= per);
    answer.parties = parties.slice(0, per).map(shape);
    answer.ledgers = others.slice(0, per).map(shape);
  }
  return answer;
}

// ── Demo data ───────────────────────────────────────────────────────────────────────────────────────────────────────

// The shell keeps no records of its own: the Gateway and the search read what the other parts of General Accounting hold. The demo
// seed is here so every slice answers the same call; it creates nothing and says what the Gateway will find in the book.
export async function gaSeedShellDemo(qc, oc, { bookId, actors } = {}) {
  if (!Number.isInteger(bookId)) throw new Error('gaSeedShellDemo needs { bookId }');
  const who = actors && typeof actors === 'object' ? Object.values(actors).find(a => Number.isSafeInteger(a?.id)) : null;
  const owner = await oc(`SELECT roles FROM ga_access WHERE book_id = $1 AND user_id = $2`, [bookId, who?.id ?? null]);
  const strip = await gaAttention(qc, {
    bookId, userId: who?.id ?? null, grant: { roles: owner?.roles ?? ['viewer'], scope: {} },
  });
  return { created: 0, gateway: strip };
}
