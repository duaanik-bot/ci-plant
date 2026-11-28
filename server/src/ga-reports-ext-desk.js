// General Accounting — the desk of the Reports, overview and exports slice (S6, design 2026-11-20 §8.6; MASTER §4 rows A, B38, B52,
// C6): the Overview (what needs someone, and the books at a glance), the cash-flow projection, the tax-audit exception reports and the
// letterhead every printed page of the module wears. Only reads, through the pool, after the route's gaRequire.
//
// The Overview reads tables other slices fill (bills and allocations, bank lines, compliance items, source links, budgets): it reads
// them as they stand and says plainly when one is empty, never inventing a figure. A grant limited to some departments (design §7)
// sees the figures of the lines tagged with its values, and none of the whole-book tiles (cash, receivables, payables, bank lines,
// compliance, integrations): those are said to be outside its access.

import { q, one } from './db.js';
import { gaError } from './ga-errors.js';
import { gaActiveRules } from './ga-tax-rules.js';
import { gaActiveRule } from './ga-tax.js';
import {
  gaAddDays, gaExtDate, gaExtFigures, gaExtRange, gaLedgerKinds, gaMonthEnd, gaProfitLossColumns, gaColumnLabel, gaDaysIn,
  GA_CASH_IN_HAND, GA_LOANS_GROUP,
} from './ga-reports-ext.js';
import { GA_BANK_CASH_GROUPS, GA_PARTY_GROUPS } from './ga-groups.js';
import { gaFyOf } from '../../client/src/lib/general-accounting/fy.js';
import { gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { plantDateStr } from './plant-calendar.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
const rupeesToPaise = r => (typeof r === 'number' && Number.isFinite(r) && r >= 0 ? Math.round(r * 100) : null);

// ── Bills as they stood on a day ─────────────────────────────────────────────────────────────────────────────────

// $1 book, $2 the day. Every bill raised on or before the day and not cancelled, with what was still owing on it then: its amount less
// the allocations that settle it by vouchers dated on or before the day (an allocation undone is no allocation).
const GA_BILLS_SQL = `
SELECT b.id, b.side, b.ledger_id, l.name AS party, b.bill_ref, b.bill_date, b.due_date, b.kind,
       b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a JOIN ga_vouchers sv ON sv.id = a.voucher_id
                             WHERE a.bill_id = b.id AND a.status = 'active' AND sv.voucher_date <= $2::text), 0) AS outstanding
  FROM ga_bills b
  JOIN ga_ledgers l ON l.id = b.ledger_id AND l.book_id = b.book_id
  LEFT JOIN ga_vouchers rv ON rv.id = b.voucher_id
 WHERE b.book_id = $1 AND b.status <> 'cancelled' AND COALESCE(b.bill_date, rv.voucher_date, '0000-00-00') <= $2::text`;

async function gaBillsOn(bookId, day) {
  const rows = await q(GA_BILLS_SQL, [bookId, day]);
  return rows.map(r => ({ ...r, outstanding_paise: gaToPaise(r.outstanding) })).filter(r => r.outstanding_paise > 0);
}

const gaBillSide = (bills, side, day) => {
  const mine = bills.filter(b => b.side === side);
  const overdue = mine.filter(b => b.due_date && b.due_date < day);
  return {
    bills: mine.length, total_paise: sum(mine, b => b.outstanding_paise), overdue_paise: sum(overdue, b => b.outstanding_paise),
    overdue_count: overdue.length, oldest_due: overdue.reduce((m, b) => (m == null || b.due_date < m ? b.due_date : m), null),
  };
};

// ── Overview ─────────────────────────────────────────────────────────────────────────────────────────────────────

// The financial year's month number of a day: 1 for April, 12 for March.
const gaFyMonthNo = day => ((Number(day.slice(5, 7)) + 8) % 12) + 1;

// Budget against actual, by department (design §8.6): the book's approved budget for the year of `on`, its lines tagged with a value
// of the book's department dimension, the months of the year up to `on`, against what was posted to the same ledgers (a group's
// ledgers, for a line on a group) and tagged with the same value. Expense and income kept apart: a cost centre's spending and its
// income are not one figure. A scoped grant sees its own values only.
async function gaDepartmentPerformance(bookId, on, scope) {
  const dimension = await one(
    `SELECT id, name FROM ga_dimensions WHERE book_id = $1 AND kind = 'department' AND active ORDER BY sort, id LIMIT 1`, [bookId]);
  if (!dimension) return { available: false, reason: 'No department dimension is set up for this book yet (Planning).' };
  const fy = gaFyOf(on);
  const budget = await one(
    `SELECT b.id, b.name, b.version FROM ga_budgets b JOIN ga_years y ON y.id = b.year_id
      WHERE b.book_id = $1 AND b.status = 'approved' AND y.start_date = $2::text
      ORDER BY b.version DESC, b.id DESC LIMIT 1`, [bookId, fy.start]);
  const values = await q(
    `SELECT id, code, name FROM ga_dimension_values WHERE book_id = $1 AND dimension_id = $2 AND active ORDER BY name, id`, [bookId, dimension.id]);
  const visible = scope ? values.filter(v => scope.includes(v.id)) : values;
  if (!budget) return { available: false, dimension, reason: `No approved budget for FY ${fy.label} yet (Planning › Budgets).` };
  const months = gaFyMonthNo(on);
  // Each budget line's department, and the ledgers it covers (a group's: every ledger under it).
  const lines = await q(
    `WITH RECURSIVE under_group (top_id, id) AS (
       SELECT id, id FROM ga_groups WHERE book_id = $1
       UNION
       SELECT u.top_id, g.id FROM under_group u JOIN ga_groups g ON g.parent_id = u.id AND g.book_id = $1)
     SELECT bl.id, bl.month_no, bl.amount, (bl.dims ->> $3::text)::int AS value_id,
            COALESCE(lg.nature, gg.nature) AS nature,
            CASE WHEN bl.ledger_id IS NOT NULL THEN ARRAY[bl.ledger_id]
                 ELSE ARRAY(SELECT l.id FROM ga_ledgers l JOIN under_group u ON u.id = l.group_id WHERE u.top_id = bl.group_id AND l.book_id = $1) END AS ledger_ids
       FROM ga_budget_lines bl
       LEFT JOIN ga_ledgers bll ON bll.id = bl.ledger_id
       LEFT JOIN ga_groups lg ON lg.id = bll.group_id
       LEFT JOIN ga_groups gg ON gg.id = bl.group_id
      WHERE bl.budget_id = $2 AND bl.month_no <= $4 AND bl.dims ? $3::text`, [bookId, budget.id, String(dimension.id), months]);
  // What was posted in the year to `on`, by ledger and department value.
  const actuals = await q(
    `SELECT ln.ledger_id, (ln.dims ->> $2::text)::int AS value_id, SUM(ln.debit - ln.credit) AS mv
       FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id LEFT JOIN ga_vouchers o ON o.id = v.reversal_of_id
      WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_type <> 'opening' AND v.voucher_date >= $3::text AND v.voucher_date <= $4::text
        AND v.source_type IS DISTINCT FROM 'yearend' AND COALESCE(o.source_type <> 'yearend', true)
        AND ln.dims ? $2::text
      GROUP BY 1, 2`, [bookId, String(dimension.id), fy.start, on]);
  const actualOf = new Map(actuals.map(a => [`${a.ledger_id}:${a.value_id}`, gaToPaise(a.mv)]));
  const rows = visible.map(v => {
    const mine = lines.filter(l => l.value_id === v.id);
    const part = nature => {
      const list = mine.filter(l => (nature === 'income' ? l.nature === 'income' : l.nature !== 'income'));
      const ledgers = new Set(list.flatMap(l => l.ledger_ids));
      const budgetPaise = sum(list, l => gaToPaise(l.amount));
      const actualPaise = sum([...ledgers], id => {
        const mv = actualOf.get(`${id}:${v.id}`) ?? 0;
        return nature === 'income' ? -mv : mv;
      });
      return { budget_paise: budgetPaise, actual_paise: actualPaise, variance_paise: budgetPaise - actualPaise,
        used_pct: budgetPaise ? Math.round((actualPaise / budgetPaise) * 1000) / 10 : null, lines: list.length };
    };
    return { value_id: v.id, code: v.code, name: v.name, expense: part('expense'), income: part('income') };
  }).filter(r => r.expense.lines || r.income.lines || r.expense.actual_paise || r.income.actual_paise);
  return {
    available: true, dimension, budget: { id: budget.id, name: budget.name, version: budget.version }, months, fy: fy.label,
    from: fy.start, to: on, rows,
    totals: {
      expense: { budget_paise: sum(rows, r => r.expense.budget_paise), actual_paise: sum(rows, r => r.expense.actual_paise) },
      income: { budget_paise: sum(rows, r => r.income.budget_paise), actual_paise: sum(rows, r => r.income.actual_paise) },
    },
  };
}

// The Overview of a book as on a day (design §8.6, MASTER §3 "attention first"): what waits for someone (approvals, my drafts and the
// ones sent back, unreconciled bank lines, compliance due in 30 days, integration exceptions), then the books at a glance (cash and bank,
// receivables and payables with what is overdue, GST and TDS in the books, the profit of the month and the year to date, and budget
// against actual by department). `grant` is the caller's (gaRequire's answer, with its scope); `userId` whose drafts and approvals.
export async function gaOverview(bookId, grant, userId, { on: asked } = {}) {
  const on = gaExtDate(asked, 'on') ?? plantDateStr();
  const scope = Array.isArray(grant?.scope?.dimension_values) ? grant.scope.dimension_values : null;
  const roles = Array.isArray(grant?.roles) ? grant.roles : [];
  const book = await one(
    `SELECT b.id, b.code, b.name, b.books_begin,
            (SELECT MAX(voucher_date) FROM ga_vouchers WHERE book_id = b.id AND status = 'posted' AND voucher_type <> 'opening') AS latest_posting
       FROM ga_books b WHERE b.id = $1`, [bookId]);
  const fy = gaFyOf(on);
  const monthFrom = `${on.slice(0, 8)}01`;
  const fig = await gaExtFigures(bookId, { from: null, to: on, scope });
  const kinds = gaLedgerKinds(fig.tree);
  const pl = await gaProfitLossColumns(bookId, [{ from: monthFrom, to: on }, { from: fy.start, to: on }], { format: 'tally', scope });
  const plTile = (i, from) => {
    const carried = pl.carried_in?.values?.[i] ?? null;
    return {
      from, to: on, net_paise: pl.net_profit[i], gross_paise: pl.gross_profit[i],
      ...(carried != null ? { carried_in_paise: carried, with_carried_paise: carried + pl.net_profit[i] } : {}),
    };
  };
  const tiles = {
    profit_month: plTile(0, monthFrom),
    profit_ytd: plTile(1, fy.start),
  };
  const outside = { available: false, reason: "These figures cover the whole book; this login's access is limited to some departments." };

  // What waits for this login. A scoped grant approves nothing (gaRequire refuses it every write).
  const mayApprove = !scope && roles.some(r => r === 'approver' || r === 'owner');
  const waiting = await one(
    `SELECT COUNT(*)::int AS count, MIN(submitted_at) AS oldest FROM ga_vouchers
      WHERE book_id = $1 AND status = 'submitted' AND created_by_id IS DISTINCT FROM $2::int`, [bookId, userId]);
  tiles.approvals = mayApprove ? { available: true, count: waiting.count, oldest_submitted_at: waiting.oldest }
    : { available: false, count: 0, reason: 'Only an Approver of the book approves entries.' };
  const mine = await one(
    `SELECT COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts,
            COUNT(*) FILTER (WHERE status = 'draft' AND last_rejected_at IS NOT NULL)::int AS sent_back,
            COUNT(*) FILTER (WHERE status = 'submitted')::int AS waiting
       FROM ga_vouchers WHERE book_id = $1 AND created_by_id = $2::int`, [bookId, userId]);
  tiles.drafts = { available: true, count: mine.drafts, sent_back: mine.sent_back, waiting: mine.waiting };

  if (scope) {
    for (const key of ['cash_bank', 'receivables', 'payables', 'unreconciled', 'compliance', 'integration', 'gst', 'tds']) tiles[key] = outside;
  } else {
    // Cash and bank: every bank and cash ledger with a balance or switched on, its account details where Banking keeps them.
    const accounts = await q(
      `SELECT a.ledger_id, a.kind, a.bank_name, a.account_last4, a.holder FROM ga_bank_accounts a WHERE a.book_id = $1`, [bookId]);
    const accountOf = new Map(accounts.map(a => [a.ledger_id, a]));
    const cash = fig.ledgers.filter(l => kinds.isCash(l) && (l.active || l.closing !== 0)).map(l => {
      const a = accountOf.get(l.id);
      return { ledger_id: l.id, name: l.name, group_name: l.group_name, balance_paise: l.closing,
        kind: a?.kind ?? (kinds.isCashInHand(l) ? 'cash' : 'bank'), bank_name: a?.bank_name ?? null, account_last4: a?.account_last4 ?? null, holder: a?.holder ?? null };
    }).sort((x, y) => Math.abs(y.balance_paise) - Math.abs(x.balance_paise) || x.name.localeCompare(y.name));
    tiles.cash_bank = { available: true, total_paise: sum(cash, a => a.balance_paise), accounts: cash };

    // Receivables and payables: bill-wise where the bills are kept (Receivables and Payables slice), and the party ledgers' balance.
    const bills = await gaBillsOn(bookId, on);
    const party = fig.ledgers.filter(kinds.isParty);
    const debtorsLedger = sum(party.filter(l => l.nature === 'asset'), l => l.closing);
    const creditorsLedger = -sum(party.filter(l => l.nature === 'liability'), l => l.closing);
    const recv = gaBillSide(bills, 'receivable', on);
    const pay = gaBillSide(bills, 'payable', on);
    tiles.receivables = { available: true, ...recv, ledger_balance_paise: debtorsLedger, on_account_paise: debtorsLedger - recv.total_paise,
      bill_wise: bills.some(b => b.side === 'receivable') };
    tiles.payables = { available: true, ...pay, ledger_balance_paise: creditorsLedger, on_account_paise: creditorsLedger - pay.total_paise,
      bill_wise: bills.some(b => b.side === 'payable') };

    const bank = await one(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(debit), 0) AS debit, COALESCE(SUM(credit), 0) AS credit, MIN(txn_date) AS oldest
         FROM ga_bank_lines WHERE book_id = $1 AND status = 'unmatched' AND txn_date <= $2::text`, [bookId, on]);
    tiles.unreconciled = { available: true, count: bank.count, debit_paise: gaToPaise(bank.debit), credit_paise: gaToPaise(bank.credit), oldest_date: bank.oldest };

    const horizon = gaAddDays(on, 30);
    const due = await q(
      `SELECT id, kind, title, period_key, due_on, status FROM ga_compliance_items
        WHERE book_id = $1 AND status NOT IN ('filed_outside', 'filed_confirmed', 'not_applicable') AND due_on <= $2::text
        ORDER BY due_on, id LIMIT 30`, [bookId, horizon]);
    tiles.compliance = {
      available: true, items: due.map(d => ({ ...d, days_left: gaDaysIn(on, d.due_on) - 1, overdue: d.due_on < on })),
      overdue_count: due.filter(d => d.due_on < on).length, due_count: due.filter(d => d.due_on >= on).length, horizon,
    };

    const links = await q(
      `SELECT id, source_type, source_id, status, message, voucher_id, last_seen_at FROM ga_source_links
        WHERE book_id = $1 AND status IN ('changed', 'deleted', 'failed') ORDER BY last_seen_at DESC, id DESC LIMIT 50`, [bookId]);
    tiles.integration = {
      available: true, count: links.length, items: links.slice(0, 10),
      by_status: { changed: links.filter(l => l.status === 'changed').length, deleted: links.filter(l => l.status === 'deleted').length,
        failed: links.filter(l => l.status === 'failed').length },
    };

    // GST and TDS in the books: the tax ledgers by the role the ledger master gives them, credit balances payable.
    const role = prefix => fig.ledgers.filter(l => typeof l.tax_role === 'string' && l.tax_role.startsWith(prefix));
    const output = -sum(role('output_'), l => l.closing) + -sum(role('rcm_payable'), l => l.closing);
    const input = sum(role('input_'), l => l.closing);
    const nextDue = kind => due.find(d => d.due_on >= on && String(d.kind).toUpperCase().includes(kind)) ?? null;
    tiles.gst = { available: true, output_paise: output, input_paise: input, payable_paise: output - input,
      ledgers: role('output_').length + role('input_').length, next_due: nextDue('GST') };
    tiles.tds = { available: true, payable_paise: -sum(role('tds_payable'), l => l.closing), receivable_paise: sum(role('tds_receivable'), l => l.closing),
      tcs_payable_paise: -sum(role('tcs_payable'), l => l.closing), ledgers: role('tds_').length + role('tcs_').length,
      next_due: nextDue('TDS') ?? nextDue('FORM 140') };
  }
  tiles.departments = await gaDepartmentPerformance(bookId, on, scope);

  const layout = await one(
    `SELECT params FROM ga_saved_views WHERE book_id = $1 AND user_id = $2 AND report = 'overview' AND is_default LIMIT 1`, [bookId, userId]);
  return {
    book_id: bookId, on, fy: fy.label, books_begin: book.books_begin, latest_posting: book.latest_posting,
    before_books: on < book.books_begin, scoped: Boolean(scope), tiles,
    layout: Array.isArray(layout?.params?.tiles) ? layout.params.tiles : null,
  };
}

// ── Cash-flow projection ─────────────────────────────────────────────────────────────────────────────────────────

// The cash days of a recurring template between two days, by its frequency and day of the month (31 = the month's last day), from its
// next run on, never past its end. PURE.
export function gaRecurringDays({ frequency, day_of_month: dom, next_run_on: next, end_on: end }, from, to) {
  if (!next) return [];
  const step = frequency === 'quarterly' ? 3 : frequency === 'yearly' ? 12 : 1;
  const out = [];
  let [y, m] = next.split('-').map(Number);
  for (let i = 0; i < 400; i += 1) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const day = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(dom >= 31 ? last : dom, last)).padStart(2, '0')}`;
    if (day > to || (end && day > end)) break;
    if (day >= from && day >= next) out.push(day);
    m += step;
    while (m > 12) { m -= 12; y += 1; }
  }
  return out;
}

// What a recurring template does to cash and bank: the sum of its lines on a cash or bank ledger, debit positive (money in). A
// template's lines carry paise (debit_paise, credit_paise) or rupees (debit, credit); anything else counts as nothing. PURE.
export function gaTemplateCash(template, isCashLedger) {
  const lines = Array.isArray(template?.lines) ? template.lines : [];
  let total = 0;
  for (const line of lines) {
    if (!line || !isCashLedger(Number(line.ledger_id))) continue;
    const paise = (p, r) => (Number.isSafeInteger(p) ? p : (typeof r === 'number' && Number.isFinite(r) ? Math.round(r * 100) : 0));
    total += paise(line.debit_paise, line.debit) - paise(line.credit_paise, line.credit);
  }
  return total;
}

export const GA_PROJECTION_BUCKETS = Object.freeze(['week', 'month']);

// The cash-flow projection (MASTER §4 C6): the cash and bank balance before `from`, then each week (or month) the bills that fall due
// in it (receivable in, payable out; an overdue bill is expected in the first) and the recurring entries that run in it, and the balance
// they leave. Nothing else is assumed, and the answer says so.
export async function gaCashProjection(bookId, { from: asked, periods, bucket } = {}) {
  const from = gaExtDate(asked, 'from') ?? plantDateStr();
  const kind = GA_PROJECTION_BUCKETS.includes(bucket) ? bucket : (bucket == null || bucket === '' ? 'week' : null);
  if (!kind) throw gaBad('bucket must be week or month.', 'bucket');
  const n = periods == null || periods === '' ? (kind === 'week' ? 13 : 6) : Number(periods);
  if (!Number.isInteger(n) || n < 1 || n > 52) throw gaBad('periods must be a whole number from 1 to 52.', 'periods');
  const buckets = [];
  for (let i = 0, start = from; i < n; i += 1) {
    const end = kind === 'week' ? gaAddDays(start, 6) : gaMonthEnd(start);
    buckets.push({ from: start, to: end, label: kind === 'week' ? `Week of ${gaColumnLabel({ from: start, to: start })}` : gaColumnLabel({ from: start, to: end }),
      receipts_paise: 0, payments_paise: 0, recurring_in_paise: 0, recurring_out_paise: 0, items: [] });
    start = gaAddDays(end, 1);
  }
  const horizon = buckets[buckets.length - 1].to;
  const fig = await gaExtFigures(bookId, { from: null, to: gaAddDays(from, -1) });
  const kinds = gaLedgerKinds(fig.tree);
  const cashIds = new Set(fig.ledgers.filter(kinds.isCash).map(l => l.id));
  const opening = sum(fig.ledgers.filter(kinds.isCash), l => l.closing);
  const bills = await gaBillsOn(bookId, horizon);
  const bucketOf = day => {
    if (!day || day < from) return 0;
    const at = buckets.findIndex(b => day >= b.from && day <= b.to);
    return at;
  };
  let undated = 0;
  for (const b of bills) {
    const expected = b.due_date ?? b.bill_date;
    const at = bucketOf(expected);
    if (at < 0) continue;
    if (!b.due_date) undated += 1;
    const into = buckets[at];
    if (b.side === 'receivable') into.receipts_paise += b.outstanding_paise; else into.payments_paise += b.outstanding_paise;
    into.items.push({ kind: b.side === 'receivable' ? 'receipt' : 'payment', label: `${b.party} · ${b.bill_ref}`, ledger_id: b.ledger_id,
      due_date: b.due_date, overdue: Boolean(b.due_date && b.due_date < from), amount_paise: b.side === 'receivable' ? b.outstanding_paise : -b.outstanding_paise });
  }
  const recurring = await q(
    `SELECT id, name, voucher_type, template, frequency, day_of_month, next_run_on, end_on FROM ga_recurring
      WHERE book_id = $1 AND active AND next_run_on IS NOT NULL AND next_run_on <= $2::text`, [bookId, horizon]);
  for (const r of recurring) {
    const cash = gaTemplateCash(r.template, id => cashIds.has(id));
    if (!cash) continue;
    for (const day of gaRecurringDays(r, from, horizon)) {
      const at = bucketOf(day);
      if (at < 0) continue;
      if (cash > 0) buckets[at].recurring_in_paise += cash; else buckets[at].recurring_out_paise += -cash;
      buckets[at].items.push({ kind: 'recurring', label: r.name, recurring_id: r.id, due_date: day, amount_paise: cash });
    }
  }
  let running = opening;
  for (const b of buckets) {
    b.net_paise = b.receipts_paise + b.recurring_in_paise - b.payments_paise - b.recurring_out_paise;
    running += b.net_paise;
    b.closing_paise = running;
    b.items.sort((x, y) => Math.abs(y.amount_paise) - Math.abs(x.amount_paise));
    b.item_count = b.items.length;
    b.items = b.items.slice(0, 25);
  }
  return {
    book_id: bookId, from, to: horizon, bucket: kind, opening_paise: opening, buckets,
    lowest: buckets.reduce((m, b) => (m == null || b.closing_paise < m.closing_paise ? { label: b.label, closing_paise: b.closing_paise } : m), null),
    bill_wise: bills.length > 0, recurring: recurring.length,
    notes: [
      'Open bills are expected on their due dates; an overdue one in the first period. A bill with no due date is expected on its own date.',
      'Recurring entries are expected on their schedule; only their cash and bank lines count.',
      'Nothing else is assumed: no sales or purchases not yet billed, no tax payments not yet entered.',
      ...(undated ? [`${undated} bill${undated === 1 ? ' has' : 's have'} no due date.`] : []),
      ...(bills.length ? [] : ['No open bills are recorded yet (Receivables and Payables), so only the recurring entries move the projection.']),
    ],
  };
}

// ── Tax-audit exceptions ─────────────────────────────────────────────────────────────────────────────────────────

// The checks the app knows how to make (MASTER §4 B38), each driven by an active rule of the book's rules registry (Compliance, whose
// seed proposes them: ga-tax-rules-seed.js): a limit or a number of days comes from the rule's params, in whole rupees as the law states
// them, never from here, and so does whether a figure must exceed the limit or reach it (`compare`: 'exceeds' or 'at_least'). A check
// whose rule is not active says "rule not active" and checks nothing.
export const GA_ITAUDIT_CHECKS = Object.freeze([
  Object.freeze({ rule_key: 'IN.ITAUDIT.CASH_PAYMENT', kind: 'cash_payment', compare: 'exceeds',
    title: 'Expenses paid in cash above the limit to a person in a day' }),
  Object.freeze({ rule_key: 'IN.ITAUDIT.CASH_RECEIPT', kind: 'cash_receipt', compare: 'at_least',
    title: 'Cash received from a person in a day at or above the limit' }),
  Object.freeze({ rule_key: 'IN.ITAUDIT.CASH_LOAN_TAKEN', kind: 'loan_taken', compare: 'at_least',
    title: 'Loans or deposits taken in cash at or above the limit' }),
  Object.freeze({ rule_key: 'IN.ITAUDIT.CASH_LOAN_REPAID', kind: 'loan_repaid', compare: 'at_least',
    title: 'Loans or deposits repaid in cash at or above the limit' }),
  Object.freeze({ rule_key: 'IN.ITAUDIT.MSME', kind: 'msme', compare: 'exceeds',
    title: 'Payables to micro and small enterprises unpaid beyond the allowed days' }),
]);

// $1 book, $2 from, $3 to, $4 the cash-in-hand ledgers. Every posted voucher of the period (the Opening voucher and its reversal left
// out) that moved cash, with each of its other lines: the ledger, its tags and its side, and the cash the voucher paid out and took in.
const GA_CASH_LINES_SQL = `
WITH v AS (
  SELECT v.id, v.number, v.voucher_date FROM ga_vouchers v LEFT JOIN ga_vouchers o ON o.id = v.reversal_of_id
   WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
     AND v.voucher_type <> 'opening' AND COALESCE(o.voucher_type <> 'opening', true)
     AND EXISTS (SELECT 1 FROM ga_voucher_lines c WHERE c.voucher_id = v.id AND c.ledger_id = ANY($4::int[]))
)
SELECT v.id AS voucher_id, v.number, v.voucher_date, ln.ledger_id, ln.debit, ln.credit,
       (SELECT COALESCE(SUM(c.credit), 0) FROM ga_voucher_lines c WHERE c.voucher_id = v.id AND c.ledger_id = ANY($4::int[])) AS cash_out,
       (SELECT COALESCE(SUM(c.debit), 0) FROM ga_voucher_lines c WHERE c.voucher_id = v.id AND c.ledger_id = ANY($4::int[])) AS cash_in
  FROM v
  JOIN ga_voucher_lines ln ON ln.voucher_id = v.id AND NOT (ln.ledger_id = ANY($4::int[]))
 ORDER BY v.voucher_date, v.id, ln.line_no`;

const hasTag = (tags, ...wanted) => Array.isArray(tags) && tags.some(t => wanted.includes(String(t).toLowerCase()));
// A limit in the rule's params, in whole rupees (`limit`, as the seed writes it, or `limit_rupees`), as paise; null when there is none.
const gaLimitOf = (params, ...names) => {
  for (const name of names) { const paise = rupeesToPaise(params?.[name]); if (paise != null) return paise; }
  return null;
};
const gaBreaks = (amount, limit, compare) => (compare === 'at_least' ? amount >= limit : amount > limit);

// One day's cash with one person: the lines of the period on that person's ledger, on the side `pick` reads, each no more than the
// cash its voucher moved, summed by (day, ledger).
function gaCashByDay(lines, byId, pick) {
  const day = new Map();
  for (const ln of lines) {
    const l = byId.get(ln.ledger_id);
    const amount = l ? pick(l, ln) : 0;
    if (!(amount > 0)) continue;
    const key = `${ln.voucher_date}:${ln.ledger_id}`;
    if (!day.has(key)) day.set(key, { date: ln.voucher_date, ledger_id: ln.ledger_id, party: l.name, tags: l.tags, amount_paise: 0, vouchers: [] });
    const d = day.get(key);
    d.amount_paise += amount;
    if (!d.vouchers.some(v => v.id === ln.voucher_id)) d.vouchers.push({ id: ln.voucher_id, number: ln.number });
  }
  return [...day.values()];
}

// The tax-audit exception reports of [from, to]. Each check says whether its rule is active (and if not, "rule not active" and nothing
// more), the rule it used (version, section, source, confidence), and what it found: the day, the party, the vouchers, the amount and
// the limit.
export async function gaTaxAuditExceptions(bookId, { from, to } = {}) {
  const range = gaExtRange(from, to, { needFrom: true });
  const rules = await gaActiveRules(q, bookId, { date: range.to });
  const fig = await gaExtFigures(bookId, { from: range.from, to: range.to });
  const kinds = gaLedgerKinds(fig.tree);
  const cashIds = fig.ledgers.filter(kinds.isCashInHand).map(l => l.id);
  const byId = new Map(fig.ledgers.map(l => [l.id, l]));
  const lines = cashIds.length ? await q(GA_CASH_LINES_SQL, [bookId, range.from, range.to, cashIds]) : [];
  const ruleOut = rule => ({ id: rule.id, rule_key: rule.rule_key, version: rule.version, title: rule.title, section: rule.params?.section ?? null,
    effective_from: rule.effective_from, effective_to: rule.effective_to, confidence: rule.confidence, source_title: rule.source_title,
    source_url: rule.source_url, params: rule.params });
  const withVouchers = d => ({ ...d, voucher_id: d.vouchers[0]?.id ?? null, number: d.vouchers.map(v => v.number).join(', ') });

  const results = [];
  for (const check of GA_ITAUDIT_CHECKS) {
    const rule = gaActiveRule(rules, check.rule_key, range.to);
    if (!rule) {
      results.push({ ...check, status: 'rule_not_active', items: [], count: 0, total_paise: 0,
        message: `Rule not active: ${check.rule_key}. Review it in Compliance › Rules (it needs its limit and its source); nothing is checked until it is active.` });
      continue;
    }
    const params = rule.params ?? {};
    const compare = params.compare === 'at_least' || params.compare === 'exceeds' ? params.compare : check.compare;
    let items = [];
    let problem = null;
    if (check.kind === 'msme') {
      const days = Number.isInteger(params.days) && params.days > 0 ? params.days : null;
      const msme = new Set(fig.ledgers.filter(l => hasTag(l.tags, 'msme', 'micro', 'small')).map(l => l.id));
      if (!days) problem = 'The rule gives no number of days (params.days), so there is no limit to check against. Confirm it with the CA and propose a new version.';
      else if (!msme.size) problem = 'No vendor ledger is tagged "msme", so there is nothing to check. Tag the micro and small enterprises in the ledger master.';
      else {
        const bills = await gaBillsOn(bookId, range.to);
        items = bills.filter(b => b.side === 'payable' && msme.has(b.ledger_id) && b.bill_date && gaBreaks(gaDaysIn(b.bill_date, range.to) - 1, days, compare))
          .map(b => ({ date: b.bill_date, ledger_id: b.ledger_id, party: b.party, reference: b.bill_ref, amount_paise: b.outstanding_paise,
            detail: `${gaDaysIn(b.bill_date, range.to) - 1} days unpaid on ${range.to} (allowed ${days})` }));
      }
    } else if (!cashIds.length) {
      problem = 'The book has no cash-in-hand ledger, so no cash moved.';
    } else {
      const limit = gaLimitOf(params, 'limit', 'limit_rupees');
      if (limit == null) problem = 'The rule gives no limit in whole rupees (params.limit).';
      else if (check.kind === 'cash_payment') {
        const carriage = gaLimitOf(params, 'goods_carriage_limit', 'transporter_limit_rupees');
        const paid = gaCashByDay(lines, byId, (l, ln) => ((l.nature === 'expense' || kinds.isParty(l)) && gaToPaise(ln.cash_out) > 0
          ? Math.min(gaToPaise(ln.debit), gaToPaise(ln.cash_out)) : 0));
        items = paid.map(d => ({ ...d, limit_paise: carriage != null && hasTag(d.tags, 'transporter', 'goods_carriage') ? carriage : limit }))
          .filter(d => gaBreaks(d.amount_paise, d.limit_paise, compare)).map(({ tags, ...d }) => withVouchers(d));
      } else if (check.kind === 'cash_receipt') {
        const got = gaCashByDay(lines, byId, (l, ln) => (!kinds.isCash(l) && !kinds.isLoan(l) && gaToPaise(ln.cash_in) > 0
          ? Math.min(gaToPaise(ln.credit), gaToPaise(ln.cash_in)) : 0));
        items = got.filter(d => gaBreaks(d.amount_paise, limit, compare)).map(({ tags, ...d }) => withVouchers({ ...d, limit_paise: limit }));
      } else {
        const taken = check.kind === 'loan_taken';
        for (const ln of lines) {
          const l = byId.get(ln.ledger_id);
          if (!l || !(kinds.isLoan(l) || hasTag(l.tags, 'loan', 'deposit'))) continue;
          const amount = taken ? Math.min(gaToPaise(ln.credit), gaToPaise(ln.cash_in)) : Math.min(gaToPaise(ln.debit), gaToPaise(ln.cash_out));
          if (amount > 0 && gaBreaks(amount, limit, compare)) {
            items.push({ date: ln.voucher_date, ledger_id: ln.ledger_id, party: l.name, amount_paise: amount, limit_paise: limit,
              voucher_id: ln.voucher_id, number: ln.number, detail: taken ? 'taken in cash' : 'repaid in cash' });
          }
        }
      }
    }
    results.push({
      ...check, compare, status: problem ? 'needs_data' : items.length ? 'exceptions' : 'clear', message: problem,
      rule: ruleOut(rule), items, count: items.length, total_paise: sum(items, i => i.amount_paise),
    });
  }
  // Rules of the tax-audit family the app has no check for: listed, so nobody takes their silence for a clean result.
  const known = new Set(GA_ITAUDIT_CHECKS.map(c => c.rule_key));
  const others = rules.filter(r => r.rule_key.startsWith('IN.ITAUDIT.') && !known.has(r.rule_key)
    && gaActiveRule(rules, r.rule_key, range.to)?.id === r.id).map(ruleOut);
  return {
    book_id: bookId, from: range.from, to: range.to, checks: results, unchecked_rules: others,
    notes: [
      'Each check runs only on an active rule of the book (Compliance › Rules): its limit, its section and its source are the rule\'s.',
      'Cash is the Cash-in-Hand ledgers. A payee is an expense or a party ledger; a loan is a ledger under Loans (Liability) or tagged "loan" or "deposit".',
      'A finding is for the tax auditor to review, not a conclusion.',
    ],
  };
}

// ── The letterhead ───────────────────────────────────────────────────────────────────────────────────────────────

// What every printed page of the book wears on top (design §8.6, MASTER §4 B25): the book's name, the legal name, the address, the
// GSTIN and the PAN, from the book's tax profile where Compliance has recorded them and from its billing entity otherwise.
export async function gaLetterhead(bookId) {
  const row = await one(
    `SELECT b.id, b.code, b.name, e.name AS entity_name, e.tagline, e.address, e.city, e.state, e.state_code AS entity_state_code,
            e.gstin AS entity_gstin, p.legal_name, p.gstin, p.pan, p.state_code
       FROM ga_books b
       LEFT JOIN billing_entities e ON e.id = b.billing_entity_id
       LEFT JOIN ga_tax_profiles p ON p.book_id = b.id
      WHERE b.id = $1`, [bookId]);
  if (!row) throw gaError(404, 'GA_NOT_FOUND');
  const gstin = row.gstin || row.entity_gstin || null;
  return {
    book_id: row.id, code: row.code, name: row.name, legal_name: row.legal_name || row.entity_name || row.name,
    tagline: row.tagline || null, address: row.address || null, city: row.city || null, state: row.state || null,
    state_code: row.state_code || row.entity_state_code || null, gstin,
    pan: row.pan || (gstin && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]/.test(gstin) ? gstin.slice(2, 12) : null),
  };
}

// ── The dimension filter ─────────────────────────────────────────────────────────────────────────────────────────

// The book's dimensions and their values, for a report's filter (Ctrl+F): switched-on ones, in their order.
export async function gaDimensionList(bookId) {
  const dims = await q(`SELECT id, code, name, kind FROM ga_dimensions WHERE book_id = $1 AND active ORDER BY sort, id`, [bookId]);
  const values = await q(`SELECT id, dimension_id, code, name FROM ga_dimension_values WHERE book_id = $1 AND active ORDER BY name, id`, [bookId]);
  return { dimensions: dims.map(d => ({ ...d, values: values.filter(v => v.dimension_id === d.id).map(({ dimension_id, ...v }) => v) })) };
}

export { GA_BANK_CASH_GROUPS, GA_PARTY_GROUPS, GA_CASH_IN_HAND, GA_LOANS_GROUP };
