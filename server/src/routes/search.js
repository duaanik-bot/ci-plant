// Global search — the header box that finds anything in the ERP.
//
// One GET, /api/search?q=, answers the box in the top bar on every page: sales
// orders, job cards, invoices, challans, POs, products, customers and the rest,
// each group with the in-app link that opens it. Read-only, a handful of rows
// per group, and only the groups this login's modules open — a search box must
// never be a side door into a module that Masters → Users left unticked.
//
// Every group runs as its own small query. One that fails (a column a database
// has not yet grown) drops that group alone and the rest still answer: a search
// that goes blank because one table moved is a search nobody trusts again.
import { Router } from 'express';
import { q as query, one } from '../db.js';
import { canAccess, isFluenceOnly } from '../../../client/src/modules.js';

const router = Router();

const PER_GROUP = 6;
const MAX_WORDS = 5;

// ILIKE pattern for one typed word, with the wildcards in it taken literally.
export const likeOf = word => `%${String(word).replace(/[\\%_]/g, c => `\\${c}`)}%`;

// What was typed → the words every hit must contain (any order, any field).
export function wordsOf(text) {
  return String(text ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
}

const TOOL_PAGES = { plate: '/tooling/plates', die: '/tooling/dies', block: '/tooling/blocks', shade_card: '/tooling/shade-cards' };
const enc = encodeURIComponent;

// `hay` is the text a hit is searched in — every field an operator might type.
// It is SQL written here, never taken from the request; only the words are
// parameters. `access` decides who sees the group, by module key or a test.
export const GROUPS = [
  {
    key: 'order', label: 'Sales Orders', module: 'orders',
    from: 'orders o JOIN customers c ON c.id = o.customer_id',
    hay: "concat_ws(' ', o.po_number, c.name, o.notes)",
    select: 'o.id, o.po_number AS title, c.name AS sub, o.status AS meta, o.po_date AS date',
    order: 'o.id DESC',
    link: r => `/orders?order=${r.id}`,
  },
  {
    key: 'job_card', label: 'Job Cards', module: 'production',
    from: `job_cards j JOIN products p ON p.id = j.product_id
           JOIN order_lines l ON l.id = j.order_line_id JOIN orders o ON o.id = l.order_id
           JOIN customers c ON c.id = o.customer_id`,
    hay: "concat_ws(' ', j.jc_number, p.name, p.code, c.name, o.po_number)",
    select: "j.id, j.jc_number AS title, concat_ws(' · ', p.name, c.name) AS sub, j.status AS meta",
    order: 'j.id DESC',
    link: r => `/production?tab=all&q=${enc(r.title)}`,
  },
  {
    key: 'invoice', label: 'Invoices', module: 'dispatch_invoice',
    from: 'invoices i JOIN customers c ON c.id = i.customer_id',
    hay: "concat_ws(' ', i.invoice_number, c.name, i.notes)",
    select: "i.id, i.invoice_number AS title, c.name AS sub, i.status AS meta, i.invoice_date AS date, i.total AS amount",
    order: 'i.id DESC',
    link: r => `/invoices/${r.id}`,
  },
  {
    key: 'dispatch', label: 'Delivery Challans', module: 'dispatch_invoice',
    from: 'dispatches d JOIN customers c ON c.id = d.customer_id JOIN orders o ON o.id = d.order_id',
    hay: "concat_ws(' ', d.challan_number, c.name, o.po_number, d.vehicle, d.driver)",
    select: "d.id, d.challan_number AS title, concat_ws(' · ', c.name, o.po_number) AS sub, d.vehicle AS meta",
    order: 'd.id DESC',
    link: r => `/dispatch/challan/${r.id}`,
  },
  {
    key: 'enquiry', label: 'Enquiries', module: 'costing',
    from: 'enquiries e',
    hay: "concat_ws(' ', e.enquiry_no, e.customer_name, e.contact_name, e.product_name, e.size_text)",
    select: "e.id, e.enquiry_no AS title, concat_ws(' · ', e.customer_name, e.product_name) AS sub, e.status AS meta",
    order: 'e.id DESC',
    link: r => `/costing?tab=enquiries&enquiry=${r.id}`,
  },
  {
    key: 'artwork', label: 'Artwork Jobs', module: 'artwork',
    from: 'artwork_jobs a',
    hay: "concat_ws(' ', a.job_no, a.customer_name, a.product_name, a.client_item_code)",
    select: "a.id, a.job_no AS title, concat_ws(' · ', a.product_name, a.customer_name) AS sub",
    order: 'a.id DESC',
    link: r => `/artwork?tab=register&job=${r.id}`,
  },
  {
    key: 'purchase_order', label: 'Purchase Orders', module: 'procurement',
    from: 'purchase_orders po JOIN vendors v ON v.id = po.vendor_id',
    hay: "concat_ws(' ', po.po_number, v.name)",
    select: 'po.id, po.po_number AS title, v.name AS sub, po.status AS meta',
    order: 'po.id DESC',
    link: r => `/procurement/po/${r.id}`,
  },
  {
    key: 'requisition', label: 'Purchase Requisitions', module: 'procurement',
    from: 'requisitions r JOIN materials m ON m.id = r.material_id',
    hay: "concat_ws(' ', r.pr_number, m.name, m.code, r.reason)",
    select: 'r.id, r.pr_number AS title, m.name AS sub, r.status AS meta',
    order: 'r.id DESC',
    link: () => '/procurement',
  },
  {
    key: 'grn', label: 'GRNs', module: 'procurement',
    from: 'grns g JOIN materials m ON m.id = g.material_id',
    hay: "concat_ws(' ', g.grn_number, g.batch_no, m.name, m.code)",
    select: "g.id, g.grn_number AS title, concat_ws(' · ', m.name, g.batch_no) AS sub, g.status AS meta",
    order: 'g.id DESC',
    link: () => '/procurement',
  },
  {
    key: 'extra_sheet', label: 'Extra Sheets', module: 'extra_sheets',
    from: 'extra_sheet_requests x JOIN job_cards j ON j.id = x.job_card_id',
    hay: "concat_ws(' ', x.xs_number, j.jc_number, x.reason, x.stage)",
    select: "x.id, x.xs_number AS title, concat_ws(' · ', j.jc_number, x.stage) AS sub, x.status AS meta",
    order: 'x.id DESC',
    link: r => `/extra-sheets?xs=${r.id}`,
  },
  {
    key: 'fg_lot', label: 'Finished-Goods Lots', module: 'inventory',
    from: 'fg_lots f JOIN products p ON p.id = f.product_id',
    hay: "concat_ws(' ', f.lot_number, p.name, p.code, f.location)",
    select: 'f.id, f.lot_number AS title, p.name AS sub, f.status AS meta',
    order: 'f.id DESC',
    link: () => '/inventory',
  },
  {
    key: 'shade_card', label: 'Shade Cards', module: 'shade_cards',
    from: 'shade_cards s',
    hay: "concat_ws(' ', s.sc_number, s.title, s.artwork_no)",
    select: 's.id, s.sc_number AS title, s.title AS sub, s.status AS meta',
    order: 's.id DESC',
    link: r => `/shade-cards?q=${enc(r.title)}`,
  },
  {
    key: 'tool', label: 'Plates, Dies & Blocks', module: 'tooling',
    from: 'tools t',
    hay: "concat_ws(' ', t.code, t.title, t.location, t.carton_size)",
    select: 't.id, t.code AS title, t.title AS sub, t.family AS meta',
    order: 't.id DESC',
    link: r => TOOL_PAGES[r.meta] || '/tooling/plates',
  },
  {
    key: 'product', label: 'Products', module: 'masters',
    from: 'products p JOIN customers c ON c.id = p.customer_id',
    hay: "concat_ws(' ', p.code, p.name, c.name, p.board_name, p.size)",
    select: "p.id, p.name AS title, concat_ws(' · ', p.code, c.name) AS sub",
    order: 'p.active DESC, p.id DESC',
    link: r => `/masters?tab=products&open=${r.id}`,
  },
  {
    key: 'customer', label: 'Customers', module: 'masters',
    from: 'customers c',
    hay: "concat_ws(' ', c.name, c.city, c.gstin, c.contact, c.phone)",
    select: "c.id, c.name AS title, concat_ws(' · ', c.city, c.gstin) AS sub",
    order: 'c.active DESC, c.name',
    link: r => `/masters?tab=customers&open=${r.id}`,
  },
  {
    key: 'vendor', label: 'Vendors', module: 'masters',
    from: 'vendors v',
    hay: "concat_ws(' ', v.name, v.city, v.contact, v.phone, v.categories)",
    select: "v.id, v.name AS title, concat_ws(' · ', v.city, v.categories) AS sub",
    order: 'v.active DESC, v.name',
    link: r => `/masters?tab=vendors&open=${r.id}`,
  },
  {
    key: 'material', label: 'Boards & Materials', module: 'masters',
    from: 'materials m',
    hay: "concat_ws(' ', m.code, m.name, m.spec, m.category)",
    select: "m.id, m.name AS title, concat_ws(' · ', m.code, m.category) AS sub, m.category AS meta",
    order: 'm.id DESC',
    link: r => `/masters?tab=${r.meta === 'board' ? 'boards' : 'chemicals'}&open=${r.id}`,
  },
  {
    key: 'machine', label: 'Machines', module: 'masters',
    from: 'machines mc',
    hay: "concat_ws(' ', mc.code, mc.name, mc.type)",
    select: "mc.id, mc.name AS title, concat_ws(' · ', mc.code, mc.type) AS sub",
    order: 'mc.name',
    link: r => `/masters?tab=machines&open=${r.id}`,
  },
  {
    key: 'employee', label: 'Employees', module: 'masters',
    from: 'employees e',
    hay: "concat_ws(' ', e.name, e.role, e.section, e.phone)",
    select: "e.id, e.name AS title, concat_ws(' · ', e.role, e.section) AS sub",
    order: 'e.active DESC, e.name',
    link: r => `/masters?tab=employees&open=${r.id}`,
  },
];

// The SQL for one group: every word must appear somewhere in its haystack.
export function sqlFor(group, nWords) {
  const where = Array.from({ length: nWords }, (_, i) => `${group.hay} ILIKE $${i + 1}`).join(' AND ');
  return `SELECT ${group.select} FROM ${group.from} WHERE ${where} ORDER BY ${group.order} LIMIT $${nWords + 1}`;
}

// The groups this login may search — the same module ticks the sidebar obeys.
export function groupsFor(user) {
  if (!user || isFluenceOnly(user)) return [];
  return GROUPS.filter(g => canAccess(user, g.module));
}

router.get('/search', async (req, res, next) => {
  try {
    const words = wordsOf(req.query.q);
    // One letter matches half the plant; wait for a second.
    if (!words.length || words.join('').length < 2) return res.json({ groups: [] });

    const u = await one('SELECT role, modules FROM users WHERE id = $1', [Number(req.user?.id)]);
    const user = u && { role: u.role, modules: Array.isArray(u.modules) ? u.modules : null };
    const params = [...words.map(likeOf), PER_GROUP];

    const groups = await Promise.all(groupsFor(user).map(async g => {
      try {
        const rows = await query(sqlFor(g, words.length), params);
        if (!rows.length) return null;
        return {
          key: g.key,
          label: g.label,
          items: rows.map(r => ({
            id: r.id,
            title: r.title == null ? `${g.label} #${r.id}` : String(r.title),
            sub: r.sub || '',
            meta: r.meta || '',
            date: r.date || null,
            amount: r.amount ?? null,
            link: g.link(r),
          })),
        };
      } catch (e) {
        console.warn(`[search] ${g.key} skipped: ${e.message}`);
        return null;
      }
    }));
    res.json({ groups: groups.filter(Boolean) });
  } catch (e) { next(e); }
});

export default router;
