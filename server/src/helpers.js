// ─── Shared business logic: state machine, stock ledger, routing ────────────
import { q, one } from './db.js';
import { deferPushToUsers, pushPayload } from './push.js';
import { toolingDetail, toolingGateOk } from './tooling-gate.js';
import { rollupRuns, receiptFor } from './stage-runs.js';
import { mixBalance } from './board-mix.js';
import { missingSizes, sheetUnitsVerdict, SHEET_UNITS } from './sheet-units.js';
import { OVER_ISSUE_CONFIRM_PCT } from './over-issue.js';
import { planWriteOn } from './stock-writeon.js';
import { looseAfter, looseFloor } from './packet-plan.js';
import { issuableFor, stockHoldBudget } from './board-allocation.js';
// plates.js imports nothing from here, so this direction stays acyclic.
import { plateWearSummary } from './plates.js';
// carton-parts.js imports only stage-runs.js (itself import-free) — acyclic too.
import { partStages, partsChangeBlock } from './carton-parts.js';
// nextNumber aliased: helpers.js has its own nextNumber (document numbers,
// CI-JC-…); the series one counts numeric suffixes inside a code prefix.
import { dominantPrefix, nextNumber as nextSeriesNumber, formatCode } from '../../client/src/lib/productCode.js';
import { customerInitials } from '../../client/src/lib/customerCode.js';
import { isFluenceOnly } from '../../client/src/modules.js';

// Where a product waits when nobody has chosen its board yet.
//
// products.board_material_id is NOT NULL with no default, so a half-known
// product has to point SOMEWHERE, and both doors that create one — the PO
// import's quick-create and the order desk's — used to hand-roll the same
// "lowest-id non-leftover board" query. On this plant that resolves to a REAL
// board (Duplex GB · 330 GSM · 24.6x31.2), so a product with no board chosen
// sat there claiming a grade, a GSM and a sheet size nobody picked — the exact
// guess the blank board was meant to avoid.
//
// The plant already keeps a row for this: a board literally named "Unspecified
// board", carrying no grade, GSM or sheet size. 613 products park on it. Prefer
// it, and fall back to the old rule only where that row does not exist (a fresh
// seed, the test databases), so neither door can be left behind the other.
export async function placeholderBoardId(oc = one) {
  const named = await oc(
    `SELECT id FROM materials WHERE category='board' AND name ILIKE '%unspecified%'
      AND COALESCE(active,1)=1 ORDER BY id LIMIT 1`);
  if (named) return named.id;
  const any = await oc(
    `SELECT id FROM materials WHERE category='board' AND COALESCE(leftover,0)=0 ORDER BY id LIMIT 1`);
  return any ? any.id : null;
}

// The next Internal Code in a customer's series, read off the data
// (SW-001..767 style dense series; see productCode.js). Number is derived over
// EVERY code in the prefix — products.code is globally unique, so this cannot
// collide with an inactive or foreign row.
//
// Read-the-highest-then-insert, so two creates at once (two planners, or a
// double-submitted Save) used to read the same highest and the second INSERT
// died on products_code_key as a raw 500. Now the series is locked first — the
// document-number lock (lockDocNumber), in its own `product-code:` namespace —
// on the CALLER'S transaction, which must be the one that writes the code: the
// second create waits, then reads the first one's code and takes the next.
// Shared by the Masters create / edit / migrate routes and the PO-import
// quick-create; doc-number-lock.test.js holds every caller to a tx client.
export async function nextProductCode(customerId, qc, oc) {
  const cust = await oc('SELECT name FROM customers WHERE id=$1', [customerId]);
  const customerCodes = (await qc('SELECT code FROM products WHERE customer_id=$1 AND code IS NOT NULL', [customerId])).map(x => x.code);
  const prefix = dominantPrefix(customerCodes) || customerInitials(cust?.name || '');
  await lockDocNumber(productSeriesKey(prefix), oc);
  const allCodesInPrefix = (await qc("SELECT code FROM products WHERE code LIKE $1 || '-%'", [prefix])).map(x => x.code);
  return formatCode(prefix, nextSeriesNumber(allCodesInPrefix, prefix));
}

const productSeriesKey = prefix => `product-code:${prefix}`;

// A code the user TYPED (or the form prefilled) joins the same series queue a
// minted one does. Without it a typed SW-769 could land inside a minter's
// read-then-insert and the MINTED create lost the unique race. The prefix is
// read the way a minted one is built: letters/digits before the first '-',
// possibly none — a customer whose name has no Latin letter or digit mints
// '-001' under the empty prefix. A code with no '-' at all needs no lock:
// nothing minted can equal it. Take it on the transaction that writes the
// code, before the write.
export async function lockProductCodeSeries(code, oc) {
  const m = /^([A-Za-z0-9]*)-/.exec(String(code ?? '').trim());
  if (m) await lockDocNumber(productSeriesKey(m[1].toUpperCase()), oc);
}

// A code that is already taken comes back as a named 409, not a raw unique-key
// 500. `code` is the code the write tried; `minted` says the server chose it
// (the field was blank), so the advice is to save again, not to clear a field
// that is already clear. Anything else passes through untouched.
export function productCodeTaken(e, code, minted = false) {
  if (e?.code === '23505' && e.constraint === 'products_code_key') {
    e.status = 409;
    e.message = minted
      ? `Internal Code ${code} was taken by another save just now — save again to take the next code in the series.`
      : `Internal Code ${code} is already taken — clear the field to take the next code in the series.`;
  }
  return e;
}

// Central order-line state machine — every status change goes through this.
const LINE_TRANSITIONS = {
  // A draft line (an order the AVS intake keyed in, not yet confirmed) becomes
  // demand only when its order is confirmed, or leaves with it.
  draft:         ['pending', 'cancelled'],
  pending:       ['planned', 'cancelled'],
  planned:       ['ready', 'pending', 'cancelled'],
  ready:         ['in_production', 'planned'],
  in_production: ['produced'],
  // 'planned' = short after production closed, re-planned for the balance.
  // 'in_production' = the run was REVERSED and is being done again. Without it a
  // reversed job left its line reading `produced` over stages that were back on
  // the floor, and the re-completion died on "Invalid status change".
  // 'dispatched' is still terminal — cartons that left cannot be un-made.
  produced:      ['dispatched', 'planned', 'in_production'],
  dispatched:    [],
  cancelled:     [],
};

export function assertTransition(from, to) {
  if (!LINE_TRANSITIONS[from]?.includes(to)) {
    const e = new Error(`Invalid status change: ${from} → ${to}`);
    e.status = 409;
    throw e;
  }
}

// qc/oc: pass the transaction-bound query fns when inside tx(); defaults to pool.
export async function setLineStatus(lineId, to, qc = q, oc = one, user = null) {
  const line = await oc('SELECT * FROM order_lines WHERE id=$1', [lineId]);
  if (!line) { const e = new Error('Order line not found'); e.status = 404; throw e; }
  assertTransition(line.status, to);
  await qc('UPDATE order_lines SET status=$1 WHERE id=$2', [to, lineId]);
  // A cancelled line stops being demand but does NOT stop being a holder: it
  // falls out of BOARD_DEMAND_STATUSES, so boardPosition counts its hold at
  // face value forever and no un-plan route will ever run for it again.
  // LINE_TRANSITIONS allows 'cancelled' from 'pending' and 'planned' —
  // precisely the states that carry a fresh freeze. Released here rather than
  // at the call sites because there are three today and that will not hold.
  if (to === 'cancelled') {
    await releasePlanLockHolds(lineId, qc, user, 'order line cancelled');
    // …and then EVERY other stock hold on the line, whatever wrote it. The
    // comment above is true of all of them, but releasePlanLockHolds is scoped
    // `origin='plan_lock'`, so a board-mix mirror, a GRN cover hold or a
    // planner's hand-placed Commit survived on a line that is no longer demand
    // — frozen forever, invisible to every "still to buy" figure (a cancelled
    // line is outside BOARD_DEMAND_STATUSES), and with no un-plan route left to
    // reach it. The backstop is deliberately origin-AGNOSTIC for the same
    // reason consumeDrawnHolds is: a hold written by a path not yet invented
    // must still die with its line.
    const stranded = await qc(
      `UPDATE board_allocations
          SET status='released', released_by=$2, released_at=now(), release_reason=$3
        WHERE order_line_id=$1 AND status='active' AND source='stock'
        RETURNING material_id, qty`,
      [lineId, user, 'order line cancelled']);
    for (const a of stranded)
      await audit('materials', a.material_id, 'board_hold_released',
        `${Math.round(Number(a.qty))} sheets released — order line #${lineId} cancelled`, qc, user);
  }
  await audit('order_line', lineId, `status:${line.status}→${to}`, null, qc, user);
  return { ...line, status: to };
}

export async function forceLineStatus(lineId, to, reason, qc = q, oc = one, user = null) {
  const line = await oc('SELECT * FROM order_lines WHERE id=$1', [lineId]);
  if (!line) { const e = new Error('Order line not found'); e.status = 404; throw e; }
  await qc('UPDATE order_lines SET status=$1 WHERE id=$2', [to, lineId]);
  await audit('order_line', lineId, `status:${line.status}→${to}:manual`, reason || null, qc, user);
  return { ...line, status: to };
}

export async function audit(entity, entityId, action, detail = null, qc = q, user = null) {
  await qc('INSERT INTO audit_log (entity, entity_id, action, detail, user_name) VALUES ($1,$2,$3,$4,$5)',
    [entity, entityId, action, detail, user]);
}

// Audit detail for a line dropped by an order edit (PUT /orders/:id removes
// every existing line the payload omits). The row is deleted immediately after,
// so entity_id resolves to nothing forever — whatever identifies the line has
// to live in the detail itself. Never throws: an unresolvable product still
// yields a usable string, because losing the audit row to an exception would
// restore exactly the blindness this exists to remove.
export function removedLineDetail(line, product) {
  const named = [product?.code, product?.name].filter(Boolean).join(' ');
  const what = named || `product #${line?.product_id ?? '?'}`;
  const was = line?.status ? ` (was ${line.status})` : '';
  return `${what} · qty ${line?.qty ?? '?'} — removed by order edit${was}`;
}

// ─── Optional free text: a reason nobody gave ───────────────────────────────
//
// `String(req.body.reason)` on an absent field yields the nine-character string
// 'undefined', and that is not a theoretical hazard: JSON.stringify DROPS a key
// whose value is undefined, so the ordinary client idiom
//   reason: typed.trim() || undefined
// sends no key at all and the server stringifies the absence. The result
// survives everywhere a missing reason should have disappeared — COALESCE($1,
// remarks) reads it as a real value and overwrites the remark, and
// `... — ${reason}` stamps it into the movement note. Plate CI-PL-A-1491 carries
// remarks 'undefined' and a movement note reading 'Retired after 1 run(s) —
// undefined' because of exactly this.
//
// Returns the trimmed text or null: null is what a nullable column and COALESCE
// both actually want. The literal 'undefined'/'null' are refused too — those
// come from `${maybeUndefined}` interpolation on the client, the same bug
// through a different door, and neither is ever a phrase a human typed. A
// reason that merely contains the word ('undefined edge on the cyan') is real
// text and survives.
export function optionalText(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'undefined' || text === 'null') return null;
  return text;
}

// Append a reason to a note only when there is one. Building the suffix with a
// bare template literal is what leaves either 'note — undefined' or a dangling
// em-dash; a missing reason must read as a finished sentence.
export function withReason(base, value) {
  const text = optionalText(value);
  return text ? `${base} — ${text}` : String(base);
}

// In-app notification fan-out — one row per recipient, surfaced by the bell in
// the app shell. userIds may contain duplicates or nulls; both are dropped so
// callers can pass "everyone who should hear this" without pre-cleaning.
export async function notify(userIds, { kind, title, body = null, link = null, refTable = null, refId = null }, qc = q) {
  const wanted = [...new Set(userIds)].filter(id => Number.isInteger(+id) && +id > 0).map(Number);
  // A customer's own login (only the Fluence module ticked) hears nothing of the
  // plant — whatever list it was on by role — and has no bell to hear it in.
  const ids = wanted.length
    ? (await qc('SELECT id, role, modules FROM users WHERE id = ANY($1::int[])', [wanted]))
      .filter(u => !isFluenceOnly(u)).map(u => u.id)
    : [];
  for (const id of ids) {
    await qc(
      'INSERT INTO notifications (user_id, kind, title, body, link, ref_table, ref_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, kind, title, body, link, refTable, refId]);
  }
  // …and buzz the phones in their pockets. ONE call site for the whole app,
  // because every notification in this ERP already comes through here — which
  // is the only reason push could be added without touching thirty routes.
  //
  // Deliberately NOT awaited, and deferPushToUsers returns undefined so it
  // cannot be awaited by mistake. The rows above are written inside the
  // caller's transaction; a push is an HTTPS round trip per device, and holding
  // a pooled client open across the network is the shape that once deadlocked
  // the floor. It is also not worth failing a plate issue over: a phone that
  // missed a buzz still has the bell. See push.js for both rules in full.
  deferPushToUsers(ids, pushPayload({ kind, title, body, link, refTable, refId }));
}

// Sheets needed for an order line (qty cartons → child print sheets incl. wastage).
// Wastage is planned in absolute CHILD SHEETS (plant default 200); the legacy
// percentage on the product master is only the fallback when no sheet figure
// was captured on the line.
export const DEFAULT_WASTAGE_SHEETS = 200;

export function sheetsRequired(product, qty, wastageSheets = null) {
  const base = Math.ceil(qty / Math.max(1, product.ups));
  if (wastageSheets != null && Number.isFinite(+wastageSheets)) {
    return base + Math.max(0, Math.round(+wastageSheets));
  }
  return Math.ceil((qty / Math.max(1, product.ups)) * (1 + product.wastage_pct / 100));
}

// Quantity the plant still has to produce for a line — ordered minus the
// verified FG stock already consumed against it by the planning engine.
// What the plant still has to MAKE for this line. Netting `dispatched_qty` is
// what makes a short line safe to send back to Planning: an order of 10,000
// that made and shipped 9,000 must re-plan the 1,000 balance, not the whole
// 10,000 again. For every other line dispatched_qty is 0, so nothing else moves.
// Mirrored in merge-rules.js — change both or they drift.
export function netProduceQty(line) {
  return Math.max(0, line.qty - (line.fg_consumed_qty || 0) - (line.dispatched_qty || 0));
}

// The parent (mill) sheet a product is actually cut on. The finalised master
// carries an explicit parent size per product (parent_l/parent_w, populated
// from the plant's product-master sheet); when set it is authoritative, else
// we fall back to the linked board material's own sheet size. Returns a
// board-shaped object so childFit / leftoverStrips can consume it directly.
export function effectiveParent(product, board) {
  if (product?.parent_l != null && product?.parent_w != null)
    return { ...(board || {}), sheet_l: +product.parent_l, sheet_w: +product.parent_w };
  return board || {};
}

// Can that parent sheet physically be trimmed out of this board's mother
// sheet? effectiveParent above happily returns a parent LARGER than the board
// it is supposedly cut from — the master carries parent_l/parent_w as plain
// data, and live data proved it can drift (a product filed at 25×38 against a
// 23×26.5" board rendered "trimmed from board", which no guillotine can do).
// Orientation-free: a 25×38 parent out of a 38×25 board is the same cut
// turned around, so sorted long edge compares to long, short to short. Equal
// is fine — that is simply no trim. Unsized data on either side answers true:
// "cannot judge" must not start refusing boards the app already tolerates as
// unsized (they issue 1:1), and plan-save is the caller that decides, not this.
export function parentFitsBoard(parent, board) {
  const pl = Number(parent?.sheet_l), pw = Number(parent?.sheet_w);
  const bl = Number(board?.sheet_l), bw = Number(board?.sheet_w);
  if (!(pl > 0 && pw > 0 && bl > 0 && bw > 0)) return true;
  return Math.max(pl, pw) <= Math.max(bl, bw) + 1e-6
      && Math.min(pl, pw) <= Math.min(bl, bw) + 1e-6;
}

// A parent WRITTEN to a Product Master must be one its own board can yield —
// both master-write doors (the run's Lock sheet, gangs.js lockSharedSheet, and
// the single engine's plan-save, orders.js) ask this before they write a
// parent. It guards parent writes only. A write that moves the master's BOARD
// under the parent it already has is masterParentCannotStay's (below).
//
// Why (final whole-branch review, 19 Sep 2026): "Use the board's full sheet"
// fills the parent with the RUN's (or the line's) board sheet, and "Update
// Product Master(s)" writes it. When that board is a JOB-ONLY override — run
// Smart Match and Manual picks write one (/gang-runs/:id/board), and so does
// GRN substitution — while the master keeps its own SMALLER board, the master
// ends up with a parent its own board cannot yield (23×38 on a 22×28 board),
// and the product's NEXT order meets the 14-Sep refusal (planLockParent). The
// fix would create the very master defect it exists to prevent.
//
// Never a refusal either (no hard blockers — Anik, 19 Sep 2026): such a parent
// simply stays on the job, whose own board yields it, and the caller says so.
//   toMaster, toJob  the save's split (splitMasterFields / /shared's masterSets
//                    and override)
//   master           the product row: its parent_l/_w on file
//   masterBoard      { sheet_l, sheet_w } of the RESULTING master board, which
//                    the caller resolves: toMaster.board_material_id ??
//                    master.board_material_id — a board written in the same save
//                    is the one this parent will be cut from
// The pair judged is the RESULTING master pair — this save's axis, else the
// master's own (one axis alone pairs with the master's other). Half a pair is
// no pair, and an unsized board is parentFitsBoard's "cannot judge": both leave
// the save as it is. Pure; never mutates its inputs.
// Returns { toMaster, toJob, keptJobOnly }.
export function keepParentOffImpossibleMaster(args) {
  const toMaster = args?.toMaster ?? {};
  const toJob = args?.toJob ?? {};
  const master = args?.master;
  const masterBoard = args?.masterBoard;
  const unchanged = { toMaster, toJob, keptJobOnly: false };
  if (!('parent_l' in toMaster) && !('parent_w' in toMaster)) return unchanged;
  const pair = { sheet_l: toMaster.parent_l ?? master?.parent_l, sheet_w: toMaster.parent_w ?? master?.parent_w };
  if (pair.sheet_l == null || pair.sheet_w == null) return unchanged;
  if (parentFitsBoard(pair, masterBoard)) return unchanged;
  const nextMaster = { ...toMaster };
  const nextJob = { ...toJob };
  for (const k of ['parent_l', 'parent_w']) {
    if (!(k in nextMaster)) continue;
    nextJob[k] = nextMaster[k];
    delete nextMaster[k];
  }
  return { toMaster: nextMaster, toJob: nextJob, keptJobOnly: true };
}

// Same sheet, either way round (23×38 is 38×23). Unsized is never "same".
// The server spelling of cutFit.js sameSheet, on { sheet_l, sheet_w }.
export function sameSheet(a, b) {
  const al = +a?.sheet_l, aw = +a?.sheet_w, bl = +b?.sheet_l, bw = +b?.sheet_w;
  if (!(al > 0 && aw > 0 && bl > 0 && bw > 0)) return false;
  return Math.abs(Math.max(al, aw) - Math.max(bl, bw)) < 1e-6
      && Math.abs(Math.min(al, aw) - Math.min(bl, bw)) < 1e-6;
}

// A master's parent when a master write moves its BOARD — the other half of
// keeping a master's pair possible (keepParentOffImpossibleMaster, above,
// guards a parent the write carries).
//
// Why (final review, round 2, 19 Sep 2026): after the one-click kept a parent
// on the jobs, "Lock sheet → Update Product Masters" moved the master's board
// and left its OLD parent behind — the CI-MRG-0028 fossil at master level
// (SW-251 kept board #53's 22×28 on a 31.5×41.5 board) or an impossible master
// (SW-097 kept 25.6×28 on 23×38: the next order meets the 14-Sep refusal). Both
// silent on the run itself, whose lines carried job-only parents.
//
// The server twin of the client's board-change rule (cutFit.js
// parentFollowsBoard — master-parent-cannot-stay.test.js holds the two
// together): a copy of the OLD board's sheet (the boards differing), or a size
// the NEW board cannot yield, cannot stay. The caller then clears it on the
// same master write: no parent, so the master cuts its board's full sheet and
// follows every future board by itself. Nothing is invented for the master —
// never the job's parent.
//   masterParent  { sheet_l, sheet_w } — the master's parent after this write
//   oldBoard      { sheet_l, sheet_w } of the master's board before the write
//   newBoard      { sheet_l, sheet_w } of the board being written
// Half a parent is no parent, and unsized is "cannot judge": both answer false.
export function masterParentCannotStay(args) {
  const { masterParent, oldBoard, newBoard } = args ?? {};
  if (masterParent?.sheet_l == null || masterParent?.sheet_w == null) return false;
  if (!(+newBoard?.sheet_l > 0 && +newBoard?.sheet_w > 0)) return false;
  const copied = sameSheet(masterParent, oldBoard) && !sameSheet(oldBoard, newBoard);
  return copied || !parentFitsBoard(masterParent, newBoard);
}

// When a master write clears a product master's parent (masterParentCannotStay),
// every OTHER open plan of the product keeps the parent it was made on; only
// future orders follow the board. Both master-write doors call this —
// lockSharedSheet (gangs.js) and plan-save (orders.js) — before their products
// UPDATE, so the rows are taken in the same order either way.
//
// Why (final review, round 3, 19 Sep 2026): a line with a plan and no parent of
// its own was cutting the master's parent. Clearing it silently moved that
// line to the board's full sheet, so its stored parent_sheets_required no
// longer matched the cuts readiness() gives at card push — the CI-JC-0335
// shape, a card issuing far more board than the plan needs.
//
// A plan: status planned, ready or in_production, or a saved draft (pending
// with figures). A pending line with no figures has no plan yet — it follows
// the board. Lines on a CO-PRINTED run are skipped: their lock cuts the
// board's own sheet and never read the parent, so there is nothing to keep.
// Only the sides a line does not already hold are filled — an override side is
// that line's own. Each pin is audited on the line it pins.
//   productId       the product whose master parent was cleared
//   oldParent       { parent_l, parent_w } — the master's parent before the clear
//   excludeLineIds  the lines the request itself writes (they follow its own rule)
//   user, why       for the audit trail
// Returns the ids of the lines it pinned.
export async function pinParentOnMasterClear({ productId, oldParent, excludeLineIds = [], user = null, why = null }, qc) {
  const rows = await qc(`
    SELECT ol.id, ol.status, ol.parent_sheets_required, ol.spec_override, gr.kind AS run_kind, gr.layout_mode
      FROM order_lines ol LEFT JOIN gang_runs gr ON gr.id = ol.gang_run_id
     WHERE ol.product_id = $1
       AND NOT (ol.id = ANY($2::int[]))
       AND ol.status IN ('pending', 'planned', 'ready', 'in_production')
     ORDER BY ol.id
       FOR NO KEY UPDATE OF ol`, [productId, excludeLineIds]);
  const hasPlan = r => r.status !== 'pending' || r.parent_sheets_required != null;
  const coPrinted = r => r.run_kind != null && r.run_kind !== 'merge' && r.layout_mode === 'shared';
  const pinned = [];
  for (const r of rows) {
    if (!hasPlan(r) || coPrinted(r)) continue;
    const ov = r.spec_override ? (typeof r.spec_override === 'string' ? JSON.parse(r.spec_override) : { ...r.spec_override }) : {};
    const sides = ['parent_l', 'parent_w'].filter(f => ov[f] == null);
    if (!sides.length) continue;
    for (const f of sides) ov[f] = oldParent[f];
    await qc('UPDATE order_lines SET spec_override=$1 WHERE id=$2', [JSON.stringify(ov), r.id]);
    const what = sides.length === 2 ? `parent ${oldParent.parent_l}×${oldParent.parent_w}` : `${sides[0]} ${oldParent[sides[0]]}`;
    await audit('order_line', r.id, 'parent_pinned',
      `${what} pinned — the product master's parent was cleared; this plan keeps the sheet it was made on${why ? ` (${why})` : ''}`,
      qc, user);
    pinned.push(r.id);
  }
  return pinned;
}

// The parent to CUT AGAINST, as opposed to the parent on file.
//
// effectiveParent answers "what parent does this job declare?" and is what the
// two impossible-shape guards interrogate (orders.js's plan-save, and
// grn-substitution's re-plan test) — so it must keep returning the declared
// size, drift and all. This answers the different question the cut arithmetic
// asks: "what sheet is actually going under the guillotine?" A declared parent
// that cannot be trimmed from the board is not an answer to that — no
// guillotine enlarges a sheet — so the board itself is.
//
// Live proof (CI-JC-0050): SW-419 declared a 22×28 parent left over from a
// board the run had been moved off, while the run sat on 20×39. Measuring
// 19×20 children against 22×28 returned 1 up instead of the board's 2, and that
// single number doubled the card's parent sheets at the cutting completion and
// raised a phantom stock write-on. Falling back is deliberately SILENT and
// self-correcting rather than a refusal: the shape is already reported by the
// guards above, and blocking here would strand live runs mid-plan over a
// master-data defect the floor cannot fix from the planning screen.
export function cuttingParent(product, board) {
  const declared = effectiveParent(product, board);
  return parentFitsBoard(declared, board) ? declared : (board || declared);
}

// The parent a PLAN LOCK measures on — and the one place either engine is
// allowed to decide it.
//
// cuttingParent above quietly substitutes the board when the declared parent
// is impossible, which is right for a read: readiness(), the mix panel and the
// job-card amendment all run with no planner in front of them and must not
// throw. A LOCK is the opposite situation. Someone is at the screen, the master
// is wrong, and the only outcome that fixes anything is telling them so — the
// single-line lock has refused exactly this since the CI-JC-0050 post-mortem,
// and that refusal is what got SW-097's master corrected eleven minutes after
// CI-MRG-0022 had already silently locked the bad figure (see
// plan-lock-parent.test.js for the timeline).
//
// The gang/merge lock never asked. That is the entire bug, and this function
// exists so the question can only ever be asked one way: two engines, one
// sentence, and no third copy to drift. `ref` names the member on a run, where
// "some job here is wrong" would send the planner hunting through eight lines.
//
// Unsized on either side answers "cannot judge" (parentFitsBoard's rule, not
// ours) and locks exactly as it always did — this must refuse impossible
// geometry, never incomplete data.
export function planLockParent(product, board, ref = null) {
  const parent = effectiveParent(product, board);
  if (!parentFitsBoard(parent, board)) {
    throw Object.assign(
      new Error(`${ref ? `${ref}: ` : ''}Parent ${parent.sheet_l}×${parent.sheet_w}" cannot be `
        + `trimmed from board ${board.sheet_l}×${board.sheet_w}" — fix the parent size in the `
        + `cut plan or the Product Master`),
      { status: 409 });
  }
  return parent;
}

// The parent on file COSTS CUTS: it can be trimmed out of the board (so
// planLockParent lets it through), yet it yields fewer children than the
// board's own sheet. CI-MRG-0028, 19 Sep 2026: SW-544 kept 22×28 — the sheet
// of its OLD board #53 — after "Lock sheet" moved it to the 23×38 board #399.
// A 12.6×23 child fits 22×28 once and 23×38 three times, so the run lock wrote
// 10,650 parent sheets for a job that needs 3,550.
//
// NOT a refusal. Anik's rule (19 Sep 2026): no hard blockers in the planning
// engine — a deliberate trim is the planner's call. This is a fact to SHOW:
// check:parent lists it, and the planning screens warn with its client twin
// (client/src/lib/cutFit.js parentLosesCuts — parent-loses-cuts.test.js holds
// the two together) and offer the board's full sheet.
export function parentLosesCuts(product, board) {
  if (product?.parent_l == null || product?.parent_w == null) return null;
  const declared = { sheet_l: +product.parent_l, sheet_w: +product.parent_w };
  const bl = +board?.sheet_l, bw = +board?.sheet_w;
  if (!(declared.sheet_l > 0 && declared.sheet_w > 0 && bl > 0 && bw > 0)) return null;
  if (!parentFitsBoard(declared, board)) return null;   // does not fit inside the board (an edge too long, either way round): planLockParent refuses that
  const onParent = childFit(declared, product);
  const onBoard = childFit({ sheet_l: bl, sheet_w: bw }, product);
  if (!onParent.sized || !onBoard.sized || onParent.count >= onBoard.count) return null;
  return { declared: { l: declared.sheet_l, w: declared.sheet_w }, board: { l: bl, w: bw },
           cuts_declared: onParent.count, cuts_board: onBoard.count };
}

// The cuts a CO-PRINTED run's card must carry: the shared child on the board's
// own sheet — exactly the divisor its lock priced the run with (gangs.js plan
// route, shared arm: parentSheetsRequired(run_child, childFit(board, child)
// .count), which clamps an unsized or a zero fit to 1, as this does).
// readiness() counts on the lead member's parent on file instead; on
// CI-GANG-0019's shape that is 1 where the lock planned 2.
export function coPrintedCardCuts(board, sharedChild) {
  const fit = childFit({ sheet_l: board?.sheet_l, sheet_w: board?.sheet_w },
                       { child_l: sharedChild?.l, child_w: sharedChild?.w });
  return Math.max(1, fit.count || 1);
}

const FIT_EPS = 1e-6;
const fitDown = (span, edge) => Math.floor(span / edge + FIT_EPS);

// Best single-orientation grid inside one rectangle, either way round.
function gridFit(RL, RW, cl, cw) {
  if (!(RL > FIT_EPS) || !(RW > FIT_EPS)) return 0;
  return Math.max(fitDown(RL, cl) * fitDown(RW, cw), fitDown(RL, cw) * fitDown(RW, cl));
}

// ONE straight guillotine cut splits the parent in two, and each block is then
// gridded in its own orientation. Only a split on a multiple of a child edge
// can ever help, so that is the whole candidate set — a handful of positions,
// cheap enough to run inside the smart-match loop.
function mixedFit(PL, PW, cl, cw) {
  let best = 0;
  const offsets = span => {
    const out = [];
    for (const edge of [cl, cw])
      for (let k = 1; k * edge < span - FIT_EPS; k++) out.push(k * edge);
    return out;
  };
  for (const x of offsets(PL))
    best = Math.max(best, gridFit(x, PW, cl, cw) + gridFit(PL - x, PW, cl, cw));
  for (const y of offsets(PW))
    best = Math.max(best, gridFit(PL, y, cl, cw) + gridFit(PL, PW - y, cl, cw));
  return best;
}

// Does the child fit inside a quarter of the parent, either way round?
function fitsQuarter(PL, PW, cl, cw) {
  const qShort = Math.min(PL, PW) / 2, qLong = Math.max(PL, PW) / 2;
  return Math.min(cl, cw) <= qShort + FIT_EPS && Math.max(cl, cw) <= qLong + FIT_EPS;
}

// Parent → child sheet fit, ported from CI-Production's smart-match engine.
// Board is bought as parent sheets (e.g. 25×36"); the press runs child print
// sheets (e.g. 18×23"). Three layouts are tried and the best count wins, with
// `basis` naming which one produced it:
//
//   grid   one orientation across the whole parent, both tried. The original
//          math, and still what most sizes resolve to.
//   mixed  one guillotine cut, each block gridded its own way (mixedFit
//          above). This is ordinary combination cutting — the guillotine
//          already works exactly this way — so it is always allowed and never
//          over-states: every count it returns is a layout you can draw.
//   area   the plant reach, below.
//
// ── The area reach ─────────────────────────────────────────────────────────
// A quarter-sheet child that grids to 4 but whose AREA leaves room for 5 is
// cut 5 on this floor. Off the plant's 31.5×41.5 parent:
//   10.5 ×20.75 → 6   exact grid at 100%, no reach needed
//   13.75×17.75 → 5   won by `mixed` — a real, drawable layout
//   12.5 ×19.5  → 5   ← reach
//   13   ×19    → 5   ← reach
// Those last two are not reachable by any rectangle packing this file can
// draw: two 13" columns leave 5.5", three 19" rows need 57". They come off
// the guillotine because the cutter re-plans the strips by hand, so the rule
// is caged to that one family and nothing else — the geometric best must be
// exactly 4, the area ceiling exactly 5, and the child must fit a quarter
// sheet. Loosen any of the three and it starts inventing cuts nobody can
// make: 18×23 off the same parent grids to 2 with an area ceiling of 3, and
// 8×10 grids to 15 with a ceiling of 16 — both impossible, and both left
// alone by these guards. `basis` is returned so a caller can always see which
// rule produced the number rather than having to trust it.
export function childFit(parent, child) {
  const PL = +parent?.sheet_l, PW = +parent?.sheet_w;
  const cl = +child?.child_l, cw = +child?.child_w;
  if (!(PL > 0 && PW > 0 && cl > 0 && cw > 0)) {
    return { count: 1, orientation: null, utilization: null, waste_pct: null, sized: false, basis: null };
  }
  const normal = fitDown(PL, cl) * fitDown(PW, cw);
  const rotated = fitDown(PL, cw) * fitDown(PW, cl);
  const grid = Math.max(normal, rotated);
  if (grid <= 0) return { count: 0, orientation: 'none', utilization: 0, waste_pct: 100, sized: true, basis: 'grid' };

  let count = grid, basis = 'grid';
  const mixed = mixedFit(PL, PW, cl, cw);
  if (mixed > count) { count = mixed; basis = 'mixed'; }
  if (count === 4
    && Math.floor((PL * PW) / (cl * cw) + FIT_EPS) === 5
    && fitsQuarter(PL, PW, cl, cw)) { count = 5; basis = 'area'; }

  const utilization = Math.min(100, (count * cl * cw) / (PL * PW) * 100);
  return {
    count,
    // Only a plain grid has a single orientation to name.
    orientation: basis !== 'grid' ? 'mixed' : rotated > normal ? 'rotated' : 'normal',
    utilization: +utilization.toFixed(1),
    waste_pct: +Math.max(0, 100 - utilization).toFixed(1),
    sized: true,
    basis,
  };
}

// childFit for anything that WRITES a parent figure or mints a card. childFit
// itself answers an unsized pair with { count: 1, sized: false } so reads (the
// readiness dot, the mix panel, the printed card) degrade softly — and that
// soft 1 is exactly what CI-JC-0991 locked: SW-066 had no child size on 25 Nov,
// the plan wrote 2,725 child → 2,725 parent, and 1,362 parent sheets of FBB
// went to the floor that the job never needed. Nothing may be locked, re-
// derived or minted on a guess, so this refuses instead, naming the product and
// the size that is missing. `what` is the verb the refusal speaks ("lock this
// plan", "create the job card").
export function sizedFit(parent, child, ref = null, what = 'lock this plan') {
  const fit = childFit(parent, child);
  const who = ref ? `${ref}: ` : '';
  if (!fit.sized) {
    const miss = missingSizes(parent, child);
    throw Object.assign(new Error(`${who}cannot ${what} — ${miss.join(' and ') || 'a sheet size'} is not on file, `
      + 'so the cuts per parent sheet cannot be worked out. Enter it on the Product Master (or in the cut plan) first; '
      + 'without it the plan would issue one parent sheet per print sheet.'),
      { status: 409, body: { code: 'SHEET_UNSIZED', missing: miss } });
  }
  if (!(fit.count > 0)) {
    throw Object.assign(new Error(`${who}cannot ${what} — a ${+parent.sheet_l}×${+parent.sheet_w}" parent cannot yield a `
      + `${+child.child_l}×${+child.child_w}" print sheet. Fix the sizes on the Product Master or in the cut plan.`),
      { status: 409, body: { code: 'SHEET_UNSIZED' } });
  }
  return fit;
}

// The plant's own name for childFit's count is "cuts" — the floor never says
// "ups" for this (that word is reserved for products.ups, the PRINTED images
// per print sheet, a wholly different number). cutLayout hangs the printable
// arrangement off childFit's own winning orientation rather than
// re-comparing normal vs rotated itself, so the two functions can never
// disagree about which layout won or by how much: across/down are always
// derived from `fit.orientation`, using childFit's own EPS and tie rule
// (normal wins a tie, since orientation only flips to 'rotated' when it is
// STRICTLY bigger — see childFit above).
//
// Unsized (no dimensions on one side) and zero-fit (count 0) both fall
// through to a real return rather than throwing — a caller enriching a whole
// board mix must not have one unsized row blank the rest of the print.
export function cutLayout(parent, child) {
  const fit = childFit(parent, child);
  if (!fit.sized) return { count: fit.count, across: null, down: null, rotated: false, basis: null };
  // A mixed or reached layout is not one grid, so no single across×down
  // reproduces its count. Say that with nulls rather than printing an
  // arrangement that does not multiply out — the job card prints the count
  // alone anyway (see JobCardPrint's cutsLabel).
  if (fit.basis !== 'grid')
    return { count: fit.count, across: null, down: null, rotated: false, basis: fit.basis };
  const EPS = 1e-6;
  const PL = +parent.sheet_l, PW = +parent.sheet_w;
  const rotated = fit.orientation === 'rotated';
  const cl = rotated ? +child.child_w : +child.child_l;
  const cw = rotated ? +child.child_l : +child.child_w;
  return {
    count: fit.count,
    across: Math.floor(PL / cl + EPS),
    down: Math.floor(PW / cw + EPS),
    rotated,
    basis: fit.basis,
  };
}

// Guillotine remainder of the winning childFit layout. Cutting nL×nW children
// out of a parent leaves two rectangular offcut strips: one down the length,
// one under the grid. Dims are normalized l ≥ w; strips under 3" on the short
// side are real cuts but not bankable stock (usable=false).
export function leftoverStrips(parent, child) {
  const fit = childFit(parent, child);
  if (!fit.sized || fit.count <= 0) return [];
  // Only a plain grid leaves the two clean rectangles this banks. A mixed or
  // reached layout wins its extra piece out of exactly that remainder, so
  // there is nothing left over to bank — claiming the extra cut AND the strip
  // it came from would book the same board twice.
  if (fit.basis !== 'grid') return [];
  const PL = +parent.sheet_l, PW = +parent.sheet_w;
  const [cl, cw] = fit.orientation === 'rotated'
    ? [+child.child_w, +child.child_l] : [+child.child_l, +child.child_w];
  const EPS = 1e-6;
  const nL = Math.floor(PL / cl + EPS), nW = Math.floor(PW / cw + EPS);
  const raw = [
    { l: +(PL - nL * cl).toFixed(2), w: PW },        // strip along the length
    { l: +(nL * cl).toFixed(2), w: +(PW - nW * cw).toFixed(2) }, // strip under the grid
  ];
  return raw
    .map(s => ({ l: Math.max(s.l, s.w), w: Math.min(s.l, s.w) }))
    .filter(s => s.w > 0.05)
    .map(s => ({ ...s, usable: s.w >= 3, strips_per_parent: 1 }));
}

// Which single-orientation grid a sub-max k falls back to. childFit only
// names 'rotated'/'normal' in `orientation` when a plain grid actually won
// (basis 'grid'); on a mixed/area-basis fit `orientation` is the literal
// string 'mixed', which cannot say whether normal or rotated was the BIGGER
// of the two grid candidates that basis beat. A sub-max k always resolves to
// exactly that grid (see chosenCutsValid/chosenStrips below), so it is
// recomputed here with childFit's own comparison and tie rule (strictly
// greater flips to rotated) rather than trusted off `fit.orientation`. On an
// actual grid-basis fit this reproduces fit.orientation exactly — same
// formulas, same tie rule — so nothing changes for the common case.
function bestGridOrientation(PL, PW, cl0, cw0) {
  const normal = fitDown(PL, cl0) * fitDown(PW, cw0);
  const rotated = fitDown(PL, cw0) * fitDown(PW, cl0);
  return rotated > normal ? [cw0, cl0] : [cl0, cw0];
}

// "Take k of max, bank the rest" — the per-row generalisation of
// leftoverStrips. Children fill whole COLUMNS of the plain grid (c = k/nW),
// so remainders stay the two clean rectangles a guillotine actually leaves:
// the un-cut tail along the length, and the strip under the grid. k at the
// fit's own max defers to leftoverStrips (identical answer on a grid fit;
// nothing on a mixed/area fit, whose remainder bought the extra cut).
//
// A sub-max k is only ever valid on the plain grid — a mixed/area fit's
// count sits ABOVE that grid's own nL×nW, so kk can land in the gap between
// them (in range 1..fit.count, but > the grid it would actually be cut on).
// That is intended: only the plain grid leaves clean rectangles to bank, so
// the gap is called out with its own message rather than folded into the
// "must be between 1 and max" range check (which would otherwise claim a
// gap value is fine and then reject it anyway).
export function chosenCutsValid(parent, child, k) {
  const fit = childFit(parent, child);
  if (!fit.sized || fit.count <= 0) return { ok: false, max: 0, why: 'This board and child size cut nothing' };
  const kk = Math.round(+k || 0);
  if (kk === fit.count) return { ok: true, max: fit.count, grid: true };
  const PL = +parent.sheet_l, PW = +parent.sheet_w;
  const [cl, cw] = bestGridOrientation(PL, PW, +child.child_l, +child.child_w);
  const nL = fitDown(PL, cl), nW = fitDown(PW, cw);
  const gridMax = nL * nW;
  if (kk < 1 || kk > fit.count)
    return { ok: false, max: fit.count, why: `Cuts must be between 1 and ${fit.count}` };
  if (kk > gridMax)
    return {
      ok: false, max: fit.count,
      why: `Cuts above ${gridMax} leave no clean strip unless you take all ${fit.count} — `
        + `choose ${gridMax} or fewer, or all ${fit.count}`,
    };
  if (kk % nW !== 0)
    return { ok: false, max: fit.count, why: `On this board cuts step by ${nW} — a ragged take leaves no clean strip` };
  return { ok: true, max: fit.count, grid: true };
}

export function chosenStrips(parent, child, k) {
  const v = chosenCutsValid(parent, child, k);
  if (!v.ok) return [];
  const fit = childFit(parent, child);
  if (Math.round(+k) === fit.count) return leftoverStrips(parent, child);
  const PL = +parent.sheet_l, PW = +parent.sheet_w;
  const [cl, cw] = bestGridOrientation(PL, PW, +child.child_l, +child.child_w);
  const nW = fitDown(PW, cw);
  const c = Math.round(+k) / nW;
  const raw = [
    { l: +(PL - c * cl).toFixed(2), w: PW },
    { l: +(c * cl).toFixed(2), w: +(PW - nW * cw).toFixed(2) },
  ];
  return raw
    .map(s => ({ l: Math.max(s.l, s.w), w: Math.min(s.l, s.w) }))
    .filter(s => s.w > 0.05)
    .map(s => ({ ...s, usable: s.w >= 3, strips_per_parent: 1 }));
}

// One leftover master per (source board, strip size), orientation-agnostic.
// Code LO-<sourceId>-<L>X<W> (decimal point → P, so 7.5 → 7P5). qc/oc are the
// transaction's query/one — always called inside a tx.
export async function findOrCreateLeftoverMaster(sourceBoard, strip, qc, oc) {
  const L = Math.max(+strip.l, +strip.w), W = Math.min(+strip.l, +strip.w);
  const existing = await oc(`
    SELECT * FROM materials
    WHERE leftover=1 AND source_material_id=$1
      AND ABS(GREATEST(sheet_l, sheet_w) - $2) < 0.01
      AND ABS(LEAST(sheet_l, sheet_w) - $3) < 0.01`,
    [sourceBoard.id, L, W]);
  if (existing) return existing;
  const dim = n => String(+(+n).toFixed(2)).replace('.', 'P');
  const code = `LO-${sourceBoard.id}-${dim(L)}X${dim(W)}`;
  const [m] = await qc(`
    INSERT INTO materials (name, category, spec, unit, sheet_l, sheet_w, reorder_level,
                           code, leftover, source_material_id)
    VALUES ($1,'board',$2,'sheets',$3,$4,0,$5,1,$6)
    ON CONFLICT (code) WHERE code IS NOT NULL DO NOTHING RETURNING *`,
    [`Leftover — ${sourceBoard.name} · ${L}×${W}"`, sourceBoard.spec, L, W, code, sourceBoard.id]);
  // Concurrent insert raced us: the row exists now, fetch it.
  return m || await oc('SELECT * FROM materials WHERE code=$1', [code]);
}

// ── Planning-time leftover banking ──────────────────────────────────────────
// The board offcut is banked into the warehouse the MOMENT the cut is locked in
// the Planning engine (not at cutting-complete). The batch is keyed per line
// (LO-PLAN-<lineId>) and holds the PLANNED quantity; cutting-complete later
// trues it up to the actual parents cut and renames it to LO-<jc_number>
// ("confirmed"). A batch_no prefix of LO-PLAN- therefore means "planned, cut not
// yet run". Always called inside a tx.
//
// batchNo defaults to the legacy per-line key so every existing call site is
// untouched; the v2 per-mix-row path passes LO-PLAN-<lineId>-<materialId> so
// each board of a mix reconciles its own batch through the same delta logic.
export async function bankPlanningLeftover(line, srcBoard, strip, stripsPerParent, plannedQty, qc, oc, user,
                                           batchNo = `LO-PLAN-${line.id}`) {
  const master = await findOrCreateLeftoverMaster(srcBoard, strip, qc, oc);
  const qty = Math.max(0, Math.round(+plannedQty || 0));
  const existing = await oc('SELECT * FROM stock_batches WHERE batch_no=$1', [batchNo]);
  if (existing) {
    // Re-plan: strip/board may have moved. If the master changed, fully reverse
    // the old master's ledger and re-book on the new one; else book the delta.
    if (existing.material_id !== master.id) {
      if (+existing.qty !== 0)
        await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,$2,'leftover_in',$3,'order_line',$4,$5)`,
          [existing.material_id, existing.id, -existing.qty, line.id, `Leftover re-planned — strip/board changed`]);
      await qc(`UPDATE stock_batches SET material_id=$1, qty=$2, initial_qty=$2, status=$3 WHERE id=$4`,
        [master.id, qty, qty > 0 ? 'available' : 'exhausted', existing.id]);
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'leftover_in',$3,'order_line',$4,$5)`,
        [master.id, existing.id, qty, line.id, `Leftover re-planned ${strip.l}×${strip.w}"`]);
    } else {
      const delta = qty - +existing.qty;
      if (delta !== 0) {
        await qc(`UPDATE stock_batches SET qty=$1, initial_qty=$1, status=$2 WHERE id=$3`,
          [qty, qty > 0 ? 'available' : 'exhausted', existing.id]);
        await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,$2,'leftover_in',$3,'order_line',$4,$5)`,
          [master.id, existing.id, delta, line.id, `Leftover re-planned qty ${existing.qty}→${qty}`]);
      }
    }
  } else {
    const [b] = await qc(`INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status)
                          VALUES ($1,$2,$3,$3,'sheets',$4) RETURNING id`,
      [master.id, batchNo, qty, qty > 0 ? 'available' : 'exhausted']);
    await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'leftover_in',$3,'order_line',$4,$5)`,
      [master.id, b.id, qty, line.id, `Leftover ${strip.l}×${strip.w}" planned (line ${line.id})`]);
  }
  await audit('order_line', line.id, 'leftover_planned',
    `${qty} sheets ${strip.l}×${strip.w}" banked on lock (planned)`, qc, user);
}

// ── Run-level (merge) leftover banking ──────────────────────────────────────
// The MERGE-run twin of bankPlanningLeftover above: same reconciliation body,
// keyed to the RUN instead of a line. A combined run's mix is stored split
// across its members, but the pile — and therefore the offcut — is ONE, so
// the bank hangs off the run (batch LO-PLAN-RUN-<runId>-<materialId>,
// movements ref_type='gang_run', audit on the gang_run) rather than off any
// one member's line. Deliberately a mirror, not a call into the line-based
// function with a fake line: bankPlanningLeftover writes 'order_line'
// movement refs and audits the line, and a synthetic {id: runId} would file a
// run's stock history under an order line that happens to share the number.
// Quantity convention is Task 4's, unchanged: batch qty = strips =
// strips_per_parent × that board's RUN-level parent sheets; cutting-complete
// trues it up to spp × actual parents and renames it LO-<jc>-<materialId>.
// Only ever called for kind='merge' — a gang-kind run banks nothing, by
// design (its parent card can carry mixed child layouts). Always in a tx.
export async function bankRunLeftover(runId, srcBoard, strip, stripsPerParent, plannedQty, qc, oc, user) {
  const batchNo = `LO-PLAN-RUN-${runId}-${srcBoard.id}`;
  const master = await findOrCreateLeftoverMaster(srcBoard, strip, qc, oc);
  const qty = Math.max(0, Math.round(+plannedQty || 0));
  const existing = await oc('SELECT * FROM stock_batches WHERE batch_no=$1', [batchNo]);
  if (existing) {
    // Re-lock: strip/board may have moved. If the master changed, fully
    // reverse the old master's ledger and re-book on the new one; else book
    // the delta — the same three-way reconciliation as the line-based bank.
    if (existing.material_id !== master.id) {
      if (+existing.qty !== 0)
        await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,$2,'leftover_in',$3,'gang_run',$4,$5)`,
          [existing.material_id, existing.id, -existing.qty, runId, `Leftover re-planned — strip/board changed`]);
      await qc(`UPDATE stock_batches SET material_id=$1, qty=$2, initial_qty=$2, status=$3 WHERE id=$4`,
        [master.id, qty, qty > 0 ? 'available' : 'exhausted', existing.id]);
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'leftover_in',$3,'gang_run',$4,$5)`,
        [master.id, existing.id, qty, runId, `Leftover re-planned ${strip.l}×${strip.w}"`]);
    } else {
      const delta = qty - +existing.qty;
      if (delta !== 0) {
        await qc(`UPDATE stock_batches SET qty=$1, initial_qty=$1, status=$2 WHERE id=$3`,
          [qty, qty > 0 ? 'available' : 'exhausted', existing.id]);
        await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,$2,'leftover_in',$3,'gang_run',$4,$5)`,
          [master.id, existing.id, delta, runId, `Leftover re-planned qty ${existing.qty}→${qty}`]);
      }
    }
  } else {
    const [b] = await qc(`INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status)
                          VALUES ($1,$2,$3,$3,'sheets',$4) RETURNING id`,
      [master.id, batchNo, qty, qty > 0 ? 'available' : 'exhausted']);
    await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'leftover_in',$3,'gang_run',$4,$5)`,
      [master.id, b.id, qty, runId, `Leftover ${strip.l}×${strip.w}" planned (run ${runId})`]);
  }
  await audit('gang_run', runId, 'leftover_planned',
    `${qty} sheets ${strip.l}×${strip.w}" banked on lock (planned)`, qc, user);
}

// The run twin of unbankPlanningLeftover below — a dedicated mirror rather
// than a prefix/ref/audit parameter bolted onto the line version, for the same
// reason bankRunLeftover above is a mirror: threading three run-vs-line knobs
// through a function every line path calls widens the blast radius of a
// stock-ledger helper for no saved lines, and the pairing (bank twin, unbank
// twin, side by side) is easier to keep in step than one hybrid. Sweeps the
// run's whole plan-time family (LO-PLAN-RUN-<runId>-<materialId>); the dash in
// the LIKE means run 12's sweep can never touch run 123's batch. Confirmed
// batches (LO-<jc>…) stay untouched — the job-stage reversal paths own those.
// `keep` names batch_nos the caller is about to re-bank itself (the re-lock):
// bankRunLeftover's own delta logic reconciles them. Clean no-op when nothing
// was banked — safe to call at every unlock/dissolve regardless of kind.
export async function unbankRunLeftover(runId, qc, oc, user, why = '', keep = []) {
  const batches = (await qc(
    `SELECT * FROM stock_batches WHERE batch_no LIKE $1 ORDER BY id`,
    [`LO-PLAN-RUN-${runId}-%`]))
    .filter(b => !keep.includes(b.batch_no))
    // Already dead — a prior call of this very function already zeroed both
    // qty and initial_qty and marked it exhausted. Re-running the UPDATE below
    // would be a no-op on the row but not on the audit trail: a co-printed
    // run's re-derive calls this on every settle (its last member's turn
    // through the loop), so a run whose bank is long gone would still write a
    // fresh leftover_unplanned line on every later edit, over nothing. A batch
    // CONSUMED TO ZERO BY ANOTHER JOB (qty=0, initial_qty>0) is not this case
    // — see the UPDATE's own comment below — and stays in the sweep.
    .filter(b => !(+b.qty === 0 && +b.initial_qty === 0));
  if (!batches.length) return false;
  // true only once a batch with real qty actually reverses stock — closing
  // out a CONSUMED-to-zero record below (qty already 0) does not set this,
  // so a caller asking "did this unbank anything" gets the physical answer,
  // not "was a row touched".
  let moved = false;
  for (const b of batches) {
    if (+b.qty > 0) {
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'leftover_in',$3,'gang_run',$4,$5)`,
        [b.material_id, b.id, -b.qty, runId, `Leftover un-planned${why ? ` — ${why}` : ''}`]);
      moved = true;
    }
    // initial_qty zeroes too — a DELIBERATE divergence from the line-based
    // sweep above, which leaves it stale. There the leftover_plan JSON is
    // the record of what is banked and a dead batch is just history; here
    // the batches ARE the record (no JSON column on gang_runs, by design),
    // so a swept row must read as dead to BOTH consumers of that record —
    // the toggle seed (gangMixContext's leftover_batches) and the cutting
    // confirm — or a strip the planner sent to waste resurrects at the
    // next reopen and again at cutting. A batch merely CONSUMED to zero by
    // another job keeps its initial_qty and stays a live bank, as it must.
    await qc(`UPDATE stock_batches SET qty=0, initial_qty=0, status='exhausted' WHERE id=$1`, [b.id]);
  }
  await audit('gang_run', runId, 'leftover_unplanned', why || 'plan cleared', qc, user);
  return moved;
}

// Reverse a planning-time leftover bank that has NOT yet been confirmed at
// cutting (still LO-PLAN-<lineId>). Confirmed leftovers (LO-<jc>) are reversed
// by the job-stage reversal paths instead. Safe no-op when nothing was banked.
export async function unbankPlanningLeftover(lineId, qc, oc, user, why = '', keep = []) {
  // Sweep the line's whole family of plan-time batches: the legacy single
  // batch (LO-PLAN-<lineId>) and the v2 per-board ones
  // (LO-PLAN-<lineId>-<materialId>). The dash in the LIKE pattern means line
  // 12's sweep can never touch line 123's batch. Confirmed leftovers
  // (LO-<jc>…) stay untouched — the job-stage reversal paths own those.
  //
  // `keep` names batch_nos the caller is about to re-bank itself (the v2
  // re-lock): those are skipped here — bankPlanningLeftover's own delta logic
  // reconciles them — so only dropped rows and the stale legacy batch zero.
  // With everything kept (or nothing banked) this is a clean no-op: no
  // movements, no audit line.
  const batches = (await qc(
    `SELECT * FROM stock_batches WHERE batch_no=$1 OR batch_no LIKE $2 ORDER BY id`,
    [`LO-PLAN-${lineId}`, `LO-PLAN-${lineId}-%`]))
    .filter(b => !keep.includes(b.batch_no));
  if (!batches.length) return false;
  // true only once a batch with real qty actually reverses stock — see
  // unbankRunLeftover's twin comment.
  let moved = false;
  for (const b of batches) {
    if (+b.qty > 0) {
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'leftover_in',$3,'order_line',$4,$5)`,
        [b.material_id, b.id, -b.qty, lineId, `Leftover un-planned${why ? ` — ${why}` : ''}`]);
      await qc(`UPDATE stock_batches SET qty=0, status='exhausted' WHERE id=$1`, [b.id]);
      moved = true;
    }
  }
  await audit('order_line', lineId, 'leftover_unplanned', why || 'plan cleared', qc, user);
  return moved;
}

export function parentSheetsRequired(childSheets, childrenPerParent) {
  const cpp = Math.max(1, childrenPerParent || 1);
  return Math.ceil(childSheets / cpp);
}

// How many PARENT (mother) sheets a job still needs — the unit the warehouse
// stocks, allocations hold, and requisitions BUY.
//
// The locked plan figure is the answer whenever it exists. Before the plan is
// locked there is no parent figure, and the two things that are available —
// order_lines.sheets_required and a live estimate from the master spec — are
// both CHILD print-sheet counts. Handing either back unconverted prices the job
// in the wrong unit, and on a 3-up board that is a 3x purchase order, not a
// rounding error: CI-GANG-0007 needed 2,575 parent sheets and CI-PR-0006 was
// raised for 7,525, its child total.
//
// childFit returns 1 when the child is unsized, so an incomplete master
// degrades to the old 1:1 behaviour rather than dividing by a guess.
export function memberParentSheets(m) {
  if (m?.parent_sheets_required != null) return m.parent_sheets_required;
  const child = m?.sheets_required != null
    ? m.sheets_required
    : sheetsRequired({ ups: m?.ups, wastage_pct: m?.wastage_pct }, netProduceQty(m), m?.wastage_sheets);
  // Counted on the parent the LOCK cuts on — cuttingParent over the member's
  // parent on file (MEMBER_VIEW carries it) — never the bare board. Counting
  // the board here is how CI-MRG-0028 read "Covered" at 3,550 while its lock
  // wrote 10,650 off SW-544's 22×28 parent: one screen, two sheets. A row with
  // no parent columns reads as "no parent on file", i.e. the board, as before.
  // A parent the board cannot yield is estimated on the board (cuttingParent's
  // fallback) — the lock refuses that one outright, and the screens say so.
  const parent = cuttingParent({ parent_l: m?.parent_l, parent_w: m?.parent_w },
                               { sheet_l: m?.sheet_l, sheet_w: m?.sheet_w });
  const fit = childFit(parent, { child_l: m?.child_l, child_w: m?.child_w });
  return parentSheetsRequired(child, fit.count);
}

// ── Counted loose board ─────────────────────────────────────────────────────
// Board is stored and handed over in PACKETS but the ledger holds a sheet count,
// so `stock_batches.loose_sheets` records how many of a pile's sheets are NOT in
// a sealed packet. See 0033_stock_batch_loose_sheets.sql and packet-plan.js.
//
// A board with no `sheets_per_packet` returns 0 and every loose write against it
// is skipped: with no P there is no congruence to satisfy, so there is nothing
// truthful to store. 4 of the 332 board masters are in exactly that state.
export async function packetSizeOf(materialId, oc = one) {
  if (!materialId) return 0;
  const m = await oc('SELECT sheets_per_packet FROM materials WHERE id=$1', [materialId]);
  const n = Number(m?.sheets_per_packet);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// The loose figure a RECEIPT is born with. A GRN is the one place a fresh pile
// may be counted from the start: vendors ship sealed packets, so a receipt that
// does not divide evenly is one broken packet and nothing more. An aged pile
// that has absorbed returns is not knowable that way, which is why nothing else
// is seeded at birth.
//
// Written once here rather than at each of the four GRN call sites — a rule
// with one spelling can be fixed once (see gang-anchor-one-spelling.test.js).
// NULL when the board master has no packet size: nothing truthful to store.
export async function grnLooseSheets(materialId, qty, oc = one) {
  return looseFloor({ qty, packetSize: await packetSizeOf(materialId, oc) });
}

// Move one pile's loose figure by the ONE rule — packet-plan.js's looseAfter,
// the same function the planning panel runs, so the book and the advice can
// never be two different arithmetics for one shelf.
//
// `issued` is signed: negative is a RETURN, and every returned sheet is loose,
// because it came out of a bundle somebody opened.
//
// A pile whose loose_sheets is still NULL has never been counted, so the
// opening balance is seeded from `qty mod P` — the k = 0 lower bound — and the
// pile is a ledger from then on. This is exactly how `qty` itself works: it
// began at an opening physical count and has been a ledger ever since. Seeding
// LOW is the safe direction, because it under-states loose and therefore
// suggests a packet break that may not be needed, which is today's behaviour.
// Inventory's recount is how the true k gets supplied.
//
// CLAMPED, NEVER THROWN. A stale loose figure must not abort the transaction
// that starts a machine — physics hard, paperwork soft — so an impossible
// result is clamped to the pile and the fact is written into the movement note
// instead of raised.
async function applyLoose(batch, packetSize, issued, packetsOpened, qtyAfter, qc) {
  if (!(packetSize > 0) || !batch?.id) return null;
  const before = batch.loose_sheets == null
    ? looseFloor({ qty: batch.qty, packetSize })
    : Math.max(0, Number(batch.loose_sheets) || 0);
  const raw = looseAfter({ looseBefore: before, packetSize, issued, packetsOpened });
  if (raw == null) return null;
  const ceiling = Math.max(0, Math.floor(Number(qtyAfter) || 0));
  const capped = Math.min(raw, ceiling);
  await qc('UPDATE stock_batches SET loose_sheets=$1 WHERE id=$2', [capped, batch.id]);
  return { loose: capped, clamped: capped !== raw };
}

// Move a batch's LEVEL and its LOOSE count together — the one spelling of
// "a returned sheet is loose". `delta` > 0 hands sheets back, < 0 takes them.
//
// Five return paths wrote `UPDATE stock_batches SET qty=...` raw and left
// loose_sheets untouched, so every reversal and every extra-sheet return broke
// the definitional rule loose ≡ qty (mod P). Live proof: batch 167 read 12
// loose on a 20-sheet pile (12 asserts 8 sheets sit inside a sealed 144-packet,
// which cannot exist), and batch 127 read 0 loose on 3,050 where 50 must be
// loose — and an explicit 0 is a COUNT to packet-plan.js, not an absence, so
// the planner was told 50 sheets were unreachable and `suspect` fired on every
// packet suggestion for that board.
//
// packetsOpened is left to derive (null): for a return the issue is negative,
// so nothing opens and the sheets land straight back on the loose pile; for a
// take it derives the packets the draw must have opened, exactly as consumeFifo
// does. The batch row is re-read here with loose_sheets, because applyLoose
// reads a missing field as "never counted" and would re-derive the figure
// instead of moving the counted one.
export async function moveBatchLevel(batchId, materialId, delta, qc, oc = one) {
  const b = await oc('SELECT id, qty, loose_sheets FROM stock_batches WHERE id=$1 FOR UPDATE', [batchId]);
  if (!b) return null;
  const newQty = Number(b.qty || 0) + Number(delta || 0);
  await qc('UPDATE stock_batches SET qty=$1, status=$2 WHERE id=$3',
    [newQty, newQty <= 0 ? 'exhausted' : 'available', batchId]);
  const P = await packetSizeOf(materialId, oc);
  await applyLoose(b, P, -Number(delta || 0), null, newQty, qc);
  return newQty;
}

export async function availableQty(materialId, oc = one) {
  const r = await oc(
    `SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches WHERE material_id=$1 AND status='available'`,
    [materialId]);
  return r.q;
}

// Consume material FIFO across available batches. Ledger rows in same tx.
//
// preferBatchId (optional, defaults to null): draw from this one lot FIRST,
// up to whatever it holds, before falling through to the ordinary FIFO loop
// for any remainder — the mechanism behind a planner naming a lot to
// deliberately clear ageing stock (Task 8b). Every existing caller omits it
// and runs exactly the FIFO loop this function has always run; nothing below
// the `if (preferBatchId)` block changes shape for them.
//
// Scoped to the batch AND its material, not just the batch id: if
// preferBatchId names a lot that is empty, exhausted, or — should the data
// ever be wrong, since nothing upstream cross-checks it — belongs to a
// DIFFERENT material than materialId, the lookup simply finds no row and
// this falls through to FIFO exactly as if no preference had been given. No
// error is raised for a stale or mismatched lot: the override/confirm step
// this feeds exists precisely so the floor can correct a plan that no longer
// matches the warehouse, and by the time this runs the operator has already
// confirmed the issue. Refusing the stage start over a lot that quietly
// disappeared between planning and cutting would be a worse outcome than
// silently substituting FIFO stock of the same, correct material.
//
// `opts.packetsOpened` (optional) is the storeman's own count of sealed packets
// he broke to fill this issue, confirmed at cutting start. It applies to the
// FIRST pile drawn — the one he named — and any further pile the FIFO
// fall-through also touches moves by the implied rule instead. With 85 of the
// 96 boards holding stock sitting on a single batch, that second pile is the
// rare path, and it degrades to the derivation rather than to a wrong number.
export async function consumeFifo(materialId, qty, refType, refId, note, qc, oc, preferBatchId = null, opts = {}) {
  let remaining = qty;
  const P = await packetSizeOf(materialId, oc);
  // The confirmation is spent on the first pile and never reused: two piles
  // cannot both have had the same nine packets opened out of them.
  let packetsOpened = opts.packetsOpened ?? null;
  const draw = async (b, take) => {
    const newQty = b.qty - take;
    await qc('UPDATE stock_batches SET qty=$1, status=$2 WHERE id=$3',
      [newQty, newQty === 0 ? 'exhausted' : 'available', b.id]);
    const l = await applyLoose(b, P, take, packetsOpened, newQty, qc);
    packetsOpened = null;
    await qc(
      `INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
       VALUES ($1,$2,'consumption',$3,$4,$5,$6)`,
      [materialId, b.id, -take, refType, refId, l?.clamped ? `${note} [loose clamped to the pile — recount]` : note]);
  };
  if (preferBatchId) {
    const [b] = await qc(
      `SELECT * FROM stock_batches WHERE id=$1 AND material_id=$2 AND status='available' AND qty>0`,
      [preferBatchId, materialId]);
    if (b) {
      const take = Math.min(b.qty, remaining);
      await draw(b, take);
      remaining -= take;
    }
  }
  const batches = await qc(
    `SELECT * FROM stock_batches WHERE material_id=$1 AND status='available' AND qty>0 ORDER BY created_at, id`,
    [materialId]);
  for (const b of batches) {
    if (remaining <= 0) break;
    const take = Math.min(b.qty, remaining);
    await draw(b, take);
    remaining -= take;
  }
  if (remaining > 0) {
    const e = new Error(`Insufficient stock: short by ${remaining}`);
    e.status = 409;
    throw e;
  }
}

// The committed-demand gate for a board issue. `consumeFifo`'s own 409 asks
// only "is there enough on the shelf" — which counts board Planning has
// earmarked for OTHER jobs, so job B ate job A's board and A failed later,
// far from the cause. A job may draw its own hold plus whatever is free; it
// may never draw another job's. Throws the same 409 shape as consumeFifo so
// callers need no new handling.
//
// `owner` is WHO IS DRAWING, and a run is not one line. Pass a plain line id
// (or null) for an ordinary card, or {orderLineId, gangRunId} for a card that
// may be a gang/combined RUN — those carry order_line_id NULL and keep their
// holds on the member lines. Asking only for jc.order_line_id counted a run's
// own freeze as somebody else's and refused it its own board: CI-JC-0048 read
// "5,900 on the shelf but 5,863 is committed to other jobs" when 5,250 of that
// 5,863 was its own. The members are resolved HERE rather than at the call
// site so no future caller can forget again — the same reason the hold
// retirement below is a backstop rather than a rule each path repeats.
export async function assertFreeToIssue(materialId, qty, owner, qc, oc) {
  if (!materialId || !(qty > 0)) return;
  const { orderLineId = null, gangRunId = null } =
    (owner && typeof owner === 'object') ? owner : { orderLineId: owner ?? null };
  const ownerIds = orderLineId != null ? [orderLineId] : [];
  if (gangRunId != null) {
    const mates = await qc('SELECT id FROM order_lines WHERE gang_run_id=$1', [gangRunId]);
    for (const m of mates) ownerIds.push(m.id);
  }
  const av = await oc(
    `SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches
      WHERE material_id=$1 AND status='available'`, [materialId]);
  const holds = await qc(
    `SELECT order_line_id, material_id, qty, status, source FROM board_allocations
      WHERE material_id=$1 AND status='active'`, [materialId]);
  const gate = issuableFor({
    available: Number(av?.q || 0), allocations: holds,
    orderLineIds: ownerIds, materialId,
  });
  if (gate.free >= qty) return;
  const name = (await oc('SELECT name FROM materials WHERE id=$1', [materialId]))?.name || `board #${materialId}`;
  throw Object.assign(new Error(
    `${name} short by ${Math.round(qty - gate.free)} parent sheets — `
    + `${Math.round(Number(av?.q || 0))} on the shelf but ${Math.round(gate.heldByOthers)} is committed to other jobs. `
    + `Release a hold or raise a purchase requisition.`), { status: 409 });
}

// Issue material that has ALREADY physically moved. FIFO covers what it can;
// the uncovered remainder is written on — a positive adjustment batch created
// and immediately consumed — so the balance lands at exactly nil and
// SUM(movements) still equals SUM(batches). The ledger never claims less board
// left the building than actually did.
//
// When stock fully covers the demand this is byte-for-byte consumeFifo: no
// write-on batch, no stock_writeons row, nothing extra written at all.
//
// NOT for cutting START — a job that has not begun can still be refused, and
// consumeFifo's 409 is the honest answer there.
export async function issueWithWriteOn(materialId, qty, refType, refId, note, qc, oc, opts = {}) {
  if (!materialId || !(qty > 0)) return { shortfall: 0, bookBefore: 0, movements: [] };
  const movements = [];

  // loose_sheets rides along so each take can move the pile's loose figure in
  // the same breath as its qty. planWriteOn reads only id and qty.
  const batches = await qc(
    `SELECT id, qty, loose_sheets FROM stock_batches WHERE material_id=$1 AND status='available' AND qty>0 ORDER BY created_at, id`,
    [materialId]);
  const bookBefore = batches.reduce((s, b) => s + Number(b.qty || 0), 0);
  const plan = planWriteOn(batches, qty);
  const P = await packetSizeOf(materialId, oc);
  // No storeman is standing here — this path runs at cutting COMPLETION, on an
  // over-cut true-up — so every take moves loose by the implied rule.
  let openedLeft = opts.packetsOpened ?? null;

  for (const t of plan.takes) {
    await qc('UPDATE stock_batches SET qty=$1, status=$2 WHERE id=$3',
      [t.left, t.left <= 0 ? 'exhausted' : 'available', t.batch_id]);
    const b = batches.find(x => Number(x.id) === Number(t.batch_id));
    const l = await applyLoose(b, P, t.take, openedLeft, t.left, qc);
    openedLeft = null;
    const [mv] = await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'consumption',$3,$4,$5,$6) RETURNING id, batch_id, qty`,
      [materialId, t.batch_id, -t.take, refType, refId,
       l?.clamped ? `${note} [loose clamped to the pile — recount]` : note]);
    movements.push(mv);
  }
  if (!plan.writeOn) return { shortfall: 0, bookBefore, movements };

  const n = plan.shortfall;
  const unit = opts.unit
    || (await oc('SELECT unit FROM materials WHERE id=$1', [materialId]))?.unit
    || 'sheets';

  // The reconcile row is written FIRST so its id can name the batch — batch_no
  // must be unique per event, and one stage can write on twice (complete, then
  // adjust).
  const [wo] = await qc(
    `INSERT INTO stock_writeons (material_id, qty, book_before, issued_qty, ref_type, ref_id, reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [materialId, n, bookBefore, qty, refType, refId, opts.reason || null, opts.user || null]);

  const woNote = `Write-on ${n} sheets — book showed ${bookBefore}, floor issued ${qty} on `
    + `${opts.label || `${refType} #${refId}`}${opts.reason ? ` (${opts.reason})` : ''}. `
    + `Book brought to nil, not negative. Physical stock may not match — recount raised.`;

  // loose_sheets 0, not NULL. This batch is created and exhausted in the same
  // breath, so it never sits on a shelf holding anything loose — and a NULL
  // would make packetPlan derive a remainder for a pile that does not exist.
  const [wb] = await qc(
    `INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status, loose_sheets)
     VALUES ($1,$2,$3,$3,$4,'available',0) RETURNING id`,
    [materialId, `WO-${wo.id}`, n, unit]);
  await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
            VALUES ($1,$2,'adjustment',$3,$4,$5,$6)`,
    [materialId, wb.id, n, refType, refId, woNote]);

  await qc(`UPDATE stock_batches SET qty=0, status='exhausted' WHERE id=$1`, [wb.id]);
  const [woMv] = await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
            VALUES ($1,$2,'consumption',$3,$4,$5,$6) RETURNING id, batch_id, qty`,
    [materialId, wb.id, -n, refType, refId, note]);
  movements.push(woMv);

  await qc('UPDATE stock_writeons SET batch_id=$1 WHERE id=$2', [wb.id, wo.id]);
  await audit('materials', materialId, 'stock_writeon',
    `Stock mismatch adjusted — ${n} sheets issued beyond book. Book held at nil instead of `
    + `going negative. Warehouse recount pending.`, qc, opts.user || null);

  // The book is only half-fixed until somebody counts the shelf, so the
  // warehouse is told the moment it happens rather than discovering it on a
  // report. A flag, not a role — an admin plant login does not inherit the
  // recount queue. Cleared by the reconcile in routes/writeons.js, which
  // matches on ref_table='stock_writeons'.
  const wh = await qc(`SELECT id FROM users WHERE warehouse_notify=1 AND active=1`, []);
  await notify(wh.map(u => u.id), {
    kind: 'stock_writeon',
    title: 'Board written on — recount needed',
    body: `${n} sheets issued beyond book. Book held at nil, not negative.`,
    link: '/stock-writeons',
    refTable: 'stock_writeons',
    refId: wo.id,
  }, qc);

  return { shortfall: n, bookBefore, writeonId: wo.id, batchId: wb.id, movements };
}

// Warehouse true-up for a cutting variance. `deltaParents` > 0 consumes extra
// board (packet was intact — cut the full bundle); < 0 refunds board (short
// packet). Cutting is NEVER blocked. When stock cannot cover the extra, the
// shortfall is WRITTEN ON to nil (see issueWithWriteOn) rather than pushed
// negative: a board reading -150 sheets corrupts availability, committed
// demand and every purchase quantity derived from them.
// Uses only existing stock_movements types ('consumption' / 'adjustment').
export async function adjustBoardStock(materialId, deltaParents, refType, refId, note, qc, oc, opts = {}) {
  if (!materialId || !deltaParents) return;
  if (deltaParents > 0) {
    return issueWithWriteOn(materialId, deltaParents, refType, refId, note, qc, oc, opts);
  } else {
    const refund = -deltaParents;
    // EVERY returned sheet is loose. The job was handed a broken bundle and is
    // handing back what it did not cut, so nothing comes back sealed — and this
    // is the exact path that used to push the derivation wrong. A pile at 3,150
    // (50 loose) taking a 47-sheet return read as 3,197 → 97 loose, one heap,
    // when the shelf held two. 14 such returns are already on this database.
    const P = await packetSizeOf(materialId, oc);
    const newest = await qc(
      `SELECT id, qty, loose_sheets FROM stock_batches WHERE material_id=$1 AND status IN ('available','exhausted')
       ORDER BY created_at DESC, id DESC LIMIT 1`, [materialId]);
    let batchId;
    if (newest[0]) {
      batchId = newest[0].id;
      await qc(`UPDATE stock_batches SET qty=qty+$1, status='available' WHERE id=$2`, [refund, batchId]);
      await applyLoose(newest[0], P, -refund, 0, Number(newest[0].qty || 0) + refund, qc);
    } else {
      // A pile born entirely of returned sheets is loose end to end.
      const [rb] = await qc(
        `INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status, loose_sheets)
         VALUES ($1,$2,$3,$3,'sheets','available',$4) RETURNING id`,
        [materialId, `CUT-RETURN-${refId}`, refund, P > 0 ? refund : null]);
      batchId = rb.id;
    }
    await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'adjustment',$3,$4,$5,$6)`,
      [materialId, batchId, refund, refType, refId, note]);
  }
}

// ── Multi-board consumption ─────────────────────────────────────────────────
// The mix rows for one line, planned board first so the panel and every print
// read in the same order. Order on the predicate explicitly — 'planned' sorting
// before 'substitute' alphabetically is an accident, not a guarantee.
//
// qc has NO default, unlike most read helpers in this file (shadeCardsFor,
// availableQty, readiness). Those return a number or a status that is merely
// stale if read from the wrong snapshot; mixFor's result gates a structural
// branch — Task 8 falls through to the single-board consumeFifo path when it
// reads no rows, Task 9 refuses to issue a job it thinks has no mix — so a read
// against the pool instead of the live transaction can make a job LOOK
// mix-free when it is not. A caller inside tx() must pass its tx-bound qc; a
// plain GET with no transaction (the planning-context read, the job-card print
// read) passes q explicitly. Costs those two read-only call sites one token
// each; the alternative is a silent wrong-branch bug in a stock ledger.
export async function mixFor(orderLineId, phase = 'plan', qc) {
  return qc(
    // m.sheet_l/sheet_w ride along so a caller enriching rows with cutLayout
    // (production.js's job-card GET) never needs a second query per row — every
    // other caller of mixFor just ignores the extra columns. sheets_per_packet
    // rides along for the same reason: the plant counts and stores board in
    // PACKETS, so every screen that names a sheet figure shows its packet
    // equivalent beside it.
    `SELECT jbm.*, m.name AS board_name, m.sheet_l, m.sheet_w, m.sheets_per_packet
       FROM job_board_mix jbm
       JOIN materials m ON m.id = jbm.material_id
      WHERE jbm.order_line_id=$1 AND jbm.phase=$2
      ORDER BY (jbm.role='planned') DESC, jbm.id`,
    [orderLineId, phase]);
}

// Every phase='plan' row also writes an ordinary stock hold, so the warehouse's
// free/held view is correct for the substitute board without board-allocation.js
// being touched — the same mirror idiom the ERP already runs between purchase
// requisitions and allocations (routes/board.js's syncMovedPrAllocation). Holds
// carry `reason` so BoardCommitments explains itself, and job_board_mix_id so
// releaseMixHolds/consumeMixHolds can find exactly the rows this mirror wrote,
// never a hand-placed hold that happens to share a material and order line —
// see that column's own comment in db.js for the collision it closes.
//
// No balance check in this function, on purpose: rows arrive already validated
// (the planning route calls board-mix.js's mixBalance/rowCovers before this
// ever runs, exactly as routes/board.js trusts planMove's precomputed effects
// rather than re-deriving them at the point of writing). replaceMixPlan only
// has orderLineId and rows, not the line's requirement, so it cannot re-check
// balance without a redundant query the caller already did — and it would not
// even cover the board-issue endpoint at Cutting Start, which writes
// phase='issued' rows through its own INSERT and never calls this function.
// That endpoint needs its own mixBalance call if its override path is to be
// validated; nothing here can do it for them.
//
// No audit() call here either — the plan-save route logs its own 'board_mix'
// entry immediately after calling this. Logging here too would double the
// timeline entry for every mix save. (clearMixPlan below DOES audit itself —
// it is the only place that clears a mix, so there is no caller to double up.)
// `caps` (from boardHoldCaps) is the per-board ceiling the HOLDS must respect.
// The mix PLAN is always written whole — job_board_mix is what coverage reads,
// so a job planned onto board the shelf cannot yet cover still reads covered,
// and its shortfall is reported by the warehouse rather than by refusing the
// plan. Omit `caps` to hold exactly what is planned (the pre-cap behaviour).
export async function replaceMixPlan(orderLineId, rows, qc, user, caps = null) {
  // Release BEFORE delete — see releaseMixHolds's comment. Deleting the old
  // job_board_mix rows first would null the job_board_mix_id link on their
  // holds (ON DELETE SET NULL) before this UPDATE ever runs, and those holds
  // would sail past every future release/consume call as if hand-placed.
  await releaseMixHolds(orderLineId, qc, user, 'mix replaced');

  // ABSORB this line's hand-placed holds on the boards the mix now covers.
  //
  // The planning engine's "Commit" button reserves a board's free sheets while
  // the planner is still deciding — deliberately, so nobody else takes it. The
  // natural next step is to put that very board into the mix and lock, and the
  // mix writes its OWN hold below. Without this the two stack: committing 500
  // and then locking a 2,000-sheet mix row on the same board left 2,500 held
  // against a plan needing 2,000, fencing 500 sheets off from every other job
  // for a requirement that does not exist. Reproduced on line 1, boards 2/3.
  //
  // Scoped hard. Only `stock` holds this LINE placed by hand
  // (job_board_mix_id IS NULL) on a board the new mix actually names: a hold on
  // a board the mix does NOT cover is still a live decision the planner made
  // and is left alone, and `requisition`-sourced rows are incoming PR board,
  // a different thing entirely. The mix row's own hold, written below, then
  // states this line's whole intent for that board — one number, not two.
  //
  // `origin IS NULL` is the third exclusion and the newest. An engine freeze
  // placed by locking the plan (origin='plan_lock') carries the same source and
  // the same NULL job_board_mix_id as a hand-placed hold, because it IS a stock
  // hold on a board nothing else has mixed. Absorbing it would release the
  // board the engine just reserved every time the planner touched the mix —
  // the same double-hold bug this block fixes, running the other way.
  const mixMaterials = [...new Set(rows.map(r => +r.material_id))];
  if (mixMaterials.length) {
    const absorbed = await qc(
      `UPDATE board_allocations
          SET status='released', released_by=$2, released_at=now(),
              release_reason='absorbed into the board mix for this job'
        WHERE order_line_id=$1 AND status='active' AND source='stock'
          AND job_board_mix_id IS NULL AND origin IS NULL
          AND material_id = ANY($3::int[])
        RETURNING material_id, qty`,
      [orderLineId, user, mixMaterials]);
    for (const a of absorbed) {
      await audit('materials', a.material_id, 'board_hold_absorbed',
        `${a.qty} sheets held by hand for order line #${orderLineId} folded into that job's board mix`,
        qc, user);
    }
  }

  await qc(`DELETE FROM job_board_mix WHERE order_line_id=$1 AND phase='plan'`, [orderLineId]);
  // Drawn down per board as the rows are written, so two rows on the SAME
  // board share one ceiling instead of each spending it in full.
  //
  // DELIBERATELY MUTATES the caller's map. A gang's run mix is measured once
  // and then written member by member, so the members must spend ONE run-level
  // ceiling between them — handing each call a private copy would let every
  // member hold the whole free shelf and re-create the double-hold this cap
  // exists to prevent.
  const room = caps || null;
  for (const r of rows) {
    const [mix] = await qc(
      `INSERT INTO job_board_mix
         (order_line_id, material_id, stock_batch_id, sheets, ups, covers, role, phase, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'plan',$8,$9) RETURNING id`,
      [orderLineId, r.material_id, r.stock_batch_id ?? null, r.sheets, r.ups, r.covers,
       r.role, r.reason ?? null, user]);
    let hold = Number(r.sheets);
    if (room) {
      const mid = Number(r.material_id);
      // A board with no entry in `caps` was never measured — hold it in full
      // rather than silently holding nothing.
      const left = room.has(mid) ? Math.max(0, room.get(mid)) : hold;
      hold = Math.min(hold, left);
      if (room.has(mid)) room.set(mid, left - hold);
    }
    // A row capped to nothing writes no hold at all. The mix row above still
    // stands, so the plan and its coverage are unchanged — there is simply no
    // board on the shelf to reserve against it yet.
    if (hold > 0) {
      await qc(
        `INSERT INTO board_allocations
           (material_id, order_line_id, qty, source, status, reason, created_by, job_board_mix_id)
         VALUES ($1,$2,$3,'stock','active',$4,$5,$6)`,
        [r.material_id, orderLineId, hold, r.reason || 'board mix', user, mix.id]);
    }
  }
}

// Has board already left the warehouse for this line's (currently existing)
// job card? Same idiom production.js's JC_VIEW already runs for board_pending
// (NOT EXISTS on stock_movements), just inverted and scoped via the order
// line's job card rather than a job_card id already in hand — job_cards.
// order_line_id is UNIQUE, so at most one row can ever match.
//
// If the job card itself has already been deleted (rollbackLine, workflow.js's
// reverse_plan — both only after confirming no stage ever started, so
// consumption never happened) this necessarily reads false, which is the
// correct answer for those callers. The one path where a job card carrying
// real consumption gets deleted (forceUnwindJobCard, force-deleting a
// mid-production line) is only ever reached with mode='delete', which cascades
// job_board_mix off the order_line's own deletion moments later regardless of
// what this function decides — so there is no path where this blind spot lets
// a live consumption's issued rows go missing.
async function orderLineBoardConsumed(orderLineId, qc) {
  const hit = await qc(
    `SELECT 1 AS x FROM job_cards jc
       JOIN stock_movements sm
         ON sm.ref_type='job_card' AND sm.ref_id=jc.id AND sm.type='consumption'
      WHERE jc.order_line_id=$1 LIMIT 1`,
    [orderLineId]);
  return hit.length > 0;
}

// Re-planning a line invalidates its mix: `ups` and `covers` are frozen per row,
// so a changed child size, quantity, wastage or planned board leaves a balance
// that silently no longer sums. Clear rather than recompute — the planner is
// told to rebuild instead of being released on stale arithmetic.
//
// phase='issued' rows are cleared alongside phase='plan' ones UNLESS board has
// already left the warehouse for this line. Before this guard, 'issued' rows
// were said to be "history and never cleared" — true only once the board is
// actually gone. Cutting Start's board-issue confirm/override step can write
// 'issued' rows well before the corresponding stage ever starts (a two-request
// design — see production.js's own comment on that gap), so a job card that
// confirmed its board issue and then had its plan amended, reversed, or
// re-locked before ever starting left those 'issued' rows stranded: the next
// cutting start would read them as the truth and silently consume stale
// boards/quantities against a plan that no longer asked for them. Once
// consumption has actually been posted, though, 'issued' rows ARE the
// permanent historical record of physical stock movement and must never be
// deleted — orderLineBoardConsumed is the line between those two cases.
export async function clearMixPlan(orderLineId, qc, user, why) {
  const consumed = await orderLineBoardConsumed(orderLineId, qc);
  const phases = consumed ? ['plan'] : ['plan', 'issued'];
  const [{ n }] = await qc(
    `SELECT COUNT(*)::int AS n FROM job_board_mix WHERE order_line_id=$1 AND phase = ANY($2)`,
    [orderLineId, phases]);
  if (!n) return 0;
  // Release BEFORE delete — same reason as replaceMixPlan above. Only 'plan'
  // rows ever carry a mirrored hold (job_board_mix_id), so this is unaffected
  // by whether 'issued' rows are also being cleared this time.
  await releaseMixHolds(orderLineId, qc, user, why);
  await qc(`DELETE FROM job_board_mix WHERE order_line_id=$1 AND phase = ANY($2)`, [orderLineId, phases]);
  await audit('order_line', orderLineId, 'mix_cleared',
    `board mix cleared (${n} row${n === 1 ? '' : 's'}) — ${why}`, qc, user);
  return n;
}

// A hold released here is a planning decision being undone. Distinct from
// consumeMixHolds below, which is the board physically leaving the warehouse —
// releasing there instead of consuming would return sheets to `free` that have
// already left the building, and every later job on that board would read
// short forever. (The board-allocation wave's own Task 14 — floor warning at
// Cutting Start, not yet built — hits the identical distinction for a
// single-board job; this is its multi-board counterpart.)
//
// Scoped by job_board_mix_id IS NOT NULL, not by order_line_id/material_id: the
// board hold/move panel (routes/board.js's POST /board/move) lets a planner
// hand-hold ANY board for this same order line with no mix involved at all, in
// the exact same row shape (material_id/order_line_id/qty/source='stock'/
// status='active'). Its job_board_mix_id is NULL — only replaceMixPlan ever
// sets it — so it is invisible to this UPDATE regardless of which material it
// names. This FK replaced an earlier version of this function that scoped by
// `EXISTS (SELECT 1 FROM job_board_mix WHERE …material_id=ba.material_id)`,
// which protected a hand-placed hold on a DIFFERENT board but not on the SAME
// board as the mix — the collision this column exists to close.
//
// MUST run before the caller deletes the job_board_mix rows it points at (see
// replaceMixPlan and clearMixPlan above, both release-then-delete): this
// UPDATE identifies our holds BY that link. Delete the mix rows first and
// ON DELETE SET NULL erases the link before this query can read it — every
// hold this mix owns would silently look hand-placed, forever, to every
// release/consume call from then on.
export async function releaseMixHolds(orderLineId, qc, user, why) {
  await qc(
    `UPDATE board_allocations
        SET status='released', released_by=$2, released_at=now(), release_reason=$3
      WHERE order_line_id=$1 AND status='active' AND job_board_mix_id IS NOT NULL`,
    [orderLineId, user, why]);
}

// Scoped the same way releasing is, for the same reason — see the comment
// above. Must also run before any caller deletes the job_board_mix rows a
// job's holds point at, though today nothing does: phase='issued' rows (the
// ones consumeMixHolds's caller has necessarily just written) are history and
// are never cleared.
export async function consumeMixHolds(orderLineId, qc) {
  await qc(
    `UPDATE board_allocations SET status='consumed'
      WHERE order_line_id=$1 AND status='active' AND job_board_mix_id IS NOT NULL`,
    [orderLineId]);
}

// The Cutting-Start counterpart for COVER holds — the earmark a "Cover board"
// action writes when a receipt lands (routes/procurement.js POST
// /grns/:id/cover). Once cutting draws the board the hold's reservation job
// is done; left active it would subtract the departed sheets from `free` a
// second time, and every later cover on that board would read less free
// stock than the warehouse holds. Scoped to the cover tag — hand-placed
// holds from the board panel keep their manual-release-only semantics
// exactly as before (see the scoping essay above releaseMixHolds).
export async function consumeCoverHolds(orderLineIds, materialId, qc) {
  if (!orderLineIds?.length || !materialId) return;
  await qc(
    `UPDATE board_allocations SET status='consumed'
      WHERE order_line_id = ANY($1) AND material_id=$2 AND status='active'
        AND source='stock' AND reason LIKE 'Covered from CI-GRN-%'`,
    [orderLineIds, materialId]);
}

// The plan-lock counterpart of releaseMixHolds — undoing a PLANNING decision.
//
// The engine freezes board when a plan is locked, so that a job the plant has
// committed to cannot have its board eaten by whoever reaches cutting first.
// When that plan stops existing — reversed, discarded, rolled back, cancelled —
// the freeze must go with it, or the warehouse fences off sheets for a job that
// is not going to run.
//
// Scoped by origin, and by order_line_id with NO material predicate. That
// omission is deliberate and load-bearing: four separate paths move a planned
// line's EFFECTIVE board out from under its freeze — a re-lock that picks a
// different board, a gang board change, a master board edit, and GRN
// substitution. A material-scoped release would miss the row sitting on the
// board the line has just left, and that row is precisely the orphan.
//
// Distinct from consumeDrawnHolds below, which is the board physically
// leaving the warehouse. Releasing there instead would return sheets to `free`
// that are already on the floor — the same distinction releaseMixHolds and
// consumeMixHolds draw, for the same reason.
export async function releasePlanLockHolds(orderLineId, qc, user, why) {
  await qc(
    `UPDATE board_allocations
        SET status='released', released_by=$2, released_at=now(), release_reason=$3
      WHERE order_line_id=$1 AND status='active' AND origin='plan_lock'`,
    [orderLineId, user, why]);
}

// The Cutting-Start counterpart of releasePlanLockHolds. The board has
// physically left the warehouse, so every reservation on it has done its job
// and must be retired as CONSUMED, never released — releasing would hand the
// sheets back to `free` when they are already on the machine, and every later
// job on that board would read stock that does not exist.
//
// The distinction is invisible to every screen: board-allocation.js's isActive
// tests only `status === 'active'`, so consumed and released produce identical
// numbers. What differs is the audit trail, permanently.
//
// Scoped by material because a line can hold more than one board — its own
// planned board plus whatever a board-issue override substituted. Only the
// boards actually drawn are consumed here; the caller releases the rest.
//
// Scoped by NOTHING ELSE, and that is the whole point. This was
// consumePlanLockHolds, matching `origin='plan_lock'`, and it sat beside two
// more tag-scoped closers — consumeMixHolds (`job_board_mix_id IS NOT NULL`)
// and consumeCoverHolds (`reason LIKE 'Covered from CI-GRN-%'`). Three
// allow-lists, so a hold written by any path outside those three outlived its
// own draw and NOTHING in the codebase could ever retire it.
//
// FBB · 280 GSM · 25x36, 8 Aug 2026: FOLEE-1 (line 118) held 4,008 sheets on a
// row the older engine-commit path wrote — reason "Committed from the planning
// engine", origin NULL, no mix id, no GRN cover. It drew 6,500 parent sheets
// that morning. Its cover holds were consumed correctly; the 4,008 matched no
// tag and stayed 'active'. The shelf fell 5,500 → 4,400 and GLYKIND (line 229)
// read free = 4,400 − 4,008 = 392 against 1,492 needed — "Stock Short 1,100"
// for board sitting in the racks. Those 4,008 sheets were counted out twice:
// once because they physically left, once because they were still reserved.
//
// A tag says which FEATURE wrote a hold. It has nothing to do with whether the
// sheets are still on the shelf, which is the only question a draw asks. So the
// rule is physical and unconditional: board that has LEFT THE WAREHOUSE for a
// job spends every stock hold that job has on it, whatever wrote the row. Add a
// flavour predicate back here and the allow-list grows back with it.
export async function consumeDrawnHolds(orderLineIds, materialIds, qc) {
  if (!orderLineIds?.length || !materialIds?.length) return;
  await qc(
    `UPDATE board_allocations SET status='consumed'
      WHERE order_line_id = ANY($1) AND material_id = ANY($2)
        AND status='active' AND source='stock'`,
    [orderLineIds, materialIds]);
}

// A job that drew DIFFERENT board than it froze — a board-issue override, a
// substitution — still holds the board it never touched. Released, not
// consumed: those sheets are on the shelf and belong to whoever needs them.
export async function releaseUndrawnPlanLockHolds(orderLineIds, materialIds, qc, user) {
  if (!orderLineIds?.length || !materialIds?.length) return;
  await qc(
    `UPDATE board_allocations
        SET status='released', released_by=$3, released_at=now(),
            release_reason='job cut on a different board'
      WHERE order_line_id = ANY($1) AND material_id <> ALL($2)
        AND status='active' AND source='stock' AND origin='plan_lock'`,
    [orderLineIds, materialIds, user]);
}

// Un-credit a job card's finished goods — the exact inverse of fgReceipt(), and
// the ONE spelling of it.
//
// fgReceipt() is unconditional (`qty = fg_stock.qty + EXCLUDED.qty` plus a fresh
// movement row) with no idempotency guard, so anything that can re-run a close
// MUST claw the previous credit back first or the batch is counted twice,
// permanently. Deleting a job card already did this correctly inline; Sort &
// Paste's reverse did not, and 2 of 2 production reverses doubled the pool
// (BIODOXI LB read 20,400 against 10,200 actually made). Summing the movement
// rows rather than trusting a stage figure means it claws back exactly what was
// credited, however many times, and is safe to call when nothing was.
export async function clawBackFgReceipt(jc, qc = q, oc = one) {
  const fgIn = await oc(`
    SELECT COALESCE(SUM(qty),0)::int AS n FROM stock_movements
    WHERE type='fg_receipt' AND ref_type='job_card' AND ref_id=$1`, [jc.id]);
  if (!fgIn || fgIn.n === 0) return 0;
  await qc(`UPDATE fg_stock SET qty = GREATEST(0, qty - $1) WHERE product_id=$2`, [fgIn.n, jc.product_id]);
  await qc(`DELETE FROM stock_movements WHERE type='fg_receipt' AND ref_type='job_card' AND ref_id=$1`, [jc.id]);
  return fgIn.n;
}

// "Cartons have left the building" — the ONE spelling of the rule that stops a
// production correction rewriting history the customer already holds. Used by
// Sort & Paste's reverse and by the completed-run adjust; both had grown their
// own copy of the predicate in SQL, which is how the first version of it came to
// be wrong in one place and not the other.
//
// THE SIGNAL IS dispatched_qty, NOT status='dispatched'. A line only reaches
// that status once the order is FULLY met — dispatch.js closes on
// `if (nd >= ol.qty)` — so a PARTIAL shipment leaves it at 'produced' and a
// status check waves the correction straight through. That matters because the
// claw-back un-credits the WHOLE batch: against a pool a shipment has already
// drawn down it hits GREATEST(0, ...), clamps to zero, and the re-close credits
// the full batch again, leaving the pool overstated by exactly what shipped.
// The status is kept as a second signal only because a fully-shipped line is the
// same refusal; dispatched_qty alone would decide every real case.
export function dispatchedLinesBlockingReverse(lines = []) {
  return lines.filter(l => Number(l.dispatched_qty || 0) > 0 || l.status === 'dispatched');
}

export async function fgReceipt(productId, qty, refType, refId, qc) {
  await qc(`INSERT INTO fg_stock (product_id, qty) VALUES ($1,$2)
            ON CONFLICT (product_id) DO UPDATE SET qty = fg_stock.qty + EXCLUDED.qty`, [productId, qty]);
  await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id)
            VALUES ($1,'fg_receipt',$2,$3,$4)`, [productId, qty, refType, refId]);
}

// A line's EFFECTIVE board: a warehouse pick made in the planning engine
// (spec_override) always beats the product master. Every query that resolves a
// line to a board MUST use this, or a "stolen" board reads as free. Expects the
// query to alias order_lines as `ol` and products as `p`.
export const EFF_BOARD_ID =
  `COALESCE((ol.spec_override->>'board_material_id')::int, p.board_material_id)`;

// The statuses at which a job's board demand is COMMITTED — a cut plan is
// locked, so the sheets are spoken for and the warehouse must not offer them
// to anyone else.
//
// This deliberately includes in_production, and that is the whole point. A line
// flips to in_production the moment it is pushed to a job card, which is LONG
// before cutting issues the board. Filtering to planned|ready — as every board
// query here did — reported a board as completely free while live jobs stood
// waiting to eat it: Saffire 340 GSM 20x38 read "4,850 free — covers plan" to
// the OYOPEG planner while 3,650 sheets of it were owed to two OMEZYME jobs,
// leaving 1,200 against a plan needing 1,225.
//
// The question a status can never answer is whether the sheets have actually
// LEFT the shelf. That is the draw, and boardDrawnLineIds() is the only thing
// entitled to answer it: issued sheets are already out of `available` and are
// netted off by board_drawn, un-issued sheets are still on the shelf and still
// owed. So the rule is "every live claim, minus the ones already drawn" — never
// "everything still in planning".
export const BOARD_DEMAND_STATUSES = ['planned', 'ready', 'in_production'];

// The same rule as a SQL fragment, built from the list above so the two cannot
// drift — the twin of BOARD_DRAWN_EXISTS, and for the same reason. Every board
// demand query in the app says this and nothing else. Expects the query to
// alias order_lines as `ol`.
export const BOARD_DEMAND_SQL =
  `ol.status IN (${BOARD_DEMAND_STATUSES.map(s => `'${s}'`).join(',')})`;

// Every job holding a claim on these boards, with the facts a planner needs to
// judge it: what it is, whose it is, and how much it is still waiting for.
// Pass `excludeLineIds` for the line (or gang members) being planned — its own
// need is never part of what OTHER jobs have committed.
//
// `materialIds` narrows the sweep to the boards actually on screen; omit it for
// every board. Carries board_drawn so the arithmetic in claimsByBoard() can net
// off jobs whose sheets have already gone to the floor.
export async function boardClaimLines(materialIds = null, excludeLineIds = [], qc = q) {
  const params = [];
  const where = [BOARD_DEMAND_SQL];
  if (materialIds?.length) {
    params.push(materialIds);
    where.push(`${EFF_BOARD_ID} = ANY($${params.length}::int[])`);
  }
  if (excludeLineIds.length) {
    params.push(excludeLineIds);
    where.push(`ol.id <> ALL($${params.length}::int[])`);
  }
  const rows = await qc(`
    SELECT ol.id, ol.status, ol.gang_run_id, ol.sheets_required, ol.stock_booking,
           COALESCE(ol.parent_sheets_required, ol.sheets_required) AS parent_sheets_required,
           ${EFF_BOARD_ID} AS board_material_id,
           p.name AS product_name, p.code AS product_code, p.party_item_code,
           o.po_number, c.name AS customer_name, g.gang_number
    FROM order_lines ol
    JOIN products  p ON p.id = ol.product_id
    JOIN orders    o ON o.id = ol.order_id
    JOIN customers c ON c.id = o.customer_id
    LEFT JOIN gang_runs g ON g.id = ol.gang_run_id
    WHERE ${where.join(' AND ')}`, params);
  const drawn = await boardDrawnLineIds(rows.map(r => r.id), qc);
  return rows.map(r => ({ ...r, board_drawn: drawn.has(r.id) }));
}

const fmtSheets = n => Math.round(Number(n) || 0).toLocaleString('en-IN');

// A Board Mix save writes active stock holds. That is a reservation, so it may
// only spend board left after OTHER jobs' live claims and active holds — but a
// mix that wants more than the shelf has left is a SHORTFALL, never a refusal.
//
// This used to throw BOARD_NOT_FREE the moment the mix outgrew free stock, and
// that was wrong twice over. It disagreed with the no-mix freeze in orders.js,
// which has always CAPPED and said so in the plant's own words: "physics hard,
// paperwork soft — the uncovered remainder is exactly what the warehouse's
// Shortfall column reports". And BOARD_NOT_FREE sat in the client's
// HANDLED_CODES with no caller drawing a dialog for it, so the refusal arrived
// SILENTLY — Lock Plan simply did nothing, no toast, no error. The planner who
// raised wastage past what the board covered read that as "I cannot set the
// wastage above 200", because the last figure that saved was the default.
//
// So this now RETURNS the ceiling each board's hold must respect, plus the
// shortfall a capped board carries so the caller can say it out loud. The mix
// PLAN (job_board_mix) is still written in full — coverage is read from there,
// so a capped hold never makes a planned job read short.
export async function boardHoldCaps(rows = [], ownerLineIds = [], qc = q) {
  const empty = { caps: new Map(), shortfalls: [] };
  const wanted = new Map();
  for (const r of rows) {
    const mid = Number(r.material_id);
    const sheets = Number(r.sheets);
    if (!mid || !(sheets > 0)) continue;
    wanted.set(mid, (wanted.get(mid) || 0) + sheets);
  }
  const materialIds = [...wanted.keys()];
  if (!materialIds.length) return empty;

  const [materials, allocations, claimLines] = await Promise.all([
    qc(`
      SELECT m.id, m.name, COALESCE(av.q,0)::float AS available
      FROM materials m
      LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
                 WHERE status='available' GROUP BY material_id) av ON av.material_id=m.id
      WHERE m.id = ANY($1::int[])`, [materialIds]),
    qc(`SELECT material_id, order_line_id, qty, source, status
        FROM board_allocations
        WHERE material_id = ANY($1::int[]) AND status='active'`, [materialIds]),
    boardClaimLines(materialIds, ownerLineIds, qc),
  ]);
  const mats = new Map(materials.map(m => [Number(m.id), m]));

  const caps = new Map();
  const shortfalls = [];
  for (const [materialId, sheets] of wanted) {
    const mat = mats.get(materialId);
    const budget = stockHoldBudget({
      materialId,
      available: mat?.available || 0,
      allocations,
      claimLines,
      ownerLineIds,
    });
    caps.set(materialId, budget.free);
    if (sheets <= budget.free + 1e-6) continue;
    const held = budget.held > 0 ? ` and ${fmtSheets(budget.held)} already held by saved drafts/cover` : '';
    const claim = budget.committed > 0 ? `${fmtSheets(budget.committed)} already covered for live jobs` : 'no live job claim';
    const name = mat?.name || `material ${materialId}`;
    shortfalls.push({
      material_id: materialId,
      board_name: name,
      requested: Math.round(sheets),
      free: Math.round(budget.free),
      short: Math.round(sheets - budget.free),
      committed: Math.round(budget.committed),
      held: Math.round(budget.held),
      // The sentence the planner reads. Same facts the 409 used to carry, minus
      // the refusal — the plan is saved by the time this is spoken.
      message: `${name}: planned ${fmtSheets(sheets)} sheets but only ${fmtSheets(budget.free)} are free — ${fmtSheets(sheets - budget.free)} short (${claim}${held}). Held what was free; buy the rest or use Take from another job.`,
    });
  }
  return { caps, shortfalls };
}

// The order line a JOB CARD reads its spec from. A plain card has its own
// (jc.order_line_id); a gang parent or combined-run card has NONE and reads
// the ANCHOR member — the lowest-id line on the run. Any query joining a card
// to a line MUST LEFT JOIN this and COALESCE(ol.x, gol.x), or every run card
// silently vanishes from the result (a plain `JOIN order_lines ol ON ol.id =
// jc.order_line_id` is an INNER join on NULL).
//
// The anchor is correct for facts the run SHARES — board, coating, parent
// sheet, the order/customer link — and WRONG for per-member facts (customer
// name, PO number, carton spec presented as "the" value). A run's members
// come from GANG_MEMBERS_LATERAL / the run detail, never from gol alone.
// Expects the query to alias job_cards as `jc`; produces the alias `gol`.
export const GANG_ANCHOR_LINE = `
  LEFT JOIN LATERAL (
    SELECT ol2.* FROM order_lines ol2
    WHERE ol2.gang_run_id = jc.gang_run_id
    ORDER BY ol2.id LIMIT 1
  ) gol ON jc.order_line_id IS NULL`;

// The job's board mix as ONE JSON array per card — the `mix_cuts` field every
// station payload carries: [{material_id, board_name, issued, cuts, role}],
// planned board first (mixFor's own ordering), NULL when the job has no mix.
// This is what lets a station derive a mixed job's expected cutting output
// (Σ issued × cuts) without a fetch per row — the legacy children_per_parent
// column is a single planned-board figure and simply wrong across a mix.
//
// Phase mirrors mixFor's precedence: 'issued' rows (what board issue actually
// recorded) whenever any exist for the job's lines, else the 'plan' rows.
// A LINE card's rows are keyed on its own order line. A MERGE-run card
// (order_line_id NULL) stores its run-level mix SPLIT ACROSS THE MEMBERS
// (gang-mix.js), so its rows re-aggregate per board — Σ sheets across members,
// one cuts figure per board (identical across members by construction; the
// cutting completion 500s on real disagreement, a read payload just reports
// MAX). A GANG-kind run's members can carry no mix at all (Planning refuses
// them one), so the same arm answers NULL there for free.
//
// Expects the query to alias job_cards as `jc`; produces `mxi` (the line-id
// set) and `mxc` — SELECT `mxc.rows AS mix_cuts` to carry it.
// bmp = board-mix position: this job's job_board_mix PLAN rows, each board
// checked against its own stock. A LINE card's rows are keyed on its own order
// line; a RUN card (gang/merge parent — order_line_id NULL) stores its
// run-level mix SPLIT ACROSS THE MEMBERS (gang-mix.js), so its rows are found
// through the run's own lines instead. Rows are summed PER BOARD before the
// stock comparison — a run holds one row per member per board, and judging
// each against the full shelf would count the same stock several times over.
// A line's mix never repeats a board (the panel refuses duplicates), so the
// GROUP BY is a no-op there and the arm reads exactly as it always did.
//
// ONE spelling, because the copies drifted. Three views carried this body
// inline; two were taught about runs and floor.js was not, so the floor board
// would have read a run card as unmixed — bmp.n = 0, no shortfall — while the
// job card beside it read the mix in full. Its comment still said "verbatim
// from JC_VIEW" and "gangs are excluded from mixes by design", true when
// written and false since gangs.js learned to save a run mix. A comment cannot
// hold two files in step; a shared constant can.
//
// Expects the query to alias job_cards as `jc`; produces `bmp` (.n, .short).
// For a query keyed on an order LINE use the BY_LINE spelling below instead.
export const BOARD_MIX_POSITION_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS n,
           COALESCE(SUM(GREATEST(0, g.sheets - COALESCE(sa.q,0))), 0) AS short
    FROM (SELECT x.material_id, SUM(x.sheets) AS sheets
          FROM job_board_mix x
          WHERE x.phase='plan'
            AND (x.order_line_id = jc.order_line_id
                 OR (jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
                     AND x.order_line_id IN (SELECT mol.id FROM order_lines mol
                                             WHERE mol.gang_run_id = jc.gang_run_id)))
          GROUP BY x.material_id) g
    LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
               WHERE status='available' GROUP BY material_id) sa ON sa.material_id = g.material_id
  ) bmp ON true`;

// The same position asked from the ORDER LINE side (dashboard.js's plant-wide
// shortage alert), where the unit is a line rather than a card. Same law, and
// one extra rule the card side never needs: a ganged line's board question is
// its RUN's, and a run must raise ONE alert, not one per member. So the run's
// ANCHOR — lowest member id, the same anchor GANG_ANCHOR_LINE picks — answers
// for the whole run, and the other members return no rows.
//
// Keyed on ol.id alone (as this was), a member saw only its own SHARE of the
// run's mix and compared that against the WHOLE shelf: 1,500 of a 5,250 run
// against a full pile reads comfortable, so a genuinely short run raised no
// alert at all. A missed shortage, not a false one — the quiet kind.
//
// A non-anchor member falls through to n = 0 and the caller's ELSE arm, which
// is exactly what it did before this existed. An unganged line is unaffected:
// the CASE collapses to `x.order_line_id = ol.id` and the GROUP BY is a no-op,
// because a line's mix never repeats a board.
//
// Expects the query to alias order_lines as `ol`; produces `bmp` (.n, .short).
export const BOARD_MIX_POSITION_BY_LINE_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS n,
           COALESCE(SUM(GREATEST(0, g.sheets - COALESCE(sa.q,0))), 0) AS short
    FROM (SELECT x.material_id, SUM(x.sheets) AS sheets
          FROM job_board_mix x
          WHERE x.phase='plan'
            AND CASE WHEN ol.gang_run_id IS NULL THEN x.order_line_id = ol.id
                     ELSE ol.id = (SELECT MIN(a.id) FROM order_lines a
                                   WHERE a.gang_run_id = ol.gang_run_id)
                          AND x.order_line_id IN (SELECT mol.id FROM order_lines mol
                                                  WHERE mol.gang_run_id = ol.gang_run_id)
                END
          GROUP BY x.material_id) g
    LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
               WHERE status='available' GROUP BY material_id) sa ON sa.material_id = g.material_id
  ) bmp ON true`;

export const MIX_CUTS_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT CASE
             WHEN jc.order_line_id IS NOT NULL THEN ARRAY[jc.order_line_id]
             WHEN jc.gang_run_id IS NOT NULL THEN
               COALESCE((SELECT array_agg(xol.id) FROM order_lines xol
                         WHERE xol.gang_run_id = jc.gang_run_id), '{}')
             ELSE '{}'::int[]
           END AS line_ids
  ) mxi ON true
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object(
             'material_id', g.material_id, 'board_name', g.board_name,
             'issued', g.sheets, 'cuts', g.cuts,
             'role', CASE WHEN g.planned THEN 'planned' ELSE 'substitute' END)
           ORDER BY g.planned DESC, g.material_id) AS rows
    FROM (
      SELECT x.material_id, xm.name AS board_name,
             SUM(x.sheets)::int AS sheets, MAX(x.ups)::int AS cuts,
             BOOL_OR(x.role = 'planned') AS planned
      FROM job_board_mix x
      JOIN materials xm ON xm.id = x.material_id
      WHERE x.order_line_id = ANY(mxi.line_ids)
        AND x.phase = CASE WHEN EXISTS (
              SELECT 1 FROM job_board_mix i
              WHERE i.order_line_id = ANY(mxi.line_ids) AND i.phase = 'issued')
            THEN 'issued' ELSE 'plan' END
      GROUP BY x.material_id, xm.name
    ) g
  ) mxc ON true`;

// The OUTPUT (plate / positive) number a job answers to on the floor — the
// number the press, the sorter and the Press Line-up sheet all call it by.
// Three cases, ONE rule:
//
//   SINGLE LINE      the product master's number, the job's own spec_override
//   (no run)         winning — that override is what Planning and Artwork edit.
//
//   COMBINED RUN     CI-MRG-: the SAME carton on several sales orders. One
//   (kind='merge')   product means one plate set, and it is the master's. The
//                    run card carries no order line of its own, but every
//                    member is that same product, so the master IS the run's
//                    answer — a combined run is a single job that several POs
//                    happen to pay for.
//
//   MIXED GANG       CI-GANG-: several DIFFERENT cartons plated together for
//   (kind='gang')    that run alone. The run names ITSELF and nothing falls
//                    back: printing one member's master number on a sheet
//                    carrying three others is worse than printing none, so an
//                    unnamed gang shows blank until the planner names it.
//                    A split child keeps the run's number — it is the plate it
//                    was actually printed from.
//
// Why this is a helper and not four hand-written CASE expressions: it already
// WAS four, and they disagreed. The print board withheld the master from every
// parent card — a guard meant for mixed gangs — so all eleven live combined
// runs printed a blank Output column while the master carried the number
// (CI-MRG-0001 has 18604 and the press sheet showed nothing). Meanwhile the
// job-card view and the station queues fell back to the master for MIXED gangs
// too, which is the opposite error: one member's plate number on a shared
// sheet. Stating the rule on `kind` says what is actually meant, in one place.
//
// `override` is the call site's spec_override reach: a card-driven query passes
// COALESCE(ol.spec_override, gol.spec_override) through the anchor, a
// line-driven one passes its own line. Pass null where there is no override to
// read. `run` is the gang_runs alias, `product` the products alias.
export function outputNumberSql({ override = null, run = 'gg', product = 'p' } = {}) {
  const own = override
    ? `COALESCE(NULLIF(${override}, ''), NULLIF(${product}.output_number, ''))`
    : `NULLIF(${product}.output_number, '')`;
  return `COALESCE(
            CASE WHEN ${run}.kind = 'gang' THEN NULLIF(${run}.output_number, '') END,
            CASE WHEN ${run}.kind IS DISTINCT FROM 'gang' THEN ${own} END)`;
}

// What a SPLIT CHILD card was printed alongside — the gang's provenance, kept
// after the run has broken apart.
//
// A mixed gang travels as ONE card up to die cutting; there the sheet is cut
// apart and splitGangParentJob mints a child card per carton for Sorting,
// Pasting and QC. The child carries gang_run_id forward, so it still knows its
// run NUMBER — but the members roll-up (floor.js GANG_MEMBERS_LATERAL) fires
// only on the PARENT, and deliberately so: a child is one carton now and must
// not render as a unified gang row.
//
// The effect was that the moment a gang broke, the thing that made the number
// mean anything disappeared. A sorter holding CI-JC-0069 could see it came
// from CI-GANG-0001 and had no way to learn that CI-GANG-0001 was this carton
// printed with ONDEM SYRUP 30 ML — which is exactly the question asked when a
// count is short or a shade is queried after the fact.
//
// So: the OTHER members of the run, for a card that has split away from them.
// Parents get NULL (they have the full roll-up instead), solo cards get NULL.
// Expects job_cards aliased `jc`; produces the alias `rmate`.
export const GANG_RUN_MATES_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object(
             'line_id', olm.id, 'product_name', pm.name, 'product_code', pm.code,
             'party_item_code', pm.party_item_code,
             'qty', olm.qty
           ) ORDER BY olm.id) AS mates
    FROM order_lines olm
    JOIN products pm ON pm.id = olm.product_id
    WHERE olm.gang_run_id = jc.gang_run_id
      AND olm.id IS DISTINCT FROM jc.order_line_id
      -- The ON gate, repeated inside: it names the outer card only, so Postgres
      -- skips this sub-select for every card that is not a split child rather
      -- than running it per row and discarding the answer. No GROUP BY — a
      -- false gate still yields one NULL row the ON clause drops, as before
      -- (gang-lateral-gates.test.js).
      AND jc.parent_job_card_id IS NOT NULL AND jc.gang_run_id IS NOT NULL
  ) rmate ON jc.parent_job_card_id IS NOT NULL AND jc.gang_run_id IS NOT NULL`;

// ── FG stock-reference matching (Internal Carton Code → Party Artwork Code →
// Product Code) ─────────────────────────────────────────────────────────────
// A SQL predicate that, given an aliased product `p` on the order-line side and
// an aliased product `fp` on the FG-lot side, decides whether the two are the
// same finished good. Priority: if the line's product carries an Internal
// Carton Code, match on that; else on the Party Artwork Code; else on the
// Product Code (always at least the product itself, since code is unique).
// Codes are NULL until populated, so today this reduces to same Product Code.
export function fgMatchPredicate(p = 'p', fp = 'fp') {
  return `(
    (${p}.internal_carton_code IS NOT NULL AND ${fp}.internal_carton_code = ${p}.internal_carton_code)
    OR (${p}.internal_carton_code IS NULL AND ${p}.party_artwork_code IS NOT NULL
        AND ${fp}.party_artwork_code = ${p}.party_artwork_code)
    OR (${p}.internal_carton_code IS NULL AND ${p}.party_artwork_code IS NULL
        AND ${fp}.code = ${p}.code)
  )`;
}

// Which key actually matched two products — for the popup's "matched by" hint.
export function fgMatchedBy(lineProduct, lotProduct) {
  if (lineProduct.internal_carton_code && lotProduct.internal_carton_code === lineProduct.internal_carton_code)
    return 'internal_carton_code';
  if (lineProduct.party_artwork_code && lotProduct.party_artwork_code === lineProduct.party_artwork_code)
    return 'party_artwork_code';
  return 'product_code';
}

// Verified FG remaining that matches an order line by the code hierarchy.
export async function fgAvailableForLine(line, oc = one) {
  const row = await oc(`
    SELECT COALESCE(SUM(fl.qty - fl.consumed_qty),0)::int AS qty
    FROM fg_lots fl
    JOIN products fp ON fp.id = fl.product_id
    JOIN products p  ON p.id = $1
    WHERE fl.status='verified' AND COALESCE(fl.retired,0)=0
      AND (fl.qty - fl.consumed_qty) > 0 AND ${fgMatchPredicate()}`,
    [line.product_id]);
  return row.qty;
}

// Append one movement to the FG Warehouse ledger, computing the running balance
// of the given stock reference. Always called inside a tx. No FG lot balance
// should ever change without a matching call here.
export async function fgMove(m, qc, oc) {
  const prev = await oc(
    `SELECT balance FROM fg_movements WHERE ref_number=$1 ORDER BY id DESC LIMIT 1`, [m.ref_number]);
  const balance = (prev?.balance ?? 0) + (+m.qty_in || 0) - (+m.qty_out || 0);
  await qc(`
    INSERT INTO fg_movements (ref_number, parent_ref, fg_lot_id, product_id, order_line_id,
                              order_id, customer_id, qty_in, qty_out, balance,
                              movement_type, source_module, created_by, remarks)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [m.ref_number, m.parent_ref || null, m.fg_lot_id || null, m.product_id,
     m.order_line_id || null, m.order_id || null, m.customer_id || null,
     +m.qty_in || 0, +m.qty_out || 0, balance,
     m.movement_type, m.source_module || 'warehouse', m.created_by || null, m.remarks || null]);
  return balance;
}

export async function fgIssue(productId, qty, refType, refId, qc, oc) {
  const row = await oc('SELECT qty FROM fg_stock WHERE product_id=$1 FOR UPDATE', [productId]);
  if (!row || row.qty < qty) {
    const e = new Error('Insufficient finished-goods stock');
    e.status = 409;
    throw e;
  }
  await qc('UPDATE fg_stock SET qty = qty - $1 WHERE product_id=$2', [qty, productId]);
  await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id)
            VALUES ($1,'dispatch',$2,$3,$4)`, [productId, -qty, refType, refId]);
}

// Box loose finished goods into a numbered Leftover box. This is a PHYSICAL
// move: the qty is carved OUT of the loose fg_stock balance (In Stock drops, the
// box holds it) so nothing is double-counted. Pass reduceFg=false when the goods
// arrive from elsewhere (e.g. an un-shipped dispatch, or stock keyed in off a
// physical count) and were never in loose stock. Returns
// { id, lot_number, box_number, qty }.
//
// box_number is normally the auto CI-BOX-####, but a box keyed in from the floor
// may already wear a physical label — pass it and it wins. The STOCK REFERENCE
// (CI-FG-####) is never caller-supplied: that number is the ledger's spine.
export async function boxLeftoverFromFg({ product_id, qty, source = 'fg_leftover', created_by, reduceFg = true,
                                          remarks, box_number: label, location, note,
                                          movement_type = 'excess_stock' }, qc, oc) {
  const n = Math.floor(+qty);
  if (!(n > 0)) return null;
  const lot_number = await nextNumber('CI-FG-', 'fg_lots', 'lot_number', oc);
  const box_number = String(label || '').trim() || await nextNumber('CI-BOX-', 'fg_lots', 'box_number', oc);
  const [lot] = await qc(`
    INSERT INTO fg_lots (lot_number, box_number, kind, product_id, qty, source, status, location, note, created_by, verified_by, verified_at)
    VALUES ($1,$2,'leftover',$3,$4,$5,'verified',$6,$7,$8,$8,now()) RETURNING id`,
    [lot_number, box_number, product_id, n, source, location || 'FG-STORE', note || null, created_by]);
  if (reduceFg) {
    await qc('UPDATE fg_stock SET qty = qty - $1 WHERE product_id=$2', [n, product_id]);
    await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,'adjustment',$2,'fg_lot',$3,$4)`,
      [product_id, -n, lot.id, `Moved to leftover box ${box_number}`]);
  }
  const cust = await oc('SELECT customer_id FROM products WHERE id=$1', [product_id]);
  await fgMove({
    ref_number: lot_number, fg_lot_id: lot.id, product_id, customer_id: cust?.customer_id,
    qty_in: n, movement_type, source_module: 'warehouse',
    created_by, remarks: remarks || `Boxed as leftover ${box_number}`,
  }, qc, oc);
  await audit('fg_lot', lot.id, 'create', `${lot_number} · box ${box_number} — ${n} pcs leftover`, qc, created_by);
  return { id: lot.id, lot_number, box_number, qty: n };
}

// Manual correction of the LOOSE finished-goods pool (FG Stock → In Stock), the
// finished-goods twin of the RM warehouse's Stock Adjustment. Seeds opening
// stock for a product that has never been produced, and corrects a count.
//
// Two rules make this safe to hand to the floor:
//
//   • The pool never goes negative. A reduction beyond the book is a real
//     event — untracked consumption caught late — so it is allowed, but it
//     lands at nil. Same shape as issueWithWriteOn() on the RM side.
//   • THE LEDGER RECORDS WHAT MOVED, NOT WHAT WAS TYPED. When a reduction is
//     cut short, the movement row carries the clamped figure, so
//     SUM(movements) still equals the pool for every downstream reader.
//
// Deliberately type 'adjustment', never 'fg_receipt': Product 360 sums
// fg_receipt as PRODUCED, and a stock correction is not production.
// Returns { before, after, applied, clamped }.
export async function adjustFgStock({ product_id, qty, note, user }, qc, oc) {
  const n = Math.floor(+qty);
  if (!n) throw Object.assign(new Error('Enter a quantity to add or remove'), { status: 400 });
  const row = await oc('SELECT qty FROM fg_stock WHERE product_id=$1 FOR UPDATE', [product_id]);
  const before = +row?.qty || 0;

  if (n > 0) {
    await qc(`INSERT INTO fg_stock (product_id, qty) VALUES ($1,$2)
              ON CONFLICT (product_id) DO UPDATE SET qty = fg_stock.qty + EXCLUDED.qty`, [product_id, n]);
  } else {
    await qc('UPDATE fg_stock SET qty = GREATEST(0, qty - $1) WHERE product_id=$2', [-n, product_id]);
  }
  const applied = n > 0 ? n : Math.min(-n, before);
  const clamped = n < 0 && -n > before;
  const after = n > 0 ? before + n : before - applied;

  await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
            VALUES ($1,'adjustment',$2,'fg_adjust',$3,$4)`,
    [product_id, n > 0 ? applied : -applied, product_id,
     `${note || 'Manual FG adjustment'}${clamped ? ` (asked ${-n}, only ${before} on the book — brought to nil)` : ''}`]);
  await audit('fg_stock', product_id, 'adjust',
    `${before} → ${after}${note ? ` — ${note}` : ''}`, qc, user);
  return { before, after, applied, clamped };
}

// Move a leftover box's remaining qty back into loose FG stock. The box empties
// (its remaining goes to zero) and disappears from the Leftover view.
export async function moveLeftoverBoxToFg(lotId, qc, oc, user) {
  const lot = await oc('SELECT * FROM fg_lots WHERE id=$1 FOR UPDATE', [lotId]);
  if (!lot) throw Object.assign(new Error('Box not found'), { status: 404 });
  if (lot.kind !== 'leftover') throw Object.assign(new Error('Only a leftover box can be moved to FG'), { status: 409 });
  const remaining = Math.max(0, +lot.qty - +lot.consumed_qty);
  if (remaining <= 0) throw Object.assign(new Error('This box is already empty'), { status: 409 });
  await qc(`INSERT INTO fg_stock (product_id, qty) VALUES ($1,$2)
            ON CONFLICT (product_id) DO UPDATE SET qty = fg_stock.qty + EXCLUDED.qty`, [lot.product_id, remaining]);
  await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
            VALUES ($1,'adjustment',$2,'fg_lot',$3,$4)`,
    [lot.product_id, remaining, lot.id, `Leftover box ${lot.box_number} returned to FG`]);
  await qc(`UPDATE fg_lots SET consumed_qty=qty, status='consumed' WHERE id=$1`, [lot.id]);
  const cust = await oc('SELECT customer_id FROM products WHERE id=$1', [lot.product_id]);
  await fgMove({
    ref_number: lot.lot_number, fg_lot_id: lot.id, product_id: lot.product_id, customer_id: cust?.customer_id,
    qty_out: remaining, movement_type: 'manual_adjustment', source_module: 'warehouse',
    created_by: user, remarks: `Box ${lot.box_number} moved back to FG stock`,
  }, qc, oc);
  await audit('fg_lot', lot.id, 'to_fg', `${lot.lot_number} · box ${lot.box_number} — ${remaining} pcs returned to FG`, qc, user);
  return { remaining };
}

// Scrap a leftover box — the cartons are damaged, obsolete or otherwise unusable
// and are leaving the building. The box empties and drops out of the Leftover
// view exactly as it does when moved back to FG, but the goods do NOT return to
// loose stock: they are gone. A reason is mandatory — this is not reversible
// from the UI, and a write-off with no stated cause is unauditable.
//
// NO stock_movements ROW, DELIBERATELY. That ledger mirrors fg_stock, and these
// cartons were already carved OUT of fg_stock when the box was made
// (boxLeftoverFromFg debits it). fg_stock does not move here, so a movement row
// would break the reconciliation `fg_receipt + dispatch + adjustment =
// SUM(fg_stock)`. A box-level event belongs in the box's own ledger, and the
// real-world invariant `physical = fg_stock + Σ(box remaining)` correctly falls
// by the scrapped quantity because the goods genuinely left.
export async function scrapLeftoverBox(lotId, reason, qc, oc, user) {
  const why = String(reason || '').trim();
  if (!why) throw Object.assign(new Error('A scrap reason is required'), { status: 400 });
  const lot = await oc('SELECT * FROM fg_lots WHERE id=$1 FOR UPDATE', [lotId]);
  if (!lot) throw Object.assign(new Error('Box not found'), { status: 404 });
  if (lot.kind !== 'leftover') throw Object.assign(new Error('Only a leftover box can be scrapped'), { status: 409 });
  const remaining = Math.max(0, +lot.qty - +lot.consumed_qty);
  if (remaining <= 0) throw Object.assign(new Error('This box is already empty'), { status: 409 });
  await qc(`UPDATE fg_lots SET consumed_qty=qty, status='rejected' WHERE id=$1`, [lot.id]);
  const cust = await oc('SELECT customer_id FROM products WHERE id=$1', [lot.product_id]);
  await fgMove({
    ref_number: lot.lot_number, fg_lot_id: lot.id, product_id: lot.product_id, customer_id: cust?.customer_id,
    qty_out: remaining, movement_type: 'manual_adjustment', source_module: 'warehouse',
    created_by: user, remarks: `Box ${lot.box_number} scrapped — ${why}`,
  }, qc, oc);
  await audit('fg_lot', lot.id, 'scrap',
    `${lot.lot_number} · box ${lot.box_number} — ${remaining} pcs scrapped (${why})`, qc, user);
  return { remaining, reason: why };
}

// Take a box out of circulation, or put it back. Retiring does NOT destroy the
// cartons — they stay on the books, in the warehouse total and in every report;
// planning simply stops offering them against any line. That is the difference
// from scrapping, and it is why this is reversible.
export async function setLotRetired(lotId, retired, reason, qc, oc, user) {
  const lot = await oc('SELECT * FROM fg_lots WHERE id=$1 FOR UPDATE', [lotId]);
  if (!lot) throw Object.assign(new Error('Box not found'), { status: 404 });
  const want = retired ? 1 : 0;
  if ((+lot.retired || 0) === want)
    throw Object.assign(new Error(want ? 'This box is already retired' : 'This box is not retired'), { status: 409 });
  const why = String(reason || '').trim();
  if (want && !why) throw Object.assign(new Error('A reason is required to retire stock'), { status: 400 });
  await qc(`UPDATE fg_lots SET retired=$1, retired_reason=$2, retired_by=$3,
                               retired_at=CASE WHEN $1=1 THEN now() ELSE NULL END
            WHERE id=$4`, [want, want ? why : null, want ? user : null, lot.id]);
  await audit('fg_lot', lot.id, want ? 'retire' : 'unretire',
    `${lot.lot_number}${lot.box_number ? ` · box ${lot.box_number}` : ''}${want ? ` — retired (${why})` : ' — back in circulation'}`,
    qc, user);
  return { retired: !!want, lot_number: lot.lot_number, box_number: lot.box_number };
}

// Give back FG that was consumed against a line in planning — the exact inverse
// of POST /order-lines/:id/consume-fg, step for step. Pass a consumption id to
// release one booking, or omit it to release everything on the line.
//
// Order matters: the line's balance goes back UP, so its sheet requirement has
// to be re-derived on the larger figure, and any frozen mix is cleared for the
// same reason consuming clears it — the board requirement moved under it.
export async function releaseFgConsumption({ lineId, consumptionId }, qc, oc, user) {
  const line = await oc('SELECT * FROM order_lines WHERE id=$1 FOR UPDATE', [lineId]);
  if (!line) throw Object.assign(new Error('Order line not found'), { status: 404 });
  if (!['pending', 'planned', 'ready'].includes(line.status))
    throw Object.assign(new Error('FG can only be released while the line is still in planning'), { status: 409 });
  const jc = await oc('SELECT id FROM job_cards WHERE order_line_id=$1', [line.id]);
  if (jc) throw Object.assign(new Error('A job card already exists for this line — adjust the job card instead'), { status: 409 });

  const rows = await qc(
    consumptionId
      ? 'SELECT * FROM fg_consumptions WHERE id=$1 AND order_line_id=$2'
      : 'SELECT * FROM fg_consumptions WHERE order_line_id=$1',
    consumptionId ? [consumptionId, line.id] : [line.id]);
  const list = Array.isArray(rows) ? rows : (rows ? [rows] : []);
  if (!list.length) throw Object.assign(new Error('Nothing is reserved on this line'), { status: 409 });

  let released = 0;
  for (const fc of list) {
    const lot = await oc('SELECT * FROM fg_lots WHERE id=$1 FOR UPDATE', [fc.fg_lot_id]);
    const n = +fc.qty;
    // Put it back in the box and un-exhaust it. `consumed` is only ever set by a
    // full consumption, so anything short of full goes back to 'verified'.
    await qc(`UPDATE fg_lots SET consumed_qty = GREATEST(0, consumed_qty - $1),
                                 status = CASE WHEN status='consumed' THEN 'verified' ELSE status END
              WHERE id=$2`, [n, lot.id]);
    // Consuming a LEFTOVER box pushed its qty into loose fg_stock so the order
    // could dispatch it. Releasing has to take that back out, or the cartons
    // exist twice — once in the box and once loose.
    if (lot.kind === 'leftover') await fgReceipt(lot.product_id, -n, 'fg_release', lot.id, qc);
    await qc('DELETE FROM fg_consumptions WHERE id=$1', [fc.id]);
    const ord = await oc('SELECT order_id FROM order_lines WHERE id=$1', [line.id]);
    const cust = await oc('SELECT customer_id FROM orders WHERE id=$1', [ord?.order_id]);
    await fgMove({
      ref_number: lot.lot_number, fg_lot_id: lot.id, product_id: lot.product_id,
      order_line_id: line.id, order_id: ord?.order_id, customer_id: cust?.customer_id,
      qty_in: n, movement_type: 'manual_adjustment', source_module: 'planning',
      created_by: user, remarks: `Reservation released back from line ${line.id}`,
    }, qc, oc);
    released += n;
  }
  await qc('UPDATE order_lines SET fg_consumed_qty = GREATEST(0, fg_consumed_qty - $1) WHERE id=$2',
    [released, line.id]);

  // Re-plan the material requirement on the RESTORED balance.
  const fresh = await oc('SELECT * FROM order_lines WHERE id=$1', [line.id]);
  if (fresh.sheets_required != null) {
    const master = await oc('SELECT * FROM products WHERE id=$1', [fresh.product_id]);
    const product = effectiveProduct(master, fresh);
    const board = await oc('SELECT * FROM materials WHERE id=$1', [product.board_material_id]);
    const sheets = sheetsRequired(product, netProduceQty(fresh));
    // Measured on the sheet the lock cut on (cuttingParent, not the bare
    // board — the lock honours a declared parent trim), and sized or refused:
    // a re-plan must not quietly turn a locked plan 1:1 (CI-JC-0991).
    const fit = sizedFit(cuttingParent(product, board), product,
      product.code || product.name, 're-work the board requirement');
    await qc('UPDATE order_lines SET sheets_required=$1, parent_sheets_required=$2 WHERE id=$3',
      [sheets, parentSheetsRequired(sheets, fit.count), fresh.id]);
    await clearMixPlan(line.id, qc, user,
      `${released} pcs released back to FG — board requirement re-derived`);
  }
  await audit('order_line', line.id, 'fg_released',
    `${released} pcs released back to FG stock`, qc, user);
  return { released, balance_to_produce: netProduceQty(fresh) };
}

// Reserve `qty` pieces of one verified FG lot against an order line — the body
// of POST /order-lines/:id/consume-fg, lifted so Complete-from-Stock can take
// several boxes in ONE transaction through the very same steps. The caller has
// already locked the line (FOR UPDATE) and checked it is still in planning with
// no job card; everything about the LOT is checked here. Pass the line as the
// caller read it — its fg_consumed_qty is re-read below, never trusted.
export async function consumeFgLot({ line, lotId, qty, remarks = null }, qc, oc, user) {
  qty = +qty;
  const lot = await oc('SELECT * FROM fg_lots WHERE id=$1 FOR UPDATE', [lotId]);
  if (!lot) throw Object.assign(new Error('FG lot not found'), { status: 404 });
  if (lot.status !== 'verified')
    throw Object.assign(new Error('Lot must pass physical verification before consumption'), { status: 409 });
  // The lot's finished good must match the line by the code hierarchy
  // (Internal Carton Code → Party Artwork Code → Product Code).
  const match = await oc(`
    SELECT 1 FROM products p, products fp
    WHERE p.id=$1 AND fp.id=$2 AND ${fgMatchPredicate()}`, [line.product_id, lot.product_id]);
  if (!match)
    throw Object.assign(new Error('Lot product does not match this order line'), { status: 409 });
  const remaining = lot.qty - lot.consumed_qty;
  if (qty > remaining)
    throw Object.assign(new Error(`Only ${remaining} pieces remain in ${lot.lot_number}`), { status: 409 });
  const cur = await oc('SELECT * FROM order_lines WHERE id=$1', [line.id]);
  const balance = netProduceQty(cur);
  if (qty > balance)
    throw Object.assign(new Error(`Only ${balance} pieces are left to cover on this line`), { status: 409 });

  await qc('INSERT INTO fg_consumptions (fg_lot_id, order_line_id, qty, user_name, remarks) VALUES ($1,$2,$3,$4,$5)',
    [lot.id, cur.id, qty, user, remarks || null]);
  const newConsumed = lot.consumed_qty + qty;
  await qc(`UPDATE fg_lots SET consumed_qty=$1, status=CASE WHEN $1 >= qty THEN 'consumed' ELSE status END WHERE id=$2`,
    [newConsumed, lot.id]);
  // A leftover box is physical stock held OUT of loose fg_stock. Allocating
  // it to an order returns that qty to fg_stock so the order can dispatch it.
  if (lot.kind === 'leftover') await fgReceipt(lot.product_id, qty, 'leftover_consume', lot.id, qc);
  await qc('UPDATE order_lines SET fg_consumed_qty = fg_consumed_qty + $1 WHERE id=$2', [qty, cur.id]);

  // FG Warehouse ledger — the reservation deducts from this stock reference.
  const cust = await oc(`SELECT o.customer_id FROM orders o WHERE o.id=$1`, [cur.order_id]);
  await fgMove({
    ref_number: lot.lot_number, fg_lot_id: lot.id, product_id: lot.product_id,
    order_line_id: cur.id, order_id: cur.order_id, customer_id: cust?.customer_id,
    qty_out: qty, movement_type: 'stock_consumption', source_module: 'planning',
    created_by: user, remarks: remarks || null,
  }, qc, oc);

  // Re-plan the material requirement on the reduced balance.
  const fresh = await oc('SELECT * FROM order_lines WHERE id=$1', [cur.id]);
  if (fresh.sheets_required != null) {
    const master = await oc('SELECT * FROM products WHERE id=$1', [fresh.product_id]);
    const product = effectiveProduct(master, fresh);
    const board = await oc('SELECT * FROM materials WHERE id=$1', [product.board_material_id]);
    const sheets = sheetsRequired(product, netProduceQty(fresh));
    // Measured on the sheet the lock cut on (cuttingParent, not the bare
    // board — the lock honours a declared parent trim), and sized or refused:
    // a re-plan must not quietly turn a locked plan 1:1 (CI-JC-0991).
    const fit = sizedFit(cuttingParent(product, board), product,
      product.code || product.name, 're-work the board requirement');
    await qc('UPDATE order_lines SET sheets_required=$1, parent_sheets_required=$2 WHERE id=$3',
      [sheets, parentSheetsRequired(sheets, fit.count), fresh.id]);
    // Same invariant as plan-save: a mix row's ups/covers are frozen
    // against the cut plan that produced them. FG just reduced the board
    // requirement out from under any such plan, so a frozen mix would
    // balance against a number that no longer exists — clear it and make
    // the planner rebuild it, rather than leaving a silent misbalance.
    await clearMixPlan(cur.id, qc, user,
      `${qty} pcs consumed from ${lot.lot_number} — board requirement re-derived`);
  }
  await audit('order_line', cur.id, 'fg_consume',
    `${qty} pcs from ${lot.lot_number} — balance to produce ${netProduceQty(fresh)}`,
    qc, user);
  await audit('fg_lot', lot.id, 'consume', `${qty} pcs against order line ${cur.id}`, qc, user);
  return { lot, fresh };
}

// Classify a coating/finish into the production stage it needs. Handles both
// the legacy enum (aqueous/uv/matt_lam/gloss_lam) and the real finish labels
// from the plant master (e.g. "Aqueous Varnish (Gloss)", "Full UV Coating",
// "Thermal Lamination (Matte)", "Soft Touch", "Drip-Off Coating"). Returns
// 'lamination', 'coating', or null (no extra stage — "None"/blank).
export function coatingStage(coating) {
  const c = String(coating || '').trim().toLowerCase();
  if (!c || c === 'none') return null;
  if (c === 'matt_lam' || c === 'gloss_lam' || c.includes('lamination') || c.includes('soft touch'))
    return 'lamination';
  if (c === 'aqueous' || c === 'uv' || c.includes('varnish') || c.includes('uv')
      || c.includes('coating') || c.includes('drip') || c.includes('gloss') || c.includes('spot'))
    return 'coating';
  return 'coating'; // any other named finish still runs the coating line
}

// A finishing flag counts as "set" when the master field is populated. Handles
// the INTEGER toggles (0/1), booleans and strings that a job spec_override may
// carry, plus the legacy 'special' enum values.
function flagSet(v) {
  if (v === 1 || v === true) return true;
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'y';
}

// Production routing derived DYNAMICALLY from the Product Master spec — no JSON
// blobs, no manual routing. Mandatory stages are ALWAYS present:
//   Cutting → Printing → Die Cutting → Sorting → Pasting → QC.
// Pasting is also the PACKING station — every job passes through it so the
// packing manifest is recorded, even a die-cut-only box with no gluing; the
// pasting_type field just names the gluing style (blank = pack only, no glue).
// The three optional finishing stages are added only when their Product Master
// field is populated; a blank field auto-skips the workstation and the job
// flows straight to the next stage:
//   • Coating  → 'coating'/'lamination' when products.coating names a finish
//   • Leafing  → 'foiling'   when products.leafing is set (hot-foil stamping)
//   • Embossing→ 'embossing' when products.emboss  is set
// Sheets convert to cartons at Sorting (blanks counted).
export function routingFor(product) {
  const stages = [{ stage: 'cutting', unit: 'sheets' }];
  stages.push({ stage: 'printing', unit: 'sheets' });

  // Coating / Lamination — by the named finish label (null/'none' = skip).
  const finish = coatingStage(product.coating);
  if (finish) stages.push({ stage: finish, unit: 'sheets' });

  // Leafing (hot-foil stamping) runs on the foil press → 'foiling' stage.
  if (flagSet(product.leafing) || product.special === 'foil' || product.special === 'foil_emboss')
    stages.push({ stage: 'foiling', unit: 'sheets' });

  // Embossing.
  if (flagSet(product.emboss) || product.special === 'emboss' || product.special === 'foil_emboss')
    stages.push({ stage: 'embossing', unit: 'sheets' });

  stages.push({ stage: 'die_cutting', unit: 'sheets' });
  stages.push({ stage: 'sorting', unit: 'cartons' });
  // Pasting + packing — always, and it is the LAST stage: the route no longer
  // ends in a separate 'qc' hop. Sort & Paste is the release point, so closing
  // pasting closes the job card and credits Finished Goods (see the closer in
  // routes/production.js, which fires on seq === MAX(seq), not on stage name).
  // The 'qc' stage value is deliberately kept in the DB CHECK constraints and
  // in SECTION_META so historical QC stages still render.
  stages.push({ stage: 'pasting', unit: 'cartons' });
  return stages;
}

// Sorting rejection reasons (NCR) — lifted verbatim from CI-Production.
export const SORTING_REJECTION_REASONS = [
  'Misprint', 'Die-cut error', 'Lamination defect', 'Foil misregister',
  'Crease break', 'Surface damage', 'Other',
];

// Sequential document numbers: CI-JC-0001 …
//
// The sequence comes from the HIGHEST NUMBER ALREADY ON THIS PREFIX, never from
// the newest row. The original read `ORDER BY id DESC LIMIT 1` and incremented
// whatever trailing digits it found, which breaks two independent ways — and
// both are one import, data fix or UAT insert away:
//
//   • A number with no trailing digits made the regex miss, so the sequence
//     restarted at 0001 — already taken. Every later mint then failed on the
//     unique constraint, permanently, until someone renamed the offending row.
//     Reproduced 2026-08-05: a job card hand-numbered `UAT-BSV-JC-D` was the
//     newest row, so POST /order-lines/:id/job-card was dead for every session
//     on that database.
//   • Newest ≠ highest. A row inserted out of sequence handed back a number
//     that was already in use.
//
// Only `prefix + digits` counts. That also keeps `CI-JC-` and `CI-GANG-JC-`,
// which share job_cards.jc_number, on independent sequences — correct, because
// the unique constraint is on the whole string.
export function nextNumberFrom(prefix, numbers = []) {
  let max = 0;
  for (const n of numbers) {
    const s = String(n ?? '');
    if (!s.startsWith(prefix)) continue;
    const tail = s.slice(prefix.length);
    if (!/^\d+$/.test(tail)) continue; // `UAT-BSV-JC-D`, `CI-JC-2026-01` — not ours
    max = Math.max(max, parseInt(tail, 10));
  }
  return `${prefix}${String(max + 1).padStart(4, '0')}`;
}

// Minting is read-then-write — read the highest number, the caller INSERTs the
// next — so two transactions minting on one prefix at once both read the same
// highest and the second INSERT dies on the unique index. That was live on
// motionci.in from 2026-09-05: `grns_grn_number_key … (CI-GRN-0105) already
// exists` — a double-clicked Create GRN (one user, the same second).
//
// So every minter first takes a transaction-scoped advisory lock on its prefix,
// through the CALLER'S transaction client. A second minter on the same prefix
// waits there until the first commits, then reads the number it wrote. A
// rollback releases the lock too, and its number was never written, so the
// next minter reuses it — no gaps. Different prefixes never wait on each other.
//
// Class id 764002 keeps these keys apart from the board-hold lock (764001,
// material id). Transaction-scoped, so it is safe on Supavisor's transaction
// pooler, where a session lock would outlive the transaction on a shared
// backend. Taken through the POOL it would be released as soon as that one
// statement ended — which is why every minter must be handed the `oc` of the
// transaction that does the INSERT (doc-number-lock.test.js holds them to it).
//
// The lock is held to COMMIT, so it joins the transaction's row locks, and two
// transactions that take the same two locks in opposite orders deadlock (40P01,
// one of them fails). What rules that out is ONE order per prefix family. Where
// routes that mint first met routes that lock the same rows first — CI-GRN-,
// CI-PR-, CI-CH-, CI-FG-, CI-BOX- (the pre-ship review of 2026-09-18 traced each
// pair) — the prefix comes FIRST: the row-first routes call lockDocNumbers() at
// the top of their transaction (doc-number-lock-order.test.js pins them; the
// minter's own lock is then a no-op re-entry), and several prefixes go in
// FG_MOVE_PREFIXES order. Families whose minters all lock their rows first
// (CI-JC-, CI-GANG-JC-, CI-GANG-, CI-MRG-) keep that order. A new minter joins
// its family's order; mixing the two within a family is what deadlocks.
//
// The lock does NOT stop a double-submit: the second copy waits here, then
// mints the next number and saves a second record. That is lib/writeOnce.js,
// in the client, joining an identical write to the one already on the wire.
export async function lockDocNumber(prefix, oc) {
  await oc('SELECT pg_advisory_xact_lock(764002, hashtext($1))', [prefix]);
}
export async function lockDocNumbers(prefixes, oc) {
  for (const prefix of prefixes) await lockDocNumber(prefix, oc);
}
// Challan, then FG stock reference, then box — the order applyFgMove has always
// minted them in (dispatch before leftover; boxLeftoverFromFg: FG before BOX).
export const FG_MOVE_PREFIXES = Object.freeze(['CI-CH-', 'CI-FG-', 'CI-BOX-']);

export async function nextNumber(prefix, table, column, oc) {
  await lockDocNumber(prefix, oc);
  // left()/substr() rather than a regex built around the prefix: prefixes are
  // code constants today, but a literal comparison can never be derailed by a
  // metacharacter creeping into one. For a digit-only tail after a fixed-width
  // prefix, longest-then-lexicographic IS numeric order, so this needs no cast
  // and cannot overflow on a stray long number.
  //
  // substr(), never `substring(x from $n)`: with a bound parameter Postgres
  // resolves that spelling to the REGEX overload, so the offset is read as a
  // pattern, the tail comes back NULL and the WHERE silently matches nothing.
  const row = await oc(
    `SELECT ${column} AS n FROM ${table}
      WHERE left(${column}, length($1)) = $1
        AND substr(${column}, length($1) + 1) ~ '^[0-9]+$'
      ORDER BY length(${column}) DESC, ${column} DESC LIMIT 1`,
    [prefix]);
  return nextNumberFrom(prefix, row?.n ? [row.n] : []);
}

// ── Shade-card expiry engine ─────────────────────────────────────────────────
// A shade card is obsolete 365 days after its creation date: colour standards
// fade and drift, so Planning and Invoicing must warn before it is used again.
// Returns { [product_id]: { code, title, creation_date, approval_date,
//                           age_days, expired } } for every product that has an
// active shade card with a creation date on record.
export const SHADE_CARD_LIFE_DAYS = 365;
export async function shadeCardsFor(productIds, qf = q) {
  const ids = [...new Set((productIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return {};
  // Source of truth: the Shade Card Management module. The newest live card per
  // product wins; status/revision ride along so Planning and Invoicing can show
  // the live approval state, not just the age.
  const rows = await qf(`
    SELECT DISTINCT ON (product_id) product_id, sc_number AS code, title,
           creation_date, approval_received_date AS approval_date,
           status, revision_no, approval_method, id AS shade_card_id
    FROM shade_cards
    WHERE active=1 AND product_id = ANY($1)
      AND status NOT IN ('superseded','archived')
    ORDER BY product_id, id DESC`, [ids]);
  // Fallback: the Shade Card Number + Date captured on the Carton Product
  // Master itself. A managed card (above) wins, so the two sources never
  // fight — master rows are folded in first and a shade_cards row for the
  // same product overwrites it.
  const masters = await qf(`
    SELECT id AS product_id, shade_card_number AS code, shade_card_date AS creation_date
    FROM products
    WHERE id = ANY($1) AND shade_card_date IS NOT NULL AND shade_card_date <> ''`, [ids]);
  const out = {};
  for (const t of [...masters.map(m => ({ ...m, source: 'master' })), ...rows]) {
    const created = Date.parse(t.creation_date);
    const age_days = Number.isFinite(created) ? Math.floor((Date.now() - created) / 86400000) : null;
    if (t.source === 'master' && age_days == null) continue;
    out[t.product_id] = { ...t, age_days, expired: age_days != null && age_days >= SHADE_CARD_LIFE_DAYS };
  }
  return out;
}

// The 3-point readiness gate for job card creation. ONE place, no bypasses.
// Material is checked in PARENT sheets — board stock is bought and stored as
// parent sheets; the child requirement converts through the cut fit.
// A shortage with a PR/PO already raised is a SOFT gate (material_pending):
// the job may proceed with a board-pending alarm; the physical stop stays at
// cutting start, where consumeFifo refuses to issue sheets that don't exist.
// A line's effective product spec = master product merged with its job-only
// override (the "save for this job" branch of the master-update philosophy).
export function effectiveProduct(product, line) {
  const ov = line?.spec_override;
  if (!ov) return product;
  const o = typeof ov === 'string' ? JSON.parse(ov) : ov;
  return { ...product, ...o };
}

// Does this request change any member's cut AS reDeriveMemberSheets reads it?
// `patch` is the request's own proposed field set (only board_material_id,
// child_l, child_w, parent_l, parent_w and ups count — every other key, a
// coating, a colour, an identity field, is ignored here even if present).
// `masters` maps product_id → the product row, read ONCE before any write in
// the request: /shared and /board write every member's spec_override (and,
// with update_master, the product master itself) in one pass, and with
// update_master a second order of the SAME product sees the FIRST member's
// just-written master mid-loop — so a per-line before/after taken inside that
// loop would already be reading the after. This has to run before all of it.
//
// A CO-PRINTED run (gang.kind !== 'merge' && gang.layout_mode === 'shared')
// reads its child from the OVERRIDE alone, never the master — sharedLayoutState
// (routes/gangs.js, ~179) only ever looks at spec_override, because a
// master's child size describes some OTHER product's own sheet, never this
// layout's. The EFFECTIVE (override-over-master) child that round 2's
// cutPlanInputs compared is the wrong value to diff: a layout still pending —
// no override, the master's own size showing through as "effective" — read a
// patch that happened to match that master value as unchanged, and the
// re-derive that would have settled the layout never ran. So for a co-printed
// run, child_l/child_w compare against the override alone (undefined → '',
// same as unset); parent_l/parent_w are skipped entirely — a co-printed run's
// lock and re-derive both measure the shared board's own sheet and never read
// a parent on file, so a parent in the patch changes nothing for one. Every
// other case (a separate-layout gang, a merge, board_material_id and ups even
// on a co-printed run) compares the ordinary EFFECTIVE value.
//
// A request that changes none of these must not call reDeriveMemberSheets:
// it clears the member's board mix — a saved draft's included — and sweeps
// its banked strip, so a no-op save costing the planner their mix is the
// failure mode this exists to close off, on both sides of the miss it
// replaces (round 2 caught the PLANNED-line case and re-broke the co-printed
// one; this is meant to catch both).
export function requestChangesCut({ gang, lines, masters, patch }) {
  const CUT_FIELDS = ['board_material_id', 'child_l', 'child_w', 'parent_l', 'parent_w', 'ups'];
  const norm = v => {
    if (v == null || v === '') return '';
    const n = +v;
    return Number.isFinite(n) ? String(n) : String(v);
  };
  const coPrinted = gang?.kind !== 'merge' && gang?.layout_mode === 'shared';
  for (const line of (lines || [])) {
    const master = masters?.get(line.product_id);
    const ov = line?.spec_override
      ? (typeof line.spec_override === 'string' ? JSON.parse(line.spec_override) : line.spec_override)
      : {};
    const eff = effectiveProduct(master, line) || {};
    for (const k of CUT_FIELDS) {
      if (!(patch && k in patch)) continue;
      if (coPrinted && (k === 'parent_l' || k === 'parent_w')) continue;   // never read on a co-printed run
      const current = coPrinted && (k === 'child_l' || k === 'child_w') ? ov[k] : eff[k];
      if (norm(patch[k]) !== norm(current)) return true;
    }
  }
  return false;
}

// Batch loader for readiness() over many lines. readiness() needs six lookups
// per line; done one line at a time that is 6N queries, which on a remote DB
// makes the planning queue's latency grow linearly with the queue. This resolves
// the same data for every line in a fixed 7 queries and hands readiness() a
// cache. Single-line callers pass no context and keep the simple path.
export async function readinessBatch(lines, oc = one, qc = q) {
  const ctx = {
    products: new Map(), materials: new Map(), available: new Map(),
    tools: new Map(), shade: new Map(), incoming: new Map(), fg: new Map(),
    mix: new Map(), holds: new Map(), prAlloc: new Map(), plates: new Map(),
  };
  const productIds = [...new Set(lines.map(l => l.product_id).filter(x => x != null))];
  if (!productIds.length) return ctx;

  // Wave 1: masters, so spec overrides can resolve the effective board and tool.
  for (const p of await qc('SELECT * FROM products WHERE id = ANY($1)', [productIds])) {
    ctx.products.set(p.id, p);
  }
  const effective = lines.map(l => effectiveProduct(ctx.products.get(l.product_id), l));
  const materialIds = [...new Set(effective.map(p => p?.board_material_id).filter(x => x != null))];
  const toolIds = [...new Set(effective.map(p => p?.tool_id).filter(x => x != null))];

  // Wave 1.5: the mix, before wave 2 — a substitute board's stock is never
  // fetched unless its material id joins materialIds here.
  const lineIds = lines.map(l => l.id).filter(x => x != null);
  if (lineIds.length) {
    const plateRows = await qc(`SELECT tr.order_line_id,
        COUNT(prc.id)::int AS required,
        COUNT(prc.id) FILTER (WHERE prc.status IN
          ('verified_existing','available','reserved','issued'))::int AS ready
      FROM tooling_requests tr JOIN plate_request_components prc ON prc.tooling_request_id=tr.id
      WHERE tr.family='plate' AND tr.order_line_id=ANY($1::int[]) AND prc.status<>'cancelled'
      GROUP BY tr.order_line_id`, [lineIds]);
    for (const row of plateRows) ctx.plates.set(row.order_line_id, row);
  }
  const mixAll = lineIds.length
    ? await qc(`SELECT * FROM job_board_mix WHERE order_line_id = ANY($1) AND phase='plan'
                ORDER BY (role='planned') DESC, id`, [lineIds])
    : [];
  for (const r of mixAll) {
    if (!ctx.mix.has(r.order_line_id)) ctx.mix.set(r.order_line_id, []);
    ctx.mix.get(r.order_line_id).push(r);
  }
  for (const r of mixAll) if (!materialIds.includes(r.material_id)) materialIds.push(r.material_id);

  // Wave 2: everything keyed off those ids, in parallel.
  const [materials, batches, tools, shades, incoming, fg] = await Promise.all([
    qc('SELECT * FROM materials WHERE id = ANY($1)', [materialIds]),
    qc(`SELECT material_id, COALESCE(SUM(qty),0) AS q FROM stock_batches
        WHERE material_id = ANY($1) AND status='available' GROUP BY material_id`, [materialIds]),
    qc(`SELECT * FROM tools WHERE product_id = ANY($1) OR id = ANY($2) ORDER BY id`,
      [productIds, toolIds]),
    // One row per product: the same "latest active card" the per-line query took.
    qc(`SELECT DISTINCT ON (product_id) product_id, sc_number, status, revision_no, creation_date
        FROM shade_cards
        WHERE product_id = ANY($1) AND active=1 AND status NOT IN ('superseded','archived')
        ORDER BY product_id, id DESC`, [productIds]),
    qc(`SELECT m.id AS material_id,
               COALESCE(r.qty,0)::int + COALESCE(po.qty,0)::int AS qty
        FROM unnest($1::int[]) AS m(id)
        LEFT JOIN (SELECT material_id, SUM(qty) AS qty FROM requisitions
                   WHERE material_id = ANY($1) AND status IN ('pending','approved')
                   GROUP BY material_id) r ON r.material_id = m.id
        LEFT JOIN (SELECT pl.material_id, SUM(GREATEST(0, pl.qty - COALESCE(pl.received_qty,0))) AS qty
                   FROM po_lines pl JOIN purchase_orders po ON po.id=pl.purchase_order_id
                   WHERE pl.material_id = ANY($1) AND po.status IN ('open','partially_received')
                     AND NOT pl.closed_short
                   GROUP BY pl.material_id) po ON po.material_id = m.id`, [materialIds]),
    qc(`SELECT p.id AS product_id,
               COALESCE(SUM(fl.qty - fl.consumed_qty),0)::int AS qty
        FROM products p
        LEFT JOIN products fp ON ${fgMatchPredicate()}
        LEFT JOIN fg_lots fl ON fl.product_id = fp.id
             AND fl.status='verified' AND COALESCE(fl.retired,0)=0
             AND (fl.qty - fl.consumed_qty) > 0
        WHERE p.id = ANY($1)
        GROUP BY p.id`, [productIds]),
  ]);
  // Board already EARMARKED for a named job — every active stock hold on these
  // boards, with the job that holds it. Stock a planner tied to another job (or
  // that procurement's Cover action tied to the job that bought it) is not
  // available to this one; counting it would tell every job on the board that
  // one delivery covered them all. Only the LIST views resolve holds this way
  // (they alone pass a ctx) — the job-card release gate keeps reading raw
  // stock, so no card that releases today starts refusing.
  const holdRows = materialIds.length
    ? await qc(`SELECT a.material_id, a.order_line_id, a.qty, a.source, ol.gang_run_id
                FROM board_allocations a
                LEFT JOIN order_lines ol ON ol.id = a.order_line_id
                WHERE a.material_id = ANY($1) AND a.status='active'`, [materialIds])
    : [];
  for (const h of holdRows) {
    // Stock holds feed claimableQty as before; the requisition mirrors ride
    // alongside so a fresh_pr line can read its OWN incoming (not the board's).
    const bucket = h.source === 'stock' ? ctx.holds : ctx.prAlloc;
    if (!bucket.has(h.material_id)) bucket.set(h.material_id, []);
    bucket.get(h.material_id).push(h);
  }
  for (const m of materials) ctx.materials.set(m.id, m);
  for (const b of batches) ctx.available.set(b.material_id, b.q);
  for (const t of tools) {
    if (t.product_id != null) {
      if (!ctx.tools.has(t.product_id)) ctx.tools.set(t.product_id, []);
      ctx.tools.get(t.product_id).push(t);
    }
    ctx.tools.set(`id:${t.id}`, t);
  }
  for (const s of shades) ctx.shade.set(s.product_id, s);
  for (const i of incoming) ctx.incoming.set(i.material_id, i.qty);
  for (const f of fg) ctx.fg.set(f.product_id, f.qty);
  return ctx;
}

// FG available for a line, served from a readinessBatch context.
export function fgAvailableFromCtx(line, ctx) {
  return ctx.fg.get(line.product_id) ?? 0;
}

// Whose hold is this? Its own line's, or a gang sibling's — a run buys and cuts
// as one pile, and its holds are written per MEMBER because the run card itself
// carries no order line. ONE spelling of ownership: claimableQty subtracts every
// hold this rejects and ownHoldQty adds every hold it accepts, so the two split
// a single set and cannot draw the boundary differently.
export const ownsHold = line => h => h.order_line_id === line?.id
  || (line?.gang_run_id != null && h.gang_run_id === line.gang_run_id);

// What of a board's stock this job may actually claim: everything on the shelf
// except what is earmarked for OTHER jobs. A hold belonging to this line — or
// to a sibling of its gang, since a run buys and cuts as one — is its own and
// never subtracts. Pure, and the reason one delivery can no longer mark every
// job on that board as covered.
export function claimableQty({ available, holds = [], line }) {
  const mine = ownsHold(line);
  const others = holds.filter(h => !mine(h)).reduce((s, h) => s + Number(h.qty || 0), 0);
  return Math.max(0, Number(available || 0) - others);
}

// The other side of that partition: the parent sheets FROZEN for this job. Pass
// the holds of every board it sits on and a mixed job reports its whole freeze
// rather than one board's share. Uncapped by design — this reports what the
// freeze reserves, not what the job could use, so it stays readable as a plain
// fact next to the requirement it is meant to be compared against.
export function ownHoldQty({ holds = [], line } = {}) {
  return holds.filter(ownsHold(line)).reduce((s, h) => s + Number(h.qty || 0), 0);
}

// THE SHEET-UNIT CHECK FOR A JOB CARD THAT EXISTS — the one function card
// mint, finalise, cutting start (the store issue) and the card's own GET all
// ask, so the gate and the printed banner can never judge by different rules.
//
// It re-measures the card against the LIVE master and board, never the stored
// plan: CI-JC-0991's card carried "1 cut" and 2,725 parent sheets because the
// plan was locked while SW-066 had no child size — every stored figure agreed
// with every other, and only a fresh measurement disagrees. Checks:
//   • the cut count can be worked out at all (both sizes on file)
//   • the card's children_per_parent is the cut the board gives today
//   • a single job's locked parent figure still matches its print sheets
//   • the card's parent sheets × cuts covers the print sheets and is not over
//     by more than the over-issue alarm's own free band (15%), unless the
//     excess is a recorded decision (an answered over-issue alarm, an issued
//     extra-sheet request, a run issue override)
//   • the area cross-check (sheet-units.js), independent of childFit
// Parent-sheet counts are judged only until cutting completes: from then on
// sheets_issued is the parents actually cut (production.js cutting variance),
// a fact rather than a plan. The cut count and the area are judged always.
//
// Not judged (returns null): a card split off a run after die cutting and a
// carton's pasting card — both count CARTONS in sheets_issued — and any card
// with no cutting stage. A board mix is judged by its rows' own cuts.
export async function cardSheetUnits(jcId, qc = q, oc = one) {
  const jc = await oc('SELECT * FROM job_cards WHERE id=$1', [jcId]);
  if (!jc || jc.parent_job_card_id || jc.is_assembly) return null;
  const cutting = await oc(
    `SELECT status FROM job_stages WHERE job_card_id=$1 AND stage='cutting' ORDER BY seq LIMIT 1`, [jc.id]);
  if (!cutting) return null;
  const cutDone = cutting.status === 'completed';
  const lines = jc.order_line_id
    ? [await oc('SELECT * FROM order_lines WHERE id=$1', [jc.order_line_id])].filter(Boolean)
    : jc.gang_run_id ? await qc('SELECT * FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jc.gang_run_id]) : [];
  if (!lines.length) return null;
  const gang = jc.gang_run_id ? await oc('SELECT * FROM gang_runs WHERE id=$1', [jc.gang_run_id]) : null;
  const ids = lines.map(l => l.id);
  const effs = [];
  for (const l of lines) {
    const m = await oc('SELECT * FROM products WHERE id=$1', [l.product_id]);
    effs.push(m ? effectiveProduct(m, l) : null);
  }
  if (effs.some(e => !e)) return null;
  const ref = `${jc.jc_number} (${effs[0].code || effs[0].name}${lines.length > 1 ? ` +${lines.length - 1}` : ''})`;
  const childSheets = lines.reduce((s, l) => s + (Number(l.sheets_required) || 0), 0);

  // Recorded decisions that may lift the card above its exact figure.
  const decided = await oc(`
    SELECT (EXISTS (SELECT 1 FROM audit_log WHERE action='over_issue_confirmed'
                      AND ((entity='job_card' AND entity_id=$1)
                        OR (entity='order_line' AND entity_id = ANY($2::int[]))
                        OR (entity='gang_run' AND entity_id=$3)))
         OR EXISTS (SELECT 1 FROM extra_sheet_requests WHERE job_card_id=$1 AND status='issued')) AS yes`,
    [jc.id, ids, jc.gang_run_id ?? -1]);
  const override = gang?.issue_parent_sheets != null;
  const allowanceFor = expected => (decided?.yes || override)
    ? Number.MAX_SAFE_INTEGER
    : Math.floor(Math.max(0, expected) * OVER_ISSUE_CONFIRM_PCT / 100);

  // A board mix: each row cuts at its own chosen count, so the rows together
  // must cover the print sheets. Issued rows are the truth once confirmed.
  let rows = [];
  for (const id of ids) rows.push(...await mixFor(id, 'issued', qc));
  if (!rows.length) for (const id of ids) rows.push(...await mixFor(id, 'plan', qc));
  if (rows.length) {
    const problems = [];
    const covers = rows.reduce((s, r) => s + Number(r.sheets || 0) * Math.max(0, Number(r.ups) || 0), 0);
    if (!cutDone && childSheets > 0 && covers + 1e-6 < childSheets) {
      problems.push({ code: 'mix_short',
        text: `the board mix cuts ${Math.round(covers).toLocaleString('en-IN')} print sheets for a job that needs ${childSheets.toLocaleString('en-IN')}` });
    }
    return { ok: !problems.length, problems, ref, mix: true, cut_done: cutDone,
      message: problems.length ? `UNIT MISMATCH — ${ref}: ${problems.map(x => x.text).join('; ')}` : null };
  }

  const board = await oc('SELECT * FROM materials WHERE id=$1', [effs[0].board_material_id]);
  const coPrinted = gang && gang.kind !== 'merge' && gang.layout_mode === 'shared';
  let parent, child;
  if (coPrinted) {
    const ov = lines[0].spec_override
      ? (typeof lines[0].spec_override === 'string' ? JSON.parse(lines[0].spec_override) : lines[0].spec_override) : {};
    parent = board || {};
    child = { child_l: ov.child_l, child_w: ov.child_w };
  } else {
    parent = cuttingParent(effs[0], board);
    child = effs[0];
  }
  const liveFit = childFit(parent, child);
  const extra = [];

  // A separate-layout gang imposes each member on its own: the card's single
  // cut describes the lead, so the members are judged one by one on their
  // own stored figures, and the card against their sum.
  const separate = gang && gang.kind !== 'merge' && !coPrinted && lines.length > 1;
  if (separate) {
    let expectedSum = 0;
    for (let i = 0; i < lines.length; i++) {
      const b = await oc('SELECT * FROM materials WHERE id=$1', [effs[i].board_material_id]);
      const pr = cuttingParent(effs[i], b);
      const f = childFit(pr, effs[i]);
      const c = Number(lines[i].sheets_required) || 0;
      const v = sheetUnitsVerdict({ childSheets: c, parentSheets: cutDone || override ? null : lines[i].parent_sheets_required,
        cpp: f.sized ? f.count : 1, liveFit: f, parent: pr, child: effs[i] });
      for (const pb of v.problems) extra.push({ ...pb, text: `line ${lines[i].id} (${effs[i].code || effs[i].name}): ${pb.text}` });
      if (f.sized && c > 0) expectedSum += Math.ceil(c / f.count);
    }
    const v = sheetUnitsVerdict({ childSheets: 1, parentSheets: null, cpp: jc.children_per_parent,
      liveFit, parent, child });
    const problems = [...v.problems.filter(pb => pb.code !== 'area_high' && pb.code !== 'area_low'), ...extra];
    if (!cutDone && expectedSum > 0) {
      const issued = Number(jc.sheets_issued) || 0;
      if (issued < expectedSum) problems.push({ code: 'parents_short',
        text: `${issued.toLocaleString('en-IN')} parent sheets on the card, short of the ${expectedSum.toLocaleString('en-IN')} its members need` });
      else if (issued > expectedSum + allowanceFor(expectedSum)) problems.push({ code: 'parents_over',
        text: `${issued.toLocaleString('en-IN')} parent sheets on the card for members that need ${expectedSum.toLocaleString('en-IN')}` });
    }
    return { ok: !problems.length, problems, ref, cut_done: cutDone, live_cpp: liveFit.sized ? liveFit.count : null,
      message: problems.length ? `UNIT MISMATCH — ${ref}: ${problems.map(x => x.text).join('; ')}` : null };
  }

  // One pile: a single job, a combined run, or a co-printed run.
  const expected = liveFit.sized && childSheets > 0 ? Math.ceil(childSheets / liveFit.count) : null;
  if (!jc.gang_run_id && !cutDone && liveFit.sized) {
    const stored = lines[0].parent_sheets_required;
    if (stored != null && expected != null && Number(stored) !== expected) {
      extra.push({ code: 'plan_stale',
        text: `the locked plan says ${Number(stored).toLocaleString('en-IN')} parent sheets, but ${childSheets.toLocaleString('en-IN')} print sheets at ${liveFit.count} cuts per parent need ${expected.toLocaleString('en-IN')}` });
    }
  }
  const v = sheetUnitsVerdict({
    ref, childSheets, parentSheets: cutDone ? null : jc.sheets_issued, cpp: jc.children_per_parent,
    liveFit, parent, child, allowance: allowanceFor(expected ?? 0),
  });
  const problems = [...extra, ...v.problems];
  return { ok: !problems.length, problems, ref, cut_done: cutDone,
    live_cpp: liveFit.sized ? liveFit.count : null, expected_parents: expected, area_ratio: v.area_ratio,
    message: problems.length ? `UNIT MISMATCH — ${ref}: ${problems.map(x => x.text).join('; ')}` : null };
}

// Refuse when cardSheetUnits says the card does not add up. `advice` names the
// next move for whoever is at the screen.
export async function assertCardSheetUnits(jcId, qc, oc, advice) {
  const v = await cardSheetUnits(jcId, qc, oc);
  if (!v || v.ok) return v;
  throw Object.assign(new Error(`${v.message}. ${advice}`),
    { status: 409, body: { code: SHEET_UNITS, sheet_units: v } });
}

export async function readiness(line, oc = one, ctx = null) {
  const master = ctx
    ? ctx.products.get(line.product_id)
    : await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
  const product = effectiveProduct(master, line);
  const board = ctx
    ? (ctx.materials.get(product.board_material_id) ?? null)
    : await oc('SELECT * FROM materials WHERE id=$1', [product.board_material_id]);
  // cuttingParent, not effectiveParent: this fit becomes the card's stored
  // children_per_parent, and the cutting completion divides the operator's
  // child count by it to decide how many parents were consumed. A declared
  // parent the board cannot yield makes that division wrong by exactly the
  // ratio of the two fits — see cuttingParent's note and CI-JC-0050.
  const parent = cuttingParent(product, board);
  const needed = line.sheets_required ?? sheetsRequired(product, netProduceQty(line), line.wastage_sheets);
  const fit = childFit(parent, product);
  const parentNeeded = line.parent_sheets_required ?? parentSheetsRequired(needed, fit.count);
  // In a list view (ctx) this is what the job can CLAIM — shelf stock less
  // what is held for other jobs. Single-line callers (the release gate, the
  // engine's own context) keep reading raw shelf stock, unchanged.
  const availableOf = mid => (ctx
    ? claimableQty({ available: ctx.available.get(mid) ?? 0, holds: ctx.holds.get(mid) ?? [], line })
    : null);
  const available = ctx
    ? availableOf(product.board_material_id)
    : await availableQty(product.board_material_id, oc);
  // Tooling: every physical tool linked to this product (the die also links
  // via products.tool_id). Hard/soft semantics live in tooling-gate.js.
  let toolList;
  if (ctx) {
    const byProduct = ctx.tools.get(line.product_id) ?? [];
    const byId = product.tool_id != null ? ctx.tools.get(`id:${product.tool_id}`) : null;
    // Same set the OR-predicate returned, deduped and in id order.
    const merged = byId && !byProduct.some(t => t.id === byId.id) ? [...byProduct, byId] : byProduct;
    toolList = [...merged].sort((a, b) => a.id - b.id);
  } else {
    const toolsRow = await oc(`
      SELECT COALESCE(json_agg(t ORDER BY t.id), '[]'::json) AS list
      FROM tools t WHERE t.product_id = $1 OR t.id = $2`,
      [line.product_id, product.tool_id ?? -1]);
    toolList = toolsRow.list;
  }
  const detail = toolingDetail(product, toolList);
  // The Plate Set shows on the Tooling chip and cannot hold a line back. It is
  // `hard: false`, which now means exactly what it reads as: toolingGateOk()
  // ignores a soft family's status entirely. That was NOT true when the plate
  // set was first folded in — the gate failed a soft family on 'not_ready' too,
  // so an unready plate set quietly stopped orders.js promoting a line planned →
  // ready with nothing on screen explaining it, and the whole module had to be
  // detached (9aedf20). Softening the gate is what let it come back.
  const plateState = ctx
    ? (ctx.plates.get(line.id) ?? null)
    : await oc(`SELECT COUNT(prc.id)::int AS required,
          COUNT(prc.id) FILTER (WHERE prc.status IN
            ('verified_existing','available','reserved','issued'))::int AS ready
        FROM tooling_requests tr JOIN plate_request_components prc ON prc.tooling_request_id=tr.id
        WHERE tr.family='plate' AND tr.order_line_id=$1 AND prc.status<>'cancelled'
        HAVING COUNT(prc.id)>0`, [line.id]);
  if (plateState) {
    const plate = detail.find(row => row.family === 'plate');
    const ready = Number(plateState.ready) === Number(plateState.required);
    const next = {
      family: 'plate', label: 'Plate Set', hard: false,
      status: ready ? 'ready' : 'not_ready', tool_id: null,
      code: `${plateState.ready}/${plateState.required}`, zone: ready ? 'available' : 'preparation',
      condition: `${plateState.ready} of ${plateState.required} plates ready`,
    };
    if (plate) Object.assign(plate, next); else detail.push(next);
  }
  // Shade card: lives in the Shade Card Management module now, not the Tooling
  // Hub. Folded into the detail with the same soft semantics so the Tooling
  // chip keeps showing it: registered but rejected/expired blocks softly;
  // untracked informs; approved (or in-flight) reads ready enough for the
  // job-card gate — the real production stop happens at printing start.
  const shade = ctx
    ? (ctx.shade.get(line.product_id) ?? null)
    : await oc(`
    SELECT sc_number, status, revision_no, creation_date FROM shade_cards
    WHERE product_id=$1 AND active=1 AND status NOT IN ('superseded','archived')
    ORDER BY id DESC LIMIT 1`, [line.product_id]);
  // One rule: approved and in date. The old list named statuses that no longer
  // exist, so under the four-status vocabulary a draft or sent card matched
  // nothing and read as READY — a card the customer has never approved,
  // reported as good to go.
  const shadeBad = shade && (shade.status !== 'approved'
    || (Date.parse(shade.creation_date) && (Date.now() - Date.parse(shade.creation_date)) / 86400000 >= SHADE_CARD_LIFE_DAYS));
  detail.push({
    family: 'shade_card', label: 'Shade Card', hard: false,
    status: !shade ? 'missing' : shadeBad ? 'not_ready' : 'ready',
    tool_id: null, code: shade?.sc_number ?? null, zone: shade?.status ?? null,
    condition: shade ? `Rev ${shade.revision_no}` : null,
  });
  const dieDetail = detail.find(x => x.family === 'die');
  // Incoming supply for this board: open PRs plus undelivered PO balance.
  const incoming = ctx
    ? { qty: ctx.incoming.get(product.board_material_id) ?? 0 }
    : await oc(`
    SELECT COALESCE((SELECT SUM(qty) FROM requisitions
                     WHERE material_id=$1 AND status IN ('pending','approved')),0)::int
         + COALESCE((SELECT SUM(GREATEST(0, pl.qty - COALESCE(pl.received_qty,0)))
                     FROM po_lines pl JOIN purchase_orders po ON po.id=pl.purchase_order_id
                     WHERE pl.material_id=$1 AND po.status IN ('open','partially_received')
                       AND NOT pl.closed_short),0)::int AS qty`,
    [product.board_material_id]);
  // Multi-board: when the line carries a mix, its requirement is met by the mix
  // rows rather than by this one board. Balanced is not enough — every row's own
  // board must still hold the sheets, or the gate would open on a plan whose
  // substitute stock has since been eaten by another job.
  const mix = ctx
    ? (ctx.mix.get(line.id) ?? [])
    : await oc(`SELECT COALESCE(json_agg(x ORDER BY x.id), '[]'::json) AS list
                FROM job_board_mix x WHERE x.order_line_id=$1 AND x.phase='plan'`,
        [line.id]).then(r => r.list);
  const bal = mixBalance({ required: parentNeeded, rows: mix });
  let mixStocked = true;
  // Also tracks whether a board OTHER than the planned one is the short one.
  // Deliberately does NOT `break` on the first short row: mixFor/this query both
  // sort the planned-board row first (role='planned' DESC), so breaking early
  // would blind `substituteShort` to a later substitute's shortfall every time
  // the planned board's own row happens to be short too.
  let substituteShort = false;
  // How many parent sheets the mix is ACTUALLY missing, summed across its rows.
  //
  // The queue used to derive its shortfall as parent_needed - available_sheets,
  // which reads the PLANNED board alone. Under a mix that is the wrong board to
  // ask: live line 128 showed '−200' (900 needed, 700 on the planned board)
  // while the real hole was 700 sheets on a substitute that had been emptied to
  // zero. Same direction, wrong size, pointing at the wrong board.
  let mixShort = 0;
  if (bal.active) {
    for (const r of mix) {
      const have = ctx
        ? availableOf(r.material_id)
        : await availableQty(r.material_id, oc);
      if (have < r.sheets) {
        mixStocked = false;
        mixShort += Number(r.sheets) - Number(have);
        if (r.material_id !== product.board_material_id) substituteShort = true;
      }
    }
    // An UNBALANCED mix is short by whatever it never allocated, on top of any
    // row whose board cannot cover it — otherwise a half-built mix reports zero
    // missing sheets purely because each row it does have is in stock.
    if (bal.balance > 0) mixShort += bal.balance;
  }
  // A fresh_pr plan refuses the shelf: the stock available TO THIS LINE is
  // only what is HELD for it (or its run), and its incoming supply is only its
  // OWN PR mirror — never the board-wide figures. Every consumer downstream
  // (queue chips, KPI short, card-mint gate, raise-pr shortage) re-derives
  // from available_sheets/incoming_sheets, so redefining them here keeps all
  // of them on one spelling. A mixed plan books shelf boards by definition,
  // so the mix branch ignores the flag.
  let effAvailable = available;
  let effIncoming = incoming.qty;
  if (line.stock_booking === 'fresh_pr' && !bal.active) {
    const mid = product.board_material_id;
    const mine = h => h.order_line_id === line.id
      || (line.gang_run_id != null && h.gang_run_id === line.gang_run_id);
    if (ctx) {
      effAvailable = (ctx.holds.get(mid) ?? []).filter(mine).reduce((s, h) => s + Number(h.qty || 0), 0);
      effIncoming = (ctx.prAlloc.get(mid) ?? []).filter(mine).reduce((s, h) => s + Number(h.qty || 0), 0);
    } else {
      const own = await oc(`
        SELECT COALESCE(SUM(a.qty) FILTER (WHERE a.source='stock'), 0)::float    AS held,
               COALESCE(SUM(a.qty) FILTER (WHERE a.source='requisition'), 0)::float AS incoming
        FROM board_allocations a
        LEFT JOIN order_lines mol ON mol.id = a.order_line_id
        WHERE a.material_id=$1 AND a.status='active'
          AND (a.order_line_id=$2 OR ($3::int IS NOT NULL AND mol.gang_run_id=$3))`,
        [mid, line.id, line.gang_run_id ?? null]);
      effAvailable = Number(own.held || 0);
      effIncoming = Number(own.incoming || 0);
    }
  }
  const materialOk = bal.active ? (bal.sufficient && mixStocked) : effAvailable >= parentNeeded;
  // `incoming` above is scoped to the PLANNED board only (see its own comment).
  // Two mix states make reusing it blindly misleading: an UNBALANCED mix is a
  // planning gap — the rows do not sum to the requirement — and no incoming
  // board closes that by itself; it needs a planner to allocate the rest (see
  // createJobCardForLine's "allocate the remaining N" message). A BALANCED mix
  // short on a SUBSTITUTE board is not fixed by the planned board's PR either —
  // crediting it would tell the planner supply is coming when nothing addresses
  // the board actually missing. Only a shortfall confined to the planned
  // board's own row inherits the pre-mix meaning of "pending".
  const materialPending = bal.active
    ? (!materialOk && bal.sufficient && !substituteShort && incoming.qty > 0)
    : (!materialOk && effIncoming > 0);
  return {
    artwork: !!line.artwork_locked,
    tooling: toolingGateOk(detail, line.tooling_ok),
    tooling_detail: detail,
    die_number: dieDetail?.code || null,
    die_condition: dieDetail?.condition || null,
    material: materialOk,
    material_pending: materialPending,
    incoming_sheets: effIncoming,
    needed_sheets: needed,                 // child print sheets
    parent_needed: parentNeeded,           // parent sheets to issue
    children_per_parent: fit.count,
    fit_sized: fit.sized,                  // false → the 1 above is a guess (CI-JC-0991)
    parent_size: fit.sized ? `${parent.sheet_l}×${parent.sheet_w}"` : null,
    child_size: fit.sized ? `${product.child_l}×${product.child_w}"` : null,
    cut_waste_pct: fit.waste_pct,
    available_sheets: effAvailable,        // parent sheets available TO THIS LINE
    stock_booking: line.stock_booking || 'book',
    board_material_id: product.board_material_id,
    mix_active: bal.active,
    mix_balance: bal.balance,
    mix_short: bal.active ? mixShort : 0,   // real missing sheets across the mix
    mix_rows: mix.length,
  };
}

// ── Board coverage, one vocabulary ───────────────────────────────────────────
// Planning, Print Planning and the floor all answer the same question about a
// planned job — "is its board sorted?" — so they answer it with ONE three-state
// verdict instead of each page keeping its own pair of booleans:
//
//   covered   the board is HERE and the plan can consume it: warehouse stock,
//             an alternate/mixed board the engine planned onto, or board moved
//             to this job from another. This is readiness()'s material gate,
//             deliberately the same fact the job-card release gate uses — the
//             chip must never disagree with what the ERP will actually allow.
//   on_order  not here yet, but bought: a requisition naming THIS job (or its
//             gang) is open, or converted to a PO that still owes delivery.
//             Planning is done; the board is the only thing missing.
//   short     neither. Nobody has covered it and nobody has ordered it.
//
// Mutually exclusive and ORDERED: covered beats on_order beats short, so a job
// reads covered the moment its stock is real. That ordering is what lets a GRN
// in procurement silently flip a job's chip on the Print Planning triage
// without anyone re-planning anything.
export function boardStateOf({ material, prRaised }) {
  return material ? 'covered' : prRaised ? 'on_order' : 'short';
}

// The plate twin of boardStateOf. Green means the plates are PHYSICALLY IN HAND —
// deliberately the same bar assertPlateReadyForPrinting enforces when the press
// tries to start, so the badge on a planner's screen and the gate on the floor can
// never tell two different stories.
//
// The two troubled states split on WHO HAS TO ACT, exactly as the board's do:
// on_order means somebody has already bought them and the answer is wait; none
// means nobody has, and the answer is act. A job with no plate requirement at all
// is `none` on purpose — it must not look like a job whose plates are on the rack.
const PLATE_IN_HAND = new Set(['verified_existing', 'available', 'reserved', 'issued']);
const PLATE_ON_ORDER = new Set(['approved', 'po_created', 'ordered', 'grn_received']);

export function plateStateOf(components = []) {
  const active = (Array.isArray(components) ? components : [])
    .filter(row => row && row.status !== 'cancelled');
  // NOT TRACKED, not missing. The plant flow no longer raises plate requirements
  // (9aedf20 detached the module from finalisation, printing start and completion),
  // so an empty requirement is the ordinary case for almost every job. Calling that
  // 'none' would put a solid red "No Plates — act" on every card in the plant for a
  // question nobody is currently asking. A requirement that EXISTS and is unmet is
  // still red below; that is a real shortage.
  if (!active.length) return null;
  if (active.every(row => PLATE_IN_HAND.has(row.status))) return 'ready';
  // Anything not in hand and not bought means somebody still has to do something,
  // and that outranks a component merely waiting on a delivery.
  return active.every(row => PLATE_IN_HAND.has(row.status) || PLATE_ON_ORDER.has(row.status))
    ? 'on_order'
    : 'none';
}

// How many of a job's plates are physically on the rack, out of how many it
// owes. The STATE answers "can it print"; this answers "how close is it", which
// is the question whoever is chasing the plates actually has — one missing of
// four and four missing of four are the same colour and completely different
// problems.
//
// `have` uses the SAME PLATE_IN_HAND set the state does, so the count and the
// colour can never tell different stories: the moment have === need the state is
// green, by construction rather than by two rules that have to be kept in step.
//
// Cancelled components leave the denominator as well as the numerator — they are
// not owed. Counting them would leave a fully covered job reading 2/7 for ever.
//
// null, not {have:0,need:0}, when there is no requirement: the twin of
// plateStateOf returning null for the same case. Nothing has been asked, so
// there is nothing to report, and a 0/0 would render as a shortage.
export function plateCountsOf(components = []) {
  const active = (Array.isArray(components) ? components : [])
    .filter(row => row && row.status !== 'cancelled');
  if (!active.length) return null;
  return {
    have: active.filter(row => PLATE_IN_HAND.has(row.status)).length,
    need: active.length,
  };
}

// Stamp `plate_state` onto a page of rows in ONE query. Twin of stampBoardState:
// per-row lookups are what turn a queue into a hundred round trips, and the floor
// queues this feeds are the busiest reads in the app.
export async function stampPlateState(rows, { jobCardIdOf, gangIdOf = () => null, qc = q }) {
  const ids = [...new Set((rows || []).map(jobCardIdOf).filter(id => id != null))];
  if (!ids.length) return rows;
  const components = await qc(
    `SELECT tr.job_card_id, prc.status, prc.component_type, prc.component_label,
            prc.matched_asset_id, prc.proposed_asset_id,
            -- The wear of the plate behind each colour, so the badge every module
            -- already renders can say Fresh or Used without a second round trip.
            ma.use_count AS matched_use_count, ma.condition AS matched_condition,
            pa.use_count AS proposed_use_count, pa.condition AS proposed_condition
       FROM tooling_requests tr
       JOIN plate_request_components prc ON prc.tooling_request_id = tr.id
       LEFT JOIN plate_assets ma ON ma.id = prc.matched_asset_id
       LEFT JOIN plate_assets pa ON pa.id = prc.proposed_asset_id
      WHERE tr.family = 'plate' AND tr.job_card_id = ANY($1::int[])`, [ids]);
  const byJob = new Map();
  for (const row of components) {
    const list = byJob.get(Number(row.job_card_id)) || [];
    list.push(row);
    byJob.set(Number(row.job_card_id), list);
  }
  for (const row of rows) {
    const id = jobCardIdOf(row);
    // No job card means the plate question has not started — requirements are raised
    // when a card is finalised. `null` is "not asked yet" and renders nothing;
    // stamping 'none' here would paint every unplanned line on Planning solid red.
    const parts = id == null ? [] : (byJob.get(Number(id)) || []);
    row.plate_state = id == null ? null : plateStateOf(parts);
    // Rides with the state, from the same components, so a screen can say HOW
    // MANY plates are on the rack without a second round trip.
    row.plate_counts = id == null ? null : plateCountsOf(parts);
    // Fresh or Used, riding along for the same reason: every module that shows a
    // plate badge wants to know whether the job is about to print off plates that
    // have been round the press before, and none of them should ask separately.
    const wear = id == null ? null : plateWearSummary(parts);
    row.plate_wear = wear ? wear.wear : null;
    row.plate_wear_runs = wear ? wear.max_runs : null;
    // A Damaged or Fair plate on a job about to print is the one fact on this
    // badge that is worth interrupting somebody for.
    row.plate_wear_replace = wear ? wear.replace.length : 0;
  }
  // A gang goes on press as ONE job: three members holding their plates and a
  // fourth still waiting is a RUN that cannot run. Members are made to AGREE on
  // the weakest verdict, exactly as the board collapse does.
  const byGang = new Map();
  for (const row of rows) {
    const gang = gangIdOf(row);
    if (gang == null) continue;
    const list = byGang.get(gang) || [];
    list.push(row);
    byGang.set(gang, list);
  }
  for (const group of byGang.values()) {
    const worst = worstPlateState(group.map(row => row.plate_state));
    // The run's count is the LEAST covered member's, for the same reason the
    // state is the weakest: three members holding every plate and a fourth
    // holding none is a run that cannot run, and reporting the best member's
    // 4/4 beside a red badge would read as a contradiction.
    const counts = group.map(row => row.plate_counts).filter(Boolean)
      .sort((a, b) => (a.have - a.need) - (b.have - b.need))[0] || null;
    // Wear collapses the same way, and for the same reason a set is Used the
    // moment one plate in it has run: the gang goes on press as one job, so one
    // member printing off a used plate makes the RUN a used run.
    const wear = group.some(row => row.plate_wear === 'used') ? 'used'
      : group.some(row => row.plate_wear === 'fresh') ? 'fresh' : null;
    const runs = group.map(row => row.plate_wear_runs).filter(n => n != null);
    const replace = group.reduce((sum, row) => sum + (row.plate_wear_replace || 0), 0);
    for (const row of group) {
      row.plate_state = worst; row.plate_counts = counts;
      row.plate_wear = wear;
      row.plate_wear_runs = runs.length ? Math.max(...runs) : null;
      row.plate_wear_replace = replace;
    }
  }
  return rows;
}

// The worst state in a set — a gang goes on press as ONE job, so its weakest
// member decides for the whole run.
// NULL SURVIVES THE COLLAPSE, and that is the whole point of this function.
//
// `null` means "no plate requirement — not asked yet" and renders nothing. It is
// deliberately NOT 'none', which is a real requirement nobody has met and paints
// solid red. stampPlateState takes care to produce it, and this used to throw it
// away: with no case for null the ternary fell through to 'ready', so a gang
// whose members had NO plate requirement collapsed to "Plates OK" — the
// strongest claim in the vocabulary, built from no information at all.
//
// Live: CI-GANG-0009 wore a solid green tick for plates that were never asked
// for, let alone in the warehouse. It was a pale tint before and easy to miss;
// the moment `ready` became a solid fill it was the loudest thing on the row.
//
// So unknowns are dropped, and a set with nothing left stays unknown. A member
// that DOES know still decides for the whole run — one member short stops the
// press for all of them — which is why the filter comes before the ranking and
// not instead of it.
export function worstPlateState(states = []) {
  const known = (Array.isArray(states) ? states : []).filter(Boolean);
  if (!known.length) return null;
  return known.includes('none') ? 'none'
    : known.includes('on_order') ? 'on_order'
    : 'ready';
}

export function worstBoardState(states = []) {
  return states.includes('short') ? 'short'
    : states.includes('on_order') ? 'on_order'
    : 'covered';
}

// What a whole RUN will draw from its one shared pile, batched per gang.
//
// The SUM is right for BOTH kinds of run, and neither is a special case:
//  - a COMBINED run is one product across several sales orders on one pile, so
//    the sheets simply add (CI-MRG-0009: 1,500 + 3,750 = 5,250, which is
//    exactly the parent card's sheets_issued).
//  - a SHARED-layout gang plans by MAX, not SUM — but that run total is then
//    written onto the members by splitProportional() on lock, so summing the
//    members' shares reconstructs the same figure.
// This is the identical roll-up gangs.js's board position shows the planner
// (`totalParent`), so the badge and the Gang Engine cannot disagree.
export async function runBoardNeeds(gangIds = [], qc = q) {
  if (!gangIds.length) return new Map();
  const rows = await qc(`
    SELECT ol.gang_run_id,
           SUM(COALESCE(ol.parent_sheets_required, ol.sheets_required))::int AS need
    FROM order_lines ol
    WHERE ol.gang_run_id = ANY($1)
    GROUP BY ol.gang_run_id`, [gangIds]);
  return new Map(rows.map(r => [r.gang_run_id, Number(r.need) || 0]));
}

// Stamp `board_state` onto a batch of rows that each point at an order line,
// and collapse every gang to its weakest member. ONE implementation, because
// Print Planning, Job Cards and the cutting queue disagreeing about whether a
// job has its board is the exact failure this vocabulary exists to prevent.
//
// `gatesOf(row)` hands back that row's readiness gates — the caller almost
// always has them already for the traffic light, and computing them here would
// double the work on a hundred-card board.
//
// Two rules are baked in and must not be re-derived by a caller:
//  - the verdict reads the readiness `material` gate, NOT a raw
//    stock-vs-requirement flag: readiness is mix-aware and blind to stock
//    earmarked for other jobs, so one delivery cannot mark every job on that
//    board covered.
//  - a job that already DREW its board is covered whatever is left on the
//    shelf — the sheets are on the machine. Losing that short-circuit flags
//    every running job as short.
export async function stampBoardState(rows, { lineIdOf, gangIdOf = () => null, gatesOf, qc = q }) {
  const ids = [...new Set(rows.map(lineIdOf).filter(x => x != null))];
  if (!ids.length) return rows;
  const [onOrder, drawn] = await Promise.all([openPrLineIds(ids, qc), boardDrawnLineIds(ids, qc)]);
  const gatesByRow = new Map();
  for (const row of rows) {
    const id = lineIdOf(row);
    if (id == null) continue;
    const gates = await gatesOf(row);
    if (!gates) continue;
    gatesByRow.set(row, gates);
    // Stamp the fact ONTO the gates, not just into the verdict. Callers compute
    // gates once and feed them to BOTH the badge and the traffic light "so the
    // two can never describe different facts" — but only the badge knew about
    // the draw, so a card whose board was on the machine wore a green Board OK
    // chip beside a RED light reading "Board short — nothing on order", and
    // board_available is hard:true so that light blocked the row.
    gates.board_drawn = drawn.has(id);
    row.board_state = boardStateOf({
      material: gates.material || drawn.has(id),
      prRaised: onOrder.has(id),
    });
  }

  // ── A run draws from ONE pile ─────────────────────────────────────────────
  // readiness() measures the board against ONE line's requirement, which is the
  // right question for a plain job and the wrong one for a run: members of a
  // gang or a combined run share a single pile, so their requirements ADD UP
  // against the same stock. Live case CI-MRG-0009 — 3,750 + 1,500 = 5,250
  // parent sheets wanted from 4,850 available — read "Stock OK" because each
  // member fitted on its own. The collapse below makes members AGREE; it cannot
  // make them ADD UP, so the run's combined requirement is tested here.
  //
  // The need comes from the RUN, not from the rows in hand: Print Planning and
  // Job Cards hold ONE row per run (the parent card, anchored on the lead
  // member), so summing what the caller happens to have would understate it.
  //
  // Two runs are deliberately left alone:
  //  - one that already DREW its board — the sheets are on the machine, and a
  //    job in production must not start reading short behind the operator.
  //  - one whose member plans on a board MIX: a mix's requirement is met by its
  //    own rows, so measuring it against this single board's stock would be the
  //    wrong yardstick entirely (gangs are excluded from mixes by design, so
  //    this is a guard, not a path).
  const runRows = new Map();
  for (const row of rows) {
    const g = gangIdOf(row);
    const gates = gatesByRow.get(row);
    if (g == null || !gates) continue;
    if (!runRows.has(g)) runRows.set(g, []);
    runRows.get(g).push({ row, gates, lineId: lineIdOf(row) });
  }
  const runNeed = await runBoardNeeds([...runRows.keys()], qc);
  for (const [gangId, group] of runRows) {
    const need = runNeed.get(gangId);
    if (!need) continue;
    if (group.some(x => x.gates.mix_active)) continue;
    if (group.some(x => drawn.has(x.lineId))) continue;
    // Claimable stock for the run's board. Identical across members — a hold
    // for one's own gang never subtracts (claimableQty) — so the lowest seen
    // is the run's, and taking the min cannot overstate it.
    const available = Math.min(...group.map(x => Number(x.gates.available_sheets) || 0));
    if (available >= need) continue;
    // A run BUYS as one unit — "one PR covers the whole gang" — so a PR
    // anchored to any single member is the run's cover. openPrLineIds already
    // fans a sibling's PR across the run; asking the group directly means this
    // verdict does not quietly depend on that, and a caller holding only the
    // parent card still gets the right answer.
    const prRaised = group.some(x => onOrder.has(x.lineId));
    for (const { row } of group) row.board_state = boardStateOf({ material: false, prRaised });
  }

  const worst = new Map();
  for (const row of rows) {
    const g = gangIdOf(row);
    if (!g || !row.board_state) continue;
    worst.set(g, worstBoardState([worst.get(g), row.board_state].filter(Boolean)));
  }
  for (const row of rows) {
    const g = gangIdOf(row);
    if (g && worst.has(g)) row.board_state = worst.get(g);
  }
  return rows;
}

// Which of these order lines have board ON ORDER for them — batched, one query
// for a whole queue. Line-scoped on purpose: readiness()'s `incoming` counts
// any PR on the board, so a PR raised for a DIFFERENT job would otherwise make
// this job read "on order" when nothing was bought for it.
//
// Three rules earn their keep here:
//  - a PR's material_id is a SNAPSHOT (the CI-PR-0006 rule), so it counts only
//    while it names a board this line still plans on — its effective board or
//    one of its mix rows.
//  - a gang buys as ONE combined PR anchored to a single member, so any
//    sibling's PR covers every member of the run.
//  - 'converted' counts only while its PO still owes delivery; once received,
//    the board is stock and the covered state takes over on its own.
export async function openPrLineIds(lineIds = [], qc = q) {
  if (!lineIds.length) return new Set();
  const rows = await qc(`
    SELECT DISTINCT ol.id
    FROM order_lines ol
    JOIN products p ON p.id = ol.product_id
    WHERE ol.id = ANY($1)
      AND (
        EXISTS (
          SELECT 1 FROM requisitions r
          WHERE (r.material_id = ${EFF_BOARD_ID}
                 OR r.material_id IN (SELECT x.material_id FROM job_board_mix x
                                      WHERE x.order_line_id = ol.id AND x.phase='plan'))
            AND (r.order_line_id = ol.id
                 OR (ol.gang_run_id IS NOT NULL AND r.order_line_id IN
                     (SELECT s.id FROM order_lines s WHERE s.gang_run_id = ol.gang_run_id)))
            AND (r.status IN ('pending','approved')
                 OR (r.status = 'converted' AND EXISTS (
                       SELECT 1 FROM po_lines pl
                       JOIN purchase_orders po ON po.id = pl.purchase_order_id
                       WHERE pl.purchase_order_id = r.purchase_order_id
                         AND po.status IN ('open','partially_received')
                         AND NOT pl.closed_short
                         AND pl.qty > COALESCE(pl.received_qty, 0))))
        )
        OR EXISTS (
          SELECT 1 FROM board_allocations a
          WHERE a.order_line_id = ol.id AND a.status='active' AND a.source='requisition'
            AND (a.material_id = ${EFF_BOARD_ID}
                 OR a.material_id IN (SELECT x.material_id FROM job_board_mix x
                                      WHERE x.order_line_id = ol.id AND x.phase='plan'))
        )
      )`, [lineIds]);
  return new Set(rows.map(r => r.id));
}

// Lines whose board has already been DRAWN — cutting issued it and the sheets
// are on the floor. Their board question is closed however little is left on
// the shelf, so they read covered: a job mid-production is not a job to chase
// board for, and telling the press "board short" about work already printing
// is the fastest way to make the whole chip strip ignorable. Batched.
//
// A gang's board is consumed against the RUN's parent card, which carries no
// order line of its own (the GANG_ANCHOR_LINE trap), so members are matched
// through the run as well as directly.
// The same test as a SQL fragment, for callers that aggregate by BOARD instead
// of by a list of line ids. One rule, one string — a second hand-written copy of
// this predicate is how "drawn" starts meaning two different things. Expects the
// query to alias order_lines as `ol`.
// NET, not EXISTS. "Drawn" asks whether the sheets are OFF the shelf right now,
// and a reversal puts them back: sendStageBack returns the board to its own
// batches and writes the return as an 'adjustment' against the SAME
// ref_type='job_card' the draw used, because "the original consumption rows
// always STAY and a return is a new 'adjustment' row". An EXISTS on the
// consumption therefore stayed true forever — a reversed job read as drawn
// while its board sat back in the racks, so claimsByBoard netted its claim off
// (a drawn job is a closed board question) and the returned sheets read 100%
// free to everyone. Board could be promised twice: once to the job that still
// needs it, once to whoever the register offered it to.
//
// Summing consumption + adjustment on the card is the same pair stageFacts
// already sums, so this is an existing spelling rather than a new one. Cutting
// variance true-ups ride on ref_type='job_stage' and are deliberately outside
// this: they resize a draw, they do not undo one.
export const BOARD_DRAWN_EXISTS = `EXISTS (
        SELECT 1 FROM stock_movements sm
        JOIN job_cards jc ON jc.id = sm.ref_id AND sm.ref_type='job_card'
        WHERE sm.type IN ('consumption','adjustment')
          AND (jc.order_line_id = ol.id
               OR (ol.gang_run_id IS NOT NULL AND jc.order_line_id IS NULL
                   AND jc.gang_run_id = ol.gang_run_id))
        HAVING SUM(sm.qty) < 0
      )`;

export async function boardDrawnLineIds(lineIds = [], qc = q) {
  if (!lineIds.length) return new Set();
  const rows = await qc(`
    SELECT DISTINCT ol.id
    FROM order_lines ol
    WHERE ol.id = ANY($1)
      AND ${BOARD_DRAWN_EXISTS}`, [lineIds]);
  return new Set(rows.map(r => r.id));
}

// Does completing this stage split the card into per-product children?
// Only a GANG parent splits — several different products that must become
// separate carton jobs after die cutting. A COMBINED RUN (kind='merge') is one
// product on one pile: it runs the whole route as one card and is closed by QC
// like any other job. Pure, so "a combined run never splits" is a unit test,
// not a comment — the caller supplies the run's kind.
export function shouldSplitAtDieCut({ isLastStage, stage, gangRunId, orderLineId, runKind }) {
  return !!(isLastStage && stage === 'die_cutting' && gangRunId && !orderLineId && runKind !== 'merge');
}

// The order lines a job card CLOSES — the one spelling of that set. A card with
// a line of its own closes exactly that line: a plain card, and a split gang
// CHILD, which also carries its run's gang_run_id but made cartons for its own
// sales order only. Only a RUN card (order_line_id NULL) closes every line on
// its run.
//
// closeRunLines and reopenRunLines act on this set, and every "already
// dispatched" gate in front of a close, reverse or adjust must ask about this
// set and no wider one. Sort & Paste's gates once matched
// `ol.id = order_line_id OR ol.gang_run_id = gang_run_id`, so a child whose
// PARTNER had shipped could not be closed although its own line was untouched —
// CI-JC-0182 and CI-JC-0210 on 17 Sep 2026.
export async function lineIdsClosedBy(jc, qc = q) {
  if (jc?.order_line_id) return [jc.order_line_id];
  if (!jc?.gang_run_id) return [];
  return (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jc.gang_run_id]))
    .map(l => l.id);
}

// The same rule for every "a gang moves as one" decision: only a RUN card (an
// unsplit gang parent or a combined run — gang_run_id set, no order line of its
// own) speaks for the whole run. A split gang CHILD carries the run's
// gang_run_id too, but after die cutting it is its own pile: sending it back,
// pulling it back or reversing its line must never reach its partners.
export const isRunCard = jc => !!jc?.gang_run_id && !jc?.order_line_id;
export const isSplitChild = jc => !!jc?.parent_job_card_id;

// A carton line's part lines, each with its floor label — the one spelling,
// shared by the rollback guard, the cancel route and syncPartLines. jc_status
// is the part's own card: a die-cut part is still in_production on its line
// (carton-parts.js C4), and only its 'split' card says so. A scalar subquery,
// so a line never repeats (the cancel route cancels each id it gets once).
export const PART_LINES_SQL = `
  SELECT pl.id, pl.product_id, pl.qty, pl.status, pl.line_remark, pl.part_label, pl.part_per_carton,
         COALESCE(pl.part_label, pp.label, p.name) AS label,
         (SELECT pj.status FROM job_cards pj WHERE pj.order_line_id = pl.id ORDER BY pj.id DESC LIMIT 1) AS jc_status
  FROM order_lines pl
  JOIN order_lines ol ON ol.id = pl.part_of_line_id
  JOIN products p ON p.id = pl.product_id
  LEFT JOIN product_parts pp ON pp.outer_product_id = ol.product_id AND pp.part_product_id = pl.product_id
  WHERE pl.part_of_line_id = $1
  ORDER BY pp.seq NULLS LAST, pl.id`;
export const partLinesOf = (lineId, qc = q) => qc(PART_LINES_SQL, [lineId]);

// Is this line a carton made in parts? (It has part lines.) The cheap check the
// single-line Planning/FG doors ask before touching it (carton-parts.js cartonLineBlock).
export const hasPartLines = async (lineId, oc = one) =>
  !!(await oc('SELECT 1 AS x FROM order_lines WHERE part_of_line_id=$1 LIMIT 1', [lineId]));

// The job card a line's reverse or rollback acts on: the line's OWN card first — a plain
// card, or a split gang CHILD (which carries the run's gang_run_id as well) —
// and only then the run card, for a gang member whose work still sits on the
// run's parent card (the GANG_ANCHOR_LINE shape: order_line_id NULL). Two
// lookups, in that order; a UNION with LIMIT 1 promised no order at all.
// Carries the parent's number for splitGangReverseBlock's message, and the
// card's line's part_of_line_id — set when the card makes a PART of a carton.
export async function cardForLine(line, oc) {
  const cols = `jc.*, pj.jc_number AS parent_jc_number, jol.part_of_line_id
    FROM job_cards jc LEFT JOIN job_cards pj ON pj.id=jc.parent_job_card_id
    LEFT JOIN order_lines jol ON jol.id=jc.order_line_id`;
  const own = await oc(`SELECT ${cols} WHERE jc.order_line_id=$1 ORDER BY jc.id LIMIT 1`, [line.id]);
  if (own || !line.gang_run_id) return own;
  return oc(`SELECT ${cols}
    WHERE jc.gang_run_id=$1 AND jc.order_line_id IS NULL AND jc.parent_job_card_id IS NULL
    ORDER BY jc.id LIMIT 1`, [line.gang_run_id]);
}

// Why a job-card reverse (to Planning, to the Job Card, to To Plan) or a
// roll-back to the sales order cannot take this card, or null. A child's cartons were cut, printed and die-cut ONCE with
// its whole gang on the parent card; deleting the child and sending its line
// back strands it (a re-push finds the split parent, never a fresh child), and
// widening to the run sent every member back while only one child card went —
// the CI-JC-0317 orphan (2026-09-10). It also covers a carton made in parts
// (carton-parts.js): a finished part card (split, its line a part) and the
// carton's pasting card (is_assembly) cannot walk back either. Pure.
export function splitGangReverseBlock(jc, parentJcNumber = null) {
  // A carton made in parts (carton-parts.js). A finished part's pieces already
  // wait for — or sit on — the carton's pasting card; the pasting card's
  // cartons were printed and die-cut on the part cards. Neither can walk back
  // to Planning on its own.
  if (jc?.part_of_line_id && jc.status === 'split') {
    return `${jc.jc_number} is a finished part — its pieces wait for, or are already on, the carton's pasting card, `
      + 'so it cannot be reversed to Planning, rolled back or deleted. If its die-cut count is wrong, ask an admin to correct it.';
  }
  if (jc?.is_assembly) {
    return `${jc.jc_number} pastes parts made on other job cards — it cannot be reversed to Planning, `
      + 'rolled back or deleted. '
      + (jc.status === 'closed'
        ? 'It is finished — to correct it, use Reverse on its completed run at Sort & Paste.'
        : 'To redo its sorting or pasting, use Send back at Sort & Paste.');
  }
  if (isSplitChild(jc)) {
    return `${jc.jc_number} was cut, printed and die-cut with its gang on ${parentJcNumber || 'the gang card'} — `
      + 'its cartons already exist, so this job cannot be reversed to Planning, rolled back or deleted. '
      + (jc.status === 'closed'
        ? 'It is finished — to correct it, use Reverse on its completed run at Sort & Paste.'
        : 'To redo its sorting or pasting, use Send back at Sort & Paste.');
  }
  if (jc?.status === 'split') {
    return `${jc.jc_number} was split into one card per job after die cutting and cannot be walked back — `
      + "this job's own card is missing, so it needs a repair by the admin, not a reverse.";
  }
  return null;
}

// The order lines a finished job card produced for. A plain or split-child
// card produced for exactly one; a COMBINED RUN card produced one pile of
// identical cartons for every member of its run, so every member becomes
// 'produced' the moment QC accepts — the cartons are physically
// indistinguishable, and which sales order each one ends up on is decided at
// dispatch (POST /fg/move fills earliest delivery first), not here.
export async function closeRunLines(jc, qc = q, oc = one, user = null) {
  const out = [];
  for (const id of await lineIdsClosedBy(jc, qc)) out.push(await setLineStatus(id, 'produced', qc, oc, user));
  return out;
}

// The inverse of closeRunLines — the same lineIdsClosedBy() set, so a plain
// card, a gang child and a combined run each reopen exactly the lines they
// closed. A line that already went out is skipped, not thrown on: the caller
// has refused dispatched work before getting here.
export async function reopenRunLines(jc, qc = q, oc = one, user = null) {
  const out = [];
  for (const id of await lineIdsClosedBy(jc, qc)) {
    const line = await oc('SELECT status FROM order_lines WHERE id=$1', [id]);
    if (line?.status !== 'produced') continue;
    out.push(await setLineStatus(id, 'in_production', qc, oc, user));
  }
  return out;
}

// ── One lock order for anything that touches a gang ──────────────────────────
// Every gangs.js route locks the gang_runs row first and its member lines after.
// Push to Job Card did the reverse — the CLICKED line, then every member in id
// order, then the gang row last (through the job card's foreign key) — so it
// deadlocked (40P01, one save fails) against a push on another member of the
// same gang, against every gang edit, and against the PR / cover inserts that
// share-lock member lines. This puts the gang first, for every caller:
//
//   gang_runs row → the run's parent job card (when asked) → member lines in
//   ascending id (when asked) → the line itself
//
// Modes come from LOCK_MODES only, never from a request.
//   gang  'NO KEY UPDATE', always. It serialises with every gang edit (they take
//         FOR UPDATE) and with another push / reverse / rollback / plan save
//         (NO KEY UPDATE against itself), yet admits the FOR KEY SHARE that
//         Postgres takes on the gang row whenever a transaction updates a
//         ganged line a second time (its foreign-key re-check — artwork lock,
//         consume-FG) and that stage-complete's split takes for its child
//         cards. FOR UPDATE here would deadlock with all of those. A path that
//         dissolves the run upgrades at its DELETE; the only locks that DELETE
//         can wait on are those share-locks, whose holders never wait back.
//   card  push only: the run's card, before the line, for its queue update.
//   lines NO KEY UPDATE for push — every write it makes to them leaves the key
//         alone, and unlike UPDATE it does not block PR / GRN / mix inserts that
//         only share-lock a line through a foreign key.
// Returns the line (null when there is none — the caller keeps its own 404).
// lockGangsFirst: several runs at once (an order's lines span gangs) — one
// statement, ascending id, so two such transactions can never cross.
export async function lockGangsFirst(gangIds, qc) {
  const ids = [...new Set(gangIds.filter(Boolean).map(Number))];
  if (ids.length) await qc('SELECT id FROM gang_runs WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
}
const LOCK_MODES = new Set(['UPDATE', 'NO KEY UPDATE', 'SHARE', 'KEY SHARE']);
export const PUSH_LOCKS = Object.freeze({ gang: 'NO KEY UPDATE', card: 'NO KEY UPDATE', members: true, line: 'NO KEY UPDATE' });
export async function lockLineGangFirst(lineId, qc, oc, { gang = 'NO KEY UPDATE', card = null, members = false, line = 'UPDATE' } = {}) {
  for (const mode of [gang, card, line]) {
    if (mode != null && !LOCK_MODES.has(mode)) throw new Error(`lockLineGangFirst: not a lock mode — ${mode}`);
  }
  const peek = await oc('SELECT gang_run_id FROM order_lines WHERE id=$1', [lineId]);
  if (!peek) return null;
  if (peek.gang_run_id) {
    const run = await oc(`SELECT id FROM gang_runs WHERE id=$1 FOR ${gang}`, [peek.gang_run_id]);
    if (run) {
      const cards = card
        ? await qc(`SELECT id FROM job_cards WHERE gang_run_id=$1 AND parent_job_card_id IS NULL ORDER BY id FOR ${card}`, [run.id])
        : [];
      // With the run's card already made, a push takes its early return and
      // never touches the members — so they are left alone.
      if (members && !cards.length) {
        await qc('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id FOR NO KEY UPDATE', [run.id]);
      }
    }
  }
  const row = await oc(`SELECT * FROM order_lines WHERE id=$1 FOR ${line}`, [lineId]);
  // The peek was not locked. A line that LEFT its gang meanwhile carries on as
  // a plain line (the stray gang locks are harmless). One that JOINED or moved
  // to a gang is refused — locking that gang now would be out of order.
  if (row?.gang_run_id && row.gang_run_id !== peek.gang_run_id) {
    throw Object.assign(new Error('This line\'s gang changed just now — refresh and try again'), { status: 409 });
  }
  return row;
}

export async function createJobCardForLine(lineId, qc, oc, user = null) {
  const line = await lockLineGangFirst(lineId, qc, oc, PUSH_LOCKS);
  if (!line) { const e = new Error('Line not found'); e.status = 404; throw e; }

  if (line.gang_run_id) {
    const run = await oc('SELECT kind FROM gang_runs WHERE id=$1', [line.gang_run_id]);
    return run?.kind === 'merge'
      ? createJobCardForMergeRun(line.gang_run_id, qc, oc, user)
      : createJobCardForGang(line.gang_run_id, qc, oc, user);
  }

  const existing = await oc('SELECT id, jc_number FROM job_cards WHERE order_line_id=$1', [line.id]);
  if (existing) {
    const e = new Error(`Job card already exists for this line — ${existing.jc_number}`);
    e.status = 409;
    throw e;
  }
  // A carton made in parts never gets a card of its own from Planning: its
  // parts are pushed, and its pasting card is made by itself when the last
  // part is die-cut (carton-parts-db.js maybeCreateAssemblyCard).
  if ((await partLinesOf(line.id, qc)).length) {
    const e = new Error('This carton is made in parts — push its parts; the pasting card is created by itself when every part is die-cut');
    e.status = 409;
    throw e;
  }
  if (!['planned', 'ready'].includes(line.status)) {
    const e = new Error('Lock planning and artwork before creating a job card');
    e.status = 409;
    throw e;
  }

  const gate = await readiness(line, oc);
  // With a mix in play the shortfall is what the mix has not covered, not what
  // one board is missing — a fully covered job must never read as short.
  const short = gate.mix_active
    ? Math.max(0, gate.mix_balance)
    : Math.max(0, gate.parent_needed - gate.available_sheets);
  const blocked = [];
  if (!gate.artwork) blocked.push('artwork not locked');
  // Tooling is a soft signal, not a hard gate: a job card can be pushed with a
  // die / plate / block / shade card still not ready. The Tooling chip keeps it
  // visible and line clearance still gates the actual stage start on the floor.
  // Shortage with a PR/PO already raised passes softly — the card carries a
  // board-pending alarm and cutting cannot start until the board arrives.
  if (!gate.material && !gate.material_pending) {
    blocked.push(gate.mix_active
      ? (short > 0
          ? `board mix covers ${gate.parent_needed - short} of ${gate.parent_needed} parent sheets — allocate the remaining ${short}`
          : 'a board in the mix no longer has the stock allocated to it — re-check the mix')
      : `board short by ${short} parent sheets — raise a PR to proceed`);
  }
  if (blocked.length) {
    const e = new Error(`Cannot create job card: ${blocked.join(', ')}`);
    e.status = 409;
    throw e;
  }

  if (line.status === 'planned') await setLineStatus(line.id, 'ready', qc, oc, user);
  if (line.status === 'ready' || line.status === 'planned') await setLineStatus(line.id, 'in_production', qc, oc, user);

  const master = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
  const product = effectiveProduct(master, line);
  // No card on a guessed cut: readiness() degrades an unsized pair to 1, and
  // that 1 would be stamped as children_per_parent (CI-JC-0991, minted 26 Nov
  // while SW-066 still had no child size).
  if (!gate.fit_sized) {
    const b = await oc('SELECT * FROM materials WHERE id=$1', [product.board_material_id]);
    sizedFit(cuttingParent(product, b), product, product.code || product.name, 'create the job card');
  }
  const jc_number = await nextNumber('CI-JC-', 'job_cards', 'jc_number', oc);
  const [jc] = await qc(
    `INSERT INTO job_cards (jc_number, order_line_id, product_id, machine_id, qty_planned, sheets_issued, children_per_parent)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [jc_number, line.id, line.product_id, line.machine_id, netProduceQty(line), gate.parent_needed, gate.children_per_parent]);

  // A part of a carton ends at die cutting; sorting + pasting belong to the carton.
  const stages = line.part_of_line_id ? partStages(routingFor(product)) : routingFor(product);
  for (let i = 0; i < stages.length; i++) {
    await qc('INSERT INTO job_stages (job_card_id, seq, stage, unit) VALUES ($1,$2,$3,$4)',
      [jc.id, i + 1, stages[i].stage, stages[i].unit]);
  }
  // The minted card, re-measured against the live master and board before
  // the transaction commits — the stored plan is not trusted (CI-JC-0991).
  await assertCardSheetUnits(jc.id, qc, oc,
    'Re-lock the plan in Planning (the sizes, ups or board changed after it was locked, or it was locked without a size), then create the job card again.');
  const pending = [];
  // Same root fact readiness-light.js now names correctly: material_pending
  // can only be true for a mix when it is BALANCED (an unbalanced mix always
  // hard-blocks above, never reaches here), so `short` is ~0 here whenever
  // gate.mix_active — "short 0 parent sheets" would be nonsense next to an
  // audit line that is, itself, announcing a shortage. Name the mix instead
  // of a manufactured zero.
  if (!gate.material) {
    pending.push(gate.mix_active
      ? 'board mix pending (a board in the mix is short, supply already requested)'
      : `board pending (short ${short} parent sheets, supply on order)`);
  }
  if (!gate.tooling) pending.push('tooling not ready');
  // A card minted against a product whose board and ups were never confirmed.
  // Soft, like tooling beside it: the plant runs these, and the readiness dot
  // has already been showing it amber. Recorded here so the audit trail says
  // the card was created knowing the master was still a placeholder.
  if (master.spec_incomplete) pending.push('product spec incomplete (placeholder board, ups not confirmed)');
  await audit('job_card', jc.id, 'create',
    pending.length ? `${jc_number} — ${pending.join('; ')}` : jc_number, qc, user);
  return jc.id;
}

export async function createJobCardForGang(gangRunId, qc, oc, user = null) {
  const existing = await oc(
    'SELECT id, jc_number FROM job_cards WHERE gang_run_id=$1 AND parent_job_card_id IS NULL',
    [gangRunId]);
  if (existing) return existing.id;

  // NO KEY UPDATE: every write to a member here leaves its key alone, and the
  // stronger FOR UPDATE would block PR / cover inserts that share-lock a member
  // (lockLineGangFirst already took these, gang row first).
  const lines = await qc(`
    SELECT ol.* FROM order_lines ol
    WHERE ol.gang_run_id=$1
    ORDER BY ol.id
    FOR NO KEY UPDATE OF ol`, [gangRunId]);
  if (lines.length < 2) {
    const e = new Error('A gang job needs at least two bound order lines');
    e.status = 409;
    throw e;
  }

  // A SHARED-layout gang cannot reach the floor before its layout exists: the
  // final child sheet size is entered by the planner once the designer settles
  // the nesting, and until then there is nothing true to cut. Checked on the
  // OVERRIDES directly (helpers cannot import the route module) — the same
  // rule sharedLayoutState() enforces upstream.
  const gangRow = await oc('SELECT * FROM gang_runs WHERE id=$1', [gangRunId]);
  let sharedChild = null;   // the settled layout's child — the card's cut is measured on it below
  if (gangRow?.layout_mode === 'shared') {
    const ov = lines.map(l => {
      const o = l.spec_override
        ? (typeof l.spec_override === 'string' ? JSON.parse(l.spec_override) : l.spec_override)
        : {};
      return { l: +o.child_l || 0, w: +o.child_w || 0 };
    });
    if (ov.some(o => !(o.l > 0) || !(o.w > 0)) || new Set(ov.map(o => `${o.l}x${o.w}`)).size > 1) {
      const e = new Error(`${gangRow.gang_number} is Layout Pending — enter the final child sheet size before pushing the job card`);
      e.status = 409;
      throw e;
    }
    sharedChild = ov[0];
  }

  const gates = [];
  const products = [];
  const blocked = [];
  let totalParent = 0;
  let totalChild = 0;
  for (const line of lines) {
    if (!['planned', 'ready'].includes(line.status)) {
      blocked.push(`line ${line.id} is ${line.status.replace('_', ' ')}`);
      continue;
    }
    const gate = await readiness(line, oc);
    // Same mix-aware shortfall as createJobCardForLine — a gang line covered
    // by a mix must not read as short just because this loop keeps its own
    // copy of the single-board difference for the other lines' sake.
    const short = gate.mix_active
      ? Math.max(0, gate.mix_balance)
      : Math.max(0, gate.parent_needed - gate.available_sheets);
    if (!gate.artwork) blocked.push(`line ${line.id}: artwork not locked`);
    // Tooling is a soft signal (see createJobCardForLine) — never blocks the push.
    if (!gate.material && !gate.material_pending) {
      blocked.push(gate.mix_active
        ? (short > 0
            ? `line ${line.id}: board mix covers ${gate.parent_needed - short} of ${gate.parent_needed} parent sheets — allocate the remaining ${short}`
            : `line ${line.id}: a board in the mix no longer has the stock allocated to it — re-check the mix`)
        : `line ${line.id}: board short by ${short} parent sheets`);
    }
    const master = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
    const product = effectiveProduct(master, line);
    products.push(product);
    gates.push(gate);
    totalParent += gate.parent_needed;
    totalChild += gate.needed_sheets;
  }
  if (blocked.length) {
    const e = new Error(`Cannot create gang job card: ${blocked.join(', ')}`);
    e.status = 409;
    throw e;
  }

  for (const line of lines) {
    if (line.status === 'planned') await setLineStatus(line.id, 'ready', qc, oc, user);
    await setLineStatus(line.id, 'in_production', qc, oc, user);
  }

  const gang = await oc('SELECT * FROM gang_runs WHERE id=$1', [gangRunId]);
  const anchor = lines[0];
  const anchorProduct = products[0];
  // The card's cut is the one its LOCK used. For every ordinary gang that is
  // readiness()'s figure. A co-printed run's lock measured the shared child on
  // the board's own sheet, never a member's parent on file — so its card does
  // too (coPrintedCardCuts), or cutting is told a different count than the plan.
  let cardCuts = Math.max(1, gates[0]?.children_per_parent || 1);
  if (sharedChild && gangRow?.kind !== 'merge') {
    const board = await oc('SELECT sheet_l, sheet_w FROM materials WHERE id=$1', [anchorProduct.board_material_id]);
    cardCuts = coPrintedCardCuts(board, sharedChild);
  }
  const jc_number = await nextNumber('CI-GANG-JC-', 'job_cards', 'jc_number', oc);
  const [jc] = await qc(`
    INSERT INTO job_cards (jc_number, order_line_id, gang_run_id, product_id, machine_id,
                           qty_planned, sheets_issued, children_per_parent, child_sheets_planned)
    VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [jc_number, gangRunId, anchor.product_id, anchor.machine_id, totalChild, totalParent,
     cardCuts, totalChild]);

  const wanted = new Set(['cutting', 'printing', 'die_cutting']);
  for (const p of products) {
    for (const s of routingFor(p)) {
      if (s.unit === 'sheets' && s.stage !== 'sorting') wanted.add(s.stage);
      if (s.stage === 'die_cutting') break;
    }
  }
  const canonical = routingFor(anchorProduct)
    .filter(s => s.unit === 'sheets' && wanted.has(s.stage) && ['cutting', 'printing', 'coating', 'lamination', 'foiling', 'embossing', 'die_cutting'].includes(s.stage));
  for (const stage of ['coating', 'lamination', 'foiling', 'embossing']) {
    if (wanted.has(stage) && !canonical.some(s => s.stage === stage)) canonical.splice(Math.max(canonical.length - 1, 2), 0, { stage, unit: 'sheets' });
  }
  canonical.sort((a, b) => ['cutting', 'printing', 'coating', 'lamination', 'foiling', 'embossing', 'die_cutting'].indexOf(a.stage) - ['cutting', 'printing', 'coating', 'lamination', 'foiling', 'embossing', 'die_cutting'].indexOf(b.stage));
  for (let i = 0; i < canonical.length; i++) {
    await qc('INSERT INTO job_stages (job_card_id, seq, stage, unit) VALUES ($1,$2,$3,$4)',
      [jc.id, i + 1, canonical[i].stage, canonical[i].unit]);
  }
  await assertCardSheetUnits(jc.id, qc, oc,
    'Re-lock the run in Planning, then create the job card again.');
  await audit('job_card', jc.id, 'create_gang_parent',
    `${jc_number}${gang?.gang_number ? ` for ${gang.gang_number}` : ''}: ${lines.length} jobs bound until die cutting`,
    qc, user);
  return jc.id;
}

// One job card for a COMBINED RUN — the same product on several sales orders,
// printed as ONE pile. Unlike a gang parent this card runs the FULL route
// (cutting → … → sorting → pasting → qc) and never splits: the members' routes
// are byte-identical because they are the same product, so there is nothing to
// re-derive per member and nothing to hand over at die cutting.
//
// The card is a normal job in every physical respect, so it takes a normal
// CI-JC- number — CI-GANG-JC- announces "this card will split", which is
// precisely the thing a combined run must never do. The combined identity
// lives on the run (CI-MRG-….), shown as a chip beside the card number.
//
// qty_planned is in CARTONS (Σ netProduceQty), exactly like a plain card and
// unlike a gang parent's child-sheet total — every downstream reader
// (dispatch, FG, reports) then treats this card as the normal job it is.
export async function createJobCardForMergeRun(runId, qc, oc, user = null) {
  const existing = await oc(
    'SELECT id, jc_number FROM job_cards WHERE gang_run_id=$1 AND parent_job_card_id IS NULL',
    [runId]);
  if (existing) return existing.id;

  // NO KEY UPDATE, gang row first — see createJobCardForGang.
  const lines = await qc(`
    SELECT ol.* FROM order_lines ol
    WHERE ol.gang_run_id=$1
    ORDER BY ol.id
    FOR NO KEY UPDATE OF ol`, [runId]);
  if (lines.length < 2) {
    const e = new Error('A combined run needs at least two bound sales orders');
    e.status = 409;
    throw e;
  }
  // Belt and braces on the run's own invariant. mergeCompat blocks this at
  // creation; a run that somehow drifted must fail here rather than mint a
  // card whose "one pile" premise is false.
  if (new Set(lines.map(l => l.product_id)).size > 1) {
    const e = new Error('A combined run must be ONE product — these lines have drifted apart. Dissolve and re-combine.');
    e.status = 409;
    throw e;
  }

  const blocked = [];
  let totalParent = 0;
  let totalCartons = 0;
  const gates = [];
  for (const line of lines) {
    if (!['planned', 'ready'].includes(line.status)) {
      blocked.push(`line ${line.id} is ${line.status.replace('_', ' ')}`);
      continue;
    }
    const gate = await readiness(line, oc);
    const short = gate.mix_active
      ? Math.max(0, gate.mix_balance)
      : Math.max(0, gate.parent_needed - gate.available_sheets);
    if (!gate.artwork) blocked.push(`line ${line.id}: artwork not locked`);
    // Tooling stays a soft signal, same as every other card-creation path.
    if (!gate.material && !gate.material_pending) {
      blocked.push(`line ${line.id}: board short by ${short} parent sheets`);
    }
    gates.push(gate);
    totalParent += gate.parent_needed;
    totalCartons += netProduceQty(line);
  }
  if (blocked.length) {
    const e = new Error(`Cannot create the combined run's job card: ${blocked.join(', ')}`);
    e.status = 409;
    throw e;
  }

  for (const line of lines) {
    // The members' mixes are the RUN's own: the run's plan lock clears and
    // rewrites them as the waterfall split of what the planner typed
    // (gangs.js step 4 / gang-mix.js), and joining a run clears any private
    // leftover at the door (gangs.js clearJoinersMix). They must SURVIVE the
    // card — the floor reads a run card's mix back off these very rows
    // (production.js board-issue / stage start aggregate them via the run's
    // members), so clearing here, as this function once did, would silently
    // un-cover a run the planner had just finished covering and send cutting
    // to a planned board that never held the full pile.
    if (line.status === 'planned') await setLineStatus(line.id, 'ready', qc, oc, user);
    await setLineStatus(line.id, 'in_production', qc, oc, user);
  }

  const run = await oc('SELECT * FROM gang_runs WHERE id=$1', [runId]);
  const anchor = lines[0];
  const master = await oc('SELECT * FROM products WHERE id=$1', [anchor.product_id]);
  const product = effectiveProduct(master, anchor);
  const jc_number = await nextNumber('CI-JC-', 'job_cards', 'jc_number', oc);
  const [jc] = await qc(`
    INSERT INTO job_cards (jc_number, order_line_id, gang_run_id, product_id, machine_id,
                           qty_planned, sheets_issued, children_per_parent)
    VALUES ($1,NULL,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [jc_number, runId, anchor.product_id, anchor.machine_id, totalCartons, totalParent,
     Math.max(1, gates[0]?.children_per_parent || 1)]);

  const stages = routingFor(product);
  for (let i = 0; i < stages.length; i++) {
    await qc('INSERT INTO job_stages (job_card_id, seq, stage, unit) VALUES ($1,$2,$3,$4)',
      [jc.id, i + 1, stages[i].stage, stages[i].unit]);
  }
  await assertCardSheetUnits(jc.id, qc, oc,
    'Re-lock the run in Planning, then create the job card again.');
  await audit('job_card', jc.id, 'create_merge_run',
    `${jc_number} for ${run?.gang_number || 'combined run'}: ${lines.length} sales orders as one run — no split`,
    qc, user);
  return jc.id;
}

export async function splitGangParentJob(parentJobCardId, qc, oc, user = null) {
  const parent = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [parentJobCardId]);
  if (!parent?.gang_run_id || parent.order_line_id) return [];
  const existing = await qc('SELECT id FROM job_cards WHERE parent_job_card_id=$1 ORDER BY id', [parent.id]);
  if (existing.length) return existing.map(x => x.id);

  // The gang row before its members, as every gang route takes them (see
  // lockLineGangFirst). KEY SHARE is all the child cards' foreign key needs; it
  // waits for a gang edit in progress before this holds any member that edit
  // wants, and it does not block a push, which holds the row NO KEY UPDATE.
  await oc('SELECT id FROM gang_runs WHERE id=$1 FOR KEY SHARE', [parent.gang_run_id]);
  const lines = await qc(`
    SELECT ol.* FROM order_lines ol
    WHERE ol.gang_run_id=$1
    ORDER BY ol.id
    FOR NO KEY UPDATE OF ol`, [parent.gang_run_id]);
  const childIds = [];
  for (const line of lines) {
    const master = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
    const product = effectiveProduct(master, line);
    const jcNumber = await nextNumber('CI-JC-', 'job_cards', 'jc_number', oc);
    const [child] = await qc(`
      INSERT INTO job_cards (jc_number, order_line_id, gang_run_id, parent_job_card_id, product_id,
                             machine_id, qty_planned, sheets_issued, children_per_parent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [jcNumber, line.id, parent.gang_run_id, parent.id, line.product_id, parent.machine_id,
       netProduceQty(line), netProduceQty(line), 1]);
    const stages = routingFor(product).filter(s => ['sorting', 'pasting'].includes(s.stage));
    for (let i = 0; i < stages.length; i++) {
      await qc('INSERT INTO job_stages (job_card_id, seq, stage, unit) VALUES ($1,$2,$3,$4)',
        [child.id, i + 1, stages[i].stage, stages[i].unit]);
    }
    await audit('job_card', child.id, 'create_gang_child',
      `${jcNumber} split from ${parent.jc_number} after die cutting`, qc, user);
    childIds.push(child.id);
  }
  await qc(`UPDATE job_cards SET status='split', closed_at=now() WHERE id=$1`, [parent.id]);
  await audit('job_card', parent.id, 'split_after_die_cutting',
    `${childIds.length} child job cards created`, qc, user);
  return childIds;
}

// Job Card finalisation guards — pure so they are unit-testable and reused by
// the finalise/reopen endpoints. `artwork_locked` and `started` are computed
// from joins/queries by the caller.
export function finaliseBlock({ status, finalised_at, artwork_locked }) {
  if (status === 'closed') return 'Closed job cards cannot be finalised';
  if (finalised_at) return 'Job card is already finalised';
  if (!artwork_locked) return 'Artwork must be locked before the job card can be finalised';
  return null;
}

export function reopenBlock({ status, finalised_at, started }) {
  if (!finalised_at) return 'Job card is not finalised';
  if (status === 'closed') return 'Closed job cards cannot be reopened';
  if (started) return 'A stage has already started — reverse the stage instead of reopening the card';
  return null;
}

// ── Sales-order lifecycle guard (pure) ────────────────────────────────
// Close ≠ Cancel. Both are terminal; only an admin may reopen a terminal
// order back to pending. Returns an error message, or null when allowed.
const ORDER_NEXT = {
  // A draft is confirmed (→ pending, Confirm order) or dropped (→ cancelled).
  draft:     ['pending', 'cancelled'],
  pending:   ['hold', 'completed', 'closed', 'cancelled'],
  hold:      ['pending', 'closed', 'cancelled'],
  completed: ['closed', 'pending'],   // pending = reopen (admin only, see below)
  closed:    ['pending'],             // reopen (admin only)
  cancelled: ['pending'],             // reopen (admin only)
};
const ORDER_ADMIN_ONLY = new Set(['completed→pending', 'closed→pending', 'cancelled→pending']);

export function orderTransitionError(from, to, isAdmin = false) {
  if (from === to) return `Order is already ${to}`;
  if (!ORDER_NEXT[from]?.includes(to)) return `Cannot move an order from ${from} to ${to}`;
  if (ORDER_ADMIN_ONLY.has(`${from}→${to}`) && !isAdmin) return 'Only an admin can reopen this order';
  return null;
}

// ── Rollback / delete guard (pure) ────────────────────────────────────
// Given the gathered downstream state of an order line, list every reason it
// cannot be rolled back or deleted. Empty array = safe to proceed.
export function rollbackBlockers({ stages = [], prLinkedToPo = false, fgProduced = false, dispatchedQty = 0 } = {}) {
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const out = [];
  for (const s of stages.filter(x => x.status !== 'pending')) {
    // Name the STATION, not just the problem. "reverse it first" with no hint of
    // where is the dead end this whole send-back feature existed to remove, and
    // this path kept the old wording after workflow.js was fixed — so rolling a
    // line back to the sales order still told the planner to do something the
    // screen gave them no way to do.
    const st = (s.stage || '').replace(/_/g, ' ');
    // 'hold' reads as "is hold" if it is just de-underscored, so the statuses
    // that need a preposition get one.
    const SAYS = { hold: 'is on hold', in_progress: 'is in progress',
      partially_completed: 'is partly done', completed: 'is completed' };
    const says = SAYS[s.status] || `is ${(s.status || '').replace(/_/g, ' ')}`;
    out.push(`${cap(st)} ${says} — send it back from the ${st} station first`);
  }
  if (prLinkedToPo) out.push('Board already ordered against this line’s requisition — cancel the purchase order first');
  if (fgProduced) out.push('Finished goods already produced for this job — reverse production first');
  if (dispatchedQty > 0) out.push(`${dispatchedQty} pcs already dispatched — cannot roll back or delete`);
  return out;
}

// Force-delete guard (pure). Force skips the "reverse it first" discipline —
// stages, FG produced and un-ordered PRs are all unwound automatically — so
// only what has left the order's own world still blocks: goods that shipped,
// FG reserved by a DIFFERENT order, and a gang shared with lines that are not
// part of the same delete.
export function forceDeleteBlockers({ dispatchedQty = 0, fgReservedElsewhere = false, gangOutsideScope = false } = {}) {
  const out = [];
  if (dispatchedQty > 0) out.push(`${dispatchedQty} pcs already dispatched — cannot delete`);
  if (fgReservedElsewhere) out.push('Finished goods from this job are reserved by another order — release that reservation first');
  if (gangOutsideScope) out.push('This item is ganged with another order’s job — remove it from the gang first');
  return out;
}

// Saving an order line for LESS than has already shipped. This is a warning, not
// a blocker, and the distinction is the whole point.
//
// A dispatch can legitimately exceed the ordered quantity: every line carries a
// tolerance_pct and the plant ships to it, so 1,280 delivered against a 1,250
// order is a normal, accepted delivery, not a data error. The old guard sat in
// PUT /orders/:id and REFUSED any save where qty < dispatched_qty — and that
// route re-validates every line in the payload, not just the edited one. So a
// single within-tolerance over-delivery froze the entire order against any edit,
// forever, on every line. 112 live orders were locked this way. Worse, the
// refusal named no line, so it read as a complaint about whichever line the
// planner had actually touched (PMP/01768: the message pointed at CARVEDILOL,
// which had never shipped a single piece — the lock was on MA-ARGI).
//
// Lowering a quantity under what shipped is still worth SAYING out loud: it
// leaves the line over-delivered and changes what the customer is billed for.
// But it is the planner's call — they are usually correcting the order to match
// what the plant actually sent. Warn, carry on, and leave a trail.
//
// Silent when the line is UNCHANGED: resending an already-over-delivered line
// untouched is what every sibling edit does, and warning there would put a
// notice on screen that names no decision the planner just made.
export function qtyBelowDispatchedWarning(line = {}, nextQty) {
  const dispatched = Number(line.dispatched_qty) || 0;
  const next = Number(nextQty);
  if (dispatched <= 0 || !Number.isFinite(next)) return null;
  if (next >= dispatched) return null;
  if (next === (Number(line.qty) || 0)) return null;
  return `Quantity ${fmtSheets(next)} is below the ${fmtSheets(dispatched)} already dispatched — this line stays over-delivered`;
}

// Guard for reversing a printed (completed) printing run back to Triage. Pure —
// mirrors rollbackBlockers so it is unit-testable without a DB. Returns a list
// of human blocker strings; an empty list means the reverse is safe.
export function printReverseBlockers({ printingStatus, jcStatus, downstreamStages = [] } = {}) {
  const cap = s => (s || '').charAt(0).toUpperCase() + (s || '').slice(1);
  const out = [];
  if (printingStatus !== 'completed') out.push('Only a printed (completed) run can be reversed');
  if (['closed', 'split'].includes(jcStatus))
    out.push('This job is already closed/split — correct it via FG/job correction instead');
  for (const s of downstreamStages.filter(x => x.status && x.status !== 'pending')) {
    out.push(`Cannot reverse: ${cap((s.stage || '').replace(/_/g, ' '))} is already ${(s.status || '').replace(/_/g, ' ')}`);
  }
  return out;
}

// ── Stage reverse: the ONE hop back (pure) ────────────────────────────
// One hop = one STATION boundary, not one status step. Leaving a station is a
// single move even from 'completed' — the un-complete and the un-start happen
// in the same transaction — because "send printing back to cutting" is one
// intent on the floor, and splitting it into two clicks buys no safety when
// the guard below is what actually protects the chain. Staying AT the station
// to correct its output is the separate 'reopen' move that
// POST /job-stages/:id/reverse already makes.
//
// The guard is the whole point: a station may only be left while everything
// downstream of it is still untouched. That is what makes a job walk back the
// way it came, one station at a time, instead of a mid-chain reverse orphaning
// work that was built on this stage's output. When something downstream has
// started, the blocker NAMES it — the operator's next act is to reverse that,
// not to give up, which is exactly what the old blanket refusal never said.
export function stageReverseMoves({
  stage, status, jcStatus = null, downstreamStages = [], prevStage = null,
  planningTarget = 'print_planning', pullBack = true,
} = {}) {
  const label = s => (s || '').replace(/_/g, ' ');
  const blockers = [];

  if (['closed', 'split'].includes(jcStatus))
    blockers.push('This job is already closed/split — correct it via FG/job correction instead');

  // The NEAREST started stage downstream is the one to name: reversing walks
  // back one station at a time, so that stage is the operator's actual next act.
  const built = downstreamStages.filter(s => s.status && s.status !== 'pending');
  if (built.length)
    blockers.push(`${label(built[0].stage)} is already ${label(built[0].status)} — reverse it first`);

  // A pending stage holds nothing. The hop that would move work off it belongs
  // to the station BEFORE it (or, for a first stage, to Print Planning).
  if (status === 'pending')
    blockers.push(`${label(stage)} has not started — there is nothing to send back`);

  if (blockers.length) return { moves: [], blockers };

  // No previous stage means this is where production begins, so "back" leaves
  // the floor entirely and lands in Print Planning.
  const target = prevStage?.stage || planningTarget;
  const moves = [];
  if (status === 'completed')
    moves.push({ hop: 'reopen', target: stage, label: `Reopen ${label(stage)} to correct its output` });
  moves.push({
    hop: 'send_back', target,
    // A split gang child's first stage has no station before it on its own
    // card — its die cutting was done once, for the whole gang, on the parent.
    // "Back" is its own queue, uncounted.
    label: target === stage ? `Back to the ${label(stage)} queue, uncounted` : `Send back to ${label(target)}`,
  });
  // Off the floor entirely, in one act. Walking a job back one station at a
  // time is the safe MECHANISM; it is not what somebody wants when they have
  // decided the job is wrong. Same guard as send_back — nothing downstream may
  // have started — so this can never orphan work built on this stage's output;
  // it just does every remaining hop in one transaction instead of four clicks.
  if (pullBack) moves.push({ hop: 'pull_back', target: 'job_card', label: 'Pull out to the Job Card' });
  return { moves, blockers: [] };
}

// Does this reverse need the plant head's sign-off? (pure)
// A station supervisor handing work back to the station before them is ordinary
// floor traffic and must stay friction-free — the whole point of this feature
// was that reversing was impossible, and a approval prompt on every hop would
// rebuild that wall. Two things are NOT ordinary: moving stock back into the
// warehouse, and taking a job off the floor entirely (back to Print Planning),
// because both change what the rest of the plant is planning against.
export const REVERSE_STOCK_KINDS = new Set(['board_return', 'leftover_unbank', 'extra_sheets_return']);
export function reverseNeedsApprover({ target, items = [] } = {}) {
  // Both of these take the job OFF the floor, which changes what the rest of
  // the plant is planning against — the same reason, so the same gate.
  if (target === 'print_planning' || target === 'job_card') return true;
  return items.some(i => REVERSE_STOCK_KINDS.has(i.kind));
}

// Merge the per-member verdicts of a gang run (pure). A gang is ONE physical
// run spread across several job cards, so a stage may only leave a station if
// EVERY member can leave it — sending one card's printing back while its
// gang-mates stay printed desyncs the run on the floor, which is exactly the
// failure print-planning's reverse already avoids by moving the gang together.
// Blockers are prefixed with the job card that owns them: "reverse it first"
// is useless if the operator cannot tell WHICH card to go to.
export function gangReverseMerge(results = []) {
  const blockers = results
    .filter(r => r.blockers?.length)
    .map(r => `${r.jc_number}: ${r.blockers[0]}`);
  if (blockers.length) return { moves: [], blockers };
  return { moves: results[0]?.moves ?? [], blockers: [] };
}

// What a send_back will undo, itemised (pure). This is BOTH the confirm dialog
// the operator signs off and the audit line written afterwards, so it must
// never claim an effect the reverse does not actually make — an operator who
// reads "1200 sheets returned" and finds 900 stops trusting the whole feature.
// Every quantity here is DOUBLE PRECISION in the DB, so each test is against
// EPS rather than 0: a float hair must not become a phantom sheet to return.
export function reverseManifest({
  isFirstStage = false, boardNet = 0, leftoverBanked = 0, leftoverAvailable = 0,
  qtyScrap = 0, extraIssued = 0, runCount = 0,
} = {}) {
  const EPS = 1e-6;
  const items = [];
  const warnings = [];

  // Only a FIRST stage ever took board from the warehouse (consumeFifo at
  // start). Every later stage receives sheets from the stage before it, so
  // "returning board" there would invent stock that was never issued.
  if (isFirstStage && boardNet > EPS)
    items.push({ kind: 'board_return', qty: boardNet, text: `Return ${boardNet} sheets of board to the warehouse` });

  // An offcut this stage banked may already have been cut into another job.
  // Only what still physically exists can come back; the rest stays consumed
  // and is STATED rather than silently dropped.
  const take = Math.min(leftoverBanked, leftoverAvailable);
  if (take > EPS)
    items.push({ kind: 'leftover_unbank', qty: take, text: `Take back ${take} banked offcut sheets` });
  const gone = leftoverBanked - take;
  if (gone > EPS)
    warnings.push(`${gone} banked offcut sheets were already used by another job and stay consumed`);

  if (qtyScrap > EPS)
    items.push({ kind: 'wastage_reversal', qty: qtyScrap, text: `Reverse ${qtyScrap} sheets of recorded wastage` });

  if (extraIssued > EPS)
    items.push({ kind: 'extra_sheets_return', qty: extraIssued, text: `Return ${extraIssued} extra (XS) sheets` });

  if (runCount > 0)
    items.push({ kind: 'runs_deleted', qty: runCount, text: `Delete ${runCount} day-wise production run(s)` });

  return { items, warnings };
}

// Read-only half of the send_back: resolve the hop, gather every ledger fact
// and build the manifest — WITHOUT touching anything. The confirm dialog runs
// exactly this, so what an operator signs off is computed by the same code
// that then applies it and can never drift from it.
// Compensation inputs for ONE member stage. Split out because a gang run has
// several of them and each card carries its own board, offcut and XS history.
async function stageFacts(st, isFirstStage, qc, oc) {
  // Sheets this CARD took from the warehouse. Extra sheets are issued against
  // the card too (extrasheets.js), so the initial cutting issue is only what
  // remains once every issued XS is set aside — netting the card blindly would
  // hand back the same XS sheets twice.
  const cardRows = await qc(`
    SELECT material_id, batch_id, SUM(qty) AS net, MAX(id) AS last_id FROM stock_movements
    WHERE material_id IS NOT NULL AND batch_id IS NOT NULL
      AND type IN ('consumption','adjustment') AND ref_type='job_card' AND ref_id=$1
    GROUP BY material_id, batch_id HAVING SUM(qty) <> 0
    ORDER BY MAX(id) DESC`, [st.job_card_id]);
  const cardNet = cardRows.reduce((n, r) => n - Number(r.net), 0);
  const xsCard = await oc(
    `SELECT COALESCE(SUM(COALESCE(cutting_actual_qty, qty)),0)::float AS n FROM extra_sheet_requests
     WHERE job_card_id=$1 AND status='issued'`, [st.job_card_id]);
  const xsStage = await qc(
    `SELECT id, xs_number, COALESCE(cutting_actual_qty, qty) AS qty FROM extra_sheet_requests WHERE job_stage_id=$1 AND status='issued'`, [st.id]);
  const extraIssued = xsStage.reduce((n, x) => n + Number(x.qty), 0);
  const boardNet = isFirstStage ? Math.max(0, cardNet - Number(xsCard.n)) : 0;

  // Banked offcut, and how much of each bank still physically exists.
  const banked = await qc(`
    SELECT sm.material_id, sm.batch_id, sm.qty, sb.qty AS batch_qty
    FROM stock_movements sm JOIN stock_batches sb ON sb.id=sm.batch_id
    WHERE sm.type='leftover_in' AND sm.qty>0 AND sm.ref_type='job_stage' AND sm.ref_id=$1`, [st.id]);
  const leftoverBanked = banked.reduce((n, b) => n + Number(b.qty), 0);
  const leftoverAvailable = banked.reduce((n, b) => n + Math.min(Number(b.qty), Number(b.batch_qty || 0)), 0);

  const runs = await oc('SELECT COUNT(*)::int AS n FROM stage_runs WHERE job_stage_id=$1', [st.id]);
  return {
    st, cardRows, banked, xsStage, boardNet, extraIssued,
    leftoverBanked, leftoverAvailable, runCount: runs.n, qtyScrap: Number(st.qty_scrap || 0),
  };
}

const REVERSE_STAGE_COLS = `js.*, jc.status AS jc_status, jc.jc_number, jc.product_id, jc.gang_run_id,
       jc.order_line_id, jc.parent_job_card_id, jc.is_assembly, pj.jc_number AS parent_jc_number`;

export async function stageReversePlan(stageId, qc = q, oc = one) {
  const st = await oc(`
    SELECT ${REVERSE_STAGE_COLS}
    FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
    LEFT JOIN job_cards pj ON pj.id=jc.parent_job_card_id
    WHERE js.id=$1 FOR UPDATE OF js`, [stageId]);
  if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });

  // A gang moves as ONE run: the same stage on every RUN card sharing the gang,
  // exactly the member resolution print-planning's reverse uses. A split gang
  // CHILD is not a run card (isRunCard) — after die cutting it is its own pile,
  // so a partner's state neither refuses it nor is dragged back with it.
  const memberStages = isRunCard(st)
    ? await qc(`
        SELECT ${REVERSE_STAGE_COLS}
        FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
        LEFT JOIN job_cards pj ON pj.id=jc.parent_job_card_id
        WHERE jc.gang_run_id=$1 AND jc.order_line_id IS NULL AND js.stage=$2
        ORDER BY jc.id FOR UPDATE OF js`, [st.gang_run_id, st.stage])
    : [st];

  const results = [];
  for (const m of memberStages) {
    const prev = await previousStage(oc, m);
    const downstream = await qc(
      'SELECT stage, status FROM job_stages WHERE job_card_id=$1 AND seq>$2 ORDER BY seq',
      [m.job_card_id, m.seq]);
    // A carton's PASTING CARD (is_assembly, carton-parts.js) is the same shape as
    // a split child: what it pastes was cut, printed and die-cut on the part cards.
    const child = isSplitChild(m) || m.is_assembly;
    const verdict = stageReverseMoves({
      stage: m.stage, status: m.status, jcStatus: m.jc_status,
      downstreamStages: downstream, prevStage: prev,
      // A child's first stage has nothing before it on its own card: it goes
      // back into its own queue, not off the floor to Print Planning (which it
      // never came from), and there is no Job Card step to pull it back to.
      planningTarget: child ? m.stage : undefined,
      pullBack: !child,
    });
    results.push({ jc_number: m.jc_number, ...verdict, prev, m });
  }

  const { moves, blockers } = gangReverseMerge(results);
  if (blockers.length) { const e = new Error(blockers[0]); e.status = 409; e.blockers = blockers; throw e; }
  const move = moves.find(x => x.hop === 'send_back');
  if (!move) throw Object.assign(new Error('This stage cannot be sent back'), { status: 409 });

  // A child never drew board (stage start skips it — the parent drew for the
  // gang), so its first stage has none to return. Nor did a pasting card: its
  // part cards drew theirs.
  const isFirstStage = !results[0].prev && !isSplitChild(st) && !st.is_assembly;
  const members = [];
  for (const r of results) members.push(await stageFacts(r.m, isFirstStage, qc, oc));

  // ONE manifest for the whole run — a gang is one physical run, so the
  // operator confirms the total effect rather than N partial ones.
  const sum = k => members.reduce((n, x) => n + Number(x[k] || 0), 0);
  const manifest = reverseManifest({
    isFirstStage, boardNet: sum('boardNet'), leftoverBanked: sum('leftoverBanked'),
    leftoverAvailable: sum('leftoverAvailable'), qtyScrap: sum('qtyScrap'),
    extraIssued: sum('extraIssued'), runCount: sum('runCount'),
  });

  return {
    st, move, manifest, members, gang: isRunCard(st),
    pullBack: moves.some(x => x.hop === 'pull_back'),
    parentJcNumber: st.parent_jc_number || null,
  };
}

// Apply a plan: cross ONE station boundary, compensating every ledger effect
// the stage had. Mirrors forceUnwindJobCard's patterns scoped to a single
// stage — the original consumption rows always STAY and a return is a new
// 'adjustment' row, so batch history still adds up afterwards.
export async function sendStageBack(stageId, reason, qc = q, oc = one, user = null) {
  const plan = await stageReversePlan(stageId, qc, oc);
  const { move, manifest, members } = plan;

  // Every member of a gang leaves the station together, each compensating its
  // own card's ledger — one physical run cannot be half-reversed.
  for (const mem of members) {
    const { st, cardRows, banked, xsStage, boardNet, extraIssued } = mem;

    // 1. Board + this stage's XS back to the batches they came from, newest
    //    consumption first (the mirror of the FIFO that issued them).
    let owed = boardNet + extraIssued;
    for (const rr of cardRows) {
      if (owed <= 1e-6) break;
      const taken = -Number(rr.net);
      if (taken <= 0) continue;
      const back = Math.min(taken, owed);
      // moveBatchLevel, not a raw UPDATE: a returned sheet is LOOSE, and five
      // copies of this write left loose_sheets behind.
      await moveBatchLevel(rr.batch_id, rr.material_id, back, qc, oc);
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'adjustment',$3,'job_card',$4,$5)`,
        [rr.material_id, rr.batch_id, back, st.job_card_id,
          `Returned — ${st.jc_number} ${st.stage} sent back to ${move.target} — ${reason}`]);
      owed -= back;
    }
    for (const x of xsStage) {
      await qc('UPDATE extra_sheet_requests SET status=\'cancelled\', reject_reason=$1 WHERE id=$2',
        [`Stage sent back to ${move.target} — ${reason}`, x.id]);
      await audit('extra_sheet_request', x.id, 'cancelled_by_reverse',
        `${x.xs_number} — ${x.qty} sheets returned`, qc, user);
    }

    // 2. Cutting-variance true-ups booked against THIS stage: post the inverse,
    //    whichever way they went (an over-cut took sheets, an under-cut gave some back).
    const stageRows = await qc(`
      SELECT material_id, batch_id, SUM(qty) AS net FROM stock_movements
      WHERE material_id IS NOT NULL AND batch_id IS NOT NULL
        AND type IN ('consumption','adjustment') AND ref_type='job_stage' AND ref_id=$1
      GROUP BY material_id, batch_id HAVING SUM(qty) <> 0`, [st.id]);
    for (const rr of stageRows) {
      const back = -Number(rr.net);
      await moveBatchLevel(rr.batch_id, rr.material_id, back, qc, oc);
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'adjustment',$3,'job_stage',$4,$5)`,
        [rr.material_id, rr.batch_id, back, st.id, `Variance reversed — ${st.jc_number} — ${reason}`]);
    }

    // 3. Take back the offcut this stage banked, as far as it still exists —
    //    strips already cut into another job stay consumed (the manifest warns).
    for (const lo of banked) {
      const take = Math.min(Number(lo.batch_qty || 0), Number(lo.qty));
      if (take <= 1e-6) continue;
      await moveBatchLevel(lo.batch_id, lo.material_id, -take, qc, oc);
      await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,$2,'adjustment',$3,'job_stage',$4,$5)`,
        [lo.material_id, lo.batch_id, -take, st.id, `Leftover unbanked — ${st.jc_number} — ${reason}`]);
    }

    // 4. Wastage the stage recorded comes back out of the wastage ledger.
    if (Number(st.qty_scrap || 0) > 0) {
      await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                VALUES ($1,'wastage_reversal',$2,'job_stage',$3,$4)`,
        [st.product_id, st.qty_scrap, st.id, `${st.stage} sent back — ${reason}`]);
    }

    // 5. Registers belonging to the run itself. Runs would otherwise survive
    //    (only a stage DELETE cascades) and corrupt the running-balance ceiling.
    await qc('DELETE FROM stage_runs WHERE job_stage_id=$1', [st.id]);
    await qc('DELETE FROM packing_lines WHERE job_stage_id=$1', [st.id]);
    await qc('DELETE FROM pasting_rows WHERE job_stage_id=$1', [st.id]);
    // A cutting completion STAMPS its derived actual onto the card
    // (production.js: `SET sheets_issued = actualParents`), so the figure the
    // planner locked is gone the moment cutting reports. Step 2 above puts the
    // stock back and the stage goes back to pending — but without this the card
    // keeps the floor's number for ever, and the traveler reprints an issue
    // quantity nobody planned. CI-JC-0050 sat at 6,000 against a locked 3,000
    // for two days this way. The discrepancy row is the only record of which
    // way it moved, so unwind it BEFORE the DELETE below. GREATEST clamps at
    // nil rather than trusting the delta blindly.
    const cutTrueUps = await qc(
      'SELECT parent_delta FROM cutting_discrepancies WHERE job_stage_id=$1', [st.id]);
    for (const cd of cutTrueUps) {
      if (!Number(cd.parent_delta)) continue;
      await qc('UPDATE job_cards SET sheets_issued=GREATEST(0, sheets_issued - $1) WHERE id=$2',
        [Math.round(Number(cd.parent_delta)), st.job_card_id]);
      await audit('job_card', st.job_card_id, 'sheets_issued_restored',
        `${st.jc_number} — cutting true-up of ${Number(cd.parent_delta) > 0 ? '+' : ''}${cd.parent_delta} parent sheets reversed with the send-back`,
        qc, user);
    }
    await qc('DELETE FROM cutting_discrepancies WHERE job_stage_id=$1', [st.id]);

    // 6. The stage itself, back to untouched. floor_pos goes with it: it is a
    //    manual override of floor order, and a stage that is no longer on the
    //    floor must rank naturally again when it returns.
    await qc(`
      UPDATE job_stages SET status='pending',
        qty_in=NULL, qty_out=NULL, qty_scrap=0, scrap_reason=NULL, hold_reason=NULL,
        qty_accepted=NULL, qty_rejected=NULL, qty_rework=NULL, inspector=NULL, remarks=NULL,
        pack_boxes=NULL, pack_qty_per_box=NULL,
        operator=NULL, machine_id=NULL, line_clearance=NULL, floor_pos=NULL,
        started_at=NULL, completed_at=NULL
      WHERE id=$1`, [st.id]);

    // 7. A card with nothing running anywhere is 'open' again, and the tools it
    //    holds go back to the rack — the same move the printing auto-return makes.
    const active = await oc(
      'SELECT COUNT(*)::int AS n FROM job_stages WHERE job_card_id=$1 AND status <> \'pending\'', [st.job_card_id]);
    if (active.n === 0) {
      await qc('UPDATE job_cards SET status=\'open\' WHERE id=$1 AND status=\'in_progress\'', [st.job_card_id]);
      const returned = await qc(`
        UPDATE tools SET zone='in_rack', zone_since=now(),
          issued_at=NULL, issued_machine_id=NULL, issued_operator=NULL, issued_job_card_id=NULL
        WHERE issued_job_card_id=$1 RETURNING id`, [st.job_card_id]);
      for (const t of returned) {
        await qc(`INSERT INTO tool_events (tool_id, action, from_zone, to_zone, note, user_name)
                  VALUES ($1,'returned','on_floor','in_rack',$2,$3)`,
          [t.id, `${st.jc_number} sent back to ${move.target} — ${reason}`, user]);
      }
    }

    await audit('job_stage', st.id, 'sent_back',
      `${st.stage} → ${move.target} (was ${st.status}) — ${reason}`, qc, user);
  }

  // One card-level line carrying the TOTAL effect, so the timeline reads as the
  // single act it was rather than N unrelated stage entries.
  const lead = plan.st;
  const summary = manifest.items.map(i => i.text).join(' · ') || 'nothing to compensate';

  // Tell the station that just inherited the work. Nobody watches a queue for
  // a job to reappear in it, so without this the handover is silent and the
  // sheets sit there. Print Planning is not a section, so it routes to planners.
  const crew = move.target === 'print_planning'
    ? await qc("SELECT id FROM users WHERE active=1 AND role IN ('planner','admin')")
    : await qc('SELECT id FROM users WHERE active=1 AND sections @> $1::jsonb',
      [JSON.stringify([move.target])]);
  await notify(crew.map(u => u.id), {
    kind: 'stage_sent_back',
    title: `${lead.jc_number} is back at ${move.target.replace(/_/g, ' ')}`,
    body: `Sent back from ${lead.stage.replace(/_/g, ' ')} by ${user || 'the floor'} — ${reason}`,
    link: move.target === 'print_planning' ? '/print-planning' : `/section/${move.target}`,
    refTable: 'job_cards', refId: lead.job_card_id,
  }, qc);

  // Leave the note on the record's own thread if one exists. Deliberately does
  // NOT create a thread: creating one has membership consequences, and a
  // reverse is not a reason to start a conversation nobody asked for.
  const conv = await oc(
    `SELECT id FROM conversations
     WHERE job_card_id=$1 OR (entity='job_cards' AND entity_id=$1) LIMIT 1`, [lead.job_card_id]);
  if (conv) {
    await qc(`INSERT INTO messages (conversation_id, sender_id, sender_name, kind, body)
              VALUES ($1, NULL, $2, 'system', $3)`,
      [conv.id, user || 'System',
        `${lead.stage.replace(/_/g, ' ')} sent back to ${move.target.replace(/_/g, ' ')} — ${reason}`]);
  }

  await audit('job_card', lead.job_card_id, 'sent_back',
    `${lead.stage} → ${move.target}${plan.gang ? ` · whole gang (${members.length} cards)` : ''} — ${summary} — ${reason}`,
    qc, user);
  return {
    ok: true, from: lead.stage, target: move.target, wasStatus: lead.status,
    jc_number: lead.jc_number, cards: members.length, gang: plan.gang, ...manifest,
  };
}

// ── Walking the WHOLE string back, in one act ────────────────────────────────
// What the floor actually wants when a job is wrong is not four careful hops —
// it is "this is at printing, bring it back to planning". The mechanism stays
// exactly the same (sendStageBack, one station boundary at a time, every ledger
// effect compensated); only the driving changes: instead of refusing and telling
// the planner to do the hops by hand, this does them.
//
// Always takes the LAST non-pending stage, so stageReverseMoves' downstream
// guard is satisfied by construction on every iteration — nothing below the
// stage being left has been touched, because we are walking down from the top.
// That is why this can never orphan work: it is the same safe walk, driven.
//
// The genuine refusals still stand — a closed or split card throws out of
// sendStageBack exactly as before. This bulldozes paperwork, not physics.
export async function reverseChainPreview(jcId, qc = q, oc = one) {
  const rows = await qc(
    `SELECT id, stage, status, seq FROM job_stages
     WHERE job_card_id=$1 AND status <> 'pending' ORDER BY seq DESC`, [jcId]);
  // Every field splitGangReverseBlock reads — the same as a cardForLine row:
  // a finished part (part_of_line_id) and a pasting card (is_assembly) too.
  const jc = await oc(`
    SELECT jc.id, jc.jc_number, jc.status, jc.gang_run_id, jc.order_line_id, jc.parent_job_card_id,
           jc.is_assembly, pj.jc_number AS parent_jc_number, jol.part_of_line_id
    FROM job_cards jc LEFT JOIN job_cards pj ON pj.id=jc.parent_job_card_id
    LEFT JOIN order_lines jol ON jol.id=jc.order_line_id
    WHERE jc.id=$1`, [jcId]);
  // Member JOBS, not cards: a gang normally runs on ONE parent card, so a card
  // count would say "all 1 cards come back together" while two jobs move. A
  // split child is one job (isRunCard).
  const jobs = isRunCard(jc)
    ? (await qc('SELECT COUNT(*)::int AS n FROM order_lines WHERE gang_run_id=$1', [jc.gang_run_id]))[0]?.n ?? 1
    : 1;
  return {
    jc_number: jc?.jc_number || null,
    jc_status: jc?.status || null,
    gang: isRunCard(jc),
    jobs,
    // Set when no reverse can take this card at all — shown instead of a confirm.
    blocked: jc ? splitGangReverseBlock(jc, jc.parent_jc_number) : null,
    // Where the job is RIGHT NOW — the furthest-along station, which is the one
    // the planner recognises ("it is at printing").
    at: rows[0] ? { stage: rows[0].stage, status: rows[0].status } : null,
    // Every station that has to be walked back, in the order it will happen.
    chain: rows.map(r => ({ stage: r.stage, status: r.status })),
    hops: rows.length,
  };
}

export async function unwindJobCardOffFloor(jcId, reason, qc = q, oc = one, user = null) {
  const hops = [];
  // Bounded purely as a runaway guard — a card has a handful of stages, and each
  // pass strictly reduces the non-pending count, so this always terminates well
  // inside the limit. If it ever did not, failing loudly beats looping forever.
  for (let guard = 0; guard < 40; guard++) {
    const active = await oc(
      `SELECT id, stage, status FROM job_stages
       WHERE job_card_id=$1 AND status <> 'pending' ORDER BY seq DESC LIMIT 1`, [jcId]);
    if (!active) return hops;
    const out = await sendStageBack(active.id, reason, qc, oc, user);
    hops.push({ from: out.from, target: out.target, was: out.wasStatus });
  }
  throw Object.assign(
    new Error('Could not clear this job off the floor — too many stages to unwind'), { status: 500 });
}

// Guard for editing a print-planning queue entry in place. Pure. Returns an
// error string when editing is not allowed, else null. Editing is only safe
// while the printing stage has not started and the card is open + not finalised
// — the same rule PUT /job-cards enforces.
export function printQueueEditBlock({ printingStatus, jcStatus, finalised = false } = {}) {
  if (jcStatus === 'closed') return 'Closed job cards cannot be edited';
  if (finalised) return 'This job card is finalised. Reopen it before editing.';
  if (['in_progress', 'hold', 'completed'].includes(printingStatus))
    return 'Reverse this run to edit — printing has already started.';
  return null;
}

// Undo a planning-time FG reservation on a line: restore each lot's consumed
// qty, post a compensating warehouse ledger entry, drop the consumption rows,
// and zero the line's reserved figure. Safe to call when there is none.
export async function releaseFgReservation(lineId, qc = q, oc = one, user = null) {
  const cons = await qc(
    `SELECT fc.id, fc.qty, fc.fg_lot_id, fl.lot_number, fl.product_id, fl.kind
     FROM fg_consumptions fc JOIN fg_lots fl ON fl.id = fc.fg_lot_id
     WHERE fc.order_line_id = $1`, [lineId]);
  if (!cons.length) return;
  const line = await oc('SELECT order_id FROM order_lines WHERE id=$1', [lineId]);
  const ord = line ? await oc('SELECT customer_id FROM orders WHERE id=$1', [line.order_id]) : null;
  for (const c of cons) {
    await qc(`UPDATE fg_lots
              SET consumed_qty = GREATEST(0, consumed_qty - $1),
                  status = CASE WHEN status='consumed' THEN 'verified' ELSE status END
              WHERE id=$2`, [c.qty, c.fg_lot_id]);
    // Same rule as releaseFgConsumption: consuming a LEFTOVER box pushed its
    // pieces into loose fg_stock so the order could dispatch them. The box is
    // whole again now, so take them back out — or the cartons exist twice.
    if (c.kind === 'leftover') await fgReceipt(c.product_id, -c.qty, 'fg_release', c.fg_lot_id, qc);
    await fgMove({
      ref_number: c.lot_number, fg_lot_id: c.fg_lot_id, product_id: c.product_id,
      order_line_id: lineId, order_id: line?.order_id, customer_id: ord?.customer_id,
      qty_in: c.qty, movement_type: 'manual_adjustment', source_module: 'planning',
      created_by: user, remarks: 'FG reservation released on rollback/delete',
    }, qc, oc);
  }
  await qc('DELETE FROM fg_consumptions WHERE order_line_id=$1', [lineId]);
  await qc('UPDATE order_lines SET fg_consumed_qty=0 WHERE id=$1', [lineId]);
  await audit('order_line', lineId, 'fg_reservation_released', `${cons.length} lot reservation(s)`, qc, user);
}

// Force-unwind one job card, whatever state it is in: every ledger effect the
// job had on the plant is compensated, then the card and its stages are
// removed. Used only by the force-delete path — the caller has already shown
// the operator what will be reversed and taken an explicit confirmation.
//   • board/material the job consumed (issue, extra sheets, cut variance)
//     returns to the warehouse batches it came from, as 'adjustment' rows —
//     the original consumption rows stay, so batch history still adds up
//   • banked leftover offcuts are taken back (as far as they still exist)
//   • production wastage rows are removed with the stages they belonged to
//   • FG receipts are reversed out of fg_stock; FG lots born from this job
//     are zeroed in the FG ledger and deleted
//   • issued tools (shade cards, dies) return to the vault
//   • cutting variances, extra-sheet requests, pasting/packing rows go with
//     the stages
export async function forceUnwindJobCard(jcId, reason, qc = q, oc = one, user = null) {
  const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [jcId]);
  if (!jc) return null;
  const stages = await qc('SELECT id, stage, status FROM job_stages WHERE job_card_id=$1', [jc.id]);
  const stageIds = stages.map(s => s.id);
  const active = stages.filter(s => s.status !== 'pending').map(s => s.stage);
  const why = reason || 'order force-deleted';

  // Tools still out against this job return to the rack (same move the
  // printing auto-return makes), with a tool event for the register.
  const returnedTools = await qc(`
    UPDATE tools SET zone='in_rack', zone_since=now(),
      issued_at=NULL, issued_machine_id=NULL, issued_operator=NULL, issued_job_card_id=NULL
    WHERE issued_job_card_id=$1 RETURNING id`, [jc.id]);
  for (const t of returnedTools) {
    await qc(`INSERT INTO tool_events (tool_id, action, from_zone, to_zone, note, user_name)
              VALUES ($1,'returned','on_floor','in_rack',$2,$3)`,
      [t.id, `Job ${jc.jc_number} force-deleted — ${why}`, user]);
  }

  // Net material take per batch (issue + extra sheets + cut-variance true-ups)
  // and hand it back where it came from.
  const nets = await qc(`
    SELECT material_id, batch_id, SUM(qty) AS net FROM stock_movements
    WHERE material_id IS NOT NULL AND batch_id IS NOT NULL
      AND type IN ('consumption','adjustment')
      AND ((ref_type='job_card' AND ref_id=$1) OR (ref_type='job_stage' AND ref_id=ANY($2::int[])))
    GROUP BY material_id, batch_id HAVING SUM(qty) <> 0`, [jc.id, stageIds]);
  let sheetsReturned = 0;
  for (const n of nets) {
    const back = -Number(n.net);                       // consumed nets are negative
    await moveBatchLevel(n.batch_id, n.material_id, back, qc, oc);
    await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'adjustment',$3,'job_card',$4,$5)`,
      [n.material_id, n.batch_id, back, jc.id, `Returned — ${jc.jc_number} ${why}`]);
    if (back > 0) sheetsReturned += back;
  }

  // Take back leftover offcuts this job banked, as far as they still exist —
  // strips already consumed by another job stay consumed. Covers the
  // cutting-time bank (ref_type='job_stage'), the plan-lock bank / true-up
  // (ref_type='order_line', keyed to this card's line) and — for a combined
  // run's card, which has no order line — the run-level plan-lock bank
  // (ref_type='gang_run', bankRunLeftover). Line cards carry a NULL
  // gang_run_id, so the third arm matches nothing for them.
  const banked = await qc(`
    SELECT material_id, batch_id, qty FROM stock_movements
    WHERE type='leftover_in' AND qty > 0
      AND ((ref_type='job_stage' AND ref_id=ANY($1::int[]))
           OR (ref_type='order_line' AND ref_id=$2)
           OR (ref_type='gang_run' AND ref_id=$3))`,
    [stageIds, jc.order_line_id || 0, jc.gang_run_id || 0]);
  for (const lo of banked) {
    const b = await oc('SELECT qty FROM stock_batches WHERE id=$1 FOR UPDATE', [lo.batch_id]);
    const take = Math.min(Number(b?.qty || 0), Number(lo.qty));
    if (take <= 0) continue;
    // The twin of sendStageBack's unbank — same one spelling.
    await moveBatchLevel(lo.batch_id, lo.material_id, -take, qc, oc);
    await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
              VALUES ($1,$2,'adjustment',$3,'job_card',$4,$5)`,
      [lo.material_id, lo.batch_id, -take, jc.id, `Leftover unbanked — ${jc.jc_number} ${why}`]);
  }

  // Reverse the FG receipt out of product stock, then drop the receipt rows —
  // both sides of that entry vanish with the job.
  await clawBackFgReceipt(jc, qc, oc);

  // FG lots born from this batch: zero them in the FG ledger and remove them.
  // The caller has already blocked when another order holds a reservation.
  const lots = await qc('SELECT * FROM fg_lots WHERE job_card_id=$1', [jc.id]);
  for (const lot of lots) {
    const remaining = Math.max(0, Number(lot.qty) - Number(lot.consumed_qty || 0));
    if (remaining > 0) {
      await fgMove({
        ref_number: lot.lot_number, fg_lot_id: lot.id, product_id: lot.product_id,
        qty_out: remaining, movement_type: 'manual_adjustment', source_module: 'warehouse',
        created_by: user, remarks: `Lot removed — ${jc.jc_number} ${why}`,
      }, qc, oc);
    }
    await qc('UPDATE fg_movements SET fg_lot_id=NULL WHERE fg_lot_id=$1', [lot.id]);
    await qc('DELETE FROM fg_consumptions WHERE fg_lot_id=$1', [lot.id]);
    await qc('DELETE FROM fg_lots WHERE id=$1', [lot.id]);
  }

  // Registers that hang off the stages/card, then the stages and the card.
  // (pasting_rows / packing_lines cascade with their job_stage.)
  await qc(`DELETE FROM stock_movements WHERE type IN ('wastage','wastage_reversal')
            AND ref_type='job_stage' AND ref_id=ANY($1::int[])`, [stageIds]);
  await qc('DELETE FROM cutting_discrepancies WHERE job_card_id=$1', [jc.id]);
  await qc('DELETE FROM extra_sheet_requests WHERE job_card_id=$1', [jc.id]);
  await qc('DELETE FROM job_stages WHERE job_card_id=$1', [jc.id]);
  await qc('DELETE FROM job_cards WHERE id=$1', [jc.id]);
  await audit('job_card', jc.id, 'force_deleted',
    `${jc.jc_number} — ${active.length ? `reversed ${active.join(', ')}` : 'no stage had started'}${sheetsReturned ? ` · ${sheetsReturned} sheets returned` : ''} — ${why}`,
    qc, user);
  return { jc_number: jc.jc_number, reversedStages: active, sheetsReturned, lotsRemoved: lots.length };
}

// Unwind every artifact derived from an order line, guarded. mode 'rollback'
// keeps the line and resets it to 'pending'; mode 'delete' also removes the
// line from the sales order. Throws {status:409, blockers:[...]} if unsafe.
// `force` (delete mode only) skips the started-production guards: stages are
// reversed and every derived record removed via forceUnwindJobCard. Dispatched
// quantity and FG reserved by ANOTHER order still block — those have left the
// order's own world. `scopeLineIds`, when given, is the set of line ids being
// deleted in the same operation; a ganged line whose gang-mates fall outside
// that set blocks, so a shared gang run is never half-destroyed.
// A CARTON made in parts (carton-parts.js) first takes each of its part lines
// through this same function, in the same mode — `viaCarton` marks those inner
// calls. Called on a part directly, 'rollback' rolls back its whole carton and
// 'delete' is refused: a part never moves alone.
export async function rollbackLine({ lineId, mode = 'rollback', note = null, force = false, scopeLineIds = null, viaCarton = false }, qc = q, oc = one, user = null) {
  // Peeked before any lock (carton-parts.js contract C8):
  //   • a PART never moves alone — rolling one back rolls back its whole carton
  //     (Planning shows only the parts, so this is how a planner undoes a
  //     carton); deleting one alone is refused;
  //   • a CARTON is locked FOR NO KEY UPDATE, never FOR UPDATE: every second
  //     update of one of its parts re-checks part_of_line_id and share-locks the
  //     carton, and FOR UPDATE would deadlock against it — the gang row's rule.
  const peek = await oc(`SELECT ol.part_of_line_id,
      EXISTS (SELECT 1 FROM order_lines x WHERE x.part_of_line_id = ol.id) AS has_parts
    FROM order_lines ol WHERE ol.id=$1`, [lineId]);
  if (peek?.part_of_line_id && !viaCarton) {
    if (mode === 'delete') {
      const msg = partsChangeBlock(peek);
      const e = new Error(msg);
      e.status = 409; e.blockers = [msg];
      throw e;
    }
    // Say so — the planner clicked ONE part and the whole carton goes back.
    const why = 'Rolling back a part rolls back its whole carton — ';
    try {
      const out = await rollbackLine({ lineId: peek.part_of_line_id, mode, note: note || `from its part line #${lineId}`, force, scopeLineIds }, qc, oc, user);
      const parts = await partLinesOf(peek.part_of_line_id, qc);
      return { ...out, carton_line_id: peek.part_of_line_id,
        message: `${why}${parts.map(p => p.label).join(' + ')} returned to the sales order` };
    } catch (e) {
      if (e.blockers) {
        e.message = why + e.message;
        e.blockers = e.blockers.map(b => why + b);
        if (e.body?.blockers) e.body = { ...e.body, blockers: e.blockers };
      }
      throw e;
    }
  }

  // Gang row first (lockLineGangFirst): leaving a gang can dissolve it — the
  // mate's UPDATE and the run's DELETE below — so the run is locked before this
  // line, the order a push on the mate takes them in.
  const line = await lockLineGangFirst(lineId, qc, oc, { gang: 'NO KEY UPDATE', line: peek?.has_parts ? 'NO KEY UPDATE' : 'UPDATE' });
  if (!line) { const e = new Error('Order line not found'); e.status = 404; throw e; }

  // A split gang child's cartons already exist: rolling its line back deleted
  // the child card and took the line out of the gang while the split parent
  // kept the board it drew — the CI-JC-0317 orphan by another door. Refused
  // before anything else is read or written; only an order force-delete, which
  // takes every gang-mate with it (scopeLineIds), keeps its own rules.
  if (!(force && mode === 'delete')) {
    const card = await cardForLine(line, oc);
    const split = card && splitGangReverseBlock(card, card.parent_jc_number);
    if (split) {
      // Same shape as the other rollback refusals below (the /rollback and
      // order-delete routes read e.blockers), with the code in body as well.
      const e = new Error(split);
      e.status = 409; e.blockers = [split]; e.body = { code: 'SPLIT_GANG_CHILD', blockers: [split] };
      throw e;
    }
  }

  const jc = await oc('SELECT * FROM job_cards WHERE order_line_id=$1', [lineId]);
  const stages = jc ? await qc('SELECT stage, status FROM job_stages WHERE job_card_id=$1', [jc.id]) : [];
  const prPo = await oc(
    `SELECT COUNT(*)::int AS n FROM requisitions WHERE order_line_id=$1 AND purchase_order_id IS NOT NULL`, [lineId]);
  const fgProd = jc ? await oc('SELECT COUNT(*)::int AS n FROM fg_lots WHERE job_card_id=$1', [jc.id]) : { n: 0 };

  const forcing = force && mode === 'delete';
  const blockers = forcing
    ? forceDeleteBlockers({
        dispatchedQty: +line.dispatched_qty || 0,
        fgReservedElsewhere: jc ? (await oc(
          `SELECT COUNT(*)::int AS n FROM fg_consumptions fc
           JOIN fg_lots fl ON fl.id = fc.fg_lot_id
           WHERE fl.job_card_id=$1 AND fc.order_line_id <> $2`, [jc.id, lineId])).n > 0 : false,
        gangOutsideScope: !!(line.gang_run_id && scopeLineIds
          && (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1', [line.gang_run_id]))
             .some(m => !scopeLineIds.has(m.id))),
      })
    : rollbackBlockers({
        stages, prLinkedToPo: prPo.n > 0, fgProduced: fgProd.n > 0, dispatchedQty: +line.dispatched_qty || 0,
      });
  if (blockers.length) { const e = new Error(blockers[0]); e.status = 409; e.blockers = blockers; throw e; }

  // A CARTON made in parts takes its parts with it — each through this same
  // function, so every part's holds, PR and job card are undone exactly as any
  // line's are, under each part's own blockers. First, because the carton row
  // cannot be deleted while a part still points at it (no FK cascade, on
  // purpose). One transaction: a blocked part rolls the whole call back.
  // A refusal below is a plain throw: it undoes the parts already rolled back
  // only because every caller lets it abort the transaction.
  const parts = await partLinesOf(lineId, qc);
  const partNote = `its carton line #${lineId} was ${mode === 'delete' ? 'deleted' : 'rolled back'}${note ? ` — ${note}` : ''}`;
  // Ascending id, like every other multi-line lock.
  for (const part of [...parts].sort((a, b) => a.id - b.id)) {
    try {
      await rollbackLine({ lineId: part.id, mode, note: partNote, force, scopeLineIds, viaCarton: true }, qc, oc, user);
    } catch (e) {
      // Name the part the refusal is about: "Part 2: Cutting is in progress — …".
      if (e.blockers) {
        e.message = `${part.label}: ${e.message}`;
        e.blockers = e.blockers.map(b => `${part.label}: ${b}`);
        if (e.body?.blockers) e.body = { ...e.body, blockers: e.blockers };
      }
      throw e;
    }
  }

  // 1. Release any planning-time FG reservation.
  await releaseFgReservation(lineId, qc, oc, user);

  // 2. Remove the job card and its stages — force-unwound (ledgers
  //    compensated) under force; straight delete for the all-pending card.
  if (jc && forcing) {
    await forceUnwindJobCard(jc.id, note || 'order force-deleted', qc, oc, user);
  } else if (jc) {
    await qc('DELETE FROM job_stages WHERE job_card_id=$1', [jc.id]);
    await qc('DELETE FROM job_cards WHERE id=$1', [jc.id]);
    await audit('job_card', jc.id, 'deleted_by_rollback', jc.jc_number, qc, user);
  }

  // 3. Release every hold this line still owns that clearMixPlan cannot see.
  //
  // clearMixPlan → releaseMixHolds is scoped `job_board_mix_id IS NOT NULL`, so
  // it covers the mix's own mirrors and nothing else. Three kinds survive it:
  // the PR mirror (source='requisition'), a hand-placed Commit, and an engine
  // freeze placed by locking the plan. All three are claims on board made for a
  // cut plan that is being erased below.
  //
  // The PR mirror is the sharpest case. Step 4's DELETE removes the requisition,
  // and board_allocations.requisition_id is ON DELETE SET NULL — so without this
  // the mirror is left ACTIVE pointing at nothing, holding board for a purchase
  // that no longer exists, with no screen anywhere able to give it back. Under
  // mode='delete' the line's own cascade eventually collects it; under
  // mode='rollback' the line lives on and the board is fenced forever.
  //
  // Ordering against step 4 is NOT load-bearing — this matches on order_line_id,
  // so it finds the mirror whether or not the requisition still exists. It runs
  // first so the release is an explicit, audited act with a reason on record,
  // rather than a row silently orphaned by a cascade.
  const stranded = await qc(
    `UPDATE board_allocations
        SET status='released', released_by=$2, released_at=now(),
            release_reason=$3
      WHERE order_line_id=$1 AND status='active' AND job_board_mix_id IS NULL
      RETURNING material_id, qty, source`,
    [lineId, user, mode === 'delete' ? 'line deleted' : 'line rolled back — cut plan voided']);
  for (const a of stranded) {
    await audit('materials', a.material_id, 'board_hold_released',
      `${a.qty} sheets released from order line #${lineId} — `
      + `${a.source === 'requisition' ? 'incoming board' : 'held board'} freed when the plan was voided`,
      qc, user);
  }
  // 4. Delete a line-raised PR that never became a PO. Under force, a PR that
  //    already became a PO is detached instead — the procurement paper trail
  //    (PO, GRN, stock) survives the order.
  await qc('DELETE FROM requisitions WHERE order_line_id=$1 AND purchase_order_id IS NULL', [lineId]);
  if (forcing && prPo.n > 0) {
    await qc('UPDATE requisitions SET order_line_id=NULL WHERE order_line_id=$1', [lineId]);
    await audit('order_line', lineId, 'pr_detached',
      `${prPo.n} requisition(s) detached from deleted line — purchase order kept`, qc, user);
  }

  // 5. Leave any gang: clear the link and dissolve a gang left with <2 members.
  //    Under force, any gang job cards still bound to the run (the parent, or
  //    children of lines not yet processed in this same delete) are unwound
  //    before the run row goes.
  if (line.gang_run_id) {
    await qc("UPDATE order_lines SET gang_run_id=NULL, stock_booking='book' WHERE id=$1", [lineId]);
    const left = await oc('SELECT COUNT(*)::int AS n FROM order_lines WHERE gang_run_id=$1', [line.gang_run_id]);
    if (left.n < 2) {
      await qc("UPDATE order_lines SET gang_run_id=NULL, stock_booking='book' WHERE gang_run_id=$1", [line.gang_run_id]);
      if (forcing) {
        const bound = await qc('SELECT id FROM job_cards WHERE gang_run_id=$1 ORDER BY parent_job_card_id NULLS LAST', [line.gang_run_id]);
        for (const b of bound) await forceUnwindJobCard(b.id, note || 'order force-deleted', qc, oc, user);
      }
      // A merge run's plan-lock leftover bank hangs off the RUN, and this
      // DELETE is the run's last exit — with the row gone there is no re-lock
      // left to reconcile the batches, so they would sit as phantom planned
      // stock forever. Sweep before the row goes; a no-op for gang-kind runs
      // (they never bank) and for a run that banked nothing.
      await unbankRunLeftover(line.gang_run_id, qc, oc, user,
        mode === 'delete' ? 'run dissolved — line deleted' : 'run dissolved — line rolled back');
      await qc('DELETE FROM gang_runs WHERE id=$1', [line.gang_run_id]);
    }
  }

  // 6. Reset all planning/artwork/tooling locks on the line, and take back any
  //    still-planned (LO-PLAN-) board offcut this line banked at plan-lock.
  await unbankPlanningLeftover(lineId, qc, oc, user, mode === 'delete' ? 'line deleted' : 'line rolled back');
  // The mix's ups/covers are frozen against the exact cut plan step 5 is
  // erasing (sheets_required/parent_sheets_required go back to NULL right
  // below), so it cannot survive either mode. For 'rollback' this is the
  // whole fix — the line lives on with a stale mix and an active hold nobody
  // can reach otherwise. For 'delete' the row (and job_board_mix with it) is
  // gone a few lines down regardless via ON DELETE CASCADE, but clearing here
  // first still matters: it releases the mirrored board_allocations hold with
  // a proper reason on record, rather than letting the row vanish silently
  // with the cascade as the only trace.
  await clearMixPlan(lineId, qc, user, mode === 'delete' ? 'line deleted' : 'line rolled back — cut plan voided');
  await qc(`UPDATE order_lines SET
              machine_id=NULL, planned_date=NULL, sheets_required=NULL, parent_sheets_required=NULL,
              wastage_sheets=NULL, spec_override=NULL, leftover_plan=NULL,
              tooling_ok=0, artwork_customer_ok=0, artwork_qa_ok=0, artwork_locked=0
            WHERE id=$1`, [lineId]);
  // A carton made in parts carries no board of its own — its parts do. Held at
  // zero, never NULL, or readiness would price the carton's own master board as
  // demand once the carton reaches pasting (carton-parts.js contract C2).
  if (mode === 'rollback' && parts.length) {
    await qc('UPDATE order_lines SET sheets_required=0, parent_sheets_required=0, wastage_sheets=0 WHERE id=$1', [lineId]);
  }

  if (mode === 'delete') {
    // Null out nullable FK references so the line row can be removed.
    await qc('UPDATE fg_movements SET order_line_id=NULL WHERE order_line_id=$1', [lineId]);
    await qc('UPDATE fg_lots SET order_line_id=NULL WHERE order_line_id=$1', [lineId]);
    await audit('order_line', lineId, 'deleted_entirely', note || `Removed from sales order (was ${line.status})`, qc, user);
    await qc('DELETE FROM order_lines WHERE id=$1', [lineId]);
    return { ok: true, mode, deleted: true, message: 'Item deleted from all stations' };
  }

  await forceLineStatus(lineId, 'pending', note || 'Rolled back to sales order', qc, oc, user);
  await audit('order_line', lineId, 'rolled_back_to_sales_order', note || `was ${line.status}`, qc, user);
  return { ok: true, mode, deleted: false, message: 'Item rolled back to the sales order' };
}

// A carton's PASTING CARD (is_assembly, carton-parts.js) has no Job Card step to
// be pulled back to: what it pastes was cut, printed and die-cut on the part
// cards. One sentence, for pullBackToJobCard and the pull-back route's early
// refusal.
export const pastingCardPullBackRefusal = jcNumber =>
  `${jcNumber} pastes parts made on other job cards — they were cut, printed and die-cut on the part cards, `
  + 'so there is no Job Card step to pull it back to. Use Send back.';

// Pull a job OFF the floor in one act and hand it back to the Job Card station,
// editable. Every ledger effect is compensated by sendStageBack — this only adds
// the un-planning on top, so there is exactly one place that knows how to give
// board back and it is not duplicated here.
//
// "At the Job Card station" is a real state, not a label: PUT /job-cards/:id
// refuses while finalised_at is set, so clearing it IS what makes the card
// editable again. reopenBlock allows that only once no stage has started, which
// is precisely what sendStageBack has just arranged.
export async function pullBackToJobCard(stageId, reason, qc = q, oc = one, user = null) {
  // A split gang CHILD has no Job Card step: its sheets were printed and die-cut
  // on the gang's parent card, and pulling it back used to reopen that SPLIT
  // parent and every partner. Refused before anything is written.
  const child = await oc(`
    SELECT jc.jc_number, jc.parent_job_card_id, jc.is_assembly, pj.jc_number AS parent_jc_number
    FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
    LEFT JOIN job_cards pj ON pj.id=jc.parent_job_card_id
    WHERE js.id=$1`, [stageId]);
  if (isSplitChild(child)) {
    throw Object.assign(new Error(
      `${child.jc_number} is a gang child — its sheets were printed and die-cut on ${child.parent_jc_number}, `
      + 'so there is no Job Card step to pull it back to. Use Send back.'), { status: 409 });
  }
  if (child?.is_assembly) {
    throw Object.assign(new Error(pastingCardPullBackRefusal(child.jc_number)), { status: 409 });
  }
  const out = await sendStageBack(stageId, reason, qc, oc, user);
  const jc = await oc('SELECT id, jc_number, order_line_id, gang_run_id, machine_id FROM job_cards WHERE id=(SELECT job_card_id FROM job_stages WHERE id=$1)', [stageId]);
  if (!jc) return out;

  // The whole gang comes off together — it is one physical run, and a card left
  // finalised on the board while its mates are being edited is the desync
  // sendStageBack already refuses to create. Only RUN cards (isRunCard): a split
  // child never reaches here.
  const cards = isRunCard(jc)
    ? await qc('SELECT id, order_line_id FROM job_cards WHERE gang_run_id=$1 AND order_line_id IS NULL ORDER BY id', [jc.gang_run_id])
    : [{ id: jc.id, order_line_id: jc.order_line_id }];

  // Every card first (in id order — the run's parent before its children),
  // then the lines. A push on a run that already has its card locks that card
  // before the line (lockLineGangFirst); card, line, card, line here could
  // cross it.
  for (const c of cards) {
    await qc(`UPDATE job_cards SET finalised_at=NULL, machine_id=NULL, queue_pos=NULL,
              status=CASE WHEN status='in_progress' THEN 'open' ELSE status END
              WHERE id=$1`, [c.id]);
    await audit('job_card', c.id, 'pulled_to_job_card',
      `Pulled off the floor from ${out.from} — reopened for editing — ${reason}`, qc, user);
  }
  // The planning board reads the press off the LINE too; leaving it set shows
  // a job still assigned to a press it is no longer on.
  const lineIds = cards.map(c => c.order_line_id).filter(Boolean).sort((a, b) => a - b);
  for (const id of lineIds) await qc('UPDATE order_lines SET machine_id=NULL WHERE id=$1', [id]);

  // Whoever owns the Job Card station is the one who has to act on it now.
  const planners = await qc("SELECT id FROM users WHERE active=1 AND role IN ('planner','admin')");
  await notify(planners.map(u => u.id), {
    kind: 'stage_sent_back',
    title: `${jc.jc_number} pulled back to the Job Card`,
    body: `Off the floor from ${out.from} by ${user || 'the plant'} — ${reason}`,
    link: '/job-cards', refTable: 'job_cards', refId: jc.id,
  }, qc);

  return { ...out, target: 'job_card', cards: cards.length, reopened: true };
}

// ─── Day-wise production run log ─────────────────────────────────────────

// Re-derive job_stages.qty_out / qty_scrap from the run log. Called after every
// run insert, edit or delete. A stage with no runs is left alone — that is a
// stage that has not produced yet, not a stage that produced zero.
export async function recalcStageFromRuns(qc, oc, stageId) {
  const runs = await qc(
    'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1 ORDER BY run_date, seq',
    [stageId]
  );
  if (!runs.length) return null;
  const roll = rollupRuns(runs);
  await qc('UPDATE job_stages SET qty_out=$1, qty_scrap=$2 WHERE id=$3',
    [roll.qty_good, roll.qty_scrap, stageId]);
  return roll;
}

// The ONE previous-stage lookup. Nearest earlier stage on the same job card,
// skipping QC — QC inspects, it does not hand material on. Every caller uses
// this rather than reaching for seq−1 directly: a routing is built contiguously
// today, but "the stage before this one" is the actual intent, and a single
// definition is what keeps the floor board, the cap and the completion gate
// from drifting apart.
export async function previousStage(oc, stage) {
  return oc(
    `SELECT * FROM job_stages
      WHERE job_card_id=$1 AND seq < $2 AND stage <> 'qc'
      ORDER BY seq DESC LIMIT 1`,
    [stage.job_card_id, stage.seq]
  );
}

// Everything about what a stage has received, gathered once: the previous
// stage, the extra sheets issued to it, the received quantity in ITS unit, and
// the running-balance ceiling. The decision logic is the pure stageReceived() /
// availableCeiling() pair in stage-runs.js — this is just the DB gather, and it
// is the only place the two are computed, so the figure a station is SHOWN and
// the figure it is ALLOWED to record can never come apart again.
//
// While a stage is open its receipt is live: the previous stage keeps counting
// day by day and this figure follows it. Completing the stage stamps that same
// live figure onto qty_in, and from then on the stamp is the record — a closed
// run keeps the input it actually closed against.
export async function stageReceipt(oc, stageId) {
  const st = await oc('SELECT * FROM job_stages WHERE id=$1', [stageId]);
  if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });

  const prev = await previousStage(oc, st);
  const jc = await oc(
    `SELECT jc.children_per_parent, p.ups FROM job_cards jc
     JOIN products p ON p.id = jc.product_id WHERE jc.id=$1`, [st.job_card_id]);
  const issuedRows = await oc(
    `SELECT COALESCE(SUM(COALESCE(cutting_actual_qty, qty)),0)::int AS parents,
            COALESCE(SUM(COALESCE(issued_stage_qty,
              CASE WHEN $2='cutting' THEN COALESCE(cutting_actual_qty, qty)
                   ELSE COALESCE(cutting_actual_qty, qty) * GREATEST(COALESCE($3::int, 1), 1) END)),0)::int AS units
       FROM extra_sheet_requests WHERE job_stage_id=$1 AND status='issued'`,
    [stageId, st.stage, jc.children_per_parent]
  );

  const r = receiptFor({
    stage: st, prev, ups: jc.ups,
    childrenPerParent: jc.children_per_parent,
    extraParents: issuedRows.parents,
    extraStageQty: issuedRows.units,
  });
  return { stage: st, prev, extraIssued: r.extra_issued, ...r };
}

// The running-balance ceiling on its own — what a stage may still consume.
// Null means uncapped (cutting's own over/under-cut variance flow, and a first
// stage whose input is still deferred).
export async function upstreamAvailable(oc, stageId) {
  return (await stageReceipt(oc, stageId)).ceiling;
}

// A printing run started on a press other than the one Print Planning assigned.
// Legitimate — a press breaks down, the load gets rebalanced — but never silent:
// the planning board still shows the old press, so the switch is audited.
// Only printing has a planned press (job_cards.machine_id).
export const pressOverride = (stage, plannedId, startedId) =>
  stage === 'printing' && plannedId != null && startedId != null
  && Number(plannedId) !== Number(startedId);
