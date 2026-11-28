// General Accounting — what the Reports, overview and exports slice (S6, design 2026-11-20 §8.6) keeps: a login's saved views of a
// report and its Overview tiles (ga_saved_views), the book's statement mappings and who confirmed them (ga_report_mappings), and the
// closing stock entered as at a day with the journal drafted for it (ga_closing_stock). Migration 20261120136000_ga_reports.sql.
//
// Every write runs on the transaction's qc / oc (never the pool: on Vercel the pool is one client, and a pool call inside a
// transaction would wait for it), and writes ONE audit row in the same transaction (gaAudit, source 'ui'). The route has asked
// gaRequire who may, before the transaction.
//
// The closing-stock journal is made through gaCreateTaxedDraft, the ONE builder of app-made drafts (design §8.0 item 5), with source
// type 'closing_stock' and the entry's id, and is a DRAFT: it reaches the books only through submit and approval, like any entry.

import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaCreateTaxedDraft } from './ga-vouchers.js';
import {
  GA_TEMPLATES, GA_TEMPLATE_KEYS, GA_STOCK_GROUP, gaCleanOverrides, gaExtTree, gaLedgerKinds, gaMappingOf, gaResolveGroupLine,
  gaResolveLine,
} from './ga-reports-ext.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const GA_VIEW_NAME_MAX = 80;
const GA_VIEW_PARAMS_MAX = 20000;            // characters of JSON a saved view keeps: periods, filters, columns, hidden lines
const GA_VIEWS_PER_REPORT = 50;
const GA_TILES_MAX = 30;
const GA_NOTE_MAX = 500;
const GA_REPORT_KEY = /^[a-z][a-z0-9-]{0,39}$/;
const GA_TILE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const GA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const GA_OVERVIEW_VIEW = Object.freeze({ report: 'overview', name: 'Overview tiles' });

function gaActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A report write needs to know who is acting: pass { id, name }');
  return { id: actor.id, name };
}

// ── Saved views ──────────────────────────────────────────────────────────────────────────────────────────────────

const GA_VIEW_COLS = 'id, book_id, user_id, report, name, params, is_default, created_at, updated_at';

// A saved view's parts as sent: the report it is of (a tab key), its name, its params (a JSON object, not too large) and whether it
// opens by default. `partial` lets an edit leave out what it does not change.
function gaViewInput(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.report !== undefined) {
    if (typeof body.report !== 'string' || !GA_REPORT_KEY.test(body.report)) throw gaBad('Say which report the view is of.', 'report');
    out.report = body.report;
  }
  if (!partial || body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
    if (!name) throw gaBad('Give the view a name.', 'name');
    if (name.length > GA_VIEW_NAME_MAX || /[\u0000-\u001f]/.test(name)) throw gaBad(`A view's name is at most ${GA_VIEW_NAME_MAX} plain characters.`, 'name');
    out.name = name;
  }
  if (!partial || body.params !== undefined) {
    const params = body.params ?? {};
    if (params === null || typeof params !== 'object' || Array.isArray(params)) throw gaBad("A view's settings are a JSON object.", 'params');
    const text = JSON.stringify(params);
    if (text.length > GA_VIEW_PARAMS_MAX) throw gaBad('Those settings are too large to keep as a view.', 'params');
    out.params = text;
  }
  if (body.is_default !== undefined) {
    if (typeof body.is_default !== 'boolean') throw gaBad('is_default must be true or false.', 'is_default');
    out.is_default = body.is_default;
  }
  return out;
}

// A login's own views of one report in one book, by name. Nobody sees another's.
export async function gaListViews(bookId, userId, report) {
  if (typeof report !== 'string' || !GA_REPORT_KEY.test(report)) throw gaBad('Say which report the views are of.', 'report');
  return { views: await q(`SELECT ${GA_VIEW_COLS} FROM ga_saved_views WHERE book_id = $1 AND user_id = $2 AND report = $3 ORDER BY lower(name), id`, [bookId, userId, report]) };
}

// Save a view: a new one, or the one of the same name (capitals aside) replaced. One default per report: making this one the default
// takes it off the other.
export async function gaSaveView(qc, oc, body, actor, { bookId }) {
  const by = gaActor(actor);
  const v = gaViewInput(body);
  const before = await oc(
    `SELECT ${GA_VIEW_COLS} FROM ga_saved_views WHERE book_id = $1 AND user_id = $2 AND report = $3 AND lower(name) = lower($4) FOR UPDATE`,
    [bookId, by.id, v.report, v.name]);
  if (!before) {
    const count = await oc('SELECT COUNT(*)::int AS n FROM ga_saved_views WHERE book_id = $1 AND user_id = $2 AND report = $3', [bookId, by.id, v.report]);
    if (count.n >= GA_VIEWS_PER_REPORT) throw gaError(409, 'GA_BAD_INPUT', `At most ${GA_VIEWS_PER_REPORT} views of one report. Delete one first.`);
  }
  if (v.is_default) {
    await qc(`UPDATE ga_saved_views SET is_default = false, updated_at = now()
               WHERE book_id = $1 AND user_id = $2 AND report = $3 AND is_default AND lower(name) <> lower($4)`, [bookId, by.id, v.report, v.name]);
  }
  const view = before
    ? await oc(`UPDATE ga_saved_views SET params = $2::jsonb, name = $3, is_default = COALESCE($4, is_default), updated_at = now()
                 WHERE id = $1 RETURNING ${GA_VIEW_COLS}`, [before.id, v.params, v.name, v.is_default ?? null])
    : await oc(`INSERT INTO ga_saved_views (book_id, user_id, user_name, report, name, params, is_default, created_by_id, created_by)
                VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $2, $3) RETURNING ${GA_VIEW_COLS}`,
      [bookId, by.id, by.name, v.report, v.name, v.params, v.is_default === true]);
  await gaAudit(qc, { bookId, entity: 'saved_view', entityId: view.id, action: before ? 'update' : 'create', userId: by.id, userName: by.name,
    before: before ?? null, after: view });
  return view;
}

// The view's own row, if it is this login's. Another's, or none, is the same 404.
async function gaOwnView(oc, id, userId) {
  const viewId = gaIdOf(id);
  const row = viewId == null ? null : await oc(`SELECT ${GA_VIEW_COLS} FROM ga_saved_views WHERE id = $1 FOR UPDATE`, [viewId]);
  if (!row || row.user_id !== userId) throw gaError(404, 'GA_NOT_FOUND');
  return row;
}

// The book a view lives in, for the route's gaRequire (read before the transaction). None is null.
export async function gaViewBookOf(id) {
  const viewId = gaIdOf(id);
  return viewId == null ? null : (await one('SELECT book_id FROM ga_saved_views WHERE id = $1', [viewId]))?.book_id ?? null;
}

export async function gaUpdateView(qc, oc, id, body, actor) {
  const by = gaActor(actor);
  const before = await gaOwnView(oc, id, by.id);
  const v = gaViewInput(body, { partial: true });
  if (v.report && v.report !== before.report) throw gaBad("A view stays the view of its report.", 'report');
  if (v.name && v.name.toLowerCase() !== before.name.toLowerCase()) {
    const clash = await oc('SELECT id FROM ga_saved_views WHERE book_id = $1 AND user_id = $2 AND report = $3 AND lower(name) = lower($4) AND id <> $5',
      [before.book_id, by.id, before.report, v.name, before.id]);
    if (clash) throw gaError(409, 'GA_EXISTS', 'You already have a view of that name for this report.');
  }
  if (v.is_default) {
    await qc('UPDATE ga_saved_views SET is_default = false, updated_at = now() WHERE book_id = $1 AND user_id = $2 AND report = $3 AND is_default AND id <> $4',
      [before.book_id, by.id, before.report, before.id]);
  }
  const view = await oc(
    `UPDATE ga_saved_views SET name = COALESCE($2, name), params = COALESCE($3::jsonb, params), is_default = COALESCE($4, is_default), updated_at = now()
      WHERE id = $1 RETURNING ${GA_VIEW_COLS}`, [before.id, v.name ?? null, v.params ?? null, v.is_default ?? null]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'saved_view', entityId: view.id, action: 'update', userId: by.id, userName: by.name, before, after: view });
  return view;
}

export async function gaDeleteView(qc, oc, id, actor) {
  const by = gaActor(actor);
  const before = await gaOwnView(oc, id, by.id);
  await qc('DELETE FROM ga_saved_views WHERE id = $1', [before.id]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'saved_view', entityId: before.id, action: 'delete', userId: by.id, userName: by.name, before });
}

// The Overview's tiles, in the order the login put them: kept as the login's default view of the 'overview' report. Each tile is a key
// the screen knows; an unknown one is refused here only in shape, since a later build may add tiles.
export async function gaSaveTiles(qc, oc, { book_id: bookId, tiles }, actor) {
  if (!Array.isArray(tiles) || tiles.length > GA_TILES_MAX) throw gaBad(`The tiles are a list of at most ${GA_TILES_MAX}.`, 'tiles');
  if (tiles.some(t => typeof t !== 'string' || !GA_TILE_KEY.test(t))) throw gaBad('A tile is named by its key.', 'tiles');
  const clean = [...new Set(tiles)];
  return gaSaveView(qc, oc, { report: GA_OVERVIEW_VIEW.report, name: GA_OVERVIEW_VIEW.name, params: { tiles: clean }, is_default: true }, actor, { bookId });
}

// ── Statement mappings ───────────────────────────────────────────────────────────────────────────────────────────

const gaTemplateOf = key => {
  if (typeof key !== 'string' || !GA_TEMPLATE_KEYS.includes(key)) throw gaBad(`template must be one of: ${GA_TEMPLATE_KEYS.join(', ')}.`, 'template');
  return GA_TEMPLATES[key];
};

const GA_SOURCE_WORDS = Object.freeze({
  ledger_override: 'chosen for this ledger', report_line: "the ledger master's report line", stock_change: 'takes the change in closing stock',
  group_override: 'chosen for its group', inherited_override: 'chosen for a group above it', default: 'the default for its group', fallback: 'not mapped: the fallback for its nature',
});

// The mapping screen's answer: the template's lines, every group and every ledger of the book with the line it falls into and why, the
// overrides chosen, and who confirmed the mapping (or that nobody has).
export async function gaMappingView(bookId, templateKey) {
  const template = gaTemplateOf(templateKey);
  const mapping = await gaMappingOf(bookId, templateKey);
  const groups = await q('SELECT id, parent_id, name, nature, affects_gross_profit, is_system, sort_order FROM ga_groups WHERE book_id = $1 ORDER BY sort_order, id', [bookId]);
  const ledgers = await q(
    `SELECT l.id, l.name, l.group_id, l.report_line, l.active,
            EXISTS (SELECT 1 FROM ga_closing_stock c WHERE c.book_id = l.book_id AND c.change_ledger_id = l.id) AS takes_change
       FROM ga_ledgers l WHERE l.book_id = $1 ORDER BY lower(l.name), l.id`, [bookId]);
  const tree = gaExtTree(groups);
  const ordered = [];
  const walk = (g, depth, seen) => {
    if (seen.has(g.id)) return;
    seen.add(g.id);
    ordered.push({ ...g, depth });
    for (const k of tree.children(g.id)) walk(k, depth + 1, seen);
  };
  const seen = new Set();
  for (const g of tree.tops()) walk(g, 0, seen);
  const groupRows = ordered.map(g => {
    const r = gaResolveGroupLine({ group: g, tree, template, overrides: mapping.overrides });
    return { id: g.id, parent_id: g.parent_id, name: g.name, nature: g.nature, depth: g.depth, statement: g.nature === 'income' || g.nature === 'expense' ? 'pl' : 'bs',
      line: r.line, source: r.source, why: GA_SOURCE_WORDS[r.source], unmapped: Boolean(r.unmapped), override: mapping.overrides.groups[String(g.id)] ?? null };
  });
  const ledgerRows = ledgers.map(l => {
    const nature = tree.natureOf(l.group_id);
    const r = gaResolveLine({ ledger: { ...l, nature }, tree, template, overrides: mapping.overrides, isChange: l.takes_change });
    return { id: l.id, name: l.name, group_id: l.group_id, group_name: tree.byId.get(l.group_id)?.name ?? '', nature, active: l.active,
      statement: nature === 'income' || nature === 'expense' ? 'pl' : 'bs', line: r.line, source: r.source, why: GA_SOURCE_WORDS[r.source],
      unmapped: Boolean(r.unmapped), override: mapping.overrides.ledgers[String(l.id)] ?? null };
  });
  return {
    book_id: bookId,
    template: { key: template.key, label: template.label, bs: template.bs, pl: template.pl, sides: template.sides },
    status: mapping.status, version: mapping.version, confirmed_by: mapping.confirmed_by, confirmed_at: mapping.confirmed_at,
    confirm_note: mapping.confirm_note, updated_by: mapping.updated_by ?? null, updated_at: mapping.updated_at ?? null,
    overrides: mapping.overrides, groups: groupRows, ledgers: ledgerRows,
    unmapped: { groups: groupRows.filter(g => g.unmapped).length, ledgers: ledgerRows.filter(l => l.unmapped).length },
    note: 'A starting point to confirm with a professional: the defaults follow Tally\'s groups, and any group or ledger can be moved.',
  };
}

// Replace the overrides of a template (body: { book_id, template, overrides: { groups: { id: line }, ledgers: { id: line } } }). Each
// group and ledger must be the book's, and each line one the template has for the statement of its nature (a balance-sheet line for
// an asset or liability, a profit-and-loss line for an income or expense). A change unconfirms the mapping: it is a new version, and
// whoever confirms it next confirms what it now says.
export async function gaSaveMapping(qc, oc, body, actor) {
  const by = gaActor(actor);
  const bookId = gaIdOf(body.book_id);
  const template = gaTemplateOf(body.template);
  const raw = body.overrides;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw gaBad('The overrides are { groups: {…}, ledgers: {…} }.', 'overrides');
  const overrides = gaCleanOverrides(raw);
  const given = ['groups', 'ledgers'].reduce((n, part) => n + Object.keys(raw[part] ?? {}).length, 0);
  const kept = Object.keys(overrides.groups).length + Object.keys(overrides.ledgers).length;
  if (given !== kept) throw gaBad('Each override is a group or ledger id and the key of a line.', 'overrides');
  const groupIds = Object.keys(overrides.groups).map(Number);
  const ledgerIds = Object.keys(overrides.ledgers).map(Number);
  const groups = groupIds.length ? await qc('SELECT id, nature FROM ga_groups WHERE book_id = $1 AND id = ANY($2::int[])', [bookId, groupIds]) : [];
  const ledgers = ledgerIds.length ? await qc(
    'SELECT l.id, g.nature FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id WHERE l.book_id = $1 AND l.id = ANY($2::int[])', [bookId, ledgerIds]) : [];
  if (groups.length !== groupIds.length || ledgers.length !== ledgerIds.length) {
    throw gaError(409, 'GA_WRONG_BOOK', "An override names a group or ledger that isn't one of this book's.", { field: 'overrides' });
  }
  const lineOk = (nature, key) => {
    const statement = nature === 'income' || nature === 'expense' ? 'pl' : 'bs';
    return template[statement].some(l => l.key === key);
  };
  for (const g of groups) if (!lineOk(g.nature, overrides.groups[String(g.id)])) throw gaBad(`That line isn't one of ${template.label}'s for a group of this nature.`, 'overrides');
  for (const l of ledgers) if (!lineOk(l.nature, overrides.ledgers[String(l.id)])) throw gaBad(`That line isn't one of ${template.label}'s for a ledger of this nature.`, 'overrides');
  const before = await oc('SELECT * FROM ga_report_mappings WHERE book_id = $1 AND template = $2 FOR UPDATE', [bookId, template.key]);
  const after = before
    ? await oc(`UPDATE ga_report_mappings SET overrides = $3::jsonb, status = 'unconfirmed', version = version + 1, confirmed_by_id = NULL,
                       confirmed_by = NULL, confirmed_at = NULL, confirm_note = NULL, updated_by_id = $4, updated_by = $5, updated_at = now()
                 WHERE book_id = $1 AND template = $2 RETURNING *`, [bookId, template.key, JSON.stringify(overrides), by.id, by.name])
    : await oc(`INSERT INTO ga_report_mappings (book_id, template, overrides, updated_by_id, updated_by, updated_at, created_by_id, created_by)
                VALUES ($1, $2, $3::jsonb, $4, $5, now(), $4, $5) RETURNING *`, [bookId, template.key, JSON.stringify(overrides), by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'report_mapping', entityId: after.id, action: 'update', userId: by.id, userName: by.name, before, after });
  return after;
}

// Confirm a template's mapping as it stands (body: { book_id, template, note }): who confirmed it, when, and their note (the
// professional it was reviewed with, say). The defaults can be confirmed too: confirming writes the row.
export async function gaConfirmMapping(qc, oc, body, actor) {
  const by = gaActor(actor);
  const bookId = gaIdOf(body.book_id);
  const template = gaTemplateOf(body.template);
  const note = gaOptionalText(body.note, 'note', GA_NOTE_MAX);
  let before = await oc('SELECT * FROM ga_report_mappings WHERE book_id = $1 AND template = $2 FOR UPDATE', [bookId, template.key]);
  if (!before) {
    before = await oc(`INSERT INTO ga_report_mappings (book_id, template, created_by_id, created_by) VALUES ($1, $2, $3, $4)
                       ON CONFLICT (book_id, template) DO NOTHING RETURNING *`, [bookId, template.key, by.id, by.name])
      ?? await oc('SELECT * FROM ga_report_mappings WHERE book_id = $1 AND template = $2 FOR UPDATE', [bookId, template.key]);
  }
  if (before.status === 'confirmed') return before;
  const after = await oc(
    `UPDATE ga_report_mappings SET status = 'confirmed', confirmed_by_id = $3, confirmed_by = $4, confirmed_at = now(), confirm_note = $5
      WHERE book_id = $1 AND template = $2 RETURNING *`, [bookId, template.key, by.id, by.name, note]);
  await gaAudit(qc, { bookId, entity: 'report_mapping', entityId: after.id, action: 'confirm', userId: by.id, userName: by.name, reason: note, before, after });
  return after;
}

// ── Closing stock ────────────────────────────────────────────────────────────────────────────────────────────────

const GA_CLOSING_COLS = `c.id, c.book_id, c.as_on, c.amount, c.stock_ledger_id, c.change_ledger_id, c.book_balance, c.adjustment, c.voucher_id,
  c.basis, c.notes, c.created_by, c.created_at, v.status AS voucher_status, v.number AS voucher_number, v.reversed_by_id,
  sl.name AS stock_ledger_name, cl.name AS change_ledger_name`;
const gaClosingOut = r => ({
  id: r.id, book_id: r.book_id, as_on: r.as_on, amount_paise: gaToPaise(r.amount), stock_ledger_id: r.stock_ledger_id, stock_ledger_name: r.stock_ledger_name,
  change_ledger_id: r.change_ledger_id, change_ledger_name: r.change_ledger_name, book_balance_paise: gaToPaise(r.book_balance),
  adjustment_paise: gaToPaise(r.adjustment), voucher_id: r.voucher_id, voucher_number: r.voucher_number,
  voucher_status: r.voucher_id == null ? null : r.reversed_by_id != null ? 'reversed' : r.voucher_status,
  basis: r.basis, notes: r.notes, created_by: r.created_by, created_at: r.created_at,
});

// The ledgers a closing-stock entry may use: a stock ledger is under Stock-in-Hand; the change goes to an income or expense ledger.
async function gaClosingLedgers(bookId) {
  const groups = await q('SELECT id, parent_id, name, nature, affects_gross_profit, is_system, sort_order FROM ga_groups WHERE book_id = $1', [bookId]);
  const tree = gaExtTree(groups);
  const kinds = gaLedgerKinds(tree);
  const ledgers = (await q('SELECT id, name, group_id, active, manual_entry, report_line FROM ga_ledgers WHERE book_id = $1 ORDER BY lower(name), id', [bookId]))
    .map(l => ({ ...l, nature: tree.natureOf(l.group_id), group_name: tree.byId.get(l.group_id)?.name ?? '' }));
  return {
    tree, kinds,
    stock: ledgers.filter(l => kinds.isStock(l)),
    change: ledgers.filter(l => kinds.isPl(l)),
  };
}

// What each entry did, newest first, and for every day entered: the value last entered, what the stock ledger shows in the books as at
// that day now (posted entries only), and the difference, so an entry overtaken by later postings (a correction of an earlier month,
// say) is seen and can be brought into line with one more journal.
export async function gaClosingStockList(bookId) {
  const entries = (await q(
    `SELECT ${GA_CLOSING_COLS}
       FROM ga_closing_stock c
       LEFT JOIN ga_vouchers v ON v.id = c.voucher_id
       JOIN ga_ledgers sl ON sl.id = c.stock_ledger_id
       JOIN ga_ledgers cl ON cl.id = c.change_ledger_id
      WHERE c.book_id = $1 ORDER BY c.as_on DESC, c.id DESC`, [bookId])).map(gaClosingOut);
  const latest = new Map();
  for (const e of entries) {
    const key = `${e.as_on}:${e.stock_ledger_id}`;
    if (!latest.has(key)) latest.set(key, e);
  }
  const days = [];
  for (const e of latest.values()) {
    const row = await one(
      `SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS balance FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
        WHERE ln.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2::text`, [e.stock_ledger_id, e.as_on]);
    const inBooks = gaToPaise(row.balance);
    days.push({ as_on: e.as_on, stock_ledger_id: e.stock_ledger_id, stock_ledger_name: e.stock_ledger_name, entered_paise: e.amount_paise,
      in_books_paise: inBooks, difference_paise: e.amount_paise - inBooks, last_entry_id: e.id, pending: e.voucher_status === 'draft' || e.voucher_status === 'submitted' });
  }
  const { stock, change } = await gaClosingLedgers(bookId);
  const last = entries[0];
  return {
    book_id: bookId, entries, days,
    ledgers: {
      stock: stock.map(l => ({ id: l.id, name: l.name, group_name: l.group_name, active: l.active })),
      change: change.map(l => ({ id: l.id, name: l.name, group_name: l.group_name, nature: l.nature, active: l.active,
        suggested: l.report_line === 'changes_in_inventories' })),
    },
    defaults: last ? { stock_ledger_id: last.stock_ledger_id, change_ledger_id: last.change_ledger_id } : null,
    notes: [
      'The journal brings the stock ledger to the value entered, as at the day entered: Dr stock, Cr the change ledger for a rise; the reverse for a fall.',
      'It is a draft: it reaches the books when it is submitted and approved, like any entry.',
      'Valuation from the ERP\'s stock records comes later (wave 2); the value and its basis here are a person\'s, to confirm.',
    ],
  };
}

// Enter the closing stock as at a day (body: { book_id, as_on, amount_paise, stock_ledger_id, change_ledger_id, basis, notes,
// client_key }). The entry is recorded, and the journal that brings the stock ledger from its balance in the books as at that day
// (posted entries only) to the value entered is drafted, dated that day. When the books already show the value, no journal is needed,
// and the entry says so. Refused while another closing-stock journal of the book is still a draft or waiting for approval: it was
// worked out against the same balance, and both posting would count the change twice.
export async function gaDraftClosingStock(qc, oc, body, actor) {
  const by = gaActor(actor);
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  if (!gaIsValidDate(body.as_on)) throw gaError(400, 'GA_BAD_DATE', "The day isn't a valid date. Write it as YYYY-MM-DD.", { field: 'as_on' });
  const amount = body.amount_paise;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', 'Enter the closing stock in whole paise, nil or more.', { field: 'amount_paise' });
  const stockId = gaIdOf(body.stock_ledger_id);
  const changeId = gaIdOf(body.change_ledger_id);
  if (stockId == null) throw gaBad('Choose the stock ledger (under Stock-in-Hand).', 'stock_ledger_id');
  if (changeId == null) throw gaBad('Choose the ledger that takes the change in stock.', 'change_ledger_id');
  if (stockId === changeId) throw gaBad('The stock ledger and the change ledger are two different ledgers.', 'change_ledger_id');
  const basis = gaOptionalText(body.basis, 'basis', GA_NOTE_MAX);
  const notes = gaOptionalText(body.notes, 'notes', GA_NOTE_MAX);

  const key = body.client_key == null || body.client_key === '' ? null : body.client_key;
  if (key !== null && (typeof key !== 'string' || !GA_UUID.test(key))) throw gaBad("The save key isn't a valid key.", 'client_key');

  // One closing-stock entry of a book at a time, so two cannot both find no journal waiting.
  await oc('SELECT pg_advisory_xact_lock(764106, $1)', [bookId]);
  // The same save sent again (a retry, a second press) answers with the entry the first one made.
  if (key !== null) {
    const again = await oc(
      `SELECT ${GA_CLOSING_COLS} FROM ga_closing_stock c JOIN ga_vouchers v ON v.id = c.voucher_id
         JOIN ga_ledgers sl ON sl.id = c.stock_ledger_id JOIN ga_ledgers cl ON cl.id = c.change_ledger_id
        WHERE c.book_id = $1 AND v.client_key = $2::uuid AND v.created_by_id = $3`, [bookId, key, by.id]);
    if (again) return { entry: gaClosingOut(again), voucher: { id: again.voucher_id, number: again.voucher_number, status: again.voucher_status }, needed: true, existing: true };
  }
  const { kinds, tree } = await gaClosingLedgersOn(qc, bookId);
  const stock = await oc('SELECT id, name, group_id, active FROM ga_ledgers WHERE id = $1 AND book_id = $2', [stockId, bookId]);
  const change = await oc('SELECT id, name, group_id, active FROM ga_ledgers WHERE id = $1 AND book_id = $2', [changeId, bookId]);
  if (!stock || !change) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's.", { field: !stock ? 'stock_ledger_id' : 'change_ledger_id' });
  if (!kinds.isStock(stock)) throw gaError(409, 'GA_SHAPE', `${stock.name} isn't under ${GA_STOCK_GROUP}: closing stock is valued on a stock ledger.`, { field: 'stock_ledger_id' });
  if (!kinds.isPl({ nature: tree.natureOf(change.group_id) })) {
    throw gaError(409, 'GA_SHAPE', `${change.name} isn't an income or expense ledger: the change in stock goes to the profit and loss account.`, { field: 'change_ledger_id' });
  }
  const waiting = await oc(
    `SELECT v.id, v.number, v.status FROM ga_closing_stock c JOIN ga_vouchers v ON v.id = c.voucher_id
      WHERE c.book_id = $1 AND v.status IN ('draft', 'submitted') ORDER BY v.id LIMIT 1`, [bookId]);
  if (waiting) {
    throw gaError(409, 'GA_CHANGED', `A closing-stock journal is still ${waiting.status === 'draft' ? 'a draft' : 'waiting for approval'} (voucher ${waiting.id}). Post or discard it first, then enter this one: it was worked out on the same balance.`,
      { voucher_id: waiting.id });
  }
  const balance = gaToPaise((await oc(
    `SELECT COALESCE(SUM(ln.debit - ln.credit), 0) AS balance FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE ln.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2::text`, [stockId, body.as_on])).balance);
  const adjustment = amount - balance;
  const entry = await oc(
    `INSERT INTO ga_closing_stock (book_id, as_on, amount, stock_ledger_id, change_ledger_id, book_balance, adjustment, basis, notes, created_by_id, created_by)
     VALUES ($1, $2, $3::numeric, $4, $5, $6::numeric, $7::numeric, $8, $9, $10, $11) RETURNING id`,
    [bookId, body.as_on, gaFromPaise(amount), stockId, changeId, gaFromPaise(balance), gaFromPaise(adjustment), basis, notes, by.id, by.name]);
  let voucher = null;
  if (adjustment !== 0) {
    const rise = adjustment > 0;
    const size = Math.abs(adjustment);
    const rupees = paise => gaFormatINR(paise);
    voucher = await gaCreateTaxedDraft(qc, oc, {
      book_id: bookId, voucher_type: 'journal', voucher_date: body.as_on,
      narration: `Closing stock as at ${body.as_on}: ${rupees(amount)}${basis ? ` (${basis})` : ''}. Brings ${stock.name} from ${rupees(balance)} to ${rupees(amount)}.`,
      reference: `Closing stock ${body.as_on}`,
      lines: rise
        ? [{ ledger_id: stockId, debit_paise: size, credit_paise: 0 }, { ledger_id: changeId, debit_paise: 0, credit_paise: size }]
        : [{ ledger_id: changeId, debit_paise: size, credit_paise: 0 }, { ledger_id: stockId, debit_paise: 0, credit_paise: size }],
      source_type: 'closing_stock', source_id: entry.id, client_key: key,
    }, { ...by, roles: actor.roles }, { source: 'ui' });
    await qc('UPDATE ga_closing_stock SET voucher_id = $2 WHERE id = $1', [entry.id, voucher.id]);
  }
  const saved = await oc(
    `SELECT ${GA_CLOSING_COLS} FROM ga_closing_stock c LEFT JOIN ga_vouchers v ON v.id = c.voucher_id
       JOIN ga_ledgers sl ON sl.id = c.stock_ledger_id JOIN ga_ledgers cl ON cl.id = c.change_ledger_id WHERE c.id = $1`, [entry.id]);
  const out = gaClosingOut(saved);
  await gaAudit(qc, { bookId, entity: 'closing_stock', entityId: entry.id, action: 'create', userId: by.id, userName: by.name, after: out });
  return { entry: out, voucher, needed: adjustment !== 0 };
}

// gaClosingLedgers' tree and kinds, read on the transaction's qc.
async function gaClosingLedgersOn(qc, bookId) {
  const groups = await qc('SELECT id, parent_id, name, nature, affects_gross_profit, is_system, sort_order FROM ga_groups WHERE book_id = $1', [bookId]);
  const tree = gaExtTree(groups);
  return { tree, kinds: gaLedgerKinds(tree) };
}

// ── Demo ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The slice's demo seed (common brief: gaSeed<Slice>Demo(qc, oc, { bookId, actors })). The Reports, overview and exports slice creates
// no demo records of its own (its brief: "nothing to create"): its screens read the books the other slices' demo seeds fill. A closing
// stock, a mapping's confirmation and a login's tiles are a person's acts, made on the screens. It checks the book is there, so a wrong
// id is said, and answers what it made: nothing.
export async function gaSeedReportsDemo(qc, oc, { bookId } = {}) {
  const book = await oc('SELECT id FROM ga_books WHERE id = $1', [bookId]);
  if (!book) throw new Error(`gaSeedReportsDemo: there is no book ${bookId}`);
  return { created: [], note: 'Reports, overview and exports create no demo records: they read the books.' };
}
