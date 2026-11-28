// General Accounting — Tally's stock items through the import (design docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md
// §8.4–§8.6; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Tasks 3, 5 and 6, rulings R1–R4, R19, R28): the items import's
// checks, its view, the item and party choices remembered for the book, the unchecked choices of the real-books copy, and the ERP
// additions list with the loader's results taken back.
//
// The choices live in ga_import_maps: kind 'item' keyed by Tally's GUID (else 'name:' + the name as matching reads it), kind 'party' keyed
// by the party's Tally name as matching reads it. A choice is a decision (match, add, ledger_lines; a party also unlinked), its ERP target
// by bare id, whether a person checked it, who and when, and why it was made. Proposals are never stored (R3): they are worked out each
// time the screen asks, and when the copy's unchecked choices are written.
//
// This module never writes an ERP table: an item or party the ERP lacks goes on the additions list, which the ERP-side loader
// (server/src/erp-additions.js, scripts/erp-additions-load.mjs) loads through the ERP's own code; its result file comes back here. It
// imports nothing of ga-migration.js, which calls into it, and it reads its imports only inside functions (ga-trade-masters.js imports
// ga-migration.js, so a value read at this file's top level could be read before it exists).

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaNormName } from './ga-import.js';
import { gaCan } from './ga-rules.js';
import { gaIdOf, gaUpdateLedger } from './ga-masters.js';
import { gaDraftCustomerOf, gaItemSideOf, gaProposeItems } from './ga-mig-item-match.js';
import { gaArapPartySides } from './ga-post-hooks.js';
import { gaStateOfGstin } from './ga-tax-in.js';
import { gaErpItemExists } from './ga-trade-masters.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = message => gaError(404, 'GA_NOT_FOUND', message);
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const problem = (level, code, message) => ({ level, code, message });
const cut = (s, max) => (typeof s === 'string' ? s.slice(0, max) : null);
const gaWho = actor => {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('An items import write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
};
const GA_ITEM_DECISIONS = ['match', 'add', 'ledger_lines'];
const GA_ITEM_SOURCES = ['product', 'material', 'tool'];

// ── The switch (R1) ──────────────────────────────────────────────────────────────────────────

// Whether this server takes the copy's unchecked choices as made: only the real-books copy's API sets GA_MIG_UNCHECKED=use (the session
// folder's .claude/launch.json, ga-real-books-api). Read at each call, never cached, and no request can change it. Anywhere else an
// unchecked choice is undecided.
export const gaMigUseUnchecked = () => process.env.GA_MIG_UNCHECKED === 'use';

// ── Checks (PURE) ────────────────────────────────────────────────────────────────────────────

// A staged items row checked: { status, problems }. Errors: no name (NO_NAME), the same GUID on an earlier row (DUP_IN_FILE). Warnings: a
// unit the file doesn't hold (UNIT_UNKNOWN), a stock group it doesn't hold (PARENT_UNKNOWN), and what the reader said (FILE, FILE_NOTE).
// `ctx` is { rows: every row of the import, skips: { rowId: 'skip' } }.
export function gaMigCheckItem(row, ctx = {}) {
  const details = row?.details ?? {};
  const rows = ctx.rows ?? [];
  const problems = [
    ...(details.file_problems ?? []).map(m => problem('warning', 'FILE', m)),
    ...(details.file_notes ?? []).map(m => problem('warning', 'FILE_NOTE', m)),
  ];
  if (has(ctx.skips, String(row.id))) return { status: 'skipped', problems: [problem('info', 'ROW_SKIPPED', 'Left out by you.')] };
  if (!gaNormName(row.name)) return { status: 'error', problems: [...problems, problem('error', 'NO_NAME', 'No name.')] };
  const first = rows.find(r => r.kind === row.kind && r.source_key === row.source_key);
  if (first && first.id !== row.id) {
    return { status: 'error', problems: [...problems, problem('error', 'DUP_IN_FILE', `The same Tally GUID is on an earlier row (${first.name}): only the first is read.`)] };
  }
  const isNamed = (kind, name) => rows.some(r => r.kind === kind && gaNormName(r.name) === gaNormName(name));
  if (row.kind === 'stock_item' && details.base_unit && !isNamed('unit', details.base_unit)) {
    problems.push(problem('warning', 'UNIT_UNKNOWN', `Its unit ${details.base_unit} isn't one of the file's units: its lines keep the unit as Tally wrote it.`));
  }
  if (row.kind !== 'unit' && gaNormName(row.parent_name) && !isNamed('stock_group', row.parent_name)) {
    problems.push(problem('warning', 'PARENT_UNKNOWN', `Its stock group ${row.parent_name} isn't in the file: the item is matched without the group's words.`));
  }
  return { status: 'ok', problems };
}

// ── Choices ──────────────────────────────────────────────────────────────────────────────────

// The book's remembered choices of one kind ('item' or 'party'): Map<source_key, { decision, target, checked, reason, checked_by,
// checked_at, source_name, map_id }>. An item's target is { source, id }; a party's { party_type, party_id }; null when it has none.
export async function gaMigItemChoicesOf(rd, bookId, kind = 'item') {
  const rows = await rd(
    `SELECT id, source_key, source_name, decision, target_item_source, target_item_id, target_party_type, target_party_id, checked, reason,
            checked_by, checked_at FROM ga_import_maps WHERE book_id = $1 AND kind = $2`, [bookId, kind]);
  return new Map(rows.map(r => [r.source_key, {
    map_id: r.id, decision: r.decision, checked: r.checked, reason: r.reason, checked_by: r.checked_by, checked_at: r.checked_at, source_name: r.source_name,
    target: kind === 'item'
      ? (r.target_item_source ? { source: r.target_item_source, id: r.target_item_id } : null)
      : (r.target_party_type ? { party_type: r.target_party_type, party_id: r.target_party_id } : null),
  }]));
}

// What an item's choice leads to (R1): its ERP item, when the choice is a match (or an add whose result came back) and it is checked or
// this server takes unchecked ones; 'ledger_lines' for a service; null (undecided) for anything else. Tasks 10, 11 and 13 read an item's
// choice only through this.
export function gaMigItemTarget(choice, { useUnchecked = false } = {}) {
  if (!choice) return null;
  if (choice.decision === 'ledger_lines') return 'ledger_lines';
  if ((choice.decision === 'match' || choice.decision === 'add') && choice.target && (choice.checked || useUnchecked)) {
    return { source: choice.target.source, id: choice.target.id };
  }
  return null;
}

// The copy's unchecked choice for an item with none (R4, call 19): a confident proposal as proposed, a service as ledger lines, anything
// else added to the ERP. { decision, target, reason }, the reason ≤300 characters.
export function gaMigUncheckedChoice(proposal) {
  if (proposal?.decision === 'ledger_lines') return { decision: 'ledger_lines', target: null, reason: cut(proposal.reason, 300) };
  if (proposal?.grade === 'confident' && proposal.decision === 'match' && proposal.best) {
    return { decision: 'match', target: { source: proposal.best.source, id: proposal.best.id }, reason: cut(proposal.reason, 300) };
  }
  const why = proposal?.grade === 'doubtful' ? `doubtful, so added: ${proposal.reason}` : (proposal?.reason ?? 'nothing proposed');
  return { decision: 'add', target: null, reason: cut(why, 300) };
}

// Tally's units to their UQCs (the GST unit codes the items import read): Map<the unit's name as matching reads it, uqc>, through the
// book's newest items import. A bill form's item line takes its unit's UQC from here (plan Task 13).
export async function gaMigUnitUqcOf(rd, bookId) {
  const imp = await gaNewestItemsImport(rd, bookId);
  if (!imp) return new Map();
  const rows = await rd(`SELECT name, details FROM ga_import_items WHERE import_id = $1 AND kind = 'unit' ORDER BY row_no`, [imp.id]);
  return new Map(rows.filter(r => r.details?.uqc && gaNormName(r.name)).map(r => [gaNormName(r.name), r.details.uqc]));
}

// ── The book's items import, as the screen reads it ──────────────────────────────────────────

// The book's newest items import that isn't discarded, or null: the one the screen, the keys and the additions read.
async function gaNewestItemsImport(rd, bookId) {
  return (await rd(`SELECT id, summary FROM ga_imports WHERE book_id = $1 AND purpose = 'items' AND status <> 'discarded' ORDER BY id DESC LIMIT 1`, [bookId]))[0] ?? null;
}
async function gaStagedItems(rd, importId) {
  return rd(`SELECT id, row_no, kind, source_key, name, parent_name, details, usage, status, problems FROM ga_import_items
              WHERE import_id = $1 ORDER BY row_no`, [importId]);
}
const gaUsedLines = u => (u ? (u.sales ?? 0) + (u.purchase ?? 0) + (u.credit_note ?? 0) + (u.debit_note ?? 0) + (u.orders ?? 0) : 0);

// Tally's item names to their keys (R28): Map<the name as matching reads it, source_key>, through the book's newest items import. An
// inventory entry names its item by name, and a choice is kept by GUID: a renamed item (same GUID, new name) is found under its new name.
export async function gaMigItemKeysOf(rd, bookId) {
  const imp = await gaNewestItemsImport(rd, bookId);
  if (!imp) return new Map();
  const rows = await rd(`SELECT source_key, name FROM ga_import_items WHERE import_id = $1 AND kind = 'stock_item' AND status IN ('ok', 'imported')
                          ORDER BY row_no`, [imp.id]);
  const out = new Map();
  for (const r of rows) if (gaNormName(r.name) && !out.has(gaNormName(r.name))) out.set(gaNormName(r.name), r.source_key);
  return out;
}

// The ERP's items as the proposals read them (gaProposeItem's candidates): the active products, the active materials that aren't
// leftovers, and the tools.
async function gaErpLists(rd) {
  const products = await rd(
    `SELECT 'product' AS source, id, code, name, party_item_code, internal_carton_code AS internal_code, COALESCE(product_type, '') AS kind,
            customer_id, NULL::int AS gsm, NULL::float8 AS sheet_w, NULL::float8 AS sheet_h
       FROM products WHERE COALESCE(active, 1) = 1 ORDER BY id`);
  const materials = await rd(
    `SELECT 'material' AS source, id, code, name, NULL::text AS party_item_code, NULL::text AS internal_code, category AS kind, NULL::int AS customer_id,
            gsm, CASE WHEN sheet_w IS NOT NULL AND sheet_l IS NOT NULL THEN LEAST(sheet_w, sheet_l) END AS sheet_w,
            CASE WHEN sheet_w IS NOT NULL AND sheet_l IS NOT NULL THEN GREATEST(sheet_w, sheet_l) END AS sheet_h
       FROM materials WHERE COALESCE(active, 1) = 1 AND COALESCE(leftover, 0) = 0 ORDER BY id`);
  const tools = await rd(
    `SELECT 'tool' AS source, id, code, title AS name, NULL::text AS party_item_code, NULL::text AS internal_code, family AS kind, NULL::int AS customer_id,
            NULL::int AS gsm, NULL::float8 AS sheet_w, NULL::float8 AS sheet_h FROM tools ORDER BY id`);
  return { products, materials, tools };
}

// Party ledgers that are one company (call 16; PURE): ledgers sharing a PAN (a GSTIN's characters 3–12, else the PAN field) are siblings.
// The primary is the one linked to an ERP customer, else the one in the book's state, else the first by name; the others stay unlinked
// (ga_ledgers_party_key: one ledger per ERP party). `ledgers` are { key, name, gstin, pan, state_code, linked }. Answers
// Map<sibling key, primary key> for the siblings only.
export function gaMigSiblingsOf(ledgers, { bookState = null } = {}) {
  const panOf = l => {
    const g = typeof l.gstin === 'string' ? l.gstin.toUpperCase().replace(/\s+/g, '') : '';
    if (/^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(g)) return g.slice(2, 12);
    const p = typeof l.pan === 'string' ? l.pan.toUpperCase().replace(/\s+/g, '') : '';
    return /^[A-Z]{5}\d{4}[A-Z]$/.test(p) ? p : null;
  };
  const byPan = new Map();
  for (const l of ledgers ?? []) {
    const pan = panOf(l);
    if (!pan) continue;
    if (!byPan.has(pan)) byPan.set(pan, []);
    byPan.get(pan).push(l);
  }
  const out = new Map();
  for (const group of byPan.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const primary = ordered.find(l => l.linked) ?? (bookState ? ordered.find(l => l.state_code === bookState) : null) ?? ordered[0];
    for (const l of ordered) if (l !== primary) out.set(l.key, primary.key);
  }
  return out;
}

// What the item and party rules read of the book: the ERP's lists, the party ledgers by their Tally names, their sides and siblings, and
// the group words of each. `ledgerOf(name)`, `customerOf(name)` (a sibling answers its primary's customer: Task 4's partyCustomer).
export async function gaMigItemsContext(rd, bookId) {
  const erp = await gaErpLists(rd);
  const ledgers = await rd(`SELECT id, name, tally_name, group_id, party_type, party_id, gstin, pan, state_code FROM ga_ledgers WHERE book_id = $1`, [bookId]);
  const sides = await gaArapPartySides(rd, bookId);
  const mapped = new Map((await rd(`SELECT source_key, target_ledger_id FROM ga_import_maps WHERE book_id = $1 AND kind = 'ledger'`, [bookId]))
    .map(m => [m.source_key, m.target_ledger_id]));
  const groups = new Map((await rd('SELECT id, parent_id, name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.id, g]));
  const profile = (await rd('SELECT gstin, state_code FROM ga_tax_profiles WHERE book_id = $1', [bookId]))[0] ?? null;
  const bookState = profile?.state_code ?? (profile?.gstin ? gaStateOfGstin(profile.gstin) : null);
  const byId = new Map(ledgers.map(l => [l.id, l]));
  const byName = new Map();
  for (const l of ledgers) {
    for (const n of [l.tally_name, l.name]) if (gaNormName(n) && !byName.has(gaNormName(n))) byName.set(gaNormName(n), l);
  }
  const ledgerOf = name => {
    const k = gaNormName(name);
    if (!k) return null;
    return (mapped.has(k) ? byId.get(mapped.get(k)) : null) ?? byName.get(k) ?? null;
  };
  const parties = ledgers.filter(l => sides.has(l.id));
  const siblings = gaMigSiblingsOf(parties.filter(l => sides.get(l.id) === 'receivable').map(l => ({
    key: l.id, name: l.name, gstin: l.gstin, pan: l.pan, state_code: l.state_code ?? (l.gstin ? gaStateOfGstin(l.gstin) : null),
    linked: l.party_type === 'customer' && l.party_id != null,
  })), { bookState });
  const customerOf = name => {
    const l = ledgerOf(name);
    if (!l) return null;
    if (l.party_type === 'customer' && l.party_id != null) return l.party_id;
    const primary = siblings.has(l.id) ? byId.get(siblings.get(l.id)) : null;
    return primary?.party_type === 'customer' && primary.party_id != null ? primary.party_id : null;
  };
  const groupPath = groupId => {
    const out = [];
    for (let g = groups.get(groupId), n = 0; g && n < 50; g = groups.get(g.parent_id), n += 1) out.push(g.name);
    return out;
  };
  return { erp, ledgers, sides, siblings, ledgerOf, customerOf, groupPath, bookState };
}

// Task 4's partyCustomer: the ERP customer a Tally party links to, a sibling answering its primary's (call 16).
export const gaMigPartyCustomer = ctx => ctx.customerOf;

// The parties Migration › Items shows (Task 6): the ones the items' documents name, each { key, name, side, used_lines, link (its ERP
// customer or vendor), choice, sibling_of (the primary's name), proposal (an ERP party of its GSTIN, else of its name, for one with no
// link) }; the ones nobody checked first, then by lines.
async function gaMigPartiesView(rd, bookId, staged, ctx) {
  const choices = await gaMigItemChoicesOf(rd, bookId, 'party');
  const erp = await rd(`SELECT 'customer' AS party_type, id, name, gstin FROM customers WHERE COALESCE(active, 1) = 1
                        UNION ALL SELECT 'vendor', id, name, gstin FROM vendors`);
  const nameOf = (type, id) => erp.find(x => x.party_type === type && x.id === id)?.name ?? null;
  const lines = new Map();
  for (const r of staged) {
    for (const p of r.usage?.parties ?? []) {
      const k = gaNormName(p.name);
      if (!k) continue;
      const e = lines.get(k) ?? { name: p.name, lines: 0, sales: 0, purchase: 0 };
      e.lines += p.lines ?? 0;
      e[p.side === 'purchase' ? 'purchase' : 'sales'] += p.lines ?? 0;
      lines.set(k, e);
    }
  }
  const gst = g => (typeof g === 'string' ? g.toUpperCase().replace(/\s+/g, '') : '');
  const rows = [...lines].map(([k, e]) => {
    const l = ctx.ledgerOf(e.name);
    const side = l && ctx.sides.get(l.id) ? (ctx.sides.get(l.id) === 'payable' ? 'purchase' : 'sales') : (e.purchase > e.sales ? 'purchase' : 'sales');
    const type = side === 'purchase' ? 'vendor' : 'customer';
    const primary = l && ctx.siblings.has(l.id) ? ctx.ledgers.find(x => x.id === ctx.siblings.get(l.id)) : null;
    const linked = l?.party_type && l.party_id != null ? { party_type: l.party_type, party_id: l.party_id, name: nameOf(l.party_type, l.party_id) } : null;
    let proposal = null;
    if (!linked) {
      const hit = (l?.gstin && erp.find(x => x.party_type === type && gst(x.gstin) && gst(x.gstin) === gst(l.gstin)))
        || erp.find(x => x.party_type === type && gaNormName(x.name) === k);
      if (hit) proposal = { party_type: hit.party_type, party_id: hit.id, name: hit.name, source: l?.gstin && gst(hit.gstin) === gst(l.gstin) ? 'gstin' : 'name' };
    }
    const c = choices.get(k) ?? null;
    return {
      key: k, name: e.name, side, used_lines: e.lines, ledger_id: l?.id ?? null, link: linked, sibling_of: primary?.name ?? null, proposal,
      choice: c ? { decision: c.decision, target: c.target, checked: c.checked, reason: c.reason, checked_by: c.checked_by, checked_at: c.checked_at } : null,
    };
  });
  return rows.sort((a, b) => Number(Boolean(a.choice?.checked)) - Number(Boolean(b.choice?.checked)) || b.used_lines - a.used_lines || a.name.localeCompare(b.name));
}

// The screen's order (PURE): the rows nobody has checked first, doubtful, then none, then confident; the checked ones last. Within each,
// the most lines first, then by name.
const GA_GRADE_ORDER = { doubtful: 0, none: 1, confident: 2 };
export function gaMigItemOrder(rows) {
  const rank = r => (r.choice?.checked ? 3 : GA_GRADE_ORDER[r.proposal?.grade] ?? 1);
  return [...rows].sort((a, b) => rank(a) - rank(b) || (b.used ?? 0) - (a.used ?? 0) || String(a.name).localeCompare(String(b.name)));
}

const gaItemOf = r => ({
  source_key: r.source_key, name: r.name ?? '', aliases: r.details?.aliases ?? [], group: r.parent_name ?? '', unit: r.details?.base_unit ?? '',
  usage: r.usage ?? {},
});
const gaLabelOf = (erp, target) => {
  if (!target?.source) return null;
  const list = target.source === 'product' ? erp.products : target.source === 'material' ? erp.materials : erp.tools;
  const it = list.find(x => x.id === target.id);
  return it ? { source: target.source, id: it.id, code: it.code ?? null, name: it.name } : { source: target.source, id: target.id, code: null, name: null };
};
const gaChoiceOut = (choice, erp) => (choice ? {
  decision: choice.decision, target: choice.target, target_label: gaLabelOf(erp, choice.target), checked: choice.checked, reason: choice.reason,
  checked_by: choice.checked_by, checked_at: choice.checked_at,
} : null);
const gaCandidateOut = c => ({ source: c.source, id: c.id, code: c.code ?? null, name: c.name, kind: c.kind ?? null, customer_id: c.customer_id ?? null,
  score: c.score ?? null, reason: c.reason ?? null });
const gaProposalOut = p => ({
  grade: p.grade, decision: p.decision, reason: p.reason, best: p.best ? gaCandidateOut(p.best) : null, candidates: (p.candidates ?? []).map(gaCandidateOut),
});

// The view's counts (PURE): the proposals' grades of the rows nobody checked, the unchecked choices, the checked ones, the total. The
// screen counts a row it put a saved choice on by the same rule (client lib itemMap.js gaItemPatchChoice).
export function gaMigItemCounts(rows) {
  const counts = { doubtful: 0, none: 0, confident: 0, unchecked: 0, checked: 0, total: rows.length };
  for (const r of rows) {
    if (r.choice?.checked) counts.checked += 1;
    else {
      if (r.choice) counts.unchecked += 1;
      counts[r.proposal.grade] += 1;
    }
  }
  return counts;
}

// Migration › Items (GET /general-accounting/migration/items?book=&show=): { import_id, counts, rows, parties }. The rows are the stock
// items of the book's newest items import that the file's vouchers use (show 'all': every one), each { source_key, name, aliases, group,
// unit, hsn, gst_rate, used, parties, choice, proposal }, in gaMigItemOrder. counts: { doubtful, none, confident (the proposals of the
// rows nobody checked), unchecked, checked, total }. `parties` is the parties' view (Task 6).
export async function gaMigItemsView(rd, bookId, { show = 'used', ctx = null } = {}) {
  const imp = await gaNewestItemsImport(rd, bookId);
  const zero = { doubtful: 0, none: 0, confident: 0, unchecked: 0, checked: 0, total: 0 };
  if (!imp) return { import_id: null, counts: zero, rows: [], parties: [], erp_parties: [] };
  const staged = await gaStagedItems(rd, imp.id);
  const groups = new Map(staged.filter(r => r.kind === 'stock_group').map(g => [gaNormName(g.name), g]));
  const items = staged.filter(r => r.kind === 'stock_item' && (r.status === 'ok' || r.status === 'imported'))
    .filter(r => show === 'all' || gaUsedLines(r.usage) > 0);
  const c = ctx ?? await gaMigItemsContext(rd, bookId);
  const choices = await gaMigItemChoicesOf(rd, bookId, 'item');
  const proposals = gaProposeItems(items.map(gaItemOf), c.erp, { partyCustomer: c.customerOf });
  const rows = gaMigItemOrder(items.map(r => {
    const group = groups.get(gaNormName(r.parent_name));
    return {
      source_key: r.source_key, name: r.name ?? '', aliases: r.details?.aliases ?? [], group: r.parent_name ?? '', unit: r.details?.base_unit ?? '',
      hsn: r.details?.hsn ?? group?.details?.hsn ?? null, gst_rate: r.details?.gst_rate ?? group?.details?.gst_rate ?? null,
      used: gaUsedLines(r.usage), parties: r.usage?.parties ?? [], side: gaItemSideOf(r.usage),
      choice: gaChoiceOut(choices.get(r.source_key) ?? null, c.erp), proposal: gaProposalOut(proposals.get(r.source_key)),
    };
  }));
  const counts = gaMigItemCounts(rows);
  const used = staged.filter(r => r.kind === 'stock_item' && (r.status === 'ok' || r.status === 'imported'));
  // the ERP's customers and vendors, for the parties' link picker (a read of the ERP's masters, as every GA lookup is)
  const erpParties = await rd(`SELECT 'customer' AS party_type, id, name, gstin FROM customers WHERE COALESCE(active, 1) = 1
                               UNION ALL SELECT 'vendor', id, name, gstin FROM vendors ORDER BY 1, 3`);
  return { import_id: imp.id, counts, rows, parties: await gaMigPartiesView(rd, bookId, used, c), erp_parties: erpParties };
}

// ── The copy's unchecked choices (R4) ────────────────────────────────────────────────────────

// Write the copy's unchecked choices once an items import has nothing left to commit (gaMigCommitDone, with gaMigUseUnchecked()): one for
// every item the file's vouchers use that has no choice yet (gaMigUncheckedChoice), and an unchecked add for every party those items were
// sold to or bought from that has no choice, no ERP link and no linked sibling. The ERP lists are read once. One audit row.
export async function gaMigWriteUnchecked(qc, oc, imp, actor) {
  const by = gaWho(actor);
  const staged = (await gaStagedItems(qc, imp.id)).filter(r => r.kind === 'stock_item' && r.status === 'imported' && gaUsedLines(r.usage) > 0);
  const ctx = await gaMigItemsContext(qc, imp.book_id);
  const choices = await gaMigItemChoicesOf(qc, imp.book_id, 'item');
  const partyChoices = await gaMigItemChoicesOf(qc, imp.book_id, 'party');
  const fresh = staged.filter(r => !choices.has(r.source_key));
  const proposals = gaProposeItems(fresh.map(gaItemOf), ctx.erp, { partyCustomer: ctx.customerOf });
  let items = 0;
  for (const r of fresh) {
    const c = gaMigUncheckedChoice(proposals.get(r.source_key));
    const done = await qc(
      `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source, target_item_id, checked, reason,
                                   created_by_id, created_by, updated_by_id, updated_by)
       VALUES ($1, 'item', $2, $3, $4, $5, $6, false, $7, $8, $9, $8, $9) ON CONFLICT (book_id, kind, source_key) DO NOTHING RETURNING id`,
      [imp.book_id, r.name, r.source_key, c.decision, c.target?.source ?? null, c.target?.id ?? null, c.reason, by.id, by.name]);
    items += done.length;
  }
  let parties = 0;
  const seen = new Set();
  for (const r of staged) {
    for (const p of r.usage?.parties ?? []) {
      const k = gaNormName(p.name);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      if (partyChoices.has(k)) continue;
      const l = ctx.ledgerOf(p.name);
      if (!l || l.party_id != null || ctx.siblings.has(l.id) || !ctx.sides.has(l.id)) continue;
      const done = await qc(
        `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, checked, reason, created_by_id, created_by, updated_by_id, updated_by)
         VALUES ($1, 'party', $2, $3, 'add', false, $4, $5, $6, $5, $6) ON CONFLICT (book_id, kind, source_key) DO NOTHING RETURNING id`,
        [imp.book_id, p.name, k, 'no customer or supplier of the ERP has its GSTIN or name: added, unchecked', by.id, by.name]);
      parties += done.length;
    }
  }
  if (items || parties) {
    await gaAudit(qc, { bookId: imp.book_id, entity: 'import', entityId: imp.id, action: 'unchecked_choices', userId: by.id, userName: by.name,
      source: 'import', after: { items, parties } });
  }
  return { items, parties };
}

// ── A person's choices ───────────────────────────────────────────────────────────────────────

// Posted lines of Tally-imported vouchers in the book that name an ERP item: what a changed choice would have changed, had posted
// documents not been final (call 20).
async function gaPostedLinesNaming(rd, bookId, target) {
  if (!target?.source) return 0;
  return (await rd(
    `SELECT COUNT(*)::int AS n FROM ga_arap_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
      WHERE l.book_id = $1 AND l.item_source = $2 AND l.item_id = $3 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.source_type = 'tally'`,
    [bookId, target.source, target.id]))[0].n;
}

// Save a person's choice for an item (PUT /general-accounting/migration/items/choice): { book_id, source_key, decision, item_source,
// item_id }. A match names an ERP item the ERP holds (else 400); the other side's item (a material for an item sold) warns item_side and
// goes ahead. Saved checked, with who and when; audited 'import_map' 'item_choice' with before and after. Answers { choice, warnings,
// takes_effect: 'now' | 'rebuild', posted_lines }: documents already posted with the old choice are never edited, so a change to an item
// they name takes effect when the copy is rebuilt.
export async function gaMigSaveItemChoice(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const sourceKey = typeof body.source_key === 'string' ? body.source_key.trim() : '';
  if (!sourceKey) throw gaBad('Say which Tally item this is for.', 'source_key');
  if (!GA_ITEM_DECISIONS.includes(body.decision)) throw gaBad('An item is matched (match), added to the ERP (add) or kept as ledger lines (ledger_lines).', 'decision');
  const imp = await gaNewestItemsImport(qc, bookId);
  const staged = imp ? (await qc(`SELECT source_key, name, usage FROM ga_import_items WHERE import_id = $1 AND kind = 'stock_item' AND source_key = $2 LIMIT 1`,
    [imp.id, sourceKey]))[0] : null;
  if (!staged) throw gaMissing("That item isn't in the book's items import.");
  let target = null;
  const warnings = [];
  if (body.decision === 'match') {
    const id = gaIdOf(body.item_id);
    if (!GA_ITEM_SOURCES.includes(body.item_source) || id == null) throw gaBad('A match names an ERP item: its kind (product, material, tool) and id.', 'item_id');
    if (!await gaErpItemExists(qc, body.item_source, id)) throw gaBad("That item isn't one the ERP holds.", 'item_id');
    target = { source: body.item_source, id };
    const side = gaItemSideOf(staged.usage);
    if ((side === 'product') !== (target.source === 'product')) {
      warnings.push({ code: 'item_side', message: side === 'product'
        ? `${staged.name} was sold in Tally, and this is a ${target.source}: its sales lines will name it.`
        : `${staged.name} was only bought in Tally, and this is a product: its purchase lines will name it.` });
    }
  }
  const before = (await gaMigItemChoicesOf(qc, bookId, 'item')).get(sourceKey) ?? null;
  if (body.decision === 'add' && before?.decision === 'add') target = before.target;      // an add keeps the ERP item its result named
  const row = await oc(
    `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source, target_item_id, checked, checked_by_id, checked_by,
                                 checked_at, reason, created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, 'item', $2, $3, $4, $5, $6, true, $7, $8, now(), NULL, $7, $8, $7, $8)
     ON CONFLICT (book_id, kind, source_key) DO UPDATE SET source_name = EXCLUDED.source_name, decision = EXCLUDED.decision,
       target_item_source = EXCLUDED.target_item_source, target_item_id = EXCLUDED.target_item_id, checked = true, checked_by_id = $7, checked_by = $8,
       checked_at = now(), reason = NULL, updated_by_id = $7, updated_by = $8, updated_at = now()
     RETURNING id`, [bookId, staged.name, sourceKey, body.decision, target?.source ?? null, target?.id ?? null, by.id, by.name]);
  const choice = (await gaMigItemChoicesOf(qc, bookId, 'item')).get(sourceKey);
  const changed = !before || before.decision !== choice.decision || before.target?.source !== choice.target?.source || before.target?.id !== choice.target?.id;
  const posted = changed ? await gaPostedLinesNaming(qc, bookId, before?.target) : 0;
  const out = c => (c ? { decision: c.decision, target: c.target, checked: c.checked, reason: c.reason, checked_by: c.checked_by } : null);
  await gaAudit(qc, { bookId, entity: 'import_map', entityId: row.id, action: 'item_choice', userId: by.id, userName: by.name,
    before: before ? { source_key: sourceKey, ...out(before) } : null, after: { source_key: sourceKey, ...out(choice) } });
  const ctx = await gaErpLists(qc);
  return { choice: gaChoiceOut(choice, ctx), warnings, takes_effect: posted > 0 ? 'rebuild' : 'now', posted_lines: posted };
}

// Check the confident choices at once (POST /general-accounting/migration/items/confirm): { book_id, keys }. Without keys, every
// unchecked match whose proposal is still confident for the same item, and every item the vouchers use that has no choice and a confident
// match proposed (saved as that match); with keys, those choices as they stand. One audit row. Answers { confirmed }; with keys, also
// choices: [{ source_key, choice }] for the ones it checked, as the view shows a choice, so the screen puts them on their rows (final
// review M8).
export async function gaMigConfirmConfident(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const asked = Array.isArray(body.keys) ? body.keys.filter(k => typeof k === 'string' && k).slice(0, 20000) : null;
  let keys;
  let fresh = [];
  if (asked) keys = asked;
  else {
    const view = await gaMigItemsView(qc, bookId);
    keys = [];
    for (const r of view.rows) {
      const best = r.proposal.grade === 'confident' && r.proposal.decision === 'match' ? r.proposal.best : null;
      if (!best) continue;
      if (!r.choice) fresh.push({ key: r.source_key, name: r.name, best });
      else if (!r.choice.checked && r.choice.decision === 'match' && r.choice.target?.source === best.source && r.choice.target?.id === best.id) keys.push(r.source_key);
    }
  }
  const checked = keys.length ? await qc(
    `UPDATE ga_import_maps SET checked = true, checked_by_id = $3, checked_by = $4, checked_at = now(), updated_by_id = $3, updated_by = $4, updated_at = now()
      WHERE book_id = $1 AND kind = 'item' AND source_key = ANY($2::text[]) AND checked = false RETURNING source_key`, [bookId, keys, by.id, by.name]) : [];
  for (const f of fresh) {
    await qc(
      `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_item_source, target_item_id, checked, checked_by_id, checked_by,
                                   checked_at, reason, created_by_id, created_by, updated_by_id, updated_by)
       VALUES ($1, 'item', $2, $3, 'match', $4, $5, true, $6, $7, now(), NULL, $6, $7, $6, $7) ON CONFLICT (book_id, kind, source_key) DO NOTHING`,
      [bookId, f.name, f.key, f.best.source, f.best.id, by.id, by.name]);
  }
  const confirmed = checked.length + fresh.length;
  if (confirmed) {
    await gaAudit(qc, { bookId, entity: 'import_map', action: 'item_confirm', userId: by.id, userName: by.name,
      after: { confirmed, keys: [...checked.map(c => c.source_key), ...fresh.map(f => f.key)].slice(0, 500) } });
  }
  if (!asked) return { confirmed };
  const now = checked.length ? await gaMigItemChoicesOf(qc, bookId, 'item') : new Map();
  const erp = checked.length ? await gaErpLists(qc) : null;
  return { confirmed, choices: checked.map(c => ({ source_key: c.source_key, choice: gaChoiceOut(now.get(c.source_key), erp) })) };
}

// Save a person's choice for a party (PUT /general-accounting/migration/parties/choice): { book_id, key, decision, party_type, party_id },
// `key` the party's Tally name as matching reads it. A match links its GA ledger to that ERP customer or vendor (one ledger a party in a
// book: another ledger holding it is a 409 GA_PARTY_LINKED); unlinked and ledger_lines clear the link; an add leaves the ledger unlinked
// until the loader's result comes back. Saved checked, with who and when; audited 'import_map' 'party_choice'. Answers { choice }.
export async function gaMigSavePartyChoice(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const key = gaNormName(body.key);
  if (!key) throw gaBad('Say which Tally party this is for.', 'key');
  if (!['match', 'add', 'ledger_lines', 'unlinked'].includes(body.decision)) {
    throw gaBad('A party is linked (match), added to the ERP (add), kept as ledger lines (ledger_lines) or left unlinked (unlinked).', 'decision');
  }
  const ctx = await gaMigItemsContext(qc, bookId);
  const ledger = ctx.ledgerOf(key);
  if (!ledger || !ctx.sides.has(ledger.id)) throw gaMissing("That party isn't a party ledger of the book.");
  let target = null;
  if (body.decision === 'match') {
    const id = gaIdOf(body.party_id);
    if (!['customer', 'vendor'].includes(body.party_type) || id == null) throw gaBad('A match names an ERP customer or vendor, by id.', 'party_id');
    const held = (await qc('SELECT id, name FROM ga_ledgers WHERE book_id = $1 AND party_type = $2 AND party_id = $3 AND id <> $4',
      [bookId, body.party_type, id, ledger.id]))[0];
    if (held) throw gaError(409, 'GA_PARTY_LINKED', `${held.name} is already linked to that ${body.party_type}: one ledger stands for an ERP party in a book.`);
    target = { party_type: body.party_type, party_id: id };
  }
  const before = (await gaMigItemChoicesOf(qc, bookId, 'party')).get(key) ?? null;
  // the ledger's link follows the choice; an add whose result came back keeps it
  const keepAdd = body.decision === 'add' && before?.decision === 'add' && before.target;
  const link = target ?? (keepAdd ? before.target : null);
  // Moving or clearing a ledger's ERP link is an admin's, as in the ledger editor; anyone who may import fills an empty one, as the loader's
  // results do (final review I2). The choice is saved either way, and the answer says when the link was left for an admin to move.
  let linkKept = false;
  if ((ledger.party_type ?? null) !== (link?.party_type ?? null) || (ledger.party_id ?? null) !== (link?.party_id ?? null)) {
    if (gaCan(actor?.roles ?? [], 'admin') || (ledger.party_id == null && link != null)) {
      await gaUpdateLedger(qc, oc, ledger.id, { party_type: link?.party_type ?? null, party_id: link?.party_id ?? null }, actor, { isAdmin: true });
    } else linkKept = true;
  }
  const row = await oc(
    `INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_party_type, target_party_id, checked, checked_by_id, checked_by,
                                 checked_at, reason, created_by_id, created_by, updated_by_id, updated_by)
     VALUES ($1, 'party', $2, $3, $4, $5, $6, true, $7, $8, now(), NULL, $7, $8, $7, $8)
     ON CONFLICT (book_id, kind, source_key) DO UPDATE SET source_name = EXCLUDED.source_name, decision = EXCLUDED.decision,
       target_party_type = EXCLUDED.target_party_type, target_party_id = EXCLUDED.target_party_id, checked = true, checked_by_id = $7, checked_by = $8,
       checked_at = now(), reason = NULL, updated_by_id = $7, updated_by = $8, updated_at = now()
     RETURNING id`, [bookId, before?.source_name ?? ledger.tally_name ?? ledger.name, key, body.decision,
      (body.decision === 'match' || keepAdd) ? link.party_type : null, (body.decision === 'match' || keepAdd) ? link.party_id : null, by.id, by.name]);
  const choice = (await gaMigItemChoicesOf(qc, bookId, 'party')).get(key);
  const out = c => (c ? { key, decision: c.decision, target: c.target, checked: c.checked } : null);
  await gaAudit(qc, { bookId, entity: 'import_map', entityId: row.id, action: 'party_choice', userId: by.id, userName: by.name,
    before: out(before), after: out(choice) });
  return { choice: { decision: choice.decision, target: choice.target, checked: choice.checked, reason: choice.reason, checked_by: choice.checked_by,
    checked_at: choice.checked_at }, link_kept: linkKept };
}

// ── The ERP additions list (R19) ─────────────────────────────────────────────────────────────

// What an addition proposes from Tally's group words (PURE; calls 7 and 8): a customer's segment, a draft product's type, a material's
// category. Each is the checker's to change.
export const gaMigSegmentOf = groupNames => ((groupNames ?? []).some(n => /\bfmcg\b/i.test(String(n))) ? 'fmcg' : 'pharma');
export function gaMigProductTypeOf(group) {
  const g = String(group ?? '');
  if (/\bshipper/i.test(g)) return 'shipper_label';
  if (/\blabels?\b|\bstickers?\b/i.test(g)) return 'label';
  if (/\bleaflets?\b|\binserts?\b/i.test(g)) return 'leaflet';
  return 'carton';
}
export function gaMigCategoryOf(group) {
  const g = String(group ?? '');
  for (const [re, category] of [[/\bboards?\b|\bpaper/i, 'board'], [/\binks?\b/i, 'ink'], [/\bfoils?\b/i, 'foil'], [/\badhesives?\b|\bglue/i, 'adhesive'],
    [/\blaminat|\bfilms?\b/i, 'laminate'], [/\btrading\b/i, 'trading']]) if (re.test(g)) return category;
  return 'other';
}

// The ERP additions list (GET /general-accounting/migration/additions?book=): { book_id, made_at, rows }. A row is { key, kind, checked,
// name, gstin, state_code, segment, customer_key, customer_id, party_item_code, product_type, category, unit, hsn, erp_id }:
//   a party marked add      key 'party:<its Tally name as matching reads it>'; a debtor's ledger is a customer (its segment from its group
//                           path), a creditor's a vendor
//   an item marked add      key 'item:<GUID>'; an item sold is a draft product under the customer it was sold to most (call 17: an ERP id
//                           when linked, else that party's own add row's key), its type from its group's words; an item bought is a
//                           material, its category from its group's words
// erp_id is the ERP's id once the loader's result came back. Only checked rows ever go to the live ERP (the loader leaves the rest out).
export async function gaMigAdditions(rd, bookId) {
  const ctx = await gaMigItemsContext(rd, bookId);
  const imp = await gaNewestItemsImport(rd, bookId);
  const staged = imp ? await gaStagedItems(rd, imp.id) : [];
  const groups = new Map(staged.filter(r => r.kind === 'stock_group').map(g => [gaNormName(g.name), g]));
  const items = new Map(staged.filter(r => r.kind === 'stock_item').map(r => [r.source_key, r]));
  const choices = await gaMigItemChoicesOf(rd, bookId, 'item');
  const partyChoices = await gaMigItemChoicesOf(rd, bookId, 'party');
  const rows = [];
  const blank = { gstin: null, state_code: null, segment: null, customer_key: null, customer_id: null, party_item_code: null, product_type: null,
    category: null, unit: null, hsn: null };
  for (const [k, ch] of [...partyChoices].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ch.decision !== 'add') continue;
    const l = ctx.ledgerOf(ch.source_name ?? k) ?? ctx.ledgerOf(k);
    const side = l ? ctx.sides.get(l.id) : null;
    const kind = side === 'payable' ? 'vendor' : 'customer';
    const gstin = l?.gstin || null;
    rows.push({ ...blank, key: `party:${k}`, kind, checked: ch.checked, name: ch.source_name ?? l?.name ?? k, gstin,
      state_code: l?.state_code ?? (gstin ? gaStateOfGstin(gstin) : null), segment: kind === 'customer' ? gaMigSegmentOf(l ? ctx.groupPath(l.group_id) : []) : null,
      erp_id: ch.target?.party_id ?? null });
  }
  for (const [k, ch] of [...choices].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ch.decision !== 'add') continue;
    const r = items.get(k);
    if (!r) continue;
    const group = groups.get(gaNormName(r.parent_name));
    const product = gaItemSideOf(r.usage) === 'product';
    const draft = product ? gaDraftCustomerOf(r.usage, ctx.customerOf) : null;
    // A customer that is itself an addition is named by its key, whether or not its result came back: the id a result left on its ledger is
    // the copy's own, which a live run would trust and put the draft under whoever holds that id there (final review I3). A bare id is kept
    // only for a customer the ERP already had (a match), whose id is the live system's.
    const partyKey = draft ? gaNormName(draft.party) : null;
    const customerAdded = partyKey != null && partyChoices.get(partyKey)?.decision === 'add';
    rows.push({
      ...blank, key: `item:${k}`, kind: product ? 'product' : 'material', checked: ch.checked, name: r.name,
      customer_id: draft && !customerAdded ? draft.customer_id ?? null : null,
      customer_key: draft && (customerAdded || draft.customer_id == null) ? `party:${partyKey}` : null,
      product_type: product ? gaMigProductTypeOf(r.parent_name) : null, category: product ? null : gaMigCategoryOf(r.parent_name),
      unit: r.details?.base_unit ?? null, hsn: r.details?.hsn ?? group?.details?.hsn ?? null, erp_id: ch.target?.id ?? null,
    });
  }
  return { book_id: bookId, made_at: new Date().toISOString(), rows };
}

// Take the loader's result file back (POST /general-accounting/migration/additions/results): { book_id, results: [{ key, erp_id }] }. Each
// add choice a result names gets its ERP target, keeping its decision and its check; a party's GA ledger is linked to its new customer or
// vendor when it has no link (and no other ledger of the book holds that party). A key that names no addition, or an id the ERP doesn't
// hold, is answered in `unknown`. One audit row. Answers { taken, unknown }.
export async function gaMigTakeAdditionResults(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  if (!Array.isArray(body.results)) throw gaBad("The loader's results are a list: { results: [{ key, erp_id }] }.", 'results');
  const list = await gaMigAdditions(qc, bookId);
  const byKey = new Map(list.rows.map(r => [r.key, r]));
  const ctx = await gaMigItemsContext(qc, bookId);
  let taken = 0;
  const unknown = [];
  for (const res of body.results.slice(0, 20000)) {
    const k = typeof res?.key === 'string' ? res.key : '';
    const id = gaIdOf(res?.erp_id);
    const row = byKey.get(k);
    if (!row || id == null) { unknown.push(k); continue; }
    if (row.kind === 'product' || row.kind === 'material') {
      if (!await gaErpItemExists(qc, row.kind, id)) { unknown.push(k); continue; }
      await qc(`UPDATE ga_import_maps SET target_item_source = $4, target_item_id = $5, updated_by_id = $6, updated_by = $7, updated_at = now()
                 WHERE book_id = $1 AND kind = 'item' AND source_key = $2 AND decision = $3`, [bookId, k.slice('item:'.length), 'add', row.kind, id, by.id, by.name]);
    } else {
      const table = row.kind === 'vendor' ? 'vendors' : 'customers';
      if (!(await qc(`SELECT 1 AS one FROM ${table} WHERE id = $1`, [id]))[0]) { unknown.push(k); continue; }
      await qc(`UPDATE ga_import_maps SET target_party_type = $4, target_party_id = $5, updated_by_id = $6, updated_by = $7, updated_at = now()
                 WHERE book_id = $1 AND kind = 'party' AND source_key = $2 AND decision = $3`, [bookId, k.slice('party:'.length), 'add', row.kind, id, by.id, by.name]);
      const l = ctx.ledgerOf(row.name);
      const held = (await qc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND party_type = $2 AND party_id = $3', [bookId, row.kind, id]))[0];
      if (l && l.party_id == null && !held) await gaUpdateLedger(qc, oc, l.id, { party_type: row.kind, party_id: id }, actor, { isAdmin: true });
    }
    taken += 1;
  }
  await gaAudit(qc, { bookId, entity: 'import_map', action: 'additions_results', userId: by.id, userName: by.name, source: 'import',
    after: { taken, unknown: unknown.slice(0, 200) } });
  return { taken, unknown };
}
