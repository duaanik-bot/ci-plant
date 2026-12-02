// Job cards + production stages.
// - readiness gate has NO bypass (a board shortage with a PR/PO on order is a
//   soft pass — the card carries a board_pending alarm until stock arrives)
// - first stage start consumes board stock (ledger row, FIFO)
// - strictly sequential stages, one in_progress at a time
// - final stage completion closes the job, credits FG, feeds dispatch
import { Router } from 'express';
import { q, one, tx } from '../db.js';
import { audit, notify, nextNumber, GANG_ANCHOR_LINE, GANG_RUN_MATES_LATERAL, MIX_CUTS_LATERAL, BOARD_MIX_POSITION_LATERAL, outputNumberSql, setLineStatus, consumeFifo, assertFreeToIssue, mixFor, consumeMixHolds, consumeCoverHolds, consumeDrawnHolds, releaseUndrawnPlanLockHolds, clearMixPlan, fgReceipt, createJobCardForLine, splitGangParentJob, shouldSplitAtDieCut, closeRunLines, reopenRunLines, lineIdsClosedBy, clawBackFgReceipt, dispatchedLinesBlockingReverse, findOrCreateLeftoverMaster, finaliseBlock, reopenBlock, printReverseBlockers, printQueueEditBlock, adjustBoardStock, recalcStageFromRuns, upstreamAvailable, stageReceipt, previousStage, pressOverride, sheetsRequired, netProduceQty, cuttingParent, childFit, sizedFit, cutLayout, parentSheetsRequired, readiness, cardSheetUnits, assertCardSheetUnits, readinessBatch, stageReversePlan, sendStageBack, reverseNeedsApprover, pullBackToJobCard, stampBoardState, stampPlateState, splitGangReverseBlock, pastingCardPullBackRefusal } from '../helpers.js';
import { rowCovers } from '../board-mix.js';
import { effectiveProduct } from '../helpers.js';
import { overIssueAuditText, overIssueRefusal } from '../over-issue-gate.js';
import { overIssueLevel, sheetYield } from '../over-issue.js';
import { runMixFromMembers, splitMixAcrossMembers } from '../gang-mix.js';
import { rollupRuns, runCapacity, receiptFor, previousOf } from '../stage-runs.js';
import { cuttingVariance, mixCuttingVariance, distributeActualAcrossMembers } from '../production-variance.js';
import { findClashes, familyKey } from '../product-family.js';
import { readinessLight, lightForJobCards } from '../readiness-light.js';
import { printingEligibility, codeMatch } from '../shade-flow.js';
import { requireRole, PLANNING_ROLES } from '../auth.js';
import {
  applyPlateDispositions, consumeDripOffPlatesForStage, createPlateComponents, gangPlateSpecification,
  issueDripOffPlatesForJob, issuePlateAssetsForJob, plateReadinessForPrinting, plateSpecification,
} from '../plate-lifecycle.js';
import { plateComponentsFromSpec } from '../plates.js';
// Which runs bank an offcut is ONE rule, and the cutting confirm must read the
// same one the plan lock wrote by — see runBanksLeftover's own comment.
import { runBanksLeftover } from './gangs.js';
import { avsGateForCard, avsLockedError, avsMandatorySql } from '../avs-gate.js';
// A carton made in parts: a part card ends at die cutting, and the carton's
// pasting card is made once every part is die-cut (carton-parts.js holds the rules).
import { closePartCard, maybeCreateAssemblyCard } from '../carton-parts-db.js';
import { loadIdleCardIds, idleModeOf } from '../idle-cards.js';
import { shouldJoinAtDieCut } from '../carton-parts.js';

const r = Router();
const canPlan = requireRole(...PLANNING_ROLES);
const canRun = requireRole('production');

// board_pending: the job card exists but its board hasn't arrived yet — no
// sheets consumed for this card and available stock is below sheets_issued.
// Computed live so the alarm clears itself the moment a GRN lands.
const JC_VIEW = `
  SELECT jc.*, p.name AS product_name, p.code AS product_code, p.party_item_code, p.size, p.mrp,
         p.gsm, p.special,
         -- Effective spec: the job override wins over the product master for a
         -- plain card (ol) and a gang parent (gol = lead member) alike — a
         -- "this job only" change made in Planning/Artwork shows on the card.
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'ups')::int, p.ups) AS ups,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'colors')::int, p.colors) AS colors,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'child_l')::float, p.child_l) AS child_l,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'child_w')::float, p.child_w) AS child_w,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'coating', p.coating) AS coating,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'emboss')::int, p.emboss) AS emboss,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'leafing')::int, p.leafing) AS leafing,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'leafing_colour', p.leafing_colour) AS leafing_colour,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'pasting_type', p.pasting_type) AS pasting_type,
         -- Printing colour + process. Until now colour_type dead-ended before
         -- the job card: Planning captured it, the master stored it, and the
         -- traveler the press actually holds could only print a derived "4C".
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'colour_type', p.colour_type) AS colour_type,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'print_process', p.print_process) AS print_process,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'cmyk_colours')::int, p.cmyk_colours) AS cmyk_colours,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'pantone_colours')::int, p.pantone_colours) AS pantone_colours,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'pantone_codes', p.pantone_codes) AS pantone_codes,
         COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'metallic_colours')::int, p.metallic_colours) AS metallic_colours,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'metallic_details', p.metallic_details) AS metallic_details,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'print_instructions', p.print_instructions) AS print_instructions,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'shade_card_number', p.shade_card_number) AS shade_card_number,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'shade_card_date', p.shade_card_date) AS shade_card_date,
         -- Output number — helpers.js outputNumberSql states the whole rule.
         -- The plate tool's own output_no stays separate (attachTools →
         -- "Plate/Positive No"). This view used to fall back to the master for
         -- a MIXED gang too, which printed one member's plate number on the
         -- traveler for a sheet carrying three.
         ${outputNumberSql({ override: `COALESCE(ol.spec_override, gol.spec_override)->>'output_number'` })} AS output_number,
         -- Customer WIP — the customer is chasing this item, so every card of
         -- it wears the flag. A run is WIP when ANY member line is: the sheet
         -- prints together, so one urgent member makes the whole run urgent.
         CASE WHEN jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
              THEN EXISTS (SELECT 1 FROM order_lines olw
                           WHERE olw.gang_run_id = jc.gang_run_id AND olw.wip)
              ELSE COALESCE(ol.wip, false) END AS wip,
         -- AVS before printing can be completed — Planning's switch (avs-gate.js).
         ${avsMandatorySql('jc')} AS avs_mandatory,
         -- The run's own numbers, unresolved — lets a screen tell "this gang
         -- has been named" apart from "this is the anchor carton's master number".
         CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.output_number, '') END AS run_output_number,
         CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.die_number, '') END AS run_die_number,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'party_artwork_code', p.party_artwork_code) AS party_artwork_code,
         COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'block_number', NULLIF(p.block_number,''),
                  (SELECT t.code FROM tools t WHERE t.product_id=p.id AND t.family='block' AND t.active=1 ORDER BY t.id LIMIT 1)) AS block_number,
         -- The line a card reads its spec from: its own, or the gang's lead
         -- member for a parent card that has none. Same rule the print board
         -- uses, and what the board verdict is keyed on.
         COALESCE(ol.id, gol.id) AS anchor_line_id,
         ol.sheets_required, ol.parent_sheets_required, ol.planned_date,
         -- Approvals: a plain line uses its own; a gang parent (no order line)
         -- is approved/locked only when EVERY member carton is (MIN over members).
         COALESCE(ol.artwork_customer_ok, gagg.all_customer) AS artwork_customer_ok,
         COALESCE(ol.artwork_qa_ok, gagg.all_qa) AS artwork_qa_ok,
         COALESCE(ol.artwork_locked, gagg.all_locked) AS artwork_locked,
         -- The board being USED. A planner's warehouse pick (spec_override) beats
         -- the product master, exactly as Planning (orders.js) and the Live Floor
         -- (floor.js STAGE_VIEW) already resolve it. Until this view did the same,
         -- the card — and the paper walking the floor — named the master's board
         -- while the stk lateral below counted the override's stock, so "Board
         -- pending, short N sheets of X" could name a board nobody was cutting.
         -- COALESCE(ol, gol) not the bare EFF_BOARD_ID helper: a gang parent has
         -- no order line of its own and reads its spec off the anchor member.
         COALESCE(ebm.id, bm.id) AS board_material_id,
         COALESCE(ebm.name, bm.name) AS board_name,
         COALESCE(ebm.sheet_l, bm.sheet_l) AS sheet_l,
         COALESCE(ebm.sheet_w, bm.sheet_w) AS sheet_w,
         -- The plant counts and stores board in PACKETS, so every sheet figure
         -- on a card carries its packet equivalent beside it.
         COALESCE(ebm.sheets_per_packet, bm.sheets_per_packet) AS sheets_per_packet,
         -- …and the master it was moved off, so the card can show the difference.
         p.board_material_id AS master_board_material_id,
         bm.name AS master_board_name,
         (COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id') IS NOT NULL AS board_overridden,
         -- Grade of the board IN USE. p.board_grade and p.board_name are the
         -- product master's own copies — correct for the master's board and
         -- actively wrong once a planner moves the job elsewhere, which would
         -- print "SAFFIRE" beside an FBB board. So a job board takes its grade
         -- from the material it actually is; only a card still on its master
         -- board reads the master's copies.
         CASE WHEN (COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id') IS NOT NULL
              THEN COALESCE(NULLIF(ebm.grade,''), NULLIF(split_part(ebm.name,' ',1),''))
              ELSE COALESCE(NULLIF(p.board_grade,''), NULLIF(split_part(p.board_name,' ',1),''),
                            NULLIF(bm.grade,''), split_part(bm.name,' ',1))
         END AS board_grade,
         -- Die number: the gang's own die first — a mixed layout is cut by a
         -- die made for that run — then an explicit job/master die text, then
         -- the Tooling Hub die's auto code as fallback and hub link.
         COALESCE(CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.die_number, '') END,
                  COALESCE(ol.spec_override, gol.spec_override)->>'die_number', NULLIF(p.die_number,''), dd.code) AS die_number,
         dd.condition AS die_condition, dd.location AS die_location,
         ol.qty AS line_qty, ol.order_id, COALESCE(ol.gang_run_id, jc.gang_run_id) AS line_gang_run_id, gg.gang_number,
         ol.line_remark,   -- the line's travelling note, carried onto the card
         -- Set on a PART of a carton made in parts (carton-parts.js): its last
         -- stage hands pieces to the carton's pasting card, never FG.
         ol.part_of_line_id,
         gg.kind AS run_kind,
         (jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL) AS gang_parent,
         gmm.members AS gang_members,
         -- …and, for a card that has already SPLIT off a gang, the cartons it
         -- was printed beside. gmm fires only on the parent; this is the other
         -- half, so the run stays legible after the sheet is cut apart.
         rmate.mates AS gang_run_mates,
         -- po_date is the register's OD clock. 117 of 127 open lines carry no
         -- delivery_date, so the PO date is the only date most job cards have —
         -- the Delivery column beside it is blank for ~92% of the book.
         o.po_number, o.po_date, o.delivery_date,
         -- customer_id rides beside the name because the register's customer
         -- chips and their colour dots are keyed on the ID, never the name —
         -- one customer is stored misspelled with a trailing space, and a
         -- name-keyed colour would reassign itself the day that is corrected.
         o.customer_id, c.name AS customer_name, m.name AS machine_name,
         -- Multi-board: a job with a job_board_mix plan carries its OWN
         -- shortfall, one row per board, instead of the single planned board's
         -- gap. bmp (below) folds both derived columns into one LATERAL so the
         -- mix is only read once per job card. The ELSE arm of each CASE is
         -- character-identical to the pre-mix expression, so a job with no mix
         -- rows (bmp.n = 0, including every gang card — see bmp's own comment)
         -- computes exactly what it always did.
         -- A carton's PASTING CARD (is_assembly, carton-parts.js) draws no board
         -- at all: its sheets_issued counts CARTONS, pasted from pieces the part
         -- cards cut, printed and die-cut on their own boards — so it is never
         -- board pending and never short.
         (NOT jc.is_assembly AND
          jc.status IN ('open','in_progress')
          AND NOT EXISTS (SELECT 1 FROM stock_movements sm
                          WHERE sm.ref_type='job_card' AND sm.ref_id=jc.id AND sm.type='consumption')
          AND CASE WHEN bmp.n > 0 THEN bmp.short > 0 ELSE stk.avail < jc.sheets_issued END) AS board_pending,
         CASE WHEN jc.is_assembly THEN 0
              WHEN bmp.n > 0 THEN bmp.short::int ELSE GREATEST(0, jc.sheets_issued - stk.avail)::int END AS board_short_sheets,
         -- Chosen cuts per board when the job carries a mix (NULL otherwise) —
         -- the register's stage rail and completion prefill derive a mixed
         -- job's expected cutting output from this instead of the legacy
         -- children_per_parent column. See MIX_CUTS_LATERAL in helpers.js.
         mxc.rows AS mix_cuts
  FROM job_cards jc
  JOIN products p ON p.id = jc.product_id
  JOIN materials bm ON bm.id = p.board_material_id
  LEFT JOIN tools dd ON dd.id = p.tool_id
  LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
  -- (ebm is joined after ol/gol below — it depends on both spec_overrides)
  ${GANG_ANCHOR_LINE}
  -- LEFT, deliberately: the master join above is the one that must never drop a
  -- row. If a spec_override ever pointed at a material that no longer exists the
  -- card falls back to the master rather than vanishing from the register.
  LEFT JOIN materials ebm ON ebm.id = COALESCE(
    (COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int, p.board_material_id)
  LEFT JOIN orders o ON o.id = COALESCE(ol.order_id, gol.order_id)
  LEFT JOIN customers c ON c.id = o.customer_id
  LEFT JOIN machines m ON m.id = jc.machine_id
  LEFT JOIN LATERAL (
    SELECT MIN(ga.artwork_customer_ok) AS all_customer,
           MIN(ga.artwork_qa_ok) AS all_qa,
           MIN(ga.artwork_locked) AS all_locked
    FROM order_lines ga WHERE ga.gang_run_id = jc.gang_run_id
      -- The ON gate, repeated inside so a solo card never opens this sub-select
      -- (a One-Time Filter instead of a per-card scan thrown away by the join).
      -- No GROUP BY: a false gate still yields one NULL row the ON clause drops.
      AND jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
  ) gagg ON jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
  LEFT JOIN gang_runs gg ON gg.id = COALESCE(ol.gang_run_id, jc.gang_run_id)
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object(
             'line_id', ol3.id, 'product_id', p3.id,
             'product_name', p3.name, 'product_code', p3.code,
             'party_item_code', p3.party_item_code, 'mrp', p3.mrp,
             -- Each member's own PO date, so a gang can answer for its OLDEST
             -- one: a run is as overdue as the longest-waiting order on it.
             'qty', ol3.qty, 'po_number', o3.po_number, 'po_date', o3.po_date,
             -- Each member's customer, id AND name. A gang is ONE row standing
             -- for several cartons and those cartons can belong to different
             -- companies, so the row has to answer to every one of their
             -- customer chips — which it can only do from the ids.
             'customer_id', o3.customer_id, 'customer_name', c3.name,
             -- Each member's own travelling note. A gang parent has none of
             -- its own, so the badge belongs on the members, not the pile.
             'line_remark', ol3.line_remark,
             'sheets_required', ol3.sheets_required,
             'parent_sheets_required', ol3.parent_sheets_required,
             -- Per-carton artwork detail: each product on the gang sheet keeps
             -- its own colours, shade card, finishes and approvals (effective =
             -- job override wins over the product master).
             'colors', COALESCE((ol3.spec_override->>'colors')::int, p3.colors),
             'colour_type', COALESCE(ol3.spec_override->>'colour_type', p3.colour_type),
             'print_process', COALESCE(ol3.spec_override->>'print_process', p3.print_process),
             'cmyk_colours', COALESCE((ol3.spec_override->>'cmyk_colours')::int, p3.cmyk_colours),
             'pantone_colours', COALESCE((ol3.spec_override->>'pantone_colours')::int, p3.pantone_colours),
             'pantone_codes', COALESCE(ol3.spec_override->>'pantone_codes', p3.pantone_codes),
             'metallic_colours', COALESCE((ol3.spec_override->>'metallic_colours')::int, p3.metallic_colours),
             'metallic_details', COALESCE(ol3.spec_override->>'metallic_details', p3.metallic_details),
             'emboss', COALESCE((ol3.spec_override->>'emboss')::int, p3.emboss),
             'leafing', COALESCE((ol3.spec_override->>'leafing')::int, p3.leafing),
             'leafing_colour', COALESCE(ol3.spec_override->>'leafing_colour', p3.leafing_colour),
             'special', p3.special, 'size', p3.size,
             'ups', COALESCE((ol3.spec_override->>'ups')::int, p3.ups),
             'pasting_type', COALESCE(ol3.spec_override->>'pasting_type', p3.pasting_type),
             'child_l', COALESCE((ol3.spec_override->>'child_l')::float, p3.child_l),
             'child_w', COALESCE((ol3.spec_override->>'child_w')::float, p3.child_w),
             'output_number', COALESCE(ol3.spec_override->>'output_number', p3.output_number),
             'party_artwork_code', COALESCE(ol3.spec_override->>'party_artwork_code', p3.party_artwork_code),
             'shade_card_number', COALESCE(ol3.spec_override->>'shade_card_number', p3.shade_card_number),
             'shade_card_date', COALESCE(ol3.spec_override->>'shade_card_date', p3.shade_card_date),
             'artwork_customer_ok', ol3.artwork_customer_ok,
             'artwork_qa_ok', ol3.artwork_qa_ok,
             'artwork_locked', ol3.artwork_locked,
             -- Live shade card from the Shade Card module (drives no. + age + status).
             'sc_number', sc3.sc_number, 'sc_date', sc3.creation_date,
             'sc_status', sc3.status, 'sc_rev', sc3.revision_no,
             'die_number', COALESCE(ol3.spec_override->>'die_number', NULLIF(p3.die_number,''), dd3.code),
             'block_number', COALESCE(ol3.spec_override->>'block_number', NULLIF(p3.block_number,''),
               (SELECT t.code FROM tools t WHERE t.product_id=p3.id AND t.family='block' AND t.active=1 ORDER BY t.id LIMIT 1))
           ) ORDER BY ol3.id) AS members
    FROM order_lines ol3
    JOIN orders o3 ON o3.id = ol3.order_id
    JOIN customers c3 ON c3.id = o3.customer_id
    JOIN products p3 ON p3.id = ol3.product_id
    LEFT JOIN tools dd3 ON dd3.id = p3.tool_id
    LEFT JOIN LATERAL (
      SELECT sc.sc_number, sc.creation_date, sc.status, sc.revision_no
      FROM shade_cards sc
      WHERE sc.product_id = p3.id AND sc.active=1 AND sc.status NOT IN ('superseded','archived')
      ORDER BY sc.id DESC LIMIT 1
    ) sc3 ON true
    WHERE ol3.gang_run_id = jc.gang_run_id
      -- Gated inside as well as on the join, like gagg above. This is the
      -- dearest lateral in the register — every member row runs a tools
      -- sub-select and a shade-card lateral — so skipping it for the solo
      -- cards (most of the plant) matters most here.
      AND jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
  ) gmm ON jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
  ${GANG_RUN_MATES_LATERAL}
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(sb.qty),0) AS avail FROM stock_batches sb
    WHERE sb.material_id = COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int, p.board_material_id)
      AND sb.status='available'
  ) stk ON true
  -- bmp = board-mix position — the ONE spelling (helpers.js), shared with the
  -- stage view below and the floor board so none of them can drift apart.
  ${BOARD_MIX_POSITION_LATERAL}
  ${MIX_CUTS_LATERAL}`;

// Artwork source: every active Tooling Hub record linked to the job's product,
// grouped by family (die / plate / block). The Job Card reads these live —
// filling/linking tooling in the hub populates the card automatically.
// The shade card comes LIVE from the Shade Card Management module the same way:
// number, revision, approval status/date and colour details auto-populate; the
// Job Card never stores its own copy.
async function attachTools(jc) {
  jc.tools = await q(`
    SELECT family, code, title, shade_ref, output_no, cylinder_no, emboss_type, colors, zone, condition, location, creation_date
    FROM tools WHERE product_id=$1 AND active=1 ORDER BY family, id`, [jc.product_id]);
  // The DRIP OFF plate this JOB's plate paperwork carries, for the printed
  // traveler: its size (560 x 670 by default), where it stands, and which
  // physical plate holds the line. Newest component wins — an edited PR
  // rebuilds its components, and the paper must read the live row.
  jc.dripoff_plate = await one(`
    SELECT prc.status, pm.plate_size, pa.asset_number, tr.request_number
    FROM tooling_requests tr
    JOIN plate_request_components prc ON prc.tooling_request_id=tr.id
      AND prc.component_type='dripoff' AND prc.status<>'cancelled'
    LEFT JOIN plate_masters pm ON pm.id=prc.plate_master_id
    LEFT JOIN plate_assets pa ON pa.id=prc.matched_asset_id
    WHERE tr.job_card_id=$1 AND tr.family='plate'
    ORDER BY prc.id DESC LIMIT 1`, [jc.id]);
  jc.shade_card = await one(`
    SELECT sc.id, sc.sc_number, sc.title, sc.status, sc.revision_no, sc.colour_system,
           sc.num_colours, sc.colour_details, sc.print_reference, sc.artwork_no, sc.artwork_rev,
           sc.approval_received_date, sc.internal_approval_date, sc.approval_method,
           sc.creation_date, sc.approval_requirement, sc.dock_zone
    FROM shade_cards sc
    WHERE sc.product_id=$1 AND sc.active=1 AND sc.status NOT IN ('superseded','archived')
    ORDER BY sc.id DESC LIMIT 1`, [jc.product_id]);
  return jc;
}

// The carton-in-parts facts a job card prints (JobCardPartsBand), read from the
// ORDER's own part lines (carton-parts.js contract C9) — the master only lends
// each part its label while it still lists it. A part card names its carton and
// how many parts it has; a pasting card names the part cards it joins.
async function attachCartonParts(jc) {
  if (jc.is_assembly) {
    jc.carton_parts = { role: 'assembly', parts: await q(`
      SELECT COALESCE(pl.part_label, pp.label, p.name) AS label, pj.jc_number, pj.qty_produced
        FROM order_lines pl
        JOIN order_lines ol ON ol.id = pl.part_of_line_id
        JOIN products p ON p.id = pl.product_id
        LEFT JOIN product_parts pp ON pp.outer_product_id = ol.product_id AND pp.part_product_id = pl.product_id
        LEFT JOIN job_cards pj ON pj.order_line_id = pl.id
       WHERE pl.part_of_line_id = $1
       ORDER BY pp.seq NULLS LAST, pl.id`, [jc.order_line_id]) };
    return;
  }
  const me = jc.order_line_id && await one(`
    SELECT pl.part_of_line_id, COALESCE(pl.part_label, pp.label, p.name) AS label,
           op.code AS outer_code, op.name AS outer_name,
           (SELECT COUNT(*)::int FROM order_lines x WHERE x.part_of_line_id = pl.part_of_line_id) AS of_parts
      FROM order_lines pl
      JOIN order_lines ol ON ol.id = pl.part_of_line_id
      JOIN products p ON p.id = pl.product_id
      JOIN products op ON op.id = ol.product_id
      LEFT JOIN product_parts pp ON pp.outer_product_id = ol.product_id AND pp.part_product_id = pl.product_id
     WHERE pl.id = $1`, [jc.order_line_id]);
  if (me?.part_of_line_id) jc.carton_parts = { role: 'part', ...me };
}

// Board Mix for the printed traveler and the cutting-completion panel — both
// need the full board breakup AND its cut geometry, not just the sheet count.
//
// Reads 'issued' first (what the warehouse actually confirmed/consumed) and
// falls back to 'plan' when that is empty — a job whose Planning mix hasn't
// reached Cutting Start yet still has a real plan to print/check against, and
// an empty table would tell the floor nothing rather than the best answer
// available. board_mix_phase says honestly which one the client is looking
// at, so the title never claims "As Issued" for a plan nobody has confirmed.
//
// Every row's cut geometry is derived fresh from cutLayout() at read time
// (this job's live effective child size against THAT row's own board), never
// re-read off a stored `ups` — the source of truth is the same one Planning
// and the release gate use, so a print or panel can never show an arrangement
// that disagrees with the count job_board_mix itself was saved with. In
// practice they always agree: re-planning a line clears its mix entirely
// (helpers.js clearMixPlan) the moment the effective child size changes, so a
// stored row's `ups` and a freshly computed cutLayout().count can never
// diverge on a live job.
//
// jc.cut_layout is the single-board convenience the client asked for: even a
// job with NO mix at all gets one geometry object, off the job card's own
// effective board/child (already on `jc` — see JC_VIEW), so the client's
// cutting-plan table never needs a second request just to draw one row.
async function attachBoardMix(jc) {
  // A run card (gang or combined run — order_line_id NULL) stores its mix
  // SPLIT ACROSS THE MEMBERS (gang-mix.js), so its rows are read back through
  // them and re-added into the run-level rows the planner typed. Same
  // fallback order either way: issued first, plan when nothing is confirmed.
  const memberIds = !jc.order_line_id && jc.gang_run_id
    ? (await q('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jc.gang_run_id])).map(x => x.id)
    : null;
  const rowsFor = async phase => {
    if (memberIds) {
      const flat = [];
      for (const id of memberIds) flat.push(...await mixFor(id, phase, q));
      return runMixFromMembers(flat);
    }
    return jc.order_line_id ? await mixFor(jc.order_line_id, phase, q) : [];
  };
  let rows = await rowsFor('issued');
  let phase = rows.length ? 'issued' : null;
  if (!rows.length) {
    rows = await rowsFor('plan');
    phase = rows.length ? 'plan' : null;
  }
  const childSpec = { child_l: jc.child_l, child_w: jc.child_w };
  jc.board_mix_phase = phase;
  jc.board_mix = rows.map(row => ({
    ...row,
    cut: cutLayout({ sheet_l: row.sheet_l, sheet_w: row.sheet_w }, childSpec),
  }));
  jc.cut_layout = cutLayout({ sheet_l: jc.sheet_l, sheet_w: jc.sheet_w }, childSpec);
  // The line's leftover decision rides along for the traveler: a v2 plan's
  // per-board bank-strip instructions print beside the cut plan
  // (JobCardPrint.jsx). Line cards only — a run card's banking is recorded by
  // its LO-PLAN-RUN batches, and its parent card has no line to read.
  jc.leftover_plan = jc.order_line_id
    ? (await q('SELECT leftover_plan FROM order_lines WHERE id=$1', [jc.order_line_id]))[0]?.leftover_plan ?? null
    : null;
  return jc;
}

// Extra sheets issued straight to a stage. parents preserves the CI-XS request
// unit; units is the actual quantity Cutting sent to this stage.
const STAGE_XS_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(COALESCE(cutting_actual_qty, qty)),0)::int AS parents,
           COALESCE(SUM(COALESCE(issued_stage_qty,
             CASE WHEN js.stage='cutting' THEN COALESCE(cutting_actual_qty, qty)
                  ELSE COALESCE(cutting_actual_qty, qty) * GREATEST(COALESCE((SELECT children_per_parent FROM job_cards WHERE id=js.job_card_id), 1), 1) END)),0)::int AS units
    FROM extra_sheet_requests WHERE job_stage_id = js.id AND status='issued') xsq ON true`;

// Hang a live receipt on each stage of a job card, so the card reads the same
// quantity the station does. qty_in stays on the row untouched — it is the
// stamped close-out value and reports still want it — but `received` is what a
// screen should show, because an open stage's input follows upstream and a
// stage started ahead of its upstream has no qty_in at all yet.
const withReceipts = (jc, stages) => stages.map(s => ({
  ...s,
  ...receiptFor({
    stage: s, prev: previousOf(stages, s), ups: jc.ups,
    childrenPerParent: jc.children_per_parent,
    extraParents: s.extra_issued_parents,
    extraStageQty: s.extra_issued_units,
  }),
}));

// One job card's stages, each carrying its live receipt.
const loadStages = async jc => withReceipts(jc, await q(`
  SELECT js.*, m.name AS stage_machine_name,
         COALESCE(xsq.parents, 0) AS extra_issued_parents,
         COALESCE(xsq.units, 0) AS extra_issued_units
  FROM job_stages js
  LEFT JOIN machines m ON m.id = js.machine_id
  ${STAGE_XS_LATERAL}
  WHERE js.job_card_id=$1 ORDER BY js.seq`, [jc.id]));

// ── What the job-card register carries ──────────────────────────────────────
// GET /job-cards hands Production.jsx every card with every stage — 2,020 stage
// rows on live prod, 2.9 MB, and 1.96 MB of it is the stages. The register
// draws a rail: the stage's name, its state, the counts on it and who ran it.
// The bench detail belongs to the station screens (/floor/:section), which
// fetch their own rows: the line clearance sheet alone was **772 KB** of this
// payload and no line of client code reads it anywhere.
//
// So the rail carries what the rail draws. Keep-list, not a drop-list: a stage
// gains columns as the plant gains steps, and a new one should have to be asked
// for here rather than arriving on every register load forever.
// job-cards-payload.test.js pins what Production.jsx reads off these rows. (The
// plate warehouse used to read this register too; it asks /job-cards/open-picker.)
export const JOB_CARD_STAGE_FIELDS = Object.freeze([
  'id', 'job_card_id', 'seq', 'stage', 'status', 'unit',
  'qty_in', 'qty_out', 'qty_scrap',
  'operator', 'machine_id', 'started_at', 'completed_at',
  // withReceipts() adds these three, and receivedQty() on the client reads them
  // in this order to decide what a stage has actually taken in.
  'received', 'upstream_available', 'live', 'extra_issued',
]);

export const leanStage = stage => {
  const out = {};
  for (const k of JOB_CARD_STAGE_FIELDS) if (k in stage) out[k] = stage[k];
  return out;
};

// Card columns the register never reads either — the queue position, the
// readiness override the floor screens own, the split parentage, and the
// board/FG figures that reach the client through their own endpoints. Verified
// by grep across client/src: not one of these names is read anywhere.
export const JOB_CARD_LIST_DROPS = Object.freeze([
  'queue_pos', 'fg_location', 'parent_job_card_id', 'child_sheets_planned',
  'ready_override', 'ready_override_by', 'ready_override_at', 'ready_override_reason',
  'anchor_line_id', 'die_condition', 'board_short_sheets',
]);

// ── Live cards and history, as two loads ────────────────────────────────────
// The register carried every card since go-live on every load and every
// realtime tick: 1,580 KB on live prod (2026-09-17), 47% of it closed and split
// cards that only the Completed and All tabs show, and growing with every job
// the plant finishes. Production.jsx now asks for `?scope=live` on its own and
// `?scope=history` when a tab that shows history opens. No param is the legacy
// answer, byte for byte — plant tablets run an old bundle for days.
//
// Which rung a card sits on. Twin of client/src/lib/jobCardRegister.js — the
// counts served here are the register's tab badges, so the two must agree
// (job-cards-scope.test.js holds them to each other).
export const jobCardRung = j => {
  if (j.status === 'closed' || j.status === 'split') return 'closed';
  if (j.status === 'in_progress') return 'running';
  return j.finalised_at ? 'finalised' : 'pending';
};
export const JOB_CARD_SCOPES = Object.freeze(['live', 'history']);

// Badge counts for every rung. `closedNotLoaded` is the closed cards the live
// scope counted in SQL instead of loading.
export function jobCardCounts(rows, closedNotLoaded = 0) {
  const counts = { pending: 0, finalised: 0, running: 0, closed: closedNotLoaded, all: closedNotLoaded };
  for (const jc of rows) { counts[jobCardRung(jc)] += 1; counts.all += 1; }
  return counts;
}

// A job card the live register and the plate picker still carry: not closed,
// and not a FINISHED PART of a carton made in parts (carton-parts.js) — a part
// card ends 'split' at die cutting with no gang of its own, its pieces handed
// to the carton's pasting card, so it is history. Every gang card stays: a
// split gang parent sits beside its live children, and plates still go out to
// one. Spelled by the statuses a solo card is live in (the CHECK allows open,
// in_progress, split, closed), so the picker never names a split card
// (job-cards-open-picker.test.js). The live register counts what this leaves
// out as closed.
const LIVE_JOB_CARD = `jc.status <> 'closed' AND (jc.gang_run_id IS NOT NULL OR jc.status IN ('open', 'in_progress'))`;

// The register, for one scope. `deps` exists for the test suite, which runs the
// real board and plate stamping over a fixture with a fake query function.
//
// `idle: 'hide'` (?scope=live&idle=hide, idle-cards.js) leaves out the live cards
// nobody has touched for IDLE_DAYS: they are dropped BEFORE the stages, the
// readiness pass and the board/plate stamping, which is where the time goes.
// The rule never splits a gang run, so every run that is stamped is stamped
// whole and an active card reads exactly what it reads in the full list. The
// rung counts are still counted over every card, so the tab badges do not move;
// `counts.idle` and `idle_ids` say what was left out. `idle: 'mark'` is the
// full live half with the same two fields, for a screen that is showing them.
export async function jobCardRegister(scope, deps = {}, { idle: idleMode = null } = {}) {
  const { q: qq = q, one: oo = one, readiness: ready = readiness, readinessBatch: readyBatch = readinessBatch,
    idleIds: loadIdle = () => loadIdleCardIds(qq) } = deps;
  const scoped = JOB_CARD_SCOPES.includes(scope) ? scope : null;
  const idle = scoped === 'live' && idleMode ? await loadIdle() : null;
  const hidden = idleMode === 'hide' ? idle : null;
  // The live scope still loads SPLIT gang cards, though it does not return
  // them: the board and plate verdicts below are computed over a SET of cards
  // and collapse a gang run to its weakest member, and a split gang parent sits
  // in that set beside its live children (8 runs on live prod, 2026-09-17).
  // Leave it out and a running child's Board badge changes. Only closed cards
  // were never in the set, so only they stay in the database — they and the
  // finished part cards, which share no gang and so no verdict (LIVE_JOB_CARD).
  const rows = await qq(scoped === 'live'
    ? `${JC_VIEW} WHERE ${LIVE_JOB_CARD} ORDER BY (jc.status='closed'), jc.id DESC`
    : `${JC_VIEW} ORDER BY (jc.status='closed'), jc.id DESC`);
  const inScope = scoped === 'live' ? rows.filter(jc => jobCardRung(jc) !== 'closed' && !hidden?.has(jc.id))
    : scoped === 'history' ? rows.filter(jc => jobCardRung(jc) === 'closed')
    : rows;
  // A card's receipts read only its own stages, so a scope asks only for the
  // stages of the cards it returns — every stage ever written was 661 KB alone.
  const stages = scoped
    ? await qq(`SELECT js.*,
                       COALESCE(xsq.parents, 0) AS extra_issued_parents,
                       COALESCE(xsq.units, 0) AS extra_issued_units
                FROM job_stages js ${STAGE_XS_LATERAL}
                WHERE js.job_card_id = ANY($1)
                ORDER BY js.job_card_id, js.seq`, [inScope.map(jc => jc.id)])
    : await qq(`SELECT js.*,
                                   COALESCE(xsq.parents, 0) AS extra_issued_parents,
                                   COALESCE(xsq.units, 0) AS extra_issued_units
                            FROM job_stages js ${STAGE_XS_LATERAL} ORDER BY js.job_card_id, js.seq`);
  const byJc = {};
  for (const s of stages) (byJc[s.job_card_id] ||= []).push(s);
  // The board verdict, in the SAME vocabulary Print Planning and Planning
  // use. The view's own `board_pending` stays exactly as it was (exports and
  // the traveler still read it) — this is the richer, mix-aware answer that
  // knows the difference between "bought and coming" and "nobody ordered it",
  // and it moves on its own the moment procurement receives the board.
  // Only OPEN cards are worth the readiness pass: a closed job drew its board
  // long ago and would read covered anyway.
  const live = rows.filter(jc => jc.status !== 'closed' && jc.anchor_line_id != null && !hidden?.has(jc.id));
  const jcAnchorIds = [...new Set(live.map(jc => jc.anchor_line_id))];
  const jcAnchors = jcAnchorIds.length
    ? await qq('SELECT * FROM order_lines WHERE id = ANY($1)', [jcAnchorIds])
    : [];
  const jcAnchorById = new Map(jcAnchors.map(l => [l.id, l]));
  const jcRctx = await readyBatch(jcAnchors);
  const jcGates = new Map();
  for (const jc of live) {
    const line = jcAnchorById.get(jc.anchor_line_id);
    if (line) jcGates.set(jc.id, await ready(line, oo, jcRctx));
  }
  await stampBoardState(live, {
    lineIdOf: jc => jc.anchor_line_id,
    gangIdOf: jc => jc.gang_run_id,
    gatesOf: jc => jcGates.get(jc.id),
    qc: qq,
  });
  await stampPlateState(live, {
    jobCardIdOf: jc => jc.id,
    gangIdOf: jc => jc.gang_run_id,
    qc: qq,
  });
  const cards = inScope.map(jc => {
    const card = { ...jc, stages: withReceipts(jc, byJc[jc.id] || []).map(leanStage) };
    for (const k of JOB_CARD_LIST_DROPS) delete card[k];
    return card;
  });
  if (!scoped) return cards;
  // Every rung's count rides with either half, so the tab badges are right
  // before the history has ever been opened and stay right as cards close.
  // The live scope never loaded the closed cards, so it counts them — over
  // exactly JC_VIEW's inner joins, the only joins that can drop a card from the
  // register (job-cards-scope.test.js pins that) — and the finished part cards
  // with them: exactly what LIVE_JOB_CARD left out.
  const closedNotLoaded = scoped === 'live'
    ? Number((await qq(`SELECT COUNT(*)::int AS n
                        FROM job_cards jc
                        JOIN products p ON p.id = jc.product_id
                        JOIN materials bm ON bm.id = p.board_material_id
                        WHERE NOT (${LIVE_JOB_CARD})`))[0]?.n) || 0
    : 0;
  const counts = jobCardCounts(rows, closedNotLoaded);
  if (!idle) return { cards, counts };
  // Only ids of cards the live half shows (or would have): a card the live
  // scope never returns cannot be idle in it.
  const idleIds = rows.filter(jc => jobCardRung(jc) !== 'closed' && idle.has(jc.id)).map(jc => jc.id);
  return { cards, counts: { ...counts, idle: idleIds.length }, idle_ids: idleIds };
}

r.get('/job-cards', async (req, res, next) => {
  try {
    res.json(await jobCardRegister(req.query.scope, {}, { idle: idleModeOf(req.query) }));
  } catch (e) { next(e); }
});

// The plate warehouse's "Issue to job card" picker: `jc_number · product_name`
// for every card that is not closed. It used to read GET /job-cards — the whole
// register, ~1.6 MB with every stage, the readiness pass and board/plate stamping
// — once per warehouse open, for three fields off ~220 rows. ~25 KB here.
//
// WHICH cards appear is decided by JC_VIEW's inner joins alone (every other join
// there is LEFT onto a key or a one-row LATERAL), so these are those joins,
// verbatim. Split gang cards stay: plates still go out to one. A finished part
// card of a carton made in parts does not — its printing is done and its pieces
// are on the carton's pasting card (LIVE_JOB_CARD). Newest first, the register's
// own order once closed cards are gone. See job-cards-open-picker.test.js.
//
// Registered BEFORE /job-cards/:id — after it, 'open-picker' would be taken for
// a card id and the picker would silently come up empty.
export const JOB_CARD_PICKER_SQL = `
  SELECT jc.id, jc.jc_number, p.name AS product_name, jc.status
  FROM job_cards jc
  JOIN products p ON p.id = jc.product_id
  JOIN materials bm ON bm.id = p.board_material_id
  WHERE ${LIVE_JOB_CARD}
  ORDER BY jc.id DESC`;

r.get('/job-cards/open-picker', async (_req, res, next) => {
  try {
    res.json(await q(JOB_CARD_PICKER_SQL));
  } catch (e) { next(e); }
});

r.get('/job-cards/:id', async (req, res, next) => {
  try {
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    if (!jc) return res.status(404).json({ error: 'Not found' });
    jc.stages = await loadStages(jc);
    jc.issues = await q(`
      SELECT sm.qty, sm.created_at, sm.note, sm.material_id, b.batch_no, mt.name AS material_name, mt.unit
      FROM stock_movements sm
      LEFT JOIN stock_batches b ON b.id = sm.batch_id
      LEFT JOIN materials mt ON mt.id = sm.material_id
      WHERE sm.ref_type='job_card' AND sm.ref_id=$1 AND sm.type='consumption'
      ORDER BY sm.id`, [jc.id]);
    // Multi-board: board_mix/board_mix_phase/cut_layout — see attachBoardMix's
    // own comment for the issued→plan fallback and the cut-geometry contract.
    await attachBoardMix(jc);
    await attachTools(jc);
    await attachCartonParts(jc);
    // The card prints a red UNIT MISMATCH banner off this (JobCardSheet.jsx) —
    // the same judgement the gates above refuse by, so paper and server agree.
    jc.sheet_units = await cardSheetUnits(jc.id, q, one);
    res.json(jc);
  } catch (e) { next(e); }
});

// THE OVER-ISSUE ALARM for a job card's hand-typed sheets_issued
// (over-issue-gate.js). Three doors can retype it before cutting — the detail
// form below, Amend, and the Print Planning queue edit — and each is judged
// here against what Planning locked: a single job's own line, or a run card's
// members together (their parent_sheets_required already carry any override
// that was itself confirmed at the run's lock). A card split off a run after
// die cutting counts cartons in that column, not parent sheets, so it is never
// judged — and neither is a carton's PASTING CARD (is_assembly,
// carton-parts.js), which counts cartons there too: its pieces were cut on the
// part cards. Returns null inside the rule, throws the structured 409 until the
// planner answers, and records the answer when it comes.
async function judgeParentSheets({ jc, issuing, required = null, ack, action, qc, oc, user }) {
  if (jc.parent_job_card_id || jc.is_assembly || (!jc.order_line_id && !jc.gang_run_id)) return null;
  const plan = jc.order_line_id
    ? await oc('SELECT * FROM order_lines WHERE id=$1', [jc.order_line_id])
    : await oc(`SELECT SUM(parent_sheets_required)::int AS parent_sheets_required,
                       SUM(sheets_required)::int AS sheets_required
                  FROM order_lines WHERE gang_run_id=$1`, [jc.gang_run_id]);
  const need = required ?? plan?.parent_sheets_required ?? null;
  if (overIssueLevel({ required: need, issuing }).level === 'none') return null;
  const products = [];
  if (jc.order_line_id && plan) {
    const master = await oc('SELECT * FROM products WHERE id=$1', [plan.product_id]);
    if (master) {
      const eff = effectiveProduct(master, plan);
      const made = Math.ceil(netProduceQty(plan) / Math.max(1, eff.ups));
      const wastage = Math.max(0, (Number(plan.sheets_required) || 0) - made);
      const at = parents => sheetYield({ parents, cpp: jc.children_per_parent, ups: eff.ups, wastage });
      products.push({ name: eff.name, code: master.code, ordered: plan.qty,
        yield_required: at(need), yield_issuing: at(issuing) });
    }
  }
  const out = overIssueRefusal({
    required: need, issuing, ack,
    context: { where: 'job_card', ref: jc.jc_number, action, via: 'job_card',
      child_sheets: plan?.sheets_required ?? null, cpp: jc.children_per_parent, products },
  });
  if (out.acked) {
    await audit('job_card', jc.id, 'over_issue_confirmed',
      overIssueAuditText({ ref: jc.jc_number, judged: out.judged, action }), qc, user);
  }
  return out;
}

r.put('/job-cards/:id', canPlan, async (req, res, next) => {
  try {
    const { qty_planned, sheets_issued, machine_id } = req.body;
    await tx(async (qc, oc) => {
      const jc = await oc('SELECT * FROM job_cards WHERE id=$1', [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      if (jc.status === 'closed') throw Object.assign(new Error('Closed job cards cannot be edited'), { status: 409 });
      if (jc.finalised_at) throw Object.assign(new Error('This job card is finalised. Reopen it before editing the fields.'), { status: 409 });
      const started = await oc(`
        SELECT 1 FROM job_stages
        WHERE job_card_id=$1 AND status IN ('in_progress','partially_completed','hold','completed')
        LIMIT 1`, [jc.id]);
      if (started) throw Object.assign(new Error('This job card has started. Reverse/correct stages instead of editing the card.'), { status: 409 });

      const sets = [];
      const vals = [];
      const add = (sql, value) => { vals.push(value); sets.push(`${sql}=$${vals.length}`); };
      if (qty_planned !== undefined) {
        const n = Number(qty_planned);
        if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error('Planned quantity must be greater than zero'), { status: 400 });
        add('qty_planned', Math.round(n));
      }
      if (sheets_issued !== undefined) {
        const n = Number(sheets_issued);
        if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('Issued sheets cannot be negative'), { status: 400 });
        // Only a CHANGED figure is a decision — the form sends the field on every save.
        if (Math.round(n) !== jc.sheets_issued) {
          await judgeParentSheets({ jc, issuing: Math.round(n), ack: req.body.ack_over_issue,
            action: 'job card detail form saved', qc, oc, user: req.user.name });
        }
        add('sheets_issued', Math.round(n));
      }
      if (machine_id !== undefined) add('machine_id', machine_id || null);
      if (!sets.length) return;

      vals.push(jc.id);
      await qc(`UPDATE job_cards SET ${sets.join(', ')} WHERE id=$${vals.length}`, vals);
      const detail = [
        qty_planned !== undefined && Math.round(+qty_planned) !== jc.qty_planned ? `qty_planned: ${jc.qty_planned} → ${Math.round(+qty_planned)}` : null,
        sheets_issued !== undefined && Math.round(+sheets_issued) !== jc.sheets_issued ? `sheets_issued: ${jc.sheets_issued} → ${Math.round(+sheets_issued)}` : null,
        machine_id !== undefined && (machine_id || null) !== jc.machine_id ? `machine: ${jc.machine_id ?? '—'} → ${machine_id || '—'}` : null,
      ].filter(Boolean).join('; ');
      await audit('job_card', jc.id, 'detail_form_saved', detail || 'Job card detail form saved', qc, req.user.name);
    });
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    jc.stages = await loadStages(jc);
    jc.issues = await q(`
      SELECT sm.qty, sm.created_at, sm.note, sm.material_id, b.batch_no, mt.name AS material_name, mt.unit
      FROM stock_movements sm
      LEFT JOIN stock_batches b ON b.id = sm.batch_id
      LEFT JOIN materials mt ON mt.id = sm.material_id
      WHERE sm.ref_type='job_card' AND sm.ref_id=$1 AND sm.type='consumption'
      ORDER BY sm.id`, [jc.id]);
    // Same shape as the detail GET above. Without it the re-rendered card would
    // read board_mix as empty after a save and call a deliberately planned
    // second board an unplanned substitution — and, without carton_parts, drop
    // a carton-in-parts card's parts band until the next reload.
    await attachBoardMix(jc);
    await attachCartonParts(jc);
    res.json(jc);
  } catch (e) { next(e); }
});


// Finalise — the operator confirms the inherited data is correct and commits the
// editable fields. Requires artwork locked; the card becomes a read-only
// document and can be routed onward. Live join means specs still reflect masters.
r.post('/job-cards/:id/finalise', canPlan, async (req, res, next) => {
  try {
    let finalised = null;
    await tx(async (qc, oc) => {
      // A gang parent card has no single order line — its artwork is locked when
      // EVERY member carton is locked (MIN over the members = 1 only if all 1).
      const jc = await oc(`
        SELECT jc.id,jc.jc_number,jc.status,jc.finalised_at,jc.order_line_id,jc.gang_run_id,
               COALESCE(ol.artwork_locked,
                 (SELECT MIN(g.artwork_locked) FROM order_lines g WHERE g.gang_run_id = jc.gang_run_id)
               ) AS artwork_locked
        FROM job_cards jc LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
        WHERE jc.id=$1 FOR UPDATE OF jc`, [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      const block = finaliseBlock(jc);
      if (block) throw Object.assign(new Error(block), { status: 409 });
      // Re-measured on the live master: a size or board edited between mint and
      // finalise must not reach the floor on the old cut (CI-JC-0991 was
      // finalised 96 seconds after it was minted, on a guessed 1 cut).
      await assertCardSheetUnits(jc.id, qc, oc,
        'Re-lock the plan in Planning and create the card again, or correct the Product Master, before finalising.');
      await qc('UPDATE job_cards SET finalised_at=now() WHERE id=$1', [req.params.id]);
      await audit('job_card', +req.params.id, 'finalised', 'Job card finalised', qc, req.user.name);
      finalised = jc;
    });
    // Finalising raises NO Plate PR. It used to, in its own transaction after the
    // commit — but raising plates is a DECISION, not a consequence of finalising:
    // most cards reuse a plate set that already exists, so the automatic PR filled
    // the plate queue with paperwork nobody had asked for and buried the few that
    // were real. Plates are now asked for by hand, through the doors that already
    // existed: Artwork's POST /tools/push, or the Job Card's own Forward-to-Tooling
    // (POST /job-cards/:id/tooling-requirements). Neither changed.
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    jc.stages = await loadStages(jc);
    res.json(jc);
  } catch (e) { next(e); }
});

// Reopen — reverts finalisation so the editable fields can be corrected. Only
// while no stage has started and the card is not closed.
r.post('/job-cards/:id/reopen', canPlan, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const jc = await oc('SELECT status, finalised_at FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      const started = await oc(`
        SELECT 1 FROM job_stages WHERE job_card_id=$1 AND status IN ('in_progress','partially_completed','hold','completed') LIMIT 1`, [req.params.id]);
      const block = reopenBlock({ ...jc, started: !!started });
      if (block) throw Object.assign(new Error(block), { status: 409 });
      await qc('UPDATE job_cards SET finalised_at=NULL WHERE id=$1', [req.params.id]);
      await audit('job_card', +req.params.id, 'reopened', 'Job card reopened for editing', qc, req.user.name);
    });
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    jc.stages = await loadStages(jc);
    res.json(jc);
  } catch (e) { next(e); }
});

// "Ready to Run" — a supervisor's manual green. It writes NO gate: the
// checklist behind the dot keeps reporting the truth underneath, so a hard
// blocker stays listed and the flip is only ever the statement "this press run
// may start". It lives on the CARD because an operator runs a card — for a gang
// that is the parent serving several lines, and Planning's per-line light stays
// computed so a member's own readiness is never silently rewritten.
const canOverrideReady = requireRole('planner', 'production');
r.post('/job-cards/:id/ready-override', canOverrideReady, async (req, res, next) => {
  try {
    const on = !!req.body.on;
    const reason = String(req.body.reason || '').trim();
    // Turning it ON is the whole point of the audit trail — a green nobody can
    // explain is worse than an amber.
    if (on && !reason) return res.status(400).json({ error: 'A reason is required to mark a job ready to run' });
    await tx(async (qc, oc) => {
      const jc = await oc('SELECT id, jc_number, machine_id FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      await qc(`UPDATE job_cards
                   SET ready_override=$1, ready_override_by=$2,
                       ready_override_at=CASE WHEN $1=1 THEN now() END,
                       ready_override_reason=$3
                 WHERE id=$4`,
        [on ? 1 : 0, on ? req.user.name : null, on ? reason : null, jc.id]);
      await audit('job_card', jc.id, 'ready_override',
        on ? `Marked ready to run — ${reason}` : 'Ready-to-run override lifted', qc, req.user.name);
      // The press only learns it may start if its own login is told. A press's
      // crew comes through machine_operators, but those are employees and an
      // employee name has no bell — users.machine_ids is the mapping that says
      // which LOGIN sits at which press, the same one floorScope filters the
      // printing queue with. NULL there means "every press" (a planner, not an
      // operator), so containment deliberately leaves those users out.
      if (on && jc.machine_id) {
        const crew = await qc('SELECT id FROM users WHERE active=1 AND machine_ids @> $1::jsonb',
          [JSON.stringify([jc.machine_id])]);
        await notify(crew.map(u => u.id), {
          kind: 'ready_override',
          title: `${jc.jc_number} is marked ready to run`,
          body: `${req.user.name}: ${reason}`,
          link: '/print-planning',
          refTable: 'job_cards', refId: jc.id,
        }, qc);
      }
    });
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    jc.stages = await loadStages(jc);
    res.json(jc);
  } catch (e) { next(e); }
});

// ── Amend — change job qty / sheets AFTER finalise (even mid-production), with
// a mandatory reason and a before→after audit trail. Order qty flows back to
// the sales line and the plan figures (sheets_required / parent_sheets_required)
// are re-derived with the same math the plan lock used, so Planning, Pendency,
// board demand and the stations all pick the new numbers up live.
// Rules:
//   • order_qty: plain/child cards only (a gang parent has no single line);
//     floor = qty already dispatched. Never a carton made in parts: its
//     pasting card and its part cards follow the carton, changed in Orders.
//   • sheets_issued: only while the CUTTING stage is still pending — board is
//     consumed at cutting start, so later corrections belong to the cutting
//     Adjust flow (which trues the board ledger up).
//   • qty_planned: any time before the job closes.
//   • When order_qty changes, qty_planned and (pre-cutting) sheets_issued
//     auto-follow the re-derived plan unless explicitly provided.
r.post('/job-cards/:id/amend', canPlan, async (req, res, next) => {
  try {
    const { order_qty, qty_planned, sheets_issued, reason } = req.body;
    if (!String(reason || '').trim()) {
      throw Object.assign(new Error('An amendment needs a reason — it goes on the audit trail'), { status: 400 });
    }
    await tx(async (qc, oc) => {
      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      if (jc.status === 'closed' || jc.status === 'split') {
        throw Object.assign(new Error('This job card is closed — amend the figures on the follow-up card instead'), { status: 409 });
      }
      const cutting = await oc(
        `SELECT status FROM job_stages WHERE job_card_id=$1 AND stage='cutting' ORDER BY seq LIMIT 1`, [jc.id]);
      const cuttingPending = !cutting || cutting.status === 'pending';
      const changes = [];

      // 1) Order quantity → sales line + re-derived plan figures.
      let derived = null;
      if (order_qty !== undefined && order_qty !== null && order_qty !== '') {
        if (!jc.order_line_id) {
          throw Object.assign(new Error('A gang parent has no single order line — amend each carton from Planning'), { status: 409 });
        }
        // A carton made in parts (carton-parts.js): a pasting card's line IS the
        // carton, and a part line's qty is the carton's times its pieces per
        // carton. Re-deriving either here would put the carton back on its own
        // board (contract C2) and board sheets in a cartons column — so the
        // quantity changes only with the carton, in Orders.
        const partOf = (await oc('SELECT part_of_line_id FROM order_lines WHERE id=$1', [jc.order_line_id]))?.part_of_line_id;
        if (jc.is_assembly || partOf) {
          throw Object.assign(new Error(`${jc.jc_number} ${jc.is_assembly ? 'pastes a carton made in parts' : 'is one part of a carton made in parts'} — `
            + 'its quantity follows the carton: change the carton in Orders → Edit'), { status: 409 });
        }
        const nq = Math.round(+order_qty);
        if (!Number.isFinite(nq) || nq <= 0) throw Object.assign(new Error('Order quantity must be greater than zero'), { status: 400 });
        const line = await oc('SELECT * FROM order_lines WHERE id=$1 FOR UPDATE', [jc.order_line_id]);
        if (nq < line.dispatched_qty) {
          throw Object.assign(new Error(`Quantity cannot go below the ${line.dispatched_qty} already dispatched`), { status: 400 });
        }
        if (nq !== line.qty) {
          await qc('UPDATE order_lines SET qty=$1 WHERE id=$2', [nq, line.id]);
          changes.push(`order qty: ${line.qty} → ${nq}`);
          line.qty = nq;
          // Re-derive the locked plan with the same math the plan lock used —
          // effective spec (override wins), saved wastage, effective board.
          if (line.sheets_required != null) {
            const product = await oc('SELECT * FROM products WHERE id=$1', [line.product_id]);
            const override = line.spec_override
              ? (typeof line.spec_override === 'string' ? JSON.parse(line.spec_override) : line.spec_override)
              : {};
            const eff = { ...product, ...override };
            const board = await oc('SELECT * FROM materials WHERE id=$1', [eff.board_material_id || product.board_material_id]);
            const sheets = sheetsRequired(eff, netProduceQty(line), line.wastage_sheets);
            // cuttingParent, like readiness() and reDeriveMemberSheets: an
            // amendment lands at any stage short of closed, with no planner to
            // send anywhere, so it cannot refuse — but it rewrites
            // parent_sheets_required, and that figure must be measured on the
            // same sheet as the children_per_parent already stamped on the card.
            // Sized or refused — an amendment must not re-derive a 1:1 plan
            // off a master that has lost a size (CI-JC-0991).
            const fit = sizedFit(cuttingParent(eff, board), eff, eff.code || eff.name, 'amend this job');
            const parentSheets = parentSheetsRequired(sheets, fit.count);
            await qc('UPDATE order_lines SET sheets_required=$1, parent_sheets_required=$2 WHERE id=$3',
              [sheets, parentSheets, line.id]);
            changes.push(`plan re-derived: ${sheets} child / ${parentSheets} parent sheets`);
            derived = { sheets, parentSheets, net: netProduceQty(line) };
            // Same invariant as plan-save: a mix row's ups/covers are frozen
            // against the cut plan that produced them, and this UPDATE just
            // replaced it. An amendment can land at ANY stage short of closed
            // — even mid-production — but clearMixPlan only ever touches
            // phase='plan' rows, so a job already past Cutting Start (whose
            // phase='issued' rows are the real record of board that left the
            // warehouse) is untouched; only a stale planning-time mix clears.
            await clearMixPlan(line.id, qc, req.user.name,
              `job card amended (order qty → ${nq}) — ${String(reason).trim()}`);
          }
          await audit('order_line', line.id, 'qty_amended',
            `${changes.join('; ')} — ${String(reason).trim()}`.slice(0, 500), qc, req.user.name);
        }
      }

      // 2) Job card figures — explicit values win over the auto-follow.
      const nextQtyPlanned = qty_planned !== undefined && qty_planned !== null && qty_planned !== ''
        ? Math.round(+qty_planned)
        : (derived && !jc.gang_run_id ? derived.net : undefined);
      // A pasting card never follows: its sheets_issued counts CARTONS, and it has
      // no cutting stage, so cuttingPending alone would always let board sheets in.
      const nextSheets = sheets_issued !== undefined && sheets_issued !== null && sheets_issued !== ''
        ? Math.round(+sheets_issued)
        : (derived && cuttingPending && !jc.gang_run_id && !jc.is_assembly ? derived.parentSheets : undefined);
      const jcChanges = [];
      if (nextQtyPlanned !== undefined) {
        if (!Number.isFinite(nextQtyPlanned) || nextQtyPlanned <= 0) throw Object.assign(new Error('Planned quantity must be greater than zero'), { status: 400 });
        if (nextQtyPlanned !== jc.qty_planned) jcChanges.push(['qty_planned', jc.qty_planned, nextQtyPlanned]);
      }
      if (nextSheets !== undefined) {
        if (!Number.isFinite(nextSheets) || nextSheets < 0) throw Object.assign(new Error('Issued sheets cannot be negative'), { status: 400 });
        if (nextSheets !== jc.sheets_issued) {
          if (!cuttingPending) {
            throw Object.assign(new Error('Cutting has already started/completed — the board is consumed. Use Adjust on the cutting stage instead.'), { status: 409 });
          }
          // Judged against the plan this very amendment may just have re-derived
          // (a new order qty). An auto-followed figure IS that plan, so only a
          // hand-typed one can ever raise the alarm.
          await judgeParentSheets({ jc, issuing: nextSheets, required: derived?.parentSheets ?? null,
            ack: req.body.ack_over_issue, action: 'job card amended', qc, oc, user: req.user.name });
          jcChanges.push(['sheets_issued', jc.sheets_issued, nextSheets]);
        }
      }
      if (jcChanges.length) {
        const sets = jcChanges.map(([f], i) => `${f}=$${i + 1}`).join(', ');
        await qc(`UPDATE job_cards SET ${sets} WHERE id=$${jcChanges.length + 1}`,
          [...jcChanges.map(([, , v]) => v), jc.id]);
        changes.push(...jcChanges.map(([f, a, b]) => `${f}: ${a} → ${b}`));
      }

      if (!changes.length) {
        throw Object.assign(new Error('Nothing changed — the amendment matches the current figures'), { status: 400 });
      }
      await audit('job_card', jc.id, 'amended',
        `${changes.join('; ')} — ${String(reason).trim()}`.slice(0, 500), qc, req.user.name);
    });
    const jc = await one(`${JC_VIEW} WHERE jc.id=$1`, [req.params.id]);
    jc.stages = await loadStages(jc);
    res.json(jc);
  } catch (e) { next(e); }
});

// Create a job card from a ready order line. The gate runs for EVERY call.
r.post('/order-lines/:id/job-card', canPlan, async (req, res, next) => {
  try {
    const jcId = await tx(async (qc, oc) => {
      return createJobCardForLine(req.params.id, qc, oc, req.user.name);
    });
    res.json(await one(`${JC_VIEW} WHERE jc.id=$1`, [jcId]));
  } catch (e) { next(e); }
});

// Board issue — confirm the planned mix, or override it because the pile does
// not match the paper. Writes the phase='issued' rows that stage start consumes.
// Confirming with no edits copies the plan across verbatim; any change requires
// a reason and lands on the timeline as a deviation.
r.post('/job-cards/:id/board-issue', canRun, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      // FOR UPDATE, matching /job-stages/:id/start one route below: without it,
      // two concurrent POSTs for the same job card (a double-click, two open
      // tabs) can each pass the "not started" check, each DELETE-then-INSERT
      // job_board_mix, and land duplicate issued rows — which stage start
      // would then consume twice over. job_cards.order_line_id is UNIQUE, so
      // locking this one row serialises both requests onto the same mix.
      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      if (!jc.order_line_id && !jc.gang_run_id) {
        throw Object.assign(new Error('This job card is anchored to neither a sales order nor a run'), { status: 409 });
      }
      // A RUN card (gang or combined run — order_line_id NULL) is first-class
      // here now: its mix is stored SPLIT ACROSS THE MEMBERS (gang-mix.js),
      // read back as the run-level rows the planner typed, confirmed or
      // overridden at run level, and written back through the same split.
      // This route used to refuse run cards outright — that was true only as
      // long as Planning refused them a mix.
      const memberIds = jc.order_line_id ? null
        : (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jc.gang_run_id])).map(x => x.id);

      // Guard what this route actually protects: board leaving the warehouse,
      // not "some stage is in progress". Inline production is first-class here
      // — any station may be started at any time (see the same rule enforced
      // the other way at /job-stages/:id/start, below) — so a mixed job with
      // printing already running ahead of cutting is completely ordinary, and
      // board is consumed only once, at the first (cutting) stage. The old
      // `status <> 'pending'` check matched ANY stage, so that ordinary case
      // made this route permanently refuse "already started" while stage
      // start permanently refused "board mix never confirmed" — a dead end
      // with no way out. Same NOT EXISTS on stock_movements that JC_VIEW's
      // board_pending already runs, so a re-issue is refused only once board
      // has actually gone out, which is the one thing the "use the cutting
      // variance path instead" message is actually true of.
      const consumed = await oc(
        `SELECT 1 AS x FROM stock_movements sm
          WHERE sm.ref_type='job_card' AND sm.ref_id=$1 AND sm.type='consumption' LIMIT 1`,
        [jc.id]);
      if (consumed) throw Object.assign(
        new Error('Board has already been issued and consumed for this job — use the cutting variance path'), { status: 409 });

      let memberPlan = null;   // run cards only: [{ id, rows }] per member
      let plan;
      if (memberIds) {
        memberPlan = [];
        for (const id of memberIds) memberPlan.push({ id, rows: await mixFor(id, 'plan', qc) });
        plan = runMixFromMembers(memberPlan.flatMap(m => m.rows));
      } else {
        plan = await mixFor(jc.order_line_id, 'plan', qc);
      }
      if (!plan.length) throw Object.assign(
        new Error('This job has no board mix — it issues its planned board'), { status: 409 });

      // BoardIssue.jsx only ever edits two fields of a row Planning already
      // produced — `sheets` and `stock_batch_id` — at the plan's own length and
      // order (client/src/components/BoardIssue.jsx: issueRows is seeded as a
      // 1:1 map of the plan, never reordered or given new rows). Trust nothing
      // else the client sends: material_id, ups, role (and covers, derived
      // below) always come from the matching PLAN row by position, never the
      // request body. Without this, a client bug or a crafted request could
      // name any material at all — including one never in this line's mix —
      // or ship a non-numeric sheets count that sails straight past
      // `CHECK (sheets > 0)`: Postgres orders NaN above every other double, so
      // 'NaN'::double precision > 0 is TRUE. consumeFifo(materialId, NaN, …)
      // then never satisfies `remaining <= 0`, and the loop walks every
      // available batch of that material setting qty = NaN before exiting with
      // no error — silent, total corruption of that material's stock ledger.
      // Same Number.isFinite guard orders.js's plan-save already runs, named
      // there by exactly this trap.
      const sent = Array.isArray(req.body.rows) ? req.body.rows : null;
      if (sent && sent.length !== plan.length) throw Object.assign(
        new Error('The issued boards no longer match the plan — reopen the start dialog'), { status: 409 });

      // plannedUps recovered algebraically from any plan row (covers = sheets
      // × ups ÷ plannedUps for every row, planned or substitute alike) rather
      // than assumed to be the role='planned' row's own ups — a mix the
      // planner built entirely from substitutes, with the planned-board row
      // itself removed, would otherwise leave no row to read it from.
      // A RUN's re-added rows carry no covers at all (runMixFromMembers
      // deliberately does not sum them), so the recovery below would divide
      // by a missing figure and the run path skips it outright. Its issued
      // member rows store covers = sheets below — exact for every gang and
      // every merge without chosen cuts, and merely uncorrected bookkeeping
      // for a chosen-cut merge, whose issued covers nothing reads at run
      // level (completion aggregates sheets and ups; the release gate reads
      // the PLAN rows, which do carry real covers).
      const anchor = plan[0];
      const plannedUps = memberIds ? null : anchor.ups * Number(anchor.sheets) / Number(anchor.covers);

      const rows = [];
      for (let i = 0; i < plan.length; i++) {
        const planRow = plan[i];
        const s = sent?.[i];
        const sheets = Number(sent ? s?.sheets : planRow.sheets);
        if (!Number.isFinite(sheets) || !(sheets > 0)) throw Object.assign(
          new Error(`Enter a sheet count for ${planRow.board_name}`), { status: 400 });

        // A named lot must belong to the board it is named against — same
        // guard orders.js's plan-save runs at plan-save time. material_id is
        // the server-trusted value from the plan row, never the client's.
        const rawBatch = sent ? s?.stock_batch_id : planRow.stock_batch_id;
        let stockBatchId = null;
        if (rawBatch) {
          stockBatchId = +rawBatch;
          const b = await oc('SELECT id FROM stock_batches WHERE id=$1 AND material_id=$2',
            [stockBatchId, planRow.material_id]);
          if (!b) throw Object.assign(
            new Error(`That lot does not belong to ${planRow.board_name} — pick a lot of this board, or leave it blank for FIFO`),
            { status: 409 });
        }

        rows.push({
          material_id: planRow.material_id,
          stock_batch_id: stockBatchId,
          sheets,
          ups: planRow.ups,
          // Run rows price themselves: covers === sheets (see plannedUps above).
          covers: memberIds ? sheets : rowCovers({ sheets, ups: planRow.ups, plannedUps }),
          role: planRow.role,
          reason: planRow.reason,
        });
      }

      const changed = !sent ? false : rows.some((r, i) =>
        Number(r.sheets) !== Number(plan[i].sheets) || (r.stock_batch_id ?? null) !== (plan[i].stock_batch_id ?? null));
      const reason = String(req.body.reason || '').trim();
      if (changed && !reason) throw Object.assign(
        new Error('Say why the issued board differs from the plan'), { status: 400 });

      if (memberIds) {
        // The issued rows are stored the way the plan rows already are: split
        // across the members (gang-mix.js). Targets are each member's share of
        // the PHYSICAL issue — confirmed unchanged (the common case) they are
        // exactly the members' own plan totals and the waterfall reproduces
        // the plan split verbatim; overridden, the shares scale by largest
        // remainder so the operator's total is never rounded away. An
        // override deliberately need NOT balance the plan — reality is not
        // obliged to match it — so per-member "requirements" here are shares
        // of what actually left the shelf, not the planning figures.
        const shares = memberPlan.map(mp => ({ id: mp.id, plan: mp.rows.reduce((s, x) => s + Number(x.sheets), 0) }));
        const planTotal = shares.reduce((s, x) => s + x.plan, 0);
        const issuedTotal = rows.reduce((s, x) => s + Number(x.sheets), 0);
        let targets;
        // A MERGE run planned with chosen cuts stores FRACTIONAL member
        // sheets (the covers-space split, gang-mix.js) — the integer
        // waterfall below Math.rounds each target and demands the rounded
        // totals match, so 12.5 + 12.5 against a 25-sheet pile would throw
        // on the plain confirm. Such shares take the largest-remainder
        // branch, which integerises them summing to exactly the issued
        // total; integer shares (every gang, and every merge without chosen
        // cuts) keep the fast path byte-identical.
        if (issuedTotal === planTotal && shares.every(x => Number.isInteger(x.plan))) {
          targets = shares.map(x => ({ id: x.id, required: x.plan }));
        } else {
          const raw = shares.map(x => x.plan * issuedTotal / planTotal);
          const floors = raw.map(Math.floor);
          // Snapped to the integer: fractional merge shares leave float dust
          // (Σ 12.499…8 + 12.5 ≈ 25 ± 4e-15) and a raw `rem` of 1.000…004
          // would hand out TWO increments — one real, one for the dust — and
          // desync the targets from the pool the waterfall rounds. Identity
          // for the integer shares every gang has always sent.
          let rem = Math.round(issuedTotal - floors.reduce((s, v) => s + v, 0));
          for (const [, i] of raw.map((v, i) => [v - floors[i], i]).sort((a, b) => b[0] - a[0])) {
            if (rem <= 0) break;
            floors[i] += 1; rem -= 1;
          }
          targets = shares.map((x, i) => ({ id: x.id, required: floors[i] }));
        }
        const split = splitMixAcrossMembers({ members: targets, rows });
        for (const id of memberIds) {
          await qc(`DELETE FROM job_board_mix WHERE order_line_id=$1 AND phase='issued'`, [id]);
        }
        for (const share of split) {
          for (const x of share.rows) {
            await qc(
              `INSERT INTO job_board_mix
                 (order_line_id, material_id, stock_batch_id, sheets, ups, covers, role, phase, reason, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'issued',$8,$9)`,
              [share.member_id, x.material_id, x.stock_batch_id ?? null, x.sheets, x.ups, x.sheets,
               x.role, changed ? reason : (x.reason ?? null), req.user.name]);
          }
        }
      } else {
        await qc(`DELETE FROM job_board_mix WHERE order_line_id=$1 AND phase='issued'`,
          [jc.order_line_id]);
        for (const r of rows) {
          await qc(
            `INSERT INTO job_board_mix
               (order_line_id, material_id, stock_batch_id, sheets, ups, covers, role, phase, reason, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'issued',$8,$9)`,
            [jc.order_line_id, r.material_id, r.stock_batch_id ?? null, r.sheets, r.ups, r.covers,
             r.role, changed ? reason : (r.reason ?? null), req.user.name]);
        }
      }
      // Make the shortfall legible. An override need not balance — reality is
      // not obliged to match the plan — but "2 boards issued" hides the fact
      // that the job went out 300 sheets light. Say the number.
      // Run-level plan rows carry no covers (covers === sheets there — see
      // plannedUps above), so the fallback keeps the audit's gap honest.
      const covered = rows.reduce((s, r) => s + Number(r.covers ?? r.sheets ?? 0), 0);
      const planned = plan.reduce((s, r) => s + Number(r.covers ?? r.sheets ?? 0), 0);
      const gap = Math.round(planned - covered);
      await audit('job_card', jc.id, changed ? 'board_issue_override' : 'board_issue_confirm',
        changed
          ? `issued differs from plan — ${reason}`
            + (gap ? ` (${gap > 0 ? `${gap} short of` : `${-gap} over`} the planned coverage)` : ' (coverage unchanged)')
          : `issued as planned (${rows.length} board${rows.length === 1 ? '' : 's'})`,
        qc, req.user.name);
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Start a stage. First stage consumes board stock in the same transaction.
r.post('/job-stages/:id/start', canRun, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status !== 'pending') throw Object.assign(new Error('Stage already started'), { status: 409 });

      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [st.job_card_id]);

      // How many SEALED PACKETS the storeman actually broke to fill this issue,
      // per board — the one number that turns loose stock from a guess into a
      // count (see 0033_stock_batch_loose_sheets.sql). Optional in every sense:
      // absent, junk or a board not named all fall back to the packets the
      // picking rule implies, which is what the panel already showed him, so a
      // client that never sends this starts a stage exactly as it always did.
      //
      // Rejected rather than clamped when negative or non-finite: unlike a
      // sheet count this figure never reaches consumeFifo's loop, so a bad
      // value can only make loose wrong, never corrupt qty — and falling back
      // to the implied rule is a better answer than believing nonsense.
      const openedBy = req.body?.packets_opened;
      const packetsOpened = mid => {
        const v = openedBy && typeof openedBy === 'object' ? Number(openedBy[mid]) : NaN;
        return Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
      };

      // Stations run inline: a job is often printed, coated and finished in one
      // pass, so ANY station may be started at any time — the Start button no
      // longer waits for the previous stage to finish, and several stages may run
      // at once. Upstream ordering is enforced at completion instead: a stage
      // cannot be completed until the stage before it is completed (see below).
      const prev = await previousStage(oc, st);

      // Two-parallel-workflow rule: printing can only begin once the job has
      // been assigned a press in Print Planning (Cutting done + Print Planning done).
      if (st.stage === 'printing' && !jc.machine_id)
        throw Object.assign(new Error('Assign this job to a press in Print Planning before printing can start'), { status: 409 });

      // Shade-card printing gate — ONE rule, the same one the readiness light
      // and the shade module use: the customer has approved and the approval is
      // still in date. The old product -> customer -> card requirement ladder is
      // gone with the twelve-status model, so every approval block here is hard.
      // A product with no card registered is not gated at all.
      //
      // The one soft path that remains is an artwork/output code MISMATCH, which
      // a supervisor acknowledges rather than being blocked by. Only 5 of 1594
      // products carry an output code, so a hard gate on it would refuse nearly
      // every job in the plant; what it catches is a master edited after the
      // customer signed.
      if (st.stage === 'printing') {
        const card = await oc(`
          SELECT sc.*, p.party_artwork_code AS product_artwork_code,
                 p.output_number AS product_output_number
          FROM shade_cards sc
          JOIN products p ON p.id = sc.product_id
          WHERE sc.product_id=$1 AND sc.active=1
          ORDER BY sc.id DESC LIMIT 1`, [jc.product_id]);
        if (card) {
          const gate = printingEligibility(card);
          const match = codeMatch(card, {
            party_artwork_code: card.product_artwork_code,
            output_number: card.product_output_number,
          });
          // Both shade problems now take the SAME soft path: the press is told,
          // loudly and by name, and the supervisor decides. A colour standard
          // that lapsed yesterday does not make today's run wrong, and refusing
          // the start does not renew the card — it only stops the plant while
          // the customer is chased, and the acknowledgement is the record that
          // says who chose to run it. Blocking here also silently blocked the
          // 36 undatable cards nobody can repair. What is NOT softened: nothing
          // is auto-approved, and every override is audited against the card.
          const alarms = [];
          if (!gate.eligible) alarms.push({ why: 'not_eligible', text: gate.reason });
          if (!match.ok) {
            alarms.push({
              why: 'code_mismatch',
              text: `Shade card ${card.sc_number} does not match the product master — ${
                match.mismatches.map(m => `${m.field}: card ${m.card} vs master ${m.order}`).join('; ')}`,
            });
          }
          if (alarms.length) {
            if (!req.body.ack_shade) {
              const e = new Error(alarms.map(a => a.text).join(' · '));
              e.status = 409;
              e.body = {
                code: 'SHADE_CARD_NOT_ELIGIBLE',
                shade: { id: card.id, sc_number: card.sc_number, status: card.status,
                         mismatches: match.mismatches, reason: e.message, soft: true },
              };
              throw e;
            }
            await audit('shade_card', card.id, 'ack_shade_alarm',
              `${card.sc_number}: printing started on ${jc.jc_number} despite — ${
                alarms.map(a => a.text).join(' · ')} — acknowledged`,
              qc, req.user.name);
          }
        }
      }

      // Line clearance — every working station (cutting → pasting) must confirm
      // the checklist before the run starts. Accepts ["item", …] or
      // [{label, ok}, …]; every item must be ticked. QC is exempt.
      let clearance = null;
      if (st.stage !== 'qc') {
        const raw = Array.isArray(req.body.line_clearance) ? req.body.line_clearance : [];
        const items = raw.map(it => (typeof it === 'string' ? { label: it, ok: true } : { label: String(it?.label || ''), ok: !!it?.ok }))
          .filter(it => it.label);
        if (!items.length || items.some(it => !it.ok))
          throw Object.assign(new Error('Line clearance incomplete — confirm every checklist point before starting'), { status: 409 });
        clearance = JSON.stringify({ items: items.map(it => it.label), by: req.body.operator || req.user.name, at: new Date().toISOString() });
      }

      let qtyIn;
      if (!prev && (jc.parent_job_card_id || jc.is_assembly)) {
        // Split gang child (post die-cut): the board was already issued to and
        // consumed by the gang PARENT at cutting. This card's first stage
        // (sorting) receives the die-cut CARTONS — it must NOT re-consume board.
        // Input = its planned carton count; any shortfall against what actually
        // arrives is flagged at completion via the Sort & Paste waste gate, never
        // hard-blocking the start.
        // A carton's PASTING CARD is the same shape: its pieces were cut, printed
        // and die-cut on the part cards (carton-parts.js).
        qtyIn = jc.qty_planned ?? jc.sheets_issued;
      } else if (!prev) {
        // THE STORE ISSUE. Board leaves the warehouse at this start, so the card
        // is judged once more against the live master and board: the cut count,
        // the parent sheets against the print sheets (anything past the
        // over-issue alarm's 15% needs that alarm answered, or an issued
        // extra-sheet request), and the area cross-check. CI-JC-0991 drew
        // 2,725 parent sheets here for a job that needed 1,363.
        await assertCardSheetUnits(jc.id, qc, oc,
          'DO NOT CUT — call Planning: the plan must be re-locked before any board is issued.');
        qtyIn = jc.sheets_issued;
        // Issue the line's EFFECTIVE board — a warehouse pick made in the
        // planning engine (spec_override) must be what cutting consumes. A
        // gang/combined-run parent carries no order line of its own, so the
        // override is read through the run's anchor member as well — the same
        // one rule JC_VIEW and the extra-sheet flow resolve it by, rather than
        // a second query hidden behind a JS branch.
        const eff = await oc(`
          SELECT COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int,
                          p.board_material_id) AS board_material_id
          FROM job_cards jc
          JOIN products p ON p.id = jc.product_id
          LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
          ${GANG_ANCHOR_LINE}
          WHERE jc.id=$1`, [jc.id]);
        // Multi-board: a job may be fed by several boards of the same grade. The
        // ISSUED rows are the truth — Planning writes 'plan' rows, this stage's
        // confirm/override step writes 'issued' ones. With no rows at all this
        // is the single call it always was, unchanged.
        //
        // A RUN card (gang/merge parent — order_line_id NULL) stores its rows
        // split across the members (gang-mix.js); they are read back through
        // the run's lines and re-added per board, so one pile is consumed as
        // one pile however many sales orders share it.
        const runLineIds = !jc.order_line_id && jc.gang_run_id
          ? (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jc.gang_run_id])).map(x => x.id)
          : null;
        let issued = [];
        if (jc.order_line_id) issued = await mixFor(jc.order_line_id, 'issued', qc);
        else if (runLineIds) {
          const flat = [];
          for (const id of runLineIds) flat.push(...await mixFor(id, 'issued', qc));
          issued = runMixFromMembers(flat);
        }
        if (issued.length) {
          for (const r of issued) {
            // A named lot (Task 8b) actually draws from that lot first — not
            // just a note about it — so a planner can deliberately clear
            // ageing stock. consumeFifo re-checks the batch against THIS
            // material itself and falls through to FIFO on its own if the lot
            // is gone, empty, or names a different material — nothing here
            // (or upstream in orders.js's plan-save) cross-validates that a
            // row's stock_batch_id actually belongs to its own material_id,
            // so this is trusted at the point of consumption, not assumed.
            await assertFreeToIssue(r.material_id, r.sheets,
              { orderLineId: jc.order_line_id, gangRunId: jc.gang_run_id }, qc, oc);
            await consumeFifo(r.material_id, r.sheets, 'job_card', jc.id,
              `Issue to ${jc.jc_number} — ${r.board_name}${r.stock_batch_id ? ` (lot ${r.stock_batch_id})` : ''}`,
              qc, oc, r.stock_batch_id, { packetsOpened: packetsOpened(r.material_id) });
          }
          // The board has physically left the warehouse. Releasing instead of
          // consuming here would return the sheets to `free` and every later job
          // would read stock that no longer exists. A run's mirrored holds live
          // on its members (the plan rows do), so each member converts its own.
          const holdOwners = runLineIds ?? [jc.order_line_id];
          for (const id of holdOwners) await consumeMixHolds(id, qc);
          const drawnMaterials = [...new Set(issued.map(x => x.material_id))];
          for (const mid of drawnMaterials)
            await consumeCoverHolds(holdOwners, mid, qc);
          // EVERY stock hold this job has on a board it just drew retires with
          // the draw — the engine's freeze, a planner's hand-placed commit, or
          // a row written by a path that has not been invented yet. The two
          // calls above are narrower (a mix hold on a board this draw did not
          // touch; a cover hold), so they still earn their keep; this one is
          // the backstop that means a hold can never outlive its own board.
          // Boards this job froze but did NOT draw go back to the shelf — a
          // board-issue override can substitute one mid-start.
          await consumeDrawnHolds(holdOwners, drawnMaterials, qc);
          await releaseUndrawnPlanLockHolds(holdOwners, drawnMaterials, qc, req.user.name);
          // qty_in is the PARENT sheets that actually went on the machine, which
          // is the sum of the mix, not the planned-board figure on the card.
          qtyIn = issued.reduce((s, r) => s + Number(r.sheets || 0), 0);
          await audit('job_card', jc.id, 'board_mix_issued',
            issued.map(r => `${Math.round(r.sheets)} × ${r.board_name}`).join('; ').slice(0, 500),
            qc, req.user.name);
        } else {
          // A line planned across several boards must NEVER quietly draw its
          // whole requirement from the single planned board — that is the
          // exact physical misconsumption this feature exists to prevent,
          // and doing it silently would be worse than not having the
          // feature at all. The only way `issued` is empty here for a line
          // that DOES carry a phase='plan' mix is that board-issue was never
          // (successfully) confirmed before Start — an abandoned dialog, a
          // failed retry, or a client that skipped it. Refuse rather than
          // guess; there is no legitimate path where this should proceed.
          //
          // Folding board-issue into this same request would close the gap
          // structurally and remove the two-request window entirely — but
          // this route is what the whole plant uses to start every stage of
          // every job, and reshaping its transaction boundary to serve one
          // feature is a bigger blast radius than the bug warrants. A loud
          // refusal buys the same safety without that risk. This two-request
          // shape is a considered trade-off, not an oversight.
          let plan = [];
          if (jc.order_line_id) plan = await mixFor(jc.order_line_id, 'plan', qc);
          else if (runLineIds) {
            for (const id of runLineIds) plan.push(...await mixFor(id, 'plan', qc));
          }
          if (plan.length) throw Object.assign(
            new Error('This job has a board mix that was never confirmed — reopen the start dialog to confirm the board issue'),
            { status: 409 });
          await assertFreeToIssue(eff.board_material_id, jc.sheets_issued,
            { orderLineId: jc.order_line_id, gangRunId: jc.gang_run_id }, qc, oc);
          await consumeFifo(eff.board_material_id, jc.sheets_issued, 'job_card', jc.id, `Issue to ${jc.jc_number}`,
            qc, oc, null, { packetsOpened: packetsOpened(eff.board_material_id) });
          // Cover holds ride along with the draw — a gang parent card carries
          // no order_line_id, so its members' holds are found via the run.
          const holdLines = jc.order_line_id
            ? [jc.order_line_id]
            : jc.gang_run_id
              ? (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1', [jc.gang_run_id])).map(x => x.id)
              : [];
          await consumeCoverHolds(holdLines, eff.board_material_id, qc);
          // Same retirement as the mix branch above, and this is the path most
          // jobs take: a hold exists on plenty of lines with NO mix at all.
          await consumeDrawnHolds(holdLines, [eff.board_material_id], qc);
          await releaseUndrawnPlanLockHolds(holdLines, [eff.board_material_id], qc, req.user.name);
        }
      } else if (prev.status === 'completed') {
        const ups = (await oc('SELECT ups FROM products WHERE id=$1', [jc.product_id])).ups;
        qtyIn = prev.unit === 'sheets' && st.unit === 'cartons' ? prev.qty_out * ups : prev.qty_out;
      } else {
        // Started ahead of an unfinished upstream stage (inline production). The
        // received quantity is unknown until that stage finishes, so it is left
        // blank now and resolved from the previous stage's output at completion.
        qtyIn = null;
      }

      let machineId = req.body.machine_id ?? null;
      if (machineId) {
        const m = await oc('SELECT * FROM machines WHERE id=$1', [machineId]);
        if (!m || m.type !== st.stage) machineId = null; // only accept a machine of this section
      }
      // Printing inherits the press assigned in Print Planning by default, so
      // machine utilisation is attributed even without re-picking the machine.
      if (!machineId && st.stage === 'printing' && jc.machine_id) machineId = jc.machine_id;
      // Starting on another press is allowed — a press breaks down, the load
      // shifts — but Print Planning still shows the old one, so say so on the
      // timeline rather than letting the board and the floor drift apart.
      if (pressOverride(st.stage, jc.machine_id, machineId)) {
        const planned = await oc('SELECT name FROM machines WHERE id=$1', [jc.machine_id]);
        const actual = await oc('SELECT name FROM machines WHERE id=$1', [machineId]);
        await audit('job_stage', st.id, 'press_override',
          `Started on ${actual?.name || machineId} — Print Planning assigned ${planned?.name || jc.machine_id}`,
          qc, req.user.name);
      }
      if (st.stage === 'printing') {
        // Plates INFORM a start, they never refuse one. The warehouse says what
        // it knows and the record says what was short; the man at the press
        // decides. Whatever IS matched still gets issued — a start that goes
        // ahead with plates missing does not lose the plates it did have.
        const plates = await plateReadinessForPrinting(qc, jc.id);
        if (!plates.is_ready && plates.required) {
          await audit('job_stage', st.id, 'plates_short_at_start',
            `${jc.jc_number}: printing started with ${plates.ready} of ${plates.required} plates confirmed — missing ${
              plates.missing.map(row => row.component_label || row.status).join(', ')
            }${plates.request_numbers.length ? ` (${plates.request_numbers.join(', ')})` : ''}`,
            qc, req.user.name);
        }
        await issuePlateAssetsForJob(qc, oc, jc, machineId, req.user.name);
      }
      if (st.stage === 'coating') {
        // The DRIP OFF mask issues itself from the rack the moment coating
        // starts — it has nothing to do with the printing stage. Same law as
        // the press: plates inform, they never refuse a start, so an empty
        // rack is audited and coating runs anyway.
        const drip = await issueDripOffPlatesForJob(qc, oc, jc, machineId, req.user.name);
        if (drip.issued.length) {
          await audit('job_stage', st.id, 'dripoff_plates_issued',
            `${jc.jc_number}: DRIP OFF plate ${drip.issued.map(row => row.asset_number).join(', ')} issued to coating${
              drip.issued.some(row => row.auto_picked) ? ' (auto-picked from the rack)' : ''
            }`, qc, req.user.name);
        }
        if (drip.missing.length) {
          await audit('job_stage', st.id, 'dripoff_plate_short_at_start',
            `${jc.jc_number}: coating started without its DRIP OFF plate — no matching plate on the rack (${
              drip.missing.map(row => row.request_number).join(', ')
            })`, qc, req.user.name);
        }
      }
      // Operator preference: explicit pick → the press operator already on the
      // stage (set by Print Planning) → the signed-in user.
      await qc(`UPDATE job_stages SET status='in_progress', qty_in=$1, operator=$2, machine_id=$3, line_clearance=$4, started_at=now() WHERE id=$5`,
        [qtyIn, req.body.operator || st.operator || req.user.name, machineId, clearance, st.id]);
      if (jc.status === 'open') await qc(`UPDATE job_cards SET status='in_progress' WHERE id=$1`, [jc.id]);
      if (clearance) {
        const c = JSON.parse(clearance);
        await audit('job_stage', st.id, 'line_clearance', `${st.stage} — ${c.items.length} points confirmed by ${c.by}`, qc, req.user.name);
      }
      await audit('job_stage', st.id, 'start', `${st.stage} qty_in=${qtyIn}`, qc, req.user.name);
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

// ── Print planning (kanban) ────────────────────────────────────────────────
// Soft strength mix-up alarm. Scans the WHOLE active print plan (triage + every
// press, any date — per the owner's choice) for a same-customer / same-brand /
// different-strength sibling of the card being planned. The moving card's own
// gang is excluded — it is one physical run, planned as a unit. So are the
// other PARTS of a carton made in parts: "… OUTER PART 1" and "… PART 2" read
// to the name matcher as strengths 1 and 2 of one brand, but pieces of the
// same carton (they share an outer in product_parts) are never a strength
// mix-up — told apart by what they are, not by their names; the matcher and
// every other pair are untouched. Returns the collision payload for a
// structured 409, or null when the board is clean.
async function strengthClash(qc, jc) {
  const rows = await qc(`
    SELECT jc.id, jc.jc_number, jc.machine_id,
           COALESCE(ol.gang_run_id, jc.gang_run_id) AS gang_run_id,
           p.id AS product_id, p.name AS name, p.customer_id,
           ol.planned_date, m.name AS machine_name
    FROM job_cards jc
    JOIN job_stages js ON js.job_card_id = jc.id AND js.stage='printing' AND js.status != 'completed'
    JOIN products p ON p.id = jc.product_id
    LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
    LEFT JOIN machines m ON m.id = jc.machine_id
    WHERE jc.status IN ('open','in_progress')`);
  const target = rows.find((r) => r.id === jc.id);
  if (!target) return null;
  const gang = jc.gang_run_id || target.gang_run_id;
  const pool = rows.filter((r) => r.id !== jc.id && !(gang && r.gang_run_id === gang));
  let hits = findClashes(target, pool);
  if (hits.length) {
    const siblings = new Set((await qc(`
      SELECT DISTINCT o.part_product_id AS id
        FROM product_parts me JOIN product_parts o ON o.outer_product_id = me.outer_product_id
       WHERE me.part_product_id = $1`, [target.product_id])).map((r) => r.id));
    hits = hits.filter((h) => !siblings.has(h.product_id));
  }
  if (!hits.length) return null;
  return {
    this: { product_name: target.name, strength: familyKey(target.name).strength, jc_number: target.jc_number },
    others: hits.map((h) => ({
      product_name: h.name,
      strength: familyKey(h.name).strength,
      jc_number: h.jc_number,
      location: h.machine_name || 'Triage',
      planned_date: h.planned_date,
    })),
  };
}

// Core of a print-planning move — shared by the drag-assign route and the
// consolidated queue-edit route. Carries a whole gang to the press (or back to
// triage), hands the run to that press's crew (its first active operator), and
// re-sequences the destination lane top-to-bottom. Runs inside a caller tx.
async function assignPressTx(qc, oc, { job_card_id, machine_id, ordered_ids, user, confirm_collision }) {
  const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [job_card_id]);
  if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
  const printing = await oc(`SELECT status FROM job_stages WHERE job_card_id=$1 AND stage='printing'`, [job_card_id]);
  if (printing?.status === 'completed')
    throw Object.assign(new Error('Printing already completed for this job'), { status: 409 });
  let collision = null;
  if (machine_id) {
    const m = await oc('SELECT * FROM machines WHERE id=$1', [machine_id]);
    if (!m || m.type !== 'printing') throw Object.assign(new Error('Not a printing machine'), { status: 400 });
    // Soft mix-up alarm — surfaces the clash, never blocks. Ask ONCE, then stay
    // quiet: skip on a same-press reorder (the press isn't changing), and skip
    // if this card's clash was already acknowledged (a prior ack in the audit
    // trail). "Yes" re-submits with confirm_collision; the ack is audited below.
    if (machine_id !== jc.machine_id) {
      collision = await strengthClash(qc, jc);
      if (collision && !confirm_collision) {
        const acked = await oc(`SELECT 1 FROM audit_log
          WHERE entity='job_card' AND entity_id=$1 AND action='strength_collision_ack' LIMIT 1`, [job_card_id]);
        if (!acked) {
          const e = new Error('Strength mix-up check');
          e.status = 409;
          e.body = { code: 'PRODUCT_STRENGTH_COLLISION', collision };
          throw e;
        }
      }
    }
  }
  const gangJcIds = jc.gang_run_id
    ? (await qc(`
        SELECT jc2.id, jc2.order_line_id FROM job_cards jc2
        JOIN job_stages js2 ON js2.job_card_id = jc2.id AND js2.stage='printing'
        WHERE jc2.gang_run_id=$1 AND jc2.status IN ('open','in_progress') AND js2.status != 'completed'`,
        [jc.gang_run_id]))
    : [{ id: jc.id, order_line_id: jc.order_line_id }];
  const crew = machine_id
    ? await oc(`
        SELECT e.name FROM machine_operators mo JOIN employees e ON e.id=mo.employee_id
        WHERE mo.machine_id=$1 AND e.active=1 ORDER BY e.name LIMIT 1`, [machine_id])
    : null;
  for (const g of gangJcIds) {
    await qc('UPDATE job_cards SET machine_id=$1 WHERE id=$2', [machine_id || null, g.id]);
    if (g.order_line_id) await qc('UPDATE order_lines SET machine_id=$1 WHERE id=$2', [machine_id || null, g.order_line_id]);
    else await qc('UPDATE order_lines SET machine_id=$1 WHERE gang_run_id=$2', [machine_id || null, jc.gang_run_id]);
    await qc(`UPDATE job_stages SET machine_id=$1, operator=$2
              WHERE job_card_id=$3 AND stage='printing' AND status != 'completed'`,
      [machine_id || null, crew?.name || null, g.id]);
  }
  // Re-sequence the DESTINATION lane only. ordered_ids can go stale between
  // being computed and arriving here (bulk sends share one list, the undo bar
  // replays a 10-second-old snapshot, a clash confirm re-posts a pre-move
  // order) — so a position is written only if the card actually sits in the
  // target lane right now. A stale id belonging to another lane keeps that
  // lane's ordering untouched instead of inheriting a foreign position.
  for (let i = 0; i < (ordered_ids || []).length; i++) {
    await qc('UPDATE job_cards SET queue_pos=$1 WHERE id=$2 AND machine_id IS NOT DISTINCT FROM $3',
      [i + 1, ordered_ids[i], machine_id || null]);
  }
  if (!ordered_ids?.length) await qc('UPDATE job_cards SET queue_pos=NULL WHERE id=$1', [job_card_id]);
  await audit('job_card', job_card_id, 'print_plan',
    machine_id ? `assigned press ${machine_id}` : 'moved to triage', qc, user);
  if (collision && confirm_collision) {
    const names = collision.others.map((o) => `${o.product_name} (${o.strength})`).join(', ');
    await audit('job_card', job_card_id, 'strength_collision_ack',
      `Planned ${collision.this.product_name} (${collision.this.strength}) despite strength clash with ${names}`, qc, user);
  }
  return jc;
}

// ── Printed runs, by what the screen on hand reads ──────────────────────────
// The printing stage completed within the last 60 days, grouped per press on the
// client by the press it actually printed on. On live prod this list was 262 KB
// of a 346 KB board payload (315 runs), and the Board tab reads it for one
// thing: each lane's "N sh today". So:
//   (no param)  the legacy 60-day list — the Completed tab, and every old bundle.
//   today       the same query over the last 36 hours, plus `completed_count`
//               (the 60-day count) for the Completed badge. The DAY is the
//               browser's (PrintPlanning.jsx isToday), so the server never
//               decides where it starts: local midnight is at most 24 h back on
//               any clock, and 36 h covers it with room for skew.
//   none        nothing — the Press Line-up reads only the live cards.
export const PRINTED_RUN_SCOPES = Object.freeze(['today', 'none']);
export async function printedRuns(scope, qc = q) {
  if (scope === 'none') return {};
  const today = scope === 'today';
  const window = today ? '36 hours' : '60 days';
  const completed = await qc(`
      SELECT jc.id, jc.jc_number,
             -- Same rule as the live board, from the same helper. Completed
             -- cards had the opposite of the board's bug: no parent guard at
             -- all, so a finished MIXED gang reported one member's master
             -- number as the run's plate.
             ${outputNumberSql({ override: `COALESCE(ol.spec_override, gol.spec_override)->>'output_number'` })} AS output_no,
             jc.order_line_id, jc.sheets_issued, jc.qty_planned,
             jc.children_per_parent,
             COALESCE(js.machine_id, jc.machine_id) AS machine_id,
             js.status AS printing_status, js.operator AS printing_operator,
             js.id AS printing_stage_id, js.qty_scrap AS print_waste_so_far,
             js.qty_in AS print_qty_in, js.started_at AS printing_started_at,
             js.qty_out AS printed_sheets, js.completed_at,
             p.name AS product_name, p.code AS product_code, p.party_item_code, p.coating,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'colors')::int, p.colors) AS colors,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'colour_type', p.colour_type) AS colour_type,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'print_process', p.print_process) AS print_process,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'pantone_colours')::int, p.pantone_colours) AS pantone_colours,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'pantone_codes', p.pantone_codes) AS pantone_codes,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'metallic_colours')::int, p.metallic_colours) AS metallic_colours,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'metallic_details', p.metallic_details) AS metallic_details,
             c.name AS customer_name, o.po_number, o.delivery_date,
             COALESCE(ol.gang_run_id, jc.gang_run_id) AS gang_run_id, gg.gang_number,
             -- Same mix-aware expected figure as the live board — the chooser
             -- modal serves completed cards off this list too.
             mxc.rows AS mix_cuts
      FROM job_cards jc
      JOIN job_stages js ON js.job_card_id = jc.id AND js.stage='printing'
      JOIN products p ON p.id = jc.product_id
      LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
      ${GANG_ANCHOR_LINE}
      LEFT JOIN orders o ON o.id = COALESCE(ol.order_id, gol.order_id)
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN gang_runs gg ON gg.id = COALESCE(ol.gang_run_id, jc.gang_run_id)
      ${MIX_CUTS_LATERAL}
      WHERE js.status='completed' AND js.completed_at > now() - interval '${window}'
      ORDER BY COALESCE(js.machine_id, jc.machine_id) NULLS LAST, js.completed_at DESC, jc.id`);
  if (!today) return { completed };
  // The badge counts what the Completed tab will list: the same 60 days over
  // the list's only inner joins (the laterals and LEFT joins never drop a run).
  const [{ n } = {}] = await qc(`
      SELECT COUNT(*)::int AS n
      FROM job_cards jc
      JOIN job_stages js ON js.job_card_id = jc.id AND js.stage='printing'
      JOIN products p ON p.id = jc.product_id
      WHERE js.status='completed' AND js.completed_at > now() - interval '60 days'`);
  return { completed, completed_count: Number(n) || 0 };
}

// Job cards whose printing stage is still open, grouped by press.
r.get('/print-planning', async (req, res, next) => {
  try {
    const cards = await q(`
      SELECT jc.id, jc.jc_number,
             -- The plant's output number (a.k.a. plate / positive no.) — the
             -- one rule, from helpers.js outputNumberSql. This is what the
             -- board and the Press Line-up sheet print.
             --
             -- It used to withhold the master from every card with no order
             -- line of its own. That guard was aimed at MIXED gangs — where
             -- one member's plate number on a shared sheet would be a lie —
             -- but a COMBINED RUN's card has no order line either, so all
             -- eleven live CI-MRG- runs printed a blank Output column while
             -- their master carried the number. Keying on the run KIND says
             -- what was meant: the mixed sheet withholds, the one-product pile
             -- does not.
             --
             -- It also now reads the job's spec_override first, like every
             -- other screen — the board was the last place still showing a
             -- master value for a line whose number had been changed in
             -- Planning (the same drift the colors column above documents).
             ${outputNumberSql({ override: `COALESCE(ol.spec_override, gol.spec_override)->>'output_number'` })} AS output_no,
             -- Customer WIP — the customer is chasing this item, so every card of
             -- it wears the flag. A run is WIP when ANY member line is: the sheet
             -- prints together, so one urgent member makes the whole run urgent.
             CASE WHEN jc.order_line_id IS NULL AND jc.gang_run_id IS NOT NULL
                  THEN EXISTS (SELECT 1 FROM order_lines olw
                                       WHERE olw.gang_run_id = jc.gang_run_id AND olw.wip)
                  ELSE COALESCE(ol.wip, false) END AS wip,
             CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.output_number, '') END AS run_output_number,
             CASE WHEN gg.kind = 'gang' THEN NULLIF(gg.die_number, '') END AS run_die_number,
             -- The run's KIND, not merely whether there is a run: the board's
             -- set-type chip and zones classify a shared sheet (gang) apart
             -- from a one-product pile (merge), and gang_run_id cannot tell
             -- them apart because a combined run reuses it. The CASEs above
             -- already read gg.kind; the column itself was simply never
             -- selected, so every card arrived with run_kind undefined.
             gg.kind AS run_kind,
             -- The line's travelling note on the press board. A gang parent has
             -- no line and therefore no note of its own; its members carry
             -- theirs, so the board shows a badge only where one truly belongs.
             ol.line_remark,
             -- A PART of a carton made in parts (carton-parts.js) and its
             -- carton's code: the card's menu rolls back the whole carton and
             -- offers no Delete of its own, the same as Planning.
             ol.part_of_line_id, pco.code AS outer_code,
             jc.machine_id, jc.queue_pos, jc.sheets_issued, jc.qty_planned,
             jc.children_per_parent, jc.finalised_at,
             jc.ready_override, jc.ready_override_by, jc.ready_override_at, jc.ready_override_reason,
             ${avsMandatorySql('jc')} AS avs_mandatory,
             js.status AS printing_status, js.operator AS printing_operator,
             js.id AS printing_stage_id, js.qty_out AS printed_so_far,
             js.qty_scrap AS print_waste_so_far, js.qty_in AS print_qty_in,
             js.started_at AS printing_started_at, js.hold_reason,
             p.id AS product_id, p.special, p.tool_id,
             -- Anchor line: the card's own order line, or the gang's lead
             -- member for a parent card — the row readiness() takes.
             COALESCE(ol.id, gol.id) AS anchor_line_id,
             COALESCE(ol.tooling_ok, gol.tooling_ok) AS tooling_ok_override,
             p.name AS product_name, p.code AS product_code, p.party_item_code, p.coating,
             -- The colors column was the bare master here while JC_VIEW,
             -- Planning and the
             -- traveler all resolved the job override — so a line whose colour
             -- count was changed in Planning showed the OLD count on the press
             -- board, the expanded table and the Press Line-up sheet, and the
             -- NEW one everywhere else. Same override-first rule as everything
             -- around it.
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'colors')::int, p.colors) AS colors,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'colour_type', p.colour_type) AS colour_type,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'print_process', p.print_process) AS print_process,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'cmyk_colours')::int, p.cmyk_colours) AS cmyk_colours,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'pantone_colours')::int, p.pantone_colours) AS pantone_colours,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'pantone_codes', p.pantone_codes) AS pantone_codes,
             COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'metallic_colours')::int, p.metallic_colours) AS metallic_colours,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'metallic_details', p.metallic_details) AS metallic_details,
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'print_instructions', p.print_instructions) AS print_instructions,
             -- Override-first, the same rule the job-card query above uses, so
             -- the board never shows a stale master code for a line that
             -- overrode its artwork.
             COALESCE(COALESCE(ol.spec_override, gol.spec_override)->>'party_artwork_code',
                      p.party_artwork_code) AS party_artwork_code,
             -- Board on the card face: the product's explicit board name, or the
             -- effective board material's name (spec_override wins, same rule as
             -- the stock lateral below and the job-card traveler).
             COALESCE(NULLIF(p.board_name, ''), bm.name) AS board_display, p.gsm,
             -- Keyed on the ID for the board's customer chips and their colour
             -- dots, the same as JC_VIEW above. ONE customer per card here: the
             -- orders row is resolved through the gang's LEAD line, which is
             -- exactly what the Customer column beside it has always shown.
             o.customer_id, c.name AS customer_name, o.po_number, o.po_date, o.delivery_date,
             COALESCE(ol.planned_date, gol.planned_date) AS planned_date,
             COALESCE(ol.gang_run_id, jc.gang_run_id) AS gang_run_id, gg.gang_number,
             -- Board-covered is MIX-AWARE, same CASE as the job-card register
             -- (JC_VIEW above): a job the engine covered across several boards
             -- (job_board_mix plan — the "alternate board" path) checks each
             -- mix row against ITS OWN board's stock, not the single planned
             -- board against the whole requirement. Without this arm a job
             -- fully covered from a substitute board wears "Board stock
             -- short" here while the register and the engine call it ready.
             (NOT EXISTS (SELECT 1 FROM stock_movements sm
                          WHERE sm.ref_type='job_card' AND sm.ref_id=jc.id AND sm.type='consumption')
              AND CASE WHEN bmp.n > 0 THEN bmp.short > 0 ELSE stk.avail < jc.sheets_issued END) AS board_pending,
             -- Chosen cuts per board when the job carries a mix (NULL
             -- otherwise) — the board's expected print sheets are Σ issued ×
             -- cuts across the mix, not sheets_issued × children_per_parent.
             mxc.rows AS mix_cuts
      FROM job_cards jc
      JOIN job_stages js ON js.job_card_id = jc.id AND js.stage='printing'
      JOIN products p ON p.id = jc.product_id
      LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
      ${GANG_ANCHOR_LINE}
      LEFT JOIN orders o ON o.id = COALESCE(ol.order_id, gol.order_id)
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN gang_runs gg ON gg.id = COALESCE(ol.gang_run_id, jc.gang_run_id)
      LEFT JOIN materials bm
        ON bm.id = COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int, p.board_material_id)
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(sb.qty),0) AS avail FROM stock_batches sb
        WHERE sb.material_id = COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int, p.board_material_id)
          AND sb.status='available'
      ) stk ON true
      -- bmp = board-mix position — the ONE spelling (helpers.js), the same
      -- constant JC_VIEW and the floor board use.
      ${BOARD_MIX_POSITION_LATERAL}
      ${MIX_CUTS_LATERAL}
      LEFT JOIN order_lines pc ON pc.id = ol.part_of_line_id
      LEFT JOIN products pco ON pco.id = pc.product_id
      WHERE jc.status IN ('open','in_progress') AND js.status != 'completed'
      ORDER BY jc.queue_pos NULLS LAST, o.delivery_date NULLS LAST, jc.id`);

    // The traffic light every card wears. It runs over readiness()'s gates —
    // the SAME facts the job-card release gate uses — so the dot can never
    // disagree with what the ERP will actually allow. readinessBatch resolves
    // the six lookups for the whole board in a fixed set of queries and
    // lightForJobCards the two facts a card never carries (its cutting stage
    // and its shade verdict); a press day is a hundred cards, and a query per
    // card would put the board's latency on a remote DB in the seconds.
    const anchorIds = [...new Set(cards.map(c => c.anchor_line_id).filter(x => x != null))];
    const anchors = anchorIds.length
      ? await q('SELECT * FROM order_lines WHERE id = ANY($1)', [anchorIds])
      : [];
    const anchorById = new Map(anchors.map(l => [l.id, l]));
    const rctx = await readinessBatch(anchors);
    const lightExtras = await lightForJobCards(cards, one);
    // The board verdict every card wears, in the SAME vocabulary Planning uses:
    // covered (board is here — stock, an alternate board, or moved to this job)
    // / on_order (a PR names this job and the board is still coming) / short.
    // board_pending stays exactly what it was for the floor and the exports;
    // this is the richer answer the triage chips filter on, and it moves on its
    // own the moment procurement receives the board.
    // Gates are computed once per card and feed BOTH the board verdict and the
    // traffic light, so the two can never describe different facts.
    const gatesByCard = new Map();
    for (const cRow of cards) {
      const line = anchorById.get(cRow.anchor_line_id);
      if (line) gatesByCard.set(cRow.id, await readiness(line, one, rctx));  // served from rctx
    }
    await stampBoardState(cards, {
      lineIdOf: c => c.anchor_line_id,
      gangIdOf: c => c.gang_run_id,
      gatesOf: c => gatesByCard.get(c.id),
    });
    await stampPlateState(cards, {
      jobCardIdOf: c => c.id,
      gangIdOf: c => c.gang_run_id,
    });
    for (const cRow of cards) {
      const gates = gatesByCard.get(cRow.id);
      if (!gates) continue;
      cRow.light = readinessLight({
        gates,
        ...lightExtras.get(cRow.id),
        machineId: cRow.machine_id,
        finalisedAt: cRow.finalised_at,
        toolingOk: cRow.tooling_ok_override,
        override: {
          on: !!cRow.ready_override, by: cRow.ready_override_by,
          at: cRow.ready_override_at, reason: cRow.ready_override_reason,
        },
      });
    }
    // (stampBoardState already gave every member of a gang the run's weakest
    // verdict — the run cannot go on press with one member's board missing, and
    // a half-covered run must not split across the triage filter.)

    // Tooling readiness per card is already computed by readiness(), including
    // individual Plate components and the existing Die/Block gate.
    for (const cRow of cards) {
      const gates = gatesByCard.get(cRow.id);
      cRow.tooling_ready = cRow.tooling_ok_override ? true : !!gates?.tooling;
      cRow.tooling_detail = gates?.tooling_detail || [];
      delete cRow.tooling_ok_override;
    }

    // Active presses only, each carrying its assigned crew — the lane header
    // shows "CI-1 · Komori Lithrone 5-Colour · Shiv Kumar".
    const presses = await q(`
      SELECT m.*, COALESCE(ops.operators, '[]'::json) AS operators
      FROM machines m
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('id', e.id, 'name', e.name) ORDER BY e.name) AS operators
        FROM machine_operators mo JOIN employees e ON e.id=mo.employee_id
        WHERE mo.machine_id=m.id AND e.active=1) ops ON true
      WHERE m.type='printing' AND COALESCE(m.active,1)=1 ORDER BY m.name`);
    res.json({ cards, presses, ...(await printedRuns(req.query.completed)) });
  } catch (e) { next(e); }
});

// Persist a drag: which press lane, and the full order of that lane.
r.post('/print-planning/assign', canPlan, async (req, res, next) => {
  try {
    const { job_card_id, machine_id, ordered_ids, confirm_collision } = req.body;
    await tx(async (qc, oc) => {
      await assignPressTx(qc, oc, { job_card_id, machine_id, ordered_ids, user: req.user.name, confirm_collision });
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Reverse a printed run: un-complete the printing stage and send the card back
// to Triage, ready to edit. Gang-aware — the whole gang reverses together.
// Guarded by printReverseBlockers (downstream stages must be untouched).
r.post('/print-planning/reverse', canPlan, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to reverse a printed run' });
    await tx(async (qc, oc) => {
      const st = await oc(`
        SELECT js.*, jc.status AS jc_status, jc.gang_run_id, jc.product_id, jc.jc_number
        FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
        WHERE js.job_card_id=$1 AND js.stage='printing' FOR UPDATE OF js`, [req.body.job_card_id]);
      if (!st) throw Object.assign(new Error('Printing stage not found'), { status: 404 });

      const downstream = await qc(`
        SELECT stage, status FROM job_stages
        WHERE job_card_id=$1 AND seq>$2 AND status != 'pending'`, [st.job_card_id, st.seq]);
      const blockers = printReverseBlockers({
        printingStatus: st.status, jcStatus: st.jc_status, downstreamStages: downstream,
      });
      if (blockers.length) { const e = new Error(blockers[0]); e.status = 409; e.blockers = blockers; throw e; }

      // Whole gang reverses together — same member resolution as assign.
      const members = st.gang_run_id
        ? (await qc(`
            SELECT jc2.id, jc2.order_line_id, jc2.product_id, js2.id AS stage_id, js2.qty_scrap
            FROM job_cards jc2
            JOIN job_stages js2 ON js2.job_card_id=jc2.id AND js2.stage='printing'
            WHERE jc2.gang_run_id=$1 AND js2.status='completed'`, [st.gang_run_id]))
        : [{ id: st.job_card_id, order_line_id: null, product_id: st.product_id, stage_id: st.id, qty_scrap: st.qty_scrap }];

      for (const m of members) {
        // Mirror the generic stage-reverse stock hygiene: return spoiled sheets.
        if ((m.qty_scrap || 0) > 0) {
          await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                    VALUES ($1,'wastage_reversal',$2,'job_stage',$3,$4)`,
            [m.product_id, m.qty_scrap, m.stage_id, `printing reversed — ${reason}`]);
        }
        await qc(`UPDATE job_stages SET status='pending', qty_out=NULL, qty_scrap=0,
                  scrap_reason=NULL, completed_at=NULL, operator=NULL, machine_id=NULL
                  WHERE job_card_id=$1 AND stage='printing'`, [m.id]);
        await qc('UPDATE job_cards SET machine_id=NULL, queue_pos=NULL WHERE id=$1', [m.id]);
        const olId = m.order_line_id ?? (await oc('SELECT order_line_id FROM job_cards WHERE id=$1', [m.id]))?.order_line_id;
        if (olId) await qc('UPDATE order_lines SET machine_id=NULL WHERE id=$1', [olId]);
        await audit('job_card', m.id, 'print_reverse', `Printed run reversed to Triage — ${reason}`, qc, req.user.name);
      }
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Consolidated queue-entry edit — quantity/sheets (job_cards), operator
// (printing stage), planned_date (order line), delivery_date (whole order), and
// press + queue order (via assignPressTx). Only while printing has not started.
// Pass machine_id + ordered_ids together when changing the press so the new
// lane order is set; omit both to leave placement untouched.
r.put('/print-planning/:jobCardId', canPlan, async (req, res, next) => {
  try {
    const id = +req.params.jobCardId;
    const { qty_planned, sheets_issued, operator, planned_date, delivery_date, machine_id, ordered_ids, confirm_collision } = req.body;
    await tx(async (qc, oc) => {
      const jc = await oc(`
        SELECT jc.*, js.status AS printing_status
        FROM job_cards jc
        LEFT JOIN job_stages js ON js.job_card_id=jc.id AND js.stage='printing'
        WHERE jc.id=$1 FOR UPDATE OF jc`, [id]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      const block = printQueueEditBlock({
        printingStatus: jc.printing_status, jcStatus: jc.status, finalised: !!jc.finalised_at,
      });
      if (block) throw Object.assign(new Error(block), { status: 409 });

      if (qty_planned !== undefined) {
        const n = Number(qty_planned);
        if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error('Planned quantity must be greater than zero'), { status: 400 });
        await qc('UPDATE job_cards SET qty_planned=$1 WHERE id=$2', [Math.round(n), id]);
      }
      if (sheets_issued !== undefined) {
        const n = Number(sheets_issued);
        if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('Issued sheets cannot be negative'), { status: 400 });
        // The queue form sends every field on every save — only a CHANGED
        // figure is a decision worth the alarm.
        if (Math.round(n) !== jc.sheets_issued) {
          await judgeParentSheets({ jc, issuing: Math.round(n), ack: req.body.ack_over_issue,
            action: 'print queue entry edited', qc, oc, user: req.user.name });
        }
        await qc('UPDATE job_cards SET sheets_issued=$1 WHERE id=$2', [Math.round(n), id]);
      }
      if (operator !== undefined)
        await qc(`UPDATE job_stages SET operator=$1 WHERE job_card_id=$2 AND stage='printing'`, [operator || null, id]);
      if (planned_date !== undefined && jc.order_line_id)
        await qc('UPDATE order_lines SET planned_date=$1 WHERE id=$2', [planned_date || null, jc.order_line_id]);
      if (delivery_date !== undefined && jc.order_line_id) {
        const ol = await oc('SELECT order_id FROM order_lines WHERE id=$1', [jc.order_line_id]);
        if (ol?.order_id) await qc('UPDATE orders SET delivery_date=$1 WHERE id=$2', [delivery_date || null, ol.order_id]);
      }
      if (machine_id !== undefined || ordered_ids !== undefined)
        await assignPressTx(qc, oc, {
          job_card_id: id, machine_id: machine_id === undefined ? jc.machine_id : machine_id,
          ordered_ids: ordered_ids || [], user: req.user.name, confirm_collision,
        });
      await audit('job_card', id, 'print_queue_edited', 'Print queue entry edited', qc, req.user.name);
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Day-wise production runs ────────────────────────────────────────────────
// A station records output over several days instead of one shot (e.g. 1 lakh
// pasted per day on a 5-lakh order). Each run is capped by what the previous
// stage has cumulatively produced so far (see upstreamAvailable / runCapacity).
r.get('/job-stages/:id/runs', canRun, async (req, res, next) => {
  try {
    const runs = await q(
      `SELECT sr.*, m.name AS machine_name,
              COALESCE(pk.boxes, 0)  AS pack_boxes,
              COALESCE(pk.packed, 0) AS pack_qty,
              COALESCE(pk.lines, '[]') AS pack_lines
         FROM stage_runs sr
         LEFT JOIN machines m ON m.id = sr.machine_id
         -- Boxes raised on this day count, if the operator recorded any.
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(pl.boxes), 0)::int AS boxes,
                  COALESCE(SUM(pl.total), 0)::int AS packed,
                  -- The lines themselves, so the log can EDIT them and not only
                  -- report their total.
                  COALESCE(json_agg(json_build_object(
                    'boxes', pl.boxes, 'qty_per_box', pl.qty_per_box, 'loose_qty', pl.loose_qty
                  ) ORDER BY pl.id) FILTER (WHERE pl.id IS NOT NULL), '[]') AS lines
             FROM packing_lines pl WHERE pl.stage_run_id = sr.id
         ) pk ON TRUE
        WHERE sr.job_stage_id = $1 ORDER BY sr.run_date, sr.seq`, [req.params.id]);
    // packed_total is what the FINAL manifest can start from: the boxes already
    // accounted for day by day, so the operator fills in the balance and not the
    // whole job again.
    res.json({
      runs,
      rollup: rollupRuns(runs),
      packed_total: runs.reduce((s, r) => s + (+r.pack_qty || 0), 0),
      packed_boxes: runs.reduce((s, r) => s + (+r.pack_boxes || 0), 0),
    });
  } catch (e) { next(e); }
});

r.post('/job-stages/:id/runs', canRun, async (req, res, next) => {
  try {
    const out = await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status === 'completed')
        throw Object.assign(new Error('This stage is already completed — reverse it to record more output'), { status: 409 });
      if (st.status === 'pending')
        throw Object.assign(new Error('Start the stage before recording output'), { status: 409 });

      const qty_good = Math.max(0, Math.round(+req.body.qty_good || 0));
      const qty_scrap = Math.max(0, Math.round(+req.body.qty_scrap || 0));
      if (qty_good + qty_scrap <= 0)
        throw Object.assign(new Error('A run must record some output or scrap'), { status: 400 });
      if (qty_scrap > 0 && !(req.body.scrap_reason || '').trim())
        throw Object.assign(new Error('A reason is required when scrap is recorded'), { status: 400 });

      const prior = rollupRuns(await qc(
        'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [st.id]));
      const cap = runCapacity({
        upstreamAvailable: await upstreamAvailable(oc, st.id),
        priorGood: prior.qty_good, priorScrap: prior.qty_scrap,
        thisGood: qty_good, thisScrap: qty_scrap,
      });
      // Sorting and pasting have NO hard quantity gate — a bench routinely
      // counts more than the upstream figure (die cutting predicted 13,900 and
      // 14,200 arrive), and refusing the entry only teaches the floor to type
      // the expected number. The over-count is absorbed and registered instead.
      // Every OTHER station keeps the cap: this softness is deliberately local,
      // not a new platform default — cutting in particular is zero-tolerance.
      const softStage = st.stage === 'sorting' || st.stage === 'pasting';
      if (!cap.ok && !softStage)
        throw Object.assign(
          new Error(`Output + scrap (${cap.consumed}) exceeds what the previous stage has produced (${cap.ceiling}) by ${cap.overBy}`),
          { status: 409 });
      if (!cap.ok && softStage) {
        const pct = cap.ceiling > 0 ? Math.round((cap.overBy / cap.ceiling) * 10000) / 100 : null;
        await qc(`INSERT INTO stage_discrepancies (job_card_id, job_stage_id, stage, kind,
                    expected_qty, actual_qty, delta_qty, delta_pct, operator, machine_id, note, created_by)
                  VALUES ($1,$2,$3,'over_receipt',$4,$5,$6,$7,$8,$9,$10,$11)`,
          [st.job_card_id, st.id, st.stage, cap.ceiling, cap.consumed, cap.overBy, pct,
           req.body.operator || st.operator || req.user?.name || null,
           req.body.machine_id ? +req.body.machine_id : st.machine_id,
           `day count: ${cap.consumed} against ${cap.ceiling} available upstream`, req.user?.name || null]);
        await audit('job_stage', st.id, 'discrepancy',
          `day-count over-receipt +${cap.overBy} (${pct ?? '?'}%) — ${cap.consumed} counted vs ${cap.ceiling} upstream`,
          qc, req.user?.name);
      }

      const seq = (prior.run_count || 0) + 1;
      const rows = await qc(
        `INSERT INTO stage_runs (job_stage_id, seq, run_date, shift, qty_good, qty_scrap,
                                 scrap_reason, machine_id, operator, note, created_by)
         VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [st.id, seq, req.body.run_date || null, req.body.shift || null, qty_good, qty_scrap,
         qty_scrap > 0 ? req.body.scrap_reason : null,
         req.body.machine_id ? +req.body.machine_id : st.machine_id,
         req.body.operator || st.operator || req.user?.name || null,
         req.body.note || null, req.user?.name || null]);

      // Boxes packed on THIS day, tied to this run — so deleting the day count
      // takes its boxes with it, and the final manifest can start from what is
      // already accounted for instead of the operator retyping the whole job.
      const packLines = (Array.isArray(req.body.packing_lines) ? req.body.packing_lines : [])
        .map(pl => ({
          boxes: Math.max(0, Math.round(+pl.boxes || 0)),
          qty_per_box: Math.max(0, Math.round(+pl.qty_per_box || 0)),
          loose_qty: Math.max(0, Math.round(+pl.loose_qty || 0)),
        }))
        .map(pl => ({ ...pl, total: pl.boxes * pl.qty_per_box + pl.loose_qty }))
        .filter(pl => pl.total > 0);
      for (const pl of packLines) {
        await qc(`INSERT INTO packing_lines (job_stage_id, stage_run_id, boxes, qty_per_box, loose_qty, total)
                  VALUES ($1,$2,$3,$4,$5,$6)`,
          [st.id, rows[0].id, pl.boxes, pl.qty_per_box, pl.loose_qty, pl.total]);
      }

      const rollup = await recalcStageFromRuns(qc, oc, st.id);
      if (st.status === 'in_progress')
        await qc(`UPDATE job_stages SET status='partially_completed' WHERE id=$1`, [st.id]);
      await audit('job_stage', st.id, 'run_add',
        `${st.stage}: +${qty_good} good${qty_scrap ? ` / +${qty_scrap} scrap` : ''} (run #${seq})`, qc, req.user.name);
      return { run: rows[0], rollup };
    });
    res.json(out);
  } catch (e) { next(e); }
});

r.put('/job-stages/:id/runs/:runId', canRun, async (req, res, next) => {
  try {
    const out = await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status === 'completed')
        throw Object.assign(new Error('Reverse the stage before editing its runs'), { status: 409 });
      const qty_good = Math.max(0, Math.round(+req.body.qty_good || 0));
      const qty_scrap = Math.max(0, Math.round(+req.body.qty_scrap || 0));
      if (qty_scrap > 0 && !(req.body.scrap_reason || '').trim())
        throw Object.assign(new Error('A reason is required when scrap is recorded'), { status: 400 });
      await qc(
        `UPDATE stage_runs SET qty_good=$1, qty_scrap=$2, scrap_reason=$3, run_date=COALESCE($4::date, run_date),
                shift=$5, machine_id=$6, operator=$7, note=$8
          WHERE id=$9 AND job_stage_id=$10`,
        [qty_good, qty_scrap, qty_scrap > 0 ? req.body.scrap_reason : null,
         req.body.run_date || null, req.body.shift || null,
         req.body.machine_id ? +req.body.machine_id : null,
         req.body.operator || null, req.body.note || null,
         req.params.runId, st.id]);
      // The day's BOXES are correctable too. Sent as the run's whole manifest and
      // replaced wholesale: a day count is one act of packing, so editing it is
      // restating that act, not patching individual lines whose ids the bench
      // never sees. Omitting the key leaves the existing boxes untouched, so a
      // quantity-only correction cannot silently wipe them.
      if (Array.isArray(req.body.packing_lines)) {
        const lines = req.body.packing_lines
          .map(pl => ({
            boxes: Math.max(0, Math.round(+pl.boxes || 0)),
            qty_per_box: Math.max(0, Math.round(+pl.qty_per_box || 0)),
            loose_qty: Math.max(0, Math.round(+pl.loose_qty || 0)),
          }))
          .map(pl => ({ ...pl, total: pl.boxes * pl.qty_per_box + pl.loose_qty }))
          .filter(pl => pl.total > 0);
        await qc('DELETE FROM packing_lines WHERE stage_run_id=$1', [req.params.runId]);
        for (const pl of lines) {
          await qc(`INSERT INTO packing_lines (job_stage_id, stage_run_id, boxes, qty_per_box, loose_qty, total)
                    VALUES ($1,$2,$3,$4,$5,$6)`,
            [st.id, req.params.runId, pl.boxes, pl.qty_per_box, pl.loose_qty, pl.total]);
        }
      }
      const rollup = await recalcStageFromRuns(qc, oc, st.id);
      await audit('job_stage', st.id, 'run_edit', `${st.stage}: run #${req.params.runId} edited`, qc, req.user.name);
      return { rollup };
    });
    res.json(out);
  } catch (e) { next(e); }
});

r.delete('/job-stages/:id/runs/:runId', canRun, async (req, res, next) => {
  try {
    const out = await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status === 'completed')
        throw Object.assign(new Error('Reverse the stage before deleting its runs'), { status: 409 });
      await qc('DELETE FROM stage_runs WHERE id=$1 AND job_stage_id=$2', [req.params.runId, st.id]);
      const rollup = await recalcStageFromRuns(qc, oc, st.id);
      if (!rollup) await qc(`UPDATE job_stages SET status='in_progress', qty_out=NULL, qty_scrap=0 WHERE id=$1`, [st.id]);
      await audit('job_stage', st.id, 'run_delete', `${st.stage}: run #${req.params.runId} deleted`, qc, req.user.name);
      return { rollup };
    });
    res.json(out);
  } catch (e) { next(e); }
});

// Hold / resume a stage — machine breakdown, shade issue, customer pause, etc.
// Hold/resume accept planners too — the Print Planning board offers Hold on a
// press card, and pausing a queue is planning work as much as floor work.
// A stage holds from QUEUED (pending) as well as from running: parking a job
// nobody has started yet is exactly what the board's Hold zone is for. Only a
// finished stage refuses — its history is written.
const canHold = requireRole('production', 'planner');
r.post('/job-stages/:id/hold', canHold, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (!['pending', 'in_progress', 'partially_completed'].includes(st.status))
        throw Object.assign(new Error('Only a queued or running stage can be put on hold'), { status: 409 });
      await qc(`UPDATE job_stages SET status='hold', hold_reason=$1 WHERE id=$2`, [req.body.reason || null, st.id]);
      // `operator` is who was AT the machine — on a shared floor device that is
      // the man named in the station's operator picker, which is not the same
      // fact as req.user.name (the login the whole shift shares). Both are
      // recorded: the detail says who stopped the press, the audit row's
      // user_name still says which account was signed in.
      const heldBy = (req.body.operator || '').trim();
      await audit('job_stage', st.id, 'hold',
        `${st.stage}${req.body.reason ? ` — ${req.body.reason}` : ''}${heldBy ? ` (by ${heldBy})` : ''}`,
        qc, req.user.name);
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

r.post('/job-stages/:id/resume', canHold, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status !== 'hold') throw Object.assign(new Error('Stage is not on hold'), { status: 409 });
      // Resume to the state the stage was actually in, judged by evidence in
      // priority order: day-wise runs recorded → partially_completed; a start
      // stamp → in_progress; neither → it was still QUEUED, so it goes back to
      // pending — resuming a never-started run to in_progress would put
      // "Printing now" on a press that never turned over.
      await qc(`UPDATE job_stages SET status = CASE
                  WHEN EXISTS (SELECT 1 FROM stage_runs WHERE job_stage_id=$1)
                  THEN 'partially_completed'
                  WHEN started_at IS NOT NULL THEN 'in_progress'
                  ELSE 'pending' END,
                hold_reason=NULL WHERE id=$1`, [st.id]);
      await audit('job_stage', st.id, 'resume', st.stage, qc, req.user.name);
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

// Complete a stage. Final stage closes the job card + FG receipt + line status.
r.post('/job-stages/:id/complete', canRun, async (req, res, next) => {
  try {
    await tx(async (qc, oc) => {
      const st = await oc('SELECT * FROM job_stages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      // 'partially_completed' is a stage with day-wise runs already recorded —
      // completing it writes the balancing final run (see below) and is just as
      // valid a close as a one-shot 'in_progress' completion.
      if (!['in_progress', 'partially_completed'].includes(st.status))
        throw Object.assign(new Error('Stage is not running'), { status: 409 });
      if (st.stage === 'printing') {
        // AVS lock: Planning switched AVS on for this job, so printing is closed
        // only after QA has released it in Artwork Verification. Refused before
        // anything is recorded. Day counts (POST /runs) stay open meanwhile, so
        // the press keeps running while the check is done.
        const avsGate = await avsGateForCard(qc, oc, st.job_card_id);
        if (avsGate?.mandatory && !avsGate.released) throw avsLockedError(avsGate);
        // Whatever the press says about its plates is recorded; what it does not
        // say is simply not recorded. A completion is never refused over a plate
        // left unaccounted for — the run is finished either way, and a count is
        // worth more than a form.
        await applyPlateDispositions(qc, oc, st.id, req.body.plate_dispositions, req.user.name);
      }
      if (st.stage === 'coating') {
        // The DRIP OFF mask is single use: coating completion consumes it.
        // Nothing asks the operator — there is no return and no reuse, so
        // there is no decision — and nothing refuses the completion.
        await consumeDripOffPlatesForStage(qc, oc, st.id, req.user.name);
      }

      // Stations are independent: a stage may close against whatever the
      // previous stage has COUNTED so far — final or partial. The running-
      // balance cap below is the real control (output + scrap can never exceed
      // what upstream has produced). The only hard block left is an upstream
      // that has counted nothing at all, because then there is nothing to
      // receive and no basis for this stage's quantity.
      const receipt = await stageReceipt(oc, st.id);
      const prev = receipt.prev;
      if (prev && prev.status !== 'completed' && (prev.qty_out == null || prev.qty_out <= 0))
        throw Object.assign(new Error(
          `"${prev.stage.replace('_', ' ')}" hasn't recorded any output yet — record a count there first`), { status: 409 });

      // Stamp the receipt onto the row. Until now it was live — the previous
      // stage kept counting and this stage's received quantity followed it.
      // Closing freezes that same figure (upstream's counted-so-far, converted
      // into this stage's unit, plus any CI-XS extras issued here) so the
      // completed run keeps the input it actually closed against.
      let stQtyIn = st.qty_in;
      if (prev || stQtyIn == null) {
        stQtyIn = receipt.live;
        await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [stQtyIn, st.id]);
      }

      const isQC = st.stage === 'qc';
      // QC captures Accepted / Rejected / Rework; other stages capture Good / Wastage.
      // For QC, good output = accepted (only accepted moves to Finished Goods).
      const qty_accepted = isQC ? +(req.body.qty_accepted ?? req.body.qty_out) : null;
      const qty_rejected = isQC ? +(req.body.qty_rejected || 0) : null;
      const qty_rework = isQC ? +(req.body.qty_rework || 0) : null;
      const qty_out = isQC ? qty_accepted : +req.body.qty_out;
      const qty_scrap = isQC ? qty_rejected : +(req.body.qty_scrap || 0);
      if (!qty_out && qty_out !== 0) throw Object.assign(new Error(isQC ? 'Accepted quantity is required' : 'Output quantity is required'), { status: 400 });

      // Inspector checkpoint (Phase 2): passing QC requires a named inspector and
      // a remark, stamped and audited — the one-step approval gate. Any accepted
      // quantity credits Finished Goods immediately once these are provided.
      if (isQC) {
        if (!(req.body.inspector || '').trim())
          throw Object.assign(new Error('Inspector name is required to pass QC'), { status: 400 });
        if (!(req.body.remarks || '').trim())
          throw Object.assign(new Error('An inspection remark is required to pass QC'), { status: 400 });
      }

      // Cutting has NO hard cap — a sealed packet may be intact and the operator
      // is bound to cut the full bundle. He types child print-sheets; we derive
      // the parents actually cut and true-up the warehouse (below). Every other
      // stage keeps the cap and routes overages through the extra-sheet flow.
      let cutVariance = null;
      let mixVariance = null; // per-board result for ANY mix job (a one-board mix is recast into one row)
      let mixRows = null;     // the job_board_mix rows the variance was judged against (ids drive the true-up rewrite)
      let cutXs = 0;          // XS parent sheets issued to THIS cutting stage — the planned board's share of expected
      if (st.stage === 'cutting') {
        const jcRow0 = await oc('SELECT children_per_parent, sheets_issued, order_line_id, gang_run_id FROM job_cards WHERE id=$1', [st.job_card_id]);
        // Multi-board: judge each pile against ITS OWN issued sheets and its
        // own cuts. The issued rows are the truth (written at board issue);
        // plan rows only stand in if a mixed job somehow reached completion
        // without a recorded issue split — stage start refuses that today, so
        // the fallback is belt-and-braces, not a live path.
        if (jcRow0?.order_line_id) {
          mixRows = await mixFor(jcRow0.order_line_id, 'issued', qc);
          if (!mixRows.length) mixRows = await mixFor(jcRow0.order_line_id, 'plan', qc);
          if (!mixRows.length) mixRows = null;
        } else if (jcRow0?.gang_run_id) {
          // A RUN card (order_line_id NULL) stores its mix split across the
          // members (gang-mix.js). For a MERGE run — one product, one child,
          // one pile — those rows re-aggregate into exactly the per-board
          // shape the variance contract above judges: Σ sheets per board,
          // one cuts figure per board. The cuts MUST agree across members
          // (the run-level lock writes one value per board and the split
          // copies it verbatim), so disagreement is corrupted data and the
          // completion refuses rather than average two impositions. member
          // rows ride along on each aggregate for the true-up rewrite, which
          // re-distributes the board's actual parents across them.
          // A GANG-kind card stays wholly legacy — different products share
          // its sheet, so "the run's cuts" is not one number, and its
          // completion contract is untouched.
          const runKind0 = (await oc('SELECT kind FROM gang_runs WHERE id=$1', [jcRow0.gang_run_id]))?.kind;
          if (runKind0 === 'merge') {
            const runLineIds = (await qc(
              'SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jcRow0.gang_run_id]))
              .map(x => x.id);
            const gather = async phase => {
              const flat = [];
              for (const id of runLineIds) flat.push(...await mixFor(id, phase, qc));
              return flat;
            };
            let flat = await gather('issued');
            if (!flat.length) flat = await gather('plan');
            if (flat.length) {
              const byBoard = new Map();
              for (const r of flat) {
                const hit = byBoard.get(r.material_id);
                if (hit) {
                  if (Number(hit.ups) !== Number(r.ups)) {
                    throw new Error(
                      `${r.board_name} carries ${r.ups} cuts on one member and ${hit.ups} on another of the same combined run — the split must hold one cut per board; refusing to complete on corrupted data`);
                  }
                  hit.sheets += Number(r.sheets);
                  hit.member_rows.push({ id: r.id, order_line_id: r.order_line_id, sheets: Number(r.sheets) });
                } else {
                  byBoard.set(r.material_id, {
                    ...r, sheets: Number(r.sheets),
                    member_rows: [{ id: r.id, order_line_id: r.order_line_id, sheets: Number(r.sheets) }],
                  });
                }
              }
              // Planned board first — the same ordering runMixFromMembers and
              // mixFor give every other reader, so the multi-board prompt
              // lists boards in the order the paperwork names them.
              mixRows = [...byBoard.values()].sort((a, b) => (b.role === 'planned') - (a.role === 'planned'));
            }
          }
        }
        // Extra sheets issued to this cutting stage came off the PLANNED board
        // (extrasheets.js resolves eff.board_material_id — the spec-override/
        // product board — and never touches job_board_mix) and bumped
        // jc.sheets_issued, which the legacy path reads and the mix rows do
        // not. Fold them into the planned-board row's expected figure below,
        // or the operator's genuine XS cut reads as a phantom over-cut and the
        // true-up consumes stock a SECOND time (XS already consumed at issue).
        // Predicate mirrors stageReceipt (helpers.js) verbatim: job_stage_id
        // ties the request to this stage, and status='issued' is the only
        // status whose stock has actually left the warehouse — extrasheets.js
        // stamps it in the same tx as its issueWithWriteOn. qty stays in
        // PARENT sheets for cutting (extrasheets.js's child conversion applies
        // only to later stages).
        if (mixRows) {
          const xsRow = await oc(
            `SELECT COALESCE(SUM(COALESCE(cutting_actual_qty, qty)),0)::int AS qty
             FROM extra_sheet_requests WHERE job_stage_id=$1 AND status='issued'`,
            [st.id]);
          cutXs = Number(xsRow?.qty || 0);
        }
        if (mixRows && mixRows.length > 1) {
          // The operator reports children PER BOARD — each pile is a physical
          // fact of its own. One entry per issued board, named by board name
          // (the operator reads names, not ids).
          const sent = Array.isArray(req.body.cut_children) ? req.body.cut_children : [];
          const byBoard = new Map(sent.map(e => [Number(e?.material_id), e?.children]));
          const missing = mixRows.filter(m => !byBoard.has(Number(m.material_id)));
          if (missing.length) throw Object.assign(new Error(
            `This job cut ${mixRows.length} boards — enter the child sheets cut from ${missing.map(m => m.board_name).join(', ')}`),
            { status: 400 });
          for (const m of mixRows) {
            const raw = byBoard.get(Number(m.material_id));
            const n = Number(raw);
            // Integers at the boundary keep mixCuttingVariance in exact parity
            // with cuttingVariance: it pre-rounds each row's children, so a
            // fractional entry could round per board differently than the
            // stage total it must sum to.
            if (raw == null || raw === '' || !Number.isFinite(n) || !Number.isInteger(n) || n < 0)
              throw Object.assign(new Error(
                `Child sheets for ${m.board_name} must be a whole number of sheets (0 or more)`), { status: 400 });
          }
          const totalChildren = mixRows.reduce((s, m) => s + Number(byBoard.get(Number(m.material_id))), 0);
          const declared = qty_out + qty_scrap;
          if (totalChildren !== declared) throw Object.assign(new Error(
            `Per-board child sheets add to ${totalChildren} but output + wastage is ${declared} — they must match`),
            { status: 409 });
          // The planned-role row's expected figure carries the XS parents —
          // the operator's entry for that board covers its XS cut too. An
          // all-substitute mix has no planned row, so cutXs attaches to
          // nothing: the XS board is not in the mix at all, its children have
          // no entry to land in, and the resulting variance fires LOUDLY on
          // whichever entry absorbs them (reason required) rather than being
          // silently credited to a board that never supplied the sheets.
          mixVariance = mixCuttingVariance({ rows: mixRows.map(m => ({
            material_id: m.material_id,
            issued: Number(m.sheets) + (m.role === 'planned' ? cutXs : 0),
            cuts: m.ups,
            children: Number(byBoard.get(Number(m.material_id))) })) });
          if (mixVariance.isVariance && !(req.body.variance_reason || '').trim())
            throw Object.assign(new Error('A reason is required when cutting differs from the job card'), { status: 400 });
        } else {
          // One-board mix: same single-pile math as legacy, but the mix row is
          // the source of truth for both inputs — its `ups` is that board's
          // cuts and its `sheets` is what board issue actually recorded.
          // jc.sheets_issued does NOT follow an issue override (the override
          // rewrites the row, never the card), so the card's figure can be
          // stale the moment the pile issued differs from the plan. A planned-
          // role row adds its XS parents (same rule as the multi-board branch);
          // a one-board SUBSTITUTE mix gets no XS share — XS went to the
          // planned board, which is not in the mix, so an XS cut there
          // surfaces as a loud variance rather than a silent credit to the
          // substitute's pile.
          // No mix at all → the card's own figures, byte-identical legacy path
          // (jc.sheets_issued already includes the XS bump legacy honoured).
          const mixRow = mixRows?.[0] ?? null;
          cutVariance = cuttingVariance({
            qty_out, qty_scrap,
            children_per_parent: mixRow ? mixRow.ups : jcRow0?.children_per_parent,
            sheets_issued: mixRow
              ? Number(mixRow.sheets) + (mixRow.role === 'planned' ? cutXs : 0)
              : jcRow0?.sheets_issued,
          });
          if (cutVariance.isVariance && !(req.body.variance_reason || '').trim())
            throw Object.assign(new Error('A reason is required when cutting differs from the job card'), { status: 400 });
          if (mixRow) {
            // The WRITE goes per-board whenever a mix judged the variance: the
            // mix row names the board that was physically cut, and for a
            // substitute-only mix that is NOT eff.board_material_id — the
            // legacy write block would true up the PLANNED board's stock for a
            // pile that was never touched. Recast the single-pile result as a
            // one-row per-board variance so the write branch below trues THIS
            // board's stock and rewrites THIS row's sheets. The legacy write
            // block is reserved for jobs with no mix at all, where the planned
            // board genuinely is the board that was cut.
            mixVariance = {
              rows: [{ material_id: mixRow.material_id, cpp: cutVariance.cpp,
                       plannedParents: cutVariance.plannedParents, actualParents: cutVariance.actualParents,
                       parentDelta: cutVariance.parentDelta,
                       plannedChildren: cutVariance.plannedChildren, actualChildren: cutVariance.actualChildren }],
              plannedParents: cutVariance.plannedParents, actualParents: cutVariance.actualParents,
              plannedChildren: cutVariance.plannedChildren, actualChildren: cutVariance.actualChildren,
              parentDelta: cutVariance.parentDelta, isVariance: cutVariance.isVariance,
            };
            cutVariance = null; // one carrier per job — the legacy write block must not also run
          }
        }
      } else if (isQC) {
        const consumed = qty_accepted + qty_rejected + qty_rework;
        if (consumed > stQtyIn)
          throw Object.assign(new Error(`Accepted + rejected + rework (${consumed}) exceeds input (${stQtyIn})`), { status: 409 });
      } else {
        // Running balance: a stage can only consume what the previous stage has
        // cumulatively produced. qty_out/qty_scrap here are the FINAL totals for
        // the stage, not a delta, so prior runs are not added again.
        const cap = runCapacity({
          upstreamAvailable: await upstreamAvailable(oc, st.id),
          priorGood: 0, priorScrap: 0, thisGood: qty_out, thisScrap: qty_scrap,
        });
        if (!cap.ok)
          throw Object.assign(new Error(`Output + scrap (${cap.consumed}) exceeds available input (${cap.ceiling})`), { status: 409 });
      }

      const scrap_reason = qty_scrap > 0 ? (req.body.scrap_reason || null) : null;

      // Packing manifest — multi-line factory packing on the pasting station:
      // N full boxes of X each, part boxes, loose pieces. Every job passes
      // through pasting (it is also the packing station), so packing is always
      // recorded here. Each line is stored; the summary lands on the stage for
      // quick reads (back-compatible).
      let pack_boxes = st.stage === 'pasting' && req.body.pack_boxes ? +req.body.pack_boxes : null;
      let pack_qty_per_box = st.stage === 'pasting' && req.body.pack_qty_per_box ? +req.body.pack_qty_per_box : null;
      const packingLines = st.stage === 'pasting' && Array.isArray(req.body.packing_lines)
        ? req.body.packing_lines
            .map(pl => ({
              boxes: Math.max(0, Math.round(+pl.boxes || 0)),
              qty_per_box: Math.max(0, Math.round(+pl.qty_per_box || 0)),
              loose_qty: Math.max(0, Math.round(+pl.loose_qty || 0)),
            }))
            .map(pl => ({ ...pl, total: pl.boxes * pl.qty_per_box + pl.loose_qty }))
            .filter(pl => pl.total > 0)
        : null;
      if (packingLines?.length) {
        for (const pl of packingLines) {
          await qc(`INSERT INTO packing_lines (job_stage_id, boxes, qty_per_box, loose_qty, total)
                    VALUES ($1,$2,$3,$4,$5)`, [st.id, pl.boxes, pl.qty_per_box, pl.loose_qty, pl.total]);
        }
        pack_boxes = packingLines.reduce((s, pl) => s + pl.boxes + (pl.loose_qty > 0 ? 1 : 0), 0);
        const boxLines = packingLines.filter(pl => pl.boxes > 0);
        pack_qty_per_box = boxLines.length === 1 ? boxLines[0].qty_per_box : null;
        const packedTotal = packingLines.reduce((s, pl) => s + pl.total, 0);
        await audit('job_stage', st.id, 'packing_manifest',
          `${packingLines.length} lines — ${packedTotal} pcs in ${pack_boxes} boxes`, qc, req.user.name);
      }
      // Keep stage_runs authoritative. A one-shot completion writes one run; a
      // stage that already has partial runs gets a balancing run for the
      // remainder. QC included: its runs record accepted (good) / rejected
      // (scrap) day by day, and the final inspection reconciles the same way.
      {
        const prior = rollupRuns(await qc(
          'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [st.id]));
        const deltaGood = qty_out - prior.qty_good;
        const deltaScrap = qty_scrap - prior.qty_scrap;
        if (deltaGood !== 0 || deltaScrap !== 0) {
          if (deltaGood < 0 || deltaScrap < 0)
            throw Object.assign(new Error(
              `Closing totals (${qty_out} good / ${qty_scrap} scrap) are below what the run log already records (${prior.qty_good} / ${prior.qty_scrap}). Edit or delete a run instead.`
            ), { status: 409 });
          await qc(
            `INSERT INTO stage_runs (job_stage_id, seq, run_date, qty_good, qty_scrap,
                                     scrap_reason, machine_id, operator, note, created_by)
             VALUES ($1,$2,CURRENT_DATE,$3,$4,$5,$6,$7,$8,$9)`,
            [st.id, (prior.run_count || 0) + 1, deltaGood, deltaScrap,
             deltaScrap > 0 ? scrap_reason : null, st.machine_id,
             req.body.operator || st.operator || req.user?.name || null,
             prior.run_count ? 'closing balance' : null, req.user?.name || null]);
        }
      }
      await qc(`UPDATE job_stages SET status='completed', qty_out=$1, qty_scrap=$2, scrap_reason=$3,
                qty_accepted=$4, qty_rejected=$5, qty_rework=$6, inspector=$7, remarks=$8,
                inspected_at=$9, pack_boxes=$10, pack_qty_per_box=$11, completed_at=now() WHERE id=$12`,
        [qty_out, qty_scrap, scrap_reason, qty_accepted, qty_rejected, qty_rework,
         isQC ? req.body.inspector.trim() : null, req.body.remarks || null,
         isQC ? new Date().toISOString() : null, pack_boxes, pack_qty_per_box, st.id]);
      await audit('job_stage', st.id, isQC ? 'qc' : 'complete',
        isQC ? `QC by ${req.body.inspector.trim()} — accepted=${qty_accepted} rejected=${qty_rejected} rework=${qty_rework}${req.body.remarks ? ` · ${req.body.remarks.trim()}` : ''}${scrap_reason ? ` (${scrap_reason})` : ''}`
             : `${st.stage} out=${qty_out} scrap=${qty_scrap}${scrap_reason ? ` (${scrap_reason})` : ''}`, qc, req.user.name);

      // Auto-return: any shade card issued against THIS job card and still on
      // the press returns to the Vault, Verified, when the printing stage ends.
      // (Shade Card Management module — the dock loop lives on shade_cards now.)
      if (st.stage === 'printing') {
        // Custody lives in shade_card_issues now — the open row IS the holder.
        // This used to write dock_zone, which still exists as a column but is
        // deprecated and read by nothing, so the auto-return silently stopped
        // working: a card issued to printing was never handed back.
        const returned = await qc(`
          UPDATE shade_card_issues SET returned_at=now(), returned_by=$2,
                 received_by=$2, condition='good',
                 remarks=COALESCE(remarks, 'Auto-returned when printing completed')
          WHERE job_card_id=$1 AND returned_at IS NULL
          RETURNING id, shade_card_id, issued_to`, [st.job_card_id, req.user.name]);
        for (const row of returned) {
          await qc(`INSERT INTO shade_card_events (shade_card_id, action, note, user_name)
                    VALUES ($1,'returned',$2,$3)`,
            [row.shade_card_id, `auto-returned from ${row.issued_to} — printing complete`, req.user.name]);
          await qc('UPDATE shade_cards SET updated_at=now() WHERE id=$1', [row.shade_card_id]);
          await audit('shade_card', row.shade_card_id, 'returned',
            'Auto-returned when printing completed', qc, req.user.name);
        }
      }

      // ── Cutting variance: real-time warehouse true-up + register row ────────
      // Board was consumed at START for the planned sheets_issued. Here we
      // consume/refund the delta between planned and the parents actually cut,
      // rewrite sheets_issued / qty_in to the truth, and record the variance.
      // mixVariance carries EVERY mix job now — a one-board mix is recast into
      // a one-row per-board result above — so the legacy block below runs only
      // for jobs with no mix at all, the one case where eff.board_material_id
      // genuinely is the board that was cut. The per-board path trues up each
      // board's own stock and writes one register row per variant board.
      if (mixVariance && mixVariance.isVariance) {
        const jcNo = (await oc('SELECT jc_number FROM job_cards WHERE id=$1', [st.job_card_id]))?.jc_number || `JC#${st.job_card_id}`;
        for (const row of mixVariance.rows) {
          if (!row.parentDelta) continue; // this pile cut clean — nothing to true up, no register row
          const mixRow = mixRows.find(m => Number(m.material_id) === Number(row.material_id));
          const avail = await oc(`
            SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches
            WHERE material_id=$1 AND status='available'`, [row.material_id]);
          const note = `Cutting ${row.parentDelta > 0 ? 'over' : 'under'}-cut on ${jcNo} — ${row.actualParents} vs ${row.plannedParents} parents of ${mixRow?.board_name || `material ${row.material_id}`} (${req.body.variance_reason})`;
          const wo = await adjustBoardStock(row.material_id, row.parentDelta,
            'job_stage', st.id, note, qc, oc,
            { reason: (req.body.variance_reason || '').trim(), user: req.user.name, label: jcNo });
          await qc(`INSERT INTO cutting_discrepancies
                    (job_card_id, job_stage_id, cpp, planned_parents, actual_parents, parent_delta,
                     planned_children, actual_children, board_material_id, board_available_before,
                     reason_code, note, created_by)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [st.job_card_id, st.id, row.cpp, row.plannedParents, row.actualParents,
             row.parentDelta, row.plannedChildren, row.actualChildren,
             row.material_id, Number(avail?.q || 0),
             (req.body.variance_reason || '').trim(),
             [(req.body.variance_note || '').trim() || null, wo?.shortfall ? `written on: ${wo.shortfall}` : null]
               .filter(Boolean).join(' — ') || null,
             req.user.name]);
          await audit('materials', row.material_id, 'cutting_variance',
            `${row.parentDelta > 0 ? 'consumed' : 'refunded'} ${Math.abs(row.parentDelta)} parent sheets (cutting ${jcNo})`, qc, req.user.name);
        }
        // Every judged row's sheets becomes its own board's actualParents —
        // variant or not — so downstream board math (bmp, boardUsed, prints)
        // reads the truth per board, not the issue-time figure. The planned
        // row nets its XS parents back out (actualParents − cutXs): the row
        // keeps meaning "this job's own allocation", and XS stays on its own
        // ledger — extrasheets.js's "the issued row IS the record" contract,
        // which stageReceipt reads separately, so folding XS into the row
        // would double-count every downstream read.
        for (const row of mixVariance.rows) {
          const mixRow = mixRows.find(m => Number(m.material_id) === Number(row.material_id));
          if (!mixRow) continue;
          const target = row.actualParents - (mixRow.role === 'planned' ? cutXs : 0);
          // sheets carries CHECK (sheets > 0): a board cut to zero children —
          // or a planned-board cut smaller than its XS quantity — nets a
          // target ≤ 0 the constraint refuses. Leave the row's sheets alone in
          // that corner rather than 500 the whole completion; the aggregate
          // sheets_issued/qty_in below still carry the true total, and the
          // discrepancy row + stock true-up above already recorded the delta.
          if (mixRow.member_rows) {
            // A MERGE run's board is ONE aggregate over several member rows —
            // the board's trued figure goes back across them PROPORTIONALLY
            // TO THEIR ISSUED SHARES (distributeActualAcrossMembers holds the
            // rule: round half-up per member, clamped, last member takes the
            // exact remainder so the shares sum to the target). A member
            // whose share lands at 0 keeps its old row untouched — the same
            // CHECK (sheets > 0) corner as above, accepted for the same
            // reason: the run-level totals below carry the truth.
            if (target > 0) {
              const memberTargets = distributeActualAcrossMembers(
                target, mixRow.member_rows.map(m => m.sheets));
              for (let i = 0; i < mixRow.member_rows.length; i++) {
                const m = mixRow.member_rows[i];
                if (memberTargets[i] > 0 && Number(m.sheets) !== memberTargets[i])
                  await qc('UPDATE job_board_mix SET sheets=$1 WHERE id=$2', [memberTargets[i], m.id]);
              }
            }
          } else if (target > 0 && Number(mixRow.sheets) !== target)
            await qc('UPDATE job_board_mix SET sheets=$1 WHERE id=$2', [target, mixRow.id]);
        }
        await qc('UPDATE job_cards SET sheets_issued=$1 WHERE id=$2', [mixVariance.actualParents, st.job_card_id]);
        await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [mixVariance.actualParents, st.id]);
        stQtyIn = mixVariance.actualParents; // leftover booking below books from the TRUE parents cut
        await audit('job_stage', st.id, 'cutting_variance',
          `${mixVariance.parentDelta > 0 ? '+' : ''}${mixVariance.parentDelta} parents vs card (${mixVariance.plannedParents}→${mixVariance.actualParents}) — ${req.body.variance_reason}`, qc, req.user.name);
        await audit('job_card', st.job_card_id, 'cutting_variance',
          mixVariance.parentDelta === 0
            ? `cutting rebalanced across boards, total unchanged — ${req.body.variance_reason}`
            : `cutting ${mixVariance.parentDelta > 0 ? 'over' : 'under'} by ${Math.abs(mixVariance.parentDelta)} parents — ${req.body.variance_reason}`,
          qc, req.user.name);
      } else if (cutVariance && cutVariance.isVariance) {
        const jcNo = (await oc('SELECT jc_number FROM job_cards WHERE id=$1', [st.job_card_id]))?.jc_number || `JC#${st.job_card_id}`;
        const eff = await oc(`
          SELECT COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int,
                          p.board_material_id) AS board_material_id
          FROM job_cards jc
          JOIN products p ON p.id = jc.product_id
          LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
          ${GANG_ANCHOR_LINE}
          WHERE jc.id=$1`, [st.job_card_id]);
        const avail = await oc(`
          SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches
          WHERE material_id=$1 AND status='available'`, [eff?.board_material_id]);
        const note = `Cutting ${cutVariance.parentDelta > 0 ? 'over' : 'under'}-cut on ${jcNo} — ${cutVariance.actualParents} vs ${cutVariance.plannedParents} parents (${req.body.variance_reason})`;
        const wo = await adjustBoardStock(eff?.board_material_id, cutVariance.parentDelta,
          'job_stage', st.id, note, qc, oc,
          { reason: (req.body.variance_reason || '').trim(), user: req.user.name, label: jcNo });
        await qc('UPDATE job_cards SET sheets_issued=$1 WHERE id=$2', [cutVariance.actualParents, st.job_card_id]);
        await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [cutVariance.actualParents, st.id]);
        stQtyIn = cutVariance.actualParents; // leftover booking below books from the TRUE parents cut
        await qc(`INSERT INTO cutting_discrepancies
                  (job_card_id, job_stage_id, cpp, planned_parents, actual_parents, parent_delta,
                   planned_children, actual_children, board_material_id, board_available_before,
                   reason_code, note, created_by)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [st.job_card_id, st.id, cutVariance.cpp, cutVariance.plannedParents, cutVariance.actualParents,
           cutVariance.parentDelta, cutVariance.plannedChildren, cutVariance.actualChildren,
           eff?.board_material_id, Number(avail?.q || 0),
           (req.body.variance_reason || '').trim(),
           [(req.body.variance_note || '').trim() || null, wo?.shortfall ? `written on: ${wo.shortfall}` : null]
             .filter(Boolean).join(' — ') || null,
           req.user.name]);
        await audit('job_stage', st.id, 'cutting_variance',
          `${cutVariance.parentDelta > 0 ? '+' : ''}${cutVariance.parentDelta} parents vs card (${cutVariance.plannedParents}→${cutVariance.actualParents}) — ${req.body.variance_reason}`, qc, req.user.name);
        await audit('job_card', st.job_card_id, 'cutting_variance',
          `cutting ${cutVariance.parentDelta > 0 ? 'over' : 'under'} by ${Math.abs(cutVariance.parentDelta)} parents — ${req.body.variance_reason}`, qc, req.user.name);
        if (eff?.board_material_id)
          await audit('materials', eff.board_material_id, 'cutting_variance',
            `${cutVariance.parentDelta > 0 ? 'consumed' : 'refunded'} ${Math.abs(cutVariance.parentDelta)} parent sheets (cutting ${jcNo})`, qc, req.user.name);
      }

      // Bank the planned leftover offcut — booked once per job card, from the
      // ACTUAL parents cut (qty_in), not the planned figure. Idempotent via
      // the LO-<jc_number> batch_no, so retries and stage adjustments can't
      // double-book. Declined/absent plan = no-op.
      if (st.stage === 'cutting' && st.job_card_id) {
        const jcForLeftover = await oc('SELECT order_line_id, gang_run_id, jc_number FROM job_cards WHERE id=$1', [st.job_card_id]);
        // A run card resolves its run the same way the die-cut split below
        // does — read, never inferred from route shape — because runs part
        // ways here: the ones that banked confirm, the rest skip. The rule is
        // runBanksLeftover's, imported rather than re-spelled, so the confirm
        // can never disagree with the lock about which runs bank.
        const leftoverRun = !jcForLeftover?.order_line_id && jcForLeftover?.gang_run_id
          ? await oc('SELECT kind, layout_mode FROM gang_runs WHERE id=$1', [jcForLeftover.gang_run_id])
          : null;
        if (!jcForLeftover?.order_line_id && !runBanksLeftover(leftoverRun)) {
          // ── A SEPARATE-LAYOUT gang confirms PER MEMBER ─────────────────
          //
          // Its parent card carries N impositions, so there is no run-level
          // strip to true up — but every member has its own, banked at the
          // lock through the LINE's own v2 plan (leftover_plan on the member's
          // row, batch LO-PLAN-<lineId>-<materialId>). So the confirm walks the
          // members and settles each one against ITS OWN share of the parents
          // this card actually cut.
          //
          // The split is by planned parent sheets, the same proportion the plan
          // lock issued them in — distributeActualAcrossMembers, which the mixed
          // true-up already uses, so a short cut is absorbed the same way here
          // as everywhere else and the shares still sum to exactly stQtyIn.
          //
          // Confirmed keys carry the LINE as well as the board: two members of
          // one run can sit on the same board and would otherwise collide on
          // LO-<jc>-<mat>, silently confirming one and dropping the other.
          const memberLines = jcForLeftover?.gang_run_id ? await qc(
            `SELECT id, leftover_plan, parent_sheets_required
               FROM order_lines WHERE gang_run_id=$1 ORDER BY id`,
            [jcForLeftover.gang_run_id]) : [];
          const memberPlans = memberLines.map(m => ({
            ...m,
            plan: typeof m.leftover_plan === 'string' ? JSON.parse(m.leftover_plan) : m.leftover_plan,
          }));
          if (memberPlans.some(m => m.plan?.version === 2 && m.plan.rows?.length)) {
            const shares = distributeActualAcrossMembers(
              stQtyIn, memberPlans.map(m => Number(m.parent_sheets_required) || 0));
            for (let mi = 0; mi < memberPlans.length; mi++) {
              const m = memberPlans[mi];
              const rows = m.plan?.version === 2 && Array.isArray(m.plan.rows) ? m.plan.rows : [];
              if (!rows.length) continue;
              // And within a member, across the boards it drew from — by the
              // sheets each was planned to supply.
              const perBoard = distributeActualAcrossMembers(
                shares[mi] || 0, rows.map(r => Number(r.est_sheets) || 0));
              for (let ri = 0; ri < rows.length; ri++) {
                const row = rows[ri];
                const planNo = `LO-PLAN-${m.id}-${row.material_id}`;
                const confirmedNo = `LO-${jcForLeftover.jc_number}-${m.id}-${row.material_id}`;
                const already = await oc('SELECT id FROM stock_batches WHERE batch_no=$1', [confirmedNo]);
                if (already) continue;                     // retried complete — idempotent
                const pb = await oc('SELECT * FROM stock_batches WHERE batch_no=$1', [planNo]);
                if (!pb) continue;                         // nothing was banked for this board
                if (!(Number(pb.initial_qty) > 0 || Number(pb.qty) > 0)) continue;  // swept — dead record
                const actualQty = (row.strips_per_parent || 1) * (perBoard[ri] || 0);
                const delta = actualQty - Number(pb.initial_qty);
                const newQty = Math.max(0, Number(pb.qty) + delta);
                await qc(`UPDATE stock_batches SET qty=$1, initial_qty=$2, batch_no=$3, status=$4 WHERE id=$5`,
                  [newQty, actualQty, confirmedNo, newQty > 0 ? 'available' : 'exhausted', pb.id]);
                if (delta !== 0)
                  await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                            VALUES ($1,$2,'leftover_in',$3,'job_stage',$4,$5)`,
                    [pb.material_id, pb.id, delta, st.id,
                     `Leftover trued up ${pb.initial_qty}→${actualQty} (actual cut) — ${jcForLeftover.jc_number} line ${m.id}`]);
                await audit('materials', pb.material_id, 'leftover_in',
                  `confirmed ${actualQty} sheets (planned ${pb.initial_qty}) — ${jcForLeftover.jc_number} line ${m.id}`,
                  qc, req.user.name);
              }
            }
          }
        } else if (!jcForLeftover?.order_line_id) {
          // A MERGE run is one product on one pile, so its offcut has full
          // product identity and confirms exactly as a line's v2 plan does —
          // except the record of what was banked is the LO-PLAN-RUN batches
          // themselves (there is deliberately no leftover_plan JSON on
          // gang_runs), so the confirm walks the live batches instead of
          // plan.rows. Each board's batch trues up to spp × ITS OWN actual
          // parents — the per-board variance rows when a mix judged this
          // completion (they always exist for a mixed run card), else the
          // board's aggregated issued sheets — and renames to LO-<jc>-<mat>,
          // the same three-way contract as confirmLeftover below: already
          // confirmed → idempotent no-op; plan batch → true-up + rename;
          // no batch → nothing was banked, nothing to do (a run has no
          // legacy fresh-book arm — no batch IS the record of "not banked").
          // spp is 1 by construction today: both strip derivations
          // (leftoverStrips / chosenStrips) only ever yield one strip per
          // parent, and the lock banked spp × parents with that same 1. A
          // future multi-strip geometry must store spp somewhere the run can
          // read back — the line path keeps it in leftover_plan.
          const runPrefix = `LO-PLAN-RUN-${jcForLeftover.gang_run_id}-`;
          const runPlanBatches = await qc(
            `SELECT * FROM stock_batches WHERE batch_no LIKE $1 ORDER BY id`, [`${runPrefix}%`]);
          // Per-board parent sheets for THIS confirm, for the runs the
          // aggregated mixRows above does not speak for.
          //
          // That aggregation is merge-only on purpose — a gang card's cutting
          // variance is deliberately legacy, and widening it would rewrite the
          // floor's completion contract for every gang. So a SHARED-LAYOUT
          // gang's boards are summed here instead, straight off the members'
          // own rows: a read for the leftover confirm alone, touching neither
          // the variance nor the consumption. It lands on the same fallback
          // rung a merge already uses when no variance row exists — the
          // board's issued sheets.
          //
          // Null when the run carries no mix at all, which is the ordinary
          // case this wave opened up: the card drew its whole issue off the
          // one planned board, so that board's actual parents ARE the card's.
          let runMixByBoard = null;
          if (!mixRows) {
            const runLineIds = (await qc(
              'SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id',
              [jcForLeftover.gang_run_id])).map(x => x.id);
            const flat = [];
            for (const id of runLineIds) flat.push(...await mixFor(id, 'issued', qc));
            if (!flat.length) {
              for (const id of runLineIds) flat.push(...await mixFor(id, 'plan', qc));
            }
            if (flat.length) {
              runMixByBoard = new Map();
              for (const rr of flat) {
                const k = Number(rr.material_id);
                runMixByBoard.set(k, (runMixByBoard.get(k) || 0) + Number(rr.sheets || 0));
              }
            }
          }
          for (const pb of runPlanBatches) {
            const mid = Number(String(pb.batch_no).slice(runPrefix.length));
            if (!Number.isFinite(mid)) continue;
            // A swept bank (toggled off / plan changed — unbankRunLeftover
            // zeroes qty AND initial_qty) is dead record, not a planned
            // strip: confirming it would resurrect stock the planner sent
            // to waste. A live bank consumed to zero by another job keeps
            // its initial_qty and trues up through the delta as usual.
            if (!(Number(pb.initial_qty) > 0 || Number(pb.qty) > 0)) continue;
            const vRow = mixVariance?.rows.find(x => Number(x.material_id) === mid);
            const issuedRow = mixRows?.find(x => Number(x.material_id) === mid);
            const actualParents = vRow ? vRow.actualParents
              : issuedRow ? Math.round(Number(issuedRow.sheets) || 0)
              : runMixByBoard
                // Mixed run the aggregation does not cover (a shared gang):
                // absent from the mix means nothing was cut of that board, so
                // the bank is stale — the same verdict `null` carries below.
                ? (runMixByBoard.has(mid) ? Math.round(runMixByBoard.get(mid)) : null)
                // No mix at all: one board, and stQtyIn is already the TRUE
                // parents cut (both variance arms above assign it for exactly
                // this booking). The sweep leaves at most one live batch on an
                // unmixed run, so this cannot mis-credit a second board.
                : Math.round(Number(stQtyIn) || 0);
            if (actualParents == null) continue; // board absent from the issue — stale bank, nothing was cut of it
            const confirmedNo = `LO-${jcForLeftover.jc_number}-${mid}`;
            const already = await oc('SELECT id FROM stock_batches WHERE batch_no=$1', [confirmedNo]);
            if (already) continue; // confirmed on a prior complete/retry — idempotent no-op
            const actualQty = 1 * actualParents;
            // The delta preserves any qty already consumed off the batch —
            // same arithmetic as confirmLeftover's plan-batch arm.
            const delta = actualQty - Number(pb.initial_qty);
            const newQty = Math.max(0, Number(pb.qty) + delta);
            await qc(`UPDATE stock_batches SET qty=$1, initial_qty=$2, batch_no=$3, status=$4 WHERE id=$5`,
              [newQty, actualQty, confirmedNo, newQty > 0 ? 'available' : 'exhausted', pb.id]);
            if (delta !== 0)
              await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                        VALUES ($1,$2,'leftover_in',$3,'job_stage',$4,$5)`,
                [pb.material_id, pb.id, delta, st.id,
                 `Leftover trued up ${pb.initial_qty}→${actualQty} (actual cut) — ${jcForLeftover.jc_number}`]);
            await audit('materials', pb.material_id, 'leftover_in',
              `confirmed ${actualQty} sheets (planned ${pb.initial_qty}) — ${jcForLeftover.jc_number}`, qc, req.user.name);
          }
        } else {
        const lp = await oc(`
          SELECT ol.leftover_plan, jc.jc_number,
                 COALESCE((ol.spec_override->>'board_material_id')::int, p.board_material_id) AS board_material_id
          FROM job_cards jc JOIN order_lines ol ON ol.id=jc.order_line_id
          JOIN products p ON p.id=ol.product_id WHERE jc.id=$1`, [st.job_card_id]);
        const plan = typeof lp?.leftover_plan === 'string' ? JSON.parse(lp.leftover_plan) : lp?.leftover_plan;
        // One confirm, shared by the legacy single-plan branch and the v2
        // per-board branch so the three-way logic can never drift between
        // them: already confirmed → idempotent no-op; plan-lock batch →
        // true-up to the actual cut and flip planned → confirmed (rename);
        // neither → legacy fresh booking at complete.
        const confirmLeftover = async ({ planNo, confirmedNo, actualQty, strip, boardMaterialId }) => {
          const already = await oc('SELECT id FROM stock_batches WHERE batch_no=$1', [confirmedNo]);
          const planBatch = await oc('SELECT * FROM stock_batches WHERE batch_no=$1', [planNo]);
          if (already) {
            // Confirmed on a prior complete/retry — idempotent no-op.
          } else if (planBatch) {
            // Planned at plan-lock → true it up to the ACTUAL parents cut and
            // flip it from "planned" to "confirmed" (rename to LO-<jc>). The
            // delta preserves any qty already consumed off the batch.
            const delta = actualQty - Number(planBatch.initial_qty);
            const newQty = Math.max(0, Number(planBatch.qty) + delta);
            await qc(`UPDATE stock_batches SET qty=$1, initial_qty=$2, batch_no=$3, status=$4 WHERE id=$5`,
              [newQty, actualQty, confirmedNo, newQty > 0 ? 'available' : 'exhausted', planBatch.id]);
            if (delta !== 0)
              await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                        VALUES ($1,$2,'leftover_in',$3,'job_stage',$4,$5)`,
                [planBatch.material_id, planBatch.id, delta, st.id,
                 `Leftover trued up ${planBatch.initial_qty}→${actualQty} (actual cut) — ${lp.jc_number}`]);
            await audit('materials', planBatch.material_id, 'leftover_in',
              `confirmed ${actualQty} sheets (planned ${planBatch.initial_qty}) — ${lp.jc_number}`, qc, req.user.name);
          } else {
            // Legacy: opted in without a plan-lock bank — book fresh at complete.
            const srcBoard = await oc('SELECT * FROM materials WHERE id=$1', [boardMaterialId]);
            const master = await findOrCreateLeftoverMaster(srcBoard, strip, qc, oc);
            const [loBatch] = await qc(`
              INSERT INTO stock_batches (material_id, batch_no, qty, initial_qty, unit, status)
              VALUES ($1,$2,$3,$3,'sheets','available') RETURNING id`, [master.id, confirmedNo, actualQty]);
            await qc(`INSERT INTO stock_movements (material_id, batch_id, type, qty, ref_type, ref_id, note)
                      VALUES ($1,$2,'leftover_in',$3,'job_stage',$4,$5)`,
              [master.id, loBatch.id, actualQty, st.id,
               `Leftover ${strip.l}×${strip.w}" banked from ${lp.jc_number}`]);
            await audit('materials', master.id, 'leftover_in',
              `${actualQty} sheets ${strip.l}×${strip.w}" from ${lp.jc_number}`, qc, req.user.name);
          }
        };
        if (plan?.push && plan.strip) {
          await confirmLeftover({
            planNo: `LO-PLAN-${jcForLeftover.order_line_id}`,
            confirmedNo: `LO-${lp.jc_number}`,
            actualQty: (plan.strips_per_parent || 1) * stQtyIn,
            strip: plan.strip,
            boardMaterialId: lp.board_material_id,
          });
        } else if (plan?.version === 2 && Array.isArray(plan.rows)) {
          // v2: one strip per mix row (written at plan-save by the chosen-cuts
          // wave — presence in rows[] IS the opt-in). Each board confirms its
          // own batch, sized by ITS OWN parents actually cut: the per-board
          // variance rows when they ran; a one-row mix's trued stage figure;
          // else the sheets that board was issued with.
          for (const row of plan.rows) {
            if (!row?.material_id || !row.strip) continue; // malformed row banks nothing
            const mid = Number(row.material_id);
            const vRow = mixVariance?.rows.find(x => Number(x.material_id) === mid);
            const issuedRow = mixRows?.find(x => Number(x.material_id) === mid);
            const actualParents = vRow ? vRow.actualParents
              : mixRows?.length === 1 && issuedRow ? stQtyIn // one-row mix: stQtyIn IS this board's trued figure
              : issuedRow ? Math.round(Number(issuedRow.sheets) || 0)
              : null;
            if (actualParents == null) continue; // board absent from the issue — stale plan row, nothing was cut of it
            await confirmLeftover({
              planNo: `LO-PLAN-${jcForLeftover.order_line_id}-${mid}`,
              confirmedNo: `LO-${lp.jc_number}-${mid}`,
              actualQty: (row.strips_per_parent || 1) * actualParents,
              strip: row.strip,
              boardMaterialId: mid,
            });
          }
        }
        }
      }

      // Wastage hits the movement ledger — production scrap is visible in the warehouse.
      if (qty_scrap > 0) {
        const jcRow = await oc('SELECT product_id FROM job_cards WHERE id=$1', [st.job_card_id]);
        await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,'wastage',$2,'job_stage',$3,$4)`,
          [jcRow.product_id, -qty_scrap, st.id,
           `${st.stage.replace('_', ' ')} wastage (${st.unit})${scrap_reason ? ` — ${scrap_reason}` : ''}`]);
      }

      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [st.job_card_id]);
      const last = await oc('SELECT MAX(seq) AS mx FROM job_stages WHERE job_card_id=$1', [jc.id]);
      // A gang parent hands over to per-product child cards here; a COMBINED
      // RUN (kind='merge') deliberately does not — one product, one pile, the
      // same card carries on to QC. The kind is read rather than inferred from
      // the route shape, so a product whose route happens to END at die
      // cutting can never split a combined run by coincidence.
      const runKind = jc.gang_run_id
        ? (await oc('SELECT kind FROM gang_runs WHERE id=$1', [jc.gang_run_id]))?.kind
        : null;
      // A PART of a carton made in parts ends here (carton-parts.js). Its die-cut
      // sheets become pieces on the part card — no FG: a part is not a saleable
      // carton — and the carton's pasting card is made once EVERY part is
      // die-cut (contract C4/C5). qty_out is this stage's good count, the same
      // figure the ordinary close below credits to FG. Looked up only for a
      // route's last stage when it is die cutting — the one completion
      // shouldJoinAtDieCut can answer yes to.
      const partOf = jc.order_line_id && st.seq === last.mx && st.stage === 'die_cutting'
        ? (await oc('SELECT part_of_line_id FROM order_lines WHERE id=$1', [jc.order_line_id]))?.part_of_line_id
        : null;
      if (shouldSplitAtDieCut({
        isLastStage: st.seq === last.mx, stage: st.stage,
        gangRunId: jc.gang_run_id, orderLineId: jc.order_line_id, runKind,
      })) {
        await splitGangParentJob(jc.id, qc, oc, req.user.name);
      } else if (shouldJoinAtDieCut({ isLastStage: st.seq === last.mx, stage: st.stage, partOfLineId: partOf })) {
        await closePartCard(jc, qty_out, qc, oc, req.user.name);
        await maybeCreateAssemblyCard(partOf, qc, oc, req.user.name);
      } else if (st.seq === last.mx) {
        const tot = await oc(`SELECT COALESCE(SUM(qty_scrap),0)::int AS s FROM job_stages WHERE job_card_id=$1`, [jc.id]);
        // Only QC-accepted quantity becomes Finished Goods.
        await qc(`UPDATE job_cards SET status='closed', qty_produced=$1, qty_scrap=$2,
                  fg_location=COALESCE(fg_location,'FG-STORE'), closed_at=now() WHERE id=$3`,
          [qty_out, tot.s, jc.id]);
        await fgReceipt(jc.product_id, qty_out, 'job_card', jc.id, qc);
        // Every sales order on the card becomes 'produced' — one line for a
        // plain card, every member for a combined run (closeRunLines).
        await closeRunLines(jc, qc, oc, req.user.name);
        await audit('job_card', jc.id, 'closed', `FG ${qty_out} accepted (batch ${jc.jc_number})`, qc, req.user.name);
      }
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

// ── Unified Sort & Paste completion ─────────────────────────────────────────
// One atomic action that finishes BOTH the sorting and pasting stages of a job:
//   1. Sorting waste gate — sorted waste is captured and the sorted-good pool
//      (received − waste) is what pasting must consume.
//   2. Hybrid pasting — one or more rows, each pasted by machine, by hand, by
//      both on the same pieces (sequential side-paste → hand-lock), or split
//      across the two. Every row obeys  input = good + waste; the rows together
//      must cover exactly the sorted-good pool.
// The two job_stages stay separate in the ledger (FG / QC / timeline / adjust
// are unchanged) — the merge is on the operator's screen and in this one tx.

// Reconcile one grid row → good_qty, enforcing the per-method equation.
//
// The distinction that matters: `machine_manual` is SEQUENTIAL (one pile, two
// steps) and `split` is PARALLEL (two piles). They collect the same two numbers
// and must never share arithmetic — summing a sequential row would turn 30,000
// side-pasted-then-hand-locked cartons into 59,000.
export function reconcilePastingRow(row, i) {
  const method = row.method;
  // Not const: an over-delivered row raises its own input, and a miscounted
  // machine step is corrected up to the hand step (both below).
  let input = Math.max(0, Math.round(+row.input_qty || 0));
  let auto = Math.max(0, Math.round(+row.auto_qty || 0));
  const manual = Math.max(0, Math.round(+row.manual_qty || 0));
  const waste = Math.max(0, Math.round(+row.waste_qty || 0));
  const bad = msg => { throw Object.assign(new Error(`Pasting row ${i + 1}: ${msg}`), { status: 400 }); };
  // A stream with no pieces carries no name — otherwise switching the method
  // leaves a stale operator on the row, reading as though that person worked it.
  const who = (v, qty) => { const s = String(v ?? '').trim(); return qty > 0 && s ? s : null; };
  let good;
  // A hand step that locked MORE than the machine side-pasted is not a lie, it
  // is a miscount: you cannot lock a piece that was never pasted, so the machine
  // figure is the wrong one. Raise it to match and REPORT the correction rather
  // than blocking the operator — the plant rule here is soft, never a gate.
  let stepCorrection = null;
  if (method === 'machine_manual' && manual > auto) {
    stepCorrection = { from: auto, to: manual, delta: manual - auto };
    auto = manual;
  }
  if (method === 'machine') { if (manual) bad('a machine-only row cannot carry a hand quantity'); good = auto; }
  else if (method === 'manual') { if (auto) bad('a hand-only row cannot carry a machine quantity'); good = manual; }
  else if (method === 'machine_manual') {
    // The row's output is what came off the LAST step. The two counts were
    // forced equal before, which silently assumed nothing is ever lost at the
    // lock step — so "side-pasted 30,000, hand-locked 29,000, 1,000 wasted"
    // could not be recorded at all. The gap between them IS the waste.
    good = manual;
  }
  else if (method === 'split') { good = auto + manual; }
  else bad('unknown pasting method');
  if (input <= 0) bad('input must be greater than zero');
  // OVER-production is absorbed, not rejected: more pieces reached the bench
  // than the paperwork predicted, and the row admits what it really consumed.
  // UNDER is still an error — pieces that entered and did not come out went
  // somewhere, and the form must declare them as waste.
  if (good + waste > input) input = good + waste;
  if (input !== good + waste) bad(`input ${input} must equal good ${good} + waste ${waste}`);
  return {
    input_qty: input, method, auto_qty: auto, manual_qty: manual, waste_qty: waste,
    step_correction: stepCorrection,
    waste_reason: waste > 0 ? (row.waste_reason || null) : null,
    auto_machine_id: row.auto_machine_id ? +row.auto_machine_id : null, good_qty: good,
    // Per stream, because one job routinely has two: the machine operator on
    // staff and a manual contractor working the other half of the same batch.
    auto_operator: who(row.auto_operator, auto),
    manual_operator: who(row.manual_operator, manual),
  };
}

r.post('/sort-paste/:jobCardId/complete', canRun, async (req, res, next) => {
  try {
    const out = await tx(async (qc, oc) => {
      const user = req.user.name;
      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.jobCardId]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      const sortSt = await oc(`SELECT * FROM job_stages WHERE job_card_id=$1 AND stage='sorting' FOR UPDATE`, [jc.id]);
      const pasteSt = await oc(`SELECT * FROM job_stages WHERE job_card_id=$1 AND stage='pasting' FOR UPDATE`, [jc.id]);
      if (!sortSt || !pasteSt) throw Object.assign(new Error('This job has no Sort & Paste stages'), { status: 409 });
      if (pasteSt.status === 'completed') throw Object.assign(new Error('Pasting is already completed for this job'), { status: 409 });

      // Read BEFORE Phase 1 touches it. Phase 1 writes sorting's own closing
      // balance run, so by Phase 2 this log reads the full pool and counting it
      // as pasted work would inflate pasting to 15,000 on a 10,200 job. What
      // Phase 2 needs is the day counts the OPERATOR entered, and only those.
      const sortingDayCounts = rollupRuns(await qc(
        'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [sortSt.id]));

      // ── Phase 1: Sorting + mandatory waste gate ──────────────────────────────
      let sortedGood;
      // Kept out of the branch below because the discrepancy register needs both
      // after the fact: what the paperwork expected, and the sorting waste that
      // has to be re-added when the pool is raised to the true count.
      let sortedWasteFinal = 0;
      if (sortSt.status === 'completed') {
        sortedGood = sortSt.qty_out;                       // already sorted — go straight to pasting
      } else {
        if (!['in_progress', 'partially_completed'].includes(sortSt.status))
          throw Object.assign(new Error('Start the Sort & Paste run before completing it'), { status: 409 });
        const sortReceipt = await stageReceipt(oc, sortSt.id);
        const prev = sortReceipt.prev;
        // Same rule as /complete: a partially-counted upstream feeds Sort &
        // Paste at its counted-so-far figure; only a silent upstream blocks.
        if (prev && prev.status !== 'completed' && (prev.qty_out == null || prev.qty_out <= 0))
          throw Object.assign(new Error(
            `"${prev.stage.replace('_', ' ')}" hasn't recorded any output yet — record a count there first`), { status: 409 });
        let sortIn = sortSt.qty_in;
        if (prev || sortIn == null) {
          sortIn = sortReceipt.live;                        // stamp the live receipt, as /complete does
          await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [sortIn, sortSt.id]);
        }
        if (sortIn == null) throw Object.assign(new Error('Cannot determine the quantity entering sorting'), { status: 409 });
        const sortedWaste = Math.max(0, Math.round(+req.body.sorted_waste || 0));
        // Waste above the receipt is the same over-count case as any other here:
        // the bench had more in front of it than the paperwork said.
        if (sortedWaste > 0 && !(req.body.sorted_waste_reason || '').trim())
          throw Object.assign(new Error('A rejection reason is required for the sorted waste'), { status: 400 });
        sortedGood = Math.max(0, sortIn - sortedWaste);
        sortedWasteFinal = sortedWaste;
        const sortReason = sortedWaste > 0 ? req.body.sorted_waste_reason : null;
        // Balancing run — the run log stays the authoritative day-wise record.
        {
          const prior = rollupRuns(await qc(
            'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [sortSt.id]));
          // The day log is the operator's own count of what he actually handled.
          // If the upstream-derived pool comes out BELOW it, the pool is the
          // stale figure, not the log — so the pool is raised to the log rather
          // than the completion being refused. (Every other station still
          // refuses; this station has no hard quantity gate.)
          if (sortedGood < prior.qty_good) {
            const overLog = prior.qty_good - sortedGood;
            const pctLog = sortedGood > 0 ? Math.round((overLog / sortedGood) * 10000) / 100 : null;
            await qc(`INSERT INTO stage_discrepancies (job_card_id, job_stage_id, stage, kind,
                        expected_qty, actual_qty, delta_qty, delta_pct, operator, note, created_by)
                      VALUES ($1,$2,'sorting','over_receipt',$3,$4,$5,$6,$7,$8,$9)`,
              [jc.id, sortSt.id, sortedGood, prior.qty_good, overLog, pctLog, sortSt.operator || user,
               `day log records ${prior.qty_good} against a ${sortedGood} pool — pool raised to the log`, user]);
            sortedGood = prior.qty_good;
          }
          const dGood = sortedGood - prior.qty_good, dScrap = sortedWaste - prior.qty_scrap;
          if (dScrap < 0)
            throw Object.assign(new Error(
              `Sorting waste (${sortedWaste}) is below what the day log already records (${prior.qty_scrap}). Edit or delete a day count instead.`
            ), { status: 409 });
          if (dGood !== 0 || dScrap !== 0)
            await qc(`INSERT INTO stage_runs (job_stage_id, seq, run_date, qty_good, qty_scrap,
                        scrap_reason, machine_id, operator, note, created_by)
                      VALUES ($1,$2,CURRENT_DATE,$3,$4,$5,$6,$7,$8,$9)`,
              [sortSt.id, (prior.run_count || 0) + 1, dGood, dScrap,
               dScrap > 0 ? sortReason : null, sortSt.machine_id,
               sortSt.operator || user, prior.run_count ? 'closing balance' : null, user]);
        }
        // `sorted_by` is a LIST — a job is routinely sorted by two or three men
        // at once, and the stage's single operator field would otherwise credit
        // the first of them with all of it. Stored as the joined names so no
        // schema change is needed; absent, the existing operator stands.
        const sortedBy = (req.body.sorted_by || '').trim() || null;
        await qc(`UPDATE job_stages SET status='completed', qty_out=$1, qty_scrap=$2, scrap_reason=$3,
                  operator=COALESCE($4, operator), completed_at=now() WHERE id=$5`,
          [sortedGood, sortedWaste, sortReason, sortedBy, sortSt.id]);
        if (sortedWaste > 0) {
          await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                    VALUES ($1,'wastage',$2,'job_stage',$3,$4)`,
            [jc.product_id, -sortedWaste, sortSt.id, `sorting wastage (${sortSt.unit})${sortReason ? ` — ${sortReason}` : ''}`]);
        }
        await audit('job_stage', sortSt.id, 'complete',
          `sorting out=${sortedGood} scrap=${sortedWaste}${sortReason ? ` (${sortReason})` : ''}`, qc, user);
      }

      // ── Phase 2: Hybrid pasting ──────────────────────────────────────────────
      const rawRows = Array.isArray(req.body.rows) ? req.body.rows : [];
      if (!rawRows.length) throw Object.assign(new Error('At least one pasting row is required'), { status: 400 });
      const rows = rawRows.map(reconcilePastingRow);
      const totalInput = rows.reduce((s, r) => s + r.input_qty, 0);
      // Over-delivery is a COUNTING FACT, not an error. More cartons routinely
      // reach the bench than the sheet maths predicted (die cutting yields 14,200
      // PRODUCED AND WASTED ARE COUNTED, NOT DERIVED.
      //
      // Anik's rule: "qty produced 5200, wasted 200 in sorting, 100 in pasting —
      // consider 5200 as final and wastage as wastage." So the three figures are
      // independent counts, and the received pool is context, not an equation to
      // satisfy. Waste used to be the SHORTFALL against that pool, which meant a
      // man who simply had not finished yet watched the remainder booked as
      // scrap. Nothing is reconciled against the pool here any more and nothing
      // is refused for failing to reach it.
      //
      // The rows are the CLOSING DAY'S work, not the stage's running total: the
      // day counts already hold what was made before, each with its own bench,
      // man and boxes.
      // A day count on THIS station is pasted work, wherever it was filed.
      //
      // Sorting and pasting are one pass over the same cartons here, and the day
      // count form asks for "TODAY's pasted good" and names a pasting machine
      // and a pasting man. But it posts to whichever stage is open — sorting,
      // until sorting closes — so the pasting log read below was empty and the
      // closing form asked for the whole pool a second time: 5,400 recorded,
      // then 10,200 demanded against a 10,200 receipt.
      //
      // Counting the sorting log here does NOT double count. The two stages
      // measure the same cartons at two moments: sorting ends at 10,200 (its own
      // balancing run above), and pasting ends at 5,400 already done + the 4,800
      // balance the operator now types. Both totals are 10,200, which is right —
      // every carton was sorted, and every carton was pasted.
      const priorPasteRuns = rollupRuns(await qc(
        'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [pasteSt.id]));
      const priorPaste = {
        qty_good: (priorPasteRuns.qty_good || 0) + (sortingDayCounts.qty_good || 0),
        qty_scrap: priorPasteRuns.qty_scrap || 0,
      };
      const todayGood = rows.reduce((s2, r) => s2 + r.good_qty, 0);
      // Pasting waste is one figure for the run, entered by the operator, not a
      // per-row residual.
      const todayPasteWaste = Math.max(0, Math.round(+req.body.paste_waste || 0))
        + rows.reduce((s2, r) => s2 + r.waste_qty, 0);
      const pasteGood = (priorPaste.qty_good || 0) + todayGood;
      const pasteWaste = (priorPaste.qty_scrap || 0) + todayPasteWaste;
      // What actually passed sorting is what reached the paster: the good plus
      // whatever the paster then spoiled. Sorting's own waste is its own figure.
      sortedGood = pasteGood + pasteWaste;
      const pasteReason = (req.body.paste_waste_reason || '').trim()
        || rows.find(r => r.waste_reason)?.waste_reason
        || (pasteWaste > 0 ? 'Pasting wastage' : null);

      // Any referenced auto machine must be a pasting workstation.
      for (const rr of rows) {
        if (rr.auto_machine_id) {
          const m = await oc('SELECT type FROM machines WHERE id=$1', [rr.auto_machine_id]);
          if (!m || m.type !== 'pasting') rr.auto_machine_id = null;
        }
      }
      let pasteMachine = req.body.paste_machine_id ? +req.body.paste_machine_id
        : (rows.find(r => r.auto_machine_id)?.auto_machine_id ?? null);
      if (pasteMachine) {
        const m = await oc('SELECT type FROM machines WHERE id=$1', [pasteMachine]);
        if (!m || m.type !== 'pasting') pasteMachine = null;
      }
      const pasteOperator = req.body.paste_operator || pasteSt.operator || sortSt.operator || user;

      // Pasting balancing run — day counts logged while pasting was under way
      // reconcile against the final row grid exactly like /complete does.
      {
        const prior = rollupRuns(await qc(
          'SELECT qty_good, qty_scrap, run_date FROM stage_runs WHERE job_stage_id=$1', [pasteSt.id]));
        const dGood = pasteGood - prior.qty_good, dScrap = pasteWaste - prior.qty_scrap;
        if (dGood < 0 || dScrap < 0)
          throw Object.assign(new Error(
            `Pasting totals (${pasteGood} good / ${pasteWaste} waste) are below what the day log already records (${prior.qty_good} / ${prior.qty_scrap}). Edit or delete a day count instead.`
          ), { status: 409 });
        if (dGood !== 0 || dScrap !== 0)
          await qc(`INSERT INTO stage_runs (job_stage_id, seq, run_date, qty_good, qty_scrap,
                      scrap_reason, machine_id, operator, note, created_by)
                    VALUES ($1,$2,CURRENT_DATE,$3,$4,$5,$6,$7,$8,$9)`,
            [pasteSt.id, (prior.run_count || 0) + 1, dGood, dScrap,
             dScrap > 0 ? pasteReason : null, pasteMachine, pasteOperator,
             prior.run_count ? 'closing balance' : null, user]);
      }

      // Packing manifest — same normalisation as the standalone pasting station.
      const packingLines = (Array.isArray(req.body.packing_lines) ? req.body.packing_lines : [])
        .map(pl => ({
          boxes: Math.max(0, Math.round(+pl.boxes || 0)),
          qty_per_box: Math.max(0, Math.round(+pl.qty_per_box || 0)),
          loose_qty: Math.max(0, Math.round(+pl.loose_qty || 0)),
        }))
        .map(pl => ({ ...pl, total: pl.boxes * pl.qty_per_box + pl.loose_qty }))
        .filter(pl => pl.total > 0);
      // Boxes already raised on this stage's day counts. They stay — the closing
      // manifest records the BALANCE, not the whole job over again — so the
      // stage's box count has to add them in or a four-day job would report only
      // its last day's boxes.
      const packedOnRuns = await oc(
        `SELECT COALESCE(SUM(boxes),0)::int AS boxes, COALESCE(SUM(total),0)::int AS packed
           FROM packing_lines WHERE job_stage_id=$1 AND stage_run_id IS NOT NULL`, [pasteSt.id]);
      let pack_boxes = null, pack_qty_per_box = null;
      if (packingLines.length || packedOnRuns.boxes > 0) {
        pack_boxes = packingLines.reduce((s, pl) => s + pl.boxes + (pl.loose_qty > 0 ? 1 : 0), 0)
          + (packedOnRuns.boxes || 0);
        const boxLines = packingLines.filter(pl => pl.boxes > 0);
        pack_qty_per_box = boxLines.length === 1 && !packedOnRuns.boxes ? boxLines[0].qty_per_box : null;
      }

      await qc(`UPDATE job_stages SET status='completed', qty_in=$1, qty_out=$2, qty_scrap=$3,
                scrap_reason=$4, machine_id=$5, operator=$6, pack_boxes=$7, pack_qty_per_box=$8,
                line_clearance=COALESCE(line_clearance, $9),
                started_at=COALESCE(started_at, now()), completed_at=now() WHERE id=$10`,
        [sortedGood, pasteGood, pasteWaste, pasteReason, pasteMachine, pasteOperator,
         pack_boxes, pack_qty_per_box, sortSt.line_clearance, pasteSt.id]);

      // ── Soft discrepancies ───────────────────────────────────────────────────
      // Nothing here blocks; it is the register that makes not-blocking safe.
      // Sorting is re-stamped from the counted figures: what it passed on is
      // what the paster handled, and its own waste is what the operator entered.
      // The two stages can then never disagree in the ledger.
      await qc('UPDATE job_stages SET qty_out=$1, qty_in=$2 WHERE id=$3',
        [sortedGood, sortedGood + sortedWasteFinal, sortSt.id]);
      // The received figure is no longer an equation the operator must satisfy,
      // but a wide gap between it and what was counted is still worth a line in
      // the register — silently, for the report, never as an interruption.
      {
        const receipt = (sortSt.qty_in ?? 0);
        const counted = sortedGood + sortedWasteFinal;
        const delta = counted - receipt;
        if (receipt > 0 && delta !== 0) {
          const pct = Math.round((Math.abs(delta) / receipt) * 10000) / 100;
          await qc(`INSERT INTO stage_discrepancies (job_card_id, job_stage_id, stage, kind,
                      expected_qty, actual_qty, delta_qty, delta_pct, operator, machine_id, note, created_by)
                    VALUES ($1,$2,'pasting','over_receipt',$3,$4,$5,$6,$7,$8,$9,$10)`,
            [jc.id, pasteSt.id, receipt, counted, delta, pct, pasteOperator, pasteMachine,
             `counted ${counted} against ${receipt} received`, user]);
        }
      }
      for (const rr of rows) {
        if (!rr.step_correction) continue;
        const { from, to, delta } = rr.step_correction;
        const pct = from > 0 ? Math.round((delta / from) * 10000) / 100 : null;
        await qc(`INSERT INTO stage_discrepancies (job_card_id, job_stage_id, stage, kind,
                    expected_qty, actual_qty, delta_qty, delta_pct, operator, machine_id, note, created_by)
                  VALUES ($1,$2,'pasting','step_correction',$3,$4,$5,$6,$7,$8,$9,$10)`,
          [jc.id, pasteSt.id, from, to, delta, pct, rr.auto_operator || pasteOperator, rr.auto_machine_id,
           `hand step recorded ${to} against ${from} side-pasted — machine count raised to match`, user]);
        await audit('job_stage', pasteSt.id, 'discrepancy',
          `machine step corrected ${from} → ${to} (+${delta}) — hand lock exceeded the side-paste count`, qc, user);
      }

      let seq = 1;
      for (const rr of rows) {
        await qc(`INSERT INTO pasting_rows (job_stage_id, seq, input_qty, method, auto_qty, manual_qty,
                  auto_machine_id, waste_qty, waste_reason, good_qty, auto_operator, manual_operator)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [pasteSt.id, seq++, rr.input_qty, rr.method, rr.auto_qty, rr.manual_qty,
           rr.auto_machine_id, rr.waste_qty, rr.waste_reason, rr.good_qty,
           rr.auto_operator, rr.manual_operator]);
      }
      for (const pl of packingLines) {
        await qc(`INSERT INTO packing_lines (job_stage_id, boxes, qty_per_box, loose_qty, total)
                  VALUES ($1,$2,$3,$4,$5)`, [pasteSt.id, pl.boxes, pl.qty_per_box, pl.loose_qty, pl.total]);
      }
      if (pasteWaste > 0) {
        await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,'wastage',$2,'job_stage',$3,$4)`,
          [jc.product_id, -pasteWaste, pasteSt.id, `pasting wastage (${pasteSt.unit})${pasteReason ? ` — ${pasteReason}` : ''}`]);
      }
      const autoTotal = rows.reduce((s, r) => s + r.auto_qty, 0);
      const manualTotal = rows.reduce((s, r) => s + r.manual_qty, 0);
      await audit('job_stage', pasteSt.id, 'complete',
        `pasting out=${pasteGood} scrap=${pasteWaste} · auto ${autoTotal} / manual ${manualTotal} across ${rows.length} row${rows.length > 1 ? 's' : ''}`, qc, user);
      if (packingLines.length) {
        const packedTotal = packingLines.reduce((s, pl) => s + pl.total, 0);
        await audit('job_stage', pasteSt.id, 'packing_manifest',
          `${packingLines.length} lines — ${packedTotal} pcs in ${pack_boxes} boxes`, qc, user);
      }
      // Sort & Paste is the release point — there is no QC hop after it. When
      // pasting is the last stage the job closes right here: Finished Goods is
      // credited and every sales order on the card becomes 'produced', which is
      // exactly what Dispatch gates on. This mirrors the closer in
      // /job-stages/:id/complete (which fires on seq === MAX(seq)) so a job
      // closed through either route lands in the same state.
      //
      // The guard is on seq, not on the absence of a 'qc' row, because job cards
      // created BEFORE this change still carry a trailing qc stage. Those keep
      // the old behaviour until the bypass migration clears them, so this is
      // safe to deploy ahead of the data fix.
      const last = await oc('SELECT MAX(seq) AS mx FROM job_stages WHERE job_card_id=$1', [jc.id]);
      if (pasteSt.seq === last.mx) {
        const tot = await oc(`SELECT COALESCE(SUM(qty_scrap),0)::int AS s FROM job_stages WHERE job_card_id=$1`, [jc.id]);
        await qc(`UPDATE job_cards SET status='closed', qty_produced=$1, qty_scrap=$2,
                  fg_location=COALESCE(fg_location,'FG-STORE'), closed_at=now() WHERE id=$3`,
          [pasteGood, tot.s, jc.id]);
        await fgReceipt(jc.product_id, pasteGood, 'job_card', jc.id, qc);
        // An already-dispatched line cannot go back to 'produced' — nothing
        // follows dispatch, and re-closing a job must not un-deliver an order.
        // The transition guard says so correctly but names only the two states
        // ("dispatched → produced"), which tells the man at the bench nothing
        // about what he is looking at or what to do next. Say it in his terms.
        // Asked of exactly the lines closeRunLines() is about to move: a split
        // gang child is not refused because its PARTNER has shipped.
        {
          const shipped = await qc(`
            SELECT ol.id, o.po_number FROM order_lines ol
            JOIN orders o ON o.id = ol.order_id
            WHERE ol.status='dispatched' AND ol.id = ANY($1::int[])`,
            [await lineIdsClosedBy(jc, qc)]);
          if (shipped.length) {
            throw Object.assign(new Error(
              `${jc.jc_number} has already been dispatched (PO ${shipped.map(x => x.po_number).join(', ')})`
              + ' — cancel that challan before closing this job again.'), { status: 409 });
          }
        }
        await closeRunLines(jc, qc, oc, user);
        await audit('job_card', jc.id, 'closed', `FG ${pasteGood} released (batch ${jc.jc_number})`, qc, user);
      } else if (jc.status === 'open') {
        await qc(`UPDATE job_cards SET status='in_progress' WHERE id=$1`, [jc.id]);
      }

      return { job_card_id: jc.id, sorted_good: sortedGood, pasted_good: pasteGood, paste_waste: pasteWaste };
    });
    res.json(out);
  } catch (e) { next(e); }
});

// Redo a completed Sort & Paste run: un-complete BOTH stages in one tx so the
// operator can run it again from the waste gate. Blocked once QC has started —
// its received quantity would otherwise become inconsistent.
r.post('/sort-paste/:jobCardId/reverse', canRun, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    if (!reason) throw Object.assign(new Error('A reason is required to reverse a Sort & Paste run'), { status: 400 });
    await tx(async (qc, oc) => {
      const jc = await oc('SELECT * FROM job_cards WHERE id=$1 FOR UPDATE', [req.params.jobCardId]);
      if (!jc) throw Object.assign(new Error('Job card not found'), { status: 404 });
      // A CLOSED JOB IS NOT A REASON TO REFUSE. It used to be, and that made
      // reverse unusable: with FG and QC retired, pasting is the LAST stage, so
      // completing Sort & Paste closes the job card in the same breath. Every
      // run this button exists for was therefore closed by the time anyone
      // could press it, and the answer was always "Job is closed — cannot
      // reverse". A miscount found five minutes later had nowhere to go.
      //
      // Physics hard, paperwork soft: `closed` is paperwork. What is NOT soft is
      // cartons that have left the building — reversing production the customer
      // already has would strand a challan against work the ERP says never
      // happened. That one still refuses, and says which PO to cancel first.
      {
        // qc, NOT oc. `oc` is the one-row helper and returns NULL when nothing
        // matches — and nothing matching is the ORDINARY case here, so `oc`
        // made every reverse of an undispatched job die on "Cannot read
        // properties of null (reading 'length')". A multi-row query takes qc.
        // SQL gathers the lines this card closed — lineIdsClosedBy(), the set
        // reopenRunLines() will reopen, so a gang child is not held hostage by a
        // shipped partner — and dispatchedLinesBlockingReverse() is the one
        // spelling of "cartons have left the building", shared with the
        // completed-run adjust below, and tested without a database.
        const lines = await qc(`
          SELECT ol.id, ol.dispatched_qty, ol.status, o.po_number FROM order_lines ol
          JOIN orders o ON o.id = ol.order_id
          WHERE ol.id = ANY($1::int[])`,
          [await lineIdsClosedBy(jc, qc)]);
        const shipped = dispatchedLinesBlockingReverse(lines);
        if (shipped.length)
          throw Object.assign(new Error(
            `${jc.jc_number} has already been dispatched (PO ${shipped.map(x => x.po_number).join(', ')})`
            + ' — cancel that challan before reversing this run.'), { status: 409 });
      }
      const sortSt = await oc(`SELECT * FROM job_stages WHERE job_card_id=$1 AND stage='sorting' FOR UPDATE`, [jc.id]);
      const pasteSt = await oc(`SELECT * FROM job_stages WHERE job_card_id=$1 AND stage='pasting' FOR UPDATE`, [jc.id]);
      if (!pasteSt || pasteSt.status !== 'completed')
        throw Object.assign(new Error('Nothing to reverse — this run is not completed'), { status: 409 });
      const next = await oc('SELECT * FROM job_stages WHERE job_card_id=$1 AND seq=$2', [jc.id, pasteSt.seq + 1]);
      if (next && next.status !== 'pending')
        throw Object.assign(new Error(`${next.stage.replace('_', ' ')} has already started — reverse it first`), { status: 409 });

      // Unwind pasting: drop the hybrid rows, packing manifest and its wastage
      // ledger entry, then reset the stage to pending.
      await qc('DELETE FROM pasting_rows WHERE job_stage_id=$1', [pasteSt.id]);
      await qc('DELETE FROM packing_lines WHERE job_stage_id=$1', [pasteSt.id]);
      await qc(`DELETE FROM stock_movements WHERE ref_type='job_stage' AND ref_id=$1 AND type='wastage'`, [pasteSt.id]);
      // Runs would otherwise survive a reverse (only a stage DELETE cascades) and
      // corrupt the running-balance ceiling on the next completion attempt.
      await qc('DELETE FROM stage_runs WHERE job_stage_id = $1', [pasteSt.id]);
      await qc(`UPDATE job_stages SET status='pending', qty_in=NULL, qty_out=NULL, qty_scrap=0,
                scrap_reason=NULL, machine_id=NULL, pack_boxes=NULL, pack_qty_per_box=NULL,
                started_at=NULL, completed_at=NULL WHERE id=$1`, [pasteSt.id]);
      await audit('job_stage', pasteSt.id, 'reverse', `pasting reversed — ${reason}`, qc, req.user.name);

      // Reopen sorting so the waste gate runs again (keep its received qty).
      if (sortSt && sortSt.status === 'completed') {
        await qc(`DELETE FROM stock_movements WHERE ref_type='job_stage' AND ref_id=$1 AND type='wastage'`, [sortSt.id]);
        await qc('DELETE FROM stage_runs WHERE job_stage_id = $1', [sortSt.id]);
        await qc(`UPDATE job_stages SET status='in_progress', qty_out=NULL, qty_scrap=0,
                  scrap_reason=NULL, completed_at=NULL WHERE id=$1`, [sortSt.id]);
        await audit('job_stage', sortSt.id, 'reverse', `sorting reversed — ${reason}`, qc, req.user.name);
      }

      // Put the CARD back on the floor with its stages. Reverse only ever
      // touched job_stages, so a closed card used to sit above two reopened
      // stages — the job would be missing from the floor queue while its work
      // was demonstrably outstanding, which is the state the closed-check was
      // hiding rather than preventing. Reversing the last stage un-finishes the
      // job, so the card says so.
      // CLAW THE FG CREDIT BACK. Completing credited the whole batch into
      // fg_stock via fgReceipt(), which is unconditional and has no idempotency
      // guard — so a reverse that leaves the credit standing means re-closing
      // counts the batch TWICE, permanently. `closed` used to be the only thing
      // between this button and an already-credited pool; removing it (rightly)
      // left nothing, and 2 of 2 production reverses doubled the figure —
      // BIODOXI LB read 20,400 against 10,200 actually made. Ready to Dispatch
      // takes fg_qty straight from this pool, so the phantom is dispatchable.
      const fgBack = await clawBackFgReceipt(jc, qc, oc);
      if (fgBack) await audit('job_card', jc.id, 'fg_clawback',
        `FG ${fgBack} un-credited on Sort & Paste reverse — ${reason}`, qc, req.user.name);

      // The order line must come back with the card. closeRunLines() marked it
      // `produced` when the job closed; left there, the line reads delivered
      // over a job that is visibly back on the floor, and the re-completion dies
      // on "Invalid status change: produced → produced".
      await reopenRunLines(jc, qc, oc, req.user.name);
      if (jc.status === 'closed' || jc.status === 'open') {
        await qc(`UPDATE job_cards SET status='in_progress' WHERE id=$1`, [jc.id]);
        await audit('job_card', jc.id, 'reopen',
          `reopened by Sort & Paste reverse (was ${jc.status}) — ${reason}`, qc, req.user.name);
      }
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Row-level stage adjustment ──────────────────────────────────────────────
// A permitted correction to a COMPLETED stage's quantities cascades forward:
// the next stage's received quantity updates in real time. Guard rails:
// nothing downstream may already be completed, the job must still be open,
// and every change is audited old → new with a reason.
async function stageImpact(stageId, newOut, newScrap, oc, qc) {
  const st = await oc(`
    SELECT js.*, jc.status AS jc_status, jc.children_per_parent, jc.jc_number, jc.product_id,
           jc.order_line_id, jc.gang_run_id, jol.part_of_line_id
    FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
    LEFT JOIN order_lines jol ON jol.id = jc.order_line_id
    WHERE js.id=$1`, [stageId]);
  if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });

  const out = { stage: st, old: { qty_out: st.qty_out, qty_scrap: st.qty_scrap }, new: { qty_out: newOut, qty_scrap: newScrap }, downstream: [], blocked: null };
  // A FINISHED PART of a carton made in parts (carton-parts.js): its die-cut
  // count became the part card's pieces and sized the carton's pasting card,
  // so no count on it may change here — both would go stale. The preview and
  // the adjust say so alike, in the words a reverse of it gets
  // (splitGangReverseBlock): a wrong count is for an admin to correct.
  if (st.part_of_line_id && st.jc_status === 'split') {
    out.blocked = splitGangReverseBlock({ jc_number: st.jc_number, status: st.jc_status, part_of_line_id: st.part_of_line_id });
    return out;
  }
  if (st.status !== 'completed') { out.blocked = 'Only a completed stage can be adjusted'; return out; }
  // `closed` alone is not a reason. With FG and QC retired the LAST stage closes
  // the card as it completes, so every stage worth adjusting was closed the
  // moment it finished — this refused the correction and offered "a controlled
  // FG adjustment" that does not exist. Same call as the reverse gate: paperwork
  // soft, physics hard. What is physics is cartons already DISPATCHED.
  if (st.jc_status === 'closed') {
    // Same rule as the reverse gate, and now the same code — see
    // dispatchedLinesBlockingReverse(). A part-shipped line never reads
    // 'dispatched', so a status check would let a correction rewrite output the
    // customer already holds. Asked of the lines THIS card closed
    // (lineIdsClosedBy), so a gang child's correction is not refused over a
    // partner's shipment.
    const lines = await qc(`
      SELECT ol.dispatched_qty, ol.status, o.po_number FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = ANY($1::int[])`,
      [await lineIdsClosedBy({ order_line_id: st.order_line_id, gang_run_id: st.gang_run_id }, qc)]);
    const [shipped] = dispatchedLinesBlockingReverse(lines);
    if (shipped) {
      out.blocked = `Already dispatched (PO ${shipped.po_number}) — cancel that challan before changing what was produced.`;
      return out;
    }
  }

  const later = await oc(`SELECT COUNT(*)::int AS n FROM job_stages WHERE job_card_id=$1 AND seq>$2 AND status='completed'`, [st.job_card_id, st.seq]);
  if (later.n > 0) { out.blocked = 'A later stage is already completed — its recorded output would become inconsistent. Adjust the latest completed stage instead.'; return out; }

  if (st.stage !== 'cutting') {
    const cap = (await stageReceipt(oc, st.id)).received;
    if (newOut + newScrap > cap) { out.blocked = `Output + wastage (${newOut + newScrap}) exceeds received (${cap})`; return out; }
  }

  const next = await oc('SELECT * FROM job_stages WHERE job_card_id=$1 AND seq=$2', [st.job_card_id, st.seq + 1]);
  if (next && next.status !== 'pending') {
    const ups = (await oc('SELECT ups FROM products WHERE id=$1', [st.product_id])).ups;
    // The downstream stage's receipt is this stage's revised output PLUS the
    // extra sheets issued straight to it — cascading the bare output would
    // silently strike a CI-XS top-up off the row it was issued to.
    const nextExtras = (await stageReceipt(oc, next.id)).extraIssued;
    const newIn = (st.unit === 'sheets' && next.unit === 'cartons' ? newOut * ups : newOut) + nextExtras;
    out.downstream.push({ id: next.id, stage: next.stage, status: next.status, old_qty_in: next.qty_in, new_qty_in: newIn });
  } else if (next) {
    out.downstream.push({ id: next.id, stage: next.stage, status: next.status, old_qty_in: null, new_qty_in: null, note: 'not started — will receive the new quantity automatically' });
  }
  return out;
}

r.get('/job-stages/:id/impact', canRun, async (req, res, next) => {
  try {
    const newOut = Math.max(0, Math.round(+req.query.qty_out || 0));
    const newScrap = Math.max(0, Math.round(+req.query.qty_scrap || 0));
    const impact = await stageImpact(req.params.id, newOut, newScrap, one, q);
    res.json({
      stage: { id: impact.stage.id, stage: impact.stage.stage, jc_number: impact.stage.jc_number, qty_in: impact.stage.qty_in, unit: impact.stage.unit },
      old: impact.old, new: impact.new, downstream: impact.downstream, blocked: impact.blocked,
    });
  } catch (e) { next(e); }
});

// Cutting Variances register — every recorded over/under-cut, newest first,
// enriched for the warehouse review page and export.
r.get('/cutting-variances', canRun, async (req, res, next) => {
  try {
    const rows = await q(`
      SELECT cd.*, jc.jc_number, p.id AS product_id, p.name AS product_name,
             p.code AS product_code, p.party_artwork_code, p.party_item_code,
             m.name AS board_name,
             o.po_number, c.name AS customer_name,
             COALESCE((SELECT SUM(w.qty) FROM stock_writeons w
                       WHERE w.ref_type='job_stage' AND w.ref_id = cd.job_stage_id), 0) AS written_on
      FROM cutting_discrepancies cd
      JOIN job_cards jc ON jc.id = cd.job_card_id
      JOIN products p ON p.id = jc.product_id
      LEFT JOIN materials m ON m.id = cd.board_material_id
      LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
      LEFT JOIN orders o ON o.id = ol.order_id
      LEFT JOIN customers c ON c.id = o.customer_id
      ORDER BY cd.created_at DESC`);
    res.json(rows);
  } catch (e) { next(e); }
});

// The Sort & Paste discrepancy register. That station has no hard quantity gate
// — an over-count is absorbed rather than refused — and this list is what makes
// that affordable: every absorbed difference, with the percentage the operator
// was shown, so a systematic miscount can be found instead of being typed away
// at the bench. Read-only; the rows are written inline at the station.
r.get('/stage-discrepancies', canRun, async (req, res, next) => {
  try {
    const rows = await q(`
      SELECT sd.*, jc.jc_number, p.id AS product_id, p.name AS product_name,
             p.code AS product_code, p.party_artwork_code, p.party_item_code, p.pasting_type,
             o.po_number, c.name AS customer_name,
             mc.name AS machine_name
      FROM stage_discrepancies sd
      JOIN job_cards jc ON jc.id = sd.job_card_id
      JOIN products p ON p.id = jc.product_id
      LEFT JOIN machines mc ON mc.id = sd.machine_id
      LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
      LEFT JOIN orders o ON o.id = ol.order_id
      LEFT JOIN customers c ON c.id = o.customer_id
      ORDER BY sd.created_at DESC`);
    res.json(rows);
  } catch (e) { next(e); }
});

r.post('/job-stages/:id/adjust', canRun, async (req, res, next) => {
  try {
    const newOut = Math.max(0, Math.round(+req.body.qty_out || 0));
    const newScrap = Math.max(0, Math.round(+req.body.qty_scrap || 0));
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required for adjusting a completed stage' });
    await tx(async (qc, oc) => {
      const impact = await stageImpact(req.params.id, newOut, newScrap, oc, qc);
      if (impact.blocked) throw Object.assign(new Error(impact.blocked), { status: 409 });
      const st = impact.stage;

      // ADJUSTING A COMPLETED CUTTING STAGE MOVES BOARD. It re-derives the
      // parents actually cut and trues the warehouse up by the delta — so a
      // keystroke here consumes or refunds real sheets long after the operator
      // has left the machine. On 11 Aug one such adjust restated 5,000 parents
      // as 500 with the reason "Fgh", and its 4,500-sheet refund minted a batch
      // on a board that had never had a sheet issued.
      //
      // Same gate as a stock-returning reverse, and for the same reason: the
      // act rewrites physical history. Gated on the users.reverse_approver FLAG
      // — never on a role and never on req.user.is_management, which is always
      // undefined (the JWT carries id/name/role only) and would lock out even
      // the MD. Fail-closed: no flag, no adjust.
      //
      // Deliberately narrow. Only CUTTING moves board, and only a COMPLETED
      // stage has a draw to true up — correcting a stage still in progress, or
      // any other station's count, is ordinary floor paperwork and stays open
      // to whoever can run the stage.
      if (st.stage === 'cutting' && st.status === 'completed') {
        const u = await oc('SELECT reverse_approver FROM users WHERE id=$1', [req.user.id]);
        if (!u?.reverse_approver) {
          throw Object.assign(new Error(
            'Adjusting a completed cutting stage moves board in the warehouse — only the plant head can approve it'),
          { status: 403, body: { code: 'ADJUST_NEEDS_APPROVER', stage: st.stage } });
        }
      }

      await qc(`UPDATE job_stages SET qty_out=$1, qty_scrap=$2 WHERE id=$3`, [newOut, newScrap, st.id]);

      // TRUE UP FINISHED GOODS. Adjust never touched fg_stock, which was
      // harmless only while `closed` jobs were refused — the credit happens AT
      // close, so nothing adjustable had one. Now that a closed job can be
      // corrected (it must be: with FG and QC retired the last stage closes the
      // card as it completes, so every stage worth adjusting is closed), leaving
      // FG alone would let the pool and the stage disagree — the same divergence
      // that let a reverse double the pool.
      //
      // The correction goes through the SAME door the credit came through, as a
      // signed delta: fgReceipt() is purely additive, so a negative qty
      // decrements the pool AND records a negative movement row. That keeps
      // SUM(fg_receipt rows) == what the pool holds, which is exactly the
      // invariant clawBackFgReceipt() reads. Only when this card was actually
      // credited — adjusting a still-open job must not invent stock.
      {
        const fgDelta = newOut - (impact.old.qty_out || 0);
        if (fgDelta !== 0) {
          const credited = await oc(`
            SELECT COUNT(*)::int AS n FROM stock_movements
            WHERE type='fg_receipt' AND ref_type='job_card' AND ref_id=$1`, [st.job_card_id]);
          if (credited?.n > 0) {
            await fgReceipt(st.product_id, fgDelta, 'job_card', st.job_card_id, qc);
            await audit('job_card', st.job_card_id, 'fg_adjust',
              `FG ${fgDelta > 0 ? '+' : ''}${fgDelta} from ${st.stage} adjust `
              + `(${impact.old.qty_out} → ${newOut}) — ${reason}`, qc, req.user.name);
          }
        }
      }
      // Cutting adjust re-derives the parents actually cut and trues-up the
      // board by the delta vs what the stage currently reflects (st.qty_in was
      // set to the last actual parents at completion / prior adjust).
      if (st.stage === 'cutting') {
        const jcv = await oc('SELECT children_per_parent, sheets_issued, order_line_id, gang_run_id FROM job_cards WHERE id=$1', [st.job_card_id]);
        // WHICH BOARD was actually cut. Completion settled this and adjust
        // never learned it — its own comment: "the mix row names the board
        // that was physically cut, and for a substitute-only mix that is NOT
        // eff.board_material_id — the legacy write block would true up the
        // PLANNED board's stock for a pile that was never touched." Adjust
        // did exactly that on JC-0098: the whole job cut on material 89, the
        // adjust refunded 4,500 to material 104 (the master's board, of which
        // not one sheet has ever been issued), and adjustBoardStock minted a
        // CUT-RETURN batch of 4,500 phantom sheets on a board with no stock.
        // A mix row's `ups` is also that board's own cuts, so cpp comes from
        // the row too, not the card's aggregate figure.
        const runLineIds = !jcv.order_line_id && jcv.gang_run_id
          ? (await qc('SELECT id FROM order_lines WHERE gang_run_id=$1 ORDER BY id', [jcv.gang_run_id])).map(x => x.id)
          : null;
        const mixOf = async phase => {
          if (jcv.order_line_id) return await mixFor(jcv.order_line_id, phase, qc);
          if (!runLineIds) return [];
          const flat = [];
          for (const id of runLineIds) flat.push(...await mixFor(id, phase, qc));
          return runMixFromMembers(flat);
        };
        const mixRows = (await mixOf('issued')).length ? await mixOf('issued') : await mixOf('plan');

        const eff = await oc(`
          SELECT COALESCE((COALESCE(ol.spec_override, gol.spec_override)->>'board_material_id')::int,
                          p.board_material_id) AS board_material_id
          FROM job_cards jc
          JOIN products p ON p.id = jc.product_id
          LEFT JOIN order_lines ol ON ol.id = jc.order_line_id
          ${GANG_ANCHOR_LINE}
          WHERE jc.id=$1`, [st.job_card_id]);
        // One board, whether that is the no-mix case or a single-row mix: the
        // mix row's board and cuts win, exactly as completion's one-board
        // branch does. Multi-board: the adjust dialog collects ONE total, so
        // per-board truth is not available here the way completion's per-board
        // entry supplies it — the delta is apportioned by each board's issued
        // share, largest row absorbing the rounding, and every board that is
        // trued up gets its own register row. No board that was not cut is
        // ever touched.
        const single = mixRows.length === 1 ? mixRows[0] : null;
        const v = cuttingVariance({
          qty_out: newOut, qty_scrap: newScrap,
          children_per_parent: single ? single.ups : jcv.children_per_parent,
          sheets_issued: single ? Number(single.sheets) : jcv.sheets_issued,
        });
        const boardDelta = v.actualParents - (st.qty_in || 0);
        if (boardDelta !== 0) {
          const targets = mixRows.length > 1
            ? (() => {
                const total = mixRows.reduce((s, m) => s + Number(m.sheets || 0), 0) || 1;
                const parts = mixRows.map(m => ({
                  material_id: m.material_id,
                  delta: Math.trunc(boardDelta * (Number(m.sheets || 0) / total)),
                }));
                const drift = boardDelta - parts.reduce((s, p) => s + p.delta, 0);
                const biggest = mixRows.reduce((a, b, i) =>
                  Number(b.sheets || 0) > Number(mixRows[a].sheets || 0) ? i : a, 0);
                parts[biggest].delta += drift;
                return parts.filter(p => p.delta !== 0);
              })()
            : [{ material_id: single ? single.material_id : eff?.board_material_id, delta: boardDelta }];

          for (const t of targets) {
            const avail = await oc(`SELECT COALESCE(SUM(qty),0) AS q FROM stock_batches WHERE material_id=$1 AND status='available'`, [t.material_id]);
            await adjustBoardStock(t.material_id, t.delta, 'job_stage', st.id, `Cutting adjust on ${st.jc_number} — ${reason}`, qc, oc, { reason: 'Adjust', user: req.user.name });
            await qc(`INSERT INTO cutting_discrepancies
                      (job_card_id, job_stage_id, cpp, planned_parents, actual_parents, parent_delta,
                       planned_children, actual_children, board_material_id, board_available_before,
                       reason_code, note, created_by)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
              [st.job_card_id, st.id, v.cpp, v.plannedParents, v.actualParents, t.delta,
               v.plannedChildren, v.actualChildren, t.material_id, Number(avail?.q || 0),
               'Adjust', reason, req.user.name]);
          }
          await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [v.actualParents, st.id]);
          await qc('UPDATE job_cards SET sheets_issued=$1 WHERE id=$2', [v.actualParents, st.job_card_id]);
        }
      }
      // Wastage delta hits the movement ledger so warehouse figures stay true.
      const scrapDelta = newScrap - (st.qty_scrap || 0);
      if (scrapDelta !== 0) {
        await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,'wastage',$2,'job_stage',$3,$4)`,
          [st.product_id, -scrapDelta, st.id, `${st.stage.replace('_', ' ')} wastage adjusted — ${reason}`]);
      }
      for (const d of impact.downstream) {
        if (d.new_qty_in == null) continue;
        await qc('UPDATE job_stages SET qty_in=$1 WHERE id=$2', [d.new_qty_in, d.id]);
        await audit('job_stage', d.id, 'cascade_update',
          `qty_in ${d.old_qty_in} → ${d.new_qty_in} (upstream ${st.stage} adjusted)`, qc, req.user.name);
      }
      await audit('job_stage', st.id, 'adjust',
        `out ${st.qty_out} → ${newOut}, scrap ${st.qty_scrap} → ${newScrap} — ${reason}`, qc, req.user.name);
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

// Reverse the latest completed stage back to in-progress so the section can
// correct it at row level. Guard rails are strict: no downstream activity, job
// not closed/split, and a reason is mandatory. Quantity ledgers are balanced
// for wastage; FG/dispatch reversals are deliberately not allowed here.
r.post('/job-stages/:id/reverse', canRun, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required for reversing a completed stage' });
    await tx(async (qc, oc) => {
      const st = await oc(`
        SELECT js.*, jc.status AS jc_status, jc.product_id, jc.jc_number
        FROM job_stages js JOIN job_cards jc ON jc.id=js.job_card_id
        WHERE js.id=$1 FOR UPDATE OF js`, [req.params.id]);
      if (!st) throw Object.assign(new Error('Stage not found'), { status: 404 });
      if (st.status !== 'completed')
        throw Object.assign(new Error('Only a completed stage can be reversed'), { status: 409 });
      if (['closed', 'split'].includes(st.jc_status))
        throw Object.assign(new Error('This job is already closed/split. Reverse via controlled FG/job correction instead.'), { status: 409 });

      const downstream = await oc(`
        SELECT stage, status FROM job_stages
        WHERE job_card_id=$1 AND seq>$2 AND status != 'pending'
        ORDER BY seq LIMIT 1`, [st.job_card_id, st.seq]);
      if (downstream)
        throw Object.assign(new Error(`Cannot reverse: ${downstream.stage.replace('_', ' ')} is already ${downstream.status.replace('_', ' ')}`), { status: 409 });

      const laterCompleted = await oc(`
        SELECT COUNT(*)::int AS n FROM job_stages
        WHERE job_card_id=$1 AND seq>$2 AND status='completed'`, [st.job_card_id, st.seq]);
      if (laterCompleted.n > 0)
        throw Object.assign(new Error('Reverse the latest completed downstream stage first'), { status: 409 });

      if ((st.qty_scrap || 0) > 0) {
        await qc(`INSERT INTO stock_movements (product_id, type, qty, ref_type, ref_id, note)
                  VALUES ($1,'wastage_reversal',$2,'job_stage',$3,$4)`,
          [st.product_id, st.qty_scrap, st.id, `${st.stage.replace('_', ' ')} reversed — ${reason}`]);
      }

      await qc(`
        UPDATE job_stages SET status='in_progress',
          qty_out=NULL, qty_scrap=0, scrap_reason=NULL,
          qty_accepted=NULL, qty_rejected=NULL, qty_rework=NULL,
          inspector=NULL, remarks=NULL, pack_boxes=NULL, pack_qty_per_box=NULL,
          completed_at=NULL
        WHERE id=$1`, [st.id]);
      await qc('DELETE FROM packing_lines WHERE job_stage_id=$1', [st.id]);
      // Runs would otherwise survive a reverse (only a stage DELETE cascades) and
      // corrupt the running-balance ceiling on the next completion attempt.
      await qc('DELETE FROM stage_runs WHERE job_stage_id = $1', [st.id]);
      await audit('job_stage', st.id, 'reverse',
        `${st.stage} reversed to in progress from out=${st.qty_out}, scrap=${st.qty_scrap || 0} — ${reason}`,
        qc, req.user.name);
    });
    res.json(await one('SELECT * FROM job_stages WHERE id=$1', [req.params.id]));
  } catch (e) { next(e); }
});

// What a send-back would undo, without doing any of it — the confirm dialog.
// A 409 here is not an error to swallow: its `blockers` name the stage that
// must be reversed first, which is the operator's actual next act.
r.get('/job-stages/:id/reverse-plan', canRun, async (req, res, next) => {
  try {
    const plan = await tx(async (qc, oc) => stageReversePlan(+req.params.id, qc, oc));
    res.json({
      stage: plan.st.stage, status: plan.st.status, jc_number: plan.st.jc_number,
      target: plan.move.target, label: plan.move.label,
      items: plan.manifest.items, warnings: plan.manifest.warnings,
      gang: plan.gang, cards: plan.members.length,
      // A split gang child can be sent back into its own queue but has no Job
      // Card step to be pulled out to; child_of names the gang card it came from.
      pull_back: plan.pullBack, child_of: plan.parentJcNumber,
    });
  } catch (e) { next(e); }
});

// Send a stage back ONE station — the un-start that was missing. Reversing a
// completed stage in place (to correct its output) is still /reverse above;
// this is the move that actually hands the work to the station before it, and
// once every stage is pending again the Print Planning and Job Card reverses
// in workflow.js open up on their own.
r.post('/job-stages/:id/send-back', canRun, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to send a stage back' });
    const out = await tx(async (qc, oc) => {
      // The gate is decided from the PLAN, not the request: only the plan knows
      // whether this hop moves stock. A flag lookup, not a role guard — many
      // plant logins carry role=admin and must not inherit the decision.
      const plan = await stageReversePlan(+req.params.id, qc, oc);
      if (reverseNeedsApprover({ target: plan.move.target, items: plan.manifest.items })) {
        const u = await oc('SELECT reverse_approver FROM users WHERE id=$1', [req.user.id]);
        if (!u?.reverse_approver) {
          throw Object.assign(new Error(
            plan.move.target === 'print_planning'
              ? 'Taking a job off the floor needs the plant head — ask them to send it back to Print Planning'
              : 'This reverse returns stock to the warehouse — only the plant head can approve it'),
          { status: 403 });
        }
      }
      return sendStageBack(+req.params.id, reason, qc, oc, req.user.name);
    });
    res.json(out);
  } catch (e) { next(e); }
});

// Pull a job off the floor in one act, back to the Job Card station where it can
// be edited and re-pushed. Same guard as send-back — nothing downstream may have
// started — so the reverse-plan endpoint above already tells the UI whether to
// offer it, and the manifest it returns is the same one this will act on.
r.post('/job-stages/:id/pull-back', canRun, async (req, res, next) => {
  try {
    const reason = (req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to pull a job off the floor' });
    const out = await tx(async (qc, oc) => {
      const plan = await stageReversePlan(+req.params.id, qc, oc);
      if (!plan.move) throw Object.assign(new Error('This stage cannot be pulled back'), { status: 409 });
      // Before the approver gate, so the floor sees the real reason, not a 403.
      if (!plan.pullBack) {
        throw Object.assign(new Error(plan.st.is_assembly
          ? pastingCardPullBackRefusal(plan.st.jc_number)
          : `${plan.st.jc_number} is a gang child — its sheets were printed and die-cut on ${plan.parentJcNumber || 'the gang card'}, `
            + 'so there is no Job Card step to pull it back to. Use Send back.'), { status: 409 });
      }
      if (reverseNeedsApprover({ target: 'job_card', items: plan.manifest.items })) {
        const u = await oc('SELECT reverse_approver FROM users WHERE id=$1', [req.user.id]);
        if (!u?.reverse_approver) {
          throw Object.assign(new Error(
            'Taking a job off the floor needs the plant head — ask them to pull it back to the Job Card'),
          { status: 403 });
        }
      }
      return pullBackToJobCard(+req.params.id, reason, qc, oc, req.user.name);
    });
    res.json(out);
  } catch (e) { next(e); }
});

// The Finished Goods & QC module is gone: Sort & Paste releases straight to
// Dispatch & Invoice. Its three feeds (/qc/pending, /finished-goods and
// /finished-goods/:jobCardId) went with it. Finished stock itself still lives
// in Warehouse (/inventory/fg, /inventory/leftovers).

export default r;
