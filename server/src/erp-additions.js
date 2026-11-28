// The ERP additions loader — ERP code, not General Accounting's (design 2026-11-27 §8.6, R5; plan
// docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 9).
//
// GA's Tally import never writes the ERP's tables. What the ERP lacks — the customers, suppliers, materials and draft products a Tally
// book uses — comes out of Migration › Items as one checked list (GET /general-accounting/migration/additions, ga-mig-items.js
// gaMigAdditions), and this loader makes those rows through the ERP's own doors:
//   customers, vendors, materials   erpMasterInsert (routes/masters.js): the Masters screens' own insert, its rules and its audit row
//   products                         createDraftProduct (artwork-masters.js): a draft under its customer, its code in that customer's
//                                    series, tagged draft_source 'tally:<GUID>', so the Drafts screen lists it for the team to finish
// It answers a result list (the list's key → the ERP id) for Migration to take back: every "add" then becomes a match.
//
// Its safety rules (R5):
//   • it is run on the command line (scripts/erp-additions-load.mjs), dry by default; --apply writes, in one transaction;
//   • a database that is not on this machine is live, refused unless the run says --live, and a live run leaves every unchecked row out;
//   • it is re-runnable: a row made before is found again — a product by its Tally tag, a customer or vendor by GSTIN, else by name
//     (case and spaces ignored), a material by name and category — and never made twice. The list's own erp_id is never trusted: it was
//     taken back from the copy, whose ids need not be the live ones.
import pg from 'pg';
import { erpMasterInsert } from './routes/masters.js';
import { createDraftProduct } from './artwork-masters.js';
import { gaInStateName } from './ga-tax-in.js';

// The material categories the ERP keeps (materials_category_check), and the customer segments (customers.segment).
export const ERP_MATERIAL_CATEGORIES = Object.freeze(['board', 'ink', 'foil', 'adhesive', 'laminate', 'other', 'trading']);
export const ERP_SEGMENTS = Object.freeze(['pharma', 'fmcg']);
const KINDS = ['customer', 'vendor', 'material', 'product'];
// The order a load takes the rows in: a product needs its customer made first.
const STAGES = [['customer', 'vendor'], ['material'], ['product']];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const text = v => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const idOf = v => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
};
const nameKey = s => text(s).toLowerCase().replace(/\s+/g, '');
const gstinKey = s => text(s).toUpperCase();

// The host pg will really connect to, lower-cased, or null for a URL pg cannot read. Judged from the client pg builds (never connected):
// a URL's ?host= parameter wins over the host before the port, and PGHOST stands in when the URL names none — as
// scripts/finance-setup.mjs judges it. A bracketed IPv6 host ('[::1]') is read without its brackets.
export function erpHostOf(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const host = new pg.Client({ connectionString: url }).host;
    return typeof host === 'string' && host ? host.toLowerCase().replace(/^\[(.*)\]$/, '$1') : null;
  } catch { return null; }
}

// True when the database is on this machine: localhost, 127.0.0.1 or ::1 (R5). Anything else is live.
export const erpHostIsLocal = url => LOCAL_HOSTS.has(erpHostOf(url));

// The list's rows, checked (PURE). `list` is the file Migration downloads ({ book_id, made_at, rows }) or its rows alone. Answers the rows
// a load can take, cleaned (names and keys trimmed, a GSTIN upper-cased, `checked` true only when the list says true, a customer with no
// segment on the ERP's own default, pharma), and the problems: [{ key, why }], in list order. A row needs a key, a kind and a name; a key
// is in the list once; a product's key is item:<its Tally GUID> (its tag), and it needs its customer — an ERP customer_id, or a
// customer_key naming a customer row of the list; a material's category is one the ERP keeps; a segment is pharma or fmcg.
export function erpCheckAdditions(list) {
  const given = Array.isArray(list) ? list : Array.isArray(list?.rows) ? list.rows : [];
  const problems = [];
  const seen = new Set();
  const cleaned = [];
  given.forEach((r, at) => {
    const key = text(r?.key) || `row:${at + 1}`;
    const kind = text(r?.kind);
    const name = text(r?.name);
    const problem = why => problems.push({ key, why, at });
    if (!text(r?.key) || !kind || !name) return problem('Each row needs a key, a kind and a name.');
    if (seen.has(key)) return problem('This key is in the list twice; only its first row is loaded.');
    seen.add(key);
    if (!KINDS.includes(kind)) return problem('A row is a customer, a vendor, a material or a product.');
    const row = { ...r, key, kind, name, checked: r.checked === true, gstin: gstinKey(r.gstin) || null, customer_id: idOf(r.customer_id),
      customer_key: text(r.customer_key) || null, category: text(r.category).toLowerCase() || null, segment: text(r.segment).toLowerCase() || null };
    if (kind === 'customer') {
      row.segment ??= 'pharma';
      if (!ERP_SEGMENTS.includes(row.segment)) return problem(`A customer's segment is pharma or fmcg, not "${row.segment}".`);
    }
    if (kind === 'material' && !ERP_MATERIAL_CATEGORIES.includes(row.category)) {
      return problem(`"${row.category ?? ''}" is no material category the ERP keeps: board, ink, foil, adhesive, laminate, other or trading.`);
    }
    if (kind === 'product' && !/^item:.+/.test(key)) return problem("A product's key is item:<its Tally GUID>, the tag it is made with.");
    cleaned.push({ row, at });
  });
  const customers = new Set(cleaned.filter(c => c.row.kind === 'customer').map(c => c.row.key));
  const rows = [];
  for (const { row, at } of cleaned) {
    if (row.kind === 'product' && row.customer_id == null && !customers.has(row.customer_key)) {
      problems.push({ key: row.key, why: 'A product needs its customer: an ERP customer_id, or a customer_key naming a customer row of this list.', at });
    } else rows.push(row);
  }
  problems.sort((a, b) => a.at - b.at);
  return { rows, problems: problems.map(({ key, why }) => ({ key, why })) };
}

// What a load takes and leaves out, before the database is asked (PURE): `take`, the rows in loading order (customers and vendors, then
// materials, then products, each in list order), and `left_out` [{ key, why }]: the list's problems, then — with `live` — every unchecked
// row ('unchecked'), and a product whose customer row is not taken ('customer left out').
export function erpAdditionsPlan(list, { live = false } = {}) {
  const { rows, problems } = erpCheckAdditions(list);
  const left_out = problems.map(({ key, why }) => ({ key, why }));
  const take = [];
  const customers = new Set();
  for (const kinds of STAGES) {
    for (const row of rows) {
      if (!kinds.includes(row.kind)) continue;
      if (live && !row.checked) { left_out.push({ key: row.key, why: 'unchecked' }); continue; }
      if (row.kind === 'product' && row.customer_id == null && !customers.has(row.customer_key)) {
        left_out.push({ key: row.key, why: 'customer left out' });
        continue;
      }
      if (row.kind === 'customer') customers.add(row.key);
      take.push(row);
    }
  }
  return { take, left_out };
}

// The unit a material is kept in (PURE): a board in sheets, whatever Tally counted it in — the ERP counts every board in sheets (the
// Boards master, the floor, the stock); any other material in Tally's unit as the ERP writes units (lower case; Kgs is kg, No is nos, Pc is
// pcs), else the material master's default for its kind (trading in pcs, the rest in kg).
export function erpUnitOf(category, unit) {
  if (category === 'board') return 'sheets';
  const u = text(unit).toLowerCase();
  const as = { kgs: 'kg', no: 'nos', pc: 'pcs' }[u] ?? u;
  return as || (category === 'trading' ? 'pcs' : 'kg');
}

// The rows the ERP already has, keyed as the re-run lookups read them.
async function erpKnown(qc) {
  const parties = async table => {
    const byGstin = new Map();
    const byName = new Map();
    const ids = new Set();
    for (const p of await qc(`SELECT id, name, gstin FROM ${table} ORDER BY id`)) {
      ids.add(p.id);
      if (gstinKey(p.gstin) && !byGstin.has(gstinKey(p.gstin))) byGstin.set(gstinKey(p.gstin), p.id);
      if (nameKey(p.name) && !byName.has(nameKey(p.name))) byName.set(nameKey(p.name), p.id);
    }
    return { byGstin, byName, ids };
  };
  const materials = new Map();
  for (const m of await qc('SELECT id, name, category FROM materials ORDER BY id')) {
    const k = `${m.category}\u0000${nameKey(m.name)}`;
    if (!materials.has(k)) materials.set(k, m.id);
  }
  const products = new Map();
  for (const p of await qc("SELECT id, draft_source FROM products WHERE draft_source LIKE 'tally:%' ORDER BY id")) {
    if (!products.has(p.draft_source)) products.set(p.draft_source, p.id);
  }
  return { customer: await parties('customers'), vendor: await parties('vendors'), materials, products };
}

// The ERP row a list row was made as before, or null (R5's lookups).
function erpFound(known, row) {
  if (row.kind === 'customer' || row.kind === 'vendor') {
    const k = known[row.kind];
    return (row.gstin ? k.byGstin.get(row.gstin) : undefined) ?? k.byName.get(nameKey(row.name)) ?? null;
  }
  if (row.kind === 'material') return known.materials.get(`${row.category}\u0000${nameKey(row.name)}`) ?? null;
  return known.products.get(`tally:${row.key.slice('item:'.length)}`) ?? null;
}

// The masters row a list row makes: the columns the ERP's own forms send.
function erpBodyOf(row) {
  const state = row.state_code ? gaInStateName(text(row.state_code)) : null;
  if (row.kind === 'customer') return { name: row.name, gstin: row.gstin, state, segment: row.segment, active: 1 };
  if (row.kind === 'vendor') return { name: row.name, gstin: row.gstin, state, state_code: state ? text(row.state_code) : null, active: 1 };
  return { name: row.name, category: row.category, unit: erpUnitOf(row.category, row.unit), hsn_code: text(row.hsn) || null, active: 1 };
}

// Load the list into the ERP, on the caller's transaction (`qc` answers rows, `oc` one row — tx() in db.js). Answers { results: [{ key,
// erp_id, made }], left_out: [{ key, why }] }: `made` false for a row found again (nothing is made twice). Left out, besides
// erpAdditionsPlan's: a product whose ERP customer_id names no customer ('its customer is not in this ERP'). `by` names the audit rows.
export async function erpLoadAdditions(qc, oc, list, { live = false, by = 'ERP additions loader' } = {}) {
  const { take, left_out } = erpAdditionsPlan(list, { live });
  const known = await erpKnown(qc);
  const results = [];
  const customerOf = new Map();
  for (const row of take) {
    let id = erpFound(known, row);
    let made = false;
    if (row.kind === 'product') {
      const customerId = row.customer_id ?? customerOf.get(row.customer_key) ?? null;
      if (customerId == null || !known.customer.ids.has(customerId)) { left_out.push({ key: row.key, why: 'its customer is not in this ERP' }); continue; }
      if (id == null) {
        const draftSource = `tally:${row.key.slice('item:'.length)}`;
        const p = await createDraftProduct(qc, oc, { customerId, name: row.name, partyItemCode: text(row.party_item_code) || null,
          productType: text(row.product_type) || null, draftSource, by, note: 'From Tally (GA import)' });
        id = p.id;
        made = true;
        known.products.set(draftSource, id);
      }
    } else if (id == null) {
      const table = { customer: 'customers', vendor: 'vendors', material: 'materials' }[row.kind];
      id = (await erpMasterInsert(oc, table, erpBodyOf(row), by)).id;
      made = true;
      if (row.kind === 'material') known.materials.set(`${row.category}\u0000${nameKey(row.name)}`, id);
      else {
        const k = known[row.kind];
        k.ids.add(id);
        if (row.gstin && !k.byGstin.has(row.gstin)) k.byGstin.set(row.gstin, id);
        if (!k.byName.has(nameKey(row.name))) k.byName.set(nameKey(row.name), id);
      }
    }
    if (row.kind === 'customer') customerOf.set(row.key, id);
    results.push({ key: row.key, erp_id: id, made });
  }
  return { results, left_out };
}
