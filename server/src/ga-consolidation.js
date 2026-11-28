// General Accounting — the consolidated view across books (Core slice S8, master design row C1; Reports › Consolidated and
// /general-accounting/consolidation): the trial balance, the profit and loss account and the balance sheet of every book the login may
// read, side by side — a column for each book, their total, the eliminations a person entered, and the consolidated figure.
// "Consolidated view — eliminations are manual": nothing here is posted to any book, and no inter-company figure is found or removed
// by itself (automatic eliminations are W2).
//
// How the books are laid side by side. Every book starts from Tally's group tree (ga-groups.js), so a group is the same group in every
// book when its nature and its name are (capitals aside); a ledger is the same ledger when it sits in the same group under the same
// name. Anything else gets a row of its own, so no figure is lost or merged with a stranger. A group's place in the tree is the first
// book's (by id) that has it.
//
// The figures (posted entries only; whole paise; a balance signed debit less credit):
//   • trial balance: each ledger's balance as at `to`;
//   • profit and loss: each income and expense ledger's movement from `from` to `to`, without the year-end closing journals and their
//     reversals (source_type 'yearend', ga-yearend.js): those move a year's result into the Profit & Loss A/c and are no income or
//     expense of it. The Opening voucher's lines dated in the period are in it (books that begin part-way through a year carry that
//     year's figures to then from Tally);
//   • balance sheet: each asset and liability ledger's balance as at `to`, with the Profit & Loss A/c, and the profit not yet closed into
//     it (every income and expense ledger's balance as at `to`), so the two sides agree in every column.
// An adjustment (ga_consolidation_adjustments) is shown when its period lies within the view's; its lines land on their ledgers' rows,
// in the Eliminations column. It is balanced, so every statement still balances.
//
// Reads go through the pool. The two writes (make an adjustment, void one) take the `qc` / `oc` of their route's transaction, and write
// one audit row in EVERY book the adjustment names (entity 'consolidation_adjustment'), since the log is kept per book. The route has
// asked gaRequire for the right on each of those books first.

import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { plantDateStr } from './plant-calendar.js';
import { gaFyOf, gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_CONSOLIDATION_LABEL, GA_YEAREND_SOURCE, gaAdjustmentCheck, gaAdjustmentInView,
} from '../../client/src/lib/general-accounting/core.js';

const GA_PL_GROUP = 'Profit & Loss';
const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// The period of a view: `to` (today when none), `from` (the start of the financial year that holds `to` when none). Real days, from no
// later than to.
export function gaConsolidationRange(from, to) {
  const day = (v, field) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'string' || !gaIsValidDate(v)) throw gaError(400, 'GA_BAD_DATE', `${field} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
    return v;
  };
  const end = day(to, 'to') ?? plantDateStr();
  const start = day(from, 'from') ?? gaFyOf(end).start;
  if (start > end) throw gaBad('The start date comes after the end date.', 'from');
  return { from: start, to: end };
}

// $1 the books, $2 from, $3 to. Every ledger of the books with its balance as at $3 and its movement from $2, the closing journals and
// their reversals left out of the movement.
const GA_CONS_FIG_SQL = `
SELECT l.book_id, l.id, l.name, l.group_id, l.is_system,
       COALESCE(SUM(p.debit - p.credit), 0) AS closing,
       COALESCE(SUM(p.debit - p.credit) FILTER (WHERE p.voucher_date >= $2::text AND NOT p.closing_entry), 0) AS movement
  FROM ga_ledgers l
  LEFT JOIN (
    SELECT ln.ledger_id, ln.debit, ln.credit, v.voucher_date,
           (COALESCE(v.source_type, '') = '${GA_YEAREND_SOURCE}' OR COALESCE(o.source_type, '') = '${GA_YEAREND_SOURCE}') AS closing_entry
      FROM ga_voucher_lines ln
      JOIN ga_vouchers v ON v.id = ln.voucher_id
      LEFT JOIN ga_vouchers o ON o.id = v.reversal_of_id
     WHERE v.book_id = ANY($1::int[]) AND v.status = 'posted' AND v.voucher_date <= $3::text) p ON p.ledger_id = l.id
 WHERE l.book_id = ANY($1::int[])
 GROUP BY l.id`;

// The adjustments a login may see: those whose every line is on a book it may read. Newest period first.
const GA_ADJ_SQL = `
SELECT a.id, a.title, a.period_from, a.period_to, a.notes, a.total, a.status, a.void_reason, a.voided_by, a.voided_at, a.created_by, a.created_at,
       (SELECT COALESCE(jsonb_agg(jsonb_build_object('line_no', x.line_no, 'book_id', x.book_id, 'ledger_id', x.ledger_id, 'ledger_name', l.name,
                 'debit', x.debit, 'credit', x.credit, 'narration', x.narration) ORDER BY x.line_no), '[]'::jsonb)
          FROM ga_consolidation_adjustment_lines x JOIN ga_ledgers l ON l.id = x.ledger_id WHERE x.adjustment_id = a.id) AS lines
  FROM ga_consolidation_adjustments a
 WHERE EXISTS (SELECT 1 FROM ga_consolidation_adjustment_lines x WHERE x.adjustment_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM ga_consolidation_adjustment_lines x WHERE x.adjustment_id = a.id AND NOT (x.book_id = ANY($1::int[])))
 ORDER BY a.period_to DESC, a.id DESC`;

const gaAdjOut = (a, books) => ({
  id: a.id, title: a.title, period_from: a.period_from, period_to: a.period_to, notes: a.notes, status: a.status,
  total_paise: gaToPaise(a.total), void_reason: a.void_reason, voided_by: a.voided_by, voided_at: a.voided_at,
  created_by: a.created_by, created_at: a.created_at,
  lines: (a.lines ?? []).map(l => ({
    line_no: l.line_no, book_id: l.book_id, book_code: books.get(l.book_id)?.code ?? '', ledger_id: l.ledger_id, ledger_name: l.ledger_name,
    debit_paise: gaToPaise(l.debit), credit_paise: gaToPaise(l.credit), narration: l.narration,
  })),
});

// ── Laying the books side by side (PURE) ─────────────────────────────────────────────────────────────────────────────

const gKey = g => `${g.nature}|${String(g.name).toLowerCase()}`;
const sum = (values, ids) => ids.reduce((s, id) => s + (values[id] ?? 0), 0);

// The merged tree and the merged ledgers of the books, with the eliminations of the adjustments in view on their ledgers' rows.
// `books` [{ id, code, name }] in order; `groups` the books' ga_groups rows; `figures` GA_CONS_FIG_SQL's rows (NUMERIC as given);
// `adjustments` gaAdjOut's, those in view and active.
export function gaConsolidationModel({ books, groups, figures, adjustments = [] }) {
  const ids = books.map(b => b.id);
  const groupsOf = new Map(ids.map(id => [id, new Map()]));
  for (const g of groups) groupsOf.get(g.book_id)?.set(g.id, g);
  const nodes = new Map();
  for (const id of ids) {
    const mine = [...groupsOf.get(id).values()].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    for (const g of mine) {
      const key = gKey(g);
      if (!nodes.has(key)) {
        const parent = groupsOf.get(id).get(g.parent_id);
        nodes.set(key, {
          key, name: g.name, nature: g.nature, gp: g.affects_gross_profit === true, is_system: g.is_system === true, sort: g.sort_order,
          parent: parent && parent.id !== g.id ? gKey(parent) : null, members: {},
        });
      }
      nodes.get(key).members[id] = g.id;
    }
  }
  for (const n of nodes.values()) if (n.parent != null && !nodes.has(n.parent)) n.parent = null;

  const ledgers = new Map();
  const ledgerOf = new Map();          // `${book}:${ledger}` -> merged ledger key
  for (const f of figures) {
    const g = groupsOf.get(f.book_id)?.get(f.group_id);
    if (!g) continue;
    const gk = gKey(g);
    const key = `${gk}::${String(f.name).toLowerCase()}`;
    if (!ledgers.has(key)) ledgers.set(key, { key, group: gk, name: f.name, members: {}, closing: {}, movement: {}, elim: 0 });
    const l = ledgers.get(key);
    l.members[f.book_id] = f.id;
    l.closing[f.book_id] = (l.closing[f.book_id] ?? 0) + gaToPaise(f.closing);
    l.movement[f.book_id] = (l.movement[f.book_id] ?? 0) + gaToPaise(f.movement);
    ledgerOf.set(`${f.book_id}:${f.id}`, key);
  }
  for (const a of adjustments) {
    for (const line of a.lines) {
      const key = ledgerOf.get(`${line.book_id}:${line.ledger_id}`);
      if (key) ledgers.get(key).elim += line.debit_paise - line.credit_paise;
    }
  }
  const kids = new Map();
  for (const n of nodes.values()) {
    if (!kids.has(n.parent)) kids.set(n.parent, []);
    kids.get(n.parent).push(n);
  }
  for (const list of kids.values()) list.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  const ledgersIn = new Map();
  for (const l of ledgers.values()) {
    if (!ledgersIn.has(l.group)) ledgersIn.set(l.group, []);
    ledgersIn.get(l.group).push(l);
  }
  for (const list of ledgersIn.values()) list.sort((a, b) => a.name.localeCompare(b.name));
  return { ids, nodes, ledgers, kids, ledgersIn };
}

// A figure in every column: by book, their total, the eliminations, and the consolidated figure.
const gaMinus = v => (v === 0 ? 0 : -v);   // never -0: a nil figure is nil in every column
const gaValues = (byBook, elim, ids) => {
  const total = sum(byBook, ids);
  return { by_book: byBook, total, elim, consolidated: total + elim };
};
const gaAdd = (a, b, ids) => gaValues(Object.fromEntries(ids.map(id => [id, (a.by_book[id] ?? 0) + (b.by_book[id] ?? 0)])), a.elim + b.elim, ids);
const gaNeg = (a, ids) => gaValues(Object.fromEntries(ids.map(id => [id, gaMinus(a.by_book[id] ?? 0)])), gaMinus(a.elim), ids);
const gaZero = ids => gaValues(Object.fromEntries(ids.map(id => [id, 0])), 0, ids);
const gaIsZero = v => v.elim === 0 && Object.values(v.by_book).every(x => x === 0);

// The rows of a subtree, in tree order (a group, its sub-groups, then its ledgers), each ledger's figure taken by `figureOf(ledger)` →
// { by_book, elim } in the statement's own sign. Groups and ledgers with nothing in any column are left out.
function gaTreeRows(model, tops, figureOf) {
  const rows = [];
  let total = gaZero(model.ids);
  const walk = (node, depth, seen) => {
    if (seen.has(node.key)) return null;
    seen.add(node.key);
    const inner = [];
    let sums = gaZero(model.ids);
    for (const kid of model.kids.get(node.key) ?? []) {
      const got = walk(kid, depth + 1, seen);
      if (got) { inner.push(...got.rows); sums = gaAdd(sums, got.sums, model.ids); }
    }
    for (const l of model.ledgersIn.get(node.key) ?? []) {
      const f = figureOf(l);
      const v = gaValues(f.by_book, f.elim, model.ids);
      if (gaIsZero(v)) continue;
      inner.push({ kind: 'ledger', key: l.key, name: l.name, depth: depth + 1, members: l.members, values: v });
      sums = gaAdd(sums, v, model.ids);
    }
    if (!inner.length) return null;
    return { rows: [{ kind: 'group', key: node.key, name: node.name, depth, nature: node.nature, members: node.members, values: sums }, ...inner], sums };
  };
  for (const top of tops) {
    const got = walk(top, 0, new Set());
    if (got) { rows.push(...got.rows); total = gaAdd(total, got.sums, model.ids); }
  }
  return { rows, total };
}

const gaTops = (model, test) => (model.kids.get(null) ?? []).filter(test);

// The three statements, from the model. PURE.
export function gaConsolidationStatements(model) {
  const { ids } = model;
  const dr = l => ({ by_book: l.closing, elim: l.elim });
  const cr = l => ({ by_book: Object.fromEntries(Object.entries(l.closing).map(([k, v]) => [k, gaMinus(v)])), elim: gaMinus(l.elim) });
  const income = l => ({ by_book: Object.fromEntries(Object.entries(l.movement).map(([k, v]) => [k, gaMinus(v)])), elim: gaMinus(l.elim) });
  const expense = l => ({ by_book: l.movement, elim: l.elim });
  const heading = (key, name) => ({ kind: 'heading', key, name });
  const section = (key, name, rows) => (rows.length ? [heading(key, name), ...rows] : []);
  const totalRow = (key, name, values, strong = true) => ({ kind: 'total', key, name, values, strong });

  // Trial balance: every group in the tree, each ledger's balance (Dr positive); the totals split by side, ledger by ledger: in a book's
  // column its own ledgers', and in the consolidated column the merged ledgers' after the eliminations (a ledger two books share nets
  // there first, so that column is no sum of the others; the Eliminations column is left blank on these two rows).
  const tb = gaTreeRows(model, gaTops(model, () => true), dr);
  const all = [...model.ledgers.values()];
  const sides = side => {
    const byBook = Object.fromEntries(ids.map(id => [id, all.reduce((s, l) => s + Math.max(side * (l.closing[id] ?? 0), 0), 0)]));
    return {
      by_book: byBook, total: sum(byBook, ids), elim: null,
      consolidated: all.reduce((s, l) => s + Math.max(side * (sum(l.closing, ids) + l.elim), 0), 0),
    };
  };
  const tbRows = [...tb.rows, totalRow('tb-dr', 'Total debit balances', sides(1)), totalRow('tb-cr', 'Total credit balances', sides(-1))];

  // Profit and loss: the trading groups, the gross profit, the other income and expenses, the net profit.
  const isPl = n => n.nature === 'income' || n.nature === 'expense';
  const tIncome = gaTreeRows(model, gaTops(model, n => n.nature === 'income' && n.gp), income);
  const tExpense = gaTreeRows(model, gaTops(model, n => n.nature === 'expense' && n.gp), expense);
  const iIncome = gaTreeRows(model, gaTops(model, n => n.nature === 'income' && !n.gp), income);
  const iExpense = gaTreeRows(model, gaTops(model, n => n.nature === 'expense' && !n.gp), expense);
  const gross = gaAdd(tIncome.total, gaNeg(tExpense.total, ids), ids);
  const net = gaAdd(gross, gaAdd(iIncome.total, gaNeg(iExpense.total, ids), ids), ids);
  const plRows = [
    ...section('pl-trading-income', 'Sales and direct income', tIncome.rows),
    ...section('pl-trading-expense', 'Purchases and direct expenses', tExpense.rows),
    totalRow('pl-gross', 'Gross profit (loss when negative)', gross),
    ...section('pl-indirect-income', 'Indirect income', iIncome.rows),
    ...section('pl-indirect-expense', 'Indirect expenses', iExpense.rows),
    totalRow('pl-net', 'Net profit (loss when negative)', net),
  ];

  // Balance sheet: capital and liabilities (Cr positive) with the Profit & Loss A/c and the profit not yet closed, then the assets.
  const liab = gaTreeRows(model, gaTops(model, n => n.nature === 'liability' && !(n.is_system && n.name === GA_PL_GROUP)), cr);
  const plAc = gaTreeRows(model, gaTops(model, n => n.nature === 'liability' && n.is_system && n.name === GA_PL_GROUP), cr);
  const unclosedBy = Object.fromEntries(ids.map(id => [id, gaMinus([...model.ledgers.values()]
    .filter(l => isPl(model.nodes.get(l.group) ?? {})).reduce((s, l) => s + (l.closing[id] ?? 0), 0))]));
  const unclosedElim = gaMinus([...model.ledgers.values()].filter(l => isPl(model.nodes.get(l.group) ?? {})).reduce((s, l) => s + l.elim, 0));
  const unclosed = gaValues(unclosedBy, unclosedElim, ids);
  const assets = gaTreeRows(model, gaTops(model, n => n.nature === 'asset'), dr);
  const liabTotal = gaAdd(gaAdd(liab.total, plAc.total, ids), unclosed, ids);
  const bsRows = [
    heading('bs-liabilities', 'Capital and liabilities'), ...liab.rows, ...plAc.rows,
    { kind: 'line', key: 'bs-unclosed', name: 'Profit not yet closed into the Profit & Loss A/c', depth: 0, values: unclosed },
    totalRow('bs-liab-total', 'Total capital and liabilities', liabTotal),
    ...section('bs-assets', 'Assets', assets.rows),
    totalRow('bs-asset-total', 'Total assets', assets.total),
    totalRow('bs-difference', 'Difference (nil when the books balance)', gaAdd(liabTotal, gaNeg(assets.total, ids), ids), false),
  ];
  return {
    tb: { rows: tbRows },
    pl: { rows: plRows, gross_profit: gross, net_profit: net },
    bs: { rows: bsRows, liabilities: liabTotal, assets: assets.total },
  };
}

// ── The read ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The consolidated view of `bookIds` (the books the login may read) for [from, to]: the books, the three statements, and the adjustments
// (those in the view's period apart, the void ones listed with why).
export async function gaConsolidated(bookIds, { from, to } = {}) {
  const range = gaConsolidationRange(from, to);
  const ids = [...new Set(bookIds)].sort((a, b) => a - b);
  const books = await q('SELECT id, code, name FROM ga_books WHERE id = ANY($1::int[]) ORDER BY id', [ids]);
  const bookIdsSeen = books.map(b => b.id);
  const byId = new Map(books.map(b => [b.id, b]));
  const groups = await q('SELECT id, book_id, parent_id, name, nature, affects_gross_profit, is_system, sort_order FROM ga_groups WHERE book_id = ANY($1::int[])', [bookIdsSeen]);
  const figures = await q(GA_CONS_FIG_SQL, [bookIdsSeen, range.from, range.to]);
  const adjustments = (await q(GA_ADJ_SQL, [bookIdsSeen])).map(a => gaAdjOut(a, byId))
    .map(a => ({ ...a, in_view: a.status === 'active' && gaAdjustmentInView(a, range.from, range.to) }));
  const model = gaConsolidationModel({ books, groups, figures, adjustments: adjustments.filter(a => a.in_view) });
  return {
    label: GA_CONSOLIDATION_LABEL, from: range.from, to: range.to, books,
    ...gaConsolidationStatements(model),
    adjustments,
  };
}

// The books an adjustment names, for the route to ask about before its transaction. A missing adjustment is a 404.
export async function gaAdjustmentBooks(id) {
  const adjId = gaIdOf(id);
  const rows = adjId == null ? [] : await q('SELECT DISTINCT book_id FROM ga_consolidation_adjustment_lines WHERE adjustment_id = $1 ORDER BY book_id', [adjId]);
  if (!rows.length) throw gaError(404, 'GA_NOT_FOUND');
  return { id: adjId, bookIds: rows.map(r => r.book_id) };
}

// The books an adjustment's lines would name, read from a body before the transaction (the route asks gaRequire about each).
export function gaAdjustmentBodyBooks(body) {
  const checked = gaAdjustmentCheck(body?.lines);
  if (checked.problems.length) throw gaBad(checked.problems[0].message, checked.problems[0].field);
  return [...new Set(checked.lines.map(l => l.book_id))].sort((a, b) => a - b);
}

// ── The writes ───────────────────────────────────────────────────────────────────────────────────────────────────────

function gaActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A consolidation write needs to know who is acting: pass { id, name }');
  return { id: Number.isSafeInteger(actor.id) ? actor.id : null, name };
}

// Make an adjustment (body: { title, period_from, period_to, notes, lines: [{ book_id, ledger_id, debit_paise, credit_paise, narration }] }):
// balanced, each line's ledger one of its book's ledgers, every book one of `allowed` (the books the route found the caller may enter
// in). It is shown in a consolidated view whose period holds its own, and posted to no book. Audited in every book it names.
export async function gaCreateAdjustment(qc, oc, input, actor, { allowed }) {
  const by = gaActor(actor);
  const body = input ?? {};
  const title = gaOptionalText(body.title, 'title', 200);
  if (!title) throw gaBad('Give the adjustment a title, like "Inter-company sales, 2026-27".', 'title');
  const day = (v, field, what) => {
    if (typeof v !== 'string' || !gaIsValidDate(v)) throw gaError(400, 'GA_BAD_DATE', `${what} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
    return v;
  };
  const from = day(body.period_from, 'period_from', 'The period\'s start');
  const to = day(body.period_to, 'period_to', 'The period\'s end');
  if (from > to) throw gaBad('The period starts after it ends.', 'period_from');
  const notes = gaOptionalText(body.notes, 'notes', 2000);
  const checked = gaAdjustmentCheck(body.lines);
  if (checked.problems.length) throw gaBad(checked.problems[0].message, checked.problems[0].field);
  const allowedSet = new Set(allowed);
  checked.lines.forEach((l, i) => {
    if (!allowedSet.has(l.book_id)) throw gaError(403, 'GA_FORBIDDEN', `Line ${i + 1} is on a book this login can't enter in.`, { field: `lines[${i}].book_id` });
  });
  const ledgerIds = [...new Set(checked.lines.map(l => l.ledger_id))];
  const found = new Map((await qc('SELECT id, book_id, name FROM ga_ledgers WHERE id = ANY($1::int[])', [ledgerIds])).map(l => [l.id, l]));
  checked.lines.forEach((l, i) => {
    const led = found.get(l.ledger_id);
    if (!led || led.book_id !== l.book_id) throw gaError(409, 'GA_WRONG_BOOK', `Line ${i + 1}'s ledger isn't one of its book's ledgers.`, { field: `lines[${i}].ledger_id` });
  });

  const head = await oc(
    `INSERT INTO ga_consolidation_adjustments (title, period_from, period_to, notes, total, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6, $7)
     RETURNING id, title, period_from, period_to, notes, total, status, created_by, created_at`,
    [title, from, to, notes, gaFromPaise(checked.debit_paise), by.id, by.name]);
  const lines = [];
  for (const [i, l] of checked.lines.entries()) {
    lines.push(await oc(
      `INSERT INTO ga_consolidation_adjustment_lines (adjustment_id, line_no, book_id, ledger_id, debit, credit, narration, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8, $9)
       RETURNING line_no, book_id, ledger_id, debit, credit, narration`,
      [head.id, i + 1, l.book_id, l.ledger_id, gaFromPaise(l.debit_paise), gaFromPaise(l.credit_paise), l.narration, by.id, by.name]));
  }
  const snapshot = {
    ...head, total_paise: checked.debit_paise, total: undefined,
    lines: lines.map(l => ({ line_no: l.line_no, book_id: l.book_id, ledger_id: l.ledger_id, ledger_name: found.get(l.ledger_id).name,
      debit_paise: gaToPaise(l.debit), credit_paise: gaToPaise(l.credit), narration: l.narration })),
  };
  for (const bookId of [...new Set(checked.lines.map(l => l.book_id))].sort((a, b) => a - b)) {
    await gaAudit(qc, { bookId, entity: 'consolidation_adjustment', entityId: head.id, action: 'create', userId: by.id, userName: by.name, after: snapshot });
  }
  return snapshot;
}

// Void an adjustment (body: { reason }, required): it stays, marked void with who and why, and leaves every view. It was never posted,
// so nothing in any book changes. A void one is not voided again (409). Audited in every book it names.
export async function gaVoidAdjustment(qc, oc, id, { reason } = {}, actor) {
  const by = gaActor(actor);
  const adjId = gaIdOf(id);
  if (adjId == null) throw gaError(404, 'GA_NOT_FOUND');
  const why = gaOptionalText(reason, 'reason', 500);
  const before = await oc('SELECT id, title, period_from, period_to, status, total FROM ga_consolidation_adjustments WHERE id = $1 FOR UPDATE', [adjId]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND');
  if (before.status !== 'active') throw gaError(409, 'GA_BAD_INPUT', 'This adjustment is already void.');
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the adjustment is voided: it is kept with it.');
  const after = await oc(
    `UPDATE ga_consolidation_adjustments SET status = 'void', void_reason = $2, voided_by_id = $3, voided_by = $4, voided_at = now()
      WHERE id = $1 RETURNING id, title, period_from, period_to, status, total, void_reason, voided_by, voided_at`, [adjId, why, by.id, by.name]);
  const books = (await qc('SELECT DISTINCT book_id FROM ga_consolidation_adjustment_lines WHERE adjustment_id = $1 ORDER BY book_id', [adjId])).map(r => r.book_id);
  for (const bookId of books) {
    await gaAudit(qc, {
      bookId, entity: 'consolidation_adjustment', entityId: adjId, action: 'void', userId: by.id, userName: by.name, reason: why,
      before: { ...before, total_paise: gaToPaise(before.total), total: undefined }, after: { ...after, total_paise: gaToPaise(after.total), total: undefined },
    });
  }
  return { ...after, total_paise: gaToPaise(after.total), total: undefined };
}

// ── Export (Excel and CSV) ───────────────────────────────────────────────────────────────────────────────────────────

// The view as the sheets ga-reports-ext-export.js writes (gaXlsx, gaCsv): one sheet per statement asked for, a column per book, the
// total, the eliminations and the consolidated figure; and the adjustments in view.
export function gaConsolidationSheets(view, statement = 'all') {
  const money = (key, label) => ({ key, label, kind: 'money' });
  const columns = [
    { key: 'name', label: 'Particulars', kind: 'text' },
    ...view.books.map(b => money(`b${b.id}`, b.code)),
    money('total', 'Total of the books'), money('elim', 'Eliminations'), money('consolidated', 'Consolidated'),
  ];
  const rowOf = r => ({
    name: r.name, _depth: r.depth ?? 0, _bold: r.kind === 'group' || r.kind === 'total', _heading: r.kind === 'heading',
    ...(r.values ? Object.fromEntries(view.books.map(b => [`b${b.id}`, r.values.by_book[b.id] ?? 0])) : {}),
    ...(r.values ? { total: r.values.total, elim: r.values.elim, consolidated: r.values.consolidated } : {}),
  });
  const notes = [GA_CONSOLIDATION_LABEL];
  const sheets = [];
  if (statement === 'all' || statement === 'tb') {
    sheets.push({ name: 'Trial balance', title: `Consolidated trial balance as at ${view.to} (debit positive)`, columns, rows: view.tb.rows.map(rowOf), notes });
  }
  if (statement === 'all' || statement === 'pl') {
    sheets.push({ name: 'Profit and loss', title: `Consolidated profit and loss, ${view.from} to ${view.to}`, columns, rows: view.pl.rows.map(rowOf),
      notes: [...notes, 'The year-end closing journals are left out: they move a year\'s result, and are no income or expense of it.'] });
  }
  if (statement === 'all' || statement === 'bs') {
    sheets.push({ name: 'Balance sheet', title: `Consolidated balance sheet as at ${view.to}`, columns, rows: view.bs.rows.map(rowOf), notes });
  }
  const shown = view.adjustments.filter(a => a.in_view);
  sheets.push({
    name: 'Eliminations', title: `Elimination adjustments in this view (${shown.length})`,
    columns: [
      { key: 'id', label: 'Adjustment', kind: 'number' }, { key: 'title', label: 'Title', kind: 'text' },
      { key: 'period', label: 'Period', kind: 'text' }, { key: 'book', label: 'Book', kind: 'text' }, { key: 'ledger', label: 'Ledger', kind: 'text' },
      money('debit', 'Debit'), money('credit', 'Credit'), { key: 'narration', label: 'Narration', kind: 'text' },
    ],
    rows: shown.flatMap(a => a.lines.map(l => ({
      id: a.id, title: a.title, period: `${a.period_from} to ${a.period_to}`, book: l.book_code, ledger: l.ledger_name,
      debit: l.debit_paise || null, credit: l.credit_paise || null, narration: l.narration ?? '',
    }))),
    notes: ['Entered by hand. Never posted to any book.'],
  });
  return sheets;
}
