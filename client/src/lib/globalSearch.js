// The header search's own brain — pure functions, no React, so they can be
// tested without a browser (server/src/global-search.test.js).
//
//   pagesFor()    every page this login can open, with the words that find it
//   matchPages()  what was typed → the pages that answer it, best first
//   visits        which pages this login opens most / last (localStorage)
//
// Records (orders, job cards, invoices…) come from the server, GET /api/search.

// Sub-pages that live as tabs inside a module. Listed under the module's own
// path, and offered only when that module itself is in the login's menu.
const SUB_PAGES = {
  '/dispatch-invoice': [
    { label: 'Ready to Dispatch', to: '/dispatch-invoice?tab=ready', keywords: 'dispatch pending ready' },
    { label: 'Shortage', to: '/dispatch-invoice?tab=shortage', keywords: 'short dispatch' },
    { label: 'FG Stock', to: '/dispatch-invoice?tab=fg', keywords: 'finished goods stock fg' },
    { label: 'Dispatch Register', to: '/dispatch-invoice?tab=register', keywords: 'challan register dispatched' },
    { label: 'Invoices', to: '/dispatch-invoice?tab=invoices', keywords: 'bill billing invoice tax' },
  ],
  '/costing': [
    { label: 'Enquiry Desk', to: '/costing?tab=enquiries', keywords: 'enquiry enquiries rate request quotation mail' },
    { label: 'New Costing', to: '/costing?tab=new', keywords: 'cost price quote' },
    { label: 'Bulk Costing', to: '/costing?tab=bulk', keywords: 'cost batch' },
    { label: 'Saved Costings', to: '/costing?tab=saved', keywords: 'costing register' },
    { label: 'Size Library', to: '/costing?tab=sizes', keywords: 'sizes dimensions' },
    { label: 'Costing Rates & Method', to: '/costing?tab=rates', keywords: 'rates settings' },
  ],
  '/masters': [
    { label: 'Customers', to: '/masters?tab=customers', keywords: 'customer master party client' },
    { label: 'Products', to: '/masters?tab=products', keywords: 'product master carton item code' },
    { label: 'Boards', to: '/masters?tab=boards', keywords: 'board master paper gsm material' },
    { label: 'Board Rates', to: '/masters?tab=board_rates', keywords: 'board price rate' },
    { label: 'Machines', to: '/masters?tab=machines', keywords: 'machine press master' },
    { label: 'Vendors', to: '/masters?tab=vendors', keywords: 'vendor supplier master' },
    { label: 'Employees', to: '/masters?tab=employees', keywords: 'employee operator staff' },
    { label: 'Plates', to: '/masters?tab=plates', keywords: 'plate master' },
    { label: 'Plate Rates', to: '/masters?tab=plate_rates', keywords: 'plate price rate' },
    { label: 'Chemicals & Components', to: '/masters?tab=chemicals', keywords: 'ink chemical adhesive foil laminate' },
    { label: 'Trading Items', to: '/masters?tab=trading', keywords: 'trading item' },
    { label: 'Blocks', to: '/masters?tab=blocks', keywords: 'emboss foil block' },
    { label: 'Sections', to: '/masters?tab=sections', keywords: 'stage section' },
    { label: 'Billing Entities', to: '/masters?tab=billing_entities', keywords: 'company entity letterhead gstin' },
    { label: 'GST Rates', to: '/masters?tab=gst_rates', keywords: 'gst tax hsn' },
    { label: 'Users', to: '/masters?tab=users', keywords: 'login user access permission', admin: true },
    { label: 'Company Profile', to: '/masters?tab=company', keywords: 'company profile' },
  ],
  '/artwork': [
    { label: 'Artwork Register', to: '/artwork?tab=register', keywords: 'artwork mail register versions' },
  ],
  '/print-planning': [
    { label: 'Press Lineup', to: '/print-planning/lineup', keywords: 'press queue lineup' },
  ],
  '/production': [
    { label: 'Board Stock Verification', to: '/production/board-stock-verification', keywords: 'board stock verify count' },
  ],
};

// Words a module is called by on the floor that are not in its name.
const KEYWORDS = {
  '/': 'home overview kpi',
  '/track': 'track trace order status where',
  '/status-sheet': 'status wip report',
  '/orders': 'po purchase order customer sales so',
  '/costing': 'cost price quotation enquiry',
  '/planning': 'plan gang schedule',
  '/artwork': 'artwork approval design proof',
  '/avs': 'avs verification check carton photo',
  '/production': 'job card jc production',
  '/print-planning': 'press print queue',
  '/extra-sheets': 'extra sheets wastage xs',
  '/cutting-variances': 'cutting variance',
  '/stage-discrepancies': 'count discrepancy sort paste',
  '/procurement': 'purchase po pr grn requisition vendor buy',
  '/inventory': 'warehouse stock inventory board rm store',
  '/dispatch-invoice': 'dispatch challan invoice bill delivery',
  '/accounts': 'accounts ledger outstanding receivable payment collection',
  '/finance/cash': 'cash bank receipt payment',
  '/finance': 'voucher journal day book entry',
  '/finance/reports': 'trial balance profit loss ledger statement',
  '/finance/setup': 'chart of accounts opening balance',
  '/masters': 'master setup',
  '/fluence': 'fluence kit prescription mrp',
  '/hr': 'hr payroll salary attendance employee advance loan payslip',
  '/reports': 'report sales analysis',
  '/coa-register': 'coa certificate analysis',
  '/logbook': 'log book machine',
  '/floor': 'floor live station',
};

// Every page this login can open. `groups` is the sidebar's own list, already
// filtered by role and module ticks, so the search can never offer a page the
// menu would not; `floor` and `tooling` are the Live Floor stations and Tooling
// tabs that login may open (also pre-filtered by the shell).
export function pagesFor({ groups = [], floor = [], tooling = [], isAdmin = false } = {}) {
  const out = [];
  const seen = new Set();
  const add = p => {
    if (!p?.to || seen.has(p.to)) return;
    seen.add(p.to);
    out.push({ ...p, keywords: [p.keywords, KEYWORDS[p.to]].filter(Boolean).join(' ') });
  };
  for (const g of groups) {
    for (const i of g.items || []) {
      if (i.floor) {
        add({ label: 'Live Floor', to: '/floor', group: g.group, icon: i.icon });
        for (const s of floor) add({ label: s.label, to: s.path, group: 'Live Floor', icon: s.icon, keywords: 'station floor' });
        continue;
      }
      if (i.tooling) {
        for (const t of tooling) add({ label: t.label, to: t.path, group: 'Tooling', icon: t.icon, keywords: 'tooling tool' });
        continue;
      }
      // Two items share the label "Reports" (Finance and Admin) — the group
      // tells them apart in the list.
      add({ label: i.label, to: i.to, group: g.group, icon: i.icon });
      for (const s of SUB_PAGES[i.to] || []) {
        if (s.admin && !isAdmin) continue;
        add({ ...s, group: i.label, icon: i.icon });
      }
    }
  }
  return out;
}

const norm = s => String(s ?? '').toLowerCase();

// Typed text → pages, best first. Every word must hit the label, the group or
// the page's keywords; a label hit beats a keyword hit, and a label that starts
// with what was typed beats one that merely contains it.
export function matchPages(pages, text, limit = 8) {
  const words = norm(text).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored = [];
  for (const p of pages) {
    const label = norm(p.label);
    const hay = `${label} ${norm(p.group)} ${norm(p.keywords)}`;
    if (!words.every(w => hay.includes(w))) continue;
    const phrase = words.join(' ');
    let score = 0;
    if (label === phrase) score += 100;
    if (label.startsWith(phrase)) score += 50;
    for (const w of words) {
      if (label.split(/[^a-z0-9]+/).some(t => t.startsWith(w))) score += 20;
      else if (label.includes(w)) score += 10;
      else score += 1;
    }
    scored.push({ p, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.p.label.localeCompare(b.p.label))
    .slice(0, limit)
    .map(x => x.p);
}

// Which page a URL belongs to: an exact match on path + query first (a tab of
// Dispatch & Invoice), else the page with the longest path that starts it.
export function pageOf(pages, pathname, search = '') {
  const full = `${pathname}${search}`;
  const exact = pages.find(p => p.to === full);
  if (exact) return exact;
  let best = null;
  for (const p of pages) {
    const path = p.to.split('?')[0];
    if (p.to.includes('?')) continue;
    const hit = path === '/' ? pathname === '/' : (pathname === path || pathname.startsWith(`${path}/`));
    if (hit && (!best || path.length > best.to.length)) best = p;
  }
  return best;
}

// ── Most used / recent ────────────────────────────────────────────────────────
// { [to]: { n, t } } — how many times and when last this login opened a page.
export function recordVisit(visits, to, now = Date.now()) {
  const next = { ...(visits || {}) };
  const was = next[to] || { n: 0, t: 0 };
  next[to] = { n: was.n + 1, t: now };
  // Keep the map small: the 60 most recently opened pages are plenty.
  const keys = Object.keys(next);
  if (keys.length > 60) {
    keys.sort((a, b) => next[b].t - next[a].t).slice(60).forEach(k => { delete next[k]; });
  }
  return next;
}

// The suggestions an empty box opens with: the most used pages, then the
// recently opened ones not already listed. A login that has opened nothing yet
// gets the first pages of its own menu.
export function suggestionsFor(pages, visits, { most = 6, recent = 4 } = {}) {
  const byTo = new Map(pages.map(p => [p.to, p]));
  const known = Object.entries(visits || {}).filter(([to]) => byTo.has(to));
  const mostUsed = known
    .sort((a, b) => b[1].n - a[1].n || b[1].t - a[1].t)
    .slice(0, most)
    .map(([to]) => byTo.get(to));
  const taken = new Set(mostUsed.map(p => p.to));
  const recently = known
    .filter(([to]) => !taken.has(to))
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, recent)
    .map(([to]) => byTo.get(to));
  if (!mostUsed.length) return { mostUsed: pages.slice(0, most), recently: [] };
  return { mostUsed, recently };
}
