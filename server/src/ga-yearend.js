// General Accounting — the year-end close (Core slice S8, master design row B23; Setup › Year-end).
//
// The ledger is continuous: a balance-sheet ledger simply runs on into the next financial year, and nothing is "carried forward" by
// copying. Closing a year is four things, each a step a person takes, and none of them a hard block (warn, never refuse):
//
//   1. The checklist (gaYearEndView): drafts left in the year (memorandum and optional vouchers among them: they never post), entries
//      waiting for an Approver, bank statement lines not matched, compliance items not recorded as filed, months not yet locked, the
//      next year not set up, a later month already closing or locked, ledgers switched off that still hold income or expense.
//   2. The closing journals (gaDraftClosing), DRAFTS that go through the normal approval like any entry: every income and expense
//      ledger's balance as at 31 March moved into the system ledger 'Profit & Loss A/c', and, if the accountant picks the proprietor's
//      capital ledger, the year's result moved on from the Profit & Loss A/c to it. A closing journal is dated the year's last day and
//      tagged source_type 'yearend' (core.js GA_YEAREND_SOURCE) with source_key '<year>:pl:<n>' or '<year>:capital:<n>': the tag is what
//      lets a profit and loss statement leave these entries out (they move the year's result; they are not the year's income or
//      expense), it is what lets the system-only Profit & Loss A/c be used at all (ga-vouchers.js allows a system ledger only on an
//      entry with a source), and a key once live is never made twice (ga_vouchers_one_live_source_key). A ledger's balance is closed
//      by each combination of its dimensions that is switched on, so every department's figures close to zero too. More ledgers than
//      one journal takes (199 lines) make a journal in parts.
//   3. Locking the year (gaLockYear): every month of the year that is open or closing moves to locked through the months' own moves
//      (ga-masters.js gaSetPeriodStatus, each audited), open → closing → locked. Unlocking is Setup › Months & Years, with a reason.
//   4. The next year (gaOpenNextYear): set up if it is not (ga-masters.js gaAddYear, audited), and the year's series that restart every
//      1 April carried into it (ga-numbering.js gaCarrySeries); the default series restart by themselves (CI-SV-2728-0001).
// And the proof (gaYearEndView): the trial balance the next year opens with — every ledger's balance as at 31 March — with the income
// and expense ledgers at zero once the closing journals have posted, and the two sides equal.
//
// The writes take the `qc` / `oc` of the transaction their route opened, and ONE advisory lock per (book, year) first, so two people
// closing one year go one after the other. Lock order: this lock, then the locks of whatever is called (a source's, a month's). The
// reads go through the pool.

import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaAddYear, gaIdOf, gaSetPeriodStatus } from './ga-masters.js';
import { gaCarrySeries } from './ga-numbering.js';
import { gaCreateTaxedDraft } from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import { gaFyOf } from '../../client/src/lib/general-accounting/fy.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_CLOSING_LINES_MAX, GA_SERIES_TYPES, GA_YEAREND_SOURCE, gaFySwap, gaSeriesNumber, gaSeriesTypeLabel, gaYearendKey, gaYearendKeyOf,
} from '../../client/src/lib/general-accounting/core.js';

const GA_YEAREND_LOCK = 764104;
const GA_PL_GROUP = 'Profit & Loss';           // the system group of the Profit & Loss A/c (ga-groups.js); system groups are never renamed
const GA_CAPITAL_GROUP = 'Capital Account';    // the proprietor's capital ledgers are filed under it

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

function gaActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A year-end write needs to know who is acting: pass { id, name, roles }');
  return { id: Number.isSafeInteger(actor.id) ? actor.id : null, name };
}

// The day after a date, and the last day of May after a year's end (the year's last returns fall due by then).
const gaNextDay = day => {
  const t = new Date(`${day}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
const gaReturnsDue = end => `${end.slice(0, 4)}-05-31`;

// ── Reading a year ───────────────────────────────────────────────────────────────────────────────────────────────────

// The year of a book (404 when it is not the book's), the year after it if it is set up, and the label the next one would have.
async function gaYearOf(run, bookId, yearId) {
  const id = gaIdOf(yearId);
  if (id == null) throw gaBad('Say which financial year to close.', 'year_id');
  const year = await run('SELECT id, book_id, label, short, start_date, end_date FROM ga_years WHERE id = $1 AND book_id = $2', [id, bookId]);
  if (!year) throw gaError(404, 'GA_NOT_FOUND', "That financial year isn't one of this book's.");
  const nextStart = gaNextDay(year.end_date);
  const next = await run('SELECT id, label, short, start_date, end_date FROM ga_years WHERE book_id = $1 AND start_date = $2', [bookId, nextStart]);
  return { year, next, nextLabel: gaFyOf(nextStart).label };
}

// The book's Profit & Loss A/c: the system ledger in the system group 'Profit & Loss'.
async function gaPlLedger(run, bookId) {
  return run(
    `SELECT l.id, l.name FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
      WHERE l.book_id = $1 AND l.is_system AND g.is_system AND g.name = $2 ORDER BY l.id LIMIT 1`, [bookId, GA_PL_GROUP]);
}

// The ledgers a year's result may be moved to: those switched on, open to entries, under the Capital Account group (or below it).
const GA_CAPITAL_SQL = `
WITH RECURSIVE under (id) AS (
  SELECT id FROM ga_groups WHERE book_id = $1 AND is_system AND name = '${GA_CAPITAL_GROUP}'
  UNION
  SELECT g.id FROM ga_groups g JOIN under u ON g.parent_id = u.id WHERE g.book_id = $1
)
SELECT l.id, l.name, g.name AS group_name FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
 WHERE l.book_id = $1 AND l.group_id IN (SELECT id FROM under) AND l.active AND l.manual_entry
 ORDER BY lower(l.name), l.id`;

// Every income and expense ledger's balance as at `asAt`, by ledger and dimensions, from posted entries (the Opening voucher included:
// the books may begin in the middle of a year, with Tally's figures for its first months).
const GA_PL_FIGURES_SQL = `
SELECT ln.ledger_id, ln.dims, SUM(ln.debit - ln.credit) AS bal
  FROM ga_voucher_lines ln
  JOIN ga_vouchers v ON v.id = ln.voucher_id
  JOIN ga_ledgers l ON l.id = ln.ledger_id
  JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
 WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2 AND g.nature IN ('income', 'expense')
 GROUP BY ln.ledger_id, ln.dims`;

// The lines of the year's closing journals still on their way (drafts and entries waiting for an Approver), by ledger and dimensions.
const GA_PENDING_FIGURES_SQL = `
SELECT ln.ledger_id, ln.dims, SUM(ln.debit - ln.credit) AS bal
  FROM ga_voucher_lines ln
  JOIN ga_vouchers v ON v.id = ln.voucher_id
  JOIN ga_ledgers l ON l.id = ln.ledger_id
  JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
 WHERE v.book_id = $1 AND v.status IN ('draft', 'submitted') AND v.source_type = '${GA_YEAREND_SOURCE}' AND v.source_key LIKE $2
   AND g.nature IN ('income', 'expense')
 GROUP BY ln.ledger_id, ln.dims`;

// The year's closing journals, every one ever made (any status), with what each moved into (or out of) the Profit & Loss A/c.
const GA_CLOSINGS_SQL = `
SELECT v.id, v.number, v.status, v.source_key, v.voucher_date, v.total, v.created_by, v.reversed_by_id, rb.number AS reversed_by_number,
       v.submitted_by, v.approved_by, v.last_reject_reason,
       COALESCE(SUM(ln.credit - ln.debit) FILTER (WHERE ln.ledger_id = $3), 0) AS into_pl
  FROM ga_vouchers v
  LEFT JOIN ga_voucher_lines ln ON ln.voucher_id = v.id
  LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
 WHERE v.book_id = $1 AND v.source_type = '${GA_YEAREND_SOURCE}' AND v.source_key LIKE $2
 GROUP BY v.id, rb.number
 ORDER BY v.id`;

// The book's ledgers with their group, and the dimension values that are switched on (dimension and value both).
const GA_LEDGERS_SQL = `
SELECT l.id, l.name, l.active, l.manual_entry, g.name AS group_name, g.nature
  FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id WHERE l.book_id = $1`;
const GA_ACTIVE_DIMS_SQL = `
SELECT d.id AS dimension_id, v.id AS value_id FROM ga_dimension_values v JOIN ga_dimensions d ON d.id = v.dimension_id
 WHERE v.book_id = $1 AND d.active AND v.active`;

// What is left to close, worked out from the figures: one line per (ledger, the dimensions switched on that its entries carry) with a
// balance, in paise, and the switched-off ledgers that still hold one (they cannot take an entry, so they are listed, not closed). PURE.
export function gaClosingLinesOf(figures, ledgers, activePairs) {
  const byKey = new Map();
  const off = new Map();
  for (const f of figures) {
    const ledger = ledgers.get(f.ledger_id);
    const bal = gaToPaise(f.bal);
    if (!ledger || bal === 0) continue;
    if (!ledger.active) { off.set(ledger.id, (off.get(ledger.id) ?? 0) + bal); continue; }
    const dims = {};
    for (const [k, v] of Object.entries(f.dims ?? {}).sort(([a], [b]) => Number(a) - Number(b))) {
      if (activePairs.has(`${k}:${v}`)) dims[k] = v;
    }
    const key = `${ledger.id}|${JSON.stringify(dims)}`;
    const at = byKey.get(key) ?? { ledger_id: ledger.id, name: ledger.name, group_name: ledger.group_name, nature: ledger.nature, dims, bal_paise: 0 };
    at.bal_paise += bal;
    byKey.set(key, at);
  }
  const lines = [...byKey.values()].filter(l => l.bal_paise !== 0).sort((a, b) =>
    (a.nature === b.nature ? 0 : a.nature === 'income' ? -1 : 1)
    || a.group_name.localeCompare(b.group_name) || a.name.localeCompare(b.name) || a.ledger_id - b.ledger_id
    || JSON.stringify(a.dims).localeCompare(JSON.stringify(b.dims)));
  const inactive = [...off.entries()].filter(([, bal]) => bal !== 0)
    .map(([id, bal]) => ({ ledger_id: id, name: ledgers.get(id).name, group_name: ledgers.get(id).group_name, bal_paise: bal }));
  return { lines, inactive, net_paise: lines.reduce((s, l) => s + l.bal_paise, 0) };
}

// The closing journals for those lines: each takes up to GA_CLOSING_LINES_MAX ledger lines and one Profit & Loss A/c line for their net
// (a debit for a loss, a credit for a profit). A ledger with a debit balance is credited and one with a credit balance debited, with
// its dimensions. Specs for gaCreateTaxedDraft. PURE.
export function gaClosingJournals(lines, plLedgerId, { label, date, firstN }) {
  const parts = [];
  for (let i = 0; i < lines.length; i += GA_CLOSING_LINES_MAX) parts.push(lines.slice(i, i + GA_CLOSING_LINES_MAX));
  return parts.map((part, i) => {
    const out = part.map(l => ({
      ledger_id: l.ledger_id, debit_paise: l.bal_paise < 0 ? -l.bal_paise : 0, credit_paise: l.bal_paise > 0 ? l.bal_paise : 0,
      dims: l.dims, narration: null,
    }));
    const net = part.reduce((s, l) => s + l.bal_paise, 0);
    if (net !== 0) out.push({ ledger_id: plLedgerId, debit_paise: net > 0 ? net : 0, credit_paise: net < 0 ? -net : 0, narration: net < 0 ? 'Profit for the year' : 'Loss for the year' });
    return {
      voucher_type: 'journal', voucher_date: date, lines: out,
      narration: `Year-end close ${label}: income and expense ledgers to the Profit & Loss A/c${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''}`,
      source_type: GA_YEAREND_SOURCE, source_key: gaYearendKey(label, 'pl', firstN + i),
    };
  });
}

// The year's closing journals, read: each with its kind and number in the year, and the sums the screen and the drafting need.
async function gaClosingsOf(run, bookId, year, plLedgerId) {
  const rows = plLedgerId == null ? [] : await run(GA_CLOSINGS_SQL, [bookId, `${year.label}:%`, plLedgerId]);
  const all = rows.map(r => ({ ...r, total_paise: gaToPaise(r.total), into_pl_paise: gaToPaise(r.into_pl), key: gaYearendKeyOf(r.source_key) }))
    .filter(r => r.key && r.key.year === year.label)
    .map(({ total, into_pl, ...r }) => r);
  const live = r => ['draft', 'submitted', 'posted'].includes(r.status) && r.reversed_by_id == null;
  const of = kind => all.filter(r => r.key.kind === kind);
  return {
    all,
    pl: of('pl'), capital: of('capital'),
    pendingPl: of('pl').filter(r => r.status === 'draft' || r.status === 'submitted'),
    pendingCapital: of('capital').filter(r => r.status === 'draft' || r.status === 'submitted'),
    // the year's result as the live closing journals move it into the Profit & Loss A/c (profit positive), and what has been moved on
    result_paise: of('pl').filter(live).reduce((s, r) => s + r.into_pl_paise, 0),
    transferred_paise: of('capital').filter(live).reduce((s, r) => s - r.into_pl_paise, 0),
    nextN: kind => 1 + of(kind).reduce((m, r) => Math.max(m, r.key.n), 0),
  };
}

// The figures to close, as gaClosingLinesOf has them, for the year's last day: from the posted entries (`posted`), and with the closing
// journals still on their way counted as if they had posted (`after_pending`).
async function gaClosingFacts(runRows, bookId, year) {
  const ledgers = new Map((await runRows(GA_LEDGERS_SQL, [bookId])).map(l => [l.id, l]));
  const active = new Set((await runRows(GA_ACTIVE_DIMS_SQL, [bookId])).map(r => `${r.dimension_id}:${r.value_id}`));
  const posted = await runRows(GA_PL_FIGURES_SQL, [bookId, year.end_date]);
  const pending = await runRows(GA_PENDING_FIGURES_SQL, [bookId, `${year.label}:pl:%`]);
  return {
    ledgers,
    posted: gaClosingLinesOf(posted, ledgers, active),
    after_pending: gaClosingLinesOf([...posted, ...pending], ledgers, active),
  };
}

// ── The screen's read ────────────────────────────────────────────────────────────────────────────────────────────────

// The year-end of a book's financial year (?year, else the latest year whose end has passed, else the latest): the checklist, the
// months, the closing journals and what is left to close, the capital ledgers to pick from, the next year, the numbering it will take,
// and the proof — the trial balance the next year opens with.
export async function gaYearEndView(bookId, { year: yearId } = {}) {
  const book = await one('SELECT id, code, name, books_begin FROM ga_books WHERE id = $1', [bookId]);
  if (!book) throw gaError(404, 'GA_NOT_FOUND');
  const years = await q('SELECT id, label, short, start_date, end_date FROM ga_years WHERE book_id = $1 ORDER BY start_date', [bookId]);
  if (!years.length) return { book, years, year: null };
  const today = plantDateStr();
  const ended = years.filter(y => y.end_date < today);
  const pick = gaIdOf(yearId) ?? (ended[ended.length - 1] ?? years.find(y => y.start_date <= today && today <= y.end_date) ?? years[years.length - 1]).id;
  const { year, next, nextLabel } = await gaYearOf(one, bookId, pick);
  const inYear = [bookId, year.start_date, year.end_date];

  const counts = await one(
    `SELECT
       (SELECT COUNT(*)::int FROM ga_vouchers WHERE book_id = $1 AND status = 'draft' AND voucher_date BETWEEN $2 AND $3
          AND entry_class = 'regular' AND source_type IS DISTINCT FROM '${GA_YEAREND_SOURCE}') AS drafts,
       (SELECT COUNT(*)::int FROM ga_vouchers WHERE book_id = $1 AND status = 'draft' AND voucher_date BETWEEN $2 AND $3
          AND entry_class <> 'regular') AS memo_optional,
       (SELECT COUNT(*)::int FROM ga_vouchers WHERE book_id = $1 AND status = 'submitted' AND voucher_date BETWEEN $2 AND $3
          AND source_type IS DISTINCT FROM '${GA_YEAREND_SOURCE}') AS waiting,
       (SELECT COUNT(*)::int FROM ga_bank_lines WHERE book_id = $1 AND status = 'unmatched' AND txn_date BETWEEN $2 AND $3) AS bank_lines,
       (SELECT COUNT(*)::int FROM ga_compliance_items WHERE book_id = $1 AND status IN ('upcoming', 'in_preparation', 'prepared')
          AND due_on <= $4) AS compliance,
       (SELECT COUNT(*)::int FROM ga_periods WHERE year_id = $5 AND status IN ('open', 'closing')) AS months_open,
       (SELECT COUNT(*)::int FROM ga_periods WHERE book_id = $1 AND start_date > $3 AND status = 'locked') AS later_locked,
       (SELECT COUNT(*)::int FROM ga_periods WHERE book_id = $1 AND start_date > $3 AND status = 'closing') AS later_closing`,
    [...inYear, gaReturnsDue(year.end_date), year.id]);
  const months = await q('SELECT id, label, start_date, end_date, status, status_changed_by, status_changed_at FROM ga_periods WHERE year_id = $1 ORDER BY start_date', [year.id]);

  const pl = await gaPlLedger(one, bookId);
  const closings = await gaClosingsOf(q, bookId, year, pl?.id ?? null);
  const facts = await gaClosingFacts(q, bookId, year);
  const capitalChoices = await q(GA_CAPITAL_SQL, [bookId]);
  const plBalance = pl ? await one(
    `SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS bal FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2 AND ln.ledger_id = $3`, [bookId, year.end_date, pl.id]) : null;

  const proof = await gaOpeningProof(bookId, year);
  const numbering = await gaCarryPreview(bookId, year, next, nextLabel);

  const check = (key, label, count, detail, to) => ({ key, label, count, detail, to });
  const checks = [
    check('drafts', 'Drafts not submitted', counts.drafts,
      'Entries dated in the year that were saved and never sent on. Submit or discard them; a draft never reaches the books.', 'vouchers?tab=drafts'),
    check('memo_optional', 'Memorandum and optional vouchers', counts.memo_optional,
      'Never posted while they are memorandum or optional. Make each regular and post it, or discard it.', 'vouchers?tab=drafts'),
    check('waiting', 'Waiting for an Approver', counts.waiting, 'Entries of the year sent on and not yet approved or rejected.', 'vouchers?tab=approvals'),
    check('bank_lines', 'Bank lines not matched', counts.bank_lines,
      `Statement lines dated in the year with no entry matched to them. Match them, or record what they are.`, 'banking'),
    check('compliance', 'Compliance not recorded as filed', counts.compliance,
      `Returns and deposits due by ${gaReturnsDue(year.end_date)} with no filing recorded.`, 'compliance'),
    check('months_open', 'Months not locked', counts.months_open, 'Lock the year once its last entries have posted (step 3 below).', 'setup/months-years'),
    check('next_year', `${nextLabel} not set up`, next ? 0 : 1, `The months of ${nextLabel} must exist before anything can be dated in them (step 4 below).`, null),
    check('later', 'A later month is closing or locked', counts.later_locked + counts.later_closing,
      counts.later_locked
        ? `A locked month after ${year.end_date} stops any entry dated in ${year.label} from posting, the closing journals included, until it is unlocked.`
        : `A closing month after ${year.end_date} means every entry of ${year.label} needs an Approver.`, 'setup/months-years'),
    check('inactive', 'Switched-off ledgers holding income or expense', facts.posted.inactive.length,
      'A switched-off ledger takes no entry, so its balance cannot be closed. Switch it on, close the year, then switch it off again.', 'setup/chart-of-accounts'),
  ];

  return {
    book, years, year, next_year: next, next_label: nextLabel,
    checks, months,
    pl_ledger: pl ? { ...pl, balance_paise: gaToPaise(plBalance?.bal) } : null,
    closing: {
      journals: closings.all,
      open: { lines: facts.posted.lines, count: facts.posted.lines.length, net_paise: facts.posted.net_paise },
      after_pending: { count: facts.after_pending.lines.length, net_paise: facts.after_pending.net_paise },
      inactive: facts.posted.inactive,
      result_paise: closings.result_paise,
      transferred_paise: closings.transferred_paise,
      to_transfer_paise: closings.result_paise - closings.transferred_paise,
      pending_pl: closings.pendingPl.length, pending_capital: closings.pendingCapital.length,
    },
    capital_choices: capitalChoices,
    numbering,
    proof,
  };
}

// What carrying the year's series into the next would do, without doing it: for each series of the year that restarts every 1 April,
// the next year's first number, or why it would not carry.
async function gaCarryPreview(bookId, year, next, nextLabel) {
  const rows = await q(`SELECT voucher_type, prefix, suffix, width, restart FROM ga_number_series WHERE book_id = $1 AND year_id = $2`, [bookId, year.id]);
  const there = next ? new Set((await q('SELECT voucher_type FROM ga_number_series WHERE book_id = $1 AND year_id = $2', [bookId, next.id])).map(r => r.voucher_type)) : new Set();
  return rows.sort((a, b) => GA_SERIES_TYPES.indexOf(a.voucher_type) - GA_SERIES_TYPES.indexOf(b.voucher_type)).map(r => {
    const label = gaSeriesTypeLabel(r.voucher_type);
    if (r.restart === 'never') return { voucher_type: r.voucher_type, label, from: gaSeriesNumber(r, 1), to: null, note: 'Never restarts: it runs on by itself.' };
    if (there.has(r.voucher_type)) return { voucher_type: r.voucher_type, label, from: gaSeriesNumber(r, 1), to: null, note: `${nextLabel} has its own series already.` };
    const p = gaFySwap(r.prefix, year.label, nextLabel);
    const s = gaFySwap(r.suffix, year.label, nextLabel);
    if (!p.changed && !s.changed) return { voucher_type: r.voucher_type, label, from: gaSeriesNumber(r, 1), to: null, note: 'Names no year: set next year\'s text in Setup › Numbering.' };
    return { voucher_type: r.voucher_type, label, from: gaSeriesNumber(r, 1), to: gaSeriesNumber({ ...r, prefix: p.text, suffix: s.text }, 1), note: null };
  });
}

// The proof: every ledger's balance as at the year's last day, which is the balance it opens the next year with (the ledger is
// continuous), grouped by primary group. The income and expense ledgers among them are what the closing journals have yet to close.
async function gaOpeningProof(bookId, year) {
  const groups = await q('SELECT id, parent_id, name, nature, sort_order FROM ga_groups WHERE book_id = $1', [bookId]);
  const byId = new Map(groups.map(g => [g.id, g]));
  const topOf = id => {
    let g = byId.get(id);
    const seen = new Set();
    while (g && byId.has(g.parent_id) && !seen.has(g.id)) { seen.add(g.id); g = byId.get(g.parent_id); }
    return g;
  };
  const rows = await q(
    `SELECT l.id, l.name, l.group_id, g.name AS group_name, g.nature, COALESCE(SUM(p.debit - p.credit), 0) AS bal
       FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
       LEFT JOIN (SELECT ln.ledger_id, ln.debit, ln.credit FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
                   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2) p ON p.ledger_id = l.id
      WHERE l.book_id = $1
      GROUP BY l.id, g.name, g.nature
     HAVING COALESCE(SUM(p.debit - p.credit), 0) <> 0`, [bookId, year.end_date]);
  const ledgers = rows.map(r => {
    const top = topOf(r.group_id);
    return {
      ledger_id: r.id, name: r.name, group_name: r.group_name, primary_group: top?.name ?? r.group_name, primary_sort: top?.sort_order ?? 0,
      nature: r.nature, balance_paise: gaToPaise(r.bal),
    };
  }).sort((a, b) => a.primary_sort - b.primary_sort || a.primary_group.localeCompare(b.primary_group) || a.name.localeCompare(b.name));
  const dr = ledgers.reduce((s, l) => s + Math.max(l.balance_paise, 0), 0);
  const cr = ledgers.reduce((s, l) => s + Math.max(-l.balance_paise, 0), 0);
  const plOpen = ledgers.filter(l => l.nature === 'income' || l.nature === 'expense');
  return {
    as_at: year.end_date, opens: gaNextDay(year.end_date), ledgers,
    totals: { dr_paise: dr, cr_paise: cr, balanced: dr === cr },
    income_expense_open: { count: plOpen.length, net_paise: plOpen.reduce((s, l) => s + l.balance_paise, 0) },
  };
}

// ── The writes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const gaLockYearEnd = (oc, bookId, yearId) => oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_YEAREND_LOCK, `ga-yearend:${bookId}:${yearId}`]);

// Draft the year's closing journals (body: { year_id, capital_ledger_id }): the income and expense ledgers to the Profit & Loss A/c, in
// parts if they are many, unless a closing journal of the year is still on its way (it is answered instead) or nothing is left to close;
// and, when a capital ledger is picked, the year's result moved on to it, unless such a transfer is on its way or nothing is left to move.
// Every one is a DRAFT made by the caller (gaCreateTaxedDraft): the caller submits it, and an Approver approves it, by the normal path.
// Answers { drafted: [vouchers], existing: [vouchers], notes: [sentences] }. The accountant's (enter); the route asks.
export async function gaDraftClosing(qc, oc, { bookId, yearId, capitalLedgerId = null }, actor) {
  gaActor(actor);
  const { year } = await gaYearOf(oc, bookId, yearId);
  const capitalId = capitalLedgerId == null || capitalLedgerId === '' ? null : gaIdOf(capitalLedgerId);
  if (capitalLedgerId != null && capitalLedgerId !== '' && capitalId == null) throw gaBad("The capital ledger isn't a ledger id.", 'capital_ledger_id');
  await gaLockYearEnd(oc, bookId, year.id);
  const pl = await gaPlLedger(oc, bookId);
  if (!pl) throw gaError(409, 'GA_NOT_FOUND', "This book has no Profit & Loss A/c, so its year can't be closed. It is made with the book; ask the MD.");
  if (capitalId != null && !(await qc(GA_CAPITAL_SQL, [bookId])).some(l => l.id === capitalId)) {
    throw gaBad('The capital ledger is one of this book\'s ledgers under Capital Account, switched on and open to entries.', 'capital_ledger_id');
  }

  const drafted = [];
  const existing = [];
  const notes = [];
  let closings = await gaClosingsOf(qc, bookId, year, pl.id);
  if (closings.pendingPl.length) {
    existing.push(...closings.pendingPl);
    notes.push(`A closing journal of ${year.label} is already on its way (${closings.pendingPl.length === 1 ? 'one draft' : `${closings.pendingPl.length} drafts`}): it is submitted and approved like any entry.`);
  } else {
    const facts = await gaClosingFacts(qc, bookId, year);
    if (facts.posted.inactive.length) {
      notes.push(`${facts.posted.inactive.length} switched-off ledger${facts.posted.inactive.length === 1 ? ' holds' : 's hold'} income or expense and can't take an entry: switch ${facts.posted.inactive.length === 1 ? 'it' : 'them'} on and draft again to close ${facts.posted.inactive.length === 1 ? 'it' : 'them'}.`);
    }
    if (!facts.posted.lines.length) {
      notes.push(`Nothing is left to close: every income and expense ledger is at zero as at ${year.end_date}.`);
    } else {
      const specs = gaClosingJournals(facts.posted.lines, pl.id, { label: year.label, date: year.end_date, firstN: closings.nextN('pl') });
      for (const spec of specs) drafted.push(await gaCreateTaxedDraft(qc, oc, { book_id: bookId, ...spec }, actor, { source: 'ui' }));
    }
  }

  if (capitalId != null) {
    closings = await gaClosingsOf(qc, bookId, year, pl.id);
    const amount = closings.result_paise - closings.transferred_paise;
    if (closings.pendingCapital.length) {
      existing.push(...closings.pendingCapital);
      notes.push(`A transfer of ${year.label}'s result to capital is already on its way.`);
    } else if (amount === 0) {
      notes.push(`There is no result of ${year.label} left to move to capital.`);
    } else {
      drafted.push(await gaCreateTaxedDraft(qc, oc, {
        book_id: bookId, voucher_type: 'journal', voucher_date: year.end_date,
        narration: `Year-end close ${year.label}: the year's ${amount > 0 ? 'profit' : 'loss'} moved from the Profit & Loss A/c to capital`,
        lines: amount > 0
          ? [{ ledger_id: pl.id, debit_paise: amount, credit_paise: 0 }, { ledger_id: capitalId, debit_paise: 0, credit_paise: amount }]
          : [{ ledger_id: capitalId, debit_paise: -amount, credit_paise: 0 }, { ledger_id: pl.id, debit_paise: 0, credit_paise: -amount }],
        source_type: GA_YEAREND_SOURCE, source_key: gaYearendKey(year.label, 'capital', closings.nextN('capital')),
      }, actor, { source: 'ui' }));
    }
  }
  return { drafted, existing, notes };
}

// Lock the year (body: { year_id }): every month of it that is open or closing moves to locked, through the months' own moves (open →
// closing → locked), each one audited; a month locked already is left, and a month before the books begin never moves. One more row
// says the year was locked, and which months moved. Answers { months, locked }. The Approver's (approve); the route asks.
export async function gaLockYear(qc, oc, { bookId, yearId }, actor) {
  const by = gaActor(actor);
  const { year } = await gaYearOf(oc, bookId, yearId);
  await gaLockYearEnd(oc, bookId, year.id);
  const months = await qc('SELECT id, label, status FROM ga_periods WHERE year_id = $1 ORDER BY start_date, id', [year.id]);
  const locked = [];
  for (const m of months) {
    if (m.status === 'open') await gaSetPeriodStatus(qc, oc, m.id, { status: 'closing' }, by);
    if (m.status === 'open' || m.status === 'closing') {
      await gaSetPeriodStatus(qc, oc, m.id, { status: 'locked' }, by);
      locked.push(m.label);
    }
  }
  if (locked.length) {
    await gaAudit(qc, {
      bookId, entity: 'year', entityId: year.id, action: 'lock', userId: by.id, userName: by.name,
      after: { year: year.label, locked, already: months.filter(m => m.status === 'locked').map(m => m.label) },
    });
  }
  const after = await qc('SELECT id, label, start_date, end_date, status, status_changed_by, status_changed_at FROM ga_periods WHERE year_id = $1 ORDER BY start_date', [year.id]);
  return { months: after, locked };
}

// The next year (body: { year_id }): set up if it is not (ga-masters.js gaAddYear, which audits it), and the year's series that restart
// every 1 April carried into it (gaCarrySeries). Answers { next_year, created, numbering }. The admin's; the route asks.
export async function gaOpenNextYear(qc, oc, { bookId, yearId }, actor) {
  gaActor(actor);
  const { year, next, nextLabel } = await gaYearOf(oc, bookId, yearId);
  await gaLockYearEnd(oc, bookId, year.id);
  let nextYear = next;
  let created = false;
  if (!nextYear) {
    const made = await gaAddYear(qc, oc, { book_id: bookId, label: nextLabel }, actor);
    nextYear = { id: made.id, label: made.label, short: made.short, start_date: made.start_date, end_date: made.end_date };
    created = true;
  }
  const numbering = await gaCarrySeries(qc, oc, { bookId, fromYearId: year.id, toYearId: nextYear.id }, actor);
  return { next_year: nextYear, created, numbering };
}
