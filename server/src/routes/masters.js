import { Router } from 'express';
import { q, one, tx } from '../db.js';
import { audit, lockProductCodeSeries, nextProductCode, placeholderBoardId, productCodeTaken } from '../helpers.js';
import { requireRole } from '../auth.js';
import { isValidGstin } from '../billing-entity.js';
import { productIdentityRoute } from '../product-identity.js';
import { settleBoardIdentity, carryBoardIdentity } from '../board-identity.js';

const r = Router();
const canEdit = requireRole('planner'); // admin implied

// Sections only need a name — the Code and Sort Order are optional on the form
// and filled in here when left blank. Code is slugged from the name (Die Cutting
// → die_cutting) and de-duped; Sort Order drops to the end of the list. Keeps the
// masters.sections NOT NULL/UNIQUE code constraint satisfied without asking the
// user to hand-type a key.
async function fillSectionDefaults(body) {
  if (!body.code || !String(body.code).trim()) {
    const base = String(body.name || '').trim().toLowerCase()
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'section';
    let code = base, n = 1;
    while (await one('SELECT 1 FROM sections WHERE code=$1', [code])) code = `${base}_${++n}`;
    body.code = code;
  }
  if (body.sort_order == null || String(body.sort_order).trim() === '') {
    const next = await one('SELECT COALESCE(MAX(sort_order), 0) + 10 AS next FROM sections');
    body.sort_order = next.next;
  }
}

// The Internal Code is editable on the form, so a typed duplicate must come
// back as a named 409, not a raw unique-key 500 (helpers.js productCodeTaken).
// Everything else passes through untouched.
function productCodeClash(table, e, req, minted) {
  return table === 'products' ? productCodeTaken(e, req.body.code, minted) : e;
}

const MOVED_SINCE_OPENED = 'This product was moved to another customer since you opened it — reload it to see its current customer and code.';

// A carton made in parts and its parts belong to ONE customer (carton-parts.js,
// contract C1), so neither the carton nor a part moves on its own. Why this
// product cannot change customer, or null. Read under the product row lock,
// taken after the series lock like the move's own write: a parts save (it
// share-locks the carton and its parts) is either seen here or waits for us.
async function partsMoveBlock(productId, qc, oc) {
  const p = await oc('SELECT code FROM products WHERE id=$1 FOR UPDATE', [productId]);
  if (!p) return null;
  if (await oc('SELECT 1 AS x FROM product_parts WHERE outer_product_id=$1 LIMIT 1', [productId])) {
    return `${p.code} is made in parts — clear its parts list first`;
  }
  const outers = await qc(`SELECT op.code FROM product_parts pp JOIN products op ON op.id = pp.outer_product_id
                            WHERE pp.part_product_id=$1 ORDER BY op.code`, [productId]);
  if (!outers.length) return null;
  return `${p.code} is a part of ${outers.map(o => o.code).join(', ')} — take it off ${outers.length > 1 ? 'those cartons' : 'that carton'} first`;
}

// Generic CRUD for the five master tables — same shape everywhere.
const MASTERS = {
  customers: ['name', 'city', 'state', 'gstin', 'contact', 'phone', 'segment', 'tolerance_pct', 'shade_approval_requirement', 'billing_entity_id', 'active'],
  // The names the plant sells under. Galpha Laboratories' cartons invoice and
  // certify as Darbi Print Pack, so the letterhead, GSTIN and place-of-supply
  // state are a master, not a constant. is_default is deliberately NOT editable
  // through here — a partial unique index allows exactly one, and letting the
  // form set it would throw a raw 23505 at the user.
  billing_entities: ['name', 'tagline', 'address', 'city', 'state', 'state_code', 'gstin', 'hsn', 'gst_rate', 'jurisdiction', 'active'],
  vendors: ['name', 'city', 'contact', 'phone', 'categories', 'gstin', 'address', 'state', 'state_code', 'email', 'active'],
  materials: ['name', 'category', 'spec', 'unit', 'sheet_l', 'sheet_w', 'reorder_level', 'min_stock', 'max_stock', 'hsn_code', 'gst_rate', 'std_rate', 'last_rate', 'active', 'grade', 'gsm', 'sheets_per_packet', 'customer_id', 'grain'],
  machines: ['code', 'name', 'model', 'type', 'capacity_per_hour', 'status', 'active', 'is_default'],
  employees: ['name', 'role', 'section', 'phone', 'active'],
  sections: ['code', 'name', 'sort_order', 'active'],
  products: ['customer_id', 'name', 'code', 'internal_carton_code', 'party_item_code', 'party_artwork_code', 'output_number', 'shade_card_number', 'shade_card_date', 'board_material_id', 'board_name', 'board_grade', 'gsm', 'size', 'child_l', 'child_w',
             'parent_l', 'parent_w', 'ups', 'colors', 'colour_type',
             'print_process', 'cmyk_colours', 'pantone_colours', 'pantone_codes',
             'metallic_colours', 'metallic_details', 'print_instructions',
             'coating', 'special', 'pasting_type', 'emboss', 'leafing', 'leafing_colour', 'die_number', 'block_number', 'tool_id', 'product_type', 'rate', 'mrp', 'shade_approval_requirement', 'active', 'spec_incomplete'],
  gst_rates: ['product_type', 'label', 'rate', 'active'],
};

// products.board_name is a denormalised copy of the linked board material's
// name. Nothing types it any more — the Board picker is the only door, and the
// form dropped its Board Name field — but it is still read as legacy display
// and as the middle term of the grade fallback
// (COALESCE(board_grade, first word of board_name, first word of the material
// name)) in orders/floor/gangs, and printed on the shade card. So re-point a
// product at another board and the copy sits there naming the old one: a
// product cut from Saffire still reading "FBB 300 GSM 31.5x41.5".
//
// Planning already keeps the two in step on a board change (the gang
// shared-sheet lock, the engine's Update Product Master); this closes the
// master form, the one door that did not.
//
// Only a REAL change to the link rewrites the copy. 980 products carry a
// legacy-format name ("FBB 300 GSM 31.5x41.5" against the composed
// "FBB · 300 GSM · 31.5x41.5") that means the same board — editing a rate must
// not silently reformat a thousand rows as a side effect.
async function syncProductBoardName(body, id) {
  if (!('board_material_id' in body)) return;
  const next = body.board_material_id;
  if (next == null || next === '') return;
  if (id != null) {
    const before = await one('SELECT board_material_id FROM products WHERE id=$1', [id]);
    if (before && String(before.board_material_id) === String(next)) return;   // link unchanged
  }
  const board = await one('SELECT name FROM materials WHERE id=$1', [next]);
  if (board?.name) body.board_name = board.name;
}

// One default machine per category. The Start modal resolves a station's default
// by flag, so two flagged machines of the same type would make the pick
// arbitrary — clear the siblings whenever a machine claims the flag.
async function keepOneDefaultMachine(row) {
  if (!row || Number(row.is_default) !== 1) return;
  await q(`UPDATE machines SET is_default = 0 WHERE type = $1 AND id <> $2 AND is_default = 1`,
    [row.type, row.id]);
}

// Our own registrations print on every tax invoice and COA, so a typo here is
// a compliance problem rather than a cosmetic one — and a GSTIN carries its own
// check digit, so it can be caught without asking anyone. Scoped to
// billing_entities on purpose: a CUSTOMER's GSTIN is their claim to make, and
// refusing to save one because it fails a checksum would block real work on
// somebody else's data-entry error.
function checkOwnGstin(table, body) {
  if (table !== 'billing_entities') return;
  const g = String(body.gstin ?? '').trim();
  if (g && !isValidGstin(g))
    throw Object.assign(new Error(`${g} is not a valid GSTIN — its check digit does not match. Check the registration certificate.`), { status: 400 });
}

// A board's grain (size proposals, 12 Nov 2026): the side of the sheet it runs along — 'long' or 'short' — or not
// recorded. A blank choice clears it; anything else is refused rather than stored.
function settleGrain(table, body) {
  if (table !== 'materials' || !('grain' in body)) return;
  const g = String(body.grain ?? '').trim().toLowerCase();
  if (!g) { body.grain = null; return; }
  if (g !== 'long' && g !== 'short') throw Object.assign(new Error('Grain runs along the long side or the short side of the sheet — or leave it blank.'), { status: 400 });
  body.grain = g;
}

// One master row made the way the Masters screens make it — moved out of the
// generic POST below, unchanged: the table's own columns only (MASTERS), our
// own GSTIN's check digit and a board's grain, a new board's 18% GST, the
// INSERT, and its audit row. The POST runs it on the pool for every master
// (a product after its code is minted, on the series transaction); the ERP
// additions loader (erp-additions.js) runs it on its own transaction. `oc`
// answers one row; `by` is the name the audit row carries.
//
// Only the columns the caller actually sent. Naming every column and
// passing NULL for the absent ones DEFEATS the schema's own defaults:
// `colors INTEGER NOT NULL DEFAULT 4` accepts silence and fills itself,
// but an explicit NULL is a value, and the row is refused. That is what
// made a half-known product impossible to save — the master had to be
// complete before it could exist, which is backwards for a plant that
// learns a spec as the job moves. Absent now means "not known yet": the
// database fills what it can, the rest stays blank to be finished later,
// and the form says what is still pending instead of refusing.
// The UPDATE path below has always worked this way (`c in req.body`).
export async function erpMasterInsert(oc, table, body, by) {
  const cols = Object.prototype.hasOwnProperty.call(MASTERS, table) ? MASTERS[table] : null;
  if (!cols) throw Object.assign(new Error(`${table} is not a master`), { status: 404 });
  checkOwnGstin(table, body);
  settleGrain(table, body);
  // Plant default: a new board carries 18% GST unless the buyer types another.
  if (table === 'materials' && String(body.category) === 'board'
      && (body.gst_rate == null || body.gst_rate === '')) body.gst_rate = 18;
  const sets = cols.filter(c => c in body && body[c] !== undefined);
  if (!sets.length) throw Object.assign(new Error('Nothing to create — send at least one field'), { status: 400 });
  const ph = sets.map((_, i) => `$${i + 1}`).join(',');
  const created = await oc(
    `INSERT INTO ${table} (${sets.join(',')}) VALUES (${ph}) RETURNING *`,
    sets.map(c => body[c]));
  await audit(table, created.id, 'create', null, oc, by);
  return created;
}

// ── The product master, as a dropdown ─────────────────────────────────────────
// The plate, die and block hubs and the FG stock panel each pulled the whole
// master — GET /products, 54 columns × 1,656 products, 1,847 KB — to fill ONE
// "name · code" picker, on every hub open and every family switch. This is the
// same rows in the same order carrying only what those pickers draw (name, code)
// and what FgStockPanel's data-search reads through productSearchText().
//
// Same inner joins as /products, so a product with no customer or no board is
// missing from both or neither; the two LEFT JOINs /products adds (tools by
// primary key, gst_rates by its unique product_type) never add or drop a row.
// p.id breaks ties because product names repeat — without it the two lists can
// disagree on which twin comes first. Registered BEFORE the masters loop so no
// /products/:id route can ever swallow "picker" as an id.
// products-picker.test.js pins the columns, the joins and the order.
r.get('/products/picker', async (_req, res, next) => {
  try {
    const rows = await q(`
      SELECT p.id, p.name, p.code, p.customer_id, c.name AS customer_name, p.active,
             p.internal_carton_code, p.party_item_code, p.party_artwork_code,
             p.output_number, p.size,
             EXISTS (SELECT 1 FROM product_parts pp WHERE pp.part_product_id = p.id) AS is_part
      FROM products p JOIN customers c ON c.id=p.customer_id
      JOIN materials m ON m.id=p.board_material_id
      ORDER BY p.name, p.id`);
    res.json(rows);
  } catch (e) { next(e); }
});

for (const [table, cols] of Object.entries(MASTERS)) {
  r.get(`/${table}`, async (_req, res, next) => {
    try {
      let rows;
      if (table === 'products') {
        rows = await q(`
          SELECT p.*, c.name AS customer_name, m.name AS board_material_name, m.sheet_l, m.sheet_w,
                 d.code AS linked_die_code, d.condition AS die_condition,
                 COALESCE(p.gst_pct, gr.rate, 12) AS effective_gst,
                 EXISTS (SELECT 1 FROM product_parts pp WHERE pp.part_product_id = p.id) AS is_part,
                 EXISTS (SELECT 1 FROM product_parts pp WHERE pp.outer_product_id = p.id) AS has_parts
          FROM products p JOIN customers c ON c.id=p.customer_id
          JOIN materials m ON m.id=p.board_material_id
          LEFT JOIN tools d ON d.id=p.tool_id
          LEFT JOIN gst_rates gr ON gr.product_type = p.product_type ORDER BY p.name, p.id`);
      } else if (table === 'gst_rates') {
        rows = await q(`SELECT * FROM gst_rates ORDER BY rate, label`);
      } else if (table === 'sections') {
        rows = await q(`SELECT * FROM sections ORDER BY COALESCE(sort_order, 9999), name`);
      } else if (table === 'employees') {
        // Group people department-wise, in the plant's section order, then by name.
        rows = await q(`
          SELECT e.* FROM employees e
          LEFT JOIN sections s ON s.code = e.section
          ORDER BY COALESCE(s.sort_order, 9999), e.name`);
      } else if (table === 'machines') {
        // Machines carry their assigned operators — production entry filters
        // the operator picker to exactly this list.
        rows = await q(`
          SELECT m.*, COALESCE(ops.operators, '[]'::json) AS operators
          FROM machines m
          LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object('id', e.id, 'name', e.name, 'role', e.role) ORDER BY e.name) AS operators
            FROM machine_operators mo JOIN employees e ON e.id=mo.employee_id
            WHERE mo.machine_id=m.id AND e.active=1) ops ON true
          ORDER BY m.type, m.name`);
      } else {
        rows = await q(`SELECT * FROM ${table} ORDER BY name`);
      }
      res.json(rows);
    } catch (e) { next(e); }
  });

  r.post(`/${table}`, canEdit, async (req, res, next) => {
    let minted = false;
    try {
      if (table === 'sections') await fillSectionDefaults(req.body);
      if (table === 'products') {
        await syncProductBoardName(req.body, null);
        // A product may now be raised before its board is chosen. Unlike ups or
        // colors, board_material_id has NO default to fall back on when the
        // column is left out — and it is INNER-joined in seven places,
        // the Products master list among them. So a null board would not merely
        // fail the insert: it would hide the row from the one screen the spec
        // gets finished on. Same answer the PO import already gives an
        // unmatched line — park it on a placeholder and flag spec_incomplete,
        // which is what puts the amber "Spec incomplete" badge on the name in
        // Masters. board_name is deliberately left blank (syncProductBoardName
        // ran above and skips an absent link), so nothing on screen claims the
        // placeholder is the real board.
        if (req.body.board_material_id == null || req.body.board_material_id === '') {
          const boardId = await placeholderBoardId(one);
          if (!boardId) return res.status(400).json({ error: 'Create a board material first' });
          req.body.board_material_id = boardId;
          req.body.spec_incomplete = 1;
        }
      }
      // A product's code is minted and written in ONE transaction, under the
      // series lock (helpers.js nextProductCode) — two creates at once used to
      // mint the same code. Every other master runs as it always has. The row
      // itself is made by erpMasterInsert (above the routes), on the series
      // transaction for a product and on the pool for every other master.
      const insert = async (qc, oc) => {
        if (table === 'products') {
          // Internal Code: blank means "issue the next code in this customer's
          // series" — the client normally prefills it, but the server is the
          // authority so a bare API create is never born code-less.
          if (!req.body.code || !String(req.body.code).trim()) {
            req.body.code = await nextProductCode(+req.body.customer_id, qc, oc);
            minted = true;
          } else {
            // A typed (or prefilled) code queues with the minters of its series.
            await lockProductCodeSeries(req.body.code, oc);
          }
          // internal_carton_code is a server-kept mirror of code (the FG-matching
          // key) — the form no longer carries it.
          req.body.internal_carton_code = req.body.code;
        }
        return erpMasterInsert(oc, table, req.body, req.user.name);
      };
      const row = table === 'products' ? await tx(insert) : await insert(q, one);
      if (table === 'machines') await keepOneDefaultMachine(row);
      res.json(row);
    } catch (e) { next(productCodeClash(table, e, req, minted)); }
  });

  r.put(`/${table}/:id`, canEdit, async (req, res, next) => {
    let minted = false;
    try {
      checkOwnGstin(table, req.body);
      settleGrain(table, req.body);
      // Before `sets` is taken — the sync adds board_name to the body, and a
      // column the body does not carry is not written.
      if (table === 'products') await syncProductBoardName(req.body, req.params.id);
      // A product changing hands (SGBT ↔ SGLS is routine) must land in the new
      // owner's code series — the form still carries the OLD code, so writing
      // the body as-is would file a Biotech product under SW-. Regenerate here;
      // the PUT's own field diff then audits `code: SW-204 → SGB-336` for free.
      // The re-mint and the write share ONE transaction for a product, under
      // the series lock (helpers.js nextProductCode). Other masters as before.
      // A form opened before someone else moved the product still holds the
      // OLD customer's code, and saving it would file that code under the new
      // owner — so the edit forms send the customer they opened with
      // (_loaded_customer_id) and a mismatch is refused. The move itself is
      // written only if the row is still where it was read: a second copy of
      // the same move, overlapping the first, waits on the lock and would
      // otherwise re-code the product a second time and burn the first code.
      const update = async (qc, oc) => {
        let movedFrom = null;
        if (table === 'products') {
          const cur = await oc('SELECT customer_id, code FROM products WHERE id=$1', [req.params.id]);
          const opened = req.body._loaded_customer_id;
          if (cur && opened != null && +opened !== +cur.customer_id) {
            throw Object.assign(new Error(MOVED_SINCE_OPENED), { status: 409 });
          }
          if (cur && req.body.customer_id != null && +req.body.customer_id !== +cur.customer_id) {
            req.body.code = await nextProductCode(+req.body.customer_id, qc, oc);
            minted = true;
            movedFrom = +cur.customer_id;
            const inParts = await partsMoveBlock(req.params.id, qc, oc);
            if (inParts) throw Object.assign(new Error(inParts), { status: 409 });
          } else if (cur && req.body.code != null
              && String(req.body.code).trim() !== String(cur.code ?? '').trim()) {
            // A retyped code queues with the minters of its series.
            await lockProductCodeSeries(req.body.code, oc);
          }
        }
        // Whatever code this row ends up with, the mirror follows it — the form
        // no longer carries internal_carton_code, the server keeps it = code.
        if (table === 'products' && req.body.code != null && String(req.body.code).trim()) {
          req.body.internal_carton_code = String(req.body.code).trim();
        }
        // Field-level history: diff against the stored row so the audit trail
        // records exactly what changed (old → new), not just "update". A board
        // is read under its row lock — its name and code are decided from it.
        const before = await oc(
          `SELECT * FROM ${table} WHERE id=$1${table === 'materials' ? ' FOR UPDATE' : ''}`, [req.params.id]);
        // Before `sets` is taken — like syncProductBoardName above, it writes
        // into the body: the name and code this board will now carry.
        if (table === 'materials') await settleBoardIdentity(req.body, before, qc);
        const sets = cols.filter(c => c in req.body);
        if (!sets.length) return null;
        const assign = sets.map((c, i) => `${c}=$${i + 1}`).join(',');
        const vals = sets.map(c => req.body[c]);
        vals.push(req.params.id);
        if (movedFrom != null) vals.push(movedFrom);
        const [updated] = await qc(
          `UPDATE ${table} SET ${assign} WHERE id=$${sets.length + 1}`
          + (movedFrom != null ? ` AND customer_id=$${sets.length + 2}` : '') + ' RETURNING *', vals);
        if (movedFrom != null && !updated) throw Object.assign(new Error(MOVED_SINCE_OPENED), { status: 409 });
        const diff = before ? sets
          .filter(c => String(before[c] ?? '') !== String(updated?.[c] ?? ''))
          .map(c => `${c}: ${before[c] ?? '—'} → ${updated?.[c] ?? '—'}`)
          .join('; ') : null;
        await audit(table, +req.params.id, 'update', diff ? diff.slice(0, 500) : null, qc, req.user.name);
        if (table === 'materials') await carryBoardIdentity(before, updated, qc, req.user.name);
        return updated;
      };
      // A board edit and every copy of the board's name land together or not at
      // all, like a product's re-mint and its write: the rename, the products
      // that copied it and its offcuts share one transaction, because a rename
      // that committed without its copies would leave nothing to carry them
      // later — the next save sees no rename at all.
      const row = (table === 'products' || table === 'materials') ? await tx(update) : await update(q, one);
      if (row === null) return res.json({});
      if (table === 'machines') await keepOneDefaultMachine(row);
      res.json(row);
    } catch (e) { next(productCodeClash(table, e, req, minted)); }
  });

  r.delete(`/${table}/:id`, canEdit, async (req, res, next) => {
    try {
      await q(`DELETE FROM ${table} WHERE id=$1`, [req.params.id]);
      await audit(table, +req.params.id, 'delete', null, q, req.user.name);
      res.json({ ok: true });
    } catch (e) {
      e.status = 409;
      e.message = 'Cannot delete — record is used elsewhere. Mark it inactive instead.';
      next(e);
    }
  });
}

// ── Company profile ─────────────────────────────────────────────────────────
// Single-row "us" record — the buyer block on every PO and the home state that
// decides CGST/SGST (intra) vs IGST (inter) on purchases.
const COMPANY_COLS = ['name', 'gstin', 'address', 'city', 'state', 'state_code', 'phone', 'email'];
// ── The product master, as identity ─────────────────────────────────────────
// ProductIdentity keeps ONE app-wide cache of the product master so a row that
// arrives without its codes (a job card, a planning line, a dispatch row) can
// still show INT / AW / PARTY beside the name, and so the history panel behind
// that name has something to open with. It was pulling the whole master to do
// it — **1,854 KB, 54 columns × 1,649 products, on nearly every module load**,
// because almost every screen renders a product name.
//
// This is the same list rendered from it and nothing else: the five identity
// codes, and the spec ProductBrief prints in the history panel. 1,854 KB → 1,068.
// Not a general-purpose products endpoint — the Product Master screen, the order
// form and the pickers keep reading GET /products, which is unchanged.
// products-identity.test.js pins the column list against both readers.
//
// The route itself lives in product-identity.js so its query can be pinned
// without a database: the bare route (every product, what old tablet bundles
// still ask for) is unchanged, and ?ids=1,2,3 returns only those products.
r.get('/products/identity', productIdentityRoute(q));

r.get('/company-profile', async (_req, res, next) => {
  try { res.json(await one('SELECT * FROM company_profile ORDER BY id LIMIT 1') || {}); }
  catch (e) { next(e); }
});
r.put('/company-profile', canEdit, async (req, res, next) => {
  try {
    const current = await one('SELECT * FROM company_profile ORDER BY id LIMIT 1');
    const vals = COMPANY_COLS.map(c => (c in req.body ? req.body[c] : current?.[c]) ?? null);
    let row;
    if (current) {
      const assign = COMPANY_COLS.map((c, i) => `${c}=$${i + 1}`).join(',');
      [row] = await q(`UPDATE company_profile SET ${assign} WHERE id=$${COMPANY_COLS.length + 1} RETURNING *`,
        [...vals, current.id]);
    } else {
      const ph = COMPANY_COLS.map((_, i) => `$${i + 1}`).join(',');
      [row] = await q(`INSERT INTO company_profile (${COMPANY_COLS.join(',')}) VALUES (${ph}) RETURNING *`, vals);
    }
    await audit('company_profile', row.id, 'update', null, q, req.user.name);
    res.json(row);
  } catch (e) { next(e); }
});

// Machine ↔ operator mapping — replace the machine's assigned operator set.
r.put('/machines/:id/operators', canEdit, async (req, res, next) => {
  try {
    const ids = [...new Set((req.body.employee_ids || []).map(Number).filter(Boolean))];
    const machine = await one('SELECT * FROM machines WHERE id=$1', [req.params.id]);
    if (!machine) return res.status(404).json({ error: 'Machine not found' });
    const before = await q(
      'SELECT employee_id FROM machine_operators WHERE machine_id=$1 ORDER BY employee_id', [machine.id]);
    await q('DELETE FROM machine_operators WHERE machine_id=$1', [machine.id]);
    for (const eid of ids) {
      await q('INSERT INTO machine_operators (machine_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [machine.id, eid]);
    }
    await audit('machine', machine.id, 'operators_update',
      `${machine.name}: [${before.map(b => b.employee_id).join(',')}] → [${ids.join(',')}]`, q, req.user.name);
    // Keep the live printing queue honest: jobs already planned on this press
    // whose print run hasn't finished pick up the (new) first crew member.
    if (machine.type === 'printing') {
      const crew = await one(`
        SELECT e.name FROM machine_operators mo JOIN employees e ON e.id=mo.employee_id
        WHERE mo.machine_id=$1 AND e.active=1 ORDER BY e.name LIMIT 1`, [machine.id]);
      await q(`
        UPDATE job_stages js SET operator=$1
        FROM job_cards jc
        WHERE jc.id=js.job_card_id AND jc.machine_id=$2
          AND js.stage='printing' AND js.status != 'completed'`,
        [crew?.name || null, machine.id]);
    }
    res.json({ ok: true, machine_id: machine.id, employee_ids: ids });
  } catch (e) { next(e); }
});

// Move a product to another customer — the master keeps its id (every order,
// job and shade card stays attached); only the owner and the code change, and
// the alias learning follows the product to its new owner so the next PO from
// that entity still recognises the line.
r.post('/products/:id/migrate-customer', canEdit, async (req, res, next) => {
  try {
    const target = +req.body.customer_id;
    if (!target) return res.status(400).json({ error: 'customer_id required' });
    const p = await one('SELECT * FROM products WHERE id=$1', [req.params.id]);
    if (!p) return res.status(404).json({ error: 'Product not found' });
    const full = id => one(`
      SELECT p.*, COALESCE(p.gst_pct, gr.rate, 12) AS gst
      FROM products p LEFT JOIN gst_rates gr ON gr.product_type=p.product_type WHERE p.id=$1`, [id]);
    // Already there — a second planner's "Move & use", or this one's retry
    // after a lost answer. Nothing to move; hand back the product so the PO
    // line can use it.
    if (+p.customer_id === target) return res.json(await full(p.id));
    const cust = await one('SELECT id, name FROM customers WHERE id=$1 AND active=1', [target]);
    if (!cust) return res.status(400).json({ error: 'Target customer not found' });
    const from = await one('SELECT name FROM customers WHERE id=$1', [p.customer_id]);
    const row = await tx(async (qc, oc) => {
      // Minted on this transaction, under the series lock — two migrations into
      // one customer at once used to mint the same code (helpers.js nextProductCode).
      // Moved only if it is still with the customer read above: a second copy
      // of the same move waits on the lock, then finds it already moved and
      // takes it as it is, rather than re-coding it a second time.
      const code = await nextProductCode(target, qc, oc);
      const inParts = await partsMoveBlock(req.params.id, qc, oc);
      if (inParts) throw Object.assign(new Error(inParts), { status: 409 });
      const [updated] = await qc('UPDATE products SET customer_id=$1, code=$2, internal_carton_code=$2 WHERE id=$3 AND customer_id=$4 RETURNING *', [target, code, req.params.id, p.customer_id]);
      if (!updated) {
        const now = await oc('SELECT * FROM products WHERE id=$1', [req.params.id]);
        if (now && +now.customer_id === target) return { ...now, alreadyMoved: true };
        throw Object.assign(new Error('This product was moved to another customer just now — reload to see its current customer and code.'), { status: 409 });
      }
      await qc(`INSERT INTO product_aliases (customer_id, alias_norm, product_id)
                SELECT $1, alias_norm, product_id FROM product_aliases WHERE product_id=$2 AND customer_id=$3
                ON CONFLICT (customer_id, alias_norm) DO UPDATE SET product_id=EXCLUDED.product_id`,
        [target, updated.id, p.customer_id]);
      await qc('DELETE FROM product_aliases WHERE product_id=$1 AND customer_id=$2', [updated.id, p.customer_id]);
      return updated;
    });
    if (!row.alreadyMoved) {
      await audit('product', row.id, 'migrate',
        `${from?.name || p.customer_id} → ${cust.name}; code ${p.code} → ${row.code}`, q, req.user.name);
    }
    res.json(await full(row.id));
  } catch (e) { next(e); }
});

export default r;
