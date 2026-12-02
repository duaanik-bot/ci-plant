// The daily self-check behind the sheet-unit gates (sheet-units.js): every open
// plan and every live job card, re-measured against the live masters, listing
// each one whose parent-sheet figures do not add up.
//
// Why a scan as well as the gates: the gates guard the doors, but a door can be
// added later without one, and a master can be edited under a plan that was
// right when it was locked. CI-JC-0991 sat wrong for a week — check:parent
// would have named it the day after it was minted, had anything run it. So
// this runs three ways, all off this one function:
//   • scripts/check-sheet-units.mjs (npm run check:units) — on demand / prod
//   • sheet-units-scan-pg.test.js — CI, against a fixture database
//   • GET /api/planning/sheet-unit-alarms — the red alarm on the Planning page
//
// Two lists:
//   lines  open single-job plans whose stored parent_sheets_required is not
//          ceil(sheets_required / the cuts the board gives TODAY) — or that
//          carry a parent figure on a pair with no size at all (a 1:1 guess).
//          Run members are judged through their run's card instead: their
//          figures are proportional shares of one pile, not per-line maths.
//   cards  every job card still in progress that cardSheetUnits (helpers.js)
//          says does not add up — a stale cut count (cpp 1 where the board
//          gives 2), parents ≈ the print-sheet count, the area cross-check.
//          `cutting_done` says whether board has already been cut: those are
//          for the record and the stock true-up, not for stopping a cutter.
import { q as dq, one as done } from './db.js';
import { childFit, cuttingParent, effectiveProduct, cardSheetUnits } from './helpers.js';
import { missingSizes } from './sheet-units.js';

export async function scanSheetUnits({ qc = dq, oc: rawOc = done, cardsOnlyBeforeCutting = false } = {}) {
  // Products and boards are read once for the whole scan, not once per row:
  // the Planning alarm runs this inside the live function on ONE pooled
  // connection, so hundreds of single-row lookups would hold it for seconds.
  const products = new Map((await qc('SELECT * FROM products')).map(r => [r.id, r]));
  const materials = new Map((await qc('SELECT * FROM materials')).map(r => [r.id, r]));
  const oc = (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s === 'SELECT * FROM products WHERE id=$1') return Promise.resolve(products.get(+p[0]) ?? null);
    if (s === 'SELECT * FROM materials WHERE id=$1') return Promise.resolve(materials.get(+p[0]) ?? null);
    return rawOc(sql, p);
  };
  const lineRows = await qc(`
    SELECT ol.*, p.code AS product_code, p.name AS product_name, o.po_number,
           (SELECT jc.jc_number FROM job_cards jc WHERE jc.order_line_id = ol.id
             ORDER BY jc.id LIMIT 1) AS jc_number,
           (SELECT js.completed_at FROM job_cards jc JOIN job_stages js ON js.job_card_id = jc.id
             WHERE jc.order_line_id = ol.id AND js.stage = 'cutting' AND js.status = 'completed'
             ORDER BY jc.id LIMIT 1) AS cut_at
      FROM order_lines ol
      JOIN orders o ON o.id = ol.order_id
      JOIN products p ON p.id = ol.product_id
     WHERE ol.status IN ('pending','planned','ready','in_production')
       AND ol.gang_run_id IS NULL
       AND ol.parent_sheets_required IS NOT NULL
       AND ol.sheets_required > 0
     ORDER BY ol.id`);
  const lines = [];
  for (const l of lineRows) {
    const master = await oc('SELECT * FROM products WHERE id=$1', [l.product_id]);
    if (!master) continue;
    const eff = effectiveProduct(master, l);
    const board = await oc('SELECT * FROM materials WHERE id=$1', [eff.board_material_id]);
    const parent = cuttingParent(eff, board);
    const fit = childFit(parent, eff);
    const base = { line_id: l.id, status: l.status, code: l.product_code, product: l.product_name,
      po: l.po_number, jc_number: l.jc_number, child_sheets: l.sheets_required,
      stored_parents: l.parent_sheets_required, cutting_done: !!l.cut_at,
      master_changed_after_cut: l.cut_at ? await masterEditedSince(l.product_id, l.cut_at, oc) : false };
    if (!fit.sized) {
      lines.push({ ...base, kind: 'unsized', expected_parents: null, cuts: null,
        why: `${missingSizes(parent, eff).join(' and ')} not on file — the stored parent figure is a 1:1 guess` });
      continue;
    }
    const expected = Math.ceil(l.sheets_required / Math.max(1, fit.count));
    if (expected !== Number(l.parent_sheets_required)) {
      lines.push({ ...base, kind: 'mismatch', expected_parents: expected, cuts: fit.count,
        why: `${l.sheets_required} print sheets at ${fit.count} cuts per ${parent.sheet_l}×${parent.sheet_w}" parent need ${expected}, stored ${l.parent_sheets_required}` });
    }
  }

  const cardRows = await qc(`
    SELECT jc.id, jc.jc_number, jc.status, jc.product_id,
           (SELECT js.completed_at FROM job_stages js WHERE js.job_card_id = jc.id
             AND js.stage = 'cutting' AND js.status = 'completed' ORDER BY js.seq LIMIT 1) AS cut_at
      FROM job_cards jc
     WHERE jc.status NOT IN ('closed','cancelled')
       AND jc.parent_job_card_id IS NULL
       AND COALESCE(jc.is_assembly, false) = false
       ${cardsOnlyBeforeCutting ? `AND EXISTS (SELECT 1 FROM job_stages js WHERE js.job_card_id = jc.id
                                     AND js.stage = 'cutting' AND js.status <> 'completed')` : ''}
     ORDER BY jc.id`);
  const cards = [];
  for (const c of cardRows) {
    const v = await cardSheetUnits(c.id, qc, oc);
    if (v && !v.ok) {
      cards.push({ job_card_id: c.id, jc_number: c.jc_number, status: c.status, cutting_done: !!v.cut_done,
        codes: v.problems.map(p => p.code), message: v.message,
        live_cpp: v.live_cpp ?? null, expected_parents: v.expected_parents ?? null,
        master_changed_after_cut: c.cut_at ? await masterEditedSince(c.product_id, c.cut_at, oc) : false });
    }
  }
  // Actionable = not yet cut: a cutter can still be stopped and the board kept
  // on the shelf. Anything already cut is listed for the record (and the stock
  // true-up) but does not fail the check — a figure cut weeks ago cannot be
  // un-cut, and it would otherwise fail every future run.
  const actionable = lines.filter(l => !l.cutting_done).length + cards.filter(c => !c.cutting_done).length;
  return { lines, cards, actionable, scanned: { lines: lineRows.length, cards: cardRows.length } };
}

// Was the product's size, ups or board edited after `since`? A card cut on the
// master as it then stood and re-measured on a master edited for a LATER order
// is history, not a defect (CI-JC-0291, CI-JC-0538 on the first prod scan).
async function masterEditedSince(productId, since, oc) {
  const r = await oc(`
    SELECT 1 FROM audit_log
     WHERE entity IN ('product','products') AND entity_id = $1 AND created_at > $2
       AND detail ~ '(child_|parent_|ups|board_material_id)'
     LIMIT 1`, [productId, since]);
  return !!r;
}
