// Orders + Planning + Artwork — the front half of the plant workflow.
import { Router } from 'express';
import { syncPrAllocation } from './procurement.js';
import { plantDateStr, PLANT_TODAY_SQL } from '../plant-calendar.js';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { q, one, tx } from '../db.js';
import { audit, removedLineDetail, outputNumberSql, setLineStatus, sheetsRequired, netProduceQty, readiness, readinessBatch, fgAvailableFromCtx, nextNumber, childFit, parentSheetsRequired, leftoverStrips, chosenStrips, chosenCutsValid, effectiveParent, planLockParent, sizedFit, pinParentOnMasterClear, fgAvailableForLine, fgMatchPredicate, fgMatchedBy, orderTransitionError, qtyBelowDispatchedWarning, rollbackLine, lockGangsFirst, shadeCardsFor, bankPlanningLeftover, unbankPlanningLeftover, unbankRunLeftover, EFF_BOARD_ID, boardClaimLines, mixFor, replaceMixPlan, clearMixPlan, releasePlanLockHolds, stampBoardState, stampPlateState, boardDrawnLineIds, boardHoldCaps, DEFAULT_WASTAGE_SHEETS, partLinesOf, hasPartLines } from '../helpers.js';
import { syncPartLines } from '../carton-parts-db.js';
import { assertSheetUnits } from '../sheet-units.js';
import { scanSheetUnits } from '../sheet-units-scan.js';
import { CARTON_STATUS_SQL } from '../carton-status.js';
import { partsChangeBlock, cartonLineBlock, cartonPrintState } from '../carton-parts.js';
import { setTypeError } from '../set-type.js';
import { readinessLight, lightForJobCards } from '../readiness-light.js';
import { planningResponse, planningScopeOf } from '../planning-scope.js';
import { linePosition, claimsByBoard, boardPosition, heldFor, stockHoldBudget } from '../board-allocation.js';
import { lineRequirement, mixBalance, mixPosition, rowCovers, substitutionFlags, DEFAULT_MIX_REASON } from '../board-mix.js';
import { overIssueAuditText, overIssueRefusal } from '../over-issue-gate.js';
import { sheetYield } from '../over-issue.js';
import { rankBoardMatches } from '../smartmatch.js';
import { planSaveSpec } from '../plan-save.js';
import { toolingDetail, toolingGateOk } from '../tooling-gate.js';
import { gangDetail } from './gangs.js';
import { commitBoardForLine, commitInputs } from './board.js';
import { requireRole, PLANNING_ROLES } from '../auth.js';
import multer from 'multer';
import { extractRows } from '../poparse.js';
import { matchWipRows } from '../wip-match.js';
import { confirmDraftOrder, settleHeldDraft } from './drafts.js';
import { STATUS_SHEET_SCOPE_SQL, LINE_STATUS_SQL, LINE_EDD_SQL, overdueDaysSql, isWipState, wipDateFor } from '../wip-scope.js';
import { eddPlan, eddForRow } from '../wip-edd.js';

const r = Router();

// A line's short travelling note — a batch number, nearly always. Capped at 20
// characters because it is rendered as a badge beside the product on every
// production screen; anything longer stops being a badge and starts wrapping
// rows. Blank becomes NULL so "no note" is one value, not two.
const LINE_REMARK_MAX = 20;
const cleanLineRemark = v => {
  const t = String(v ?? '').trim().slice(0, LINE_REMARK_MAX);
  return t || null;
};
const canPlan = requireRole('planner');
// Planning-side work — planning a line, its zone, its spec/artwork, its tooling,
// its PR and its stock call. The designer and the plant do all of this. The
// SALES-ORDER lifecycle above (create, edit, cancel, delete, status) stays on
// canPlan: widening that would hand every floor login DELETE /orders/:id.
const canPlanWork = requireRole(...PLANNING_ROLES);
const canArtwork = requireRole(...PLANNING_ROLES, 'qc');

// The die NUMBER a job punches on, as TEXT: a gang's own die first (the whole
// run shares one), then the job override, then the master's typed number. Only
// when all three are blank is the number the Tooling Hub record's auto code.
const DIE_TEXT = `COALESCE(CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.die_number, '') END,
                            ol.spec_override->>'die_number', NULLIF(p.die_number,''))`;
// …so the die's RACK ROW has to be found by that code, not off products.tool_id.
// tool_id is set on 2 of ~1600 masters while 828 carry the die as text — and
// every one of those texts is a real tools.code — so a tool_id join resolves the
// die for almost nobody. Worse, where it does resolve it can disagree with the
// number on screen: a job override naming die 44 would print die 1's sheet size.
// So `dc` (joined on the effective text) wins wherever that text exists, and the
// tool_id row is read only when the code IS that row's. Retired dies are not
// filtered out — a job still naming one should show its size, not a blank — and
// tools.code is UNIQUE (tools_code_key), so this join can never fan a line out.
const dieCol = col => `CASE WHEN ${DIE_TEXT} IS NOT NULL THEN dc.${col} ELSE d.${col} END`;

// Effective spec everywhere: a line's job-only overrides (spec_override, the
// "save for this job" branch of the master-update philosophy) win over the
// product master — including the board, so a warehouse stock selection made in
// the planning engine flows through the whole view.
const LINE_VIEW = `
  SELECT ol.*, o.po_number, o.po_date, o.delivery_date, o.customer_id,
         COALESCE(ol.tolerance_pct, c.tolerance_pct, 0) AS eff_tolerance_pct,
         c.name AS customer_name, p.name AS product_name, p.code AS product_code,
         p.internal_carton_code,
         p.party_item_code, p.mrp, p.is_draft AS product_is_draft, o.status AS order_status,
         COALESCE(ol.spec_override->>'party_artwork_code', p.party_artwork_code) AS party_artwork_code,
         -- The output number, from helpers.js outputNumberSql — the same rule
         -- the job cards and the station queues resolve, so the Planning
         -- queue, Artwork and the status sheet all call a job by one number.
         -- Line-driven, so the override is this line's own. The carton's
         -- untouched master value stays available as master_output_number
         -- below for the screens that compare against it.
         ${outputNumberSql({ override: `ol.spec_override->>'output_number'` })} AS output_number,
         CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.output_number, '') END AS run_output_number,
         CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.die_number, '') END AS run_die_number,
         p.party_artwork_code AS master_party_artwork_code,
         p.output_number AS master_output_number,
         COALESCE(ol.spec_override->>'shade_card_number', p.shade_card_number) AS shade_card_number,
         COALESCE(ol.spec_override->>'shade_card_date', p.shade_card_date) AS shade_card_date,
         p.shade_card_number AS master_shade_card_number,
         p.shade_card_date AS master_shade_card_date,
         COALESCE(ol.spec_override->>'coating', p.coating) AS coating,
         COALESCE(ol.spec_override->>'special', p.special) AS special,
         COALESCE((ol.spec_override->>'colors')::int, p.colors) AS colors,
         COALESCE((ol.spec_override->>'ups')::int, p.ups) AS ups,
         p.gsm, p.size,
         COALESCE(ol.spec_override->>'colour_type', p.colour_type) AS colour_type,
         COALESCE(ol.spec_override->>'print_process', p.print_process) AS print_process,
         COALESCE((ol.spec_override->>'cmyk_colours')::int, p.cmyk_colours) AS cmyk_colours,
         COALESCE((ol.spec_override->>'pantone_colours')::int, p.pantone_colours) AS pantone_colours,
         COALESCE(ol.spec_override->>'pantone_codes', p.pantone_codes) AS pantone_codes,
         COALESCE((ol.spec_override->>'metallic_colours')::int, p.metallic_colours) AS metallic_colours,
         COALESCE(ol.spec_override->>'metallic_details', p.metallic_details) AS metallic_details,
         COALESCE(ol.spec_override->>'print_instructions', p.print_instructions) AS print_instructions,
         -- The master's own ink, carried alongside the effective value. Artwork
         -- VERIFIES colour rather than owning it, so its panel needs to say
         -- "this job differs from the master" without being able to overwrite
         -- either. Same shape as master_party_artwork_code / master_output_number.
         p.colour_type AS master_colour_type,
         p.colors AS master_colors,
         p.print_process AS master_print_process,
         p.pantone_codes AS master_pantone_codes,
         p.metallic_details AS master_metallic_details,
         COALESCE(ol.spec_override->>'pasting_type', p.pasting_type) AS pasting_type,
         COALESCE((ol.spec_override->>'emboss')::int, p.emboss) AS emboss,
         COALESCE((ol.spec_override->>'leafing')::int, p.leafing) AS leafing,
         COALESCE(ol.spec_override->>'leafing_colour', p.leafing_colour) AS leafing_colour,
         COALESCE((ol.spec_override->>'wastage_pct')::float, p.wastage_pct) AS wastage_pct,
         COALESCE((ol.spec_override->>'child_l')::float, p.child_l) AS child_l,
         COALESCE((ol.spec_override->>'child_w')::float, p.child_w) AS child_w,
         -- Raw finalised parent size (override wins) so the engine can seed AND
         -- diff it; the folded sheet_l/sheet_w below still falls back to the board.
         COALESCE((ol.spec_override->>'parent_l')::float, p.parent_l) AS parent_l,
         COALESCE((ol.spec_override->>'parent_w')::float, p.parent_w) AS parent_w,
         p.product_type,
         COALESCE(ol.gst_pct, p.gst_pct, gr.rate, 12) AS gst_pct,
         ${EFF_BOARD_ID} AS board_material_id,
         (ol.spec_override->>'board_material_id') IS NOT NULL AS board_overridden,
         p.board_material_id AS master_board_material_id,
         bm.name AS board_name,
         -- Board grade/brand (Saffire, FBB…): the product master's explicit
         -- board_grade when set, else the first word of the board name — so
         -- planning always shows BOTH the grade and the full board (gsm + size).
         COALESCE(NULLIF(p.board_grade,''), NULLIF(split_part(p.board_name,' ',1),''), split_part(bm.name,' ',1)) AS board_grade,
         -- Full board NAME from the master board material (grade + gsm + parent).
         COALESCE(mbm.name, p.board_name) AS master_board_name,
         COALESCE((ol.spec_override->>'parent_l')::float, p.parent_l, bm.sheet_l) AS sheet_l,
         COALESCE((ol.spec_override->>'parent_w')::float, p.parent_w, bm.sheet_w) AS sheet_w,
         -- sheet_l/_w above stay the FOLDED parent — the sheet the plan cuts on.
         -- These are the board's OWN sheet, which the planning engine needs to
         -- judge a parent against: seeded from the folded pair, its "board" was
         -- the saved parent itself, so SW-544's fossil 22×28 (its old board's
         -- sheet, left on the 23×38 board) was measured against 22×28 and never
         -- warned (19 Sep 2026).
         bm.sheet_l AS board_sheet_l, bm.sheet_w AS board_sheet_w,
         -- Die/Block numbers: explicit job/master text wins; the Tooling Hub
         -- record's auto code (DIE-…/BLK-…) is the fallback when none is set.
         COALESCE(${DIE_TEXT}, d.code) AS die_number,
         NULLIF(p.die_number,'') AS master_die_number,
         -- What that number MEANS, read off the die's own rack record: the sheet
         -- size the die is built for, and how many cartons it blanks out of one
         -- sheet. Planning prints both under the number, because two jobs can
         -- share a board and a coating and still need different dies at
         -- punching — and "die 33" on its own never said whether it fits.
         ${dieCol('ups')} AS die_ups,
         NULLIF(${dieCol('sheet_size')},'') AS die_sheet_size,
         -- The die's TYPE, as distinct from its number. The legacy dies rack
         -- carried die_type; that column was folded into tools.title by the
         -- Tooling Hub migration, so the title is where a die's type lives now.
         NULLIF(${dieCol('title')},'') AS die_type,
         COALESCE(ol.spec_override->>'block_number', NULLIF(p.block_number,''),
                  (SELECT t.code FROM tools t WHERE t.product_id=p.id AND t.family='block' AND t.active=1 ORDER BY t.id LIMIT 1)) AS block_number,
         NULLIF(p.block_number,'') AS master_block_number,
         p.tool_id, m.name AS machine_name,
         -- Whether the board above was CHOSEN or merely parked. A product raised
         -- before its board was known sits on a placeholder, and every board
         -- column here resolves through the material join, so the placeholder
         -- reads exactly like a real decision. The board is not nulled: it is
         -- functionally in play (readiness counts stock against it, and the job
         -- would run on it), so the screens must keep agreeing with what
         -- readiness computed. Only the DISPLAY is held back — see Planning's
         -- and Artwork's board columns, which render a dash off this flag.
         COALESCE(p.spec_incomplete, 0) AS spec_incomplete,
         -- A plan that has been SAVED but not locked. The engine's Save writes
         -- every figure a lock writes and deliberately leaves the line in To
         -- Plan (see POST /order-lines/:id/plan) so a half-finished plan claims
         -- no board and reaches no station — which also means there is no draft
         -- column to read. This pair is what tells a saved plan from one nobody
         -- has opened: a lock always moves the status off 'pending', so a
         -- pending line that already carries a written parent requirement can
         -- only have got there through a save. Both halves are load-bearing —
         -- seeded and legacy 'planned' rows carry a NULL requirement, and a
         -- rollback nulls the column while returning the line to pending, which
         -- correctly reads as "not saved" again.
         -- The rule lives HERE rather than in the client so the queue's badge
         -- and its filter cannot drift apart, and so an explicit draft column,
         -- when it arrives, replaces exactly one line of SQL.
         -- A carton made in parts is never a draft: its 0/0/0 figures are
         -- "no board of its own" (carton-parts.js C2), not a saved plan.
         (ol.status = 'pending' AND ol.parent_sheets_required IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM order_lines xd WHERE xd.part_of_line_id = ol.id)) AS plan_draft,
         -- Carton made in parts (carton-parts.js): a PART line names its carton;
         -- a CARTON line knows it has parts. The line's own remembered label and
         -- pieces per carton win (C9); the master fills in for an older line.
         ol.part_of_line_id, COALESCE(ol.part_label, pp.label) AS part_label,
         COALESCE(ol.part_per_carton, pp.per_carton) AS part_per_carton,
         po.code AS outer_code, po.name AS outer_name,
         EXISTS (SELECT 1 FROM order_lines xl WHERE xl.part_of_line_id = ol.id) AS has_parts,
         gg.gang_number, gg.kind AS run_kind
  FROM order_lines ol
  JOIN orders o   ON o.id = ol.order_id
  JOIN customers c ON c.id = o.customer_id
  JOIN products p ON p.id = ol.product_id
  JOIN materials bm ON bm.id = ${EFF_BOARD_ID}
  LEFT JOIN materials mbm ON mbm.id = p.board_material_id
  LEFT JOIN tools d ON d.id = p.tool_id
  LEFT JOIN gst_rates gr ON gr.product_type = p.product_type
  LEFT JOIN machines m ON m.id = ol.machine_id
  LEFT JOIN gang_runs gg ON gg.id = ol.gang_run_id
  -- Must come after gang_runs: DIE_TEXT reads gg, and a LEFT JOIN's ON can only
  -- see tables already joined above it.
  LEFT JOIN tools dc ON dc.family = 'die' AND dc.code = ${DIE_TEXT}
  LEFT JOIN order_lines olo ON olo.id = ol.part_of_line_id
  LEFT JOIN products po ON po.id = olo.product_id
  LEFT JOIN product_parts pp ON pp.outer_product_id = olo.product_id AND pp.part_product_id = ol.product_id`;

// Resolve the GST % to store on an order line: an explicit override wins,
// else the product's own rate, else the default for its type (from the master).
const resolveGst = (explicit, prod) => {
  const e = explicit === '' || explicit == null ? null : Number(explicit);
  if (e != null && Number.isFinite(e)) return Math.round(e);
  if (prod.gst_pct != null) return prod.gst_pct;
  if (prod.type_gst != null) return prod.type_gst;
  return null; // leave null → billing falls back to product/default at invoice time
};

// What an order's lines say about cartons made in parts (carton-parts.js), as
// warnings — never refusals: a customer can order a carton twice. A carton on
// two lines is how PO 02545 booked its carton twice (its parts typed as lines);
// a part on a line of its own is a part ordered without its carton.
async function orderPartsWarnings(orderId, qc) {
  const twice = await qc(`
    SELECT p.code, COUNT(*)::int AS n FROM order_lines ol JOIN products p ON p.id = ol.product_id
     WHERE ol.order_id=$1 AND ol.part_of_line_id IS NULL AND ol.status <> 'cancelled'
       AND EXISTS (SELECT 1 FROM product_parts pp WHERE pp.outer_product_id = ol.product_id)
     GROUP BY p.code HAVING COUNT(*) > 1 ORDER BY p.code`, [orderId]);
  const alone = await qc(`
    SELECT p.code, string_agg(DISTINCT op.code, ', ' ORDER BY op.code) AS cartons
      FROM order_lines ol JOIN products p ON p.id = ol.product_id
      JOIN product_parts pp ON pp.part_product_id = ol.product_id
      JOIN products op ON op.id = pp.outer_product_id
     WHERE ol.order_id=$1 AND ol.part_of_line_id IS NULL AND ol.status <> 'cancelled'
     GROUP BY p.code ORDER BY p.code`, [orderId]);
  return [
    ...twice.map(r => `${r.code} is made in parts and is on ${r.n} lines of this order — order it once unless the customer really ordered it twice`),
    ...alone.map(r => `${r.code} is a part of ${r.cartons} — order the carton`),
  ];
}

// Closing a whole order cancels its open lines. A carton made in parts goes
// only if its parts can (partsChangeBlock) — so say which carton and why before
// any line is touched, never a bare "Invalid status change" from a part.
async function cartonCancelBlock(orderId, qc) {
  const cartons = await qc(`
    SELECT ol.*, p.code FROM order_lines ol JOIN products p ON p.id = ol.product_id
     WHERE ol.order_id=$1 AND ol.part_of_line_id IS NULL AND ol.status NOT IN ('dispatched','cancelled')
       AND EXISTS (SELECT 1 FROM order_lines x WHERE x.part_of_line_id = ol.id)
     ORDER BY ol.id`, [orderId]);
  for (const c of cartons) {
    const block = partsChangeBlock(c, await partLinesOf(c.id, qc));
    if (block) return `${c.code}: ${block}`;
  }
  return null;
}

// ── Orders ──────────────────────────────────────────────────────────────────
r.get('/orders', async (_req, res, next) => {
  try {
    res.json(await q(`
      SELECT o.*, c.name AS customer_name, c.segment,
        -- A part line is internal (carton-parts.js): the customer ordered the
        -- carton, so an order's line count and quantities count it once.
        (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id=o.id AND ol.part_of_line_id IS NULL) AS line_count,
        (SELECT COALESCE(SUM(ol.qty*ol.rate),0) FROM order_lines ol WHERE ol.order_id=o.id AND ol.status!='cancelled' AND ol.part_of_line_id IS NULL) AS value,
        (SELECT COALESCE(SUM(ol.qty),0)::int FROM order_lines ol WHERE ol.order_id=o.id AND ol.status!='cancelled' AND ol.part_of_line_id IS NULL) AS ordered_qty,
        (SELECT COALESCE(SUM(ol.dispatched_qty),0)::int FROM order_lines ol WHERE ol.order_id=o.id AND ol.status!='cancelled' AND ol.part_of_line_id IS NULL) AS fulfilled_qty,
        -- Basic value (rate is ex-GST) of the pieces still to dispatch, line by
        -- line, so a PO with items at different rates is valued exactly.
        (SELECT COALESCE(SUM(ol.rate*GREATEST(0, ol.qty-COALESCE(ol.dispatched_qty,0))),0) FROM order_lines ol WHERE ol.order_id=o.id AND ol.status!='cancelled' AND ol.part_of_line_id IS NULL) AS open_value,
        -- Products on this order still flagged as new masters (is_draft): the
        -- intake created them with the PO, and they are confirmed with it.
        (SELECT COUNT(DISTINCT ol.product_id)::int FROM order_lines ol JOIN products p ON p.id=ol.product_id
          WHERE ol.order_id=o.id AND ol.part_of_line_id IS NULL AND ol.status!='cancelled' AND p.is_draft=1) AS new_master_count,
        -- Every line's product & artwork identifiers, folded into the row so the
        -- Sales Orders search matches by product name, code, artwork or output
        -- number — not just PO/customer. Consumed by the table's deep search.
        (SELECT string_agg(DISTINCT concat_ws(' ',
              p.name, p.code, p.internal_carton_code,
              COALESCE(ol.spec_override->>'party_artwork_code', p.party_artwork_code),
              COALESCE(ol.spec_override->>'output_number', p.output_number), p.size), ' ')
         FROM order_lines ol JOIN products p ON p.id=ol.product_id
         WHERE ol.order_id=o.id) AS search_blob
      FROM orders o JOIN customers c ON c.id=o.customer_id
      ORDER BY o.id DESC`));
  } catch (e) { next(e); }
});

r.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await one(`
      SELECT o.*, c.name AS customer_name, c.city, c.gstin FROM orders o
      JOIN customers c ON c.id=o.customer_id WHERE o.id=$1`, [req.params.id]);
    if (!order) return res.status(404).json({ error: 'Not found' });
    order.lines = await q(`${LINE_VIEW} WHERE ol.order_id=$1 ORDER BY ol.id`, [req.params.id]);
    res.json(order);
  } catch (e) { next(e); }
});

r.post('/orders', canPlan, async (req, res, next) => {
  try {
    const { po_number, customer_id, po_date, delivery_date, notes, lines } = req.body;
    if (!po_number || !customer_id || !lines?.length) {
      return res.status(400).json({ error: 'PO number, customer and at least one line are required' });
    }
    const saved = await tx(async (qc, oc) => {
      // A carton's parts list saved at this same instant must not miss this line
      // (carton-parts.js): the parts save holds this lock exclusively. Taken
      // FIRST, before the order row — taken later it deadlocks against the
      // save, which locks each order after this lock.
      await qc(`SELECT pg_advisory_xact_lock_shared(hashtext('product_parts'))`);
      const [o] = await qc(
        `INSERT INTO orders (po_number, customer_id, po_date, delivery_date, notes)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [po_number, customer_id, po_date || plantDateStr(), delivery_date || null, notes || null]);
      // Tolerance snapshot: the customer's dispatch tolerance at order entry is
      // frozen on each line, so later master edits never alter old orders.
      const cust = await oc('SELECT tolerance_pct FROM customers WHERE id=$1', [customer_id]);
      const tol = cust?.tolerance_pct ?? 0;
      for (const l of lines) {
        if (!l.product_id || !l.qty) throw Object.assign(new Error('Each line needs a product and quantity'), { status: 400 });
        const prod = await oc(`
          SELECT p.rate, p.gst_pct, gr.rate AS type_gst
          FROM products p LEFT JOIN gst_rates gr ON gr.product_type = p.product_type
          WHERE p.id=$1`, [l.product_id]);
        const [made] = await qc('INSERT INTO order_lines (order_id, product_id, qty, rate, gst_pct, tolerance_pct, line_remark) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
          [o.id, l.product_id, l.qty, l.rate ?? prod?.rate ?? 0, resolveGst(l.gst, prod || {}), tol, cleanLineRemark(l.line_remark)]);
        // A carton made in parts gets its hidden part lines now (carton-parts.js).
        await syncPartLines(made.id, qc, oc, req.user.name);
      }
      await audit('order', o.id, 'create', po_number, qc, req.user.name);
      return { id: o.id, warnings: await orderPartsWarnings(o.id, qc) };
    });
    const order = await one('SELECT * FROM orders WHERE id=$1', [saved.id]);
    if (saved.warnings.length) order.warnings = saved.warnings;
    res.json(order);
  } catch (e) { next(e); }
});

r.put('/orders/:id', canPlan, async (req, res, next) => {
  try {
    const { po_number, customer_id, po_date, delivery_date, notes, lines = [] } = req.body;
    if (!po_number || !customer_id || !lines.length) {
      return res.status(400).json({ error: 'PO number, customer and at least one line are required' });
    }

    const orderId = +req.params.id;
    const warnings = [];
    await tx(async (qc, oc) => {
      // A carton's parts list saved at this same instant must not miss this line
      // (carton-parts.js): the parts save holds this lock exclusively. Taken
      // FIRST, before the order row — taken later it deadlocks against the
      // save, which locks each order after this lock.
      await qc(`SELECT pg_advisory_xact_lock_shared(hashtext('product_parts'))`);
      const order = await oc('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });

      const customer = await oc('SELECT id FROM customers WHERE id=$1', [customer_id]);
      if (!customer) throw Object.assign(new Error('Customer not found'), { status: 400 });

      await qc(
        `UPDATE orders
         SET po_number=$1, customer_id=$2, po_date=$3, delivery_date=$4, notes=$5
         WHERE id=$6`,
        [po_number, customer_id, po_date || plantDateStr(), delivery_date || null, notes || null, orderId]);

      // Part lines are never in the payload (the edit form never carries them),
      // and the removal loop below must never see them — they follow their
      // carton through syncPartLines, or leave with it through rollbackLine.
      const existing = await qc('SELECT * FROM order_lines WHERE order_id=$1 AND part_of_line_id IS NULL ORDER BY id', [orderId]);
      const keepIds = [];
      const codeOf = new Map();   // kept line → its product code, to name it in a part-line warning
      // The lines THIS save made, or whose qty, batch or product it changed. A
      // carton's line stays pending until its pasting card exists, so its sync
      // would otherwise repeat the same "Part 2 is already in production…" on
      // every edit of the order, even of another line. Every line still syncs;
      // only these speak. (The parts save and the shortage re-raise keep every
      // warning — there they are the point.)
      const saidFor = new Set();
      // A tab opened before this order had part lines can send them back: they
      // follow their carton, so they are skipped — never a 404 for the planner.
      const ownParts = new Set((await qc(
        'SELECT id FROM order_lines WHERE order_id=$1 AND part_of_line_id IS NOT NULL', [orderId])).map(r => r.id));

      for (const l of lines) {
        if (l.id && ownParts.has(+l.id)) continue;
        if (!l.product_id || !l.qty) throw Object.assign(new Error('Each line needs a product and quantity'), { status: 400 });
        const product = await oc(`
          SELECT p.id, p.code, p.rate, p.customer_id, p.gst_pct, gr.rate AS type_gst
          FROM products p LEFT JOIN gst_rates gr ON gr.product_type = p.product_type
          WHERE p.id=$1`, [l.product_id]);
        if (!product || String(product.customer_id) !== String(customer_id)) {
          throw Object.assign(new Error('Every product must belong to the selected customer'), { status: 400 });
        }

        const qty = Math.round(+l.qty);
        const rate = l.rate === undefined || l.rate === '' ? product.rate ?? 0 : +l.rate;
        const gst = resolveGst(l.gst, product);
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate)) {
          throw Object.assign(new Error('Line quantity and rate must be valid'), { status: 400 });
        }

        if (l.id) {
          const current = existing.find(x => x.id === +l.id);
          if (!current) throw Object.assign(new Error('Order line not found'), { status: 404 });
          // Saving UNDER what already shipped warns; it never refuses. This
          // route re-validates every line in the payload, so the old throw let
          // one within-tolerance over-delivery freeze the whole order against
          // any edit — including on lines that had never shipped a piece. See
          // qtyBelowDispatchedWarning for the full account.
          const warn = qtyBelowDispatchedWarning(current, qty);
          if (warn) {
            warnings.push(`${product.code || product.id}: ${warn}`);
            await audit('order_line', current.id, 'qty_below_dispatched',
              `${current.qty} → ${qty}, ${current.dispatched_qty} dispatched`, qc, req.user.name);
          }
          // A carton made in parts never turns into another product in an edit:
          // its parts (and their board) belong to this product, and a blocked
          // removal would leave the old parts under the new product. Remove the
          // line (rollbackLine stops at each part's blockers) and add the new one.
          if (+product.id !== +current.product_id && (await partLinesOf(current.id, qc)).length) {
            const was = await oc('SELECT code FROM products WHERE id=$1', [current.product_id]);
            throw Object.assign(new Error(`${was?.code ?? 'This carton'} is made in parts — it cannot change product in an edit; remove the line and add ${product.code || 'the new product'} instead`), { status: 409 });
          }
          const remark = cleanLineRemark(l.line_remark);
          if (qty !== +current.qty || remark !== (current.line_remark ?? null) || +product.id !== +current.product_id) {
            saidFor.add(current.id);
          }
          await qc('UPDATE order_lines SET product_id=$1, qty=$2, rate=$3, gst_pct=$4, line_remark=$6 WHERE id=$5',
            [product.id, qty, rate, gst, current.id, remark]);
          keepIds.push(current.id);
          codeOf.set(current.id, product.code || product.id);
        } else {
          const cust = await oc('SELECT tolerance_pct FROM customers WHERE id=$1', [customer_id]);
          const [created] = await qc(
            'INSERT INTO order_lines (order_id, product_id, qty, rate, gst_pct, tolerance_pct, line_remark) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
            [orderId, product.id, qty, rate, gst, cust?.tolerance_pct ?? 0, cleanLineRemark(l.line_remark)]);
          keepIds.push(created.id);
          codeOf.set(created.id, product.code || product.id);
          saidFor.add(created.id);
        }
      }

      for (const line of existing) {
        if (keepIds.includes(line.id)) continue;
        const removed = await oc('SELECT code, name FROM products WHERE id=$1', [line.product_id]);
        // A carton made in parts leaves through rollbackLine, which takes each of
        // its parts with it — holds, PRs and cards undone the one audited way,
        // under each part's own blockers (carton-parts.js contract C8). Audited
        // like a plain line (product · qty · was status), and a refusal names
        // the carton: an edit can remove several.
        if ((await partLinesOf(line.id, qc)).length) {
          try {
            await rollbackLine({ lineId: line.id, mode: 'delete', note: removedLineDetail(line, removed) }, qc, oc, req.user.name);
          } catch (e) {
            if (e.blockers) e.message = `${removed?.code ?? line.product_id}: ${e.message}`;
            throw e;
          }
          continue;
        }
        const job = await oc('SELECT id FROM job_cards WHERE order_line_id=$1 LIMIT 1', [line.id]);
        if (line.dispatched_qty > 0 || job) {
          throw Object.assign(new Error('Cannot remove lines that already have dispatch or job card activity'), { status: 400 });
        }
        // Audit BEFORE the DELETE, and put the product and quantity in the
        // detail: this loop drops every line the payload omitted, so a partial
        // save silently removes booked demand. Without this the only trace was
        // one order/update row, and what left had to be reconstructed from
        // gaps in the id sequence. Same action verb as rollbackLine's delete,
        // so one timeline entry covers both ways a line can leave an order.
        await audit('order_line', line.id, 'deleted_entirely',
          removedLineDetail(line, removed), qc, req.user.name);
        await qc('DELETE FROM order_lines WHERE id=$1', [line.id]);
      }

      // Qty / batch / product changes follow onto each carton's part lines. A
      // warning names its carton: two cartons on one order can each have a Part 1.
      for (const id of keepIds) {
        const s = await syncPartLines(id, qc, oc, req.user.name);
        if (saidFor.has(id)) warnings.push(...s.warnings.map(w => `${codeOf.get(id)}: ${w}`));
      }
      warnings.push(...await orderPartsWarnings(orderId, qc));

      await audit('order', orderId, 'update', po_number, qc, req.user.name);
    });

    const updated = await one(`
      SELECT o.*, c.name AS customer_name, c.city, c.gstin FROM orders o
      JOIN customers c ON c.id=o.customer_id WHERE o.id=$1`, [orderId]);
    updated.lines = await q(`${LINE_VIEW} WHERE ol.order_id=$1 ORDER BY ol.id`, [orderId]);
    if (warnings.length) updated.warnings = warnings;
    res.json(updated);
  } catch (e) { next(e); }
});

// ONE transaction, and it has to be.
//
// setLineStatus now releases this line's board freeze alongside the status
// flip. Run on the pool those are two independent autocommit statements, and a
// crash between them leaves a CANCELLED line still holding board — with
// LINE_TRANSITIONS.cancelled empty the line is terminal, so no route will ever
// run a release for it again and the sheets are fenced off for good. That is
// precisely the phantom the freeze exists to remove, reintroduced by its own
// cleanup path.
//
// The two bulk-cancel paths already run inside tx(); this single-line route was
// the one that did not.
r.post('/order-lines/:id/cancel', canPlan, async (req, res, next) => {
  try {
    res.json(await tx(async (qc, oc) => {
      const lineId = +req.params.id;
      // Locked before its parts are read: a parts save converting this carton
      // holds the line while it inserts the part lines, so the list read below
      // is the one it committed — never an empty list that leaves new part
      // lines pending under a cancelled carton. NO KEY UPDATE, as rollbackLine
      // takes a carton: a part's own second update share-locks it.
      const line = await oc('SELECT * FROM order_lines WHERE id=$1 FOR NO KEY UPDATE', [lineId]);
      // A carton made in parts cancels with its parts; a part never alone
      // (carton-parts.js). setLineStatus releases a planned part's holds. Its
      // part lines are locked too, in id order, BEFORE their statuses are read:
      // a push or plan on a part in flight is waited for and then seen — never
      // overwritten with 'cancelled' by the loop below.
      if (line) await qc('SELECT id FROM order_lines WHERE part_of_line_id=$1 ORDER BY id FOR NO KEY UPDATE', [line.id]);
      const partLines = line ? await partLinesOf(line.id, qc) : [];
      const partBlock = line && partsChangeBlock(line, partLines);
      if (partBlock) throw Object.assign(new Error(partBlock), { status: 409 });
      const out = await setLineStatus(lineId, 'cancelled', qc, oc, req.user.name);
      for (const p of partLines) await setLineStatus(p.id, 'cancelled', qc, oc, req.user.name);
      return out;
    }));
  } catch (e) { next(e); }
});

// Station rollback / delete. mode 'rollback' returns the line to the sales
// order (fresh, pending); mode 'delete' removes it from the order entirely.
// Blocked (409 + { blockers }) when real downstream activity exists.
r.post('/order-lines/:id/rollback', canPlan, async (req, res, next) => {
  try {
    const mode = req.body.mode === 'delete' ? 'delete' : 'rollback';
    const note = (req.body.note || '').trim() || null;
    const result = await tx((qc, oc) => rollbackLine({ lineId: +req.params.id, mode, note }, qc, oc, req.user.name));
    res.json(result);
  } catch (e) {
    if (e.blockers) return res.status(409).json({ error: e.message, blockers: e.blockers, ...(e.body?.code ? { code: e.body.code } : {}) });
    next(e);
  }
});

// Cancel / close a whole order. Its still-open lines (anything not yet dispatched)
// are cancelled too; already-dispatched lines stay as-is. Lands in the Closed tab.
r.post('/orders/:id/cancel', canPlan, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    await tx(async (qc, oc) => {
      const o = await oc('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (o.status === 'cancelled') throw Object.assign(new Error('Order is already closed'), { status: 409 });
      const cartonBlock = await cartonCancelBlock(o.id, qc);
      if (cartonBlock) throw Object.assign(new Error(cartonBlock), { status: 409 });
      // Cancel the lines that have not shipped; leave dispatched ones intact.
      const openLines = await qc(
        `SELECT id FROM order_lines WHERE order_id=$1 AND status NOT IN ('dispatched','cancelled')`, [o.id]);
      for (const l of openLines) await setLineStatus(l.id, 'cancelled', qc, oc, req.user.name);
      await qc(`UPDATE orders SET status='cancelled'${reason ? ', notes=COALESCE(notes,\'\') || $2' : ''} WHERE id=$1`,
        reason ? [o.id, `\n[closed] ${reason}`] : [o.id]);
      await audit('order', o.id, 'cancel', reason || null, qc, req.user.name);
    });
    res.json(await one(`SELECT o.*, c.name AS customer_name FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=$1`, [req.params.id]));
  } catch (e) { next(e); }
});

// Everything a delete would have to touch, gathered read-only. `hard_blockers`
// stop even a force delete (goods shipped, FG reserved by another order, a
// gang shared with another order). `reversals` is what force will undo on its
// own; `deletes` is what disappears. The dialog shows all three and only then
// asks for the confirmation.
async function deletePreview(orderId) {
  const o = await one('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!o) return null;
  const hard = [];
  const reversals = [];
  const deletes = [];

  const dispatched = await one('SELECT COUNT(*)::int AS n FROM dispatches WHERE order_id=$1', [orderId]);
  if (dispatched.n > 0)
    hard.push(`${dispatched.n} dispatch challan(s) exist — goods that already left the plant cannot be deleted`);

  const lines = await q(`
    SELECT ol.id, ol.gang_run_id, ol.dispatched_qty, ol.part_of_line_id, p.name AS product_name
    FROM order_lines ol JOIN products p ON p.id=ol.product_id
    WHERE ol.order_id=$1 ORDER BY ol.id`, [orderId]);
  const lineIds = new Set(lines.map(l => l.id));
  // The items are what the customer ordered: a carton made in parts is one,
  // however many part lines it carries (their cards and blockers still count below).
  deletes.push(`Sales order ${o.po_number} with ${lines.filter(l => !l.part_of_line_id).length} item(s)`);

  const seenGangs = new Set();
  const seenCards = new Set();
  for (const l of lines) {
    if (+l.dispatched_qty > 0)
      hard.push(`${l.product_name}: ${l.dispatched_qty} pcs already dispatched`);

    // The line's own card — or, before the die-cutting split, its gang parent.
    const cards = await q(`
      SELECT * FROM job_cards WHERE order_line_id=$1
      UNION
      SELECT jc.* FROM job_cards jc WHERE $2::int IS NOT NULL AND jc.gang_run_id=$2 AND jc.order_line_id IS NULL`,
      [l.id, l.gang_run_id]);
    for (const jc of cards) {
      if (seenCards.has(jc.id)) continue;
      seenCards.add(jc.id);
      const stages = await q(`SELECT stage, status FROM job_stages WHERE job_card_id=$1 AND status <> 'pending' ORDER BY seq`, [jc.id]);
      for (const s of stages)
        reversals.push(`${jc.jc_number}: ${s.stage.replace(/_/g, ' ')} (${s.status.replace(/_/g, ' ')}) will be reversed`);
      const board = await one(`
        SELECT COALESCE(-SUM(qty),0)::int AS n FROM stock_movements
        WHERE material_id IS NOT NULL AND type IN ('consumption','adjustment')
          AND ((ref_type='job_card' AND ref_id=$1)
            OR (ref_type='job_stage' AND ref_id IN (SELECT id FROM job_stages WHERE job_card_id=$1)))`, [jc.id]);
      if (board.n > 0) reversals.push(`${jc.jc_number}: ${board.n} board sheet(s) return to the warehouse`);
      const lots = await one('SELECT COUNT(*)::int AS n FROM fg_lots WHERE job_card_id=$1', [jc.id]);
      if (lots.n > 0) reversals.push(`${jc.jc_number}: ${lots.n} FG lot(s) will be removed from FG stock`);
      const foreign = await one(`
        SELECT COUNT(*)::int AS n FROM fg_consumptions fc JOIN fg_lots fl ON fl.id=fc.fg_lot_id
        WHERE fl.job_card_id=$1 AND fc.order_line_id <> ALL($2::int[])`, [jc.id, [...lineIds]]);
      if (foreign.n > 0) hard.push(`${jc.jc_number}: finished goods are reserved by another order — release that first`);
      const tools = await one('SELECT COUNT(*)::int AS n FROM tools WHERE issued_job_card_id=$1', [jc.id]);
      if (tools.n > 0) reversals.push(`${jc.jc_number}: ${tools.n} issued tool(s) return to the vault`);
      deletes.push(`Job card ${jc.jc_number} and its stage history`);
    }

    if (l.gang_run_id && !seenGangs.has(l.gang_run_id)) {
      seenGangs.add(l.gang_run_id);
      const members = await q('SELECT id FROM order_lines WHERE gang_run_id=$1', [l.gang_run_id]);
      if (members.some(m => !lineIds.has(m.id)))
        hard.push(`${l.product_name} is ganged with another order’s job — remove it from the gang first`);
    }

    const prs = await q('SELECT pr_number, purchase_order_id FROM requisitions WHERE order_line_id=$1', [l.id]);
    for (const pr of prs) {
      if (pr.purchase_order_id) reversals.push(`${pr.pr_number}: detached from its purchase order (the PO and any GRN stay)`);
      else deletes.push(`Purchase requisition ${pr.pr_number}`);
    }
    const fgRes = await one('SELECT COUNT(*)::int AS n FROM fg_consumptions WHERE order_line_id=$1', [l.id]);
    if (fgRes.n > 0) reversals.push(`${l.product_name}: reserved FG stock is released back to the warehouse`);
  }

  return {
    po_number: o.po_number,
    hard_blockers: [...new Set(hard)],
    reversals: [...new Set(reversals)],
    deletes: [...new Set(deletes)],
    force_required: reversals.length > 0,
  };
}

r.get('/orders/:id/delete-preview', canPlan, async (req, res, next) => {
  try {
    const p = await deletePreview(+req.params.id);
    if (!p) return res.status(404).json({ error: 'Order not found' });
    res.json(p);
  } catch (e) { next(e); }
});

// Delete an entire sales order. Every line is unwound through the same guarded
// rollback engine (mode 'delete') that powers per-line deletion, so job cards,
// stages, planning/artwork/tooling locks and un-ordered PRs all disappear with
// it. Without `force`, it is blocked (409 + { blockers }) the moment any line
// has started production, produced FG, sits on an ordered PR, or has shipped.
// With `force: true` (the dialog's explicit "reverse everything & delete"
// confirmation) started stages are reversed automatically — board returns to
// the warehouse, FG receipts and lots are backed out, tools return to the
// vault — and every derived record is removed. Dispatched goods, FG reserved
// by another order, and gangs shared with other orders still block. A full
// JSON backup of every row about to be removed is written next to the app
// before anything is touched.
r.delete('/orders/:id', canPlan, async (req, res, next) => {
  try {
    const orderId = +req.params.id;
    const note = (req.body?.note || '').trim() || null;
    const force = req.body?.force === true;

    if (force) {
      const preview = await deletePreview(orderId);
      if (!preview) return res.status(404).json({ error: 'Order not found' });
      if (preview.hard_blockers.length)
        return res.status(409).json({ error: preview.hard_blockers[0], blockers: preview.hard_blockers });
      await writeOrderDeleteBackup(orderId, preview.po_number);
    }

    const result = await tx(async (qc, oc) => {
      // Each rollbackLine below locks its line's gang first. An order's lines can
      // sit in several gangs, and two orders being deleted at once could take
      // them in crossing orders — so every gang goes first, in one ascending
      // statement, and before the order row too: a plan save holding one of
      // these gangs can need this order's row (its second line UPDATE re-checks
      // the foreign key), so holding the order while waiting for the gang could
      // cross it.
      const before = await qc('SELECT DISTINCT gang_run_id FROM order_lines WHERE order_id=$1 AND gang_run_id IS NOT NULL', [orderId]);
      await lockGangsFirst(before.map(r => r.gang_run_id), qc);
      const o = await oc('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
      const dispatched = await oc('SELECT COUNT(*)::int AS n FROM dispatches WHERE order_id=$1', [orderId]);
      if (dispatched.n > 0) {
        const e = new Error('Order has dispatch challans — cannot delete');
        e.status = 409;
        e.blockers = ['Dispatch challans exist for this order — cancel those first'];
        throw e;
      }
      // Locked as read (gangs, order, then lines ascending), so no line can
      // change gang after the check below. A line that joined a gang after the
      // first read would have its gang locked out of order — refuse instead.
      const lines = await qc('SELECT id, gang_run_id, part_of_line_id FROM order_lines WHERE order_id=$1 ORDER BY id FOR UPDATE', [orderId]);
      const locked = new Set(before.map(r => r.gang_run_id));
      if (lines.some(l => l.gang_run_id && !locked.has(l.gang_run_id)))
        throw Object.assign(new Error('A line of this order was just added to a gang — refresh and try again'), { status: 409 });
      const scopeLineIds = new Set(lines.map(l => l.id));
      // A carton made in parts takes its parts with it (rollbackLine, contract C8).
      for (const l of lines.filter(x => !x.part_of_line_id)) {
        await rollbackLine({
          lineId: l.id, mode: 'delete', force, scopeLineIds,
          note: note || `Order ${o.po_number} deleted`,
        }, qc, oc, req.user.name);
      }
      // Detach any FG ledger rows still pointing at the order, then remove it.
      await qc('UPDATE fg_movements SET order_id=NULL WHERE order_id=$1', [orderId]);
      await audit('order', orderId, force ? 'force_deleted_entirely' : 'deleted_entirely',
        `${o.po_number} — ${lines.filter(x => !x.part_of_line_id).length} line(s) removed${force ? ' · production reversed automatically' : ''}${note ? ` · ${note}` : ''}`, qc, req.user.name);
      await qc('DELETE FROM orders WHERE id=$1', [orderId]);
      return { ok: true, deleted: true, message: `Order ${o.po_number} deleted` };
    });
    res.json(result);
  } catch (e) {
    if (e.blockers) return res.status(409).json({ error: e.message, blockers: e.blockers, ...(e.body?.code ? { code: e.body.code } : {}) });
    next(e);
  }
});

// Snapshot every row a force delete is about to remove into a timestamped JSON
// file. Locally this stays in the app folder; Vercel functions can only write
// safely to /tmp.
const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BACKUP_ROOT = process.env.VERCEL ? tmpdir() : APP_ROOT;
async function writeOrderDeleteBackup(orderId, poNumber) {
  const grab = async (sql, params) => q(sql, params);
  const order = await one('SELECT * FROM orders WHERE id=$1', [orderId]);
  const lines = await grab('SELECT * FROM order_lines WHERE order_id=$1', [orderId]);
  const lineIds = lines.map(l => l.id);
  const gangIds = [...new Set(lines.map(l => l.gang_run_id).filter(Boolean))];
  const cards = await grab(
    `SELECT * FROM job_cards WHERE order_line_id = ANY($1::int[])
     OR (gang_run_id = ANY($2::int[]) AND order_line_id IS NULL)`, [lineIds, gangIds]);
  const cardIds = cards.map(c => c.id);
  const backup = {
    reason: 'force-delete backup', at: new Date().toISOString(), order, lines,
    gang_runs: gangIds.length ? await grab('SELECT * FROM gang_runs WHERE id=ANY($1::int[])', [gangIds]) : [],
    job_cards: cards,
    job_stages: cardIds.length ? await grab('SELECT * FROM job_stages WHERE job_card_id=ANY($1::int[])', [cardIds]) : [],
    pasting_rows: cardIds.length ? await grab('SELECT pr.* FROM pasting_rows pr JOIN job_stages js ON js.id=pr.job_stage_id WHERE js.job_card_id=ANY($1::int[])', [cardIds]) : [],
    packing_lines: cardIds.length ? await grab('SELECT pl.* FROM packing_lines pl JOIN job_stages js ON js.id=pl.job_stage_id WHERE js.job_card_id=ANY($1::int[])', [cardIds]) : [],
    cutting_discrepancies: cardIds.length ? await grab('SELECT * FROM cutting_discrepancies WHERE job_card_id=ANY($1::int[])', [cardIds]) : [],
    extra_sheet_requests: cardIds.length ? await grab('SELECT * FROM extra_sheet_requests WHERE job_card_id=ANY($1::int[])', [cardIds]) : [],
    requisitions: lineIds.length ? await grab('SELECT * FROM requisitions WHERE order_line_id=ANY($1::int[])', [lineIds]) : [],
    fg_lots: cardIds.length ? await grab('SELECT * FROM fg_lots WHERE job_card_id=ANY($1::int[]) OR order_line_id=ANY($2::int[])', [cardIds, lineIds]) : [],
    fg_consumptions: lineIds.length ? await grab('SELECT * FROM fg_consumptions WHERE order_line_id=ANY($1::int[])', [lineIds]) : [],
    stock_movements: cardIds.length ? await grab(
      `SELECT * FROM stock_movements WHERE (ref_type='job_card' AND ref_id=ANY($1::int[]))
       OR (ref_type='job_stage' AND ref_id IN (SELECT id FROM job_stages WHERE job_card_id=ANY($1::int[])))`, [cardIds]) : [],
    fg_movements: await grab('SELECT * FROM fg_movements WHERE order_id=$1 OR order_line_id=ANY($2::int[])', [orderId, lineIds]),
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(BACKUP_ROOT, `ORDER-DELETE-BACKUP-${String(poNumber).replace(/[^\w-]+/g, '_')}-${stamp}.json`);
  writeFileSync(file, JSON.stringify(backup, null, 2));
  return file;
}

// Mark fulfilled items complete (the deliberate invoice-time confirmation).
// Only fully-dispatched lines qualify. When every non-cancelled line on the
// order carries completed_at, the order itself rolls up to 'completed'.
r.post('/orders/:id/complete-lines', canPlan, async (req, res, next) => {
  try {
    const ids = (req.body.line_ids || []).map(Number).filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: 'Select at least one item to mark complete' });
    const result = await tx(async (qc, oc) => {
      const o = await oc('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
      const done = [];
      for (const id of ids) {
        const l = await oc('SELECT * FROM order_lines WHERE id=$1 AND order_id=$2', [id, o.id]);
        if (!l) throw Object.assign(new Error(`Line ${id} is not on this order`), { status: 404 });
        if (l.completed_at) continue;                         // already complete — idempotent
        if (+l.dispatched_qty < +l.qty)
          throw Object.assign(new Error(`Item is not fully fulfilled yet (${l.dispatched_qty}/${l.qty} dispatched)`), { status: 409 });
        await qc('UPDATE order_lines SET completed_at=now() WHERE id=$1', [id]);
        await audit('order_line', id, 'completed', `${o.po_number}`, qc, req.user.name);
        done.push(id);
      }
      // Roll up: order completes once no non-cancelled line is left uncompleted.
      // A part line never ships and is never marked complete — pasted, it is
      // 'dispatched' with nothing dispatched (carton-parts.js) — so its carton
      // answers for it here.
      const pending = await oc(
        `SELECT COUNT(*)::int AS n FROM order_lines WHERE order_id=$1 AND status<>'cancelled' AND completed_at IS NULL AND part_of_line_id IS NULL`, [o.id]);
      let rolled = false;
      if (pending.n === 0 && o.status !== 'cancelled' && o.status !== 'completed') {
        await qc(`UPDATE orders SET status='completed' WHERE id=$1`, [o.id]);
        await audit('order', o.id, 'complete', 'all items marked complete', qc, req.user.name);
        rolled = true;
      }
      return { completed: done, order_completed: rolled || o.status === 'completed' };
    });
    res.json(result);
  } catch (e) { next(e); }
});

// Sales-order lifecycle: set Pending / Hold / Completed / Closed / Cancelled.
// Guarded by orderTransitionError; reopening a terminal order needs admin.
r.post('/orders/:id/status', canPlan, async (req, res, next) => {
  try {
    const to = String(req.body.status || '').trim();
    const note = (req.body.note || '').trim();
    const isAdmin = req.user?.role === 'admin';
    const result = await tx(async (qc, oc) => {
      const o = await oc('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!o) throw Object.assign(new Error('Order not found'), { status: 404 });
      const err = orderTransitionError(o.status, to, isAdmin);
      if (err) throw Object.assign(new Error(err), { status: 409 });
      // A draft becomes an order only through Confirm: its lines turn into
      // demand and its draft masters are confirmed with it (routes/drafts.js).
      if (o.status === 'draft' && to === 'pending') {
        const done = await confirmDraftOrder(o.id, qc, oc, req.user.name, note || null);
        return { from: 'draft', to, confirmed: done };
      }

      // Completing an order requires every non-cancelled line fully dispatched.
      // A part line is never dispatched by quantity — its pieces leave inside
      // its carton (carton-parts.js) — so only the carton is asked.
      if (to === 'completed') {
        const undone = await oc(
          `SELECT COUNT(*)::int AS n FROM order_lines
           WHERE order_id=$1 AND status<>'cancelled' AND dispatched_qty < qty AND part_of_line_id IS NULL`, [o.id]);
        if (undone.n > 0) throw Object.assign(new Error('Every item must be fully dispatched before completing the order'), { status: 409 });
      }
      // Cancelling cascades to un-shipped lines (mirrors the old /cancel path).
      if (to === 'cancelled') {
        const cartonBlock = await cartonCancelBlock(o.id, qc);
        if (cartonBlock) throw Object.assign(new Error(cartonBlock), { status: 409 });
        const openLines = await qc(
          `SELECT id FROM order_lines WHERE order_id=$1 AND status NOT IN ('dispatched','cancelled')`, [o.id]);
        for (const l of openLines) await setLineStatus(l.id, 'cancelled', qc, oc, req.user.name);
      }
      await qc('UPDATE orders SET status=$1 WHERE id=$2', [to, o.id]);
      // A draft the intake made: its holding row learns it was dropped.
      if (o.status === 'draft' && to === 'cancelled') await settleHeldDraft(o, 'rejected', qc, req.user.name, note || null);
      await audit('order', o.id, `status:${o.status}→${to}`, note || null, qc, req.user.name);
      return { from: o.status, to };
    });
    const out = await one(`SELECT o.*, c.name AS customer_name FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=$1`, [req.params.id]);
    res.json({ ...out, transition: result });
  } catch (e) { next(e); }
});

// ── Pendency ────────────────────────────────────────────────────────────────
// Where a pendency line stands on the floor. A job card still open means that
// quantity is in flight — FG is only credited when the card closes. A carton
// made in parts has no card of its own until its pasting card (carton-parts.js):
// once EVERY part has a card (a die-cut, 'split' one counts) it is on the floor,
// carrying its production-required quantity; while any part is still without
// one, that part still needs planning, so the carton is still to plan. With its
// pasting card, that card decides like any other. The same rule as the carton's
// status (carton-status.js), so the badge and the buckets agree.
export function pendencyFloor(l) {
  if (l.jc_status) {
    const open = l.jc_status !== 'closed';
    return { on_floor: open, wip_qty: open ? +l.qty_planned || 0 : 0 };
  }
  const carded = !!l.parts?.length && l.parts.every(p => p.jc_status);
  return { on_floor: carded, wip_qty: carded ? +l.production_required_qty || 0 : 0 };
}

// What is still owed to customers: line-wise detail (workflow position, FG
// cover, ageing) plus product-wise and customer-wise roll-ups — the sales
// mirror of /procurement/pendency.
r.get('/sales/pendency', async (_req, res, next) => {
  try {
    const rows = await q(`
      WITH demand AS (
        SELECT ol.id AS line_id, ol.order_id, o.po_number, o.po_date, o.delivery_date,
               o.status AS order_status,
               c.id AS customer_id, c.name AS customer_name,
               p.id AS product_id, p.name AS product_name, p.code AS product_code,
               COALESCE(ol.spec_override->>'party_artwork_code', p.party_artwork_code) AS party_artwork_code,
               p.party_item_code, p.size, p.mrp,
               ol.qty, ol.dispatched_qty, (ol.qty - ol.dispatched_qty) AS pending_qty,
               ol.rate, ((ol.qty - ol.dispatched_qty) * ol.rate) AS pending_value,
               -- The sales-facing status (carton-status.js): a carton made in
               -- parts reads its least-advanced part until its pasting card —
               -- the badge then agrees with the floor buckets (pendencyFloor).
               ${CARTON_STATUS_SQL} AS status, ol.gang_run_id, gg.gang_number, gg.kind AS run_kind,
               -- A carton made in parts: where each of its parts is (the Parts
               -- line under its status), and each part's own line — the one a
               -- shade card is raised against, since the part is what is
               -- printed. Its stage reads like the row's own: the running
               -- stage, else the next pending one. NULL on every other line.
               (SELECT json_agg(json_build_object('line_id', pl.id, 'product_id', pl.product_id, 'code', pp2.code,
                                                  'label', COALESCE(pl.part_label, pp.label, pp2.name), 'qty', pl.qty,
                                                  'status', pl.status, 'jc_status', pj.status,
                                                  'stage', COALESCE(
                                                    (SELECT stage FROM job_stages WHERE job_card_id=pj.id AND status IN ('in_progress','partially_completed') ORDER BY seq LIMIT 1),
                                                    (SELECT stage FROM job_stages WHERE job_card_id=pj.id AND status='pending' ORDER BY seq LIMIT 1)))
                                 ORDER BY pp.seq, pl.id)
                  FROM order_lines pl
                  JOIN products pp2 ON pp2.id = pl.product_id
                  LEFT JOIN product_parts pp ON pp.outer_product_id = ol.product_id AND pp.part_product_id = pl.product_id
                  LEFT JOIN job_cards pj ON pj.order_line_id = pl.id
                 WHERE pl.part_of_line_id = ol.id) AS parts,
               COALESCE(fg.qty, 0)::int AS fg_qty,
               GREATEST(0, (${PLANT_TODAY_SQL} - o.po_date::date))::int AS age_days,
               CASE WHEN o.delivery_date IS NOT NULL AND o.delivery_date::date < ${PLANT_TODAY_SQL}
                    THEN (${PLANT_TODAY_SQL} - o.delivery_date::date)::int ELSE 0 END AS overdue_days,
               -- A draft is not demand yet: it never takes FG cover from a
               -- confirmed line ahead of it in the queue.
               COALESCE(SUM(CASE WHEN o.status = 'draft' THEN 0 ELSE ol.qty - ol.dispatched_qty END) OVER (
                 PARTITION BY ol.product_id
                 ORDER BY o.delivery_date NULLS LAST, o.po_date, ol.id
                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
               ), 0)::int AS prior_product_pending
        FROM order_lines ol
        JOIN orders o ON o.id = ol.order_id
        JOIN customers c ON c.id = o.customer_id
        JOIN products p ON p.id = ol.product_id
        LEFT JOIN gang_runs gg ON gg.id = ol.gang_run_id
        LEFT JOIN fg_stock fg ON fg.product_id = ol.product_id
        -- A draft the AVS intake keyed in shows too (orange, "to confirm"): it is
        -- what the customer has ordered, though Planning cannot see it yet.
        WHERE o.status IN ('draft','pending','hold') AND ol.status NOT IN ('cancelled','dispatched')
          AND ol.qty > ol.dispatched_qty AND ol.completed_at IS NULL
          AND ol.part_of_line_id IS NULL
      )
      SELECT d.*,
             CASE WHEN d.order_status = 'draft' THEN 0
                  ELSE GREATEST(0, LEAST(d.pending_qty, d.fg_qty - d.prior_product_pending)) END::int AS fg_allocated_qty,
             CASE WHEN d.order_status = 'draft' THEN d.pending_qty
                  ELSE GREATEST(0, d.pending_qty - GREATEST(0, LEAST(d.pending_qty, d.fg_qty - d.prior_product_pending))) END::int AS production_required_qty,
             jc.id AS job_card_id, jc.jc_number, jc.status AS jc_status, jc.qty_planned, jc.qty_produced,
             jc.order_line_id IS NULL AS gang_parent_job,
             (SELECT stage FROM job_stages WHERE job_card_id=jc.id AND status IN ('in_progress','partially_completed') ORDER BY seq LIMIT 1) AS current_stage,
             (SELECT stage FROM job_stages WHERE job_card_id=jc.id AND status='pending' ORDER BY seq LIMIT 1) AS next_stage,
             (SELECT COUNT(*)::int FROM job_stages WHERE job_card_id=jc.id AND status='completed') AS done_stages,
             (SELECT COUNT(*)::int FROM job_stages WHERE job_card_id=jc.id) AS total_stages
      FROM demand d
      LEFT JOIN LATERAL (
        SELECT jc2.*
        FROM job_cards jc2
        WHERE jc2.order_line_id = d.line_id
           OR (d.gang_run_id IS NOT NULL AND jc2.gang_run_id = d.gang_run_id
               AND jc2.parent_job_card_id IS NULL AND jc2.status IN ('open','in_progress'))
        ORDER BY CASE WHEN jc2.order_line_id = d.line_id THEN 0 ELSE 1 END, jc2.id DESC
        LIMIT 1
      ) jc ON true
      ORDER BY d.overdue_days DESC, d.delivery_date ASC NULLS LAST, d.line_id`);

    // Floor presence rides on each line (on_floor, wip_qty), so the Orders
    // page's bucket cards and roll-ups read the same answer as these.
    for (const l of rows) Object.assign(l, pendencyFloor(l));
    const wipOf = l => l.wip_qty;

    const byProduct = {};
    for (const l of rows) {
      const m = (byProduct[l.product_id] ||= {
        key: l.product_id, label: l.product_name, code: l.product_code, size: l.size,
        pending_qty: 0, pending_value: 0, fg_qty: +l.fg_qty, fg_allocated_qty: 0,
        production_required_qty: 0, wip_qty: 0,
        orders: new Set(), customers: new Set(), overdue_lines: 0, overdue: 0, max_age: 0,
      });
      m.pending_qty += +l.pending_qty;
      m.pending_value += +l.pending_value;
      m.fg_allocated_qty += +l.fg_allocated_qty;
      m.production_required_qty += +l.production_required_qty;
      m.wip_qty += wipOf(l);
      m.orders.add(l.order_id);
      m.customers.add(l.customer_id);
      if (l.overdue_days > 0) m.overdue_lines += 1;
      m.overdue = Math.max(m.overdue, l.overdue_days);
      m.max_age = Math.max(m.max_age, l.age_days);
    }

    const byCustomer = {};
    for (const l of rows) {
      const m = (byCustomer[l.customer_id] ||= {
        key: l.customer_id, label: l.customer_name,
        pending_qty: 0, pending_value: 0, fg_allocated_qty: 0, production_required_qty: 0,
        wip_qty: 0, lines: 0, overdue_lines: 0,
        orders: new Set(), products: new Set(), overdue: 0, max_age: 0,
      });
      m.pending_qty += +l.pending_qty;
      m.pending_value += +l.pending_value;
      m.fg_allocated_qty += +l.fg_allocated_qty;
      m.production_required_qty += +l.production_required_qty;
      m.wip_qty += wipOf(l);
      m.lines += 1;
      if (l.overdue_days > 0) m.overdue_lines += 1;
      m.orders.add(l.order_id);
      m.products.add(l.product_id);
      m.overdue = Math.max(m.overdue, l.overdue_days);
      m.max_age = Math.max(m.max_age, l.age_days);
    }

    res.json({
      lines: rows,
      by_product: Object.values(byProduct)
        .map(m => ({
          ...m, orders: m.orders.size, customers: m.customers.size,
          to_plan: Math.max(0, m.production_required_qty - m.wip_qty),
        }))
        .sort((a, b) => b.pending_qty - a.pending_qty),
      by_customer: Object.values(byCustomer)
        .map(m => ({ ...m, orders: m.orders.size, products: m.products.size }))
        .sort((a, b) => b.pending_value - a.pending_value),
    });
  } catch (e) { next(e); }
});

// ── Status Sheet ──────────────────────────────────────────────────────────────
// A live, editable coordination sheet — one row per order-line still owed to a
// customer, PLUS every line carrying a customer-WIP record (see wip-scope.js:
// the customer chases a product until they receive it, so a line they are still
// asking about must not vanish the day we dispatch it — that is what makes an
// imported WIP list cumulative). Printed is DERIVED from our printing stage
// with a manual override; WIP is a manual TRI-STATE describing the CUSTOMER's
// work-in-progress (not our floor); EDD (orders.delivery_date) is edited inline
// with no overdue block; Remarks is the planner's own note; P1 is a manual
// PER-LINE priority flag — starring one product must never light up the sibling
// products on the same PO.
r.get('/status-sheet', async (_req, res, next) => {
  try {
    const overdueSql = overdueDaysSql(PLANT_TODAY_SQL);
    const rows = await q(`
      SELECT ol.id AS line_id, ol.order_id, o.po_number, o.po_date,
             o.status AS order_status,
             -- The EDD this line answers for: its own when it has one,
             -- otherwise the PO's. Both halves ride along so the cell can
             -- show whether the date is the line's or inherited.
             ${LINE_EDD_SQL} AS delivery_date,
             ol.delivery_date AS line_delivery_date,
             o.delivery_date  AS order_delivery_date,
             ol.is_p1,
             ol.gang_run_id, gg.gang_number, gg.kind AS run_kind,
             c.id AS customer_id, c.name AS customer_name,
             p.id AS product_id, p.name AS product_name, p.code AS product_code,
             COALESCE(ol.spec_override->>'party_artwork_code', p.party_artwork_code) AS party_artwork_code,
             p.party_item_code, p.size,
             -- The coating says whether this carton NEEDS a drip plate at all,
             -- so a drip job with no Plate PR yet can read "required — not
             -- raised" instead of a blank.
             COALESCE(ol.spec_override->>'coating', p.coating) AS coating,
             ol.qty, ol.dispatched_qty, GREATEST(0, ol.qty - ol.dispatched_qty) AS pending_qty,
             ol.wip, ol.wip_date, ol.printed_override, ol.remarks,
             -- The line's OWN planning status, beside the commercial one below.
             -- Before a job card exists there is no route to read, so this is
             -- the only thing that separates a line nobody has planned from one
             -- the planner has committed that has not reached the floor —
             -- Unplanned vs Planned on the "Where it is" rail (lib/lineStage.js).
             -- A carton made in parts reads its least-advanced part until its
             -- pasting card (carton-status.js) — the same status Track and
             -- Sales Pendency show.
             ${CARTON_STATUS_SQL} AS status,
             ${LINE_STATUS_SQL} AS line_status,
             ${overdueSql} AS overdue_days,
             (EXISTS (
               SELECT 1 FROM job_cards jc
               JOIN job_stages js ON js.job_card_id = jc.id
               WHERE (jc.order_line_id = ol.id
                      OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
                          AND jc.parent_job_card_id IS NULL))
                 AND js.stage = 'printing' AND js.status = 'completed'
             )
             -- A carton made in parts is printed once EVERY part is (carton-parts.js).
             OR (EXISTS (SELECT 1 FROM order_lines pl WHERE pl.part_of_line_id = ol.id)
                 AND NOT EXISTS (
                   SELECT 1 FROM order_lines pl WHERE pl.part_of_line_id = ol.id
                     AND NOT EXISTS (SELECT 1 FROM job_cards pj JOIN job_stages ps ON ps.job_card_id = pj.id
                                     WHERE pj.order_line_id = pl.id AND ps.stage = 'printing' AND ps.status = 'completed')))
             ) AS printed_derived
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN products p ON p.id = ol.product_id
      LEFT JOIN gang_runs gg ON gg.id = ol.gang_run_id
      -- A part line is internal (carton-parts.js): the customer chases the
      -- carton, so the sheet lists the carton once and never its parts.
      WHERE ${STATUS_SHEET_SCOPE_SQL} AND ol.part_of_line_id IS NULL
      ORDER BY ol.is_p1 DESC,
               ${overdueSql} DESC,
               ${LINE_EDD_SQL} ASC NULLS LAST, ol.id`);
    // Manual override wins over the derived production signal (NULL = follow derived).
    // FUTURE auto-P1: when customers.priority lands, OR it into is_p1 here.
    for (const l of rows) {
      l.printed_resolved = (l.printed_override == null) ? l.printed_derived : l.printed_override;
    }
    // Live stage chips — one batched query for the whole sheet. A ganged line
    // rides the gang PARENT card until die cutting, then its own split child
    // card: parent stages first (gang_shared), then the line's own, mirroring
    // /track/:id. Lines without a job card simply get no stages array entry.
    const ids = rows.map(l => l.line_id);
    if (ids.length) {
      const stageRows = await q(`
        SELECT ol.id AS line_id, js.stage, js.status,
               (jc.order_line_id IS NULL) AS gang_shared,
               jc.jc_number
        FROM order_lines ol
        JOIN job_cards jc ON (jc.order_line_id = ol.id
             OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
                 AND jc.order_line_id IS NULL))
        JOIN job_stages js ON js.job_card_id = jc.id
        WHERE ol.id = ANY($1::int[])
        ORDER BY ol.id, (jc.order_line_id IS NULL) DESC, js.seq`, [ids]);
      const byLine = new Map();
      // The cards a line is running on, in the same parent-then-own order the
      // stages arrive in. A ganged line rides its gang's card until die cutting
      // and its own after, so it legitimately answers to two numbers — the
      // export names both rather than picking one and hiding the other.
      const cardsByLine = new Map();
      for (const s of stageRows) {
        if (!byLine.has(s.line_id)) byLine.set(s.line_id, []);
        byLine.get(s.line_id).push({ stage: s.stage, status: s.status, gang_shared: s.gang_shared });
        if (!cardsByLine.has(s.line_id)) cardsByLine.set(s.line_id, new Set());
        if (s.jc_number) cardsByLine.get(s.line_id).add(s.jc_number);
      }
      for (const l of rows) {
        l.stages = byLine.get(l.line_id) || [];
        l.job_cards = [...(cardsByLine.get(l.line_id) || [])];
      }
      // The line's DRIP OFF plate, resolved through the same card a line
      // answers to (its own, or the gang parent's) — one batched query, like
      // the stage chips above. Newest component per line wins: an edited PR
      // rebuilds its components and the sheet must read the live row.
      const dripRows = await q(`
        SELECT DISTINCT ON (ol.id) ol.id AS line_id, prc.status, pm.plate_size
        FROM order_lines ol
        JOIN job_cards jc ON (jc.order_line_id = ol.id
             OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
                 AND jc.order_line_id IS NULL))
        JOIN tooling_requests tr ON tr.job_card_id = jc.id AND tr.family='plate'
        JOIN plate_request_components prc ON prc.tooling_request_id = tr.id
          AND prc.component_type = 'dripoff' AND prc.status <> 'cancelled'
        LEFT JOIN plate_masters pm ON pm.id = prc.plate_master_id
        WHERE ol.id = ANY($1::int[])
        ORDER BY ol.id, prc.id DESC`, [ids]);
      const dripByLine = new Map(dripRows.map(row => [row.line_id, { status: row.status, plate_size: row.plate_size }]));
      for (const l of rows) l.dripoff_plate = dripByLine.get(l.line_id) || null;
      // A carton made in parts has no printing stage of its own — its only
      // card is its pasting card — so its Print Status is read off its PARTS'
      // printing (carton-parts.js cartonPrintState), as print_state, and the
      // sheet's printState prefers it. Not as a synthesized entry in `stages`:
      // the Stage chips, "Where it is" and the export read every entry there
      // (lib/lineStage.js), and one lone printing stage would count as the
      // carton's whole route — "done" the moment its parts are printed. Only
      // carton lines get the field; every other line reads its stages as before.
      const printRows = await q(`
        SELECT pl.part_of_line_id AS line_id,
               (SELECT ps.status FROM job_cards pj JOIN job_stages ps ON ps.job_card_id = pj.id
                 WHERE pj.order_line_id = pl.id AND ps.stage = 'printing'
                 ORDER BY pj.id DESC, ps.seq LIMIT 1) AS printing
        FROM order_lines pl
        WHERE pl.part_of_line_id = ANY($1::int[])
        ORDER BY pl.part_of_line_id, pl.id`, [ids]);
      const printingByCarton = new Map();
      for (const p of printRows) {
        if (!printingByCarton.has(p.line_id)) printingByCarton.set(p.line_id, []);
        printingByCarton.get(p.line_id).push(p.printing);
      }
      for (const l of rows) {
        if (printingByCarton.has(l.line_id)) l.print_state = cartonPrintState(printingByCarton.get(l.line_id));
      }
    }
    res.json({ lines: rows });
  } catch (e) { next(e); }
});

// Status Sheet › Reports — every order line ever booked (not just the ones
// still owed), lean, so the Reports tab can roll it up company-wise, PO-wise or
// product-wise and filter by delivery state. The roll-up and the delivery
// buckets live in client/src/lib/statusReport.js (pure, tested), so this route
// only carries facts. Draft orders are left out: they are not confirmed orders
// yet and would inflate "pending". Part lines are internal (carton-parts.js) —
// the customer ordered the carton, so the carton is the row.
r.get('/status-sheet/report', async (_req, res, next) => {
  try {
    const rows = await q(`
      SELECT ol.id AS line_id, ol.order_id, o.po_number, o.po_date,
             o.status AS order_status,
             ${LINE_EDD_SQL} AS delivery_date,
             c.id AS customer_id, c.name AS customer_name,
             p.id AS product_id, p.name AS product_name, p.code AS product_code,
             p.party_item_code,
             COALESCE(ol.spec_override->>'party_artwork_code', p.party_artwork_code) AS party_artwork_code,
             ol.qty, COALESCE(ol.rate, 0) AS rate, COALESCE(ol.dispatched_qty, 0) AS dispatched_qty,
             ${CARTON_STATUS_SQL} AS status,
             ol.line_remark, ol.remarks,
             dl.last_dispatched_at, dl.challans
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN products p ON p.id = ol.product_id
      LEFT JOIN (
        SELECT x.order_line_id, MAX(d.dispatched_at) AS last_dispatched_at,
               STRING_AGG(DISTINCT d.challan_number, ', ') AS challans
        FROM dispatch_lines x JOIN dispatches d ON d.id = x.dispatch_id
        GROUP BY x.order_line_id
      ) dl ON dl.order_line_id = ol.id
      WHERE ol.part_of_line_id IS NULL
        AND COALESCE(o.status, '') <> 'draft'
      ORDER BY o.po_date DESC NULLS LAST, o.id DESC, ol.id`);
    // Where each still-owed line is on the floor: its route as {stage, status},
    // read the same way the live sheet reads it (own card, or the gang parent's
    // card first), so lib/lineStage.js gives both tabs the same answer.
    // Delivered and cancelled lines are left out — they are not on the floor,
    // and skipping them keeps this query and the payload small.
    const openIds = rows
      .filter(l => l.status !== 'dispatched' && l.status !== 'cancelled' && +l.dispatched_qty < +l.qty)
      .map(l => l.line_id);
    if (openIds.length) {
      const stageRows = await q(`
        SELECT ol.id AS line_id, js.stage, js.status
        FROM order_lines ol
        JOIN job_cards jc ON (jc.order_line_id = ol.id
             OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
                 AND jc.order_line_id IS NULL))
        JOIN job_stages js ON js.job_card_id = jc.id
        WHERE ol.id = ANY($1::int[])
        ORDER BY ol.id, (jc.order_line_id IS NULL) DESC, js.seq`, [openIds]);
      const byLine = new Map();
      for (const s of stageRows) {
        if (!byLine.has(s.line_id)) byLine.set(s.line_id, []);
        byLine.get(s.line_id).push({ stage: s.stage, status: s.status });
      }
      for (const l of rows) if (byLine.has(l.line_id)) l.stages = byLine.get(l.line_id);
    }
    res.json({ lines: rows });
  } catch (e) { next(e); }
});

// Status Sheet › Reports drawer — deliveries and production for the lines of
// whatever was clicked (a company, a PO, a product, a line). The client already
// holds the lines themselves from /status-sheet/report, so this carries only
// what that list does not: every challan (with its invoice) and every job card
// with its stage-by-stage progress. Lines come as ?lines=1,2,3.
r.get('/status-sheet/report/detail', async (req, res, next) => {
  try {
    const ids = [...new Set(String(req.query.lines || '').split(',')
      .map(s => Number.parseInt(s, 10)).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) return res.json({ dispatches: [], job_cards: [] });
    if (ids.length > 3000) return res.status(400).json({ error: 'Too many lines — narrow the selection.' });
    const dispatches = await q(`
      SELECT x.order_line_id AS line_id, d.id AS dispatch_id, d.challan_number, d.dispatched_at,
             d.vehicle, x.qty,
             inv.id AS invoice_id, inv.invoice_number, inv.invoice_date
      FROM dispatch_lines x
      JOIN dispatches d ON d.id = x.dispatch_id
      LEFT JOIN LATERAL (
        SELECT i.id, i.invoice_number, i.invoice_date
        FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
        WHERE il.dispatch_line_id = x.id
        ORDER BY i.id DESC LIMIT 1
      ) inv ON true
      WHERE x.order_line_id = ANY($1::int[])
      ORDER BY d.dispatched_at DESC NULLS LAST, d.id DESC`, [ids]);
    // A ganged line rides its gang's PARENT card until die cutting, then its
    // own — the same join the live sheet's stage chips use.
    const stageRows = await q(`
      SELECT ol.id AS line_id, jc.id AS job_card_id, jc.jc_number, jc.status AS card_status,
             jc.qty_planned, jc.qty_produced, jc.sheets_issued, jc.created_at, jc.closed_at,
             (jc.order_line_id IS NULL) AS gang_shared,
             js.stage, js.status, js.unit, js.qty_in, js.qty_out, js.qty_scrap,
             js.started_at, js.completed_at, js.hold_reason, js.operator
      FROM order_lines ol
      JOIN job_cards jc ON (jc.order_line_id = ol.id
           OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
               AND jc.order_line_id IS NULL))
      LEFT JOIN job_stages js ON js.job_card_id = jc.id
      WHERE ol.id = ANY($1::int[])
      ORDER BY ol.id, (jc.order_line_id IS NULL) DESC, jc.id, js.seq`, [ids]);
    const cards = new Map();
    for (const s of stageRows) {
      const k = `${s.line_id}:${s.job_card_id}`;
      if (!cards.has(k)) {
        cards.set(k, {
          line_id: s.line_id, id: s.job_card_id, jc_number: s.jc_number, status: s.card_status,
          qty_planned: s.qty_planned, qty_produced: s.qty_produced, sheets_issued: s.sheets_issued,
          created_at: s.created_at, closed_at: s.closed_at, gang_shared: s.gang_shared, stages: [],
        });
      }
      if (s.stage) {
        cards.get(k).stages.push({
          stage: s.stage, status: s.status, unit: s.unit, qty_in: s.qty_in, qty_out: s.qty_out,
          qty_scrap: s.qty_scrap, started_at: s.started_at, completed_at: s.completed_at,
          hold_reason: s.hold_reason, operator: s.operator,
        });
      }
    }
    res.json({ dispatches, job_cards: [...cards.values()] });
  } catch (e) { next(e); }
});

// Status Sheet › Product ledger — the product MASTER list (products table, no
// copy of it), each with its leftover finished-goods stock. Order figures and
// stages are folded in on the client from /status-sheet/report, so the list
// and the Reports tab can never count the same order two ways. Draft products
// (AVS intake, not yet confirmed) are left out, as Masters does.
// Leftover stock = verified, un-retired fg_lots less what planning consumed —
// the boxes the warehouse can actually hand over.
const FG_AVAILABLE_SQL = `COALESCE((
  SELECT SUM(GREATEST(0, fl.qty - COALESCE(fl.consumed_qty, 0)))
  FROM fg_lots fl
  WHERE fl.product_id = p.id AND fl.status = 'verified' AND COALESCE(fl.retired, 0) = 0
), 0)::int`;

r.get('/status-sheet/products', async (_req, res, next) => {
  try {
    const rows = await q(`
      SELECT p.id AS product_id, p.name AS product_name, p.code AS product_code,
             p.party_item_code, p.party_artwork_code, p.size, p.mrp, p.rate,
             (COALESCE(p.active, 1) <> 0) AS active,
             p.customer_id, c.name AS customer_name,
             ${FG_AVAILABLE_SQL} AS stock_qty
      FROM products p
      LEFT JOIN customers c ON c.id = p.customer_id
      WHERE COALESCE(p.is_draft, 0) = 0
      ORDER BY c.name, p.name`);
    res.json({ products: rows });
  } catch (e) { next(e); }
});

// One product's ledger: its master facts and its finished-goods stock
// movements. The order lines, challans and job cards come from the report and
// /status-sheet/report/detail, which the drawer already loads.
r.get('/status-sheet/products/:id/ledger', async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Bad product id' });
    const product = await one(`
      SELECT p.id AS product_id, p.name AS product_name, p.code AS product_code,
             p.internal_carton_code, p.party_item_code, p.party_artwork_code,
             p.size, p.board_name, p.gsm, p.coating, p.colors, p.ups, p.mrp, p.rate, p.gst_pct,
             p.product_type, p.die_number, p.pasting_type, (COALESCE(p.active, 1) <> 0) AS active,
             p.customer_id, c.name AS customer_name,
             ${FG_AVAILABLE_SQL} AS stock_qty
      FROM products p LEFT JOIN customers c ON c.id = p.customer_id
      WHERE p.id = $1`, [id]);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const fg_moves = await q(`
      SELECT m.id, m.ref_number, m.movement_type, m.source_module, m.qty_in, m.qty_out,
             m.order_id, o.po_number, m.remarks, m.created_by, m.created_at
      FROM fg_movements m LEFT JOIN orders o ON o.id = m.order_id
      WHERE m.product_id = $1
      ORDER BY m.created_at, m.id`, [id]);
    res.json({ product, fg_moves });
  } catch (e) { next(e); }
});

// Line-level edits: Printed override (true/false/null=Auto), the customer WIP
// record, the planner's Remarks, and the per-product P1 star (priority stays on
// the starred line only).
r.patch('/status-sheet/line/:id', canPlan, async (req, res, next) => {
  try {
    const id = +req.params.id;
    const sets = [], vals = [];
    if ('printed_override' in req.body) { vals.push(req.body.printed_override); sets.push(`printed_override=$${vals.length}`); }
    // WIP is a TRI-STATE: true (waiting), false (told us it is NOT in
    // progress), null (not on their list). A body that sends anything else —
    // 'yes', 0, '' — is refused rather than coerced: `Boolean('false')` is
    // true, and silently writing the opposite of what a caller meant is the
    // one failure a flag like this must never have.
    if ('wip' in req.body) {
      if (!isWipState(req.body.wip)) {
        return res.status(400).json({ error: 'wip must be true, false or null' });
      }
      vals.push(req.body.wip); sets.push(`wip=$${vals.length}`);
    }
    // The date rides the RECORD: explicit when given (the uploaded sheet's own
    // date), today when a record is made bare, cleared only when the record is
    // REMOVED — a date with no record is a stale claim. Non-WIP keeps its date
    // because "they said it is not in progress" happened on a day too.
    if ('wip_date' in req.body) { vals.push(req.body.wip_date || null); sets.push(`wip_date=$${vals.length}`); }
    else if ('wip' in req.body) {
      vals.push(wipDateFor(req.body.wip, null, plantDateStr()));
      sets.push(`wip_date=$${vals.length}`);
    }
    // Trimmed, and blank stores as NULL — an empty remark is the absence of
    // one, so it must not export as a stray space or defeat a NULL check.
    if ('remarks' in req.body) {
      vals.push(String(req.body.remarks ?? '').trim() || null);
      sets.push(`remarks=$${vals.length}`);
    }
    // EDD for THIS product. An override: null hands the line back to the PO's
    // own delivery date rather than blanking it, which is why the sheet's date
    // input clearing to empty is a "follow the order" and not a "no date".
    if ('delivery_date' in req.body) {
      vals.push(req.body.delivery_date || null);
      sets.push(`delivery_date=$${vals.length}`);
    }
    if ('is_p1' in req.body) { vals.push(req.body.is_p1 ? 1 : 0); sets.push(`is_p1=$${vals.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
    vals.push(id);
    // One transaction: a carton whose new date or star landed while its parts
    // kept the old one is the half-state this must never leave. Every
    // statement runs on the transaction's own client (prod's pool is max:1).
    const out = await tx(async (qc, oc) => {
      const row = await oc(`UPDATE order_lines SET ${sets.join(', ')} WHERE id=$${vals.length}
                            RETURNING id, wip, wip_date, printed_override, is_p1, remarks, delivery_date`, vals);
      if (!row) return null;
      // A carton made in parts: its parts are planned and printed against the
      // carton's own date and priority (carton-parts.js). WIP / remarks / printed
      // stay the carton's — the customer chases the carton, not its pieces.
      const follow = [];
      const fvals = [];
      if ('delivery_date' in req.body) { fvals.push(req.body.delivery_date || null); follow.push(`delivery_date=$${fvals.length}`); }
      if ('is_p1' in req.body) { fvals.push(req.body.is_p1 ? 1 : 0); follow.push(`is_p1=$${fvals.length}`); }
      if (follow.length) {
        fvals.push(id);
        await qc(`UPDATE order_lines SET ${follow.join(', ')} WHERE part_of_line_id=$${fvals.length}`, fvals);
      }
      await audit('order_line', id, 'status-sheet', JSON.stringify(req.body), qc, req.user?.name);
      return row;
    });
    if (!out) return res.status(404).json({ error: 'line not found' });
    res.json(out);
  } catch (e) { next(e); }
});

// Bulk WIP — one verdict applied to many lines at once, which is the only
// humane way to answer a customer's 60-line sheet. Three actions, one endpoint,
// because they differ ONLY in the state they write:
//   wip=true   Mark as WIP
//   wip=false  Mark as Non-WIP   (on the list, not in progress)
//   wip=null   Remove from WIP   (off the list entirely)
//
// One transaction so a half-applied bulk can never exist, and one audit row per
// line so the trail reads the same as if each had been ticked by hand.
r.post('/status-sheet/lines/bulk', canPlan, async (req, res, next) => {
  try {
    const wip = req.body.wip === undefined ? true : req.body.wip;
    if (!isWipState(wip)) {
      return res.status(400).json({ error: 'wip must be true, false or null' });
    }
    // De-duplicated: a collapsed gang row expands to its member lines on the
    // client, and two selected rows of one run would otherwise send the same
    // line twice and audit it twice for a single decision.
    const ids = [...new Set((Array.isArray(req.body.line_ids) ? req.body.line_ids : [])
      .map(Number).filter(Number.isInteger))];
    if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });
    const date = wipDateFor(wip, req.body.wip_date || null, plantDateStr());
    const verb = wip === true ? 'Customer WIP' : wip === false ? 'Non-WIP' : 'removed from the WIP list';
    // EVERY statement runs on the transaction's own client. On prod the pool is
    // max:1, so a bare q() in here waits for a connection the transaction is
    // already holding and the request hangs until it times out.
    const out = await tx(async (qc) => {
      const rows = await qc(
        `UPDATE order_lines SET wip=$2, wip_date=$3 WHERE id = ANY($1::int[])
         RETURNING id, wip, wip_date`, [ids, wip, date]);
      for (const row of rows) {
        await audit('order_line', row.id, 'status-sheet-wip-bulk',
          `marked ${verb}${date ? ` (${date})` : ''} in a bulk action`, qc, req.user?.name);
      }
      return rows;
    });
    res.json({ applied: out, wip, wip_date: date });
  } catch (e) { next(e); }
});

// Order-level edits: EDD (delivery_date, no overdue block). P1 is line-level
// now (see the PATCH above) — the old order-wide flag is no longer written here.
// Apply one EDD to the WHOLE PO.
//
// The per-line override is the right default — the customer dates their list by
// item — but a PO with 26 products on it needs one move that covers all of them,
// and the plant often does agree a single date with the customer.
//
// This writes the ORDER's own delivery_date and CLEARS every line override on
// it. The clear is the whole point, not tidying: a line carrying its own date
// would go on showing that date, and the button would look broken on exactly
// the rows the planner was trying to correct. Afterwards the PO has one date,
// every line follows it, and — because Planning, Dispatch and the Job Card
// register all read orders.delivery_date — every other screen agrees with this
// one again, which a fan-out of per-line overrides could never achieve.
//
// One transaction: a PO left with its new date but its old overrides still
// standing is the broken half-state this exists to avoid.
r.patch('/status-sheet/order/:id', canPlan, async (req, res, next) => {
  try {
    const id = +req.params.id;
    if (!('delivery_date' in req.body)) return res.status(400).json({ error: 'nothing to update' });
    const date = req.body.delivery_date || null;
    const out = await tx(async (qc) => {
      const o = await qc(`UPDATE orders SET delivery_date=$2 WHERE id=$1
                          RETURNING id, delivery_date`, [id, date]);
      if (!o[0]) return null;
      const cleared = await qc(
        `UPDATE order_lines SET delivery_date=NULL
          WHERE order_id=$1 AND delivery_date IS NOT NULL
         RETURNING id`, [id]);
      await audit('order', id, 'status-sheet-edd-whole-po',
        `EDD set to ${date ?? 'none'} for the whole PO`
        + (cleared.length ? `; ${cleared.length} per-product EDD${cleared.length === 1 ? '' : 's'} cleared` : ''),
        qc, req.user?.name);
      return { order: o[0], cleared: cleared.length };
    });
    if (!out) return res.status(404).json({ error: 'order not found' });
    res.json({ ...out.order, overrides_cleared: out.cleared });
  } catch (e) { next(e); }
});

// ── Customer WIP upload — parse · match · apply ─────────────────────────────
// The customer sends a WIP list (their "we are waiting on these" sheet) as an
// Excel, CSV or PDF. Excel/CSV are read in the BROWSER (exceljs is already in
// the client bundle, and a parsed list of row texts is a few KB where the file
// was megabytes); a PDF's text lives behind pdfjs, which only the server has,
// so PDFs come here first. Both funnels end at /wip-match with plain row
// texts, and nothing writes until the planner confirms at /wip-apply.

const wipUpload = multer({
  storage: multer.memoryStorage(),
  // 4 MB is the REAL ceiling — Vercel rejects bodies past ~4.5 MB before
  // Express runs (see shadecards.js DOC_MAX_BYTES for the incident).
  limits: { fileSize: 4 * 1024 * 1024 },
});
const wipUploadOne = (req, res, next) => wipUpload.single('file')(req, res, err => {
  if (err) {
    return res.status(400).json({
      error: err.code === 'LIMIT_FILE_SIZE'
        ? 'Files are capped at 4 MB — export a smaller list and try again'
        : err.message,
    });
  }
  next();
});

// One funnel for every format the customer sends, decided by MAGIC BYTES, not
// the filename: %PDF → pdfjs row extraction, PK (a zip = .xlsx) → exceljs,
// anything else → treated as CSV/plain text. Everything lands as row texts.
// exceljs runs HERE and not in the browser because its READ path (unlike the
// write path the exporter uses) never resolves under the browser bundle —
// found the hard way: wb.xlsx.load() hangs even on a file exceljs just wrote.
r.post('/status-sheet/wip-parse', canPlan, wipUploadOne, async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    const buf = req.file.buffer;
    const head = buf.subarray(0, 5).toString();

    if (head.startsWith('%PDF')) {
      const rows = await extractRows(buf);
      const texts = rows.map(x => x.text);
      // A "PDF" with no extractable text is a scan — same verdict the PO
      // import gives, same honest message.
      if (texts.join('').replace(/\s/g, '').length < 40) {
        return res.status(422).json({ code: 'scanned', error: 'This PDF is a scan — it has no selectable text. Ask for the original file or an Excel export.' });
      }
      // No grid: a PDF's "columns" are only ever whitespace, and splitting on it
      // invents boundaries that move from page to page. EDD falls to the
      // positional rule for PDFs, which the review dialog says out loud.
      return res.json({ rows: texts, grid: texts.map(() => []) });
    }

    if (head.startsWith('PK')) {
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const texts = [];
      const grid = [];
      // Every worksheet — customers hide the real list behind a title sheet
      // often enough that reading only the first would return headings.
      wb.eachSheet(ws => {
        ws.eachRow(row => {
          // row.values is 1-INDEXED (slot 0 is always empty), so drop it before
          // anything reads a column number off this array.
          const raw = Array.isArray(row.values) ? row.values.slice(1) : [];
          const cells = raw.map(v => {
            if (v == null) return '';
            if (v instanceof Date) {
              // dd/mm/yyyy — the shape DATE_RE reads, day first like every
              // Indian customer sheet.
              const d = String(v.getUTCDate()).padStart(2, '0');
              const m = String(v.getUTCMonth() + 1).padStart(2, '0');
              return `${d}/${m}/${v.getUTCFullYear()}`;
            }
            if (typeof v === 'object') return String(v.text ?? v.result ?? '');
            return String(v);
          });
          // POSITIONS ARE THE POINT. Blank cells are kept, because dropping them
          // slides every later cell left and the EDD column index then reads
          // whatever happens to be sitting there — a quantity, or the next
          // product's name. Only the trailing run is trimmed, which cannot move
          // anything. `text` keeps the old joined-and-compacted shape so the
          // matcher is unaffected.
          let end = cells.length;
          while (end > 0 && cells[end - 1] === '') end--;
          const kept = cells.slice(0, end);
          const text = kept.filter(Boolean).join(' ');
          if (text) { texts.push(text); grid.push(kept); }
        });
      });
      return res.json({ rows: texts, grid });
    }

    // CSV / plain text — same rule: keep the empties, they are the columns.
    const lines = buf.toString('utf8').split(/\r?\n/);
    const texts = [], grid = [];
    for (const l of lines) {
      const cells = l.split(',').map(c => c.replace(/^\s*"|"\s*$/g, '').trim());
      let end = cells.length;
      while (end > 0 && cells[end - 1] === '') end--;
      const kept = cells.slice(0, end);
      const text = kept.filter(Boolean).join(' ');
      texts.push(text); grid.push(kept);
    }
    return res.json({ rows: texts, grid });
  } catch (e) { next(e); }
});

// Match row texts against the products ON the Status Sheet — the SAME scope the
// sheet itself paints (wip-scope.js), never a narrower one. Candidates are only
// those products: matching against the whole master file would happily map items
// the plant is not making, and the sheet is the scope the planner is looking at.
// A matched product fans out to EVERY line of that product on the sheet: the
// customer chases the product, not our order split.
//
// The scope matters most on the SECOND import. A customer's list repeats what
// they are still waiting on, including things we finished last week; while the
// candidates were pending-only, those rows came back "unrecognised" purely
// because we had dispatched them — the list looked replaced rather than added
// to. Sharing the sheet's scope is what makes a re-import cumulative.
r.post('/status-sheet/wip-match', canPlan, async (req, res, next) => {
  try {
    const texts = (Array.isArray(req.body.rows) ? req.body.rows : [])
      .map(t => String(t ?? '')).slice(0, 2000);
    if (!texts.length) return res.status(400).json({ error: 'No rows to match' });
    // The cell grid rides alongside the row texts so the EDD can be read by its
    // COLUMN rather than guessed at from a joined string. Absent (an older
    // client, or a PDF) simply means the positional rule decides.
    const grid = Array.isArray(req.body.grid) ? req.body.grid : [];
    const parsedRows = texts.map((text, i) => ({ text, cells: grid[i] || [] }));
    const plan = eddPlan(parsedRows);
    const lines = await q(`
      SELECT ol.id AS line_id, ol.order_id, ol.wip, ol.wip_date, o.po_number,
             ${LINE_EDD_SQL} AS delivery_date,
             c.name AS customer_name, ${LINE_STATUS_SQL} AS line_status,
             p.id AS product_id, p.name, p.code, p.party_item_code
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN products p ON p.id = ol.product_id
      -- The sheet's own rows, so never a part line (carton-parts.js): a row of
      -- the customer's list maps onto the carton they ordered.
      WHERE ${STATUS_SHEET_SCOPE_SQL} AND ol.part_of_line_id IS NULL`);
    const byProduct = new Map();
    for (const l of lines) {
      if (!byProduct.has(l.product_id)) byProduct.set(l.product_id, []);
      byProduct.get(l.product_id).push(l);
    }
    const products = [...byProduct.values()].map(ls => ls[0])
      .map(l => ({ id: l.product_id, name: l.name, code: l.code, party_item_code: l.party_item_code }));
    const aliases = products.length ? await q(
      `SELECT product_id, alias_norm FROM product_aliases WHERE product_id = ANY($1)`,
      [products.map(p => p.id)]).catch(() => []) : [];
    const verdicts = matchWipRows(texts, products, aliases);
    const items = verdicts.filter(v => v.status !== 'none').map(v => ({
      ...v,
      // The customer's own delivery date for this row, read by its column where
      // the sheet names one. Null leaves the order's existing EDD alone.
      edd: eddForRow(parsedRows[v.row], plan),
      lines: (byProduct.get(v.product_id) || []).map(l => ({
        line_id: l.line_id, order_id: l.order_id,
        po_number: l.po_number, customer_name: l.customer_name,
        // What this line's order already carries, so the review can show the
        // customer's date landing ON something rather than into a void.
        current_edd: l.delivery_date ? String(l.delivery_date).slice(0, 10) : null,
        // `already_wip` is the TRUE state only. A line sitting at Non-WIP is
        // not "already done" — the customer has changed their mind, and the
        // import must be able to move it back, so it stays tickable.
        already_wip: l.wip === true,
        wip: l.wip,
        // What the planner is about to mark. A line the plant has already
        // dispatched is exactly the row that used to go missing here, so the
        // review says so instead of presenting it as ordinary pending work.
        line_status: l.line_status,
      })),
    })).filter(v => v.lines.length);
    res.json({
      items,
      unmatched: verdicts.filter(v => v.status === 'none').length,
      scanned_rows: texts.length,
      // How the EDD was read, so the dialog can say it rather than leaving the
      // planner to wonder which of two dates it took.
      edd: { mode: plan.mode, column: plan.label ?? null },
    });
  } catch (e) { next(e); }
});

// The planner said yes. One transaction, one audit row per line, and the
// response is the fresh flags so the sheet repaints without a reload.
r.post('/status-sheet/wip-apply', canPlan, async (req, res, next) => {
  try {
    const items = (Array.isArray(req.body.items) ? req.body.items : [])
      .map(x => ({ line_id: +x.line_id, wip_date: x.wip_date || null, edd: x.edd || null }))
      .filter(x => x.line_id);
    if (!items.length) return res.status(400).json({ error: 'Nothing selected' });
    const today = plantDateStr();
    const out = await tx(async (qc) => {
      const done = [];
      let eddApplied = 0;
      for (const it of items) {
        // WIP mark and EDD land in ONE statement against the ORDER LINE.
        //
        // The EDD is per PRODUCT, which is the only shape that can hold what a
        // customer sends: 79% of the lines on this sheet share a PO with other
        // products (one PO carries 26), and their list names a date per item.
        // Writing it to the order made two products of one PO fight over a
        // single column; against the line there is nothing to fight about.
        //
        // COALESCE, not an overwrite: a row the file gave no date for keeps
        // whatever it had. Marking something WIP must never blank its EDD.
        const row = await qc(
          `UPDATE order_lines
              SET wip=true, wip_date=$2, delivery_date=COALESCE($3, delivery_date)
            WHERE id=$1
           RETURNING id, wip, wip_date, delivery_date, order_id`,
          [it.line_id, it.wip_date || today, it.edd || null]);
        if (!row[0]) continue;
        // A carton made in parts: its parts are planned and printed against the
        // carton's date (carton-parts.js), exactly as the line edit keeps them —
        // in this same transaction. The WIP mark stays the carton's alone.
        if (it.edd) await qc('UPDATE order_lines SET delivery_date=$1 WHERE part_of_line_id=$2', [it.edd, it.line_id]);
        await audit('order_line', it.line_id, 'status-sheet-wip-import',
          `marked Customer WIP (${row[0].wip_date}) from an uploaded WIP list`
          + (it.edd ? `; EDD set to ${it.edd}` : ''), qc, req.user?.name);
        if (it.edd) eddApplied++;
        done.push(row[0]);
      }
      return { done, eddApplied };
    });
    res.json({ applied: out.done, edd_applied: out.eddApplied });
  } catch (e) { next(e); }
});

// ── Planning ────────────────────────────────────────────────────────────────

// Set-type triage — the planner's Single / Gang / Hold tag on a queue line.
// Advisory only: it moves the line between the queue's zones and gates
// nothing. Two rules keep the zones honest:
//   • a line in a gang_run can never be tagged single — it physically shares
//     a sheet; the tag would lie. Remove it from the gang first.
//   • gang / hold on a ganged line fans out to EVERY member — the run moves
//     as one, so half a gang can never sit in a different zone (the client
//     reads hold off any member for the same reason).
// Only pending lines retag: once a plan is locked the tag is history, not a
// control, so the server refuses instead of silently rewriting it.
r.patch('/planning/:id/set-type', canPlanWork, async (req, res, next) => {
  try {
    const set_type = String(req.body.set_type || '');
    const reason = String(req.body.hold_reason || '').trim();
    // gr.kind decides which tags this line may wear (set-type.js) — a gang and
    // a combined run share gang_run_id, so the column alone cannot tell them
    // apart. LEFT JOIN: an uncombined line is the common case and must survive.
    const line = await one(`SELECT ol.id, ol.status, ol.gang_run_id, gr.kind AS run_kind
      FROM order_lines ol LEFT JOIN gang_runs gr ON gr.id = ol.gang_run_id
      WHERE ol.id=$1`, [+req.params.id]);
    if (!line) throw Object.assign(new Error('Order line not found'), { status: 404 });
    const members = line.gang_run_id
      ? await q('SELECT id, status FROM order_lines WHERE gang_run_id=$1', [line.gang_run_id])
      : [line];
    const refusal = setTypeError({ line, members, set_type, reason });
    if (refusal) throw Object.assign(new Error(refusal), { status: 400 });
    const ids = members.map(m => m.id);
    await q(`UPDATE order_lines
        SET set_type=$1, hold_reason=$2, set_type_by=$3, set_type_at=now()
        WHERE id = ANY($4::int[])`,
      [set_type, set_type === 'hold' ? reason : null, req.user.name, ids]);
    for (const id of ids)
      await audit('order_line', id, `set_type:${set_type}`, set_type === 'hold' ? reason : null, q, req.user.name);
    res.json({ updated: ids.length, set_type });
  } catch (e) { next(e); }
});

// The readiness gates a Planning row carries to the client. readiness() answers
// a much larger question for the server — the cut arithmetic, the incoming
// sheets, the mix rows — and all of it was riding to the browser on every one
// of 356 lines. The planner's screen reads the three gates, the pending flag,
// and the four numbers boardShortOf() needs to name a shortfall; the rest is
// not read by ANY line of client code (verified by grep over client/src).
// planning-payload.test.js pins the list against what Planning.jsx,
// ReadinessCell and lib/boardShort.js actually touch.
const PLANNING_READINESS_FIELDS = Object.freeze([
  'artwork', 'tooling', 'die_number',
  'material', 'material_pending', 'board_drawn',
  'parent_needed', 'available_sheets', 'mix_active', 'mix_short',
  'children_per_parent', 'parent_size', 'cut_waste_pct',
  'stock_booking', 'board_material_id',
]);

export const leanReadiness = gates => {
  if (!gates) return gates;
  const out = {};
  for (const k of PLANNING_READINESS_FIELDS) if (k in gates) out[k] = gates[k];
  return out;
};

// The daily self-check, live on the Planning page: every plan and job card
// still to be CUT whose parent sheets do not add up against today's masters
// (sheet-units-scan.js — the same scan as npm run check:units). Cut cards are
// history and stay out of the alarm. Cached briefly per instance: the scan
// re-measures every open plan and card, and the page polls.
let unitAlarmCache = null;
r.get('/sheet-unit-alarms', async (req, res, next) => {
  try {
    const fresh = req.query.fresh === '1';
    if (!fresh && unitAlarmCache && Date.now() - unitAlarmCache.at < 5 * 60 * 1000) return res.json(unitAlarmCache.body);
    const out = await scanSheetUnits({ cardsOnlyBeforeCutting: true });
    const body = {
      at: new Date().toISOString(),
      lines: out.lines.filter(l => !l.cutting_done),
      cards: out.cards.filter(c => !c.cutting_done),
    };
    unitAlarmCache = { at: Date.now(), body };
    res.json(body);
  } catch (e) { next(e); }
});

r.get('/planning', async (req, res, next) => {
  try {
    // A misspelt scope is a 400 before the list is read, not after.
    planningScopeOf(req.query.scope);
    // pending/planned/ready are the planner's live queue; in_production lines
    // (already pushed to a job card) feed the "Completed" tab and the "All" view.
    // Newest sales order first (orders.id rises with entry), lines in their own
    // order within it — a PO booked this morning tops the queue instead of
    // sinking to wherever its delivery date fell. The table's default sort
    // mirrors this; any column header still re-sorts the queue by hand.
    // A carton made in parts is never planned itself — its parts are, each on
    // its own board (carton-parts.js) — so it is hidden while it has no job card
    // of its own. Once its pasting card exists it shows in Completed like any
    // pushed job (rolling it back there is still refused by the pasting-card
    // rule). The parts sort at the carton's own place in its order, side by
    // side, however late they were made.
    const rows = await q(`${LINE_VIEW}
      WHERE ol.status IN ('pending','planned','ready','in_production')
      AND (NOT EXISTS (SELECT 1 FROM order_lines xl WHERE xl.part_of_line_id = ol.id)
           OR EXISTS (SELECT 1 FROM job_cards xj WHERE xj.order_line_id = ol.id))
      ORDER BY ol.order_id DESC, COALESCE(ol.part_of_line_id, ol.id), ol.id`);
    // ?scope=queue | completed (planning-scope.js): the view above still reads
    // every row — the split is BY RUN, and the tab badges are counted off the
    // whole list — but everything below runs over the asked half only. That is
    // where the time and the 1.5 MB went: 269 of 370 lines were Completed, and
    // the planner's default tab renders none of them. No scope = every row and
    // the legacy bare array, for the bundles already open on the plant floor.
    res.json(await planningResponse(req.query.scope, rows, planningRows));
  } catch (e) { next(e); }
});

// The per-line work behind GET /planning, over whichever rows it is handed.
// Nothing in here depends on which OTHER rows came along except the run
// collapses in stampBoardState / stampPlateState, and planningResponse never
// splits a run — so a line reads the same whether it was asked for alone in its
// scope or with the whole list.
async function planningRows(rows) {
  // One batch of lookups for the whole queue instead of six per line — the
  // page cost no longer scales with how many lines are waiting. fg_available
  // is the verified FG matching each line (Internal Carton → Party Artwork →
  // Product Code), driving the queue's "FG Stock Available" column.
  const ctx = await readinessBatch(rows);
  // The traffic light over those same gates, so Planning and the floor can
  // never hold two opinions about one job. A planning LINE is not a job card:
  // it has no cutting stage of its own, so it is keyed negatively here — no
  // job_stages row can ever match, which leaves "Board cut" not-applicable
  // rather than late while the shade verdict still resolves by product. A
  // line already pushed rides a card (the gang PARENT for a ganged line) and
  // only its release stamp is read: the parent's manual override is
  // deliberately NOT applied, so a gang member's own readiness is never
  // silently rewritten by the press run it shares.
  const lightExtras = await lightForJobCards(
    rows.map(l => ({ id: -l.id, product_id: l.product_id })), one);
  // jc.id rides along with finalised_at now: Planning's one-click Issue
  // action needs the job card id so a card issued against an already-pushed
  // line can auto-return when printing completes (production.js keys the
  // auto-return off shade_card_issues.job_card_id).
  const released = new Map((rows.length ? await q(`
    SELECT ol.id AS line_id, jc.finalised_at, jc.id AS job_card_id
    FROM order_lines ol
    JOIN job_cards jc ON (jc.order_line_id = ol.id
         OR (ol.gang_run_id IS NOT NULL AND jc.gang_run_id = ol.gang_run_id
             AND jc.order_line_id IS NULL))
    WHERE ol.id = ANY($1::int[])`, [rows.map(l => l.id)]) : [])
    .map(c => [c.line_id, c]));
  // Shade card status for Planning's one-click Issue action: the module's
  // live card per product (shadeCardsFor already carries shade_card_id +
  // status), plus which cards are currently OUT so the button hides once a
  // card is already with printing.
  const shadeCards = await shadeCardsFor(rows.map(l => l.product_id));
  const shadeOpen = await q(`SELECT shade_card_id FROM shade_card_issues WHERE returned_at IS NULL`);
  const openSet = new Set(shadeOpen.map(x => x.shade_card_id));
  // Board on order per line — ONE query for the whole queue. Feeds the
  // three-state board verdict the chips filter on (covered / on_order /
  // short) so Planning and Print Planning speak the same vocabulary and a
  // GRN in procurement moves both at once.
  // Gates once per line, feeding BOTH the board verdict and the traffic
  // light, so the two can never describe different facts.
  const gatesByLine = new Map();
  for (const l of rows) gatesByLine.set(l.id, await readiness(l, one, ctx));
  // ONE rule for the verdict, shared with Print Planning, Job Cards and the
  // cutting queue — and the only place that can see a RUN's combined
  // requirement, which no per-line gate can (see stampBoardState).
  await stampBoardState(rows, {
    lineIdOf: l => l.id,
    gangIdOf: l => l.gang_run_id,
    gatesOf: l => gatesByLine.get(l.id),
  });
  // Plates, in the same vocabulary and the same one-query shape. A line with no
  // job card yet gets null, not red — the requirement is raised at finalisation.
  // The job card comes from `released`, NOT from the row — the same source the
  // payload's own job_card_id uses below. Reading l.job_card_id here silently
  // stamped nothing at all, because the raw row does not carry it.
  await stampPlateState(rows, {
    jobCardIdOf: l => released.get(l.id)?.job_card_id ?? null,
    gangIdOf: l => l.gang_run_id,
  });
  const out = [];
  for (const l of rows) {
    const gates = gatesByLine.get(l.id);
    const sc = shadeCards[l.product_id];
    out.push({
      ...l,                       // carries board_state, stamped above
      readiness: leanReadiness(gates),
      light: readinessLight({
        gates, ...lightExtras.get(-l.id),
        machineId: l.machine_id, finalisedAt: released.get(l.id)?.finalised_at ?? null, toolingOk: l.tooling_ok,
      }),
      // A part's pieces come from its own job card, never from FG stock
      // (carton-parts.js cartonLineBlock isPart) — so no Use FG Stock or Complete
      // from Stock is offered on its row.
      fg_available: l.part_of_line_id ? 0 : fgAvailableFromCtx(l, ctx),
      job_card_id: released.get(l.id)?.job_card_id ?? null,
      shade_card_id: sc?.shade_card_id ?? null,
      shade_status: sc?.status ?? null,
      shade_with_printing: openSet.has(sc?.shade_card_id),
    });
  }
  return out;
}

// Distinct spec values the Product Master actually uses — feeds the planning
// engine's Coating / Special pickers so they offer the real plant vocabulary
// ("Aqueous Varnish", "Drip Off", …) instead of a hardcoded enum. Ordered by
// how common each value is; free typing still passes through (datalist).
r.get('/spec-options', async (_req, res, next) => {
  try {
    const opts = {};
    for (const col of ['coating', 'special', 'colour_type', 'print_process', 'pantone_codes', 'metallic_details', 'pasting_type', 'leafing_colour']) {
      const rows = await q(
        `SELECT ${col} AS v FROM products WHERE ${col} IS NOT NULL AND ${col} <> ''
         GROUP BY ${col} ORDER BY COUNT(*) DESC, ${col}`);
      opts[col] = rows.map(x => x.v);
    }
    res.json(opts);
  } catch (e) { next(e); }
});

// Popup payload for "Use FG Stock" straight from the Planning Queue: the order
// context, the codes, and every verified stock reference that matches by the
// code hierarchy — with the running ledger for each reference.
r.get('/order-lines/:id/fg-match', async (req, res, next) => {
  try {
    const line = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    if (!line) return res.status(404).json({ error: 'Line not found' });
    const lots = await q(`
      SELECT fl.*, (fl.qty - fl.consumed_qty) AS remaining,
             fp.name AS lot_product_name, fp.code AS lot_product_code,
             fp.internal_carton_code AS lot_carton_code, fp.party_artwork_code AS lot_artwork_code,
             jc.jc_number AS source_batch, o.po_number AS source_po
      FROM fg_lots fl
      JOIN products fp ON fp.id = fl.product_id
      JOIN products p ON p.id = $1
      LEFT JOIN job_cards jc ON jc.id = fl.job_card_id
      LEFT JOIN order_lines sol ON sol.id = fl.order_line_id
      LEFT JOIN orders o ON o.id = sol.order_id
      WHERE fl.status='verified' AND COALESCE(fl.retired,0)=0
        AND (fl.qty - fl.consumed_qty) > 0 AND ${fgMatchPredicate()}
      ORDER BY fl.id`, [line.product_id]);
    const withMatch = lots.map(l => ({
      ...l,
      matched_by: fgMatchedBy(line, {
        internal_carton_code: l.lot_carton_code, party_artwork_code: l.lot_artwork_code, code: l.lot_product_code,
      }),
    }));
    // Ledger rows for the matched references (most recent first, capped).
    const refs = [...new Set(withMatch.map(l => l.lot_number))];
    const ledger = refs.length ? await q(`
      SELECT * FROM fg_movements WHERE ref_number = ANY($1::text[]) ORDER BY id DESC LIMIT 50`, [refs]) : [];
    res.json({
      line: {
        id: line.id, po_number: line.po_number, customer_name: line.customer_name,
        internal_carton_code: line.internal_carton_code, party_artwork_code: line.party_artwork_code,
        product_code: line.product_code, product_name: line.product_name,
        gsm: line.gsm, size: line.size, coating: line.coating, board_name: line.board_name,
        qty: line.qty, fg_consumed_qty: line.fg_consumed_qty || 0,
        balance_to_produce: netProduceQty(line), status: line.status,
      },
      fg_available: withMatch.reduce((s, l) => s + l.remaining, 0),
      lots: withMatch,
      ledger,
    });
  } catch (e) { next(e); }
});

// Master-driven spec fields a planner may edit in the planning engine.
// board_material_id joins the list so a warehouse stock selection follows the
// same philosophy: save for this job only, or update the Product Master.
// Printing colour and process ride the SAME job-only/master fork as every other
// spec field, so "change it in Planning → asked whether to update the master →
// audited" comes for free rather than growing a second, divergent path.
const SPEC_FIELDS = ['ups', 'wastage_pct', 'colors', 'colour_type', 'print_process', 'cmyk_colours', 'pantone_colours', 'pantone_codes', 'metallic_colours', 'metallic_details', 'print_instructions', 'pasting_type', 'coating', 'special', 'emboss', 'leafing', 'leafing_colour', 'child_l', 'child_w', 'parent_l', 'parent_w', 'board_material_id', 'party_artwork_code', 'output_number', 'shade_card_number', 'shade_card_date', 'die_number', 'block_number'];
const INT_SPEC = ['ups', 'colors', 'cmyk_colours', 'pantone_colours', 'metallic_colours', 'emboss', 'leafing', 'board_material_id'];
const TEXT_SPEC = ['colour_type', 'print_process', 'pantone_codes', 'metallic_details', 'print_instructions', 'pasting_type', 'coating', 'special', 'leafing_colour', 'party_artwork_code', 'output_number', 'shade_card_number', 'shade_card_date', 'die_number', 'block_number'];

// Board grade (brand) + GSM live on the product but ARE the board's identity —
// when the finalised board changes, they follow it. First word = grade (matches
// the board_grade backfill), "NNN gsm" in the name/spec = GSM.
function boardIdentity(board) {
  if (!board) return {};
  const grade = String(board.name || '').trim().split(/[\s·]+/)[0] || null;
  const m = String(board.name || '').match(/(\d{2,4})\s*gsm/i) || String(board.spec || '').match(/(\d{2,4})\s*gsm/i);
  return { board_grade: grade, gsm: m ? +m[1] : null };
}

r.post('/order-lines/:id/plan', canPlanWork, async (req, res, next) => {
  try {
    // Press + date now live in Print Planning; the engine locks spec, cut plan
    // and remarks only. machine_id/planned_date are accepted for compatibility
    // but never required — absent values leave the stored ones untouched.
    const { machine_id, planned_date, tooling_ok, wastage_sheets, notes, spec = {}, update_master, leftover, qty } = req.body;
    // A DRAFT save is the planner's "save my work" — every figure on the screen
    // is written exactly as a lock writes it, but the job does not leave the To
    // Plan list. It is not a weaker save; it is the same save without the status
    // flip, so re-opening the engine finds the work where it was left.
    //
    // Nothing downstream sees a draft: BOARD_DEMAND_STATUSES starts at
    // 'planned', so a job still sitting at 'pending' claims no board, raises no
    // committed figure and reaches no station. That is what makes this safe to
    // offer — a half-finished plan cannot quietly start competing for stock.
    const draft = !!req.body.draft;
    // Boards the mix planned but the shelf could not cover. Collected inside the
    // transaction, spoken after it commits: the plan is saved either way.
    const boardShortfalls = [];
    // A parent the planner sent to the master that stayed on this job, because
    // the master's own board cannot yield it (keepParentOffImpossibleMaster).
    let parentKeptJobOnly = false;
    // The master's own parent ('L×W') this save cleared because the master's
    // board moved out from under it (masterParentCannotStay), and the fields
    // the Product Master actually took — the toast counts these, not the ticks.
    let masterParentCleared = null;
    let masterWritten = [];
    // When the master's parent is cleared: the product's OTHER open plans the
    // save pinned to it (pinParentOnMasterClear), and the parent THIS plan keeps.
    let parentPinnedLines = [];
    let jobParentKept = null;
    // A quantity sent for a PART, kept as it was: a part's quantity is its
    // carton's (carton-parts.js C3). Said in the save's toast, never refused.
    let partQtyKept = false;
    await tx(async (qc, oc) => {
      // A parts save in flight is waited for, FIRST — before any row lock, which
      // would deadlock against it (it holds the exclusive lock, then the rows).
      await qc(`SELECT pg_advisory_xact_lock_shared(hashtext('product_parts'))`);
      let line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      // A ganged line's plan can dissolve its gang (a board change below: the
      // mate's UPDATE and the run's DELETE). Take the run first, the order a push
      // on the mate takes them in (helpers.js lockLineGangFirst — NO KEY UPDATE,
      // which still admits the share-lock another save's second line UPDATE
      // takes on the run), then read the line again under it.
      if (line.gang_run_id) {
        const gangId = line.gang_run_id;
        await oc('SELECT id FROM gang_runs WHERE id=$1 FOR NO KEY UPDATE', [gangId]);
        line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
        if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
        if (line.gang_run_id && line.gang_run_id !== gangId)
          throw Object.assign(new Error('This line moved to another gang just now — refresh and try again'), { status: 409 });
      }
      // A carton made in parts is refused: it has no board of its own, its parts
      // are planned instead (carton-parts.js C2), and a plan written on it would
      // claim its own master's board. Asked while HOLDING the line (after the run,
      // the order every lock here takes them in), in a fresh statement: an order
      // edit converts a line under the same SHARED parts lock, holding the line
      // FOR UPDATE — this waits for it, and then sees its parts.
      await oc('SELECT id FROM order_lines WHERE id=$1 FOR KEY SHARE', [req.params.id]);
      const cartonBlock = cartonLineBlock({ hasParts: await hasPartLines(req.params.id, oc) });
      if (cartonBlock) throw Object.assign(new Error(cartonBlock), { status: 409 });

      // Planning is over once the job leaves for the floor. This route rewrites
      // sheets_required, parent_sheets_required, the spec override and the board
      // mix (clearMixPlan wipes it outright) — all of it frozen into the job card
      // at finalise, into children_per_parent, and into the board already issued
      // to cutting. Re-locking a job that has been cut and printed would true its
      // consumption and cutting variance up against a plan that no longer
      // describes what the plant physically did.
      //
      // Nothing enforced this before: only `pending` was ever branched on (for
      // the status flip below), so an in_production line sailed straight through.
      // Reversing the job card back to Planning is the supported way to re-plan —
      // the floor already uses it — so this refuses and names that path rather
      // than silently rewriting production history.
      if (!['pending', 'planned', 'ready'].includes(line.status)) {
        throw Object.assign(
          new Error(`This plan is locked — ${line.status.replace(/_/g, ' ')} work cannot be re-planned. `
            + 'Reverse the job card back to Planning first if the cut plan really must change.'),
          { status: 409, body: { code: 'PLAN_ALREADY_EXECUTED', at: { stage: null, status: line.status } } });
      }

      const product = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);

      // Order quantity is editable from the engine. Update it BEFORE the cut plan
      // is computed so the sheet count reflects the new requirement. Guarded by
      // what's already gone out the door.
      if (qty !== undefined && qty !== null && qty !== '') {
        const nq = Math.round(+qty);
        if (!Number.isFinite(nq) || nq <= 0)
          throw Object.assign(new Error('Order quantity must be greater than zero'), { status: 400 });
        if (nq < line.dispatched_qty)
          throw Object.assign(new Error(`Quantity cannot go below the ${line.dispatched_qty} already dispatched`), { status: 400 });
        if (nq !== line.qty && line.part_of_line_id) {
          // A part is made for its carton: syncPartLines sets its quantity from
          // the carton's (carton-parts.js C3), and the next edit would undo a
          // figure typed here. The engine shows a part's box read-only, so only
          // an old tablet bundle or a direct call sends one — kept as it was, on
          // the record, and the rest of the plan saves (warn, never refuse).
          partQtyKept = true;
          await audit('order_line', line.id, 'part_qty_kept',
            `planning engine sent qty ${nq} — kept ${line.qty}: a part's quantity follows its carton`, qc, req.user.name);
        } else if (nq !== line.qty) {
          await qc('UPDATE order_lines SET qty=$1 WHERE id=$2', [nq, line.id]);
          await audit('order_line', line.id, 'qty_edit', `${line.qty} → ${nq} (planning engine)`, qc, req.user.name);
          line.qty = nq;
        }
      }

      // Which provided spec fields differ from the product master — and which
      // ones were deliberately set BACK to the master (clearing an override)?
      const changed = {};
      const cleared = [];
      for (const f of SPEC_FIELDS) {
        if (spec[f] === undefined || spec[f] === null || spec[f] === '') continue;
        const v = INT_SPEC.includes(f) ? Math.round(+spec[f]) : (TEXT_SPEC.includes(f) ? spec[f] : +spec[f]);
        if (String(v) !== String(product[f])) changed[f] = v;
        else cleared.push(f);
      }

      const prev = line.spec_override
        ? (typeof line.spec_override === 'string' ? JSON.parse(line.spec_override) : line.spec_override)
        : {};

      // Master-update philosophy: either persist to the Product Master for all
      // future jobs, or keep the change scoped to this job as an override.
      //
      // The choice is per FIELD, not per save. A planner who retunes ups for
      // good and trims the parent for this run only was previously forced to
      // answer one question for both — and answering it either way filed one of
      // the two changes in the wrong place. `master_fields` is the subset of
      // `changed` the planner ticked; everything else in the same save falls
      // through to the job-only override below. Omitting it entirely keeps the
      // old all-or-nothing behaviour, so every existing caller is unaffected.
      // splitMasterFields, the master parent guards and the override — the whole
      // spec decision — are planSaveSpec (plan-save.js), driven for real by
      // plan-save-spec.test.js. The route writes what it decided.
      const decided = await planSaveSpec({
        changed, cleared, product, prev, updateMaster: !!update_master, masterFields: req.body.master_fields,
        sheetOf: id => oc('SELECT sheet_l, sheet_w FROM materials WHERE id=$1', [id]),
      });
      const { toMaster, toJob, nextOverride, eff } = decided;
      parentKeptJobOnly = decided.keptJobOnly;
      masterParentCleared = decided.masterParentCleared;
      jobParentKept = decided.jobKeeps;
      // Existing plans keep the parent they were made on; only future orders
      // follow the board. This plan keeps its own (planSaveSpec); the product's
      // OTHER open plans are pinned here, before the master write — the order
      // lockSharedSheet takes the rows in too.
      if (masterParentCleared) {
        parentPinnedLines = await pinParentOnMasterClear({
          productId: product.id, oldParent: { parent_l: product.parent_l, parent_w: product.parent_w },
          excludeLineIds: [line.id], user: req.user.name, why: 'from planning' }, qc);
      }
      if (Object.keys(toMaster).length) {
        {
          masterWritten = Object.keys(toMaster);
          // Finalising the board also carries its grade + GSM back to the master —
          // the board IS the source of both, so they never drift out of sync.
          const masterChanged = { ...decided.masterSets };
          if (toMaster.board_material_id) {
            const nb = await oc('SELECT name, spec FROM materials WHERE id=$1', [toMaster.board_material_id]);
            const id = boardIdentity(nb);
            if (id.board_grade) masterChanged.board_grade = id.board_grade;
            if (id.gsm != null) masterChanged.gsm = id.gsm;
            // The denormalised copy follows the link here too. It did not
            // before — board_name is not in SPEC_FIELDS, so this path wrote the
            // grade and GSM but left the name naming the old board, exactly the
            // drift syncProductBoardName() exists to prevent on the master form
            // (its comment already claims Planning keeps the two in step; for
            // the stored column that was not true). It matters more now: a
            // product raised without a board has NO name to go stale, and
            // Planning is the first place one is ever chosen — leave it out and
            // the Board column in the Products master stays blank for good.
            // Guarded by `changed.board_material_id`, so this is a REAL link
            // change and no rate edit can reformat a thousand legacy names.
            if (nb?.name) masterChanged.board_name = nb.name;
            // This IS the journey completing. A product raised without a board
            // was parked on a placeholder and flagged spec_incomplete; naming
            // the real board here is precisely the fact the flag was waiting
            // for, so it clears itself rather than needing a second trip to
            // Masters. Only on a board change — an update that merely retunes
            // ups or colours has not answered the question the flag asks.
            if (product.spec_incomplete) masterChanged.spec_incomplete = 0;
          }
          const sets = Object.keys(masterChanged).map((c, i) => `${c}=$${i + 1}`).join(',');
          await qc(`UPDATE products SET ${sets} WHERE id=$${Object.keys(masterChanged).length + 1}`,
            [...Object.values(masterChanged), product.id]);
          await audit('product', product.id, 'master_update',
            (`from planning: ${Object.entries(masterChanged).filter(([f]) => !(masterParentCleared && (f === 'parent_l' || f === 'parent_w')))
              .map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v}`).join('; ')}`
              + (masterParentCleared ? `; parent_l, parent_w: ${masterParentCleared} → none (follows the board)` : '')).slice(0, 500),
            qc, req.user.name);
        }
      }
      // Everything the planner did NOT tick — and every field of an ordinary
      // "Save for this Job Only" — stays on the line. Both audit rows can be
      // written for one save now, which is the point: a split decision leaves a
      // split trail, naming which fields went where.
      // The sides this plan keeps from a cleared master are said as a pin (the
      // same line the product's other plans get), not as the planner's edits.
      const ownJob = Object.entries(toJob).filter(([f]) => !decided.keptSides.includes(f));
      if (ownJob.length) {
        await audit('order_line', line.id, 'spec_override',
          (`job-only: ${ownJob.map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v}`).join('; ')}`
            + (parentKeptJobOnly ? ' · parent kept job-only — the master\'s own board cannot yield it' : '')).slice(0, 500),
          qc, req.user.name);
      }
      if (decided.keptSides.length) {
        await audit('order_line', line.id, 'parent_pinned',
          `parent ${jobParentKept} kept — the product master's parent was cleared; this plan keeps the sheet it was made on (from planning)`,
          qc, req.user.name);
      }
      const jobOverride = Object.keys(nextOverride).length ? nextOverride : null;

      const wastage = wastage_sheets === '' || wastage_sheets == null ? null : Math.max(0, Math.round(+wastage_sheets));
      const sheets = sheetsRequired(eff, netProduceQty(line), wastage);
      const board = await oc('SELECT * FROM materials WHERE id=$1', [eff.board_material_id]);
      // Parent sheet is the product's own finalised size when set, else the board's.
      // …and a finalised size LARGER than the board it is trimmed from is
      // physically impossible — no guillotine enlarges a sheet — yet nothing
      // refused it, so a drifted master (a 25×38 parent filed against a
      // 23×26.5" board, straight off a live screenshot) locked plans whose
      // whole cut arithmetic ran on a sheet the warehouse cannot supply.
      // Orientation-aware (sorted axes) and equal-is-fine — see the helper.
      //
      // The refusal itself now lives in planLockParent so the gang/merge lock
      // asks the identical question; this line is unchanged in behaviour and
      // in wording. See plan-lock-parent.test.js.
      const parent = planLockParent(eff, board);
      // sizedFit, never bare childFit: an unsized pair answers "1 cut" and that
      // guess is what CI-JC-0991 locked (2,725 child → 2,725 parent, 25 Nov).
      // A plan is refused until both sizes are on file — draft or lock, since
      // a saved draft's parent figure already prices PRs and freezes.
      const planRef = product.code || eff.name || product.name;
      const fit = sizedFit(parent, eff, planRef, draft ? 'save this plan' : 'lock this plan');
      const parentSheets = parentSheetsRequired(sheets, fit.count);
      // The unit invariant, on the figures about to be written. Trivially true
      // on a fresh sized fit — it is here so a future edit to the arithmetic
      // above cannot write parent sheets that do not match the cuts, and so the
      // area cross-check (independent of childFit) gets its say.
      assertSheetUnits({ ref: planRef, childSheets: sheets, parentSheets, cpp: fit.count,
        liveFit: fit, parent, child: eff });
      // Leftover decision — validated against the effective board's real
      // strips so a stale client can't book nonsense. Rules:
      //   leftover sent        → store it (push:false stores NULL)
      //   leftover absent      → keep the saved decision, UNLESS the board
      //                          changed in this lock (strips no longer match).
      let leftoverPlan = null;
      if (leftover?.push && leftover.strip) {
        const strips = leftoverStrips(parent, eff);
        const pick = strips.find(s =>
          Math.abs(s.l - +leftover.strip.l) < 0.01 && Math.abs(s.w - +leftover.strip.w) < 0.01);
        if (!pick) throw Object.assign(new Error('Leftover strip does not match this board\'s cut plan'), { status: 409 });
        if (!pick.usable) throw Object.assign(new Error(`Strip ${pick.l}×${pick.w}" is under 3" — waste, not stock`), { status: 409 });
        leftoverPlan = { push: true, strip: { l: pick.l, w: pick.w }, strips_per_parent: pick.strips_per_parent,
                         est_sheets: parentSheets, decided_by: req.user.name, decided_at: new Date().toISOString() };
      }
      const keepSaved = leftover === undefined && !changed.board_material_id;
      const prevPlanRaw = typeof line.leftover_plan === 'string' ? JSON.parse(line.leftover_plan) : line.leftover_plan;
      // keepSaved never carries a v2 (per-mix-row) plan forward. Its rows are
      // frozen against mix rows this very save is about to replace or clear
      // (replaceMixPlan/clearMixPlan below), so "keep what was saved" would
      // re-bank LO-PLAN-<line>-<mat> batches for boards the new plan may not
      // cut at all — and cutting-complete would skip them (board absent from
      // the issue), stranding phantom planned stock. A v2 plan exists only
      // when THIS request's mix_leftovers derives it fresh, in the mix block.
      // Legacy single-board plans keep the old keepSaved contract untouched.
      const prevPlan = prevPlanRaw?.version === 2 ? null : prevPlanRaw;
      const finalLeftover = leftover !== undefined ? leftoverPlan : (keepSaved ? prevPlan : null);
      // Planned date is generated the moment the plan locks: an explicit value
      // wins, else the one already stored, else today's lock date. Date columns
      // in this schema are TEXT (YYYY-MM-DD), so the fallback must be text too —
      // CURRENT_DATE::text keeps COALESCE type-consistent.
      // Whose stock the plan runs on. A run decides this once for the whole
      // pile (POST /gang-runs/:id/stock-booking stamps the members), so a
      // member line never takes a per-line value from here. A mix books shelf
      // boards by definition, so locking a mix forces the plan back to 'book'
      // — a fresh_pr flag beside stock-drawing mix rows would fence the claim
      // while the mix draws the shelf, over-quoting free everywhere.
      const wantsMix = Array.isArray(req.body.mix) && req.body.mix.length > 0;
      const stockBooking = line.gang_run_id ? null
        : wantsMix ? 'book'
          : ['book', 'fresh_pr'].includes(req.body.stock_booking) ? req.body.stock_booking : null;
      // A mix save's leftover decision is v2, derived from req.body.
      // mix_leftovers inside the mix block below — only there do the
      // validated rows exist — and written by it. Neither the legacy
      // `leftover` field nor a kept legacy plan applies to a mixed line
      // (which board's strip would a single {push, strip} even name?), so
      // the lock starts from NULL and the mix block writes the real value.
      // No-mix saves store finalLeftover exactly as they always did.
      const storedLeftover = wantsMix ? null : finalLeftover;
      // THE OVER-ISSUE ALARM (over-issue-gate.js) — ONE judgement per save. The
      // yardstick is this plan at the plant's STANDARD wastage (Anik: "add the
      // wastage edits to the alarm too"): wastage raised above the standard buys
      // board exactly as an override does. A save with no Board Mix is judged
      // right here, before a figure is written; a save carrying one is judged in
      // the mix block below, once its rows are priced, on whichever is larger —
      // the plan or the pile the mix adds up to.
      const netQty = netProduceQty(line);
      const engineParent = parentSheetsRequired(sheetsRequired(eff, netQty, DEFAULT_WASTAGE_SHEETS), fit.count);
      const wastageUsed = Math.max(0, sheets - Math.ceil(netQty / Math.max(1, eff.ups)));
      const judgePlan = async (issuing, via) => {
        const ref = eff.name || product.name;
        // Both yield columns on the STANDARD make-ready — what the extra board
        // turns into if the press comes to colour as it usually does.
        const yieldAt = parents => sheetYield({ parents, cpp: fit.count, ups: eff.ups, wastage: DEFAULT_WASTAGE_SHEETS });
        const out = overIssueRefusal({
          required: engineParent, issuing, ack: req.body.ack_over_issue,
          context: {
            where: 'line', ref, action: draft ? 'save' : 'lock', via,
            child_sheets: sheets, cpp: fit.count,
            wastage: wastageUsed, wastage_standard: DEFAULT_WASTAGE_SHEETS,
            products: [{ name: ref, code: product.code, ordered: line.qty,
              yield_required: yieldAt(engineParent), yield_issuing: yieldAt(issuing) }],
          },
        });
        if (out.acked) {
          await audit('order_line', line.id, 'over_issue_confirmed',
            overIssueAuditText({ ref, judged: out.judged, via,
              wastage: wastageUsed, standard: DEFAULT_WASTAGE_SHEETS,
              action: draft ? 'plan saved' : 'plan locked' }),
            qc, req.user.name);
        }
      };
      if (!wantsMix) await judgePlan(parentSheets, 'wastage');
      // A draft has no planned date. The lock is what schedules a job, and
      // stamping today onto a job still sitting in To Plan would date work
      // nobody has committed to — the Print Planning board reads that column.
      await qc(`UPDATE order_lines SET machine_id=COALESCE($1, machine_id),
                  planned_date=${draft ? 'COALESCE($2, planned_date)' : 'COALESCE($2, planned_date, CURRENT_DATE::text)'},
                  sheets_required=$3, parent_sheets_required=$4,
                  tooling_ok=COALESCE($5, tooling_ok), spec_override=$6, wastage_sheets=$7, notes=$8,
                  leftover_plan=$9, stock_booking=COALESCE($11, stock_booking) WHERE id=$10`,
        [machine_id || null, planned_date || null, sheets, parentSheets,
         tooling_ok === undefined ? null : (tooling_ok ? 1 : 0),
         jobOverride ? JSON.stringify(jobOverride) : null,
         wastage, notes === undefined ? line.notes : (notes || null),
         storedLeftover ? JSON.stringify(storedLeftover) : null, line.id, stockBooking]);

      // The mix is frozen against the cut plan that produced it — `ups` and
      // `covers` were computed then. Re-planning changes the requirement, the
      // child size or the board underneath it, so a stored mix would balance
      // against arithmetic that no longer holds. Accept a fresh mix when the
      // client sends one; otherwise clear what is there and make the planner
      // rebuild it, rather than releasing a job on a stale balance.
      let v2Plan = null;            // {version:2, rows:[…]} — set by the mix block, banked below
      const mixMats = new Map();    // material_id → its materials row, for the per-row bank
      if (Array.isArray(req.body.mix) && req.body.mix.length) {
        // A gang shares ONE board across several jobs and buys it on a single
        // combined PR. Unpicking one member's board is out of scope, exactly as
        // planMove() already refuses. Same wording, so the floor hears one story.
        if (line.gang_run_id) throw Object.assign(
          new Error(`${product.name} prints in a gang — move the gang's board from Planning`),
          { status: 409 });
        const plannedUps = fit.count;
        if (!(plannedUps > 0)) throw Object.assign(
          new Error('This board and child size cut nothing — fix the cut plan before mixing boards'),
          { status: 409 });
        // One rule for which sheet a row cuts from, shared by the chosen-cuts
        // validation below AND the v2 leftover derivation further down, so
        // the two can never disagree about a row's parent: the planned role
        // cuts from the trimmed parent (effectiveParent — `parent` above), a
        // substitute from its own mother sheet.
        const rowParentFor = (role, mat) =>
          role === 'planned' ? parent : { sheet_l: mat.sheet_l, sheet_w: mat.sheet_w };
        const rows = [];
        for (const raw of req.body.mix) {
          // spec rides along solely for the leftover path below —
          // findOrCreateLeftoverMaster stamps the source board's spec onto
          // the leftover master it mints.
          const mat = await oc('SELECT id, name, spec, sheet_l, sheet_w FROM materials WHERE id=$1',
            [+raw.material_id]);
          if (!mat) throw Object.assign(new Error('Unknown board in the mix'), { status: 400 });
          mixMats.set(mat.id, mat);
          // Deliberately NOT effectiveParent(eff, mat): eff.parent_l/parent_w (when
          // set) is a finalised trim of the board CURRENTLY locked in, not a size
          // every candidate would share — folding it into every candidate's fit
          // would silently make ups_differ always false, since every row would be
          // measured against the same overridden sheet regardless of what it
          // actually is physically cut from.
          //
          // This leaves plannedUps (which DOES honour the trim) asymmetric with
          // every candidate's native fit. Checked against live data before
          // shipping: 980 of 1,594 products carry parent_l/parent_w, and NONE of
          // them differs from its board's own sheet size, so the asymmetry is
          // inert today and no real substitution is wrongly refused. Should a
          // genuine trim ever be entered, this errs toward calling the candidate
          // 'heavy' and refusing the save — the safe direction.
          // Sized or refused, like the planned row: an unsized substitute
          // would quietly count 1 cut and price its pile 1:1 (CI-JC-0991).
          const ups = sizedFit(mat, eff, `${planRef} · ${mat.name}`, 'mix this board').count;
          const flags = substitutionFlags({
            plannedBoard: { id: eff.board_material_id, name: board?.name },
            candidateBoard: mat, plannedUps, candidateUps: ups });
          if (!flags.ok) throw Object.assign(
            new Error(`${mat.name} cannot substitute for ${board?.name} — the grade must match`),
            { status: 409 });
          // REPEALED 2026-08-05 (decided by Anik) — this used to 409 here:
          // `${mat.name} cuts ${ups} up against ${plannedUps} — a different
          // imposition needs its own plate, not a substitution`. Differing
          // cuts are planner intent now: the plate never changes — the
          // child/print sheet is identical across every row of a mix — only
          // how many of it each board yields. The refusal's real basis was
          // never a plant rule; it was arithmetic downstream: job_cards
          // stored children_per_parent as a single INTEGER, so a mix of
          // differing ups had no one value for cuttingVariance() to derive
          // parents from. That basis is gone — variance has been per-board
          // since this wave's Task 3 (mixCuttingVariance, judging each row
          // against its OWN cuts, with a per-board true-up at cutting
          // completion) — so nothing downstream needs a shared integer any
          // more.
          //
          // flags.ups_differ is still computed above and still returned
          // as-is: severity/labelling never changed (chosen cuts change how
          // a board is CUT, never what it IS), and the client still reads it
          // to drive the reason-required warning.
          const role = mat.id === +eff.board_material_id ? 'planned' : 'substitute';
          // Same per-row parent rule the v2 leftover derivation uses below
          // (rowParentFor, declared above) — so a chosen cut count is
          // validated against exactly the sheet it will actually be banked
          // against.
          const rowParent = rowParentFor(role, mat);
          // The board's natural ceiling when nothing is chosen: a
          // substitute's is its own native fit (`ups` above); the planned
          // row's is plannedUps itself, the unit the requirement was derived
          // in — not `ups`, which for the planned row can differ from
          // plannedUps in the (today inert — see the comment above) parent-
          // override edge case. Today's behaviour when no chosen value is
          // sent — unchanged.
          const naturalMax = role === 'planned' ? plannedUps : ups;
          let chosenUps = naturalMax;
          if (raw.ups !== undefined && raw.ups !== null && raw.ups !== '') {
            // Coerce & guard BEFORE validating. chosenCutsValid's own
            // internal `Math.round(+k || 0)` would silently reinterpret
            // garbage (a non-numeric string, or a fraction like 2.9) into a
            // DIFFERENT integer than the one this block would go on to
            // store — and job_board_mix.ups is INTEGER NOT NULL CHECK
            // (ups > 0), so a fractional value would fail there as a raw
            // type-cast error instead of a plain refusal here.
            // Number.isFinite + Number.isInteger is the guard; `+raw.ups` is
            // not.
            const rawUps = Number(raw.ups);
            if (!Number.isFinite(rawUps) || !Number.isInteger(rawUps)) throw Object.assign(
              new Error(`Enter a whole number of cuts for ${mat.name}`), { status: 400 });
            const cutsCheck = chosenCutsValid(rowParent, eff, rawUps);
            if (!cutsCheck.ok) throw Object.assign(
              new Error(`${mat.name}: ${cutsCheck.why}`), { status: 409 });
            chosenUps = rawUps;
          }
          // Coerce NUMERICALLY before the DB sees it. Postgres orders NaN above
          // every other double, so 'NaN'::double precision > 0 is TRUE — a
          // non-numeric sheets would sail through both CHECK (sheets > 0) and
          // CHECK (covers > 0) and poison this line's balance permanently.
          // Number.isFinite is the guard; `+raw.sheets || 0` is not.
          const sheets = Number(raw.sheets);
          if (!Number.isFinite(sheets) || !(sheets > 0)) throw Object.assign(
            new Error(`Enter a sheet count for ${mat.name}`), { status: 400 });
          // A substitution WITHOUT a reason is a soft alarm, never a refusal.
          // This used to 400 (`Give a reason for using ${mat.name}`) and it
          // stopped a plan the plant had already decided on — the board is in
          // the warehouse, the grade matches, the ups match, the mix balances,
          // and the only thing missing was a sentence.
          //
          // A blank one no longer lands NULL either: a SUBSTITUTE row falls back
          // to DEFAULT_MIX_REASON, so the job card, the allocation note and the
          // audit trail all read the same plain sentence. The client pre-fills
          // that same constant, so this is a backstop for a cleared field or a
          // caller that isn't the planning engine — not the normal path. The
          // PLANNED row keeps NULL: its own board needs no explaining.
          //
          // flags.reason_required is unchanged and still true here — it is what
          // drives the warning on screen. It just no longer decides the request.
          // The HARD refusals above stay hard: wrong grade, and an ups change
          // that needs its own plate. Those are physics; this was paperwork.
          const reason = String(raw.reason || '').trim()
            || (role === 'substitute' ? DEFAULT_MIX_REASON : null);
          // A named lot must belong to the board it is named against. Nothing in
          // the schema enforces the pair — job_board_mix carries material_id and
          // stock_batch_id as independent FKs — so a client bug could file a lot
          // under the wrong board and consumeFifo would silently ignore it at
          // issue, quietly demoting a deliberate lot choice back to FIFO. Refuse
          // it here, where the planner is still looking at the screen.
          let batchId = null;
          if (raw.stock_batch_id) {
            batchId = +raw.stock_batch_id;
            const b = await oc('SELECT id FROM stock_batches WHERE id=$1 AND material_id=$2',
              [batchId, mat.id]);
            if (!b) throw Object.assign(
              new Error(`That lot does not belong to ${mat.name} — pick a lot of this board, or leave it blank for FIFO`),
              { status: 409 });
          }
          rows.push({
            material_id: mat.id,
            stock_batch_id: batchId,
            sheets,
            ups: chosenUps,
            covers: rowCovers({ sheets, ups: chosenUps, plannedUps }),
            role,
            reason,
          });
        }
        const bal = mixBalance({ required: parentSheets, rows });
        // Under-coverage only. Over-coverage is the planner's decision and is
        // often unavoidable once cuts differ — see mixBalance's `sufficient`.
        if (!bal.sufficient) throw Object.assign(
          new Error(`The board mix covers ${Math.round(bal.covered)} of ${Math.round(bal.required)} parent sheets — allocate ${Math.ceil(bal.balance)} more`),
          { status: 409 });
        // THE OVER-ISSUE ALARM — this save's one judgement (judgePlan, above the
        // plan's UPDATE), taken here because only now is the pile priced: the
        // check just above refuses UNDER-coverage only, and a mix row's sheets
        // are typed by hand. Judged on whichever is larger, the plan at the
        // typed wastage or the pile the mix adds up to — before any mix row is
        // written; a refusal rolls the figures above back with it.
        await judgePlan(Math.max(parentSheets, Math.round(bal.covered)),
          Math.round(bal.covered) > parentSheets ? 'mix' : 'wastage');

        // ── Per-row leftover choices (v2) ─────────────────────────────────
        // req.body.mix_leftovers: [{material_id, bank}] — banking is opt-in
        // per mix row. The strip is derived HERE from the row's own geometry,
        // never taken from the client: a planned-role row cuts from the
        // trimmed parent (effectiveParent — `parent` above), a substitute
        // from its own mother sheet, the same asymmetry the ups computation
        // above documents at length. The stored shape matches production.js's
        // cutting-complete v2 reader field for field — {version:2, rows:
        // [{material_id, cuts, strip:{l,w}, strips_per_parent, est_sheets}]}
        // — where est_sheets is that row's PARENT sheets (job_board_mix
        // .sheets), the figure the confirm replaces with actualParents.
        // A bank request for a board not in the mix is ignored, not refused:
        // the mix rows are the plan, the toggles only decorate them. No
        // mix_leftovers at all (or every row off) leaves v2Plan null — the
        // main UPDATE above already stored NULL, and the bank section below
        // sweeps whatever an earlier lock banked.
        const bankWanted = new Map(
          (Array.isArray(req.body.mix_leftovers) ? req.body.mix_leftovers : [])
            .map(x => [+x.material_id, !!x.bank]));
        const v2Rows = [];
        for (const row of rows) {
          if (!bankWanted.get(row.material_id)) continue;
          const mat = mixMats.get(row.material_id);
          const rowParent = rowParentFor(row.role, mat);
          // row.ups is the planner's CHOSEN cuts (validated against this same
          // rowParent above, so cuts and strips can never disagree about the
          // parent). At the board's own max chosenStrips resolves to
          // leftoverStrips; below it, the sub-max layout's strips.
          const strips = chosenStrips(rowParent, eff, row.ups);
          if (!strips.length) throw Object.assign(
            new Error(`No strip left to bank on ${mat.name}`), { status: 409 });
          const usable = strips.filter(s => s.usable);
          if (!usable.length) {
            const best = [...strips].sort((a, b) => (b.l * b.w) - (a.l * a.w))[0];
            throw Object.assign(
              new Error(`Strip ${best.l}×${best.w}" is under 3" — waste, not stock`), { status: 409 });
          }
          // Two clean rectangles can both be bankable; the payload carries no
          // strip choice, so the largest (most board saved) wins.
          const pick = [...usable].sort((a, b) => (b.l * b.w) - (a.l * a.w))[0];
          v2Rows.push({
            material_id: row.material_id,
            cuts: row.ups,
            strip: { l: pick.l, w: pick.w },
            strips_per_parent: pick.strips_per_parent || 1,
            est_sheets: row.sheets,
          });
        }
        if (v2Rows.length) {
          v2Plan = { version: 2, rows: v2Rows,
                     decided_by: req.user.name, decided_at: new Date().toISOString() };
          await qc('UPDATE order_lines SET leftover_plan=$1 WHERE id=$2',
            [JSON.stringify(v2Plan), line.id]);
        }

        // CAPPED, NEVER REFUSED — the same rule the no-mix freeze below applies.
        // The mix is written whole; only its HOLDS are limited to free stock,
        // and whatever could not be held is reported back for the planner to
        // read. Refusing here made Lock Plan die silently the moment a raised
        // wastage outgrew the shelf.
        const { caps: mixCaps, shortfalls } = await boardHoldCaps(rows, [line.id], qc);
        boardShortfalls.push(...shortfalls);
        await replaceMixPlan(line.id, rows, qc, req.user.name, mixCaps);
        await audit('order_line', line.id, 'board_mix',
          rows.map(r => `${r.sheets} of material ${r.material_id}`).join('; ').slice(0, 500),
          qc, req.user.name);
      } else if (!draft || Array.isArray(req.body.mix)) {
        // No mix sent, or an empty one. Either way the stored plan rows are now
        // invalid — see clearMixPlan's comment on frozen `ups` and `covers`.
        //
        // A DRAFT is the one caller allowed to say nothing about the mix. It
        // OMITS the key when the mix on screen does not balance yet, and the
        // stored rows are then left exactly as they are — clearing them would
        // mean "save my work" threw away the half-built mix the planner is
        // working on, which is the one thing that button exists to prevent. An
        // empty ARRAY is still a deliberate clear, from a draft as from a lock.
        await clearMixPlan(line.id, qc, req.user.name,
          draft ? 'draft saved without a mix' : 'plan re-locked without a mix');
      }

      // Gang printing guard: a gang shares ONE board. If this plan moved the
      // line onto a different board than its gang mates, it leaves the gang
      // (and a gang left with a single job dissolves). Simple and predictable.
      if (line.gang_run_id) {
        const mate = await oc(`
          SELECT COALESCE((ol.spec_override->>'board_material_id')::int, p.board_material_id) AS board_id
          FROM order_lines ol JOIN products p ON p.id=ol.product_id
          WHERE ol.gang_run_id=$1 AND ol.id != $2 LIMIT 1`, [line.gang_run_id, line.id]);
        if (mate && +mate.board_id !== +eff.board_material_id) {
          await qc("UPDATE order_lines SET gang_run_id=NULL, stock_booking='book' WHERE id=$1", [line.id]);
          await audit('gang_run', line.gang_run_id, 'remove_line',
            `line ${line.id} left the gang — board changed to ${board?.name}`, qc, req.user.name);
          const left = await oc('SELECT COUNT(*)::int AS n FROM order_lines WHERE gang_run_id=$1', [line.gang_run_id]);
          if (left.n < 2) {
            await qc("UPDATE order_lines SET gang_run_id=NULL, stock_booking='book' WHERE gang_run_id=$1", [line.gang_run_id]);
            // A dissolving MERGE run takes its run-level leftover bank with it
            // — the deleted row leaves no re-lock to reconcile LO-PLAN-RUN
            // batches. No-op for gang-kind runs and unbanked merges.
            await unbankRunLeftover(line.gang_run_id, qc, oc, req.user.name, 'run dissolved — board changed');
            await qc('DELETE FROM gang_runs WHERE id=$1', [line.gang_run_id]);
            await audit('gang_run', line.gang_run_id, 'dissolve', 'fewer than 2 jobs left', qc, req.user.name);
          }
        }
      }

      // Bank (or clear) the board offcut in the warehouse the moment the cut is
      // locked — Phase 1 spec. Ganged lines are skipped (their leftover carries
      // product-specific traceability only after the die-cut split), matching
      // the cutting-complete carve-out. Cutting-complete trues this up to the
      // actual parents cut and flips it from "planned" to "confirmed".
      const stillGang = (await oc('SELECT gang_run_id FROM order_lines WHERE id=$1', [line.id]))?.gang_run_id;
      if (wantsMix) {
        // v2: one batch per banked mix row. Zero first whatever this save no
        // longer names — the legacy unsuffixed batch and any per-row batch
        // whose row dropped out or toggled off — then bank each named row;
        // bankPlanningLeftover's own reconciliation trues up the survivors
        // (qty delta on the same strip, full reverse + re-book on a strip
        // change). A mix save is never ganged: the mix block 409s gang lines
        // before reaching here, so no stillGang guard on this branch.
        //
        // plannedQty is in STRIPS: strips_per_parent × that row's parent
        // sheets — the same formula cutting-complete confirms with
        // strips_per_parent × actualParents, so the true-up delta is purely
        // the parents difference (mirrors the legacy call two branches down).
        const keep = (v2Plan?.rows || []).map(r => `LO-PLAN-${line.id}-${r.material_id}`);
        await unbankPlanningLeftover(line.id, qc, oc, req.user.name,
          v2Plan ? 'mix leftover rows changed' : 'plan changed', keep);
        for (const r of v2Plan?.rows || []) {
          await bankPlanningLeftover(line, mixMats.get(r.material_id), r.strip,
            r.strips_per_parent || 1,
            (r.strips_per_parent || 1) * r.est_sheets, qc, oc, req.user.name,
            `LO-PLAN-${line.id}-${r.material_id}`);
        }
      } else if (finalLeftover?.push && finalLeftover.strip && !stillGang) {
        // A line coming OFF a mix may still hold per-row (suffixed) batches
        // from a v2 lock; the legacy bank below reconciles only its own
        // unsuffixed one. keep makes this a no-op on a never-mixed line —
        // nothing matches after the filter, so no movement and no audit.
        await unbankPlanningLeftover(line.id, qc, oc, req.user.name,
          'mix leftover rows dropped', [`LO-PLAN-${line.id}`]);
        await bankPlanningLeftover(line, board, finalLeftover.strip,
          finalLeftover.strips_per_parent || 1,
          (finalLeftover.strips_per_parent || 1) * parentSheets, qc, oc, req.user.name);
      } else {
        await unbankPlanningLeftover(line.id, qc, oc, req.user.name, 'plan changed');
      }

      // ── FREEZE THE BOARD THIS PLAN NEEDS ────────────────────────────────
      //
      // Until now, locking a plan reserved nothing. "Committed" on the
      // warehouse screen was derived demand, not a claim, so whichever job
      // reached cutting first ate the pile and the job that was planned first
      // failed later, far from the cause. This is the claim.
      //
      // RELEASE FIRST, ALWAYS — unconditional and unbranched. Four hazards
      // collapse into that one rule: a re-lock that CHANGES the board
      // (commitBoardForLine is per-material and would strand the old board's
      // row forever), a re-lock that SHRINKS the requirement (it returns early
      // on `want - alreadyHeld <= 0` and never releases the surplus), a save
      // that ADOPTS a mix (the mix writes its own per-row holds and Phase 1
      // deliberately stopped ABSORB from touching a freeze, so the two would
      // stack), and plain idempotence. The released sheets return to `free`
      // inside this same transaction, so the re-commit below is not starving
      // itself.
      await releasePlanLockHolds(line.id, qc, req.user.name, 'plan re-locked');

      // Two exclusions, each for its own reason:
      //   (draft is NOT excluded.) A saved draft freezes exactly as a lock
      //   does. It was excluded in Phase 2a only until Discard existed on every
      //   screen that can create one — POST /gang-runs/:id/plan/discard closed
      //   that, so a draft's board can always be handed back. The route's own
      //   header has said the same thing for longer: "the one thing a draft
      //   DOES commit is board". This makes the engine agree with it.
      //   stillGang— a run plans its board as one pile; per-member freezing is
      //              Phase 2b and needs the cap struck at run level. Use
      //              `stillGang`, NOT line.gang_run_id: the gang guard above
      //              can null it mid-handler.
      //   wantsMix — replaceMixPlan already wrote one hold per mix row. A
      //              second claim here would double-hold the same sheets.
      if (!stillGang && !wantsMix && eff.board_material_id && parentSheets > 0) {
        // CAPPED, NEVER REFUSED. This whole handler is one transaction: a
        // COMMIT_EXCEEDS_FREE thrown here would roll back the qty edit, the
        // master update, the spec override, the mix and the banking — a short
        // shelf would start killing plans the planner already decided on.
        // Physics hard, paperwork soft. The uncovered remainder is not lost:
        // it is exactly what the warehouse's Shortfall column reports.
        const [avail, allLines, allocs] = await commitInputs(eff.board_material_id, qc);
        const { free } = boardPosition({
          available: avail, allocations: allocs, lines: allLines,
          materialId: eff.board_material_id,
        });
        const held = heldFor(allocs, line.id, eff.board_material_id);
        const want = Math.min(parentSheets, held + Math.max(0, free));
        if (want > 0) {
          await commitBoardForLine({
            materialId: eff.board_material_id,
            lineId: line.id,
            want,
            reason: `Frozen by the planning engine for ${eff.name || `line #${line.id}`}`,
            origin: 'plan_lock',
            user: req.user.name,
          }, qc);
        }
      }

      if (line.status === 'pending' && !draft) {
        await setLineStatus(line.id, 'planned', qc, oc, req.user.name);
        // Artwork can lock against a saved draft. If it got here first,
        // re-run readiness after planning so both work orders converge.
        const fresh = await oc('SELECT * FROM order_lines WHERE id=$1', [line.id]);
        const gate = await readiness(fresh, oc);
        if (gate.artwork && gate.tooling && (gate.material || gate.material_pending)) {
          await setLineStatus(fresh.id, 'ready', qc, oc, req.user.name);
        }
      }
      // The leftover fragment names the plan that was actually stored: the v2
      // rows on a mix save, the legacy single strip otherwise (storedLeftover
      // === finalLeftover on every no-mix save, so that path reads as before).
      const loNote = v2Plan
        ? `, leftover ${v2Plan.rows.map(x => `${x.strip.l}×${x.strip.w}"`).join(' + ')} → warehouse`
        : storedLeftover?.push ? `, leftover ${storedLeftover.strip.l}×${storedLeftover.strip.w}" → warehouse` : '';
      await audit('order_line', line.id, draft ? 'plan_draft' : 'planned',
        `${sheets} child → ${parentSheets} parent (${fit.count}/parent, ${eff.ups} ups, `
        + `${wastage != null ? `${wastage} wastage sheets` : `${eff.wastage_pct}% wastage`}`
        + `${changed.board_material_id ? `, board → ${board?.name}` : ''}`
        + loNote + ')', qc, req.user.name);
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out), board_shortfalls: boardShortfalls, parent_kept_job_only: parentKeptJobOnly,
      master_parent_cleared: masterParentCleared, master_written: masterWritten, parent_pinned_lines: parentPinnedLines, job_parent_kept: jobParentKept,
      part_qty_kept: partQtyKept });
  } catch (e) { next(e); }
});

// Discard a SAVED-but-unlocked plan — the exact inverse of the engine's Save.
//
// Save (`draft: true` above) writes every figure a lock writes and deliberately
// leaves the line in To Plan. Nothing downstream reads a draft — except board.
// replaceMixPlan mirrors every mix row into board_allocations, and it ABSORBS
// any hand-placed hold the line already carried on those boards, so a saved
// draft sits on real committed stock with no screen left that can give it back:
// the Board Mix panel renders only inside the engine, and the line never reached
// 'planned', so workflow.js's reverse_plan refuses it outright. That stranded
// hold is what this route releases.
//
// It is NOT reverse_plan. That walks a LOCKED line back off 'planned', deletes
// its job card, dissolves its gang and resets artwork approvals — a draft has
// none of those to undo. Two routes, two guards, so neither is reachable from
// the other's state and each refusal can name the right button.
//
// canPlanWork, not canPlan: the client offers this behind canPlan(auth.user),
// which is PLANNING_ROLES — the very list canPlanWork resolves. Narrowing the
// server to 'planner' alone would show a production login a button that can only
// ever answer with a role error (gang-role-parity.test.js exists for that drift).
r.post('/order-lines/:id/plan/discard', canPlanWork, async (req, res, next) => {
  try {
    const out = await tx(async (qc, oc) => {
      // A parts save in flight is waited for first (before the row lock below,
      // or the two deadlock).
      await qc(`SELECT pg_advisory_xact_lock_shared(hashtext('product_parts'))`);
      // FOR UPDATE before the guard reads the row, not after: the guard's whole
      // claim is "this line is still an unlocked draft", and a Lock Plan landing
      // on the same line concurrently would otherwise be read here as 'pending'
      // and then commit 'planned' underneath us — releasing the board a live
      // plan had just claimed.
      const line = await oc('SELECT * FROM order_lines WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      // A carton made in parts has no draft to discard: its 0/0/0 figures are
      // "no board of its own", and nulling them would price its own master's
      // board as demand again (carton-parts.js C2, C8). Asked under the row lock
      // just taken, in a fresh statement — an order edit converting this line
      // right now holds it FOR UPDATE, so this waits and then sees its parts.
      const cartonBlock = cartonLineBlock({ hasParts: await hasPartLines(req.params.id, oc) });
      if (cartonBlock) throw Object.assign(new Error(cartonBlock), { status: 409 });

      // The saved-draft test is the SAME pair LINE_VIEW's `plan_draft` column
      // computes (status='pending' AND parent_sheets_required IS NOT NULL), so
      // the badge the planner clicked and the route that answers it can never
      // disagree about what a saved plan is. Each half refuses in its own words:
      // the two failures are different mistakes with different next actions, and
      // one shared "cannot discard" would leave the planner guessing which.
      if (line.status !== 'pending') {
        throw Object.assign(
          new Error(`This plan is locked — ${line.status.replace(/_/g, ' ')} work has no saved draft to discard. `
            + 'Use Reverse Plan to un-lock it back to To Plan instead.'),
          { status: 409, body: { code: 'PLAN_NOT_DRAFT', at: { stage: null, status: line.status } } });
      }
      if (line.parent_sheets_required == null) {
        throw Object.assign(
          new Error('Nothing has been saved on this job yet — there is no plan to discard.'),
          { status: 409, body: { code: 'PLAN_NEVER_SAVED' } });
      }

      // A gang shares ONE board across several jobs and plans it as one pile —
      // the run owns the plan, not the member. Same wording as the mix guard in
      // plan-save, so the floor hears one story about gangs and boards.
      //
      // The run now has its own Discard (gangs.js's /gang-runs/:id/plan/discard),
      // so this names it rather than sending the planner off to break the run up:
      // leaving the gang was never what they wanted, it was the only door that
      // existed. Refusing HERE is still right — releasing one member's share of a
      // pile the other members are still counting on would strand the rest.
      if (line.gang_run_id) {
        const p = await oc('SELECT name FROM products WHERE id=$1', [line.product_id]);
        const g = await oc('SELECT gang_number FROM gang_runs WHERE id=$1', [line.gang_run_id]);
        throw Object.assign(
          new Error(`${p?.name || 'This job'} prints in ${g?.gang_number || 'a run'} — the run plans its board as `
            + 'one pile, so there is no single job\'s plan to discard. Open the run and discard its plan there '
            + 'to release the board for every member at once.'),
          { status: 409, body: { code: 'PLAN_DISCARD_GANGED', gang_run_id: line.gang_run_id } });
      }

      // Read what is about to go before it goes, so the response and the audit
      // trail can NAME the board that came back rather than reporting a count.
      // "Released 2,400 sheets of Saffire 340" is checkable against the
      // warehouse; "plan discarded" is not.
      const mix = await mixFor(line.id, 'plan', qc);
      const released = mix.map(m => ({
        material_id: m.material_id,
        board_name: m.board_name,
        sheets: Number(m.sheets) || 0,
      }));
      const totalSheets = released.reduce((s, m) => s + m.sheets, 0);
      // Was there actually a planned offcut on the shelf? unbankPlanningLeftover
      // is a silent no-op when there is not, and the response has to tell the
      // planner which of the two happened. qty > 0 (not initial_qty) is the live
      // test: a bank another job has already drawn down to nothing, or one a
      // previous sweep zeroed, is not stock this discard is handing back.
      const banked = await oc(
        `SELECT COUNT(*)::int AS n FROM stock_batches
          WHERE (batch_no = $1 OR batch_no LIKE $2) AND qty > 0`,
        [`LO-PLAN-${line.id}`, `LO-PLAN-${line.id}-%`]);
      const leftoverUnbanked = banked.n > 0;

      const why = 'saved plan discarded — board released';
      // clearMixPlan releases the mirrored board_allocations holds and deletes
      // the phase='plan' rows; unbankPlanningLeftover sweeps the LO-PLAN-<line>
      // (and LO-PLAN-<line>-<mat>) batches the save banked against a cut that is
      // no longer going to happen.
      await clearMixPlan(line.id, qc, req.user.name, why);
      await releasePlanLockHolds(line.id, qc, req.user.name, 'draft plan discarded');
      await unbankPlanningLeftover(line.id, qc, oc, req.user.name, why);
      // sheets_required goes with parent_sheets_required, never without it.
      // board-allocation.js reads a line's requirement as
      // `parent_sheets_required ?? sheets_required` — nulling only the parent
      // would leave every board-position reader quoting the CHILD print count
      // as a parent-sheet demand, which is strictly larger than the plan this
      // route just deleted. They are one derived pair from one cut plan
      // (reverse_plan clears them together for the same reason).
      //
      // What deliberately SURVIVES: spec_override, wastage_sheets, notes,
      // machine_id and planned_date. Those are not commitments — they are the
      // spec the planner decided and the remarks and scheduling they typed.
      // "Unsave" is about reversing what the save COMMITTED (board), and a
      // planner who discards a cut plan to redo it wants the engine to reopen
      // pre-filled with the spec work, not blank. Nothing downstream can act on
      // them while the line sits in To Plan, so keeping them costs nothing and
      // throwing them away would destroy work the owner never asked to lose.
      await qc(
        `UPDATE order_lines
            SET sheets_required=NULL, parent_sheets_required=NULL, leftover_plan=NULL
          WHERE id=$1`, [line.id]);

      // Nulling parent_sheets_required is what flips LINE_VIEW's plan_draft
      // false, so the blue "Saved · lock pending" badge and its filter chip
      // clear themselves off the ONE rule — nothing else to keep in step.
      await audit('order_line', line.id, 'plan_discarded',
        (released.length
          ? `Saved plan discarded — released ${totalSheets} sheets: `
            + released.map(m => `${m.sheets} of ${m.board_name || `material ${m.material_id}`}`).join('; ')
          : 'Saved plan discarded — no board was held')
          + (leftoverUnbanked ? ' · planned leftover taken back off the shelf' : '')
          + ' · spec, remarks and press kept',
        qc, req.user.name);
      // Per-board line so the material's own timeline shows the release, in the
      // same shape board.js's hold audits use — the warehouse reads that trail
      // by board, not by order line.
      for (const m of released) {
        await audit('materials', m.material_id, 'board_hold_released',
          `${m.sheets} sheets released from order line #${line.id} — ${why}`, qc, req.user.name);
      }

      return { released, total_sheets: totalSheets, leftover_unbanked: leftoverUnbanked };
    });
    res.json(out);
  } catch (e) { next(e); }
});

// Planning engine context — everything the planner needs on one screen:
// requirement, board stock position, committed demand, and open supply.
r.get('/planning/:lineId/context', async (req, res, next) => {
  try {
    const line = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.lineId]);
    if (!line) return res.status(404).json({ error: 'Line not found' });
    // ?board_material_id= previews the position of a different board (a
    // warehouse selection the planner hasn't locked yet).
    const matId = +req.query.board_material_id || line.board_material_id;
    // The BOARD's own sheet either way — board_sheet_l/_w on the line's own
    // board, the materials row on any other. Never line.sheet_l/_w: those are
    // the folded parent, and the engine's Reset read them back as the board,
    // so a saved parent was judged against itself (SW-544, 19 Sep 2026).
    const board = matId === line.board_material_id
      ? { id: matId, name: line.board_name, sheet_l: line.board_sheet_l, sheet_w: line.board_sheet_w }
      : await one('SELECT id, name, spec, sheet_l, sheet_w FROM materials WHERE id=$1', [matId]);

    const stock = await one(`
      SELECT
        COALESCE(SUM(CASE WHEN status='available' THEN qty END),0) AS available,
        COALESCE(SUM(CASE WHEN status='quarantine' THEN qty END),0) AS quarantine,
        -- Open write-ons against this board — same correlated subquery as
        -- /inventory/stock. The book was forced to nil because more left the
        -- warehouse than it said existed, and no storekeeper has physically
        -- recounted it yet. Distinct from a balance that reads zero because
        -- it was simply consumed clean.
        COALESCE((SELECT SUM(qty) FROM stock_writeons
                  WHERE material_id=$1 AND reconciled_at IS NULL), 0) AS open_writeon_qty
      FROM stock_batches WHERE material_id=$1`, [matId]);

    // `otherLines` excludes this line, exactly as the committed query it
    // replaces did. The line being planned is usually still 'pending' at this
    // point, so it must NOT be looked up inside a status-filtered set — it is
    // passed explicitly as `line`, taken from LINE_VIEW, which carries no
    // status filter.
    const [allocations, otherLines] = await Promise.all([
      q(`SELECT * FROM board_allocations WHERE material_id=$1 AND status='active'`, [matId]),
      boardClaimLines([matId], [line.id]),
    ]);
    // A job whose board cutting has already ISSUED has no open board need left:
    // its sheets came out of `available` at the draw and are on the floor. Without
    // this the engine bills the same sheets twice — it read the 500 left after
    // CI-JC-0035 took its 600, subtracted the 600 again, and reported "short 100"
    // on a job that was already cut AND printed, offering to buy board the plant
    // was standing on. `others` now reaches into in_production, where drawn lines
    // actually live, so boardClaimLines flags every one of them; the draw — not
    // the status — is what closes a job's claim. Only the line being planned is
    // resolved here, because it is not in that set.
    const drawn = await boardDrawnLineIds([line.id]);
    const position = linePosition({
      line: { ...line, board_drawn: drawn.has(line.id) },
      others: otherLines,
      available: Number(stock.available), allocations, materialId: matId,
    });
    // Who the committed sheets belong to — the same list, from the same
    // arithmetic, that Smart Match quotes for every rival board. Board Position
    // and Smart Match are read side by side on one screen, so a planner who
    // switches to a suggested board must find the identical story waiting.
    position.claimants = claimsByBoard({ lines: otherLines, allocations }).get(matId)?.claimants || [];

    // The job's board mix, plus every same-grade board that could join it.
    //
    // Anchored to the line's OWN actual board — line.board_material_id/
    // board_name/sheet_l/sheet_w — never to matId/board above. Those two track
    // whichever board `?board_material_id=` is previewing for the single-board
    // swap this endpoint already supported before the mix existed. The mix's
    // idea of "planned" has to stay fixed to what is actually saved — it is
    // what job_board_mix.role='planned' rows already point at on disk — or a
    // preview request would make the candidate list and the stock block below
    // disagree about which board this job is even planned on.
    const mix = await mixFor(line.id, 'plan', q);
    // How much each board the SAVED mix names is actually holding.
    //
    // The candidate query below cannot answer this: it returns only boards that
    // still HAVE stock (`COALESCE(av.q,0) > 0`), so the one row a planner most
    // needs flagged — a mix row whose board has since been emptied — is exactly
    // the row it omits. Live line 128 is the case: 700 sheets written against a
    // board whose three batches are all exhausted, under a green 'Fully covered
    // ✓', because the panel had never been given anything to check against.
    //
    // Raw shelf stock, deliberately, matching the single-line release gate in
    // readiness() (`availableQty`) rather than the list view's claimable — holds
    // do not reduce stock_batches, so this is the same number the gate reads.
    const mixAvail = mix.length ? await q(
      `SELECT m.id, COALESCE(av.q, 0)::float AS available
         FROM materials m
         LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
                    WHERE status='available' GROUP BY material_id) av ON av.material_id = m.id
        WHERE m.id = ANY($1)`, [[...new Set(mix.map(r => r.material_id))]]) : [];
    const mixAvailById = new Map(mixAvail.map(r => [r.id, Number(r.available)]));
    for (const r of mix) r.available = mixAvailById.get(r.material_id) ?? 0;
    // …and FREE, on the same rule the "+ Add board" candidates and the gang's
    // saved rows are costed with (claimsByBoard + stockHoldBudget, this line
    // excluded). Without it a reopened row carried only the raw shelf, the
    // client seeded that into the over-allocation check, and one board told
    // two stories on one screen — the row read gross while the candidate list
    // beside it read net. r.available stays the raw shelf: the emptiness
    // check ("no stock behind these sheets") is a physical question.
    if (mix.length) {
      const mixIds = [...new Set(mix.map(r => r.material_id))];
      const [mixClaimLines, mixAllocs] = await Promise.all([
        boardClaimLines(mixIds, [line.id]),
        q(`SELECT * FROM board_allocations WHERE status='active' AND material_id = ANY($1::int[])`, [mixIds]),
      ]);
      const mixClaims = claimsByBoard({ lines: mixClaimLines, allocations: mixAllocs });
      for (const r of mix) {
        const budget = stockHoldBudget({
          materialId: r.material_id, available: Number(r.available || 0),
          allocations: mixAllocs, claimLines: mixClaimLines, ownerLineIds: [line.id],
        });
        r.committed = Math.round(mixClaims.get(r.material_id)?.committed || 0);
        r.held = Math.round(budget.held);
        r.free = Math.round(budget.free);
      }
    }

    const plannedBoardRow = {
      id: line.board_material_id, name: line.board_name,
      sheet_l: line.sheet_l, sheet_w: line.sheet_w,
    };
    // Mirrors plan-save's `parent = effectiveParent(eff, board); fit =
    // childFit(parent, eff)` exactly, so the two never quote a different ups for
    // the same saved plan — line.sheet_l/child_l already fold spec_override the
    // same way eff does, this just makes that mirroring explicit rather than
    // relying on the reader to know LINE_VIEW already applied it. plannedParent
    // is kept whole (not inlined) because the mix block below hands its dims to
    // the client — the strip preview for the PLANNED row must run the same
    // geometry chosenStrips is given at save.
    const plannedParent = effectiveParent(line, plannedBoardRow);
    const plannedFit = childFit(
      plannedParent, { child_l: line.child_l, child_w: line.child_w });
    const plannedUps = plannedFit.count;
    const plannedBoard = { id: line.board_material_id, name: line.board_name };
    // Grade has no reliable SQL column to filter on for this purpose — a
    // materials.grade column exists, but substitutionFlags (the function that
    // will actually gate the save) reads the board NAME via parseBoardName,
    // never that column, and nothing keeps the two in sync. Filtering here by
    // materials.grade could admit or silently drop a candidate that plan-save
    // would decide differently, so every stocked board is fetched — at ~80
    // rows on live data this is negligible — and substitutionFlags is the one
    // and only grade authority, in both places it is asked.
    const candidates = await q(`
      SELECT m.*, COALESCE(av.q,0) AS available
      FROM materials m
      LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
                 WHERE status='available' GROUP BY material_id) av ON av.material_id=m.id
      WHERE m.category='board' AND m.sheet_l > 0 AND m.sheet_w > 0
        AND COALESCE(av.q,0) > 0 AND m.id != $1`, [line.board_material_id]);
    const mixCandidates = candidates.map(c => {
      // Own native sheet size, NOT effectiveParent(eff, c) — see the identical
      // choice and its reasoning in the plan-save mix block below.
      //
      // The whole fit, not just its count: waste_pct is what orders this list
      // now, and it is the same number Smart Match already shows beside every
      // board it offers.
      const fit = childFit(c, { child_l: line.child_l, child_w: line.child_w });
      const flags = substitutionFlags({
        plannedBoard, candidateBoard: c, plannedUps, candidateUps: fit.count });
      // max_cuts is this board's own natural ceiling — the same fit.count the
      // row's `ups` defaults to today. Named separately so `ups` can become
      // the CHOSEN value (editable cuts) without the client losing the cap it
      // clamps against. sheet_l/sheet_w already ride along via m.* for the
      // client-side strip preview.
      return { ...c, ups: fit.count, max_cuts: fit.count, waste_pct: fit.waste_pct, utilization: fit.utilization, ...flags };
    }).filter(c => c.ok).sort((a, b) => {
      // LEAST TRIM FIRST. This list used to be ordered by |gsm_delta| — nearest
      // GSM — which answers a different question: how close the substitute is
      // to spec, not how much board it throws away. Grade is already fixed and
      // GSM is the plant's own call, so the board that wastes least is the one
      // worth suggesting, and it is what "+ Add board" and Planning's "Cover
      // with another board" now default to.
      //
      // GSM closeness survives as the tie-break, so two boards that trim the
      // same still offer the nearer one first. waste_pct is null only for an
      // unsized board, which cannot reach here (candidates require sheet
      // dimensions and substitutionFlags blocks a zero fit) — the guard keeps
      // such a row last rather than sorting NaN.
      const wa = a.waste_pct ?? Infinity;
      const wb = b.waste_pct ?? Infinity;
      if (wa !== wb) return wa - wb;
      return Math.abs(a.gsm_delta) - Math.abs(b.gsm_delta);
    });

    // WHAT THIS JOB MAY ACTUALLY TAKE of each candidate.
    //
    // `available` off the query above is the gross shelf. The mix panel printed
    // it as "N free" and the seeds sized themselves against it, so a board
    // holding 2,000 sheets of which 1,100 were already committed to another
    // product offered all 2,000 — the planner was invited to spend board a job
    // in production is owed. Reported from the floor on FBB · 320 GSM · 23x26.5.
    //
    // Same costing the Smart Match endpoint below already does, and the same
    // rule Board Position states for the planned board: claims first, then what
    // is left. THIS line is excluded from the demand side, so a board it
    // already holds does not read as committed against itself — `free` is
    // "yours to take", which is what both the label and the over-stock warning
    // need to mean.
    {
      const candIds = mixCandidates.map(c => c.id);
      if (candIds.length) {
        const [candLines, candAllocs] = await Promise.all([
          boardClaimLines(candIds, [line.id]),
          q(`SELECT * FROM board_allocations WHERE status='active' AND material_id = ANY($1::int[])`, [candIds]),
        ]);
        const candClaims = claimsByBoard({ lines: candLines, allocations: candAllocs });
        for (const c of mixCandidates) {
          const claim = candClaims.get(c.id);
          c.committed = Math.round(claim?.committed || 0);
          // free comes from the SAVE path's own arithmetic (stockHoldBudget),
          // not a hand-rolled available − committed. The difference is
          // heldOutsideClaims: a pending draft's freeze reserves the shelf but
          // its line is in no claim set, so the hand-rolled figure quoted more
          // than the save would allow and the hold silently capped at lock.
          const budget = stockHoldBudget({
            materialId: c.id, available: Number(c.available || 0),
            allocations: candAllocs, claimLines: candLines, ownerLineIds: [line.id],
          });
          c.held = Math.round(budget.held);
          c.free = Math.round(budget.free);
          c.claimants = claim?.claimants || [];
        }
      }
    }

    // loose_sheets rides along so the packet advice can prefer a COUNTED loose
    // figure over the remainder derivation — packetPlan reads it per lot and
    // falls back where it is NULL. Without it every pile reads as derived and
    // the panel keeps guessing k = 0.
    const lots = await q(`
      SELECT id, material_id, batch_no, qty, loose_sheets FROM stock_batches
      WHERE material_id = ANY($1) AND status='available' AND qty > 0
      ORDER BY created_at, id`,
      [[line.board_material_id, ...mixCandidates.map(c => c.id)]]);

    // Spec touch point 2. `position` above is the single-board answer, which is
    // right for every job without a mix. A mixed line's claim on ANY board is
    // exactly the sheets written against it, and only the PLANNED board carries
    // the unmet remainder. Without this, previewing the 290 GSM board on a job
    // planned at 300 shows its whole 4,000-sheet requirement pressing on 290
    // GSM stock, on top of whatever the mix already committed there.
    //
    // materialId stays `matId` (the board this request is actually asking
    // about, preview or not) — only plannedBoardId is pinned to the line's real
    // board, because that has to agree with the role='planned' rows on disk.
    const mixPos = mixPosition({
      line, rows: mix, materialId: matId, plannedBoardId: line.board_material_id });
    // held_for_me STAYS on the board_allocations ledger. mixPos.held is
    // job_board_mix PLAN sheets — a different ledger, and replaceMixPlan caps
    // the real hold below the row's sheets when free stock runs out ("a row
    // capped to nothing writes no hold at all"). Subtracting plan-sheets from
    // an allocations total handed the client held/held_for_me from two books,
    // and heldOthers went negative-or-wrong the moment a mix was capped.
    const shown = mixPos
      ? { ...position,
          mix_held: mixPos.held,
          my_open_need: mixPos.open_need,
          net: position.free - mixPos.open_need - position.others_open_need,
          short: Math.max(0, -(position.free - mixPos.open_need - position.others_open_need)) }
      : position;
    // A fresh_pr plan refuses the shelf: nothing of it presses on free stock
    // (net is simply what the other jobs leave), and its still-to-buy is the
    // FULL requirement less its own PR on order and the stock already HELD for
    // it (a landed, covered PR becomes a hold — without netting it the panel
    // demands the full quantity again on a job whose board is in the racks).
    // A mixed plan books shelf boards by definition, so the mix override wins.
    const stockShown = line.stock_booking === 'fresh_pr' && !mixPos
      ? { ...shown,
          my_open_need: 0,
          net: position.free - position.others_open_need,
          short: drawn.has(line.id) ? 0
            : Math.max(0, position.need - position.held_for_me - position.incoming_for_me) }
      : shown;

    // Every open PR on this board, with the product and run it was raised FOR
    // — the duplicate alarm blocks only on this line's own product (or its own
    // run); the rest render as informational "already under PR" chips.
    const openPrs = await q(`
      SELECT pr.id, pr.pr_number, pr.qty, pr.status, pr.needed_by, pr.order_line_id,
             olr.product_id, pp.name AS product_name, pp.code AS product_code,
             pp.party_artwork_code, pp.party_item_code,
             olr.gang_run_id, gr.gang_number
      FROM requisitions pr
      LEFT JOIN order_lines olr ON olr.id = pr.order_line_id
      LEFT JOIN products pp ON pp.id = olr.product_id
      LEFT JOIN gang_runs gr ON gr.id = olr.gang_run_id
      WHERE pr.material_id=$1 AND pr.status IN ('pending','approved') ORDER BY pr.id DESC`, [matId]);
    const openPos = await q(`
      SELECT po.po_number, pl.qty, pl.received_qty, po.status, v.name AS vendor_name
      FROM po_lines pl
      JOIN purchase_orders po ON po.id=pl.purchase_order_id
      JOIN vendors v ON v.id=po.vendor_id
      WHERE pl.material_id=$1 AND po.status IN ('open','partially_received')
        AND NOT pl.closed_short ORDER BY po.id DESC`, [matId]);

    const batches = await q(`
      SELECT batch_no, qty, created_at FROM stock_batches
      WHERE material_id=$1 AND status='available' AND qty>0 ORDER BY created_at, id LIMIT 8`, [matId]);

    // FG warehouse position for this exact product (identity = product master:
    // customer, artwork/code/version, size, board are all part of the product).
    const fgLots = await q(`
      SELECT fl.*, jc.jc_number AS source_batch, o.po_number AS source_po
      FROM fg_lots fl
      JOIN products fp ON fp.id = fl.product_id
      JOIN products p ON p.id = $1
      LEFT JOIN job_cards jc ON jc.id=fl.job_card_id
      LEFT JOIN order_lines sol ON sol.id=fl.order_line_id
      LEFT JOIN orders o ON o.id=sol.order_id
      WHERE fl.status IN ('pending_verification','verified')
        AND (fl.qty - fl.consumed_qty) > 0 AND ${fgMatchPredicate()}
      ORDER BY fl.id`, [line.product_id]);
    const consumed = await q(`
      SELECT fc.*, fl.lot_number FROM fg_consumptions fc
      JOIN fg_lots fl ON fl.id=fc.fg_lot_id
      WHERE fc.order_line_id=$1 ORDER BY fc.id`, [line.id]);

    // Gang context — the other jobs sharing this press run and their combined
    // board need, so the planner sees the whole run while planning one job.
    let gang = null;
    if (line.gang_run_id) {
      try { gang = await gangDetail(line.gang_run_id); } catch { gang = null; }
    }

    // Expected guillotine offcut of this board + child pairing. The planner
    // decides here — once — whether cutting should bank it in the warehouse.
    //
    // Measured on effectiveParent, NOT on the board's raw mother sheet: a
    // product carrying a finalised parent_l/parent_w is cut from that trim, and
    // the trim moves the strip. 20×24.5 out of a 20×38 board leaves a bankable
    // 20×13.5"; trimmed to 20×26 the same cut leaves 20×1.5", which is waste.
    // plan-save validates the planner's pick with leftoverStrips(effectiveParent
    // (eff, board), eff) and 409s a strip that does not match, so quoting the
    // raw sheet here offered a strip that could not be banked — and, when it
    // did match a different real strip, banked an offcut the plant never cut.
    // Same folding as plannedUps above: line.parent_l/child_l already carry
    // spec_override, exactly as `eff` does on the save path.
    const stripParent = effectiveParent(line, { sheet_l: board?.sheet_l, sheet_w: board?.sheet_w });
    const stripChild = { child_l: line.child_l, child_w: line.child_w };
    const strips = leftoverStrips(stripParent, stripChild);
    // Strips this plan yields = one per parent sheet cut. parent_sheets_required
    // is NULL until a plan is locked, so an unplanned job quoted "≈ 0 sheets"
    // against a cut that will really bank hundreds; fall back to the same
    // sheets → parent arithmetic the lock itself will run.
    const estParents = line.parent_sheets_required
      || parentSheetsRequired(
           sheetsRequired(line, netProduceQty(line), line.wastage_sheets),
           childFit(stripParent, stripChild).count);
    const leftover = strips.length ? {
      strips: strips.map(s => ({ ...s, est_sheets: (s.strips_per_parent || 1) * estParents })),
      saved: line.leftover_plan || null,
    } : null;

    // Shade-card expiry check — the planner sees a critical alert the moment a
    // stale (365-day+) shade card would be used on this product.
    const shadeCards = await shadeCardsFor([line.product_id]);

    res.json({
      line,
      board,
      gang,
      leftover,
      shade_card: shadeCards[line.product_id] || null,
      // Cutting has already issued this job's board — the sheets are on the
      // floor. The client recomputes its own net/short from the live cut-plan
      // form rather than reading stock.short, so it needs the same fact the
      // server's openNeed() now uses, or the two twins disagree on screen.
      board_drawn: drawn.has(line.id),
      // committed_other is kept for the existing client math; held/free/short
      // are the allocation-aware view. With no allocations, or no mix, `shown`
      // is `position` itself (mixPosition returned null) so this reads exactly
      // as it always did.
      stock: {
        ...stock,
        committed_other: stockShown.others_open_need,
        held: stockShown.held,
        held_for_me: stockShown.held_for_me,
        // OTHER jobs' holds, sent whole rather than left to the client to
        // derive as held − held_for_me: those two are the CAPPED total and an
        // UNCAPPED own hold, and the subtraction erased a rival's freeze by
        // this line's overage. See linePosition's note.
        held_others: stockShown.held_others,
        incoming_for_me: stockShown.incoming_for_me,
        free: stockShown.free,
        net: stockShown.net,
        short: stockShown.short,
        // The named jobs behind committed_other. A number alone was read as
        // "some stock is spoken for, somewhere"; the planner's actual question
        // is which job, so that taking it from them can be a decision.
        claimants: position.claimants,
      },
      mix: {
        rows: mix,
        planned_ups: plannedUps,
        // So the planned board's own row can quote its trim in the same units
        // the substitutes now do — a list where one option has no waste figure
        // reads as a gap, not as "this one is the plan".
        planned_waste_pct: plannedFit.waste_pct,
        planned_board_id: line.board_material_id,
        // The exact parent the planned fit was measured on — effectiveParent
        // folds a finalised parent_l/parent_w trim over the board's mother
        // sheet, and the trim moves the strip (see the leftover block below).
        // Null when the line has no board and no trim: nothing to cut from.
        planned_parent_l: plannedParent.sheet_l ?? null,
        planned_parent_w: plannedParent.sheet_w ?? null,
        candidates: mixCandidates,
        lots,
        ...mixBalance({ required: lineRequirement(line), rows: mix }),
      },
      incoming: {
        prs: openPrs,
        pos: openPos.map(p => ({ ...p, pending_qty: Math.max(0, p.qty - p.received_qty) })),
      },
      batches,
      fg: {
        lots: fgLots.map(l => ({ ...l, remaining: l.qty - l.consumed_qty })),
        verified_available: fgLots.filter(l => l.status === 'verified')
          .reduce((s, l) => s + (l.qty - l.consumed_qty), 0),
        pending_verification: fgLots.filter(l => l.status === 'pending_verification')
          .reduce((s, l) => s + (l.qty - l.consumed_qty), 0),
        consumed_qty: line.fg_consumed_qty || 0,
        consumptions: consumed,
        balance_to_produce: netProduceQty(line),
      },
    });
  } catch (e) { next(e); }
});

// Smart Match — rank stocked boards that can produce this line's child sheet.
// Computed on demand (never on page load); ~250 boards, single aggregate query.
// ?sheets= lets the client match against its live cut-plan total,
// ?board_material_id= re-anchors matching when the planner previews a board,
// and ?child_l/?child_w match against an unlocked child-size edit.
r.get('/planning/:lineId/smart-match', async (req, res, next) => {
  try {
    const line = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.lineId]);
    if (!line) return res.status(404).json({ error: 'Line not found' });
    const childL = +req.query.child_l, childW = +req.query.child_w;
    if (childL > 0 && childW > 0) { line.child_l = childL; line.child_w = childW; }
    const anchorId = +req.query.board_material_id || line.master_board_material_id;
    const childSheets = +req.query.sheets
      || line.sheets_required
      || sheetsRequired(line, netProduceQty(line), line.wastage_sheets);

    // Every board that could physically do the job, with its stock.
    const candidates = await q(`
      SELECT m.*, COALESCE(av.q,0) AS available,
             COALESCE(src.name, m.name) AS match_name, COALESCE(src.spec, m.spec) AS match_spec
      FROM materials m
      LEFT JOIN materials src ON src.id = m.source_material_id
      LEFT JOIN (SELECT material_id, SUM(qty) AS q FROM stock_batches
                 WHERE status='available' GROUP BY material_id) av ON av.material_id=m.id
      WHERE m.category='board' AND m.sheet_l > 0 AND m.sheet_w > 0
        AND (COALESCE(av.q,0) > 0 OR m.id = $1)`,
      [anchorId]);

    // …and WHO is already waiting on each of them. Board sitting in the
    // warehouse is not the same as board a planner may take, so every suggestion
    // is costed against the live claims on it (BOARD_DEMAND_STATUSES) rather
    // than presented as free stock. The claimants ride along so the row can name
    // the job standing in the way instead of just quoting a smaller number —
    // whether to take board off that job is a planner's call, not the engine's.
    const boardIds = candidates.map(c => c.id);
    const [claimLines, allocations] = await Promise.all([
      boardClaimLines(boardIds, [line.id]),
      boardIds.length
        ? q(`SELECT * FROM board_allocations WHERE status='active' AND material_id = ANY($1::int[])`, [boardIds])
        : [],
    ]);
    const claims = claimsByBoard({ lines: claimLines, allocations });
    for (const c of candidates) {
      const claim = claims.get(c.id);
      c.committed = claim?.committed || 0;
      // Holds owned by lines outside the claim set (a pending draft's freeze)
      // reserve the shelf too — stockHoldBudget's heldOutsideClaims, the same
      // figure the save path subtracts. smartmatch.js nets it off `free` so a
      // suggestion never quotes board the lock would immediately cap away.
      c.held = stockHoldBudget({
        materialId: c.id, available: Number(c.available || 0),
        allocations, claimLines, ownerLineIds: [line.id],
      }).held;
      c.claimants = claim?.claimants || [];
    }

    const currentBoard = candidates.find(c => c.id === anchorId)
      || await one('SELECT * FROM materials WHERE id=$1', [anchorId]);
    const matches = rankBoardMatches({
      product: line,             // effective child_l/child_w/gsm from LINE_VIEW
      childSheets,
      currentBoard,
      candidates,
    });
    res.json({ child_sheets: childSheets, anchor_board_id: anchorId, matches: matches.slice(0, 12) });
  } catch (e) { next(e); }
});

// ── Artwork ─────────────────────────────────────────────────────────────────
r.get('/artwork', async (_req, res, next) => {
  try {
    // Include lines still in artwork (planned/ready) plus those already pushed
    // to a job card (in_production) — the latter power the "Completed" tab, from
    // where tooling can still be fanned into the hub.
    //
    // ── SAVED DRAFTS COME HERE TOO ──────────────────────────────────────────
    // The designer's work depends on the SPEC — child size, ups, colours, die,
    // artwork code, shade card — and every one of those is written by the plan
    // SAVE. Board coverage is a separate, slower question. Waiting for the plan
    // to be locked before the designer may start makes artwork wait on stock
    // that nobody needs yet, which is precisely backwards while a gang is being
    // assembled: the setup is settled long before the board is.
    //
    // So the gate is "the plan is SAVED", not "the plan is locked". The second
    // clause is LINE_VIEW's `plan_draft` rule spelled out (pending AND already
    // carrying a written parent requirement) — the same one pair the badge, the
    // filter chip and both discard routes are written against.
    //
    // This is safe in the one direction that matters: createJobCardForLine
    // refuses any status outside planned/ready, so a draft can be designed and
    // its artwork locked, but it can NEVER reach the floor without the plan
    // being locked first. Nothing else moves either — 'pending' is below
    // BOARD_DEMAND_STATUSES, so a job sitting in the artwork queue on a draft
    // still claims no board, which is the whole point of letting it in early.
    //
    // artwork_locked earns its own clause: a plan can be discarded after the
    // designer has finished, and `parent_sheets_required` going NULL would then
    // yank completed work out of the Locked tab. Finished artwork stays visible.
    // ── ol.id ENDS THE ORDER BY, AND IT IS LOAD-BEARING ─────────────────────
    // The two terms before it do not resolve this queue: every line awaiting
    // approval carries artwork_locked = 0 AND a NULL delivery_date, so all 28
    // of them (200 in the Locked tab) sit in ONE tie group. An ORDER BY with no
    // unique final term is not a TOTAL order, so Postgres may hand tied rows
    // back in any order — and the order it picks tracks physical tuple state,
    // which an UPDATE changes. Ticking one approval pill therefore re-wrote the
    // row and the queue returned it at the BOTTOM of its tie group, which the
    // designer sees as "the row I just touched ran away to the end".
    //
    // The client cannot repair this from its side: DataTable's comparator
    // returns 0 on equal keys and Array#sort is stable, so whatever order
    // arrives here is exactly what survives inside every group of equal sort
    // keys. Pinned in artwork-row-stays-put.test.js.
    //
    // A carton made in parts is never listed: its PARTS carry the artwork, each
    // on its own sheet, and the carton's 0/0/0 figures are not a saved plan
    // (carton-parts.js C2) — the same exclusion LINE_VIEW's plan_draft makes.
    const rows = await q(`${LINE_VIEW}
      WHERE (ol.status IN ('planned','ready','in_production')
         OR (ol.status = 'pending'
             AND (ol.parent_sheets_required IS NOT NULL OR ol.artwork_locked = 1)))
        AND NOT EXISTS (SELECT 1 FROM order_lines xa WHERE xa.part_of_line_id = ol.id)
      ORDER BY ol.artwork_locked, o.delivery_date NULLS LAST, ol.id`);
    // Tooling chips: ONE query for every product on the page.
    const pids = [...new Set(rows.map(l => l.product_id))];
    const tools = pids.length ? await q(`
      SELECT * FROM tools
      WHERE product_id = ANY($1)
         OR id IN (SELECT tool_id FROM products WHERE id = ANY($1) AND tool_id IS NOT NULL)`,
      [pids]) : [];
    // Job-card tag: marks a line as pushed (drives the Completed tab / hides "To JC").
    //
    // A line on a RUN (gang or combined) has no card of its own — the run's
    // parent card carries order_line_id NULL and gang_run_id instead, and a
    // gang only mints per-member children after die cutting. Matching on
    // order_line_id alone therefore returned NOTHING for every member of a
    // pushed run, so a finalised gang sat in Locked for ever while a single
    // product moved to Completed the moment it was pushed. Resolve BOTH: the
    // line's own card first, else the card its run is riding.
    const lineIds = rows.map(l => l.id);
    const runIds = [...new Set(rows.map(l => l.gang_run_id).filter(Boolean))];
    const [ownCards, runCards] = await Promise.all([
      lineIds.length
        ? q('SELECT id, order_line_id, jc_number FROM job_cards WHERE order_line_id = ANY($1)', [lineIds])
        : [],
      runIds.length
        ? q(`SELECT id, gang_run_id, jc_number FROM job_cards
             WHERE gang_run_id = ANY($1) AND order_line_id IS NULL AND parent_job_card_id IS NULL`, [runIds])
        : [],
    ]);
    // Board coverage — the SAME three-state verdict Planning and the Print
    // Planning triage serve (covered / on_order / short), resolved here so the
    // artwork queue can never hold a different opinion about a job's board than
    // the pages either side of it. Artwork is where board trouble is still
    // cheap: the plates are not made and the press is not booked, so this is
    // the last queue where "nobody has bought this board" is news rather than
    // an emergency. One batch of lookups for the page, exactly as /planning
    // does it — the cost does not scale with how many lines are waiting.
    const ctx = await readinessBatch(rows);
    const artGates = new Map();
    for (const l of rows) artGates.set(l.id, await readiness(l, one, ctx));
    // Same one rule as /planning and the floor. The drawn clause carries more
    // weight on this queue than on Planning: its Completed tab is nothing BUT
    // in_production lines, and without it every one of them would read short
    // the moment its board left the warehouse.
    await stampBoardState(rows, {
      lineIdOf: l => l.id,
      gangIdOf: l => l.gang_run_id,
      gatesOf: l => artGates.get(l.id),
    });
    // This queue never carried a job card ID — only the number, for display. The
    // plate verdict is keyed by card, so the id is fetched alongside it above.
    const cardIdByLine = new Map(ownCards.map(c => [c.order_line_id, c.id]));
    const cardIdByRun = new Map(runCards.map(c => [c.gang_run_id, c.id]));
    await stampPlateState(rows, {
      jobCardIdOf: l => cardIdByLine.get(l.id) ?? cardIdByRun.get(l.gang_run_id) ?? null,
      gangIdOf: l => l.gang_run_id,
    });
    for (const l of rows) {
      const mine = tools.filter(t => t.product_id === l.product_id || t.id === l.tool_id);
      l.tooling = toolingDetail({ id: l.product_id, special: l.special, tool_id: l.tool_id }, mine);
      l.tooling_ready = toolingGateOk(l.tooling, l.tooling_ok);
      l.jc_number = ownCards.find(j => j.order_line_id === l.id)?.jc_number
        || (l.gang_run_id ? runCards.find(j => j.gang_run_id === l.gang_run_id)?.jc_number : null)
        || null;
    }
    res.json(rows);
  } catch (e) { next(e); }
});

// ONE approval endpoint — approvals only. Locking is a separate, deliberate
// action (POST …/artwork/lock below): both ticks no longer lock automatically,
// and a locked line's approvals are frozen until it is explicitly unlocked.
// The artwork approval write, shared by the toggle and the detail form. Each
// flag is sent or not: an unsent one (null / undefined) keeps what the ROW holds
// when the UPDATE runs — COALESCE inside the statement, not a value read
// earlier — so two saves that each change one flag can never undo each other.
// A line locked in the meantime is left alone (no row returned).
export const APPROVAL_UPDATE = `
  UPDATE order_lines
     SET artwork_customer_ok = COALESCE($2::int, artwork_customer_ok),
         artwork_qa_ok       = COALESCE($3::int, artwork_qa_ok)
   WHERE id = $1 AND artwork_locked = 0
  RETURNING id`;
const flag = v => (v == null ? null : (v ? 1 : 0));
export const approvalParams = (id, customerOk, qaOk) => [id, flag(customerOk), flag(qaOk)];
// The artwork lock: approvals re-checked in the same statement (see the route).
export const ARTWORK_LOCK = `
  UPDATE order_lines SET artwork_locked=1
   WHERE id=$1 AND artwork_locked=0 AND artwork_customer_ok<>0 AND artwork_qa_ok<>0
  RETURNING id`;
// Which flags this save would actually change on `line` — none is a no-op.
export const approvalChanges = (line, customerOk, qaOk) => [
  ...(customerOk != null && flag(customerOk) !== (line.artwork_customer_ok ? 1 : 0) ? [`Customer ${customerOk ? 'approved' : 'cleared'}`] : []),
  ...(qaOk != null && flag(qaOk) !== (line.artwork_qa_ok ? 1 : 0) ? [`QA shade/text ${qaOk ? 'approved' : 'cleared'}`] : []),
];

r.post('/order-lines/:id/artwork', canArtwork, async (req, res, next) => {
  try {
    const { customer_ok, qa_ok } = req.body;
    // A toggle sends ONE flag. A body with both is an Artwork screen loaded
    // before that change, sending the other flag off a row it may be drawing
    // stale — the very race this route now prevents. Ask it to reload.
    if (customer_ok !== undefined && qa_ok !== undefined) {
      return res.status(409).json({ error: 'This Artwork screen is out of date — reload the page, then change the approval again' });
    }
    await tx(async (qc, oc) => {
      const line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      if (line.artwork_locked) {
        throw Object.assign(new Error('Artwork is locked — unlock it from the Locked tab before changing approvals'), { status: 409 });
      }
      // Only the flag sent changes, in ONE statement against the row as it is
      // when the write lands (APPROVAL_UPDATE). Reading both flags here and
      // writing both back let two quick toggles — or two people — undo each
      // other: Customer ✓ then QA ✓ saved QA ✓ and Customer ✗.
      const [done] = await qc(APPROVAL_UPDATE, approvalParams(line.id, customer_ok, qa_ok));
      if (!done) throw Object.assign(new Error('Artwork was locked just now — unlock it from the Locked tab before changing approvals'), { status: 409 });
      await audit('order_line', line.id, 'artwork_updated',
        approvalChanges(line, customer_ok, qa_ok).join(' · ') || null, qc, req.user.name);
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out) });
  } catch (e) { next(e); }
});

// Deliberate lock — requires both approvals; promotes planned → ready when the
// sibling gates (tooling, material) also pass. Replaces the old auto-lock.
r.post('/order-lines/:id/artwork/lock', canArtwork, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      if (line.artwork_locked) return; // already locked — idempotent
      const bothRequired = () => Object.assign(new Error('Customer approval and QA approval are both required before the artwork can be locked'), { status: 409 });
      if (!line.artwork_customer_ok || !line.artwork_qa_ok) throw bothRequired();
      // The approvals are checked again IN the lock, against the row as it is
      // when the write lands: an approval cleared a moment ago must not end up
      // locked (and promoted to Ready) with a flag off.
      const [locked] = await qc(ARTWORK_LOCK, [line.id]);
      if (!locked) {
        const now = await oc('SELECT artwork_locked FROM order_lines WHERE id=$1', [line.id]);
        if (now?.artwork_locked) return; // locked by someone else meanwhile — idempotent
        throw bothRequired();
      }
      await audit('order_line', line.id, 'artwork_locked', 'locked from the Artwork queue', qc, req.user.name);
      const fresh = await oc('SELECT * FROM order_lines WHERE id=$1', [line.id]);
      const gate = await readiness(fresh, oc);
      if (fresh.status === 'planned' && gate.artwork && gate.tooling && (gate.material || gate.material_pending)) {
        await setLineStatus(fresh.id, 'ready', qc, oc, req.user.name);
      }
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out) });
  } catch (e) { next(e); }
});

// Reverse from the Locked queue — blocked once a job card exists (a ganged line
// also rides the gang PARENT card, so that blocks every member). Unlocking a
// line that was promoted to 'ready' demotes it back to 'planned' so the
// pipeline's gates stay honest. Approvals are kept — only the lock is lifted.
r.post('/order-lines/:id/artwork/unlock', canArtwork, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      if (!line.artwork_locked) return; // already unlocked — idempotent
      const jc = await oc(
        `SELECT jc_number FROM job_cards
         WHERE order_line_id=$1
            OR ($2::int IS NOT NULL AND gang_run_id=$2 AND order_line_id IS NULL)
         LIMIT 1`, [line.id, line.gang_run_id]);
      if (jc) {
        throw Object.assign(new Error(`Job card ${jc.jc_number} already exists for this artwork — reverse the job card first`), { status: 409 });
      }
      await qc('UPDATE order_lines SET artwork_locked=0 WHERE id=$1', [line.id]);
      await audit('order_line', line.id, 'artwork_unlocked', 'unlocked from the Locked queue', qc, req.user.name);
      if (line.status === 'ready') {
        await setLineStatus(line.id, 'planned', qc, oc, req.user.name);
      }
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out) });
  } catch (e) { next(e); }
});

// Detail-form save from the Artwork Queue. Approval fields are shared with the
// approval endpoint above; planning fields stay planner/admin-only.
r.put('/order-lines/:id/artwork', canArtwork, async (req, res, next) => {
  try {
    const { customer_ok, qa_ok, planned_date, qty, notes, spec = {}, update_master, approvals } = req.body;
    // The form sends only the approvals changed on it, and says so. A form
    // that sends approval flags without saying so is a pre-change Artwork
    // screen resending both flags as they were when it opened — which would
    // undo a colleague's approval made since. Ask it to reload.
    if ((customer_ok !== undefined || qa_ok !== undefined) && approvals !== 'changed') {
      return res.status(409).json({ error: 'This Artwork screen is out of date — reload the page, then save again' });
    }
    await tx(async (qc, oc) => {
      const line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });

      // Approvals save only while the artwork is unlocked; a locked line's
      // approvals are frozen (the lock itself never changes from this form —
      // locking/unlocking are the dedicated endpoints above).
      // An approval CHANGE that cannot land (the line is, or has just been,
      // locked) is refused — the whole save rolls back and says why. Flags sent
      // back unchanged (an older form sends both) are a no-op either way.
      const changes = approvalChanges(line, customer_ok, qa_ok);
      // Only a flag that differs from the row goes into the write, so an
      // unchanged one can never overwrite a toggle that lands meanwhile.
      const cust = changes.some(c => c.startsWith('Customer')) ? customer_ok : undefined;
      const qa = changes.some(c => c.startsWith('QA')) ? qa_ok : undefined;
      const [done] = line.artwork_locked || !changes.length ? [] : await qc(APPROVAL_UPDATE, approvalParams(line.id, cust, qa));
      if (changes.length && !done) {
        throw Object.assign(new Error('Artwork is locked — its approvals cannot change. Unlock it from the Locked tab, or close the form without changing them.'), { status: 409 });
      }

      // Identity codes + finish spec edited on the Artwork form follow the
      // master-update philosophy: "Sync Master?" pushes the change back to the
      // Carton Product Master; otherwise it stays a job override. Emboss and
      // Leafing are 0/1 ints — 0 is a real value, so they skip the ''→null trim.
      const CODE_SPEC = ['party_artwork_code', 'output_number', 'shade_card_number', 'shade_card_date', 'die_number', 'block_number', 'leafing_colour'];
      const AW_INT_SPEC = ['emboss', 'leafing'];
      const codeChanges = {};
      if (req.user.role === 'admin' || PLANNING_ROLES.includes(req.user.role)) {
        const product = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
        for (const f of CODE_SPEC) {
          if (spec[f] === undefined) continue;
          const v = String(spec[f] ?? '').trim() || null;
          if (String(v ?? '') !== String(product[f] ?? '')) codeChanges[f] = v;
        }
        for (const f of AW_INT_SPEC) {
          if (spec[f] === undefined || spec[f] === null || spec[f] === '') continue;
          const v = Math.round(+spec[f]);
          if (!Number.isFinite(v)) continue;
          if (String(v) !== String(product[f] ?? '')) codeChanges[f] = v;
        }
        if (Object.keys(codeChanges).length) {
          if (update_master) {
            const sets = Object.keys(codeChanges).map((c, i) => `${c}=$${i + 1}`).join(',');
            await qc(`UPDATE products SET ${sets} WHERE id=$${Object.keys(codeChanges).length + 1}`,
              [...Object.values(codeChanges), product.id]);
            await audit('product', product.id, 'master_update',
              `from artwork: ${Object.entries(codeChanges).map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v ?? '—'}`).join('; ')}`.slice(0, 500),
              qc, req.user.name);
          } else {
            const prev = line.spec_override
              ? (typeof line.spec_override === 'string' ? JSON.parse(line.spec_override) : line.spec_override)
              : {};
            const nextOverride = { ...prev, ...codeChanges };
            await qc('UPDATE order_lines SET spec_override=$1 WHERE id=$2',
              [JSON.stringify(nextOverride), line.id]);
            await audit('order_line', line.id, 'spec_override',
              `job-only: ${Object.entries(codeChanges).map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v ?? '—'}`).join('; ')}`.slice(0, 500),
              qc, req.user.name);
          }
        }
      }

      if (req.user.role === 'admin' || PLANNING_ROLES.includes(req.user.role)) {
        const sets = [];
        const vals = [];
        const add = (sql, value) => { vals.push(value); sets.push(`${sql}=$${vals.length}`); };
        if (planned_date !== undefined) add('planned_date', planned_date || null);
        if (notes !== undefined) add('notes', notes || null);
        if (qty !== undefined) {
          const n = Number(qty);
          if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error('Quantity must be greater than zero'), { status: 400 });
          add('qty', Math.round(n));
        }
        if (sets.length) {
          vals.push(line.id);
          await qc(`UPDATE order_lines SET ${sets.join(', ')} WHERE id=$${vals.length}`, vals);
        }
      }

      await audit('order_line', line.id, 'artwork_updated', 'Artwork detail form saved', qc, req.user.name);
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out) });
  } catch (e) { next(e); }
});

// Generic identity/finish spec editor — powers the Job Card's editable fields
// (Output No / Shade Card / Die / Block / Emboss / Leafing). Same master-update
// fork as Planning and Artwork; blocked once the job card is finalised (the
// Finalise gate means "inherited data is frozen — reopen to edit").
r.put('/order-lines/:id/spec', canPlanWork, async (req, res, next) => {
  try {
    const { spec = {}, update_master } = req.body;
    await tx(async (qc, oc) => {
      const line = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      if (!line) throw Object.assign(new Error('Line not found'), { status: 404 });
      const jc = await oc(
        `SELECT jc_number, finalised_at, status FROM job_cards
         WHERE order_line_id=$1
            OR ($2::int IS NOT NULL AND gang_run_id=$2 AND order_line_id IS NULL)
         ORDER BY (order_line_id IS NULL) LIMIT 1`, [line.id, line.gang_run_id]);
      if (jc?.finalised_at) {
        throw Object.assign(new Error(`Job card ${jc.jc_number} is finalised — reopen it before editing inherited spec`), { status: 409 });
      }
      if (jc?.status === 'closed') {
        throw Object.assign(new Error(`Job card ${jc.jc_number} is closed — its spec is history now`), { status: 409 });
      }
      const product = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
      const TEXT_F = ['party_artwork_code', 'output_number', 'shade_card_number', 'shade_card_date', 'die_number', 'block_number', 'leafing_colour'];
      const INT_F = ['emboss', 'leafing'];
      const changes = {};
      for (const f of TEXT_F) {
        if (spec[f] === undefined) continue;
        const v = String(spec[f] ?? '').trim() || null;
        if (String(v ?? '') !== String(product[f] ?? '')) changes[f] = v;
      }
      for (const f of INT_F) {
        if (spec[f] === undefined || spec[f] === null || spec[f] === '') continue;
        const v = Math.round(+spec[f]);
        if (!Number.isFinite(v)) continue;
        if (String(v) !== String(product[f] ?? '')) changes[f] = v;
      }
      if (!Object.keys(changes).length) return;
      if (update_master) {
        const sets = Object.keys(changes).map((c, i) => `${c}=$${i + 1}`).join(',');
        await qc(`UPDATE products SET ${sets} WHERE id=$${Object.keys(changes).length + 1}`,
          [...Object.values(changes), product.id]);
        await audit('product', product.id, 'master_update',
          `from job card: ${Object.entries(changes).map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v ?? '—'}`).join('; ')}`.slice(0, 500),
          qc, req.user.name);
      } else {
        const prev = line.spec_override
          ? (typeof line.spec_override === 'string' ? JSON.parse(line.spec_override) : line.spec_override)
          : {};
        await qc('UPDATE order_lines SET spec_override=$1 WHERE id=$2',
          [JSON.stringify({ ...prev, ...changes }), line.id]);
        await audit('order_line', line.id, 'spec_override',
          `job-only (from job card): ${Object.entries(changes).map(([f, v]) => `${f}: ${product[f] ?? '—'} → ${v ?? '—'}`).join('; ')}`.slice(0, 500),
          qc, req.user.name);
      }
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json(out);
  } catch (e) { next(e); }
});

r.post('/order-lines/:id/tooling', canPlanWork, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      await qc('UPDATE order_lines SET tooling_ok=$1 WHERE id=$2', [req.body.tooling_ok ? 1 : 0, req.params.id]);
      const fresh = await oc('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
      const gate = await readiness(fresh, oc);
      if (fresh.status === 'planned' && gate.artwork && gate.tooling && (gate.material || gate.material_pending)) {
        await setLineStatus(fresh.id, 'ready', qc, oc, req.user.name);
      }
      await audit('order_line', +req.params.id, `tooling:${req.body.tooling_ok ? 'ok' : 'pending'}`, null, qc, req.user.name);
    });
    const out = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    res.json({ ...out, readiness: await readiness(out) });
  } catch (e) { next(e); }
});

// Raise a purchase requisition straight from a material shortage
r.post('/order-lines/:id/raise-pr', canPlanWork, async (req, res, next) => {
  try {
    const line = await one(`${LINE_VIEW} WHERE ol.id=$1`, [req.params.id]);
    if (!line) return res.status(404).json({ error: 'Line not found' });
    // A carton made in parts buys no board of its own — its parts raise for
    // theirs. Said here in its own words: its 0/0/0 figures would otherwise
    // answer "No shortage" below. Re-checked under the lock before the write.
    const cartonAsked = cartonLineBlock({ hasParts: line.has_parts });
    if (cartonAsked) return res.status(409).json({ error: cartonAsked });
    // With a ctx the gate's available_sheets is CLAIMABLE (shelf less other
    // jobs' active holds, claimableQty) instead of the gross shelf. Without
    // it, a board fully frozen for other jobs answered "No shortage for this
    // line" — refusing the PR for the exact situation a PR exists to solve,
    // while the list beside it showed Stock Short off the same claimable
    // figure. fresh_pr and mix branches are unaffected; a fresh line's
    // incoming also becomes correctly line-scoped.
    const ctx = await readinessBatch([line]);
    const gate = await readiness(line, one, ctx);
    // A mix that balances leaves nothing to buy, however short the PLANNED board
    // looks on its own — the rest is coming from substitute boards already held
    // for this job. gate.mix_balance is what remains genuinely unallocated.
    // Without this, mixPosition's whole reason for existing (a substitute board
    // is held, never needed) never reached the one endpoint that spends money:
    // a fully covered job would still raise a real requisitions row.
    //
    // Ceil the balance only AFTER the same EPS test the rest of the feature
    // balances by. covers is a float sum, so a fully covered mix can leave
    // residue like 1e-10 — which mixBalance() calls balanced and Math.ceil()
    // turns into a one-sheet purchase requisition. Rounding before the
    // tolerance test is how a covered job buys board it does not need.
    const MIX_EPS = 1e-6;
    // For a fresh_pr line the gate's figures are already line-scoped (its own
    // holds, its own PR mirror), so the still-to-buy also nets incoming_sheets
    // — otherwise this endpoint re-buys the full quantity on every call. A
    // 'book' line keeps the historic spelling: its incoming is board-wide and
    // the duplicate alarm, not arithmetic, guards the double raise.
    const shortage = gate.mix_active
      ? (gate.mix_balance > MIX_EPS ? Math.ceil(gate.mix_balance) : 0)
      : gate.stock_booking === 'fresh_pr'
        ? Math.max(0, gate.parent_needed - gate.available_sheets - gate.incoming_sheets)
        : Math.max(0, gate.parent_needed - gate.available_sheets);
    if (shortage === 0) return res.status(400).json({ error: 'No shortage for this line' });
    const boardRow = await one('SELECT leftover, name FROM materials WHERE id=$1', [gate.board_material_id]);
    if (boardRow?.leftover)
      return res.status(409).json({ error: `${boardRow.name} is a leftover offcut — raise the PR against its parent board instead.` });
    // The mint and the rows that carry the number, in one transaction: the
    // CI-PR- number is only race-safe when minted on the transaction that
    // inserts it (helpers.js lockDocNumber), and a PR row without its mirror
    // line is a PR no shortage figure can see.
    const pr = await tx(async (qc, oc) => {
      // A parts save committing after the unlocked read above would make this
      // line a carton: wait for it first (before the number lock and the
      // inserts), then refuse — a PR here would buy the outer's own board.
      await qc(`SELECT pg_advisory_xact_lock_shared(hashtext('product_parts'))`);
      // The number lock before any row lock — a board move takes CI-PR- and then
      // order lines FOR UPDATE (doc-number-lock-order.test.js) — then the line
      // itself: an order edit converting it right now holds it FOR UPDATE, so
      // this waits for it and the fresh statement below sees its parts.
      const pr_number = await nextNumber('CI-PR-', 'requisitions', 'pr_number', oc);
      await oc('SELECT id FROM order_lines WHERE id=$1 FOR KEY SHARE', [line.id]);
      const cartonBlock = cartonLineBlock({ hasParts: await hasPartLines(line.id, oc) });
      if (cartonBlock) throw Object.assign(new Error(cartonBlock), { status: 409 });
      const [row] = await qc(
        `INSERT INTO requisitions (pr_number, material_id, qty, needed_by, reason, order_line_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [pr_number, gate.board_material_id, shortage, line.planned_date,
         `Shortage for ${line.product_name} (PO ${line.po_number})`, line.id]);
      // The mirror is the fence: without it a fresh_pr line's claim never nets
      // its own purchase, and this endpoint's own re-buy guard reads zero
      // forever. Same line + sync pair every other PR door writes.
      await qc(`INSERT INTO requisition_lines (requisition_id, material_id, qty, needed_by)
               VALUES ($1,$2,$3,$4)`, [row.id, gate.board_material_id, shortage, line.planned_date]);
      await audit('requisition', row.id, 'create_from_shortage', pr_number, qc, req.user.name);
      return row;
    });
    // The allocation mirror onto every gang-mate runs after the commit, one
    // statement at a time, as it always has. Inside the transaction it would
    // hold this line while waiting on a mate — and "Push to Job Card" locks the
    // line it was clicked on first and the rest of the gang after, so the two
    // could deadlock. The PR is committed by now, so a failed mirror must not
    // answer 500 — that invites a retry, and the retry would raise a second PR.
    // The sync is re-derived on every call: the next approve / edit re-mirrors.
    try { await syncPrAllocation(q, pr); }
    catch (e) { console.error(`raise-pr: ${pr.pr_number} committed, gang mirror failed — the next approve or edit re-mirrors it`, e); }
    res.json(pr);
  } catch (e) { next(e); }
});

// Whose stock this plan runs on — 'book' (free shelf stock counts toward the
// plan, PR only the balance) or 'fresh_pr' (buy the FULL requirement; the
// shelf stays free for other jobs). Persisted the moment the planner flips the
// toggle, not at lock: a raised full-quantity PR with a stale 'book' flag
// would double-cover the line — full claim on the shelf AND full incoming.
r.post('/order-lines/:id/stock-booking', canPlanWork, async (req, res, next) => {
  try {
    const mode = req.body.stock_booking;
    if (!['book', 'fresh_pr'].includes(mode))
      return res.status(400).json({ error: "stock_booking must be 'book' or 'fresh_pr'" });
    const line = await one('SELECT * FROM order_lines WHERE id=$1', [req.params.id]);
    if (!line) return res.status(404).json({ error: 'Line not found' });
    if (line.gang_run_id)
      return res.status(409).json({ error: 'This line runs in a gang — the whole run draws from one pile, so set the choice on the run.' });
    // Same edit window as the plan itself: once the job leaves for the floor
    // its board story is history, not a preference.
    if (!['pending', 'planned', 'ready'].includes(line.status))
      return res.status(409).json({ error: `This plan is locked — ${line.status.replace(/_/g, ' ')} work cannot change its stock booking.` });
    // The guards re-run inside the UPDATE itself: a concurrent gang join (or
    // status flip) between the read above and this write must void the write,
    // not race it — a member whose flag contradicts its run would make the
    // gang card and the Board register disagree about the same shelf.
    const updated = await q(`UPDATE order_lines SET stock_booking=$1
       WHERE id=$2 AND gang_run_id IS NULL AND status IN ('pending','planned','ready')
       RETURNING id`, [mode, line.id]);
    if (!updated.length)
      return res.status(409).json({ error: 'The line changed while you decided — reopen the plan and set the choice again.' });
    await audit('order_line', line.id, 'stock_booking', mode, q, req.user.name);
    res.json({ ok: true, stock_booking: mode });
  } catch (e) { next(e); }
});

export default r;
